import type { Node } from "prosemirror-model";
import type { Transform } from "prosemirror-transform";
import { diff } from "./diff.js";

/** The changes that make `a` (its content at `start`) into `b`, each where the two differ: what is the same in both is
 *  in none of them. */
export function towards(tr: Transform, a: Node, b: Node, start: number) {
  const kids = (n: Node) => Array.from({ length: n.childCount }, (_, i) => n.child(i)),
    was = kids(a);
  const at = (i: number) => was.slice(0, i).reduce((n, k) => n + k.nodeSize, start);
  for (const h of diff(was, kids(b), (x, y) => x.eq(y)).reverse()) {
    const old = was.slice(h.from, h.to);
    // a block becomes the one of its kind that has most of it; the others of the change go, or come, whole
    const pair = old.length && h.with.length ? h.with.findIndex((n) => n.hasMarkup(old[0].type, old[0].attrs)) : -1;
    if (pair < 0 || old[0].isLeaf || old[0].isAtom) {
      tr.replaceWith(at(h.from), at(h.to), h.with);
      continue;
    }
    if (at(h.from + 1) < at(h.to) || pair + 1 < h.with.length)
      tr.replaceWith(at(h.from + 1), at(h.to), h.with.slice(pair + 1));
    const pos = at(h.from),
      to = h.with[pair];
    if (old[0].isTextblock) {
      const from = old[0].content.findDiffStart(to.content),
        end = old[0].content.findDiffEnd(to.content);
      if (from !== null && end) {
        const over = Math.max(0, from - Math.min(end.a, end.b));
        tr.replace(pos + 1 + from, pos + 1 + end.a + over, to.slice(from, end.b + over));
      }
    } else towards(tr, old[0], to, pos + 1);
    if (pair) tr.insert(pos, h.with.slice(0, pair));
  }
}
