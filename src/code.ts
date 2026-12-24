import {
  ChangeSet,
  EditorSelection,
  EditorState,
  type Extension,
  MapMode,
  type Text,
  Transaction,
} from "@codemirror/state";
import type { Adapter } from "./document.js";
import { mapRange, type Range } from "./presence.js";

/** `typed`: where the last letter typed here ended; the next one goes on from it. */
export type Code = { editor: EditorState; bom: boolean; eol: string; typed?: number };
export type CodeChange = ChangeSet | Transaction;
const changes = (op: CodeChange) => (op instanceof Transaction ? op.changes : op);

/*
 * Two people change one place at once: whose words come first. A note has the same rule (`beside` in rich-text.ts):
 * change both together. The host puts whole changes one after the other, so the window that comes later places its own,
 * and every window ends with the same text.
 *
 * - What a person goes on typing stays behind their own last letter, sent or not: a word, a sentence and a new line
 *   stay in one piece. The others' words at that place go behind it.
 * - What a person begins to type goes behind what the others have there already. They may still be typing it, and it
 *   stays in one piece too. When they began a new line there, words stay on the old one.
 * - An ending for a word that stood there stays with that word. When the others went on with the same word, it goes
 *   behind theirs. A note tells the window then; here both endings are in the file, and nothing is said.
 * - The caret goes on from the last letter, so it stays in front of what comes in at it, but not in the middle of a
 *   word that the others go on with. A selected range takes in nothing that comes in beside it or in its place, or the
 *   next letter would take that away.
 */
/** What a change made here goes on from. It stays in this window: the others get the change with its place. */
const goesOn = new WeakMap<ChangeSet, "typing" | "word">();

/** The one insertion a change consists of. */
function insertion(change: ChangeSet) {
  let one: { from: number; text: Text } | undefined,
    ranges = 0;
  change.iterChanges((from, to, _a, _b, text) => {
    if (!ranges++ && from === to) one = { from, text };
  }, true);
  return ranges === 1 ? one : undefined;
}
const first = (text: Text) => text.sliceString(0, 1);

/** Marks what a change made here goes on from, and gives where its last letter ends. */
function typed({ editor, typed }: Code, change: ChangeSet) {
  const put = insertion(change);
  if (put && put.from === typed) goesOn.set(change, "typing");
  else if (put && /\S/.test(first(put.text)) && /\S/.test(editor.sliceDoc(Math.max(0, put.from - 1), put.from)))
    goesOn.set(change, "word");
  let end = typed === undefined ? undefined : change.mapPos(typed, -1),
    ranges = 0;
  change.iterChanges((_from, _to, _start, to, text) => {
    if (text.length) end = ranges++ ? undefined : to;
  }, true);
  return end;
}
/** Where the last letter typed here ends after a peer's change; nothing when it is gone. */
function kept(typed: number | undefined, peer: ChangeSet) {
  return typed === undefined ? undefined : (peer.mapPos(typed, -1, MapMode.TrackBefore) ?? undefined);
}
/** Whether a change made here stays in front of what a peer puts at its place. */
function stays(local: ChangeSet, peer: ChangeSet) {
  const on = goesOn.get(local);
  if (on === "typing") return true;
  const mine = insertion(local),
    theirs = insertion(peer);
  if (!mine || mine.from !== theirs?.from) return false;
  const next = first(theirs.text);
  return (next === "\n" && first(mine.text) !== "\n") || (on === "word" && /\s/.test(next));
}

export function code(extensions: Extension = []): Adapter<Code, CodeChange> {
  return {
    read(text) {
      const bom = text.startsWith("\ufeff"),
        eol = text.match(/\r\n?|\n/)?.[0] ?? "\n";
      const editor = EditorState.create({ doc: text.slice(bom ? 1 : 0), extensions });
      return { editor, bom, eol };
    },
    write({ editor, bom, eol }) {
      return (bom ? "\ufeff" : "") + editor.doc.sliceString(0, editor.doc.length, eol);
    },
    decode(value) {
      return ChangeSet.fromJSON(value);
    },
    localOnly(op) {
      return changes(op).empty || (op instanceof Transaction && !!op.annotation(Transaction.remote));
    },
    encode(op) {
      return changes(op).toJSON();
    },
    apply(state, op, origin) {
      const { editor } = state;
      // Preserve the actual local transaction (including history effects from undo).
      if (origin === "local" && op instanceof Transaction) {
        if (op.startState !== editor) throw new RangeError("Stale CodeMirror transaction");
        return { ...state, editor: op.state, typed: typed(state, op.changes) };
      }
      const remote = origin === "peer",
        change = changes(op);
      return {
        ...state,
        typed: remote ? kept(state.typed, change) : typed(state, change),
        editor: editor.update({
          changes: change,
          filter: false,
          annotations: remote ? [Transaction.remote.of(true), Transaction.addToHistory.of(false)] : [],
        }).state,
      };
    },
    rebase(local, peer) {
      const a = changes(local),
        b = changes(peer),
        before = stays(a, b),
        next = a.map(b, before),
        on = goesOn.get(a);
      if (on && kept(insertion(a)?.from, b) !== undefined) goesOn.set(next, on);
      return [next, b.map(a, !before)];
    },
  };
}
/** Typing over a word comes in as one replacement and more letters behind it. Here it is one replacement. A new line
 *  behind what was only taken out stays apart: a caret behind the taken out piece stays on its own line. */
export function joined(change: ChangeSet) {
  const parts: { from: number; to: number; insert: Text }[] = [];
  change.iterChanges((from, to, _a, _b, insert) => {
    const last = parts.at(-1);
    if (last?.to === from && (last.insert.length || first(insert) !== "\n")) {
      last.to = to;
      last.insert = last.insert.append(insert);
    } else parts.push({ from, to, insert });
  }, true);
  return ChangeSet.of(parts, change.length);
}
/** What came in the place of selected words isn't selected. */
export function mapSelection(selection: Range, operation: CodeChange) {
  const change = joined(changes(operation));
  return mapRange(selection, (pos, bias) => {
    const gone =
      selection.anchor !== selection.head &&
      change.mapPos(pos, bias, bias > 0 ? MapMode.TrackAfter : MapMode.TrackBefore) === null;
    return change.mapPos(gone ? pos + bias : pos, bias);
  });
}
/** One change of the others, and where the last letter typed here ended after it. */
export type Step = { delta: ChangeSet; typed?: number };
/** Where a caret in `doc` is after the others' changes. They come one after the other, as if each had come alone: in one
 *  change, letters that go on with a word can't be told from what somebody else typed over the text behind it. */
function caret(head: number, doc: Text, steps: readonly Step[]) {
  for (const { delta, typed } of steps) {
    const at = delta.mapPos(head, -1),
      behind = delta.mapPos(head, 1);
    doc = delta.apply(doc);
    head = at !== behind && at !== typed && /\S\S/.test(doc.sliceString(at - 1, at + 1)) ? behind : at;
  }
  return head;
}
/** The person's own selection in `doc` after the others' changes `steps`, all of them `delta`; nothing where CodeMirror
 *  finds it by itself. A change with a selection counts there as a move of the person's own, and closes an open
 *  completion list. */
export function follow(selection: EditorSelection, doc: Text, delta: ChangeSet, steps: readonly Step[]) {
  const change = joined(delta);
  const own = EditorSelection.create(
    selection.ranges.map((range) => {
      if (!range.empty) {
        const { anchor, head } = mapSelection(range, change);
        return EditorSelection.range(anchor, head, range.goalColumn);
      }
      const head = caret(range.head, doc, steps);
      return head === delta.mapPos(range.head, -1) ? range.map(delta) : EditorSelection.cursor(head);
    }),
    selection.mainIndex,
  );
  return own.eq(selection.map(delta)) ? undefined : own;
}
