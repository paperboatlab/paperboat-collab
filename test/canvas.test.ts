import assert from "node:assert/strict";
import { test } from "node:test";
import { DocumentSession } from "@paperboatlab/collab/session";
import { canvas, CanvasValidationError, createCanvasAdapter, undo, type CanvasEdit } from "@paperboatlab/collab/canvas";

const graph = (count: number) => ({
  nodes: Array.from({ length: count }, (_, i) => ({ id: `n${i}`, x: i, y: i % 13, name: `Block ${i}` })),
  edges: Array.from({ length: Math.max(0, count - 1) }, (_, i) => ({ id: `e${i}`, from: `n${i}`, to: `n${i + 1}` })),
});
const read = (count = 3) => canvas.read(JSON.stringify(graph(count)));

test("canvas IDs stay unique and deltas cover parameter, connection, disconnection and deletion edits", () => {
  const initial = read(),
    set: CanvasEdit = { op: { kind: "set", id: "n0", property: "gain", value: 2.5 } },
    parameterEdit = canvas.apply(initial, set, "local");
  assert.equal(parameterEdit.nodes.get("n0")?.properties?.gain, 2.5);
  assert.deepEqual(canvas.encode(set), { kind: "set", id: "n0", property: "gain", value: 2.5 });
  assert.ok(!JSON.stringify(canvas.encode(set)).includes("nodes"));

  const connected = canvas.apply(
    parameterEdit,
    { op: { kind: "connect", id: "e-new", from: "n0", to: "n2" } },
    "local",
  );
  assert.ok(connected.edges.has("e-new"));
  const disconnected = canvas.apply(connected, { op: { kind: "disconnect", id: "e-new" } }, "local");
  assert.ok(!disconnected.edges.has("e-new"));
  const deleted = canvas.apply(disconnected, { op: { kind: "remove", id: "n1" } }, "local");
  assert.ok(!deleted.nodes.has("n1"));
  assert.ok(![...deleted.edges.values()].some((edge) => edge.from === "n1" || edge.to === "n1"));
  assert.throws(
    () =>
      canvas.read(
        JSON.stringify({
          nodes: [
            { id: "n", x: 0, y: 0, name: "a" },
            { id: "n", x: 1, y: 1, name: "b" },
          ],
          edges: [],
        }),
      ),
    /Duplicate object ID/,
  );
  assert.throws(() => canvas.decode({ kind: "move", id: "", dx: 1, dy: 1 }), /stable object ID/);
  assert.throws(
    () => canvas.apply(initial, { op: { kind: "connect", id: "e-bad", from: "n0", to: "missing" } }, "local"),
    /connection endpoint/,
  );
});

test("canvas undo is local and peer conflicts keep stable identity and independent fields", () => {
  const initial = read(),
    moved = canvas.apply(initial, { op: { kind: "move", id: "n0", dx: 4, dy: 2 } }, "local"),
    inverse = undo(moved);
  assert.ok(inverse);
  const restored = canvas.apply(moved, inverse, "local");
  assert.deepEqual(restored.nodes.get("n0"), initial.nodes.get("n0"));
  assert.equal(restored.history.length, 0);

  const move: CanvasEdit = { op: { kind: "move", id: "n0", dx: 1, dy: 2 } },
    gain: CanvasEdit = { op: { kind: "set", id: "n0", property: "gain", value: 3 } },
    moveMove = canvas.rebase(move, { op: { kind: "move", id: "n0", dx: 5, dy: 7 } });
  assert.deepEqual(moveMove, [move, { op: { kind: "move", id: "n0", dx: 5, dy: 7 } }]);
  assert.deepEqual(canvas.rebase(move, gain), [move, gain]);
  assert.deepEqual(
    canvas.rebase(
      { op: { kind: "rename", id: "n0", name: "mine" } },
      { op: { kind: "rename", id: "n0", name: "peer" } },
    ),
    [{ op: { kind: "skip", id: "n0" } }, { op: { kind: "rename", id: "n0", name: "peer" } }],
  );
  const afterDelete = canvas.apply(initial, { op: { kind: "remove", id: "n1" } }, "peer");
  assert.ok(!afterDelete.edges.has("e0"));
  const [stale, accepted] = canvas.rebase(
    { op: { kind: "set", id: "n1", property: "gain", value: 4 } },
    {
      op: { kind: "remove", id: "n1" },
    },
  );
  assert.deepEqual(stale, { op: { kind: "skip", id: "n1" } });
  assert.equal(accepted.op.kind, "remove");
});

test("canvas validation sees one whole candidate and refuses it without mutating its base", () => {
  let calls = 0;
  const checked = createCanvasAdapter((candidate, _previous, edits, origin) => {
      calls++;
      if (!edits.length) return true;
      if (origin === "local" && candidate.edges.size > 2) return false;
      return true;
    }),
    initial = checked.read(JSON.stringify(graph(3)));
  calls = 0;
  const edits: CanvasEdit[] = [
    { op: { kind: "set", id: "n0", property: "gain", value: 3 } },
    { op: { kind: "connect", id: "e-extra", from: "n0", to: "n2" } },
  ];
  assert.throws(() => checked.applyBatch?.(initial, edits, "local"), CanvasValidationError);
  assert.equal(calls, 1);
  assert.equal(initial.nodes.get("n0")?.properties?.gain, undefined);
  assert.ok(!initial.edges.has("e-extra"));

  const allowed = checked.applyBatch?.(initial, [edits[0]], "local");
  assert.equal(allowed?.nodes.get("n0")?.properties?.gain, 3);
});

test("small and large flows send a constant-size move instead of a graph snapshot", () => {
  const sizes = [20, 5000].map((count) => {
    const state = canvas.read(JSON.stringify(graph(count))),
      delta = {
        type: "request",
        id: "1",
        route: "steps",
        body: {
          session: "session",
          path: "flow",
          window: "w1",
          epoch: 1,
          version: 8,
          batch: "batch",
          steps: [canvas.encode({ op: { kind: "move", id: "n0", dx: 1, dy: 2 } })],
        },
      };
    const deltaBytes = new TextEncoder().encode(JSON.stringify(delta)).byteLength,
      pollingSnapshotBytes = new TextEncoder().encode(
        JSON.stringify({ version: 8, graph: JSON.parse(canvas.write(state)) }),
      ).byteLength;
    return { deltaBytes, pollingSnapshotBytes };
  });
  assert.equal(sizes[0].deltaBytes, sizes[1].deltaBytes);
  assert.ok(sizes[0].deltaBytes < sizes[0].pollingSnapshotBytes);
  assert.ok(sizes[1].pollingSnapshotBytes > sizes[0].pollingSnapshotBytes * 100);
});

test("host binding and port checks see a complete rename, including at the wire batch boundary", async () => {
  const checked = createCanvasAdapter(({ nodes, edges }) => {
    const targets = Array.from(edges.values(), (e) => e.to);
    return new Set(targets).size === targets.length && nodes.get("n1")?.properties?.ref === nodes.get("n0")?.name;
  });
  const initial = graph(3);
  Object.assign(initial.nodes[1], { properties: { ref: "Block 0" } });
  const text = JSON.stringify(initial);
  const rename: CanvasEdit[] = [
    { op: { kind: "rename", id: "n0", name: "rate" } },
    { op: { kind: "set", id: "n1", property: "ref", value: "rate" } },
  ];
  let server = checked.read(text);
  const sent: number[] = [];
  const jobs: (() => void)[] = [];
  const client = new DocumentSession(
    {
      path: "flow",
      window: "local",
      text,
      connected: () => true,
      later: (fn) => jobs.push(fn),
      ask: async (route, b) => {
        if (route === "join") return { status: 200, body: { session: "s", epoch: 1, version: 0, text, saved: true } };
        assert.equal(route, "steps");
        const ops = (b.steps as unknown[]).map(checked.decode);
        sent.push(ops.length);
        assert.ok(checked.applyBatch);
        server = checked.applyBatch(server, ops, "peer");
        return { status: 200, body: { version: Number(b.version) + ops.length } };
      },
    },
    checked,
  );
  client.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.throws(() => client.edit(rename[0]), CanvasValidationError);
  assert.throws(
    () => client.edit({ op: { kind: "connect", id: "occupied", from: "n0", to: "n2" } }),
    CanvasValidationError,
  );
  const move: CanvasEdit = { op: { kind: "move", id: "n0", dx: 1, dy: 1 } };
  client.editBatch(Array(999).fill(move));
  client.editBatch(rename);
  for (const run of jobs.splice(0)) run();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [999, 2]);
  assert.equal(client.version, 1001);
  assert.equal(checked.write(server), client.text);
});

test("a competing parameter is recoverable and Undo never replaces the peer's value", async () => {
  const text = canvas.write(read());
  const kept: string[] = [];
  const client = new DocumentSession(
    {
      path: "flow",
      window: "w",
      text,
      connected: () => true,
      later: () => {},
      ask: async (route, body) => {
        if (route === "join") return { status: 200, body: { session: "s", epoch: 1, version: 0, text, saved: true } };
        assert.equal(route, "keep");
        kept.push(String(body.text));
        return { status: 200, body: { kept: true } };
      },
    },
    canvas,
  );
  client.start();
  await new Promise((resolve) => setImmediate(resolve));
  const set = { kind: "set", id: "n0", property: "gain", value: 7 } as const;
  client.edit({ op: set });
  const draft = client.text;
  client.event({
    type: "live-steps",
    path: "flow",
    session: "s",
    epoch: 1,
    from: 1,
    version: 1,
    steps: [{ ...set, value: 9 }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(kept, [draft]);
  assert.equal(client.state.nodes.get("n0")?.properties?.gain, 9);
  assert.equal(undo(client.state), null);
});
