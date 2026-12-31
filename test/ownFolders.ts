// A test's own folders, never the person's: whoever runs a test may have Paperboat running, and the runtime and data
// folders hold their sockets, their stations' records and their hubs. A test or a helper that starts a server, a program
// or a browser imports this; test/ownFolders.test.ts fails for one that doesn't. Imported, it moves what would be the
// person's to a folder of this run's own (a sandbox's folders are its own already, and stay), and fails the
// test where something of the person's is left.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// the person's, from the system's list of users: HOME may say anything
const { homedir, uid } = os.userInfo();
const RUNTIME = `/run/user/${uid}`;
const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + path.sep);
const real = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p));

/** What every started thing is given, and where in the run's own folder. A socket's path holds about 100 characters,
 *  so these stay short. */
const GIVEN = {
  HOME: "home",
  PAPERBOAT_HOME: "paperboat",
  PAPERBOAT_RUNTIME_DIR: "run/paperboat",
  XDG_RUNTIME_DIR: "run",
};
/** Programs and inputs a test runs or reads, not folders it works in (the ones scripts/sandbox.sh keeps). */
const KEPT = ["PAPERBOATD", "PAPERBOAT_BIN", "PAPERBOAT_EXAMPLES_DIR", "PAPERBOAT_DOWNLOADS"];

function theirs(name: string, value: string): boolean {
  const p = real(value);
  if (name === "HOME") return p === real(homedir);
  // a sandbox's runtime folder lies in the person's, in pb-sandbox
  if (inside(p, RUNTIME)) return !inside(p, `${RUNTIME}/pb-sandbox`);
  const whole = {
    XDG_CONFIG_HOME: ".config",
    XDG_DATA_HOME: ".local/share",
    XDG_STATE_HOME: ".local/state",
    XDG_DOCUMENTS_DIR: "Documents",
  }[name];
  if (whole) return p === real(path.join(homedir, whole));
  return [".local/share/paperboat", ".config/paperboat", "Documents/paperboat"]
    .map((d) => path.join(homedir, d))
    .concat(`/tmp/paperboat-${uid}`)
    .some((dir) => inside(p, real(dir)));
}

/** What in `env` would take a program to the person's own folders: a given variable unset or theirs, another one theirs. */
export function personal(env: NodeJS.ProcessEnv): string[] {
  const given = Object.keys(GIVEN).filter((name) => !env[name] || theirs(name, env[name]));
  const others = Object.entries(env).filter(
    ([name, value]) =>
      /^(XDG|PAPERBOAT)_/.test(name) &&
      !(name in GIVEN) &&
      !KEPT.includes(name) &&
      value?.startsWith("/") &&
      theirs(name, value),
  );
  return [...given, ...others.map(([name]) => name)];
}

/** Fails where a program started with `env` would reach the person's own folders: for an environment made by hand. */
export function assertOwnFolders(env: NodeJS.ProcessEnv) {
  const found = personal(env);
  assert.deepEqual(
    found,
    [],
    `this test would run with your own folders (${found.join(", ")}): see test/ownFolders.ts`,
  );
}

/** What still runs of a run: the programs that name `run` in their command line, which is this run's alone, and the
 *  pause process podman keeps for the run's runtime folder, which names nothing and has its number written there. */
function running(run: string): number[] {
  const { stdout } = spawnSync("ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8" });
  const file = `${run}/run/libpod/tmp/pause.pid`;
  const pause = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0;
  return (stdout ?? "")
    .split("\n")
    .filter((line) => line.includes(`${run}/`) || Number.parseInt(line, 10) === pause)
    .map((line) => Number.parseInt(line, 10));
}

/** Stops what a test's programs left running, a paperboatd above all, and waits a few seconds at most until it is gone:
 *  one that still ran would write the folder again. */
function stop(run: string) {
  for (const pid of running(run))
    try {
      process.kill(pid);
    } catch {
      // it ended by itself
    }
  for (let i = 0; i < 100 && running(run).length; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}

const move = personal(process.env);
if (move.length) {
  // not os.tmpdir(): a Mac's is too long for a socket, and a TMPDIR may be
  const run = fs.mkdtempSync("/tmp/pb-test-");
  process.on("exit", () => {
    stop(run);
    fs.rmSync(run, { recursive: true, force: true });
  });
  // no container from a run outside a sandbox: its image would be pulled into this run's folder, which can't remove it
  if (move.includes("HOME")) process.env.PAPERBOAT_BACKENDS ??= "native";
  for (const name of move) {
    const own = GIVEN[name as keyof typeof GIVEN];
    if (!own) {
      delete process.env[name];
      continue;
    }
    const folder = path.join(run, own);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    process.env[name] = folder;
  }
}
assertOwnFolders(process.env);

/** The four folder variables as this test has them: what an environment made by hand starts from. */
export const folders = Object.fromEntries(Object.keys(GIVEN).map((name) => [name, process.env[name] as string]));
