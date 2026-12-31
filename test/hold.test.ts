import "./ownFolders.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ChangeSet } from "@codemirror/state";
import { liveFile } from "@paperboatlab/collab/file";
import { held } from "@paperboatlab/collab/hold";

const model = "model Pendulum\n  Real phi;\n  Real w;\nequation\n  der(phi) = w;\nend Pendulum;\n";
const here = import.meta.resolve("@paperboatlab/collab/hold");
const windows = process.platform === "win32";

function folder(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hold-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** `code` in a program of its own, with `at` as its arguments: it stands still as long as it waits. */
function program(code: string, ...at: string[]) {
  const one = spawn(process.execPath, ["--input-type=module", "-e", code, ...at], { timeout: 30_000 });
  let said = "";
  one.stdout.on("data", (words) => (said += words));
  one.stderr.on("data", (words) => (said += words));
  return { said: once(one.stdout, "data"), done: once(one, "close").then(([code]) => [code, said.trim()]) };
}

/** A model on disk, shared. */
function shared(t: TestContext) {
  const root = folder(t),
    at = path.join(root, "Pendulum.mo");
  fs.writeFileSync(at, model);
  const events: Record<string, unknown>[] = [];
  const host = liveFile({
    workspace: root,
    path: "Pendulum.mo",
    file: at,
    read: () => fs.readFileSync(at, "utf8"),
    write(text, unchanged) {
      unchanged();
      fs.writeFileSync(`${at}.new`, text);
      fs.renameSync(`${at}.new`, at);
    },
    keep: () => true,
    allowed: (scope) => scope.actor !== "guest",
    emit: (event) => void events.push(event),
  });
  const ada = { workspace: root, document: "Pendulum.mo", actor: "ada", window: "ada" };
  let id = 0;
  /** Puts `words` before the text, as Ada's page does. */
  const type = (words: string, scope = ada) => {
    const { body } = host.handle(ada, "join", {});
    const { session, epoch, version, text } = body as Record<string, string>;
    const steps = [ChangeSet.of({ from: 0, insert: words }, text.length).toJSON()];
    return host.handle(scope, "steps", { session, epoch, version, batch: `batch-${id++}`, steps });
  };
  return { root, at, host, events, ada, type, disk: () => fs.readFileSync(at, "utf8") };
}

test("programs that count in one file at once lose no step", async (t) => {
  const file = path.join(folder(t), "count.txt");
  fs.writeFileSync(file, "0");
  const count = `import fs from "node:fs";
    const [url, file] = process.argv.slice(1), { held } = await import(url);
    for (let i = 0; i < 100; i++) held(file, () => fs.writeFileSync(file, String(Number(fs.readFileSync(file, "utf8")) + 1)));`;
  const all = [1, 2, 3].map(() => program(count, here, file).done);
  assert.deepEqual(
    await Promise.all(all),
    [1, 2, 3].map(() => [0, ""]),
  );
  assert.equal(fs.readFileSync(file, "utf8"), "300");
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["count.txt"]);
});

test("what is typed while another program writes the file stays, and so does what that wrote", async (t) => {
  const hub = shared(t);
  hub.type("// swing\n");
  // the app's own window has read the file, and will write it
  const own = program(
    `import fs from "node:fs";
    const [url, file] = process.argv.slice(1), { held } = await import(url);
    held(file, () => {
      const text = fs.readFileSync(file, "utf8");
      fs.writeSync(1, "read");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      fs.writeFileSync(file, text.replace("Real phi;", "Real phi(start = 1);"));
    });`,
    here,
    hub.at,
  );
  await own.said;
  assert.equal(hub.host.handle(hub.ada, "save", hub.host.head()).status, 409); // the text is another by now
  assert.equal(hub.type("// up\n").status, 200);
  assert.deepEqual(await own.done, [0, "read"]);
  assert.equal(hub.disk(), `// up\n// swing\n${model.replace("phi", "phi(start = 1)")}`);
  assert.deepEqual(fs.readdirSync(hub.root), ["Pendulum.mo"]);
});

test("only who may change the file has it held, and only for a change", (t) => {
  const hub = shared(t);
  fs.writeFileSync(path.join(hub.root, ".Pendulum.mo.writing"), "123-4");
  const start = performance.now();
  assert.equal(hub.host.handle(hub.ada, "join", {}).status, 200);
  assert.equal(hub.host.handle(hub.ada, "leave", {}).status, 200);
  assert.equal(hub.host.handle(hub.ada, "keep", { text: model }).status, 200);
  assert.equal(hub.type("// swing\n", { ...hub.ada, actor: "guest" }).status, 403);
  assert.ok(performance.now() - start < 1000);
  assert.equal(hub.disk(), model);
});

test("a hold that a crash left behind is taken away after its time, and a slow one's maker writes nothing under another's", (t) => {
  const hub = shared(t),
    mark = path.join(hub.root, ".Pendulum.mo.writing");
  // on a disk whose clock is an hour behind: the time is counted from when the hold is first seen
  fs.writeFileSync(mark, "123-4");
  fs.utimesSync(mark, Date.now() / 1000 - 3600, Date.now() / 1000 - 3600);
  const start = performance.now();
  assert.equal(hub.type("// swing\n").status, 200);
  assert.ok(performance.now() - start >= 5000);
  assert.equal(hub.disk(), `// swing\n${model}`);
  assert.equal(fs.existsSync(mark), false);

  held(hub.at, ({ keep, stands }) => {
    assert.equal(stands(), true);
    fs.writeFileSync(mark, "567-8");
    assert.equal(stands(), false);
    // whoever took it is done in a moment: then the file is held again, and compared again by the one who writes
    program(`import fs from "node:fs"; setTimeout(() => fs.rmSync(process.argv[1]), 200);`, mark);
    keep();
    assert.equal(stands(), true);
  });
  assert.equal(fs.existsSync(mark), false);
});

test("a results file has no hold: that name is the folder its writer works in", (t) => {
  const root = folder(t),
    writers = path.join(root, ".run.pbr.writing");
  fs.mkdirSync(writers);
  held(path.join(root, "run.pbr"), ({ keep, stands }) => {
    keep();
    assert.equal(stands(), true);
  });
  assert.ok(fs.statSync(writers).isDirectory());
});

test("a hold's name fits beside a long one, and cuts no letter in two", (t) => {
  const root = folder(t);
  held(path.join(root, `${"é".repeat(121)}x.mo`), () => {
    assert.deepEqual(fs.readdirSync(root), [`.${"é".repeat(98)}x.mo.writing`]);
  });
  assert.deepEqual(fs.readdirSync(root), []);
});

test("a link, a pipe or a folder under a hold's name keeps nobody waiting for longer than a crashed hold", {
  skip: windows && "no pipes with a name",
}, async (t) => {
  const root = folder(t),
    elsewhere = path.join(root, "elsewhere");
  assert.equal(spawnSync("mkfifo", [elsewhere, path.join(root, ".Pipe.mo.writing")]).status, 0);
  fs.symlinkSync(elsewhere, path.join(root, ".Link.mo.writing"));
  const code = `const { held } = await import(process.argv[1]);
    console.log(held(process.argv[2], ({ keep, stands }) => (keep(), stands())));`;
  const both = ["Pipe.mo", "Link.mo"].map((name) => program(code, here, path.join(root, name)).done);
  assert.deepEqual(await Promise.all(both), [
    [0, "true"],
    [0, "true"],
  ]);
  assert.deepEqual(fs.readdirSync(root), ["elsewhere"]);

  // a folder can't be taken away
  fs.mkdirSync(path.join(root, ".Folder.mo.writing"));
  const start = performance.now();
  held(path.join(root, "Folder.mo"), ({ keep, stands }) => {
    assert.equal(stands(), false);
    assert.throws(keep, { message: ".Folder.mo.writing is in the way" });
  });
  assert.ok(performance.now() - start < 1000);
  assert.deepEqual(fs.readdirSync(root).sort(), [".Folder.mo.writing", "elsewhere"]);
});

test("a file that can't be held is read, and that nothing was written is said at once", {
  skip: (windows && "no such rights") || (process.getuid?.() === 0 && "an administrator writes in any folder"),
}, (t) => {
  const hub = shared(t),
    start = performance.now();
  fs.chmodSync(hub.root, 0o555);
  try {
    assert.equal(hub.type("// swing\n").status, 200);
    const now = hub.host.handle(hub.ada, "join", {}).body;
    assert.deepEqual([now?.saved, now?.text], [false, `// swing\n${model}`]);
    assert.ok(performance.now() - start < 1000);
    assert.equal(hub.disk(), model);
  } finally {
    fs.chmodSync(hub.root, 0o755);
  }
  assert.equal(hub.host.handle(hub.ada, "save", hub.host.head()).body?.saved, true);
  assert.equal(hub.disk(), `// swing\n${model}`);
});
