// Undo and redo that take back only what was done in this window. ProseMirror's history moves a step
// over what came in after it and then applies it whole: the undo of an Enter takes away everything that
// stands between the two halves by now, another person's paragraph too. Here a step goes around what came in since: that
// stays, whole words of it, and only the rest goes. With nothing come in since, it is ProseMirror's own undo.
import { type Fragment, type Node, type ResolvedPos, Slice } from "prosemirror-model";
import { history, redo as plainRedo, undo as plainUndo } from "prosemirror-history";
import {
  type Command,
  type EditorState,
  Plugin,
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
  /** The same list with `maps` between its steps: what came in that is no step of the history. */
  addMaps(maps: StepMap[]): Branch;
  addTransform(tr: Transform, selection: SelectionBookmark, options: unknown, preserve: boolean): Branch;
  /** The list moved on over a rebase: its last `count` steps were taken back, other steps came in, and they went on
   *  again (the mirror of each step that took one back is where it went on). */
  rebased(tr: { mapping: Mapping; steps: Step[]; docs: Node[] }, count: number): Branch;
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
 *  been written over. Whole words, with a space of ours where one would else grow together with the word beside it. */
function cameIn(doc: Node, from: number, to: number, maps: Mapping, range: Range): Range[] | null {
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
    while (a > range.from && isWord(charAt(doc, a)) && isWord(charAt(doc, a - 1))) a--;
    while (b < range.to && isWord(charAt(doc, b - 1)) && isWord(charAt(doc, b))) b++;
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

// Live editing has exact step maps. Unlike a file merge we can tell which letters of a word
// are ours, even if a peer typed inside it. Delete the surviving runs from right to left,
// restoring any replaced text only once, at the leftmost run.
export function undoRanges(original: ReplaceStep, mapping: Mapping) {
  const runs: ReplaceStep[] = [];
  let end = -1,
    start = -1;
  for (let p = original.to - 1; p >= original.from; p--) {
    const at = mapping.mapResult(p, 1);
    if (at.deleted) continue;
    if (at.pos + 1 !== start) {
      if (start >= 0) runs.push(new ReplaceStep(start, end, Slice.empty));
      end = at.pos + 1;
    }
    start = at.pos;
  }
  if (start >= 0) runs.push(new ReplaceStep(start, end, original.slice));
  return runs;
}

/** `step`, at `from` to `to` before `maps`, done to `tr` around what came in since. Returns the maps of doing the step
 *  as it is and then putting that back, the way its neighbours in the history count; null: nothing is done. */
function around(tr: Transform, step: Step, original: Step, maps: Mapping, exact: boolean): StepMap[] | null {
  if (step instanceof ReplaceAroundStep && original instanceof ReplaceAroundStep) {
    const { from, gapFrom, gapTo, to } = step;
    if (
      cameIn(tr.doc, original.from, original.gapFrom, maps, { from, to: gapFrom })?.length ||
      cameIn(tr.doc, original.gapTo, original.to, maps, { from: gapTo, to })?.length
    )
      return null;
  }
  if (!(step instanceof ReplaceStep && original instanceof ReplaceStep)) return plainly(tr, step);
  if (
    exact &&
    original.from < original.to &&
    (!step.slice.size || step.slice.content.firstChild?.isText) &&
    tr.doc.resolve(step.from).sameParent(tr.doc.resolve(step.to)) &&
    tr.doc.resolve(step.from).parent.isTextblock
  ) {
    const runs = undoRanges(original, maps),
      whole = new Transform(tr.doc);
    // a run may begin in one line and end in the next, when another person made two lines of it
    if (runs.every((run) => !whole.maybeStep(run).failed)) {
      for (const run of runs) tr.step(run);
      return runs.map((run) => run.getMap());
    }
  }
  const { doc } = tr,
    range: Range = { from: step.from, to: step.to },
    holes = cameIn(doc, original.from, original.to, maps, range);
  if (!holes) return null;
  const $from = doc.resolve(range.from),
    $to = doc.resolve(range.to),
    oneLine = $from.sameParent($to) && $from.parent.isTextblock;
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
    return [...whole.mapping.maps];
  }
  const all = holes.map((h) => pieces(doc, h, $from, $to));
  for (const f of all.flatMap((p) => p.inline)) {
    if (!whole.doc.resolve(at).parent.isTextblock) return null;
    whole.replace(at, at, new Slice(f, 0, 0));
    at += f.size;
  }
  // the first nearest: the others go between, the last first
  for (const b of all.flatMap((p) => p.blocks).reverse()) if (!putBlock(whole, at, b)) return null;
  const ours = new Transform(doc);
  towards(ours, doc, whole.doc, 0);
  if (!ours.doc.eq(whole.doc)) return null;
  for (const s of ours.steps) tr.step(s);
  return [...whole.mapping.maps];
}
/** `step`, which would make one line of `$from`'s and `$to`'s, done but for that: the two stay two. */
function twoLines(tr: Transform, step: ReplaceStep, $from: ResolvedPos, $to: ResolvedPos): StepMap[] | null {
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
  return [...whole.mapping.maps];
}
const plainly = (tr: Transform, step: Step): StepMap[] | null =>
  tr.maybeStep(step).failed ? null : [tr.mapping.maps[tr.mapping.maps.length - 1]];

/** The newest change of `branch` taken back, as prosemirror-history's popEvent does it when others' changes are kept.
 *  A change may put something back and take something away: a block moved goes back to its old place and leaves the new
 *  one. With nowhere to put it back, taking it away would lose it, so then all of the change stays. */
function pop(branch: Branch, state: EditorState) {
  const { items } = branch;
  const exact = state.plugins.some((p) => p.spec.historyPreserveItems);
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
  let stays = false;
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
      done = step && around(tr, step, item.step, since, exact);
    if (!done && item.step instanceof ReplaceStep && item.step.slice.size) stays = true;
    mapFrom--;
    done?.forEach((map, n) => {
      after.push(new Bare(map, undefined, undefined, n ? undefined : after.length + before.length));
      maps.appendMap(map, n ? undefined : mapFrom);
    });
    if (item.selection) selection = item.selection.map(maps.slice(mapFrom));
  }
  if (!selection) throw new Error("Missing history selection");
  const left = (more: Item[]) => new branch.constructor(items.slice(0, end).append(more), branch.eventCount - 1);
  before.reverse();
  if (stays) return { tr: state.tr, selection: state.selection.getBookmark(), left: left(before) };
  return { tr, selection, left: left(before.concat(after)) };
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
    if (!othersSince(from)) return (isRedo ? plainRedo : plainUndo)(state, dispatch, view);
    let popped = pop(from, state);
    // nothing of it is left to take back: the one before it
    while (!popped.tr.docChanged && popped.left.eventCount) popped = pop(popped.left, state);
    const { tr, left, selection } = popped,
      other = isRedo ? h.hist.done : h.hist.undone,
      added = tr.docChanged
        ? other.addTransform(tr, placeOf(state, tr).getBookmark(), h.plugin.spec.config, false)
        : other,
      historyState = new h.hist.constructor(isRedo ? added : left, isRedo ? left : added, null, 0, -1);
    dispatch(
      (tr.setSelection(selection.resolve(tr.doc)) as Transaction)
        .setMeta(h.key, { redo: isRedo, historyState })
        .scrollIntoView(),
    );
    return true;
  };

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
];
