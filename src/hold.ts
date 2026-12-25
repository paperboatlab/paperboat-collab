// The hold of a file that several programs write: a share's live text here, and the servers of the apps' own windows.
// Whoever reads a file and writes back what came of it holds it from the one to the other, so neither writes over what
// the other wrote in between. The hold is a file beside it, `.<name>.writing`, which only one can make; it stands for a
// few milliseconds. The programs agree on it in Paperboat's include/paperboat/files/files.hpp (class Hold): none of it
// may change here alone. A results file (.pbr) has none: that name is the folder its writer works in.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** How long a hold's words may stay the same before it is taken away: its maker crashed. Counted here, from when it was
 *  first seen: the file's age is by the clock of the disk it lies on, another computer's on a network drive, and a hold
 *  that was just made could look old by it. */
const LEFT_MS = 5000;

const nap = new Int32Array(new SharedArrayBuffer(4));

/** What the hold at `mark` says: a few words in a plain file. Whatever else has that name says nothing, for a hub may
 *  come from anywhere: a long file is read no further, a link isn't followed, and a pipe isn't waited for. */
const saidIn = (mark: string) => {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  let fd: number | undefined;
  try {
    fd = fs.openSync(mark, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) return "";
    const words = Buffer.alloc(100);
    return words.toString("utf8", 0, fs.readSync(fd, words, 0, words.length, 0));
  } catch {
    return ""; // gone meanwhile, or a link
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
};

/** Takes away what stands at `mark`, itself and never what it leads to; throws when it can't. */
function clear(mark: string) {
  try {
    fs.rmSync(mark, { force: true });
  } catch (cause) {
    throw new Error(`${path.basename(mark)} is in the way`, { cause });
  }
}

/** The hold's file beside `file`; of a name too long to be put between a dot and its ending, the end. */
function beside(file: string) {
  let name = Buffer.from(path.basename(file));
  if (name.length > 200) {
    let cut = name.length - 200;
    while (((name[cut] ?? 0) & 0xc0) === 0x80) cut++; // not within a letter
    name = name.subarray(cut);
  }
  return path.join(path.dirname(file), `.${name}.writing`);
}

export type Hold = {
  /** Holds the file again when somebody took the hold away; what the file says is compared after. Throws, at once, when
   *  it can't. */
  keep(): void;
  /** Whether nobody took it away: asked right before the file changes. */
  stands(): boolean;
};

/** Runs `work` while this process holds `file`; it waits for another's hold, without going on with anything else. Where
 *  the hold can't be made (a folder nobody may write in, a full disk) `work` may still read, and `keep` says why. */
export function held<T>(file: string, work: (hold: Hold) => T): T {
  if (file.endsWith(".pbr")) return work({ keep: () => undefined, stands: () => true });
  const mark = beside(file),
    mine = randomUUID();
  /** False when there is one. */
  function make() {
    let fd: number;
    try {
      fd = fs.openSync(mark, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    try {
      fs.writeFileSync(fd, mine);
    } catch (error) {
      fs.rmSync(mark, { force: true });
      throw error;
    } finally {
      fs.closeSync(fd);
    }
    return true;
  }
  function take() {
    for (let theirs = "", since = performance.now(); !make(); Atomics.wait(nap, 0, 0, 1)) {
      const is = saidIn(mark);
      if (is !== theirs) [theirs, since] = [is, performance.now()];
      // a folder is no hold, and stays: that is said without the wait
      else if (performance.now() - since > LEFT_MS || fs.lstatSync(mark, { throwIfNoEntry: false })?.isDirectory())
        clear(mark);
    }
  }
  const stands = () => saidIn(mark) === mine;
  const keep = () => {
    if (!stands()) take();
  };
  try {
    take();
  } catch {
    // only read, then: `keep` says why
  }
  try {
    return work({ keep, stands });
  } finally {
    // not one that somebody else made since
    if (stands()) fs.rmSync(mark, { force: true });
  }
}
