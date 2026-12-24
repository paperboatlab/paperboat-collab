// A text file as one shared document: CodeMirror changes, keeping the file's byte order mark and each line's own end.
// Pages and hosts read the same adapter.
import { type ChangeDesc, ChangeSet, MapMode, type Text, Transaction } from "@codemirror/state";
import { code, type Code, type CodeChange, joined, type Step } from "./code.js";
import { common } from "./diff.js";
import type { Adapter } from "./document.js";

/** `endings`: the end of each line but the last, as the file has it. `delta`: the change that made this state. After a
 *  batch, what was typed over a word is one replacement in it: what an editor keeps of a selection stays out of the
 *  word. `steps`: the changes of the batch, one by one. */
export type FileText = Code & { endings: string[]; delta?: ChangeSet; steps?: Step[] };
/** A line end a change brings: its position in the text after the change, and which it is. */
export type Break = [number, string];

const base = code();
const changes = (op: CodeChange) => (op instanceof Transaction ? op.changes : op);
// The ends travel beside the ChangeSet, which maps text and presence as it is.
const formats = new WeakMap<ChangeSet, Break[]>();

/** `delta` with the line ends it brings. */
export function formatted(delta: ChangeSet, breaks: Break[]) {
  if (breaks.length) formats.set(delta, breaks);
  return delta;
}

/** `change` in whole characters. An input method, or a comparison of two texts, can put one emoji for another by its
 *  second half alone. When somebody else takes that emoji out meanwhile, half a character stays, which no file holds. */
export function whole(change: ChangeSet, doc: Text) {
  const cut = (at: number) => /^[\ud800-\udbff][\udc00-\udfff]$/.test(doc.sliceString(Math.max(0, at - 1), at + 1));
  let halves = false;
  change.iterChangedRanges((from, to) => {
    halves ||= cut(from) || cut(to);
  });
  if (!halves) return change;
  const parts: { from: number; to: number; insert: string }[] = [];
  change.iterChanges((from, to, _a, _b, insert) => {
    const a = cut(from) ? from - 1 : from,
      b = cut(to) ? to + 1 : to,
      was = doc.sliceString(a, b),
      now = doc.sliceString(a, from) + insert + doc.sliceString(to, b),
      { head, tail } = common(was, now);
    parts.push({ from: a + head, to: b - tail, insert: now.slice(head, now.length - tail) });
  });
  return formatted(ChangeSet.of(parts, change.length), formats.get(change) ?? []);
}

/** Where a line end is after a change, or nothing when the change removed it. */
export function mapBreak([pos, eol]: Break, mapping: ChangeDesc): Break | undefined {
  const next = mapping.mapPos(pos, 1, MapMode.TrackAfter);
  if (next !== null) return [next, eol];
}

function mapped(op: CodeChange, next: CodeChange, mapping: CodeChange) {
  const breaks: Break[] = [];
  for (const b of formats.get(changes(op)) ?? []) {
    const moved = mapBreak(b, changes(mapping));
    if (moved) breaks.push(moved);
  }
  return formatted(changes(next), breaks);
}

export const fileText: Adapter<FileText, CodeChange> = {
  ...base,
  read(text) {
    return { ...base.read(text), endings: text.match(/\r\n?|\n/g) ?? [] };
  },
  write({ editor, bom, endings, eol }) {
    let i = 0;
    return (bom ? "\ufeff" : "") + editor.doc.toString().replace(/\n/g, () => endings[i++] ?? eol);
  },
  encode(op) {
    const breaks = formats.get(changes(op)),
      delta = base.encode(op);
    return breaks ? { delta, breaks } : delta;
  },
  decode(value) {
    if (Array.isArray(value)) return base.decode(value);
    const { delta, breaks } = value as { delta: unknown; breaks: Break[] };
    // The connector's EditorState uses its own ChangeSet identity when applying steps.
    const change = changes(base.decode(delta));
    if (
      !Array.isArray(breaks) ||
      breaks.some(
        (b) =>
          !Array.isArray(b) ||
          b.length !== 2 ||
          !Number.isSafeInteger(b[0]) ||
          b[0] < 0 ||
          b[0] >= change.newLength ||
          !["\n", "\r", "\r\n"].includes(b[1]),
      )
    )
      throw new RangeError("Invalid line break");
    return formatted(change, breaks);
  },
  rebase(local, peer) {
    const [a, b] = base.rebase(local, peer);
    return [mapped(local, a, b), mapped(peer, b, a)];
  },
  apply(state, op, origin) {
    const delta = changes(op),
      next = base.apply(state, op, origin),
      doc = next.editor.doc,
      endings: string[] = [];
    let i = 0;
    delta.iterChanges((from, to, _a, _b, insert) => {
      const line = state.editor.doc.lineAt(from).number - 1;
      for (; i < line; i++) endings.push(state.endings[i]);
      for (let j = 1; j < insert.lines; j++) endings.push(state.eol);
      i = state.editor.doc.lineAt(to).number - 1;
    });
    for (; i < state.endings.length; i++) endings.push(state.endings[i]);
    for (const [pos, eol] of formats.get(delta) ?? []) {
      const line = doc.lineAt(pos);
      if (line.to === pos && pos < doc.length) endings[line.number - 1] = eol;
    }
    // A lone CR touching an LF would reopen as just one break. Extend the
    // CR to CRLF and retain the LF. A new join infers the same insertion style.
    for (let n = 1; n < endings.length; n++)
      if (endings[n - 1] === "\r" && endings[n] === "\n" && doc.line(n + 1).length === 0) endings[n - 1] = "\r\n";
    return { ...next, endings, eol: endings[0] ?? "\n", delta, steps: [{ delta, typed: next.typed }] };
  },
  applyBatch(state, ops, origin) {
    if (!ops.length) return state;
    const steps: Step[] = [];
    const next = ops.reduce((s, op) => {
      const made = fileText.apply(s, op, origin);
      steps.push(...(made.steps ?? []));
      return made;
    }, state);
    return { ...next, delta: joined(ops.map(changes).reduce((a, b) => a.compose(b))), steps };
  },
};
