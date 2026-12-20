import assert from "node:assert/strict";
import { test } from "node:test";
import { mapPresence, textPresence } from "@paperboatlab/collab/presence";

test("text and node anchors map independently and only validated positions survive", () => {
  const value = { selection: { anchor: 9, head: 3 }, pointer: { pos: 15, point: { x: 0.25, y: 1 } } };
  assert.deepEqual(textPresence({ ...value, actor: "peer", pointer: { ...value.pointer, name: "other" } }, 16), value);
  assert.deepEqual(
    mapPresence(value, (pos, bias) => (pos > 3 || (pos === 3 && bias === 1) ? pos + 2 : pos)),
    { selection: { anchor: 11, head: 5 }, pointer: { pos: 17, point: value.pointer.point } },
  );
  for (const pointer of [
    { pos: -1 },
    { pos: 2.5 },
    { pos: 17 },
    { pos: 16, point: value.pointer.point },
    { pos: 1, point: { x: 0, y: 1.2 } },
  ])
    assert.equal(textPresence({ ...value, pointer }, 16), undefined);
  assert.equal(textPresence({ ...value, selection: { anchor: 1, head: NaN } }, 16), undefined);
  const clear = { pointer: null, selection: null };
  assert.deepEqual(textPresence(clear, 0), clear);
});
