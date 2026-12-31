// No test runs with the person's own folders (test/ownFolders.ts): a direct run is given folders of its own, every
// test that starts something imports it, and an environment made by hand starts from the test's folders.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { folders, personal } from "./ownFolders.ts";

const { homedir, uid } = os.userInfo();
const dir = path.dirname(fileURLToPath(import.meta.url));
/** A person's own shell, as far as folders go. */
const theirs = { PATH: process.env.PATH, HOME: homedir, XDG_RUNTIME_DIR: `/run/user/${uid}` };

test("the person's folders are told from a test's own", () => {
  assert.deepEqual(personal(theirs), ["HOME", "PAPERBOAT_HOME", "PAPERBOAT_RUNTIME_DIR", "XDG_RUNTIME_DIR"]);
  const own = { ...folders, XDG_RUNTIME_DIR: `/run/user/${uid}/pb-sandbox/0123` }; // scripts/sandbox.sh's
  assert.deepEqual(personal(own), []);
  const left = {
    XDG_CONFIG_HOME: path.join(homedir, ".config"),
    PAPERBOAT_LAUNCHER_SOCKET: `/run/user/${uid}/paperboat/launcher.sock`,
    PAPERBOAT_DATA_DIR: path.join(homedir, ".local/share/paperboat/data"),
  };
  assert.deepEqual(personal({ ...own, ...left }), Object.keys(left));
  assert.deepEqual(personal({ ...own, PAPERBOAT_BIN: path.join(homedir, ".local/share/paperboat/bin/paperboat") }), []);
  assert.deepEqual(personal({ ...own, PAPERBOAT_HOME: `/tmp/paperboat-${uid}` }), ["PAPERBOAT_HOME"]);
});

test("a test run from a person's shell has folders of its own, and they go with it", () => {
  const module = JSON.stringify(new URL("./ownFolders.ts", import.meta.url).href);
  // ones that run on: a paperboatd that a CLI starts, and the pause process podman keeps, which names no folder
  const leave = `const start = (name) => { const p = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", name], { detached: true, stdio: "ignore" }); p.unref(); return p; }; start(folders.HOME + "/left"); const tmp = folders.XDG_RUNTIME_DIR + "/libpod/tmp"; fs.mkdirSync(tmp, { recursive: true }); fs.writeFileSync(tmp + "/pause.pid", String(start("paused-${process.pid}").pid))`;
  const script = `import { spawn } from "node:child_process"; import fs from "node:fs"; import { folders, personal } from ${module}; ${leave}; console.log(JSON.stringify([folders, personal(process.env), process.env.PAPERBOAT_BACKENDS]))`;
  const env = { ...theirs, XDG_CONFIG_HOME: path.join(homedir, ".config") };
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" });
  const [given, left, backends] = JSON.parse(out) as [Record<string, string>, string[], string];
  assert.deepEqual(left, []);
  assert.equal(backends, "native"); // no containers in a throwaway folder
  for (const folder of Object.values(given)) {
    assert.match(folder, /^\/tmp\/pb-test-/);
    assert.ok(!fs.existsSync(folder), `${folder} is left behind`);
  }
  const running = execFileSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" });
  assert.ok(!running.includes(`${given.HOME}/left`), "what the test started still runs");
  assert.ok(!running.includes(`paused-${process.pid}`), "the pause process still runs");
});

// what starts a server, a program or a browser, or holds a socket
const STARTS =
  /^(node:)?(child_process|net|http|https|http2|dgram)$|^(playwright|playwright-core|@playwright\/test|ws)$/;
const IMPORT =
  /^[ \t]*(?:import|export)\b(?!\s+type\b)(?:[^"';]*?\bfrom)?\s*["']([^"'\n]+)["']|\bimport\(\s*["']([^"'\n]+)["']/gm;
const tests = fs
  .readdirSync(dir, { recursive: true, encoding: "utf8" })
  .filter((f) => /\.test\.(ts|tsx|mjs)$/.test(f))
  .map((f) => path.join(dir, f));

/** Every file and package `file` runs, by its imports and theirs. */
function runs(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  // a package's name, or a module written inside a string
  if (!/\.(ts|tsx|mjs|js)$/.test(file) || !path.isAbsolute(file) || !fs.existsSync(file)) return seen;
  for (const [, plain, dynamic] of fs.readFileSync(file, "utf8").matchAll(IMPORT)) {
    const spec = plain ?? dynamic;
    runs(spec.startsWith(".") ? path.resolve(path.dirname(file), spec) : spec, seen);
  }
  return seen;
}

test("every test that starts something imports ownFolders.ts, itself or through what it imports", () => {
  const own = path.join(dir, "ownFolders.ts");
  const bare = tests.filter((file) => {
    const all = runs(file);
    return !all.has(own) && [...all].some((m) => STARTS.test(m));
  });
  assert.deepEqual(
    bare.map((f) => path.relative(dir, f)),
    [],
  );
});

// an `env` written out, with nothing spread into it, in a call that starts a program
const BY_HAND = /\b(spawn|exec|fork)\w*\([^;]*?\benv:\s*\{(?![^{}]*\.\.\.)/;

test("an environment made by hand starts from the test's own folders", () => {
  const byHand = fs
    .readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(ts|tsx|mjs)$/.test(f) && BY_HAND.test(fs.readFileSync(path.join(dir, f), "utf8")));
  assert.deepEqual(byHand, [], "start it with ...folders (test/ownFolders.ts)");
});
