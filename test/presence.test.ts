import assert from "node:assert/strict";
import { test } from "node:test";
import { OrderedSession } from "@paperboatlab/collab/core";
import {
  canvasPresence,
  type CanvasPresenceEvent,
  mapPresence,
  textPresence,
  TextPresenceRelay,
  type TextPresenceEvent,
} from "@paperboatlab/collab/presence";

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

test("the relay binds positions to the authorized author, document and current ordered version", () => {
  const scope = { workspace: "w", document: "d", window: "a", actor: "1" };
  const order = new OrderedSession({ ...scope, session: "s", allowed: (s) => s.actor === scope.actor });
  const events: (TextPresenceEvent | CanvasPresenceEvent)[] = [];
  const relay = new TextPresenceRelay((from, event) => {
    assert.deepEqual(from, scope);
    events.push(event);
  });
  const value = { pointer: { pos: 2 }, selection: { head: 1, anchor: 2 } };
  const body = { ...value, path: "d", session: "s", epoch: 1, version: 0, name: "other", by: "b", color: 3 };
  const identity = { name: "A", color: 2 };
  relay.receive(order, { ...scope, actor: "2" }, identity, 4, body);
  for (const invalid of [
    { path: "wrong" },
    { session: "wrong" },
    { version: 1 },
    { epoch: 2 },
    { pointer: { pos: 5 } },
  ]) {
    relay.receive(order, scope, identity, 4, { ...body, ...invalid });
  }
  assert.equal(events.length, 0);
  relay.receive(order, scope, identity, 4, body);
  const event = { ...identity, type: "live-presence", by: "a", path: "d", session: "s", version: 0, epoch: 1, value };
  assert.deepEqual(events, [event]);
  order.reset();
  relay.receive(order, scope, identity, 4, body);
  relay.clear("a", "other");
  assert.equal(events.length, 1);
  relay.receive(order, scope, identity, 4, { ...body, epoch: 2 });
  const next = { ...event, epoch: 2 };
  relay.receive(order, scope, identity, 4, { ...body, epoch: 2, selection: null, pointer: null });
  relay.clear("a");
  assert.deepEqual(events, [event, { ...event, value: null }, next, { ...next, value: null }]);
});

test("pending positions follow only the sender's exact accepted prefix and a clear needs no position", () => {
  const scope = { workspace: "w", document: "d", window: "a", actor: "1" };
  const order = new OrderedSession({ ...scope, session: "s", allowed: () => true });
  const events: TextPresenceEvent[] = [];
  const relay = new TextPresenceRelay((_, e) => events.push(e as TextPresenceEvent));
  const identity = { name: "A", color: 1 };
  const value = { selection: { anchor: 3, head: 3 }, pointer: null };
  const base = { path: "d", session: "s", epoch: 1, version: 0 };
  const submitted = { batch: "b", count: 1, value: { selection: { anchor: 5, head: 5 }, pointer: null } };
  const send = (change: Record<string, unknown>) =>
    relay.receive(order, scope, identity, 6, { ...base, ...value, submitted, ...change });
  send({});
  assert.deepEqual(events[0].value, value);
  order.submit(scope, { ...base, batch: "b", steps: ["hi"] }, () => true);
  for (const wrong of [{ batch: "other" }, { count: 2 }, { value: { ...value, pointer: { pos: 99 } } }])
    send({ submitted: { ...submitted, ...wrong } });
  relay.receive(order, { ...scope, window: "other" }, identity, 6, { ...base, ...value, submitted });
  assert.equal(events.length, 1);
  send({});
  assert.equal(events[1].version, 1);
  assert.deepEqual(events[1].value, submitted.value);
  order.submit({ ...scope, window: "b" }, { ...base, version: 1, batch: "peer", steps: ["x"] }, () => true);
  send({});
  const clear = { pointer: null, selection: null, submitted: undefined };
  send({ ...clear, epoch: 0 });
  send({ ...clear, version: 3 });
  assert.equal(events.length, 2);
  send(clear);
  assert.equal(events.at(-1)?.value, null);
});

test("a diagram pointer is relayed with its author, and replaces what that window had in the text", () => {
  const scope = { workspace: "w", document: "d", window: "a", actor: "1" };
  const order = new OrderedSession({ ...scope, session: "s", allowed: () => true });
  const events: (TextPresenceEvent | CanvasPresenceEvent)[] = [];
  const relay = new TextPresenceRelay((_, event) => events.push(event));
  const identity = { name: "A", color: 2 };
  const at = { path: "d", session: "s", epoch: 1, version: 0 };
  const source = { ...identity, ...at, type: "live-presence", by: "a" };
  const canvas = { model: "Pendulum", view: "diagram", point: [12, -4] as [number, number], selected: ["rod"] };
  relay.receive(order, scope, identity, 4, { ...at, pointer: { pos: 1 }, selection: null });
  relay.receive(order, scope, identity, 4, { ...at, canvas: { ...canvas, name: "other" } });
  relay.receive(order, scope, identity, 4, { ...at, canvas: null });
  relay.clear("a");
  const value = { pointer: { pos: 1 }, selection: null };
  assert.deepEqual(events, [
    { ...source, value },
    { ...source, value: null },
    { ...source, canvas },
    { ...source, canvas: null },
  ]);
  for (const bad of [
    { point: [1] },
    { point: [1, Infinity] },
    { selected: "rod" },
    { selected: Array(257).fill("x") },
    { model: 3 },
    { view: "x".repeat(257) },
  ])
    assert.equal(canvasPresence({ ...canvas, ...bad }), undefined);
  assert.deepEqual(canvasPresence({ ...canvas, point: null }), { ...canvas, point: null });
});
