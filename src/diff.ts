/** A change to `a`'s items `from..to` (to excluded): put `with` there. */
export type Hunk<T> = { from: number; to: number; with: T[] };

/** How many differing items are looked through before the rest is taken as one change. */
const MOST = 4000;

/** What makes `a` into `b`, in order: Myers' diff over the items, `same` telling two apart. */
export function diff<T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean = Object.is): Hunk<T>[] {
  let start = 0,
    endA = a.length,
    endB = b.length;
  while (start < endA && start < endB && same(a[start], b[start])) start++;
  while (endA > start && endB > start && same(a[endA - 1], b[endB - 1])) {
    endA--;
    endB--;
  }
  const n = endA - start,
    m = endB - start;
  if (!n && !m) return [];
  const whole = [{ from: start, to: endA, with: b.slice(start, endB) }];
  if (!n || !m) return whole;
  // v[k]: how far along `a` the furthest path on diagonal k (x - y) has come; `trace[d]` v as it was before step d
  const max = Math.min(n + m, MOST),
    v = new Int32Array(2 * max + 2),
    trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice(max - d, max + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[max + k - 1] < v[max + k + 1]) ? v[max + k + 1] : v[max + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && same(a[start + x], b[start + y])) {
        x++;
        y++;
      }
      v[max + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  if (found < 0) return whole;
  // back from the end: each step's one removed or added item, joined to the one after it when they touch
  const out: Hunk<T>[] = [];
  let x = n,
    y = m;
  for (let d = found; d > 0; d--) {
    const was = trace[d],
      at = (k: number) => was[k + d];
    const k = x - y,
      down = k === -d || (k !== d && at(k - 1) < at(k + 1)),
      px = at(down ? k + 1 : k - 1),
      py = px - (down ? k + 1 : k - 1);
    const from = start + px,
      to = from + (down ? 0 : 1),
      add = down ? [b[start + py]] : [];
    const next = out[0];
    if (next && next.from === to) out[0] = { from, to: next.to, with: [...add, ...next.with] };
    else out.unshift({ from, to, with: add });
    x = px;
    y = py;
  }
  return out;
}

/** How much two texts have in common at their start and at their end, in whole characters: two emoji can share a half. */
export function common(a: string, b: string) {
  const most = Math.min(a.length, b.length),
    half = (at: number) => a.charCodeAt(at) & 0xfc00;
  let head = 0,
    tail = 0;
  while (head < most && a[head] === b[head]) head++;
  if (half(head - 1) === 0xd800) head--;
  while (tail < most - head && a.at(-1 - tail) === b.at(-1 - tail)) tail++;
  if (half(a.length - tail) === 0xdc00) tail--;
  return { head, tail };
}
