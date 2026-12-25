import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { ChangeSet } from "@codemirror/state";
import type { CodeChange } from "@paperboatlab/collab/code";
import { liveFile } from "@paperboatlab/collab/file";
import { type Ask, DocumentSession } from "@paperboatlab/collab/session";
import { type FileText, fileText, formatted } from "@paperboatlab/collab/text";

const name = "Models/Pendulum.mo";
const model = "model Pendulum\n  Real phi;\n  Real w;\nequation\n  der(phi) = w;\nend Pendulum;\n";

/** A file in memory and the pages on it, through the host under test. */
function shared(text = model) {
  const disk = { text, gone: false, readOnly: false, writes: 0, meanwhile: undefined as string | undefined };
  const kept: string[] = [];
  const events: Record<string, unknown>[] = [];
  const revoked = new Set<string>();
  const offline = new Set<string>();
  const receivers = new Map<string, (event: Record<string, unknown>) => void>();
  const jobs: (() => void)[] = [];
  // a window's Save that is still on its way to the host, or whose answer is on its way back; notices it doesn't get
  const slow = new Map<string, { request?: Promise<void>; answer?: Promise<void> }>();
  const unheard = new Set<string>();
  const host = liveFile({
    workspace: "hub",
    path: name,
    read() {
      if (disk.gone) throw new Error("gone");
      return disk.text;
    },
    write(next, unchanged) {
      // another program saves between the host's reading and its writing
      if (disk.meanwhile !== undefined) {
        disk.text = disk.meanwhile;
        disk.meanwhile = undefined;
      }
      unchanged();
      if (disk.readOnly) throw new Error("read-only");
      disk.text = next;
      disk.writes++;
    },
    keep(copy) {
      kept.push(copy);
      return true;
    },
    allowed: (scope) => !revoked.has(scope.window),
    emit(event, except) {
      events.push(event);
      for (const [id, receive] of receivers)
        if (id !== except && !offline.has(id) && !unheard.has(`${id} ${event.type}`)) receive(event);
    },
  });
  const scope = (id: string) => ({ workspace: "hub", document: name, actor: id, window: id });
  function client(id: string) {
    const ask: Ask = async (route, body) => {
      if (offline.has(id)) throw new Error("offline");
      if (route === "save") await slow.get(id)?.request;
      const answer = host.handle(scope(id), route, JSON.parse(JSON.stringify(body)));
      if (route === "save") await slow.get(id)?.answer;
      return answer;
    };
    const session = new DocumentSession<FileText, CodeChange>(
      { window: id, path: name, text: disk.text, ask, connected: () => !offline.has(id), later: (f) => jobs.push(f) },
      fileText,
    );
    receivers.set(id, (event) => session.event(event));
    session.start();
    return session;
  }
  async function drain() {
    for (let i = 0; i < 20; i++) {
      await turn();
      if (!jobs.length) return;
      for (const job of jobs.splice(0)) job();
    }
    assert.fail("requests did not settle");
  }
  return { host, disk, kept, events, revoked, offline, slow, unheard, scope, client, drain };
}
function insert(session: DocumentSession<FileText, CodeChange>, after: string, words: string) {
  const from = session.state.editor.doc.toString().indexOf(after) + after.length;
  session.edit(session.state.editor.update({ changes: { from, insert: words } }));
}
const types = (events: Record<string, unknown>[]) => events.map((e) => e.type);

test("two pages type into one file, which is written as they go", async () => {
  const hub = shared(),
    a = hub.client("a"),
    b = hub.client("b");
  await hub.drain();
  insert(a, "Real phi", "(start = 0.1)");
  insert(b, "der(phi) = w;", "\n  der(w) = -sin(phi);");
  await hub.drain();
  assert.equal(a.text, b.text);
  assert.equal(hub.disk.text, a.text);
  assert.match(hub.disk.text, /Real phi\(start = 0\.1\);/);
  assert.match(hub.disk.text, /der\(w\) = -sin\(phi\);/);
  assert.equal(a.status().head, "saved");
});

/** Two pages on the file, the first's Save held on its way there or back until `arrive`. */
async function slowSave(way: "request" | "answer") {
  const hub = shared(),
    a = hub.client("a"),
    b = hub.client("b");
  await hub.drain();
  insert(a, "Real phi", "(start = 0.1)");
  await hub.drain();
  let arrive!: () => void, lose!: () => void;
  const held = new Promise<void>((done, lost) => {
    arrive = done;
    lose = () => lost(new Error("offline"));
  });
  hub.slow.set("a", { [way]: held });
  const saving = a.save();
  await turn();
  return { hub, a, b, saving, arrive, lose };
}

test("a Save that another person types into says the words were taken, not that it failed", async () => {
  for (const [way, unheard] of [
    ["answer"],
    ["request"],
    ["answer", "a live-saved"],
    ["request", "a live-saved"],
  ] as const) {
    const { hub, a, b, saving, arrive } = await slowSave(way);
    if (unheard) hub.unheard.add(unheard);
    insert(b, "Real w", "(start = 0)");
    await hub.drain();
    arrive();
    const where = `${way} held${unheard ? ", its notice lost" : ""}`;
    assert.deepEqual(await saving, { saved: false, movedOn: true }, where);
    // "saved" only once it is known of the other's words too: a notice tells it, or the join after a refused Save
    assert.equal(a.status().head, unheard && way === "answer" ? "saving" : "saved", where);
    assert.match(hub.disk.text, /Real phi\(start = 0\.1\);\n {2}Real w\(start = 0\);/);
  }
});

test("a Save that this person types on into says the same", async () => {
  const { a, saving, arrive } = await slowSave("answer");
  insert(a, "Real w", "(start = 0)");
  arrive();
  assert.deepEqual(await saving, { saved: false, movedOn: true });
  assert.equal(a.status().head, "saving");
});

test("a Save that the host doesn't answer, or can't write, is not taken for one that another typed into", async () => {
  const gone = await slowSave("request");
  insert(gone.b, "Real w", "(start = 0)");
  await gone.hub.drain();
  gone.lose();
  assert.deepEqual(await gone.saving, { saved: false });

  const full = await slowSave("answer");
  full.hub.disk.readOnly = true;
  insert(full.b, "Real w", "(start = 0)");
  await full.hub.drain();
  full.arrive();
  const result = await full.saving;
  assert.equal(result.saved, false);
  assert.ok(result.why);
  assert.ok(!("movedOn" in result));
  assert.equal(full.a.status().head, "not saved");
});

test("a change from outside joins the live text, and what was not yet sent stays", async () => {
  const hub = shared(),
    a = hub.client("a");
  await hub.drain();
  hub.offline.add("a");
  insert(a, "Real phi", "(start = 0.1)");
  await hub.drain();
  hub.disk.text = model.replace("Real w;", "Real w(start = 0);");
  hub.host.refresh();
  assert.deepEqual(types(hub.events), ["live-steps", "live-saved"]);
  hub.offline.delete("a");
  a.again();
  await hub.drain();
  assert.match(hub.disk.text, /Real phi\(start = 0\.1\);\n {2}Real w\(start = 0\);/);
  assert.equal(a.text, hub.disk.text);
  assert.deepEqual(hub.kept, []);
});

test("an emoji that a program changes while somebody takes it out leaves no half of itself", async () => {
  // the first two have the same first half, the others the same second half
  for (const [was, now] of ["😀😁", "😀🨀"].map((pair) => [...pair])) {
    const hub = shared(`${model}// ${was} ok\n`),
      a = hub.client("a"),
      b = hub.client("b");
    await hub.drain();
    const from = a.text.indexOf(was);
    a.edit(ChangeSet.of({ from, to: from + 2 }, a.text.length));
    hub.disk.text = `${model}// ${now} ok\n`;
    hub.host.refresh();
    await hub.drain();
    insert(a, "Real phi", "(start = 0.1)");
    await hub.drain();
    assert.equal(hub.disk.text, `${model.replace("Real phi", "Real phi(start = 0.1)")}// ${now} ok\n`);
    for (const page of [a, b]) {
      assert.equal(page.text, hub.disk.text);
      assert.equal(page.status().head, "saved");
    }
  }
});

test("a byte order mark inside a file goes when it comes first", async () => {
  const hub = shared(`within Models;\n\ufeff\ufeff${model}`),
    a = hub.client("a"),
    b = hub.client("b");
  await hub.drain();
  a.edit(ChangeSet.of({ from: 0, to: a.text.indexOf("\ufeff") }, a.text.length));
  insert(b, "Real phi", "(start = 0.1)");
  await hub.drain();
  assert.equal(hub.disk.text, model.replace("Real phi", "Real phi(start = 0.1)"));
  const late = hub.client("late");
  await hub.drain();
  insert(late, "Real w", "(start = 0)");
  await hub.drain();
  assert.match(hub.disk.text, /Real w\(start = 0\);/);
  for (const page of [a, b, late]) {
    assert.equal(page.text, hub.disk.text);
    assert.equal(page.status().head, "saved");
  }
  assert.deepEqual(hub.kept, []);
});

test("a file changed between reading and writing is never written over", async () => {
  const hub = shared(),
    a = hub.client("a");
  await hub.drain();
  const theirs = model.replace("Real w;", "Real omega;");
  hub.disk.meanwhile = theirs;
  insert(a, "Real phi", "(start = 0.1)");
  await hub.drain();
  assert.equal(hub.disk.text, theirs);
  assert.match(hub.kept[0], /start = 0\.1/);
});

test("what a file can't hold is refused and leaves the text as it was", () => {
  const hub = shared(),
    a = hub.scope("a");
  const base = hub.host.order.position;
  const sign = "it has a character that a text file can't hold";
  for (const [words, why] of [
    ["\0", sign],
    ["\ud800", sign],
    ["x".repeat(8 << 20), "it would be larger than 8 MB"],
  ]) {
    const step = ChangeSet.of({ from: 0, insert: words }, model.length).toJSON();
    assert.deepEqual(hub.host.handle(a, "steps", { ...base, steps: [step] }), { status: 422, body: { why } });
  }
  const unread = hub.host.handle(a, "steps", { ...base, steps: [["not a change"]] });
  assert.deepEqual(unread, { status: 422, body: { why: undefined } });
  assert.equal(hub.host.head().version, 0);
  assert.equal(hub.disk.writes, 0);
});

test("a gesture that the file can't hold goes as a whole, and what was done before it is saved", async () => {
  const hub = shared(),
    session = hub.client("a");
  await hub.drain();
  insert(session, "Real phi", "(start = 0.1)");
  let { editor } = session.state;
  const gesture = ["Real x;", "\0", "Real y;"].map((words) => {
    const tr = editor.update({ changes: { from: 0, insert: words } });
    editor = tr.state;
    return tr;
  });
  session.editBatch(gesture);
  await hub.drain();
  const saved = model.replace("Real phi", "Real phi(start = 0.1)");
  assert.equal(hub.disk.text, saved);
  assert.equal(session.text, saved);
  assert.deepEqual(hub.kept, [`Real y;Real x;${saved}`]);
  insert(session, "Real phi", " ");
  await hub.drain();
  assert.equal(hub.disk.text, saved.replace("Real phi", "Real phi "));
});

test("a batch asked twice is applied once", () => {
  const hub = shared(),
    a = hub.scope("a");
  const request = {
    ...hub.host.order.position,
    batch: "one",
    steps: [ChangeSet.of({ from: 0, insert: "// swing\n" }, model.length).toJSON()],
  };
  assert.equal(hub.host.handle(a, "steps", request).status, 200);
  assert.deepEqual(hub.host.handle(a, "steps", request).body?.version, 1);
  assert.equal(hub.disk.text, `// swing\n${model}`);
  assert.equal(hub.disk.writes, 1);
});

test("who may not edit is refused, and a file that can't be read answers busy", () => {
  const hub = shared();
  hub.revoked.add("b");
  assert.equal(hub.host.handle(hub.scope("b"), "join", {}).status, 403);
  hub.disk.gone = true;
  const busy = hub.host.handle(hub.scope("a"), "join", {});
  assert.deepEqual([busy.status, busy.body], [409, { busy: true }]);
});

test("a file's mark and mixed line ends survive editing, and an end that isn't one is refused", () => {
  const text = "\ufeffmodel A\r\n  Real x;\n  Real y;\rend A;";
  const state = fileText.read(text);
  assert.equal(fileText.write(state), text);
  const at = state.editor.doc.toString().indexOf("  Real y;");
  const added = formatted(ChangeSet.of({ from: at, insert: "  Real z;\n" }, state.editor.doc.length), [
    [at + "  Real z;".length, "\r\n"],
  ]);
  const wire = JSON.parse(JSON.stringify(fileText.encode(added)));
  const next = fileText.apply(state, fileText.decode(wire), "peer");
  assert.equal(fileText.write(next), "\ufeffmodel A\r\n  Real x;\n  Real z;\r\n  Real y;\rend A;");
  for (const breaks of [[[99, "\n"]], [[0, " "]], "no"])
    assert.throws(() => fileText.decode({ delta: added.toJSON(), breaks }), RangeError);
});

/** A file on disk and its live copies, as a host makes them. */
function onDisk(t: TestContext, text: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "live-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = path.join(root, "script.jl");
  fs.writeFileSync(at, text);
  const kept: string[] = [];
  const events: Record<string, unknown>[] = [];
  const read = () => fs.readFileSync(at, "utf8");
  const open = (allowed: (actor: string) => boolean = () => true) =>
    liveFile({
      workspace: root,
      path: "script.jl",
      read,
      write(next, unchanged) {
        unchanged();
        fs.writeFileSync(at, next);
      },
      keep: (copy) => kept.push(copy) > 0,
      allowed: (scope) => allowed(scope.actor),
      emit: (event) => events.push(event),
    });
  const scope = { workspace: root, window: "one", actor: "first", document: "script.jl" };
  return { at, kept, events, open, read, scope };
}

test("a change made outside joins the live text as a step: what is being typed stays", (t) => {
  const start = "\ufeffk = 1\r\ngain = 2\r\nt = 0:0.01:5\r\n";
  const disk = onDisk(t, start),
    doc = disk.open(),
    { scope, events } = disk;
  // someone types on the first line; the step reaches the file
  const base = doc.order.position;
  const typed = ChangeSet.of({ from: 5, insert: "0" }, fileText.read(start).editor.doc.length);
  assert.equal(doc.handle(scope, "steps", { ...base, steps: [typed.toJSON()] }).status, 200);
  // another app saves the file it had read, its own line changed
  const theirs = disk.read().replace("gain = 2", "gain = 2.5  # tuned\r\nk2 = 7");
  events.length = 0;
  fs.writeFileSync(disk.at, theirs);
  doc.refresh();
  assert.deepEqual(types(events), ["live-steps", "live-saved"], "a step to everyone, not a restart");
  assert.equal(doc.content(), theirs);
  assert.equal(doc.head().epoch, base.epoch);
  assert.equal(doc.head().saved, true);
  assert.deepEqual(disk.kept, [], "nothing was displaced");
  // a step made before that save is told what it missed, and isn't lost
  const late = doc.handle(scope, "steps", { ...base, version: 1, steps: [typed.toJSON()] });
  assert.equal(late.status, 409);
  assert.equal(((late.body?.steps ?? []) as unknown[]).length, 1);
});

test("a line typed here never leaves without a copy of the text as it was", (t) => {
  const start = "k = 1\ngain = 2\n";
  const disk = onDisk(t, start),
    doc = disk.open();
  const save = (text: string) => {
    fs.writeFileSync(disk.at, text);
    doc.refresh();
    assert.equal(doc.content(), text);
  };
  // nobody has typed yet: the file is its writer's own
  save("k = 1\ngain = 3\n");
  const typed = ChangeSet.of({ from: doc.size(), insert: "mine = 4\n" }, doc.size());
  assert.equal(doc.handle(disk.scope, "steps", { ...doc.head(), steps: [typed.toJSON()] }).status, 200);
  // a program that read the file since changes it and leaves that line
  save("k = 1\ngain = 5\nmine = 4\n");
  assert.deepEqual(disk.kept, []);
  // another saves the copy it had read before the line was typed
  save("k = 1\ngain = 6\n");
  assert.deepEqual(disk.kept, ["k = 1\ngain = 5\nmine = 4\n"]);
});

test("endings and a last line that change outside still arrive whole", (t) => {
  for (const [before, after] of [
    ["a\nb\nc\n", "a\r\nb\r\nc\r\n"],
    ["a\nb", "a\nb\n"],
    ["a\nb\n", "a\nb"],
    ["", "a\n"],
    ["one\ntwo\nthree\n", "three\none\n"],
  ]) {
    const disk = onDisk(t, before),
      doc = disk.open();
    fs.writeFileSync(disk.at, after);
    doc.refresh();
    assert.equal(doc.content(), after, JSON.stringify([before, after]));
    assert.equal(disk.events[0]?.type, "live-steps", JSON.stringify([before, after]));
  }
});

test("a text that keeps no line of the file is another one: the pages start again from it", (t) => {
  for (const after of ["", "using Plots\nplot(sin)\n"]) {
    const disk = onDisk(t, "k = 1\ngain = 2\n"),
      doc = disk.open();
    const { epoch } = doc.head();
    fs.writeFileSync(disk.at, after);
    doc.refresh();
    assert.equal(doc.content(), after);
    assert.deepEqual(types(disk.events), ["live-resync"]);
    assert.equal(doc.head().epoch, epoch + 1);
  }
});

test("mixed separators survive a joined empty line and a fresh editor", (t) => {
  for (const bom of ["", "\ufeff"])
    for (const tail of ["", "\r\n"]) {
      const disk = onDisk(t, `${bom}a\rb\nc${tail}`),
        doc = disk.open();
      function edit(from: number, to: number, insert: string, length: number) {
        const change = ChangeSet.of({ from, to, insert }, length);
        assert.equal(doc.handle(disk.scope, "steps", { ...doc.head(), steps: [change.toJSON()] }).status, 200);
        assert.equal(doc.head().saved, true);
      }
      edit(2, 3, "", doc.size());
      assert.equal(disk.read(), `${bom}a\r\n\nc${tail}`);
      const reopened = disk.open();
      assert.equal(reopened.size(), doc.size());
      edit(2, 2, "x", reopened.size());
      assert.equal(disk.read(), `${bom}a\r\nx\nc${tail}`);
    }
});

test("a failed write is held, retried and recovered before replacement", (t) => {
  const start = "\ufeffx = 1\r\ny = 2\nz = 3";
  const disk = onDisk(t, start),
    { scope } = disk,
    doc = disk.open((actor) => actor === "first");
  const body = { ...doc.head(), steps: [ChangeSet.of({ from: 0, insert: "a" }, doc.size()).toJSON()], batch: "one" };
  assert.equal(doc.handle({ ...scope, actor: "peer" }, "steps", body).status, 403);
  fs.chmodSync(disk.at, 0o444);
  const acceptance = doc.handle(scope, "steps", body);
  assert.equal(acceptance.status, 200);
  assert.deepEqual(acceptance.body, { session: body.session, epoch: body.epoch, version: body.version + 1 });
  assert.equal(doc.handle(scope, "steps", body).status, 200);
  assert.equal(doc.handle(scope, "join", {}).body?.saved, false);
  assert.equal(disk.read(), start);
  fs.chmodSync(disk.at, 0o644);
  assert.equal(doc.handle(scope, "save", body).status, 409);
  assert.equal(doc.handle(scope, "leave", { ...body, flush: true }).status, 409);
  assert.equal(disk.read(), start);
  assert.equal(doc.handle(scope, "save", doc.head()).body?.saved, true);
  assert.equal(disk.read(), start.replace("x", "ax"));
  fs.chmodSync(disk.at, 0o444);
  doc.handle(scope, "steps", { ...doc.head(), steps: [ChangeSet.of({ from: 0, insert: "b" }, doc.size()).toJSON()] });
  const held = doc.head();
  const failure = doc.handle(scope, "leave", { ...held, flush: true });
  assert.deepEqual(failure.body, doc.head());
  assert.equal(failure.body?.saved, false);
  fs.chmodSync(disk.at, 0o644);
  fs.writeFileSync(disk.at, "replaced");
  assert.equal(doc.handle(scope, "leave", { ...held, flush: true }).status, 409);
  assert.equal(doc.handle(scope, "save", { ...held, version: 0 }).status, 409);
  assert.equal(disk.read(), "replaced");
  const success = doc.handle(scope, "leave", { ...doc.head(), flush: true });
  assert.deepEqual(success.body, doc.head());
  assert.equal(success.body?.saved, true);
  assert.equal(doc.head().epoch, 2);
  assert.equal(doc.content(), "replaced");
  assert.ok(disk.kept.includes(start.replace("x", "bax")));
  assert.equal(doc.handle(scope, "steps", body).body?.resync, true);
  fs.unlinkSync(disk.at);
  assert.equal(doc.handle(scope, "steps", body).status, 409);
  assert.ok(!fs.existsSync(disk.at));
});
