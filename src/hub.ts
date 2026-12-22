// What of a shared hub may be edited live: its own files. Never a hidden one, one of a hub inside it, or one of the
// hub's packages, which the host's computer installs.
import fs from "node:fs";
import path from "node:path";

/** What each hub's own file named the last time it could be read. */
const named = new Map<string, string[]>();

/** The folders of the hub's own packages, in lower case: nobody but the host writes in them (Malachite's rule).
 *  `packages/`, and every folder hub.toml names, as written and where a link leads. While the file can't be read (a
 *  synced folder, a permission; an empty one is a sync client's placeholder) the last list read stands; with none, this
 *  throws and nothing of the hub is edited. */
export function packageDirs(root: string): string[] {
  let toml = "";
  try {
    toml = fs.readFileSync(path.join(root, ".paperboat", "hub.toml"), "utf8");
  } catch {
    /* told below */
  }
  if (!toml.trim()) {
    const last = named.get(root);
    if (last) return last;
    throw new Error("The hub's packages can't be told while .paperboat/hub.toml can't be read");
  }
  const real = (abs: string) => {
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  };
  const dirs = ["packages", ...[...toml.matchAll(/path["']?\s*=\s*(["'])(.*?)\1/g)].map((m) => m[2])]
    .map((p) => path.resolve(root, p))
    .flatMap((abs) => [abs, real(abs)])
    .map((abs) => path.relative(root, abs).split(path.sep).join("/").toLowerCase())
    .filter((p) => p && !p.startsWith(".."));
  named.set(root, dirs);
  return dirs;
}

export function inPackages(file: string, packages: string[]) {
  const low = file.toLowerCase();
  return packages.some((d) => low === d || low.startsWith(`${d}/`));
}

/** Where `file` (its path from the hub's root, with `/`) is on disk, when its name is one that may be edited live: no
 *  hidden one, none in a hub of its own or in the hub's packages; an Error that names it otherwise. Whether a plain file
 *  is there, reached through no link, is the caller's to see when it reads it. */
export function hubPath(root: string, file: string, packages?: string[]) {
  const parts = file.split("/");
  if (parts.some((p) => !p || p.startsWith(".") || p.includes("\\"))) throw new Error(`Invalid destination: ${file}`);
  for (let i = 1; i < parts.length; i++)
    if (fs.existsSync(path.join(root, ...parts.slice(0, i), ".paperboat", "hub.toml")))
      throw new Error(`Nested hub: ${file}`);
  if (inPackages(file, packages ?? packageDirs(root))) throw new Error(`A file of the hub's packages: ${file}`);
  return path.join(root, ...parts);
}
