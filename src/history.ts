// Undo and redo that take back only what was done in this window. ProseMirror's history moves a step
// over what came in after it and then applies it whole: the undo of an Enter takes away everything that
// stands between the two halves by now, another person's paragraph too. Here a step goes around what came in since: that
// stays, whole words of it, and only the rest goes. With nothing come in since, it is ProseMirror's own undo.
import { Fragment, type Node, type ResolvedPos, Slice } from "prosemirror-model";
import { history, redo as plainRedo, undo as plainUndo } from "prosemirror-history";
import {
  type Command,
  type EditorState,
  Plugin,
  PluginKey,
  Selection,
  type SelectionBookmark,
  type Transaction,
} from "prosemirror-state";
import {
  AddMarkStep,
  type Mapping,
  RemoveMarkStep,
  ReplaceAroundStep,
  ReplaceStep,
  type Step,
  type StepMap,
  Transform,
} from "prosemirror-transform";
import { isMoved, markMoved } from "./moved.js";
import { towards } from "./towards.js";

// prosemirror-history's state, which it keeps to itself: `done` and `undone`, each a list of steps that take one change
// back, with the maps of the changes that are no step of the history between them. Live editing moves
// these lists on when somebody else's steps come in under what was typed here.
export type Item = {
  map: StepMap;
  step?: Step;
  selection?: SelectionBookmark;
  /** How many items back (or, negative, ahead) the step is that takes this one's change back, or goes on again. */
  mirrorOffset?: number;
  constructor: new (map: StepMap, step?: Step, selection?: SelectionBookmark, mirrorOffset?: number) => Item;
};
export type Items = {
  length: number;
  get(i: number): Item;
  slice(from: number, to?: number): Items;
  append(more: Item[]): Items;
};
export type Branch = {
  items: Items;
  eventCount: number;
  remapping(from: number, to: number): Mapping;
  addTransform(tr: Transform, selection: SelectionBookmark, options: unknown, preserve: boolean): Branch;
  constructor: new (items: Items, eventCount: number) => Branch;
};
export type Hist = {
  done: Branch;
  undone: Branch;
  /** Where the last changes were made, for telling what is one undo step with the next. */
  prevRanges: number[] | null;
  prevTime: number;
  prevComposition: number;
  constructor: new (done: Branch, undone: Branch, ranges: number[] | null, time: number, composition: number) => Hist;
};

export const historyOf = (state: EditorState) => {
  const plugin = state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith("history$"));
  return plugin && { plugin, key: (plugin as unknown as { key: string }).key, hist: plugin.getState(state) as Hist };
};

/**
 * The same list with what `tr` did between its steps, each as an item that is no step of the history. `mirrors`: the
 * steps of `tr` that took back one of the others and were put on again, as pairs of their places in `tr`, the one
 * taken back first. An item that took back a step knows where that went on again, so that a place inside what it
 * took back is found again there, as when ProseMirror's history undoes a step.
 */
export function over(branch: Branch, tr: { mapping: Mapping }, mirrors: readonly number[]): Branch {
  if (!branch.eventCount) return branch;
  const Bare = branch.items.get(0).constructor;
  const items = tr.mapping.maps.map((map, i) => {
    const pair = mirrors.indexOf(i);
    return pair >= 0 && pair % 2 === 0 ? new Bare(map, undefined, undefined, i - mirrors[pair + 1]) : new Bare(map);
  });
  return new branch.constructor(branch.items.append(items), branch.eventCount);
}

/** A step that puts something in. */
export const puts = (step: Step) =>
  (step instanceof ReplaceStep || step instanceof ReplaceAroundStep) && step.slice.size > 0;
/** Whether two maps say the same. */
export function sameMap(a: StepMap, b: StepMap): boolean {
  const ranges = (map: StepMap) => {
    const out: number[] = [];
    map.forEach((...range) => void out.push(...range));
    return out.join();
  };
  return a === b || ranges(a) === ranges(b);
}

const isWord = (c: string | undefined) => !!c && /[\p{L}\p{N}_]/u.test(c);
/** The character at `pos`; undefined: none, a node starts or ends there. */
const charAt = (doc: Node, pos: number): string | undefined => {
  if (pos < 0 || pos >= doc.content.size) return undefined;
  const at = doc.resolve(pos),
    n = at.parent.isTextblock ? at.nodeAfter : null;
  return n?.isText ? n.text?.[0] : undefined;
};

type Range = { from: number; to: number };
/** What came in since between `from` and `to` of a step, moved over `maps` to `range`; null: all that stood there has
 *  been written over. Whole words, but where the maps are `exact`, with a space of ours where one would else grow
 *  together with the word beside it. */
function cameIn(doc: Node, from: number, to: number, maps: Mapping, range: Range, exact: boolean): Range[] | null {
  const ours = new Set<number>();
  for (let p = from; p < to; p++) {
    const a = maps.map(p, 1);
    if (maps.map(p + 1, -1) === a + 1) ours.add(a);
  }
  if (to > from && !ours.size) return null;
  const out: Range[] = [];
  for (let p = range.from; p < range.to; p++) {
    if (ours.has(p)) continue;
    let a = p,
      b = p + 1;
    while (b < range.to && !ours.has(b)) b++;
    if (!exact) {
      while (a > range.from && isWord(charAt(doc, a)) && isWord(charAt(doc, a - 1))) a--;
      while (b < range.to && isWord(charAt(doc, b - 1)) && isWord(charAt(doc, b))) b++;
    }
    const last = out.at(-1),
      left = charAt(doc, (last?.to ?? range.from) - 1);
    if (isWord(charAt(doc, a)) && isWord(left) && a > (last?.to ?? range.from) && charAt(doc, a - 1) === " ") a--;
    if (last && a <= last.to) last.to = Math.max(last.to, b);
    else out.push({ from: a, to: b });
    p = b - 1;
  }
  const end = out.at(-1);
  if (end && end.to < range.to && isWord(charAt(doc, end.to - 1)) && isWord(charAt(doc, range.to)))
    if (charAt(doc, end.to) === " ") end.to++;
  return out;
}

/** The blocks of `range`, and what it has of a block it begins or ends in: of the first (`$from`'s) and the last
 *  (`$to`'s) line as text for where they join, of any other as a block of that kind. */
function pieces(doc: Node, range: Range, $from: ResolvedPos, $to: ResolvedPos) {
  const blocks: Node[] = [],
    inline: Fragment[] = [];
  doc.nodesBetween(range.from, range.to, (n, pos) => {
    if (pos >= range.from && pos + n.nodeSize <= range.to) {
      blocks.push(n);
      return false;
    }
    if (!n.isTextblock) return true;
    const part = n.content.cut(Math.max(0, range.from - pos - 1), Math.min(n.content.size, range.to - pos - 1));
    if (!part.size) return false;
    if (n === $from.parent || n === $to.parent) inline.push(part);
    else blocks.push(n.copy(part));
    return false;
  });
  return { blocks, inline };
}

/** Puts `block` after the block `at` stands in (before it, at its start), as near as one may stand; false: nowhere. */
function putBlock(tr: Transform, at: number, block: Node): boolean {
  const $at = tr.doc.resolve(at);
  if (!$at.parent.inlineContent && $at.parent.canReplaceWith($at.index(), $at.index(), block.type)) {
    tr.insert(at, block);
    return true;
  }
  for (let d = $at.depth; d > 0; d--) {
    const before = at === $at.start(d) && $at.parent.content.size > 0,
      index = before ? $at.index(d - 1) : $at.indexAfter(d - 1);
    if (!$at.node(d - 1).canReplaceWith(index, index, block.type)) continue;
    tr.insert(before ? $at.before(d) : $at.after(d), block);
    return true;
  }
  return false;
}

// Live editing has exact step maps. Unlike a file merge we can tell which letters of a word are ours, even if a peer
// typed inside it.
/** What stood between `from` and `to` and is still there after `maps`, in its runs, the last one first. */
function ours(from: number, to: number, maps: Mapping): Range[] {
  const runs: Range[] = [];
  for (let p = to - 1; p >= from; p--) {
    const at = maps.mapResult(p, 1),
      last = runs.at(-1);
    if (at.deleted) continue;
    if (last?.from === at.pos + 1) last.from = at.pos;
    else runs.push({ from: at.pos, to: at.pos + 1 });
  }
  // a move made since can have changed their order, and they are taken from right to left
  return runs.sort((p, q) => q.from - p.from);
}
const taken = ({ from, to }: Range) => new ReplaceStep(from, to, Slice.empty);
/** `original` as steps that take out only what is ours, from right to left. What was replaced comes back once, at the
 *  leftmost run: with the last step. */
function runsOf(original: ReplaceStep, maps: Mapping): ReplaceStep[] {
  return ours(original.from, original.to, maps).map((run, i, { length }) =>
    i < length - 1 ? taken(run) : new ReplaceStep(run.from, run.to, original.slice),
  );
}
/** Steps around a piece, and which of them puts back what stood there. `maps`: where the steps' own don't serve the
 *  history. */
type Around = { steps: Step[]; maps?: StepMap[]; mirror: number };
/** The same of a step that changes what stands around a piece and leaves the piece. The run beside the piece goes with
 *  the step, and so what others put farther out stays there. null: another person took the piece apart. */
function runsAround(doc: Node, original: ReplaceAroundStep, maps: Mapping) {
  const { slice, insert } = original,
    { structure } = original as { structure?: boolean },
    // what came in right at an end of the piece belongs to it, but for half of a new line there
    gap = [
      [-1, 1],
      [1, 1],
      [-1, -1],
      [1, -1],
    ]
      .map(([left, right]) => ({ from: maps.map(original.gapFrom, left), to: maps.map(original.gapTo, right) }))
      .find(({ from, to }) => {
        const { openStart, openEnd } = doc.slice(from, Math.max(from, to));
        return !openStart && !openEnd;
      });
  if (!gap) return null;
  const behind = ours(original.gapTo, original.to, maps),
    before = ours(original.from, original.gapFrom, maps),
    to = behind.at(-1)?.from === gap.to ? behind.pop()?.to : gap.to,
    from = before[0]?.to === gap.from ? before.shift()?.from : gap.from,
    middle = new ReplaceAroundStep(from ?? gap.from, to ?? gap.to, gap.from, gap.to, slice, insert, structure);
  return { steps: [...behind.map(taken), middle, ...before.map(taken)], mirror: behind.length };
}

/** runsAround's steps where those don't fit: another person's words stand among ours, or their Enter or paste has parted
 *  the piece. What of ours stands between their words and the piece is taken out first, and their words go with the
 *  piece. Nothing that stays is taken out and put in again, only the starts and ends of the nodes around it change. null:
 *  another person took the piece apart in some other way. */
function partedAround(doc: Node, original: ReplaceAroundStep, maps: Mapping) {
  const { slice, insert } = original,
    { structure } = original as { structure?: boolean },
    before = ours(original.from, original.gapFrom, maps),
    behind = ours(original.gapTo, original.to, maps),
    // ours farthest from the piece go with the step: the leftmost of those before it and the rightmost of those behind
    first = before.pop(),
    last = behind.shift(),
    // with what came in right at its ends
    gap = { from: maps.map(original.gapFrom, -1), to: maps.map(original.gapTo, 1) },
    tr = new Transform(doc);
  for (const run of [...behind, ...before]) tr.delete(run.from, run.to);
  const mirror = tr.steps.length,
    at = (pos: number) => tr.mapping.map(pos, -1),
    from = at(first?.from ?? gap.from),
    gapFrom = at(first?.to ?? gap.from),
    gapTo = at(last?.from ?? gap.to),
    to = at(last?.to ?? gap.to);
  if (from > gapFrom || gapFrom > gapTo || gapTo > to) return null;
  const whole = new ReplaceAroundStep(from, to, gapFrom, gapTo, slice, insert, structure),
    piece = tr.doc.slice(gapFrom, gapTo);
  if (!piece.openStart && !piece.openEnd ? tr.maybeStep(whole).failed : !aroundParts(tr, whole)) return null;
  // For the history it is that one step: the second of the two moves ends of nodes, and by their two maps the places
  // beside those would be lost to the changes before.
  return { steps: tr.steps, maps: [...tr.mapping.maps.slice(0, mirror), whole.getMap()], mirror };
}

/** `step`, whose piece is parted into lines and blocks side by side, as two: what stood around goes back around the
 *  first of them, and then the ends of the nodes that came back go on past the others. false: the piece isn't parted
 *  so, and `tr` may hold the first of the two. */
function aroundParts(tr: Transform, step: ReplaceAroundStep): boolean {
  const { from, to, gapFrom, gapTo, slice, insert } = step,
    { structure } = step as { structure?: boolean },
    $from = tr.doc.resolve(from),
    $first = tr.doc.resolve(gapFrom),
    $last = tr.doc.resolve(gapTo);
  if (
    !$first.parent.isTextblock ||
    !$last.parent.isTextblock ||
    $last.depth !== $first.depth ||
    $first.sharedDepth(gapTo) !== $first.depth - 1 ||
    gapTo !== $last.end()
  )
    return false;
  // The slice says what goes around the piece from some depth down. Where the parts stand higher than that, say it from
  // their height, in the nodes `from` is in.
  const start = $from.depth - slice.openStart,
    base = Math.min(start, $first.depth - 1);
  if (base < 0) return false;
  let content = slice.content;
  for (let d = start; d > base; d--) content = Fragment.from($from.node(d).copy(content));
  const open = slice.openEnd + start - base,
    openStart = slice.openStart + start - base,
    // where the piece goes in what comes back: in a line, with only the ends of its nodes behind it
    $in = tr.doc.type.create(null, content).resolve(insert + openStart),
    nodes = $in.depth - 1,
    // the nodes the parts are in, below `base`: they close behind the piece
    old = $first.depth - 1 - base;
  if (
    !$in.parent.isTextblock ||
    content.size - $in.pos !== $in.depth ||
    nodes < open ||
    to - $last.after() !== old + open
  )
    return false;
  // The first part gets what stood around, and after it the nodes of the others open again: with an empty line in one
  // that has to begin with a line, which goes with the second step.
  let again = Fragment.empty,
    // what stands first in the innermost of them
    next = $first.node(-1).content.cut($first.after() - $first.start(-1), $last.after() - $first.start(-1));
  for (let d = base + old; d > base; d--) {
    const node = $first.node(d),
      needs = node.type.contentMatch.fillBefore(next) ?? Fragment.empty;
    next = again = Fragment.from(node.copy(needs.append(again)));
  }
  const reopened = again.size - old;
  const one = new ReplaceAroundStep(
    from,
    $first.after(),
    gapFrom,
    $first.end(),
    new Slice(content.append(again), openStart, old),
    insert,
    structure,
  );
  if (tr.maybeStep(one).failed) return false;
  // Then the ends of its nodes go behind the other parts, and those of them that were open take in what follows.
  let ends = Slice.empty;
  for (let d = nodes; d > open; d--)
    ends = new Slice(Fragment.from($in.node(d).copy(ends.content)), ends.openStart + 1, 0);
  const end = from + insert + ($first.end() - gapFrom) + 1,
    others = one.getMap().map($last.after(), -1);
  const on = new ReplaceAroundStep(end, others + old + open, end + nodes + reopened, others, ends, 0, reopened === old);
  return !tr.maybeStep(on).failed;
}

/** The maps of a step taken back, the way its neighbours in the history count, and which of them puts back what the step
 *  took out: a place in there is found again through that one. */
type Back = { maps: StepMap[]; mirror: number };

/** All of `steps` done to `tr`, or none, when one of them doesn't fit. */
function all(tr: Transform, steps: Step[]): true | null {
  const whole = new Transform(tr.doc);
  if (steps.some((step) => whole.maybeStep(step).failed)) return null;
  for (const step of steps) tr.step(step);
  return true;
}

/** `step`, at `from` to `to` before `maps`, done to `tr` around what came in since. The maps are those of doing the step
 *  as it is and then putting that back; null: nothing is done. */
export function around(tr: Transform, step: Step, original: Step, maps: Mapping, exact: boolean): Back | null {
  if (step instanceof ReplaceAroundStep && original instanceof ReplaceAroundStep) {
    if (exact) {
      for (const way of [runsAround, partedAround]) {
        const done: Around | null = way(tr.doc, original, maps);
        if (done && all(tr, done.steps))
          return { maps: done.maps ?? done.steps.map((s) => s.getMap()), mirror: done.mirror };
      }
      return null;
    }
    const { from, gapFrom, gapTo, to } = step;
    if (
      cameIn(tr.doc, original.from, original.gapFrom, maps, { from, to: gapFrom }, exact)?.length ||
      cameIn(tr.doc, original.gapTo, original.to, maps, { from: gapTo, to }, exact)?.length
    )
      return null;
  }
  if (!(step instanceof ReplaceStep && original instanceof ReplaceStep)) return plainly(tr, step);
  // Another person has taken out all that was there. What was there before still goes back where it stood: without it
  // the words that an undo has just brought back would be gone for good.
  if (exact && original.from < original.to && !ours(original.from, original.to, maps).length)
    return step.slice.size ? plainly(tr, new ReplaceStep(step.from, step.from, step.slice)) : { maps: [], mirror: 0 };
  const { doc } = tr,
    range: Range = { from: step.from, to: step.to },
    holes = cameIn(doc, original.from, original.to, maps, range, exact),
    $from = doc.resolve(range.from),
    $to = doc.resolve(range.to),
    oneLine = $from.sameParent($to) && $from.parent.isTextblock;
  if (exact && original.from < original.to && (oneLine || holes?.length)) {
    const runs = runsOf(original, maps);
    // one fails that begins in one line and ends between two others: another person's line stands there
    if (all(tr, runs)) return { maps: runs.map((run) => run.getMap()), mirror: runs.length - 1 };
  }
  if (!holes) return null;
  if (!holes.length) {
    // what came in right beside it would grow together with the word on the other side
    const left = charAt(doc, range.from - 1),
      right = charAt(doc, range.to);
    const beside = maps.map(original.to, 1) !== range.to || maps.map(original.from, -1) !== range.from;
    if (range.to > range.from && !step.slice.size && beside && isWord(left) && isWord(right)) {
      if (!oneLine) return twoLines(tr, step, $from, $to);
      if (charAt(doc, range.from) === " ") holes.push({ from: range.from, to: range.from + 1 });
      else if (charAt(doc, range.to - 1) === " ") holes.push({ from: range.to - 1, to: range.to });
    }
    if (!holes.length) return plainly(tr, step);
  }
  const whole = new Transform(doc);
  if (whole.maybeStep(step).failed) return null;
  let at = range.from + step.slice.size;
  if (oneLine) {
    for (const h of holes) {
      const kept = doc.slice(h.from, h.to);
      whole.replace(at, at, kept);
      at += kept.size;
    }
    // ours between them, the last first
    let end = range.to;
    for (const h of [...holes].reverse()) {
      if (end > h.to) tr.delete(h.to, end);
      end = h.from;
    }
    if (end > range.from || step.slice.size) tr.replace(range.from, end, step.slice);
    return { maps: [...whole.mapping.maps], mirror: 0 };
  }
  const others = holes.map((h) => pieces(doc, h, $from, $to));
  for (const f of others.flatMap((p) => p.inline)) {
    if (!whole.doc.resolve(at).parent.isTextblock) return null;
    whole.replace(at, at, new Slice(f, 0, 0));
    at += f.size;
  }
  // the first nearest: the others go between, the last first
  for (const b of others.flatMap((p) => p.blocks).reverse()) if (!putBlock(whole, at, b)) return null;
  const again = new Transform(doc);
  towards(again, doc, whole.doc, 0);
  if (!again.doc.eq(whole.doc)) return null;
  for (const s of again.steps) tr.step(s);
  return { maps: [...whole.mapping.maps], mirror: 0 };
}
/** `step`, which would make one line of `$from`'s and `$to`'s, done but for that: the two stay two. */
function twoLines(tr: Transform, step: ReplaceStep, $from: ResolvedPos, $to: ResolvedPos): Back | null {
  const d = $from.sharedDepth($to.pos) + 1,
    cut = new Transform(tr.doc),
    whole = new Transform(tr.doc);
  if ($from.depth < d || $to.depth < d) return null;
  cut.delete($to.start(), $to.pos);
  if ($from.after(d) < $to.before(d)) cut.delete($from.after(d), $to.before(d));
  cut.delete($from.pos, $from.end());
  if (whole.maybeStep(step).failed) return null;
  whole.replace($from.pos, $from.pos, cut.doc.slice($from.pos, cut.mapping.map($to.pos)));
  if (!whole.doc.eq(cut.doc)) return null;
  for (const s of cut.steps) tr.step(s);
  return { maps: [...whole.mapping.maps], mirror: 0 };
}
const plainly = (tr: Transform, step: Step): Back | null =>
  tr.maybeStep(step).failed ? null : { maps: [tr.mapping.maps[tr.mapping.maps.length - 1]], mirror: 0 };

/** Whether the note is edited live: every change has its exact map then, and each step of it is one of the history. */
const isLive = (state: EditorState) => state.plugins.some((p) => p.spec.historyPreserveItems);

/** A transaction's meta: documents to keep as versions, each with words that Ctrl Z couldn't put back. */
export const asideMeta = "paperboatAside";

/** How many letters and pictures `content` has. */
function wordsIn(content: Fragment | Node): number {
  let n = 0;
  content.descendants((node) => {
    if (node.isLeaf) n += node.text?.length ?? 1;
  });
  return n;
}

/** What a step would have put in at `at`, after the first `after` steps of the undo. */
type Missing = { slice: Slice; at: number; after: number };

/** `tr`'s document with what is `missing` from it put in: each where it would have gone, or at the end of the note where
 *  it doesn't go in whole there. */
function withMissing(tr: Transform, missing: Missing[]): Node {
  const places = missing.map((m) => ({ slice: m.slice, at: tr.mapping.slice(m.after).map(m.at, -1) }));
  let doc = tr.doc;
  for (const { slice, at } of places.sort((a, b) => b.at - a.at)) {
    const there = new Transform(doc).replace(at, at, slice).doc;
    doc =
      wordsIn(there) === wordsIn(doc) + wordsIn(slice.content)
        ? there
        : new Transform(doc).insert(doc.content.size, slice.content).doc;
  }
  return doc;
}

/** A transaction's meta: a change that had to stay in the note, as Ctrl Z couldn't take it back. */
export const stayedMeta = "paperboatStayed";
/** The words such a change had put in, and how many changes of the history are older than it. */
type Stayed = { words: string[]; below: number };
const stayedKey = new PluginKey<Stayed[]>(stayedMeta);

/** The words of `content` from `from` to `to`; a picture or a formula is one. */
const wordsOf = (content: Fragment, from = 0, to = content.size): string[] =>
  content
    .textBetween(from, to, " ", (leaf) =>
      Object.values(leaf.attrs)
        .join()
        .replace(/[^\p{L}\p{N}_]/gu, "_"),
    )
    .match(/[\p{L}\p{N}_]+/gu) ?? [];

/** The words where the change from `end` on put something in, as they stand in `doc`: whole, so that a paste into the
 *  middle of a word has that word. */
function putBy(branch: Branch, end: number, doc: Node): string[] {
  const { length } = branch.items,
    maps = branch.remapping(end, length),
    words: string[] = [];
  for (let i = end; i < length; i++) {
    const step = branch.items.get(i).step?.map(maps.slice(i - end + 1));
    const ranges =
      step instanceof ReplaceStep
        ? [[step.from, step.to]]
        : step instanceof ReplaceAroundStep
          ? [
              [step.from, step.gapFrom],
              [step.gapTo, step.to],
            ]
          : [];
    for (let [from, to] of ranges) {
      if (from >= to) continue;
      while (isWord(charAt(doc, from - 1)) && isWord(charAt(doc, from))) from--;
      while (isWord(charAt(doc, to - 1)) && isWord(charAt(doc, to))) to++;
      words.push(...wordsOf(doc.content, from, to));
    }
  }
  return words;
}

/** Whether taking back the change from `end` on would put in words that one of `newer`, which stayed, has in the note:
 *  they would stand twice. A move takes out what it puts back. */
function twice(branch: Branch, end: number, doc: Node, newer: Stayed[]): boolean {
  if (!newer.length) return false;
  const there = new Set(wordsOf(doc.content)),
    held = newer.flatMap((s) => s.words).filter((w) => there.has(w));
  for (let i = end; held.length && i < branch.items.length; i++) {
    const { step } = branch.items.get(i);
    if (!(step instanceof ReplaceStep || step instanceof ReplaceAroundStep) || isMoved(step)) continue;
    // a short one only as a word of its own: as part of one it is found anywhere
    if (wordsOf(step.slice.content).some((w) => held.some((h) => (w.length > 2 ? h.includes(w) : h === w))))
      return true;
  }
  return false;
}

/** The newest change of `branch` taken back, as prosemirror-history's popEvent does it when others' changes are kept.
 *  A change may put something back and take something away: a block moved goes back to its old place and leaves the new
 *  one. With nowhere to put it back, taking it away would lose it, so then all of the change stays. `newer`, when it is
 *  taken back and not done again: the changes made after it that stayed. It stays with them, rather than put their words
 *  in a second time, and `stays` has its words. */
function pop(branch: Branch, state: EditorState, newer?: Stayed[]) {
  const { items } = branch;
  const exact = isLive(state);
  let end = items.length;
  while (!items.get(end - 1).selection) end--;
  end--;
  const maps = branch.remapping(end, items.length),
    tr = state.tr;
  let mapFrom = maps.maps.length,
    selection: SelectionBookmark | undefined;
  const Bare = items.get(end).constructor, // an item with a map only
    before: Item[] = [],
    after: Item[] = [];
  let stays = false,
    refused = false,
    words = false;
  const missing: Missing[] = [],
    doubles = !!newer && twice(branch, end, state.doc, newer),
    there = doubles ? wordsOf(state.doc.content) : [];
  for (let i = items.length - 1; i >= end; i--) {
    const item = items.get(i);
    if (!item.step) {
      mapFrom--;
      before.push(item);
      continue;
    }
    before.push(new Bare(item.map));
    const since = maps.slice(mapFrom),
      step = item.step.map(since),
      at = tr.steps.length,
      done = doubles ? null : step && around(tr, step, item.step, since, exact),
      slice = item.step instanceof ReplaceStep || item.step instanceof ReplaceAroundStep ? item.step.slice : null;
    if (isMoved(item.step)) tr.steps.slice(at).forEach(markMoved);
    words ||= !!slice && wordsIn(slice.content) > 0;
    refused ||= !!step && !done;
    if (!done && puts(item.step)) {
      stays = true;
      const { from } = item.step as ReplaceStep | ReplaceAroundStep;
      // one that would double words may hold others, which are nowhere in the note
      if (slice && !(doubles && wordsOf(slice.content).every((w) => there.some((h) => h.includes(w)))))
        missing.push({ slice, at: since.map(from, -1), after: tr.steps.length });
    }
    mapFrom--;
    done?.maps.forEach((map, n) => {
      const mirrors = n === done.mirror;
      after.push(new Bare(map, undefined, undefined, mirrors ? after.length + before.length : undefined));
      maps.appendMap(map, mirrors ? mapFrom : undefined);
    });
    if (item.selection) selection = item.selection.map(maps.slice(mapFrom));
  }
  if (!selection) throw new Error("Missing history selection");
  const left = (more: Item[]) => new branch.constructor(items.slice(0, end).append(more), branch.eventCount - 1);
  before.reverse();
  // one that nothing could be done of has to stay too
  stays ||= doubles || (refused && !tr.docChanged);
  if (!stays) return { tr, selection, left: left(before.concat(after)) };
  // All of it stays in the note. Words it would have put back are kept in a version, as near to their places as can be.
  const aside = words && missing.length ? withMissing(tr, missing) : undefined;
  return {
    tr: state.tr,
    selection: state.selection.getBookmark(),
    left: left(before),
    aside,
    stays: newer && putBy(branch, end, state.doc),
  };
}

/** Where a change stands: the end of its first one, as prosemirror-history has it. */
function placeOf(state: EditorState, tr: Transform): Selection {
  for (const [i, map] of tr.mapping.maps.entries()) {
    let pos = -1;
    map.forEach((_, end) => {
      pos = end;
    });
    const step = tr.steps[i];
    if (pos < 0 && (step instanceof AddMarkStep || step instanceof RemoveMarkStep)) pos = step.to;
    if (pos > -1) return Selection.near(state.doc.resolve(Math.min(pos, state.doc.content.size)));
  }
  return state.selection;
}

const command =
  (isRedo: boolean): Command =>
  (state, dispatch, view) => {
    const h = historyOf(state),
      from = h && (isRedo ? h.hist.undone : h.hist.done);
    if (!h || !from?.eventCount) return false;
    if (!dispatch) return true;
    if (!othersSince(from)) {
      const plain = isRedo ? plainRedo : plainUndo;
      return plain(state, (tr) => dispatch(moving(from, tr)), view);
    }
    const stayed = isRedo ? undefined : (stayedKey.getState(state) ?? []),
      popOne = (branch: Branch) =>
        pop(
          branch,
          state,
          stayed?.filter((s) => s.below >= branch.eventCount),
        );
    let popped = popOne(from);
    const aside = popped.aside ? [popped.aside] : [];
    // Nothing of it is left to take back: the one before it. A Ctrl Z ends at one that has to stay.
    while (!popped.tr.docChanged && !popped.stays && popped.left.eventCount) {
      popped = popOne(popped.left);
      if (popped.aside) aside.push(popped.aside);
    }
    const { tr, left, selection, stays } = popped,
      other = isRedo ? h.hist.done : h.hist.undone,
      added = tr.docChanged
        ? other.addTransform(tr, placeOf(state, tr).getBookmark(), h.plugin.spec.config, isLive(state))
        : other,
      historyState = new h.hist.constructor(isRedo ? added : left, isRedo ? left : added, null, 0, -1);
    if (aside.length) (tr as Transaction).setMeta(asideMeta, aside);
    if (stays) (tr as Transaction).setMeta(stayedMeta, { words: stays, below: left.eventCount });
    dispatch(
      (tr.setSelection(selection.resolve(tr.doc)) as Transaction)
        .setMeta(h.key, { redo: isRedo, historyState })
        .scrollIntoView(),
    );
    return true;
  };

/** `tr`, ProseMirror's own undo of the newest change of `branch`: of the steps that take back moved ones, moved. */
function moving({ items }: Branch, tr: Transaction): Transaction {
  // with nothing come in since, its steps are those of the items, the newest first
  for (let i = 0; i < tr.steps.length; i++)
    if (isMoved(items.get(items.length - 1 - i).step as Step)) markMoved(tr.steps[i]);
  return tr;
}

/** Whether anything that is no step of the history came in since the newest change of `branch` began. */
function othersSince({ items }: Branch): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items.get(i);
    if (!item.step) return true;
    if (item.selection) return false;
  }
  return false;
}

export const undo = command(false);
export const redo = command(true);

/** The history, and the browser's own Undo and Redo (its menu) as these two: the history's plugin has its own. */
export const ownHistory = (depth: number): Plugin[] => [
  new Plugin({
    props: {
      handleDOMEvents: {
        beforeinput(view, e) {
          const act = { historyUndo: undo, historyRedo: redo }[e.inputType];
          if (!act || !view.editable) return false;
          e.preventDefault();
          act(view.state, view.dispatch, view);
          return true;
        },
      },
    },
  }),
  history({ depth }),
  // what stayed, for the changes before it
  new Plugin<Stayed[]>({
    key: stayedKey,
    state: {
      init: () => [],
      apply(tr, kept, _, state) {
        const more = tr.getMeta(stayedMeta) as Stayed | undefined,
          count = historyOf(state)?.hist.done.eventCount ?? 0;
        if (!more && kept.every((s) => s.below <= count)) return kept;
        const all = more ? [...kept, more] : kept;
        return all.map((s) => ({ ...s, below: Math.min(s.below, count) })).filter((s) => s.below > 0);
      },
    },
  }),
];
