// Rebase local steps over peer operations and remap selection and both history branches.
import { type Node, Slice } from "prosemirror-model";
import { isHistoryTransaction } from "prosemirror-history";
import { EditorState, Plugin, PluginKey, TextSelection, type Transaction } from "prosemirror-state";
import {
  type Mappable,
  Mapping,
  ReplaceAroundStep,
  ReplaceStep,
  replaceStep,
  Step,
  type StepMap,
  Transform,
} from "prosemirror-transform";
import type { EditorProps, EditorView } from "prosemirror-view";
import {
  around,
  asideMeta,
  type Branch,
  type Item,
  historyOf,
  ownHistory,
  puts,
  sameMap,
  stayedMeta,
} from "./history.js";
import { isMoved, markMoved, moveMeta, stepJSON } from "./moved.js";
import { towards } from "./towards.js";
import { mapRange, type Range } from "./presence.js";
import { Session, snapshotWritten, type LiveOptions, type Theirs } from "./transport.js";
export type { Theirs } from "./transport.js";
export { moveMeta } from "./moved.js";
export { towards } from "./towards.js";
export * from "./history.js";

/** A step made here that the server hasn't taken yet, and the step that takes it back. `first`: the first one of its
 *  change. `undo`: an undo or a redo made it. `goesOn`: it typed on from the last letter typed here, or from a word that
 *  stood there. */
export type Unconfirmed = { step: Step; inverted: Step; first?: boolean; undo?: boolean; goesOn?: "typing" | "word" };

/** Map a peer's range in the same coordinate system as the transaction. What came in the place of selected words isn't
 *  selected. */
export function mapSelection(selection: Range, mapping: Mapping & { held?: boolean; straight?: Mapping }) {
  return mapRange(selection, (pos, bias) => {
    const to = mapping.mapResult(pos, bias),
      // an end held at the old place stays there: the place next to it can be in what has moved
      gone = !mapping.held && selection.anchor !== selection.head && (bias > 0 ? to.deletedAfter : to.deletedBefore);
    return gone ? (mapping.straight ?? mapping).map(pos + bias, bias) : to.pos;
  });
}

/** The local state of the shared document. */
export type LiveState = {
  /** The server's reading of the note that `version` counts in; 0 until the note is joined. */
  epoch: number;
  /** How many steps the server has, of `epoch`; -1 until the note is joined. */
  version: number;
  /** What was typed here and not yet taken, in order. */
  unconfirmed: Unconfirmed[];
  /** The version (of `epoch`) the server last wrote to the file; -1 until it has. */
  written: number;
  /** The window has no connection: blocks can't be changed. */
  closed: boolean;
  /** The caret is where the last letter was typed here: the next one goes on from it. */
  typing: boolean;
};

/** What a transaction tells the note (as its `liveKey` meta); every other change of the note is typing. */
export type LiveMeta =
  | { joined: { epoch: number; version: number; unconfirmed: Unconfirmed[]; written: number; typing?: boolean } }
  | { ack: number; version: number }
  | { remote: { version: number; rebased?: Unconfirmed[]; typing?: boolean } }
  | { written: number }
  | { closed: boolean };

export const liveKey = new PluginKey<LiveState>("live");
export type RichTextOptions = {
  serialize: (doc: Node) => string;
  snapshot: (theirs: Theirs) => Node;
  changes?: (state: EditorState, theirs: Theirs) => Transaction | null;
  offline?: (tr: Transaction) => boolean;
  decorations?: EditorProps["decorations"];
  restoreEmptyParagraph?: boolean;
};
function options(state: EditorState): RichTextOptions {
  const plugin = liveKey.get(state);
  if (!plugin) throw new Error("Missing live plugin");
  return plugin.spec.collaboration;
}
function snapshotChange(state: EditorState, theirs: Theirs, codec: RichTextOptions) {
  if (codec.changes) return codec.changes(state, theirs);
  const target = codec.snapshot(theirs),
    tr = state.tr;
  towards(tr, state.doc, target, 0);
  for (const name of Object.keys(target.attrs))
    if (state.doc.attrs[name] !== target.attrs[name]) tr.setDocAttribute(name, target.attrs[name]);
  return tr.docChanged ? tr : null;
}

/** `step` on `tr`; false when it doesn't fit the note as it is now. */
const put = (tr: Transform, step: Step) => {
  try {
    return !tr.maybeStep(step).failed;
  } catch {
    return false; // a step made for another note: it has no place here
  }
};

/** A step that takes something out. */
const takes = (step: Step) => step instanceof ReplaceAroundStep || (step instanceof ReplaceStep && step.from < step.to);

/** Takes `mine` back on `tr`, the last one first, so that the note is what it was before it was typed here. False:
 *  one of them doesn't fit the note, which can't be. */
function back(tr: Transaction, mine: Unconfirmed[]): boolean {
  for (let i = mine.length - 1; i >= 0; i--) if (!put(tr, mine[i].inverted)) return false;
  return true;
}

/*
 * Two people change one place at once: whose words come first. A file has the same rule (`goesOn` in code.ts): change
 * both together. The server puts whole changes one after the other, so the window that comes later places its own, and
 * every window ends with the same note.
 *
 * - What a person goes on typing stays behind their own last letter, sent or not: a word, a sentence and a new line
 *   stay in one piece. The others' words at that place go behind it.
 * - What a person begins to type goes behind what the others have there already. They may still be typing it, and it
 *   stays in one piece too. When they began a new line there, words stay on the old one.
 * - An ending for a word that stood there stays with that word. When the others went on with the same word, it goes
 *   behind theirs and the window is told.
 * - The caret goes on from the last letter, so it stays in front of what comes in at it, but not in the middle of a
 *   word that the others go on with. A selected range takes in nothing that comes in beside it or in its place, or the
 *   next letter would take that away.
 */
/** Where `mapping` takes a place that others put something in: in front of it for what stays, else behind it. */
function beside(mapping: Mapping, stays: boolean): Mappable {
  const side = stays ? -1 : 1;
  return { map: (pos) => mapping.map(pos, side), mapResult: (pos) => mapping.mapResult(pos, side) };
}
/** Whether what `step` puts in stays in front of what others have put at that place by now, which it goes on from: a
 *  letter or a word typed on, or words that end their line there. */
function keeps(step: ReplaceStep, mapping: Mapping, doc: Node, goesOn: Unconfirmed["goesOn"]): boolean {
  const left = mapping.mapResult(step.from, -1),
    parted = left.pos !== mapping.map(step.from, 1),
    { parent, parentOffset, nodeAfter } = doc.resolve(left.pos);
  return (
    !left.deleted &&
    (goesOn === "typing" ||
      !!(parted && step.slice.content.firstChild?.isText && parentOffset === parent.content.size) ||
      (goesOn === "word" && !/^\S/.test(nodeAfter?.text ?? "")))
  );
}
/** A step made here, after `mapping`. */
function late(step: Step, mapping: Mapping, stays: boolean): Step | null {
  if (!(step instanceof ReplaceStep)) return step.map(mapping);
  if (step.from === step.to) return step.map(beside(mapping, stays));
  const { anchor: from, head: to } = mapSelection({ anchor: step.from, head: step.to }, mapping),
    { structure } = step as { structure?: boolean };
  if (!step.map(mapping) || (from === to && !step.slice.size)) return null;
  return new ReplaceStep(from, to, step.slice, structure);
}
/** Puts the person's selection on `tr`, after `mapping`. Returns whether the next letter still goes on from the last. */
function follow(state: EditorState, tr: Transaction, mapping: Mapping): boolean {
  const { selection } = state,
    last = mapping.mapResult(selection.head, -1),
    typing = !!liveKey.getState(state)?.typing && !last.deleted;
  let to = selection.map(tr.doc, mapping);
  if (selection instanceof TextSelection) {
    const { nodeBefore, nodeAfter } = tr.doc.resolve(last.pos),
      cut = /\S$/.test(nodeBefore?.text ?? "") && /^\S/.test(nodeAfter?.text ?? ""),
      caret = cut && !typing ? mapping.map(selection.head, 1) : last.pos,
      { anchor, head } = selection.empty ? { anchor: caret, head: caret } : mapSelection(selection, mapping);
    if (anchor !== to.anchor || head !== to.head)
      to = TextSelection.between(tr.doc.resolve(anchor), tr.doc.resolve(head));
  }
  tr.setSelection(to);
  return typing;
}
/** What each step of `tr` goes on from, and whether the next one goes on from them. */
function typed(tr: Transaction, state: EditorState, typing: boolean) {
  let end = typing && state.selection.empty ? state.selection.head : -1;
  const goesOn = tr.steps.map((step, i): Unconfirmed["goesOn"] => {
    const was = end;
    end = end < 0 ? end : tr.mapping.maps[i].map(end, -1);
    if (!(step instanceof ReplaceStep) || !step.slice.size) return undefined;
    end = step.from + step.slice.size;
    if (step.from !== step.to) return undefined;
    if (step.from === was) return "typing";
    const word = letter(step) && /\S$/.test(tr.docs[i].resolve(step.from).nodeBefore?.text ?? "");
    return word ? "word" : undefined;
  });
  return { goesOn, typing: tr.selection.empty && tr.selection.head === end };
}
/** Whether a step puts a letter in, not a space or a new line. */
const letter = (step: ReplaceStep) => /^\S/.test(step.slice.content.firstChild?.text ?? "");

// A change of marks can split a single word across several text nodes.
function wordBefore(doc: Node, pos: number) {
  const { parent, parentOffset } = doc.resolve(pos);
  return parent.textBetween(0, parentOffset, " ", " ").match(/(?:^|\s)(\S+)$/)?.[1];
}

/** What a step puts in; of the step that takes it back, what it took out. */
const sliceOf = (step: Step) =>
  step instanceof ReplaceStep || step instanceof ReplaceAroundStep ? step.slice : Slice.empty;
/** The words and pictures of a piece, in a row. */
function wordsOf(slice: Slice): string {
  let out = "";
  slice.content.descendants((node) => {
    if (node.isLeaf) out += node.text ?? `\0${node.type.name}`;
  });
  return out;
}

/** Whether `change`, the steps of one transaction, is a move: one step takes something out and another puts it in, as
 *  in a drag or a moved block. A step that puts words in the place of others is no part of a move. */
function isMove(change: Unconfirmed[]): boolean {
  let out = "",
    into = "",
    takesOut = false,
    putsIn = false;
  for (const { step, inverted, undo } of change) {
    const taken = wordsOf(sliceOf(inverted)),
      given = wordsOf(sliceOf(step));
    if (undo || (taken && given)) return false;
    takesOut ||= takes(step);
    putsIn ||= puts(step);
    out += taken;
    into += given;
  }
  return takesOut && putsIn && out === into;
}

/** Whether `insert` puts in just what `take` took out, which was `taken`: a move that can take along what others have
 *  typed there. */
const carries = (take: Step, insert: Step, taken: Slice) =>
  take instanceof ReplaceStep &&
  take.from < take.to &&
  !take.slice.size &&
  insert instanceof ReplaceStep &&
  insert.from === insert.to &&
  insert.slice.eq(taken);

/** What a move takes out of one place and puts in at another: the map that takes it out, mirrored with the next one,
 *  which puts it in, and where it stood before. `inline`: it was a piece of a line, or of lines, not whole blocks.
 *  `path`: where the piece stands before each map after those two, its start and its end in turn, as far as asked. */
type Moved = { at: number; from: number; to: number; inline: boolean; own?: boolean; path?: number[] };
/** Where a step that went on again was made: the maps from `start` on lead from `pos` to it. */
type Origin = { start: number; pos: number } | undefined;

/** Where what `m` put in stands before the map at `end`. The way there is the same for each step that asks, so what it
 *  passes of the first `good` maps, which are there to stay, is kept in `path`. */
function pieceBefore(
  maps: readonly StepMap[],
  pairs: number[],
  origins: Origin[],
  m: Moved,
  end: number,
  path: number[],
  good: number,
): [number, number] {
  const first = m.at + 2;
  if (!path.length)
    maps[m.at + 1].forEach((_, __, from, to) => {
      path.splice(0, 2, from, to);
    });
  let i = Math.min(end, first + path.length / 2 - 1),
    lo = path[2 * (i - first)],
    hi = path[2 * (i - first) + 1];
  for (; i < end; i++) {
    const map = maps[i];
    let along = false;
    // The side matters only where something is put in at an edge. That is part of the piece if it stood there before
    // the move.
    if (map.map(lo, -1) !== map.map(lo, 1) || map.map(hi, -1) !== map.map(hi, 1)) {
      const of = origins[i],
        p = of && of.start <= m.at ? new Mapping(maps, pairs, of.start, m.at).map(of.pos, 1) : -1;
      along = p >= m.from && p <= m.to;
    }
    lo = map.map(lo, along ? -1 : 1);
    hi = map.map(hi, along ? 1 : -1);
    if (i < good) path.push(lo, hi);
  }
  return [lo, hi];
}

/** The maps from `start` on, for the place or range of `step` (of a selection, too). A range that crosses an end of
 *  what has moved keeps to the old place: with one end alone in the new one, it would take in all that stands between.
 *  Also where that end stands in what was typed here in the moved piece, which has gone along. So does a place between
 *  two blocks, beside blocks that have moved. */
function mappingSince(
  maps: readonly StepMap[],
  mirrors: number[],
  inner: number[],
  moves: Moved[],
  origins: Origin[],
  through: ReadonlySet<number>,
  good: number,
  start: number,
  step: object,
): Mapping & { held?: boolean; straight?: Mapping } {
  const { pos, from = pos ?? 0, to = pos === undefined ? from : pos + 1 } = step as Partial<Record<string, number>>;
  let pairs = mirrors,
    held = false,
    // `from` and `to` as they stand before the map at `reached`, and after all of them
    reached = start,
    a = from,
    b = to,
    all: [number, number] | undefined;
  for (const m of moves) {
    if (m.at < start) continue;
    // The others' moves come first, in order, and no pair reaches across one: on from the one before. A move made
    // here is looked at from the start.
    const near = pairs === mirrors ? inner : pairs,
      before = new Mapping(maps, near, m.own ? start : reached, m.at),
      x = before.map(m.own ? from : a, 1),
      y = from < to ? before.map(m.own ? to : b, -1) : x;
    if (!m.own) [reached, a, b] = [m.at, x, y];
    // with a pair left out the way is another one, and is kept for this time only
    const kept = pairs === mirrors;
    if (kept) m.path ??= [];
    const path = (kept && m.path) || [],
      piece = (end: number) =>
        pieceBefore(maps, pairs === mirrors ? inner : pairs, origins, m, end, path, kept ? good : maps.length),
      found = (p: number, side: number) => (p > m.from && p < m.to) || p === (side > 0 ? m.from : m.to),
      within = (p: number, end: number) => {
        const [lo, hi] = piece(end);
        return m.inline ? p >= lo && p <= hi : p > lo && p < hi;
      };
    let crosses = from < to ? found(x, 1) !== found(y, -1) : !m.inline && (x === m.from || x === m.to);
    // For another person's move, the ends as they stand after it all tell more: moves made here can part them before it.
    if (from < to && !m.own) {
      // Whether each end has gone along, where it stands after it all: a start stands before what it went with, an
      // end behind it. One alone crosses. Neither, if the move parted them: what had gone along has been taken out.
      if (!all) {
        const whole = new Mapping(maps, pairs, start);
        all = [whole.map(from, 1), whole.map(to, -1)];
      }
      const [lo, hi] = piece(maps.length),
        [one, other] = all,
        first = one >= lo && one < hi,
        last = other > lo && other <= hi;
      crosses = first !== last || (!first && crosses);
    }
    if (!crosses) continue;
    held ||= from < to;
    // neither the move itself takes an end along, nor what was typed here and went into the piece
    pairs = pairs.filter((_, i) => {
      const first = pairs[i - (i % 2)],
        then = pairs[i - (i % 2) + 1];
      if (first === m.at && then === m.at + 1) return false;
      if (first >= m.at || then <= m.at + 1) return true;
      let into = false;
      maps[then].forEach((at) => {
        into ||= within(at, then);
      });
      return !into;
    });
    [reached, a, b, all] = [start, from, to, undefined];
  }
  // By way of the old place of a move made here, an end that is moved off it can come out where that move began, far
  // from the other one. So there is a mapping without those ways (`through`) too.
  const straight = through.size
    ? new Mapping(
        maps,
        pairs.filter((_, i) => !through.has(pairs[i - (i % 2)])),
        start,
        maps.length,
      )
    : undefined;
  let mapping = new Mapping(maps, pairs, start, maps.length);
  if (held && straight) {
    // of an end that is held, the narrower range is the one
    const width = (by: Mapping) => {
      const size = by.map(to, -1) - by.map(from, 1);
      return size < 0 ? Infinity : size;
    };
    if (width(straight) < width(mapping)) mapping = straight;
  }
  return Object.assign(mapping, { held, straight });
}

/**
 * Puts `mine` on `tr` again, each step where it still fits, and makes the history follow (settle). `tr` has taken
 * what was typed here back, and has the others' steps on it. `lost`: the note's text before this, when words typed
 * here have no place any more (somebody else deleted the paragraph they stood in: the session keeps them as a
 * version). `reopened`: a new session on the server, which has read the note from its file.
 */
function again(
  state: EditorState,
  tr: Transaction,
  mine: Unconfirmed[],
  source: "steps" | "snapshot" | "kept",
  reopened = false,
) {
  const n = mine.length,
    server = tr.doc,
    maps = tr.mapping.maps,
    undone = undoneBy(state, mine),
    went: Went[] = [],
    rebased: Unconfirmed[] = [],
    // The steps that take a place out, each with the one that puts it in again: a step taken back with the one it went on
    // again as, and an undo with what it takes back, both as they were taken back and as they went on again. Mapping
    // looks at the first pair that a step is in, so those of an undo stand in front. One list for all: a long queue
    // would be slow with a copy for each step.
    mirrors: number[] = [],
    // those of them that lie before the steps that go on again, in the same order: all that a way up to a move can
    // take, and a short list to look in
    inner: number[] = [],
    moves: Moved[] = [],
    origins: Origin[] = [],
    // the maps whose pair only says where a place in a move made here was before it
    through = new Set<number>(),
    // the map at `at` takes out what the next one puts in
    move = (at: number, own?: boolean) => {
      const { from, to } = tr.steps[at] as ReplaceStep;
      mirrors.unshift(at, at + 1);
      inner.unshift(at, at + 1);
      moves.push({ at, from, to, inline: tr.docs[at].resolve(from).parent.inlineContent, own });
    },
    since = (start: number, step: object) =>
      mappingSince(maps, mirrors, inner, moves, origins, through, maps.length, start, step),
    madeAt = (at: number, start: number, step: Step) => {
      origins[at] = { start, pos: (step as Partial<ReplaceStep>).from ?? -1 };
    };
  let lost = false,
    first = false; // the next step that goes on is the first of its change
  // `of`: the step this is again; a moved one stays so
  const goOn = (step: Unconfirmed, of?: Step) => {
    if (of && isMoved(of)) markMoved(step.step);
    rebased.push({ ...step, first });
    first = false;
  };
  const wentOn = (from: number, k: number) => {
    for (let i = from; i < tr.steps.length; i++)
      goOn({ step: tr.steps[i], inverted: tr.steps[i].invert(tr.docs[i]), undo: mine[k].undo }, mine[k].step);
  };
  // the others' moves: what was typed here in what they moved goes where that went
  for (let i = n; i + 1 < tr.steps.length; i++) {
    const take = tr.steps[i],
      insert = tr.steps[i + 1];
    if (!isMoved(take) || !isMoved(insert) || !(take instanceof ReplaceStep)) continue;
    if (carries(take, insert, tr.docs[i].slice(take.from, take.to))) move(i);
  }
  // Once another person's change is in what a move takes, the copy has its places elsewhere than the one that was
  // typed here: a place in that one is then found through the old place, by the two maps of a move as a pair. So of an
  // undo or redo of it that follows. `begun`: where the change that goes on now begins in `tr`.
  let met = false,
    begun = 0;
  const paired = () => {
    const [take, insert, more] = tr.steps.slice(begun);
    if (
      met &&
      insert &&
      !more &&
      isMoved(take) &&
      take instanceof ReplaceStep &&
      carries(take, insert, tr.docs[begun].slice(take.from, take.to))
    ) {
      through.add(begun);
      mirrors.unshift(begun, begun + 1);
    }
  };
  /** A drag or a move goes on whole or not at all: with a part of it, its words would stand twice, or nowhere. The
   *  steps that `change`, from step `k` of `mine` on, goes on as, or null. `plain`: it takes along what stands in the old
   *  place now. Else it goes on only where what it takes out is as it was. */
  const wholly = (k: number, change: Unconfirmed[], plain: boolean): { steps: Step[]; changed: boolean } | null => {
    const trial = new Transform(tr.doc),
      done = maps.slice(),
      pairs = mirrors.slice();
    let taken = Slice.empty,
      changed = false;
    for (const [i, { step: original, inverted, goesOn }] of change.entries()) {
      const mapping = mappingSince(done, pairs, inner, moves, origins, through, maps.length, n - k - i, original),
        inserts = original instanceof ReplaceStep && original.from === original.to;
      let step = late(original, mapping, inserts && keeps(original, mapping, trial.doc, goesOn));
      if (step && plain && i) step = new ReplaceStep((step as ReplaceStep).from, (step as ReplaceStep).from, taken);
      if (!step || !put(trial, step)) return null;
      // What a plain move takes goes along as it is now, empty lines too. Another goes on only where what it takes is
      // as it was: of a step that took no words, only where it takes none now.
      if (plain ? !i : takes(original)) {
        const was = sliceOf(inverted);
        taken = sliceOf(step.invert(trial.docs[i]));
        if (plain) {
          if (taken.openStart !== was.openStart || taken.openEnd !== was.openEnd) return null;
          changed ||= !taken.eq(was);
        } else if (wordsOf(was) ? !taken.eq(was) : wordsOf(taken)) return null;
      }
      pairs.push(n - 1 - k - i, done.length);
      done.push(trial.mapping.maps[i]);
    }
    return { steps: trial.steps, changed };
  };
  for (let k = 0; k < n; k++) {
    // step k was made on the note as it was after the first k steps: from there, all that came after them in this
    // transaction takes it to where it goes on again; what one of them took back, its pair puts back
    let end = k + 1;
    if (!k || mine[k].first) while (end < n && !mine[end].first) end++;
    const change = end > k + 1 ? mine.slice(k, end) : [];
    const [take, insert] = change,
      // only what the window said it moved is read as a move
      moved = !!change.length && change.every((c) => isMoved(c.step)),
      // a move of blocks, empty ones too, or of a piece of text
      plain =
        moved &&
        change.length === 2 &&
        !take.undo &&
        carries(take.step, insert.step, (take.inverted as ReplaceStep).slice);
    if (!k || mine[k].first) {
      paired();
      begun = tr.steps.length;
    }
    if (plain || (moved && isMove(change))) {
      const goes = wholly(k, change, plain);
      met ||= !!goes?.changed;
      // What was typed in the copy, later, goes back to the old place with it, and on from there to the new one: for a
      // move that doesn't go in, only that far.
      if (plain && (!goes || met)) through.add(n - 2 - k);
      if (plain && !goes) move(n - 2 - k, true);
      else if (plain && met) {
        mirrors.unshift(n - 2 - k, n - 1 - k);
        inner.unshift(n - 2 - k, n - 1 - k);
      }
      first ||= !!take.first;
      for (const [i, { step, undo, goesOn }] of change.entries()) {
        const from = tr.steps.length;
        if (!goes) {
          went.push({ from, to: from });
          lost ||= puts(step);
          continue;
        }
        const next = goes.steps[i];
        tr.step(next);
        madeAt(from, n - k - i, change[i].step);
        went.push({ from, to: from + 1, mirror: from });
        mirrors.push(n - 1 - k - i, from);
        goOn({ step: next, inverted: next.invert(tr.docs[from]), undo, goesOn }, change[i].step);
      }
      k = end - 1;
      continue;
    }
    const { step: original, undo } = mine[k],
      here = () => since(n - k, original),
      from = tr.steps.length,
      on: Went = { from, to: from };
    first ||= !!mine[k].first;
    let mapping = here(),
      { goesOn } = mine[k],
      step: Step | null | undefined,
      stays = false;
    went.push(on);
    const which = undone[k];
    if (which !== undefined || (undo && takes(original))) {
      // An undo goes around what came in since. Of a step that went on again, too, it takes back what that one does now:
      // it may have taken more away than before.
      const back = (step: Step, since: Mapping) => {
        const at = tr.steps.length,
          moved = step.map(since),
          done = moved && around(tr, moved, step, since, true);
        if (!done) return false;
        const mirror = at + done.mirror,
          map = done.maps[done.mirror]; // none: all that the step did has gone already
        return map && maps[mirror] && sameMap(maps[mirror], map) ? mirror : undefined;
      };
      if (which === undefined) {
        const mirror = back(original, mapping);
        if (mirror === false) lost ||= puts(original);
        else on.mirror = mirror;
      } else
        for (let i = went[which].to - 1; i >= went[which].from; i--) {
          const inverse = tr.steps[i].invert(tr.docs[i]),
            mirror = back(inverse, since(i + 1, inverse));
          if (mirror === false) lost ||= puts(inverse);
          if (typeof mirror !== "number") continue;
          mirrors.unshift(i, mirror);
          if (i === went[which].mirror) on.mirror = mirror;
        }
      wentOn(from, k);
      on.to = tr.steps.length;
      if (which !== undefined) {
        mirrors.push(n - 1 - k, n - 1 - which);
        inner.push(n - 1 - k, n - 1 - which);
      } else if (on.mirror !== undefined) mirrors.push(n - 1 - k, on.mirror);
      continue;
    }
    if (original instanceof ReplaceStep && original.from === original.to) {
      const left = mapping.mapResult(original.from, -1),
        parted = left.pos !== mapping.map(original.from, 1);
      stays = keeps(original, mapping, tr.doc, goesOn);
      const was = tr.docs[n - 1 - k],
        before = was.resolve(original.from).nodeBefore?.text ?? "",
        at = beside(mapping, stays).map(original.from),
        cut = !!goesOn && !stays && parted; // the word it ends is somewhere else
      if (left.deleted) goesOn = undefined;
      if (letter(original) && /\S$/.test(before)) {
        // Even an acknowledged prefix may never have reached disk. A snapshot diff can
        // match just its last letters, leaving the insertion point in a different word.
        if (
          source !== "steps" &&
          (left.deleted || cut || wordBefore(was, original.from) !== wordBefore(tr.doc, left.pos))
        ) {
          lost = true;
          continue;
        }
        lost ||= cut;
      } else if (letter(original) && source !== "steps" && /\S$/.test(tr.doc.resolve(at).nodeBefore?.text ?? "")) {
        // The word began here and would now join the one before it. A file drops a paragraph's closing
        // spaces, so a new session may have lost the one typed here: it goes back in ahead of the word.
        // Else only a version can keep the two words apart.
        const space = reopened ? /\s+$/.exec(before)?.[0] : undefined,
          apart = space && new ReplaceStep(at, at, was.slice(original.from - space.length, original.from));
        if (!apart || !put(tr, apart)) {
          lost = true;
          continue;
        }
        madeAt(from, n - k, original);
        goOn({ step: apart, inverted: apart.invert(tr.docs[from]), goesOn });
        on.space = from;
        on.to = tr.steps.length;
        mapping = here();
        step = new ReplaceStep(at + space.length, at + space.length, original.slice);
      }
    }
    step ??= late(original, mapping, stays);
    // a range held back at the old place can end between two lines now: it is fitted there
    if (step instanceof ReplaceStep && mapping.held && !put(new Transform(tr.doc), step))
      step = replaceStep(tr.doc, step.from, step.to, step.slice);
    if (!step || !put(tr, step)) {
      lost ||= puts(original);
      continue;
    }
    on.mirror = tr.steps.length - 1;
    madeAt(on.mirror, n - k, original);
    on.to = tr.steps.length;
    mirrors.push(n - 1 - k, on.mirror);
    goOn({ step, inverted: step.invert(tr.docs[on.mirror]), undo, goesOn }, original);
  }
  paired();
  // Follow the caret through each step that went out and back in, even if a different
  // step needs recovery. Without the pairs, a whole pending run maps to its end.
  const mapping = since(0, state.selection);
  const typing = follow(state, tr, mapping);
  if (lost && state.selection.empty && mapping.mapResult(state.selection.head, -1).deleted)
    tr.setMeta("liveLostCaret", true);
  const stays = inPart(mine, undone, went);
  // the steps of a new list are one step of Ctrl Z, which then takes nothing back
  if (source === "kept") resetHistory(state, tr, server, stays.size ? [] : rebased);
  else settle(state, tr, mine, went, stays, mapping);
  return { rebased, typing, lost: lost ? options(state).serialize(state.doc) : null };
}

/** What a step still to be sent went on as: the steps of the transaction from `from` to `to`. `mirror`: the one of them
 *  that takes out what the step did, and puts in what it did. `space`: a space put back in front of it, which none took
 *  back. */
type Went = { from: number; to: number; mirror?: number; space?: number };

/** Whether a step took words or pictures out. */
function tookWords({ inverted }: Unconfirmed): boolean {
  let found = false;
  if (inverted instanceof ReplaceStep || inverted instanceof ReplaceAroundStep)
    inverted.slice.content.descendants((node) => {
      if (node.isLeaf) found = true;
      return !found;
    });
  return found;
}

/** Which of `mine` are of a change that found no place in part, where the part was to take words out: a line moved, say,
 *  whose old place stayed. What such a change put in can be the only copy of those words later, so none of it is taken
 *  back. What an undo takes out is what its change put in, and there is nothing to say where that has gone already. */
function inPart(mine: Unconfirmed[], undone: (number | undefined)[], went: Went[]): Set<number> {
  const out = new Set<number>();
  let from = 0,
    part = false;
  mine.forEach((step, k) => {
    part ||= undone[k] === undefined && went[k].from === went[k].to && tookWords(step);
    if (k + 1 < mine.length && !mine[k + 1].first) return;
    for (; from <= k; from++) if (part) out.add(from);
    part = false;
  });
  return out;
}

/** How many of `mine`, the last ones, `branch` has an item of its own for. */
function has({ items }: Branch, mine: Unconfirmed[]): number {
  let n = 0;
  while (n < mine.length && n < items.length) {
    if (!sameMap(items.get(items.length - 1 - n).map, mine[mine.length - 1 - n].step.getMap())) break;
    n++;
  }
  return n;
}

/** For each of `mine` that is the undo (or the redo) of another one of them: which. */
function undoneBy(state: EditorState, mine: Unconfirmed[]): (number | undefined)[] {
  const out: (number | undefined)[] = mine.map(() => undefined),
    h = historyOf(state);
  for (const branch of h ? [h.hist.done, h.hist.undone] : [])
    for (let n = has(branch, mine), i = 1; i <= n; i++) {
      const back = branch.items.get(branch.items.length - i).mirrorOffset ?? 0;
      if (back > 0 && i + back <= n) out[mine.length - i] = mine.length - i - back;
    }
  // The history doesn't say which undo a redo takes back. The redo's step is exactly the one that takes that undo
  // back, so the two are found by it.
  const json = (step: Step) => JSON.stringify(step.toJSON()),
    paired = new Set(out);
  for (let k = 1; k < mine.length; k++) {
    if (out[k] !== undefined || !mine[k].undo) continue;
    const step = json(mine[k].step);
    for (let j = k - 1; j >= 0; j--)
      if (mine[j].undo && !paired.has(j) && json(mine[j].inverted) === step) {
        out[k] = j;
        paired.add(j);
        break;
      }
  }
  return out;
}

/** The history follows the note, so that Ctrl Z still takes back what was typed here, and only that. */
function settle(
  state: EditorState,
  tr: Transaction,
  mine: Unconfirmed[],
  went: Went[],
  stays: Set<number>,
  mapping: Mapping,
) {
  const h = historyOf(state);
  if (!h) return;
  const { done, undone, prevRanges, prevTime, prevComposition } = h.hist;
  tr.setMeta(h.key, {
    historyState: new h.hist.constructor(
      movedOn(done, tr, mine, went, stays, mapping),
      movedOn(undone, tr, mine, went, stays, mapping),
      prevRanges && moved(prevRanges, tr.mapping),
      prevTime,
      prevComposition,
    ),
  });
}

/**
 * `branch` over `tr`, which took `mine` back, has the others' steps, and put `mine` on again. The items of `mine` at the
 * end of the list are replaced by what they went on as, so that each step of the list takes back what its change does
 * now. Those of `mine` that the list has no item for go between its steps, once as taken back and once as put on again,
 * and so do those in `stays`, which are not to be taken back any more.
 */
function movedOn(
  branch: Branch,
  tr: Transform,
  mine: Unconfirmed[],
  went: Went[],
  stays: Set<number>,
  mapping: Mapping,
): Branch {
  const own = has(branch, mine),
    { length } = branch.items;
  if (!branch.eventCount && !own) return new branch.constructor(branch.items.slice(0, 0), 0);
  const { maps } = tr.mapping,
    n = mine.length,
    start = length - own,
    Of = branch.items.get(0).constructor,
    items = maps.slice(own, went[0]?.from).map((map) => new Of(map)),
    // the place in the list of each step that went on again
    at = new Map<number | undefined, number>();
  let count = branch.eventCount,
    selection: Item["selection"];
  for (let k = 0; k < n; k++) {
    const place = length - n + k,
      old = place < start ? undefined : branch.items.get(place),
      { from, to, mirror, space } = went[k];
    if (old?.selection) {
      selection = old.selection.map(mapping.slice(n - k, from));
      count--;
    }
    for (let i = from; i < to; i++) {
      at.set(i, start + items.length);
      let pair: number | undefined;
      if (i === mirror && !old) pair = start + n - 1 - k - own;
      else if (i === mirror && old?.mirrorOffset) {
        const was = place - old.mirrorOffset;
        pair = was < start ? was : at.get(went[was - length + n].mirror);
      }
      const offset = pair === undefined ? undefined : start + items.length - pair;
      if (!old?.step || i === space || stays.has(k)) {
        items.push(new Of(maps[i], undefined, undefined, offset));
        continue;
      }
      const back = tr.steps[i].invert(tr.docs[i]);
      if (isMoved(old.step)) markMoved(back);
      items.push(new Of(maps[i], back, selection, offset));
      if (selection) count++;
      selection = undefined;
    }
  }
  return new branch.constructor(branch.items.slice(0, start).append(items), count);
}

/** Where the last changes were made, moved on with the note. */
function moved(ranges: number[], mapping: Mapping): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < ranges.length; i += 2) {
    const from = mapping.map(ranges[i], 1),
      to = mapping.map(ranges[i + 1], -1);
    if (from <= to) out.push(from, to);
  }
  return out;
}

/**
 * The transaction that takes the note to what the server has after `steps`, made by the others: what was typed here
 * goes out, theirs comes in, and what was typed here goes on top again, each step where it still fits. `lost`: the
 * note's text before this, when words typed here have no place any more. null: a step doesn't fit at all, and the
 * note has to be read from the server again.
 */
export function receive(state: EditorState, steps: Step[]): { tr: Transaction; lost: string | null } | null {
  const live = liveKey.getState(state);
  if (!live) return null;
  const tr = state.tr;
  if (!back(tr, live.unconfirmed)) return null;
  for (const s of steps) if (!put(tr, s)) return null;
  const { rebased, typing, lost } = again(state, tr, live.unconfirmed, "steps");
  tr.setMeta("addToHistory", false).setMeta(liveKey, {
    remote: { version: live.version + steps.length, rebased, typing },
  } satisfies LiveMeta);
  return { tr, lost };
}

/**
 * The transaction that makes the note what the server says it is (`theirs`). With nothing typed here the difference
 * comes in as one change that is none of this window's. With words typed here, they go out, the server's text comes
 * in, and they go on top again where they still fit; `lost` is the note's text before this when some of them have no
 * place any more. After a successful keep, only the typing after that prefix belongs to the new note.
 */
export function resync(
  state: EditorState,
  theirs: Theirs,
  kept?: number,
  reopened = false,
): { tr: Transaction; lost: string | null } {
  const live = liveKey.getState(state);
  if (!live) throw new Error("live editing: the note has no live state");
  const mine = live.unconfirmed.slice(kept),
    joined = (unconfirmed: Unconfirmed[], typing = live.typing): LiveMeta => ({
      joined: {
        epoch: theirs.epoch,
        version: theirs.version,
        unconfirmed,
        typing,
        written: snapshotWritten(live, theirs, reopened),
      },
    });
  if (!mine.length) {
    const tr = snapshotChange(state, theirs, options(state)) ?? state.tr;
    const typing = tr.docChanged && !tr.selectionSet ? follow(state, tr, tr.mapping) : live.typing;
    return { tr: tr.setMeta("addToHistory", false).setMeta(liveKey, joined([], typing)), lost: null };
  }
  const out = state.tr;
  if (!back(out, mine)) return { tr: whole(state, theirs, reopened), lost: options(state).serialize(state.doc) };
  // what the server has that this window's base hasn't: its changes, as steps on the note without what was typed here
  let came = snapshotChange(EditorState.create({ doc: out.doc }), theirs, options(state));
  // Enter can be saved in the live tree but have no Markdown on disk. If a new session
  // lost that empty paragraph, send it ahead of the typing that depends on it. A deletion
  // in the same session (even beyond its step log) still wins.
  if (
    reopened &&
    options(state).restoreEmptyParagraph &&
    came &&
    state.selection.empty &&
    state.selection.$head.parent.textContent
  ) {
    const at = out.doc.resolve(out.mapping.map(state.selection.head));
    if (
      at.depth === 1 &&
      at.parent.type === state.schema.nodes.paragraph &&
      !at.parent.content.size &&
      out.doc.childCount > 1 &&
      came.mapping.mapResult(at.pos).deletedAcross
    ) {
      const inverted = new ReplaceStep(at.before(), at.after(), Slice.empty);
      mine.unshift({ step: inverted.invert(out.doc), inverted });
      out.step(inverted);
      came = snapshotChange(EditorState.create({ doc: out.doc }), theirs, options(state));
    }
  }
  // the server has what this window had before it typed: the words typed here are still to be sent
  if (!came && kept === undefined)
    return { tr: state.tr.setMeta("addToHistory", false).setMeta(liveKey, joined(mine)), lost: null };
  for (const s of came?.steps ?? []) out.step(s);
  const { rebased, typing, lost } = again(state, out, mine, kept === undefined ? "snapshot" : "kept", reopened);
  out.setMeta("addToHistory", false).setMeta(liveKey, joined(rebased, typing));
  return { tr: out, lost };
}

/**
 * The note becomes what the server says it is (`theirs`), and nothing of what was typed here is put on it: the
 * server read the note from the file again, and the session has kept what was typed here as a version of its own
 * first.
 */
export function whole(state: EditorState, theirs: Theirs, reopened = false): Transaction {
  const live = liveKey.getState(state);
  if (!live) throw new Error("live editing: the note has no live state");
  return become(state, options(state).snapshot(theirs), {
    joined: {
      epoch: theirs.epoch,
      version: theirs.version,
      unconfirmed: [],
      written: snapshotWritten(live, theirs, reopened),
    },
  });
}

/**
 * The window gives up what it typed and the server hasn't taken: the transaction that takes it back, so that the note
 * is what the others have. null: the note has no live state, or one of the steps doesn't fit (which can't be).
 */
export function giveUp(state: EditorState): Transaction | null {
  const live = liveKey.getState(state);
  if (!live) return null;
  const out = state.tr;
  if (!back(out, live.unconfirmed)) return null;
  return become(state, out.doc, {
    joined: { epoch: live.epoch, version: live.version, unconfirmed: [], written: live.written },
  });
}

/** The note becomes `doc`, and nothing of what was typed here is put on it: the session has kept what was typed here
 *  as a version of its own first (`whole`), or gives it up (`giveUp`). */
function become(state: EditorState, doc: Node, joined: LiveMeta): Transaction {
  const tr = state.tr.replaceWith(0, state.doc.content.size, doc.content);
  for (const name of Object.keys(state.doc.type.spec.attrs ?? {}))
    if (JSON.stringify(state.doc.attrs[name]) !== JSON.stringify(doc.attrs[name]))
      tr.setDocAttribute(name, doc.attrs[name]);
  tr.setMeta("addToHistory", false).setMeta(liveKey, joined);
  resetHistory(state, tr, doc, []);
  return tr;
}

// An outside replacement starts a fresh history. Only typing that followed the kept version can be undone.
function resetHistory(state: EditorState, tr: Transaction, doc: Node, pending: Unconfirmed[]) {
  const h = historyOf(state);
  if (!h) return;
  const bare = (branch: Branch) => new branch.constructor(branch.items.slice(0, 0), 0);
  let done = bare(h.hist.done);
  if (pending.length) {
    const typed = new Transform(doc);
    for (const u of pending) typed.step(u.step);
    const before = tr.selection.getBookmark().map(typed.mapping.invert());
    done = done.addTransform(typed, before, h.plugin.spec.config, true);
    pending.forEach((u, i) => {
      const { step } = done.items.get(done.items.length - pending.length + i);
      if (step && isMoved(u.step)) markMoved(step);
    });
  }
  tr.setMeta(h.key, { historyState: new h.hist.constructor(done, bare(h.hist.undone), null, 0, -1) });
}

/** The history keeps the steps that take `tr` back: of a moved step, a moved one, so that Ctrl Z moves it back. */
function markHistory(tr: Transaction, state: EditorState) {
  const h = historyOf(state);
  if (!h || !tr.steps.some(isMoved) || tr.getMeta("addToHistory") === false) return;
  const meta = tr.getMeta(h.key) as { redo: boolean } | undefined,
    { items } = meta && !meta.redo ? h.hist.undone : h.hist.done;
  for (let i = 1; i <= Math.min(items.length, tr.steps.length); i++) {
    const item = items.get(items.length - i),
      step = tr.steps[tr.steps.length - i];
    if (item.step && isMoved(step) && sameMap(item.map, step.getMap())) markMoved(item.step);
  }
}

/** The plugin a live note's state carries (one for each note's session). */
export function livePlugin(codec: RichTextOptions): Plugin<LiveState> {
  return new Plugin<LiveState>({
    key: liveKey,
    collaboration: codec,
    historyPreserveItems: true,
    state: {
      init: () => ({ epoch: 0, version: -1, unconfirmed: [], written: -1, closed: false, typing: false }),
      apply(tr, live, old, state) {
        const meta = tr.getMeta(liveKey) as LiveMeta | undefined;
        if (meta) {
          if ("joined" in meta) return { ...live, ...meta.joined };
          if ("ack" in meta) return { ...live, version: meta.version, unconfirmed: live.unconfirmed.slice(meta.ack) };
          if ("remote" in meta) {
            const { version, rebased = live.unconfirmed, typing = live.typing } = meta.remote;
            return { ...live, version, unconfirmed: rebased, typing };
          }
          if ("written" in meta) return live.written === meta.written ? live : { ...live, written: meta.written };
          return live.closed === meta.closed ? live : { ...live, closed: meta.closed };
        }
        if (!tr.docChanged) return tr.selection.eq(old.selection) ? live : { ...live, typing: false };
        if (tr.getMeta(moveMeta) || tr.getMeta("uiEvent") === "drop") tr.steps.forEach(markMoved);
        markHistory(tr, state);
        const { goesOn, typing } = typed(tr, old, live.typing);
        return {
          ...live,
          typing,
          unconfirmed: live.unconfirmed.concat(
            tr.steps.map((step, i) => {
              const inverted = step.invert(tr.docs[i]);
              return { step, inverted, first: !i, undo: isHistoryTransaction(tr), goesOn: goesOn[i] };
            }),
          ),
        };
      },
    },
    filterTransaction(tr, state) {
      const live = liveKey.getState(state);
      if (!live || tr.getMeta(liveKey)) return true;
      // the server writes the file and says what the note is: a text read from disk is never put over the note
      if (tr.getMeta("reload")) return false;
      return !live.closed || (codec.offline?.(tr) ?? true);
    },
    props: { decorations: codec.decorations },
  });
}

/** A view can be detached while the document continues to receive peer changes. */
export class RichTextSession extends Session<Transaction> {
  readonly plugins: Plugin[];
  state: EditorState;
  private view?: EditorView;
  private readonly codec: RichTextOptions;
  private readonly observers = new Set<(changes: readonly Transaction[]) => void>();

  /** Observe actual applied transactions, including appended plugin changes, without creating an edit. */
  observe(observer: (changes: readonly Transaction[]) => void) {
    this.observers.add(observer);
    return () => void this.observers.delete(observer);
  }

  /** Map positions from the accepted document to this window's optimistic view. */
  get pendingMapping() {
    return new Mapping(this.live.unconfirmed.map((u) => u.step.getMap()));
  }
  constructor(o: LiveOptions, codec: RichTextOptions) {
    super(o);
    this.codec = codec;
    this.plugins = [...ownHistory(200), livePlugin(codec)];
    this.state = EditorState.create({
      doc: codec.snapshot({ text: o.text, epoch: 0, version: -1 }),
      plugins: this.plugins,
    });
  }
  get text() {
    return this.codec.serialize(this.state.doc);
  }
  protected get live() {
    const live = liveKey.getState(this.state);
    if (!live) throw new Error("Missing live plugin");
    return live;
  }
  protected encode(limit: number) {
    return this.live.unconfirmed.slice(0, limit).map((u) => stepJSON(u.step));
  }
  protected receive(steps: unknown[]) {
    try {
      return receive(
        this.state,
        steps.map((json) => {
          const step = Step.fromJSON(this.state.schema, json);
          if ((json as { moved?: unknown }).moved) markMoved(step);
          return step;
        }),
      );
    } catch {
      return null;
    }
  }
  protected resync(theirs: Theirs, kept?: number, reopened?: boolean) {
    return resync(this.state, theirs, kept, reopened);
  }
  protected whole(theirs: Theirs) {
    return whole(this.state, theirs);
  }
  protected giveUp() {
    return giveUp(this.state);
  }
  protected prefix(count: number) {
    let doc = this.state.doc;
    const pending = this.live.unconfirmed;
    for (let i = pending.length - 1; i >= count; i--) {
      const next = pending[i].inverted.apply(doc).doc;
      if (!next) throw new Error("Invalid pending inverse");
      doc = next;
    }
    return this.codec.serialize(doc);
  }
  /** The state a view of the note starts from: the session's, with the view's own plugins on it. */
  mounted(plugins: Plugin[]): EditorState {
    this.state = this.state.reconfigure({ plugins: [...plugins, ...this.plugins] });
    return this.state;
  }
  /** The view that shows the note; its changes come through `apply`. */
  attach(view: EditorView) {
    this.view = view;
  }
  detach() {
    this.view = undefined;
    this.state = this.state.reconfigure({ plugins: this.plugins });
  }
  /** The browser moves the caret at once and tells the view in a later task. A change that came in between would put the
   *  old selection back, and the next letter would take its place. So the view reads the page first, as it does at a key. */
  protected look() {
    const view = this.view as (EditorView & { domObserver: { forceFlush(always: boolean): void } }) | undefined;
    if (view && !view.isDestroyed) view.domObserver.forceFlush(true);
  }

  /** A change of the note: from the view that shows it, or made here. `outside`: it is not this window's typing, and
   *  whoever else shows the text hears of it. */
  apply(tr: Transaction, outside = false) {
    const was = this.state.doc;
    const { state, transactions } = this.state.applyTransaction(tr);
    this.state = state;
    if (this.view && !this.view.isDestroyed) this.view.updateState(this.state);
    for (const observer of this.observers) {
      try {
        observer(transactions);
      } catch {
        /* A view observer must not interrupt delivery. */
      }
    }
    if (outside && this.state.doc !== was) for (const f of [...this.watched]) f(this.text);
    const aside = transactions.length ? (tr.getMeta(asideMeta) as Node[] | undefined) : undefined;
    if (aside) this.keepAside(aside.map((doc) => this.codec.serialize(doc)));
    else if (transactions.length && tr.getMeta(stayedMeta)) this.tellStayed();
    this.after();
  }
  protected put(tr: Transaction) {
    if (tr.getMeta("liveLostCaret")) this.view?.dom.blur();
    this.apply(tr, true);
  }
  protected set(meta: LiveMeta) {
    this.apply(this.state.tr.setMeta(liveKey, meta));
  }
}
