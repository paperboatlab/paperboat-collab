import assert from "node:assert/strict";
import { test } from "node:test";
import { DocumentSession } from "@paperboatlab/collab/session";
import {
  CANVAS_WIRE_VERSION,
  CanvasCompatibilityError,
  canvas,
  CanvasValidationError,
  createCanvasAdapter,
  undo,
  type CanvasEdit,
} from "@paperboatlab/collab/canvas";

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
        if (sent.length === 2)
          assert.deepEqual(
            ops.map((edit) => edit.op.kind),
            ["set", "rename"],
          );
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
  const inverse = undo(client.state);
  assert.ok(inverse);
  client.edit(inverse);
  assert.equal(client.state.nodes.get("n0")?.name, "Block 0");
  assert.equal(client.state.nodes.get("n1")?.properties?.ref, "Block 0");
  for (const run of jobs.splice(0)) run();
  await tick();
  assert.deepEqual(sent, [999, 2, 2]);
  assert.equal(client.version, 1003);
  assert.equal(client.text, checked.write(server));
  client.event({ type: "live-saved", path: "flow", session: "s", epoch: 1, version: 1003 });
  assert.equal(client.status().head, "saved");
  assert.equal(checked.write(checked.read(checked.write(server))), client.text);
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

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function wireFixture(adapter = canvas) {
  const gain = (value: number): CanvasEdit => ({ op: { kind: "set", id: "e0", property: "gain", value } });
  let server = adapter.apply(read(), gain(1), "peer"),
    version = 0,
    disk = adapter.write(server);
  const jobs: (() => void)[] = [],
    kept: string[] = [];
  let allowKeep = false;
  const client = new DocumentSession(
    {
      path: "flow",
      window: "local",
      text: disk,
      connected: () => true,
      later: (job) => jobs.push(job),
      async ask(route, body) {
        if (route === "join")
          return { status: 200, body: { session: "s", epoch: 1, version, text: disk, saved: true } };
        if (route === "keep") {
          if (allowKeep) kept.push(String(body.text));
          return { status: 200, body: { kept: allowKeep } };
        }
        assert.equal(route, "steps");
        assert.equal(body.version, version);
        const ops = (body.steps as unknown[]).map(adapter.decode);
        assert.ok(adapter.applyBatch);
        server = adapter.applyBatch(server, ops, "peer");
        version += ops.length;
        return { status: 200, body: { version } };
      },
    },
    adapter,
  );
  client.start();
  await tick();
  const event = { session: "s", epoch: 1, path: "flow" };
  return {
    client,
    gain,
    kept,
    deliver(change: CanvasEdit) {
      server = adapter.apply(server, change, "peer");
      version++;
      client.event({ ...event, type: "live-steps", from: version, version, steps: [adapter.encode(change)] });
    },
    async persist() {
      allowKeep = true;
      for (let i = 0; i < 3; i++) {
        for (const run of jobs.splice(0)) run();
        await tick();
      }
      assert.equal(client.version, version);
      assert.equal(client.pending, false);
      assert.equal(client.text, adapter.write(server));
      disk = adapter.write(server);
      client.event({ ...event, type: "live-saved", version });
      assert.equal(client.status().head, "saved");
      const reopened = adapter.read(disk);
      assert.equal(adapter.write(reopened), client.text);
      return reopened;
    },
  };
}

for (const after of [false, true])
  test(`disconnect and Undo ${after ? "after" : "before"} a peer wire edit preserve its accepted value`, async () => {
    const { client, deliver, gain, persist, kept } = await wireFixture();
    client.edit({ op: { kind: "disconnect", id: "e0" } });
    if (after) deliver(gain(2));
    const inverse = undo(client.state);
    assert.ok(inverse);
    client.edit(inverse);
    if (!after) deliver(gain(2));
    assert.equal(client.state.edges.get("e0")?.properties?.gain, 2);
    const reopened = await persist();
    assert.equal(reopened.edges.get("e0")?.properties?.gain, 2);
    assert.deepEqual(kept, []);
  });

test("endpoint removal protects a pending wire property until its draft is durable", async () => {
  const { client, deliver, gain, persist, kept } = await wireFixture();
  client.edit(gain(7));
  const draft = client.text;
  deliver({ op: { kind: "remove", id: "n0" } });
  await tick();
  assert.equal(client.status().head, "not saved");
  assert.equal(undo(client.state), null);
  assert.deepEqual(kept, []);
  const reopened = await persist();
  assert.equal(reopened.edges.has("e0"), false);
  assert.deepEqual(kept, [draft]);
});

for (const after of [false, true])
  test(`node Undo ${after ? "after" : "before"} peer changes preserves surviving incident wires and new connections`, async () => {
    const { client, deliver, persist, kept } = await wireFixture();
    const peer = () => {
      deliver({ op: { kind: "remove", id: "n0" } });
      deliver({ op: { kind: "set", id: "n1", property: "x", value: 12 } });
      deliver({ op: { kind: "set", id: "e1", property: "gain", value: 3 } });
      deliver({ op: { kind: "connect", id: "back", from: "n2", to: "n1", properties: { label: "peer" } } });
    };
    client.edit({ op: { kind: "remove", id: "n1" } });
    if (after) peer();
    const restore = undo(client.state);
    assert.ok(restore);
    client.edit(restore);
    if (!after) peer();
    const reopened = await persist();
    assert.equal(reopened.nodes.get("n1")?.x, 12);
    assert.equal(reopened.nodes.has("n0"), false);
    assert.equal(reopened.edges.has("e0"), false);
    assert.equal(reopened.edges.get("e1")?.properties?.gain, 3);
    assert.equal(reopened.edges.get("back")?.properties?.label, "peer");
    assert.deepEqual(kept, []);
  });

for (const after of [false, true])
  test(`occupied port ${after ? "before" : "after"} Undo rejects the invalid gesture without losing the accepted graph`, async () => {
    const checked = createCanvasAdapter(
      ({ edges }) => new Set(Array.from(edges.values(), (e) => e.to)).size === edges.size,
    );
    const { client, deliver, persist, kept } = await wireFixture(checked);
    client.edit({ op: { kind: "remove", id: "n0" } });
    await persist();
    const restore = undo(client.state);
    assert.ok(restore);
    const occupy = () => deliver({ op: { kind: "connect", id: "peer", from: "n2", to: "n1" } });
    if (after) {
      occupy();
      const before = client.text;
      assert.throws(() => client.edit(restore), CanvasValidationError);
      assert.equal(client.text, before);
      assert.equal(client.pending, false);
      assert.deepEqual(kept, []);
    } else {
      client.edit(restore);
      const draft = client.text;
      occupy();
      await tick();
      assert.deepEqual(kept, [draft]);
    }
    const reopened = await persist();
    assert.equal(reopened.nodes.has("n0"), false);
    assert.equal(reopened.edges.has("e0"), false);
    assert.ok(reopened.edges.has("peer"));
  });

test("restoring both endpoints of a gesture adds an accepted peer wire exactly once", async () => {
  const { client, deliver, persist, kept } = await wireFixture();
  client.editBatch([{ op: { kind: "remove", id: "n0" } }, { op: { kind: "remove", id: "n1" } }]);
  deliver({ op: { kind: "connect", id: "back", from: "n1", to: "n0" } });
  const restore = undo(client.state);
  assert.ok(restore);
  client.edit(restore);
  const reopened = await persist();
  assert.deepEqual([...reopened.edges.keys()], ["back", "e0", "e1"]);
  assert.deepEqual(kept, []);
});

for (const queued of [true, false])
  test(`a restored hub assigns each wire to its own ${queued ? "queued" : "historical"} endpoint inverse`, async () => {
    const { client, deliver, persist, kept } = await wireFixture();
    const expected = client.text;
    client.editBatch([{ op: { kind: "remove", id: "n0" } }, { op: { kind: "remove", id: "n2" } }]);
    const restore = () => {
      const inverse = undo(client.state);
      assert.ok(inverse);
      client.edit(inverse);
    };
    if (queued) restore();
    deliver({ op: { kind: "remove", id: "n1" } });
    deliver({
      op: {
        kind: "add",
        ...graph(3).nodes[1],
        edges: [
          { id: "e0", from: "n0", to: "n1", properties: { gain: 1 } },
          { id: "e1", from: "n1", to: "n2" },
        ],
      },
    });
    if (!queued) restore();
    assert.equal(client.text, expected);
    deliver({ op: { kind: "set", id: "e0", property: "gain", value: 5 } });
    deliver({ op: { kind: "disconnect", id: "e1" } });
    const reopened = await persist();
    assert.deepEqual([...reopened.edges.values()], [{ id: "e0", from: "n0", to: "n1", properties: { gain: 5 } }]);
    assert.deepEqual(kept, []);
  });

for (const queued of [true, false])
  test(`restoring both endpoints validates the occupied port with ${queued ? "queued" : "stored"} Undo`, async () => {
    const checked = createCanvasAdapter(
      ({ edges }) => new Set(Array.from(edges.values(), (e) => e.to)).size === edges.size,
    );
    const { client, deliver, persist, kept } = await wireFixture(checked);
    client.edit({ op: { kind: "remove", id: "n0" } });
    await persist();
    deliver({ op: { kind: "remove", id: "n1" } });
    const restore = () => {
      const change = undo(client.state);
      assert.ok(change);
      client.edit(change);
    };
    if (queued) restore();
    deliver({ op: { kind: "add", ...graph(3).nodes[1], edges: [graph(3).edges[1]] } });
    const draft = client.text;
    deliver({ op: { kind: "connect", id: "peer", from: "n2", to: "n1" } });
    if (queued) {
      await tick();
      assert.deepEqual(kept, [draft]);
    } else {
      const before = client.text;
      assert.throws(restore, CanvasValidationError);
      assert.equal(client.text, before);
      assert.deepEqual(kept, []);
    }
    const reopened = await persist();
    assert.equal(reopened.nodes.has("n0"), false);
    assert.equal(reopened.edges.has("e0"), false);
    assert.equal(reopened.edges.has("peer"), true);
    if (!queued) {
      deliver({ op: { kind: "disconnect", id: "peer" } });
      restore();
      const retry = await persist();
      assert.deepEqual(retry.edges.get("e0"), { id: "e0", from: "n0", to: "n1", properties: { gain: 1 } });
    }
  });

test("a deferred connection must be unique and point to a missing opposite endpoint", () => {
  const state = canvas.apply(read(), { op: { kind: "remove", id: "n0" } }, "peer");
  const add = { kind: "add", ...graph(3).nodes[0], wireVersion: CANVAS_WIRE_VERSION };
  const wire = { id: "lost", from: "n0", to: "missing" };
  for (const deferred of [
    [wire, wire],
    [{ ...wire, id: "e1" }],
    [{ ...wire, from: "other" }],
    [{ ...wire, to: "n1" }],
  ]) {
    assert.throws(
      () => canvas.apply(state, canvas.decode({ ...add, deferred }), "peer"),
      /Invalid deferred connection/,
    );
  }
  const accepted = canvas.apply(state, canvas.decode({ ...add, deferred: [wire] }), "peer");
  assert.equal(accepted.edges.has("lost"), false);
  assert.ok(!canvas.write(accepted).includes("lost"));
});

test("older structural edits cannot commit a restoration missing deferred wires", () => {
  // The earlier encoder removed the unknown deferred field and sent an empty edge list.
  const legacy = [
    { kind: "add", ...graph(3).nodes[1], edges: [] },
    { kind: "remove", id: "n1" },
    { kind: "disconnect", id: "e0" },
  ];
  for (const delta of legacy) {
    assert.throws(() => canvas.decode(delta), CanvasCompatibilityError);
    assert.throws(() => canvas.decode({ ...delta, wireVersion: 1 }), CanvasCompatibilityError);
    assert.equal(canvas.decode({ ...delta, wireVersion: CANVAS_WIRE_VERSION }).op.kind, delta.kind);
  }
});

for (const kind of ["disconnect", "remove"] as const)
  test(`local ${kind} cancels a hidden connection even when its old port is taken`, async () => {
    const checked = createCanvasAdapter(
      ({ edges }) => new Set(Array.from(edges.values(), (e) => e.to)).size === edges.size,
    );
    const { client, deliver, persist, kept } = await wireFixture(checked);
    client.edit({ op: { kind: "remove", id: "n0" } });
    await persist();
    deliver({ op: { kind: "remove", id: "n1" } });
    client.edit({ op: { kind, id: "e0" } });
    deliver({ op: { kind: "add", ...graph(3).nodes[1], edges: [graph(3).edges[1]] } });
    deliver({ op: { kind: "connect", id: "other", from: "n2", to: "n1" } });
    const inverse = undo(client.state);
    assert.ok(inverse);
    client.edit(inverse);
    const reopened = await persist();
    assert.ok(reopened.nodes.has("n0"));
    assert.deepEqual([...reopened.edges.keys()], ["e1", "other"]);
    assert.deepEqual(kept, []);
  });

test("popping an Undo keeps cancellation applied to older restoration history", () => {
  const removed = canvas.apply(read(), { op: { kind: "remove", id: "n0" } }, "local");
  // An inverse that deletes a now-invisible connection must still cancel it.
  const state = { ...removed, history: [...removed.history, [{ kind: "remove" as const, id: "e0" }]] };
  const pop = undo(state);
  assert.ok(pop);
  const filtered = canvas.apply(state, pop, "local");
  const restore = undo(filtered);
  assert.ok(restore);
  const restored = canvas.apply(filtered, restore, "local");
  assert.deepEqual([...restored.edges.keys()], ["e1"]);
  assert.deepEqual(restored.history, []);
});
