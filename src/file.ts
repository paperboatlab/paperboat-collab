// The host's side of one shared file: an ordered session over the file on disk. It writes after every accepted batch,
// only over what it last read; a change from outside joins the live text as a step, so what people are typing stays.
// The host reads and writes the file, keeps recovery copies and says who may edit.
import { ChangeSet } from "@codemirror/state";
import type { CodeChange } from "./code.js";
import { type Batch, matchesPosition, OrderedSession, type Scope } from "./core.js";
import { common, diff } from "./diff.js";
import type { Adapter } from "./document.js";
import { LIMIT, unfit } from "./fit.js";
import { type Hold, held } from "./hold.js";
import { type Break, type FileText, fileText } from "./text.js";
import { type Answer, type LiveRoute, STEPS } from "./transport.js";

export { LIMIT, unfit };

export type LiveFileOptions = {
  /** The shared folder, as every scope of this file names it. */
  workspace: string;
  /** The file's path in it, as the pages name it. */
  path: string;
  /** Where the file is on disk, when other programs write it too (the app's own window, for one): each change is then
   *  made while the file is held (./hold), from reading it to writing it. The whole process waits for another's hold: a
   *  few milliseconds, and 5 seconds for one that a crash left behind. */
  file?: string;
  /** The file's text now; throws when it can't be shared (gone, a link, too large). */
  read(): string;
  /** Replaces the file, calling `unchanged` just before: it throws when the file isn't what was last read. */
  write(text: string, unchanged: () => void): void;
  /** Keeps `text` as a recovery copy; false when it couldn't. */
  keep(text: string): boolean;
  /** Asked on every request. */
  allowed(scope: Scope): boolean;
  /** To every window on this file but `except`. */
  emit(event: Record<string, unknown>, except?: string): void;
};

/** What a file's text means: the document pages share, and the text of the file for it. */
export type FileFormat<S, O> = {
  adapter: Adapter<S, O>;
  /** The document in the file's text. */
  read(text: string): S;
  /** The file's text for a document. */
  serialize(state: S): string;
  size(state: S): number;
  /** Whether `stored`, read back after a write, is `state`. */
  verify?(state: S, stored: S): boolean;
  /** What turns `from` into `to`, when the file changed outside; nothing: everybody starts again. */
  change?(from: S, to: S): O | undefined;
  /** What has to go from `state` before the file can hold it as it is. */
  tidy?(state: S): O | undefined;
};

type Fields = Record<string, unknown>;
const reply = (status: number, body: Fields = {}): Answer => ({ status, body });

/** What turns the live text `from` into `to`, as a step the others can apply: whole lines that differ, each less what
 *  its two forms share at its ends, so a caret stays where it was. None when `to` keeps not one line of `from`: that
 *  is another text, so pages start again from it and keep what they had not sent. */
function between(from: FileText, to: FileText) {
  const said = (s: FileText) => s.editor.doc.toString().split("\n");
  const had = new Set(said(from).filter((line) => line.trim()));
  if (had.size && !said(to).some((line) => had.has(line))) return;
  const lines = ({ editor, endings, eol }: FileText) =>
    editor.doc
      .toString()
      .split("\n")
      .map((line, i, all) => (i < all.length - 1 ? line + (endings[i] ?? eol) : line));
  const old = from.editor.doc,
    at = (line: number) => (line < old.lines ? old.line(line + 1).from : old.length);
  const changes: { from: number; to: number; insert: string }[] = [],
    breaks: Break[] = [];
  let grown = 0;
  for (const hunk of diff(lines(from), lines(to))) {
    const a = at(hunk.from),
      b = at(hunk.to),
      was = old.sliceString(a, b),
      now = hunk.with.map((l) => l.replace(/\r\n?|\n$/, "\n")).join("");
    const { head, tail } = common(was, now);
    if (head < was.length - tail || head < now.length - tail)
      changes.push({ from: a + head, to: b - tail, insert: now.slice(head, now.length - tail) });
    // the line breaks of what came, at their places in the new text
    let pos = a + grown;
    for (const line of hunk.with) {
      const eol = /(\r\n|\r|\n)$/.exec(line)?.[0];
      pos += line.length - (eol?.length ?? 0);
      if (eol) breaks.push([pos++, eol]);
    }
    grown += now.length - was.length;
  }
  return fileText.decode({ delta: ChangeSet.of(changes, old.length).toJSON(), breaks });
}

/** A file of text, as it is. */
const textFile: FileFormat<FileText, CodeChange> = {
  adapter: fileText,
  read: fileText.read,
  serialize: fileText.write,
  size: (s) => s.editor.doc.length,
  verify: (state, stored) =>
    state.bom === stored.bom &&
    state.editor.doc.eq(stored.editor.doc) &&
    fileText.write(stored) === fileText.write(state),
  change: between,
  // A byte order mark has no meaning inside a file. When it comes first, it would be read as the file's own.
  tidy({ bom, editor: { doc } }) {
    const marks = bom ? 0 : (/^\ufeff*/.exec(doc.line(1).text)?.[0].length ?? 0);
    return marks ? ChangeSet.of({ from: 0, to: marks }, doc.length) : undefined;
  },
};

/** The live copy of one file: of its text, or of the document `format` reads in it. */
export function liveFile<S = FileText, O = CodeChange>(o: LiveFileOptions & { format?: FileFormat<S, O> }) {
  const format = o.format ?? (textFile as unknown as FileFormat<S, O>);
  const { adapter } = format;
  // where the file is: a rename or a move changes it (`moved`)
  let path = o.path,
    at = o.file;
  // the window a change from outside comes by; a page's window is a UUID
  const disk: Scope = { workspace: o.workspace, document: path, window: "disk", actor: "disk" };
  const order = new OrderedSession<unknown>({
    workspace: o.workspace,
    document: o.path,
    session: crypto.randomUUID(),
    allowed: (s) => s === disk || o.allowed(s),
  });
  let raw = o.read(),
    state = format.read(raw),
    written = 0,
    sequence = 0,
    holding: Hold | undefined, // while a request that may write is served
    // the file as it last came from outside, and the lines of the live text that weren't in it: those typed here
    outside = raw,
    owed = false; // it was moved: what waited is still to be written, and its pages to hear how it stands
  const typed = new Set<string>();
  const head = () => ({
    path,
    session: order.id,
    epoch: order.epoch,
    version: order.version,
    sequence,
    saved: written === order.version,
    ...(written !== order.version && { why: "Write failed. Retry Save or download a copy." }),
  });
  const snapshot = () => ({ ...head(), text: adapter.write(state) });
  // A recovery copy is never a successful save.
  const keep = (text: string) => o.keep(format.serialize(adapter.read(text)));

  /** A change by none of the pages goes to everyone as a step. */
  function step(op: O, applied = adapter.apply(state, op, "peer")) {
    const steps = [adapter.encode(op)];
    const result = order.submit(disk, { ...order.position, steps }, () => {
      state = applied;
      return true;
    });
    if (result.kind !== "accepted") return false;
    o.emit({ type: "live-steps", ...head(), from: result.from, steps });
    return true;
  }

  // A change from outside (another app's save, a run, the host's editor) is a change like anybody's: what people are
  // typing stays.
  function fold(next: string) {
    const op = written === order.version ? format.change?.(state, format.read(next)) : undefined;
    if (op === undefined) return false;
    const applied = adapter.apply(state, op, "peer");
    if (format.serialize(applied) !== next) return false; // more than lines changed (a byte order mark)
    if (!step(op, applied)) return false;
    raw = next;
    written = order.version;
    sequence++;
    o.emit({ type: "live-saved", ...head() });
    return true;
  }

  function tidy() {
    const op = format.tidy?.(state);
    if (op !== undefined) step(op);
  }

  /** Whether `next` is without a line that was typed here: a program saving what it had read before it was. */
  function drops(next: string) {
    const had = new Set(outside.split("\n")),
      will = new Set(next.split("\n"));
    const now = format.serialize(state).split("\n");
    for (const line of now) if (!had.has(line)) typed.add(line);
    return now.some((line) => typed.has(line) && !will.has(line));
  }

  /** Runs `work` with the file held, from reading it to writing it (./hold), where other programs write it too. */
  function whileHeld<T>(work: () => T): T {
    if (at === undefined || holding) return work();
    return held(at, (hold) => {
      holding = hold;
      try {
        return work();
      } finally {
        holding = undefined;
      }
    });
  }

  /** After a move: a write that failed is made where the file is now, and its pages hear how it stands. */
  function settle() {
    owed = false;
    if (written !== order.version) return whileHeld(persist);
    sequence++;
    o.emit({ type: "live-saved", ...head() });
  }

  /** Takes in what the file holds now. Throws when it can't be read, or what would be lost can't be kept. */
  function refresh() {
    const next = o.read();
    if (next === raw) {
      if (owed) settle();
      return;
    }
    // nothing typed leaves without a copy: neither a draft the file doesn't have, nor a line this change drops
    const dropped = drops(next);
    if ((written !== order.version || dropped) && !keep(adapter.write(state))) throw new Error("Recovery unavailable");
    outside = next;
    if (fold(next)) return;
    state = format.read(next);
    raw = next;
    order.reset();
    written = 0;
    o.emit({ type: "live-resync", ...snapshot() });
  }

  function persist() {
    if (written === order.version) return;
    try {
      const text = format.serialize(state);
      o.write(text, () => {
        holding?.keep();
        if (o.read() !== raw) throw new Error("Replaced");
        if (holding?.stands() === false) throw new Error("Held by another program");
      });
      raw = text;
      const stored = o.read();
      if (stored !== text || (format.verify && !format.verify(state, format.read(stored))))
        throw new Error("Replaced during write");
      written = order.version;
    } catch {
      try {
        keep(adapter.write(state));
      } catch {
        // the draft stays in memory, and Save stays available
      }
    }
    sequence++;
    o.emit({ type: written === order.version ? "live-saved" : "live-held", ...head() });
  }

  function handle(scope: Scope, route: LiveRoute, b: Fields): Answer {
    if (!order.permits(scope)) return reply(403);
    if (route === "leave" && !b.flush) return reply(200);
    const act = () => answer(scope, route, b);
    return /^(steps|save|leave)$/.test(route) ? whileHeld(act) : act();
  }

  function answer(scope: Scope, route: LiveRoute, b: Fields): Answer {
    try {
      if (route === "keep" && typeof b.text === "string") return reply(200, { kept: keep(b.text) });
      refresh();
    } catch {
      return reply(409, { busy: true });
    }
    if (route === "join") return reply(200, { ...snapshot(), receipt: order.receipt(scope) });
    if (b.session !== order.id) return reply(409);
    if (route === "save" || route === "leave") {
      if (!matchesPosition(order.position, b)) return reply(409);
      persist();
      return reply(200, head());
    }
    if (route !== "steps" || !Array.isArray(b.steps) || b.steps.length > STEPS) return reply(400);
    let result: ReturnType<typeof order.submit>, why: string | undefined;
    try {
      result = order.submit(scope, b as Batch<unknown>, (steps) => {
        const ops = steps.map((v) => adapter.decode(v));
        const next = adapter.applyBatch
          ? adapter.applyBatch(state, ops, "peer")
          : ops.reduce((s, op) => adapter.apply(s, op, "peer"), state);
        const text = format.serialize(next);
        why = unfit(text);
        if (why) throw new RangeError(why);
        state = next;
        return true;
      });
    } catch {
      return reply(422, { why });
    }
    switch (result.kind) {
      case "accepted":
        o.emit({ type: "live-steps", ...head(), from: result.from, steps: b.steps }, scope.window);
        tidy();
        persist();
        return reply(200, { ...order.position, version: result.version });
      case "duplicate":
      case "current":
        return reply(200, { ...order.position, version: result.version });
      case "behind":
        return reply(409, result);
      case "resync":
        return reply(409, { resync: true, ...snapshot() });
      default:
        return reply(409);
    }
  }

  /** The file was renamed or moved to `to`: this is its live copy, with its session, steps and history, as before. The
   *  app's `read`, `write` and `keep` find it at its new place; `file` is where that is on disk, given `o.file`. A write
   *  that failed is made there at the next look (`refresh`). */
  function moved(to: string, file = at) {
    order.moved(to);
    path = disk.document = to;
    at = file;
    owed = true;
  }

  const size = () => format.size(state),
    content = () => format.serialize(state);
  return { order, handle, refresh, head, size, content, moved };
}
export type LiveFile = ReturnType<typeof liveFile>;
