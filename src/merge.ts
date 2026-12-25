// Two texts typed from one (malachite#523): merged in their lines, as a Git merge is, except that two lines next to
// each other, one changed on each side, are two places, and that where the changes of the two meet, each line that
// only one of them changed goes in. Pure: what a window does with it is its own.

import { diff, type Hunk } from "./diff.js";

/** A change to lines. `blank`: all it takes out are lines that say nothing, so it also has the spot before them. */
type Change = Hunk<string> & { blank?: boolean };

/** Whether `p` puts something where `q`, a rewrite of blank lines, begins. */
const before = (p: Change, q: Change) => !!q.blank && p.from === p.to && p.from === q.from;

/** Whether two changes to one text are to the same place: their items overlap, or both put something at one spot. */
const clash = (p: Change, q: Change) =>
  (p.from < q.to && q.from < p.to) ||
  (p.from === p.to && q.from === q.to && p.from === q.from) ||
  before(p, q) ||
  before(q, p);

const equal = (p: Hunk<string>, q: Hunk<string>) =>
  p.from === q.from && p.to === q.to && p.with.length === q.with.length && p.with.every((l, i) => l === q.with[i]);

const linesOf = (s: string) => s.split(/\r\n|\n|\r/);

/** A line that says too little to show that it stayed where it was: blank, a rule, a fence. */
const weak = (line: string) => !/[\p{L}\p{N}]/u.test(line);
const wordsOf = (line: string): string[] => line.match(/[\p{L}\p{M}\p{N}_]+/gu) ?? [];

/** How surely `y` is the line `x`, kept or changed: more for more words in common, nothing when those are fewer than
 *  half of theirs. A line kept as it was counts too, a blank one least. */
function alike(x: string, y: string) {
  const a = wordsOf(x),
    left = wordsOf(y),
    n = a.length + left.length;
  if (x === y) return 1 + n;
  let common = 0;
  for (const word of a) {
    const at = left.indexOf(word);
    if (at < 0) continue;
    left.splice(at, 1);
    common++;
  }
  return 4 * common >= n ? common : 0;
}

/** The most lines of one stretch times those of the other that are still paired one with one. */
const MOST = 40_000;

/** The lines `b` changed from `a`, each line of `a` paired with the one of `b` that is most like it, in their order. */
function paired(a: string[], b: string[]): Hunk<string>[] | undefined {
  if (a.length * b.length > MOST) return;
  const score = a.map((x) => b.map((y) => alike(x, y)));
  // best[i][j]: the most that the lines of `a` from i and those of `b` from j can come to
  const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], score[i][j] && score[i][j] + best[i + 1][j + 1]);
  const out: Hunk<string>[] = [];
  let i = 0,
    j = 0,
    from = 0, // where the lines that have no pair begin
    start = 0;
  const alone = () => {
    if (from < i || start < j) out.push({ from, to: i, with: b.slice(start, j) });
  };
  while (i < a.length && j < b.length) {
    if (score[i][j] && best[i][j] === score[i][j] + best[i + 1][j + 1]) {
      alone();
      if (a[i] !== b[j]) out.push({ from: i, to: i + 1, with: [b[j]] });
      from = ++i;
      start = ++j;
    } else if (best[i][j] === best[i + 1][j]) i++;
    else j++;
  }
  [i, j] = [a.length, b.length];
  alone();
  return out;
}

/** Whether a line with words that one of `hunks` takes out is, kept or changed, one that only another puts in. */
const carried = (a: string[], hunks: Hunk<string>[]) =>
  hunks.some((h) =>
    a
      .slice(h.from, h.to)
      .some(
        (x) =>
          !weak(x) && !h.with.some((y) => alike(x, y)) && hunks.some((g) => g !== h && g.with.some((y) => alike(x, y))),
      ),
  );

/** What makes the lines `a` into `b`. A line diff takes a blank line for one that stayed even when the line beside it
 *  went across it: a changed line then reads as put in before it and taken out after it, and a merge kept both sides'
 *  words of it (malachite#575). Where changes with only such lines between them read so, they are looked at again as
 *  one stretch, where words say which line is which. */
function changes(a: string[], b: string[]): Hunk<string>[] {
  const groups: Hunk<string>[][] = [];
  for (const h of diff(a, b)) {
    const last = groups.at(-1);
    if (last && a.slice(last[last.length - 1].to, h.from).every(weak)) last.push(h);
    else groups.push([h]);
  }
  const out: Hunk<string>[] = [];
  let shift = 0; // how much further on a line of `a` stands in `b`, after the hunks so far
  for (const group of groups) {
    const { from } = group[0],
      { to } = group[group.length - 1],
      by = group.reduce((n, h) => n + h.with.length - (h.to - h.from), 0),
      again = carried(a, group) && paired(a.slice(from, to), b.slice(from + shift, to + shift + by));
    out.push(...(again ? again.map((h) => ({ ...h, from: from + h.from, to: from + h.to })) : group));
    shift += by;
  }
  return out;
}

/** `lines` with each of `hunks`, which are in order and lie within `from..to`, put in. */
function applied(lines: string[], hunks: Hunk<string>[], from = 0, to = lines.length) {
  const out: string[] = [];
  let at = from;
  for (const h of hunks) {
    out.push(...lines.slice(at, h.from), ...h.with);
    at = h.to;
  }
  out.push(...lines.slice(at, to));
  return out;
}

/** The words of `x` that are not in `y`, each as often as it is missing there. */
function without(x: string[], y: string[]) {
  const rest = [...y];
  return x.filter((word) => {
    const at = rest.indexOf(word);
    if (at < 0) return true;
    rest.splice(at, 1);
    return false;
  });
}

/** Whether words went between the lines of `p` and those of `q`, a later change to `a`: a line broken in two, two
 *  joined, or a paragraph wrapped anew. One word that left the one and stands in the other now is enough. */
function rewrapped(a: string[], p: Change, q: Change) {
  const [x, y] = [p, q].map((h) => {
    const was = a.slice(h.from, h.to).flatMap(wordsOf),
      now = h.with.flatMap(wordsOf);
    return { lost: without(was, now), gained: without(now, was) };
  });
  return x.lost.some((word) => y.gained.includes(word)) || y.lost.some((word) => x.gained.includes(word));
}

/** `parts`, changes to `a` in order, in groups: those that words went between are in one, with all between them. */
function together(a: string[], parts: Change[]) {
  const out: Change[][] = [];
  for (let i = 0; i < parts.length; ) {
    let end = i;
    for (let k = i; k <= end; k++)
      for (let j = parts.length - 1; j > end; j--) if (rewrapped(a, parts[k], parts[j])) end = j;
    out.push(parts.slice(i, end + 1));
    i = end + 1;
  }
  return out;
}

/** `parts` as one change. */
function one(a: string[], parts: Change[]): Change {
  if (parts.length === 1) return parts[0];
  const { from } = parts[0],
    { to } = parts[parts.length - 1];
  return { from, to, with: applied(a, parts, from, to) };
}

/** `h`, a change to `lines`, line by line: each line changed or taken out by itself, and what is put in between them.
 *  Lines that can't be told apart stay one change: new ones with no likeness to those they took the place of, and
 *  those that words went between. */
function lineByLine(lines: string[], h: Hunk<string>): Change[] {
  const a = lines.slice(h.from, h.to),
    parts = paired(a, h.with)?.flatMap((p): Change[] => {
      if (!p.with.length) return a.slice(p.from, p.to).map((_, i) => ({ ...p, from: p.from + i, to: p.from + i + 1 }));
      return [{ ...p, blank: p.from < p.to && a.slice(p.from, p.to).every(weak) }];
    });
  if (!parts) return [h];
  return together(a, parts).map((group) => {
    const p = one(a, group);
    return { ...p, from: h.from + p.from, to: h.from + p.to };
  });
}

/** `mine` and `theirs`, both made from `base`, as one text: each side's changes. Where both changed the same lines,
 *  `text` has mine there and `clashes` counts it, once for lines next to each other. Lines end as `mine` ends them. */
export function merge3(base: string, mine: string, theirs: string): { text: string; clashes: number } {
  if (mine === base || mine === theirs) return { text: theirs, clashes: 0 };
  if (theirs === base) return { text: mine, clashes: 0 };
  const lines = linesOf(base),
    ours = changes(lines, linesOf(mine)),
    others = changes(lines, linesOf(theirs));
  // A change that meets one of the other side's is weighed line by line; one that both made is not. `of` keeps what
  // it was a part of: lines of changes that never met stand in the order those do.
  const parts = (h: Hunk<string>, their: Hunk<string>[]) =>
    (their.some((o) => clash(o, h)) && !their.some((o) => equal(o, h)) ? lineByLine(lines, h) : [h]).map(
      (p: Change) => ({
        ...p,
        of: h,
      }),
    );
  const split = new Map(ours.map((o) => [o, parts(o, others)])),
    kept = [...split.values()].flat(),
    take = [...kept],
    lost: { from: number; to: number }[] = [];
  for (const t of others) {
    const met = ours.filter((o) => clash(o, t)),
      near = met.flatMap((o) => split.get(o) ?? []),
      said = met.flatMap((o) => o.with);
    for (const h of parts(t, ours)) {
      if (kept.some((o) => equal(o, h))) continue; // the same change on both sides: once
      const same = near.filter((o) => clash(o, h));
      if (same.length)
        lost.push({ from: Math.min(h.from, ...same.map((o) => o.from)), to: Math.max(h.to, ...same.map((o) => o.to)) });
      else if ((h.from < h.to && !h.blank) || !h.with.some((l) => !weak(l) && said.includes(l))) take.push(h);
      // lines put in with one that my side put there too would say it twice: they stay out, a clash if more is lost
      else if (h.with.some((l) => !weak(l) && !said.includes(l))) lost.push(h);
    }
  }
  let clashes = 0,
    end = -1;
  for (const { from, to } of lost.sort((p, q) => p.from - q.from)) {
    if (from > end) clashes++;
    end = Math.max(end, to);
  }
  // in the text's order; an insertion before a replacement that starts where it stands
  take.sort((p, q) => p.from - q.from || p.to - q.to || p.of.from - q.of.from || p.of.to - q.of.to);
  return { text: applied(lines, take).join(mine.includes("\r\n") ? "\r\n" : "\n"), clashes };
}
