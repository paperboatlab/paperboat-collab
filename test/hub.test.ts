import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { hubPath } from "@paperboatlab/collab/hub";

/** A hub holding `files`. */
function hub(t: TestContext, files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hub-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries({ ".paperboat/hub.toml": 'id = "h_furuta"\n', ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}

test("the hub's own files are edited, never a hidden one, a hub's inside it or a package's", (t) => {
  const root = hub(t, {
    ".paperboat/hub.toml": 'id = "h_furuta"\n\n[packages]\ngains = { path = "lib/gains" }\n',
    "other/.paperboat/hub.toml": 'id = "h_other"\n',
  });
  for (const file of ["main.jl", "sim/pendulum.jl", "Project.toml"])
    assert.equal(hubPath(root, file), path.join(root, file), file);
  for (const file of [
    ".env",
    ".git/config",
    "sim/.cache/x.jl",
    "packages/mytools/src/mytools.jl",
    "Lib/Gains/gains.jl",
    "other/a.jl",
    "../secret.jl",
    "sim//x",
    "/etc/passwd",
  ])
    assert.throws(() => hubPath(root, file), file);
});

test("while the hub's own file can't be read, its packages stay closed: by the last list read, else all of it", (t) => {
  const own = ".paperboat/hub.toml";
  const toml = 'id = "h_furuta"\n\n[packages]\ngains = { path = "lib/gains" }\nplant = { path = "linked" }\n';
  const files = { "main.jl": "k = 1\n", "lib/gains/gains.jl": "g = 1\n", "code/plant/plant.jl": "p = 1\n" };
  const root = hub(t, { [own]: toml, ...files });
  fs.symlinkSync(path.join(root, "code/plant"), path.join(root, "linked"));
  const closed = ["lib/gains/gains.jl", "code/plant/plant.jl"]; // the second as where the named link leads
  const rules = () => {
    assert.ok(hubPath(root, "main.jl"));
    for (const file of closed) assert.throws(() => hubPath(root, file), /packages/, file);
  };
  rules();
  const at = path.join(root, own);
  for (const lose of [() => fs.writeFileSync(at, ""), () => fs.rmSync(at), () => fs.mkdirSync(at)]) {
    lose();
    rules();
  }
  // a hub whose file was never read: nothing is edited
  const unread = hub(t, { ...files });
  fs.writeFileSync(path.join(unread, own), "");
  for (const file of ["main.jl", ...closed]) assert.throws(() => hubPath(unread, file), /can't be read/, file);
});
