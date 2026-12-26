import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { history, undo } from "@codemirror/commands";
import { ChangeSet } from "@codemirror/state";
import { OrderedSession, type Batch } from "@paperboatlab/collab/core";
import { canvas, undo as undoCanvas, mapSelection as selected } from "@paperboatlab/collab/canvas";
import { code, mapSelection } from "@paperboatlab/collab/code";
import { compose, DocumentSession, type Ask } from "@paperboatlab/collab/session";

const source = code(history());
const adapter = compose({ source, diagram: canvas });
const text = "\ufeffab\r\ncd\r\n";
const graph = JSON.stringify({
  nodes: [
    { id: "a", x: 0, y: 0, name: "A" },
    { id: "b", x: 0, y: 2, name: "B" },
  ],
  edges: [],
});
const initial = JSON.stringify({ source: text, diagram: graph });
const target = { workspace: "workspace", document: "design" };

class ObservedSession extends DocumentSession<ReturnType<typeof adapter.read>, ReturnType<typeof adapter.decode>> {
  get confirmedText() {
    return adapter.write(this.live.base);
  }
  get written() {
    return this.live.written;
  }
}

class Host {
  order = new OrderedSession<unknown>({ ...target, session: "first", allowed: () => true });
  state = adapter.read(initial);
  disk = initial;
  blocked = false;
  beforeCatchUp?: () => void;
  /** A join is answered only after it. */
  gate?: Promise<void>;
  resyncs = 0;
  lose = "";
  offline = new Set<string>();
  recovery: string[] = [];
  receivers = new Map<string, (event: Record<string, unknown>) => void>();
  jobs: (() => void)[] = [];
  broadcast(type: string, fields: Record<string, unknown>, except?: string) {
    const event = {
      type,
      path: target.document,
      session: this.order.id,
      epoch: this.order.epoch,
      version: this.order.version,
      ...fields,
    };
    for (const [id, receive] of this.receivers)
      if (id !== except && !this.offline.has(id)) {
        receive(event);
        receive(event);
      }
  }
  client(id: string) {
    const scope = { ...target, actor: id, window: id };
    const ask: Ask = async (route, body) => {
      if (this.offline.has(id)) throw new Error("offline");
      const reply = (status: number, body: Record<string, unknown>) => ({ status, body });
      const { id: session, epoch, version } = this.order;
      if (route === "join") await this.gate;
      if (route === "join")
        return reply(200, {
          session,
          epoch,
          version,
          text: adapter.write(this.state),
          saved: this.disk === adapter.write(this.state),
          receipt: this.order.receipt(scope),
        });
      if (route === "keep") {
        this.recovery.push(String(body.text));
        return reply(200, { kept: true });
      }
      if (route === "save") {
        if (this.blocked) {
          this.broadcast("live-held", { why: "full" });
          return reply(200, { session, epoch, version, saved: false, why: "full" });
        }
        this.disk = adapter.write(this.state);
        this.broadcast("live-saved", {});
        return reply(200, { session, epoch, version, saved: true });
      }
      if (route !== "steps") return reply(200, {});
      const request = JSON.parse(JSON.stringify(body)) as Batch<unknown>;
      if (!request.steps.length) this.beforeCatchUp?.();
      const result = this.order.submit(scope, request, (steps) => {
        let next = this.state;
        for (const value of steps) next = adapter.apply(next, adapter.decode(value), "peer");
        this.state = next;
        return true;
      });
      if (result.kind === "resync") {
        this.resyncs++;
        return reply(409, {
          resync: true,
          session,
          epoch,
          version: this.order.version,
          text: adapter.write(this.state),
        });
      }
      if (result.kind === "behind") return reply(409, result);
      assert.ok(result.kind === "accepted");
      this.broadcast("live-steps", { from: result.from, steps: request.steps, by: id }, id);
      if (id === this.lose) {
        this.lose = "";
        this.offline.add(id);
        throw new Error("answer lost");
      }
      return reply(200, { version: result.version });
    };
    const client = new ObservedSession(
      {
        window: id,
        path: target.document,
        text: this.disk,
        ask,
        connected: () => !this.offline.has(id),
        later: (f) => this.jobs.push(f),
      },
      adapter,
    );
    this.receivers.set(id, (e) => client.event(e));
    client.start();
    return client;
  }
  async drain() {
    for (let i = 0; i < 10; i++) {
      await turn();
      if (!this.jobs.length) return;
      for (const f of this.jobs.splice(0)) f();
    }
    assert.fail("requests did not settle");
  }
}

test("two windows compose code + canvas operations, keep independent changes and undo locally", async () => {
  const host = new Host(),
    a = host.client("a"),
    b = host.client("b");
  await host.drain();
  a.edit({
    part: "source",
    change: a.state.source.editor.update({ changes: { from: 1, insert: "A" }, selection: { anchor: 2 } }),
  });
  a.edit({ part: "diagram", change: { op: { kind: "move", id: "a", dx: 7, dy: 3 } } });
  b.edit({
    part: "source",
    change: b.state.source.editor.update({ changes: { from: 1, insert: "B" }, selection: { anchor: 2 } }),
  });
  b.edit({ part: "diagram", change: { op: { kind: "rename", id: "a", name: "peer" } } });
  await host.drain();
  assert.equal(a.version, 4);
  assert.equal(b.version, 4);
  assert.equal(source.write(a.state.source), "\ufeffaABb\r\ncd\r\n");
  assert.equal(b.state.source.editor.selection.main.head, 3);
  assert.equal(a.text, b.text);
  assert.equal(a.text, adapter.write(host.state));
  assert.deepEqual(b.state.diagram.nodes.get("a"), { id: "a", x: 7, y: 3, name: "peer" });
  host.blocked = true;
  assert.deepEqual(await a.save(), { saved: false, why: "full" });
  assert.equal(host.disk, initial);
  assert.equal(b.status().head, "not saved");
  host.blocked = false;
  assert.deepEqual(await b.save(), { saved: true });
  assert.equal(a.status().head, "saved");
  assert.equal(host.disk, a.text);
  assert.ok(undo({ state: a.state.source.editor, dispatch: (tr) => a.edit({ part: "source", change: tr }) }));
  const back = undoCanvas(a.state.diagram);
  assert.ok(back);
  a.edit({ part: "diagram", change: back });
  await host.drain();
  await a.save();
  assert.equal(source.write(b.state.source), "\ufeffaBb\r\ncd\r\n");
  assert.deepEqual(a.state.diagram.nodes.get("a"), { id: "a", x: 0, y: 0, name: "peer" });
  assert.equal(b.text, a.text);
  assert.equal(a.text, host.disk);
  assert.deepEqual(host.recovery, []);
});

test("lost acknowledgment, offline typing, restart and late events leave intentional repeats intact", async () => {
  const host = new Host(),
    a = host.client("a"),
    b = host.client("b");
  await host.drain();
  const insert = () =>
    a.edit({ part: "source", change: a.state.source.editor.update({ changes: { from: 0, insert: "!" } }) });
  host.lose = "a";
  insert();
  await host.drain();
  insert();
  assert.equal(a.status().head, "not sent");
  b.edit({ part: "diagram", change: { op: { kind: "move", id: "a", dx: 5, dy: 4 } } });
  await host.drain();
  host.offline.clear();
  a.again();
  await host.drain();
  await a.save();
  assert.equal(a.text, host.disk);
  assert.equal(a.text, b.text);
  assert.equal(source.write(b.state.source), "\ufeff!!ab\r\ncd\r\n");
  a.away();
  insert();
  host.order = new OrderedSession({ ...target, session: "second", allowed: () => true });
  host.state = adapter.read(host.disk);
  a.again();
  b.again();
  await host.drain();
  await a.save();
  assert.equal(a.text, b.text);
  assert.equal(source.write(a.state.source), "\ufeff!!!ab\r\ncd\r\n");
  for (const type of ["live-steps", "live-held", "live-resync", "live-gone"])
    a.event({ type, path: target.document, session: "first", epoch: 2, from: 2, version: 2, steps: [], text: initial });
  assert.equal(a.status().gone, false);
  assert.equal(a.status().head, "saved");
  assert.equal(a.text, host.disk);
  assert.deepEqual(host.recovery, []);
});

test("a replacement without an operation log keeps the offline draft for recovery", async () => {
  const host = new Host(),
    a = host.client("a");
  await host.drain();
  a.away();
  a.edit({ part: "diagram", change: { op: { kind: "rename", id: "a", name: "offline" } } });
  const draft = a.text;
  host.order = new OrderedSession({ ...target, session: "restart", allowed: () => true });
  host.disk = JSON.stringify({ source: "external", diagram: graph });
  host.state = adapter.read(host.disk);
  a.again();
  await host.drain();
  assert.deepEqual(host.recovery, [draft]);
  assert.equal(a.text, host.disk);
  assert.equal(a.status().head, "saved");
});

test("deletion removes incident edges, wins over a concurrent connect and prunes selection", () => {
  const state = canvas.read(graph),
    connect = { op: { kind: "connect", id: "e", from: "a", to: "b" } } as const;
  const remove = { op: { kind: "remove", id: "a" } } as const;
  const connected = canvas.apply(state, connect, "local");
  const deleted = canvas.apply(connected, remove, "peer");
  const [mapped] = canvas.rebase(connect, remove);
  const opposite = canvas.apply(canvas.apply(state, remove, "peer"), mapped, "local");
  assert.equal(deleted.edges.size, 0);
  assert.equal(canvas.write(opposite), canvas.write(deleted));
  assert.deepEqual(selected(["a", "e", "b"], deleted), ["b"]);
  assert.throws(() => canvas.decode({ kind: "move", id: "a", dx: Infinity, dy: 0 }));
  assert.throws(() => adapter.decode({ part: "unknown", change: [] }));
});

test("code selections retain direction and files retain their last line", () => {
  const insertion = ChangeSet.of({ from: 2, insert: "new" }, 6);
  assert.deepEqual(mapSelection({ anchor: 5, head: 1 }, insertion), { anchor: 8, head: 1 });
  assert.deepEqual(mapSelection({ anchor: 2, head: 2 }, insertion), { anchor: 5, head: 5 });
  for (const input of ["a", "a\n", "\ufeffa\r\nb", "a\rb\r"]) assert.equal(source.write(source.read(input)), input);
});

test("a selected word that a peer types over isn't selected any more, and neither is the new one", () => {
  const word = ChangeSet.of({ from: 2, to: 5, insert: "x" }, 8).compose(ChangeSet.of({ from: 3, insert: "yz" }, 6));
  for (const [anchor, head] of [
    [2, 5],
    [5, 2],
    [3, 4],
  ])
    assert.deepEqual(mapSelection({ anchor, head }, word), { anchor: 5, head: 5 });
  assert.deepEqual(mapSelection({ anchor: 0, head: 4 }, word), { anchor: 0, head: 2 });
  assert.deepEqual(mapSelection({ anchor: 4, head: 7 }, word), { anchor: 5, head: 7 });
});

for (const after of [false, true])
  test(`two windows converge when a wire is restored ${after ? "after" : "before"} a peer removes its property`, async () => {
    const host = new Host(),
      a = host.client("a"),
      b = host.client("b");
    await host.drain();
    a.edit({
      part: "diagram",
      change: { op: { kind: "connect", id: "e", from: "a", to: "b", properties: { gain: 1, color: "blue" } } },
    });
    await host.drain();
    // Queue B first so its change reaches the server ahead of A's optimistic disconnect.
    b.edit({ part: "diagram", change: { op: { kind: "unset", id: "e", property: "gain" } } });
    a.edit({ part: "diagram", change: { op: { kind: "disconnect", id: "e" } } });
    if (after) {
      await host.drain();
      assert.equal(a.state.diagram.edges.has("e"), false);
    }
    const inverse = undoCanvas(a.state.diagram);
    assert.ok(inverse);
    a.edit({ part: "diagram", change: inverse });
    await host.drain();
    assert.equal((await a.save()).saved, true);
    const reopened = host.client("c");
    await host.drain();
    for (const client of [a, b, reopened]) {
      assert.equal(client.status().head, "saved");
      assert.equal(client.version, 4);
      assert.deepEqual(client.state.diagram.edges.get("e")?.properties, { color: "blue" });
      assert.equal(client.text, host.disk);
    }
    assert.deepEqual(host.recovery, []);
  });

test("composed gestures undo together and a peer endpoint removal keeps the displaced wire draft", async () => {
  const host = new Host(),
    a = host.client("a"),
    b = host.client("b");
  await host.drain();
  a.editBatch([
    { part: "diagram", change: { op: { kind: "rename", id: "a", name: "rate" } } },
    { part: "diagram", change: { op: { kind: "set", id: "b", property: "ref", value: "rate" } } },
  ]);
  await host.drain();
  const inverse = undoCanvas(a.state.diagram);
  assert.ok(inverse);
  a.edit({ part: "diagram", change: inverse });
  await host.drain();
  assert.equal(a.text, initial);
  assert.equal(b.text, initial);
  a.edit({ part: "diagram", change: { op: { kind: "connect", id: "e", from: "a", to: "b" } } });
  await host.drain();
  b.edit({ part: "diagram", change: { op: { kind: "remove", id: "b" } } });
  a.edit({ part: "diagram", change: { op: { kind: "set", id: "e", property: "gain", value: 5 } } });
  const draft = a.text;
  await host.drain();
  assert.deepEqual(host.recovery, [draft]);
  assert.equal((await b.save()).saved, true);
  assert.equal(a.text, host.disk);
  assert.equal(b.text, host.disk);
  assert.equal(a.state.diagram.edges.size, 0);
  assert.equal(undoCanvas(a.state.diagram), null);
});

for (const timing of ["before", "after"] as const) {
  for (const removeEndpoint of [false, true])
    test(`node Undo ${timing} peer delivery preserves ${removeEndpoint ? "a removed endpoint" : "peer changes"} through reopen`, async () => {
      const host = new Host(),
        a = host.client("a"),
        b = host.client("b");
      await host.drain();
      a.editBatch([
        { part: "diagram", change: { op: { kind: "connect", id: "e", from: "a", to: "b", properties: { gain: 1 } } } },
        { part: "diagram", change: { op: { kind: "set", id: "a", property: "obsolete", value: "old" } } },
      ]);
      await host.drain();
      b.editBatch([
        { part: "diagram", change: { op: { kind: "move", id: "a", dx: 5, dy: -2 } } },
        { part: "diagram", change: { op: { kind: "rename", id: "a", name: "peer" } } },
        { part: "diagram", change: { op: { kind: "set", id: "a", property: "gain", value: 7 } } },
        { part: "diagram", change: { op: { kind: "unset", id: "a", property: "obsolete" } } },
        { part: "diagram", change: { op: { kind: "set", id: "e", property: "gain", value: 3 } } },
      ]);
      if (removeEndpoint) b.edit({ part: "diagram", change: { op: { kind: "remove", id: "b" } } });
      const expected = b.text;
      a.edit({ part: "diagram", change: { op: { kind: "remove", id: "a" } } });
      if (timing === "after") await host.drain();
      const restore = undoCanvas(a.state.diagram);
      assert.ok(restore);
      a.edit({ part: "diagram", change: restore });
      await host.drain();
      assert.equal(a.text, expected);
      assert.equal(adapter.write(host.state), expected);
      assert.equal(b.text, expected);
      assert.equal((await a.save()).saved, true);
      const reopened = host.client("new");
      await host.drain();
      for (const client of [a, b, reopened]) {
        assert.equal(client.version, host.order.version);
        assert.equal(client.status().head, "saved");
        assert.equal(client.text, host.disk);
        assert.deepEqual(client.state.diagram.nodes.get("a"), {
          id: "a",
          name: "peer",
          x: 5,
          y: -2,
          properties: { gain: 7 },
        });
        assert.equal(client.state.diagram.nodes.has("b"), !removeEndpoint);
        assert.equal(client.state.diagram.edges.size, removeEndpoint ? 0 : 1);
        if (!removeEndpoint) assert.equal(client.state.diagram.edges.get("e")?.properties?.gain, 3);
      }
      assert.deepEqual(host.recovery, []);
    });
}

for (const same of [true, false])
  for (const restart of [true, false])
    test(`truncated catch-up with ${same ? "matching" : "changed"} contents stays unwritten until ${restart ? "restart and recovery" : "confirmed save"}`, async () => {
      const host = new Host();
      host.order = new OrderedSession({ ...target, session: "first", limit: 1, allowed: () => true });
      const a = host.client("a");
      await host.drain();
      a.edit({ part: "diagram", change: { op: { kind: "rename", id: "a", name: "unwritten" } } });
      await host.drain();
      assert.equal(a.version, 1);
      assert.equal(a.status().head, "saving");
      const v1 = a.text;
      const advance = (dx: number) => {
        const step = { part: "diagram", change: { kind: "move", id: "b", dx, dy: 0 } };
        const result = host.order.submit(
          { ...target, window: "peer", actor: "peer" },
          { session: "first", epoch: 1, version: host.order.version, steps: [step] },
          () => {
            host.state = adapter.apply(host.state, adapter.decode(step), "peer");
            return true;
          },
        );
        assert.equal(result.kind, "accepted");
        return step;
      };
      advance(5); // missed v2, announced only by the head
      host.beforeCatchUp = () => {
        host.beforeCatchUp = undefined;
        const step = advance(same ? -5 : 2); // v3 evicts v2 before the empty catch-up arrives
        host.broadcast("live-steps", { from: 3, steps: [step] });
      };
      const heads: string[] = [];
      a.subscribe((s) => heads.push(s.head));
      host.broadcast("live-head", { saved: false });
      await host.drain();
      const draft = adapter.write(host.state);
      assert.equal(host.resyncs, 1);
      assert.equal(a.version, 3);
      assert.equal(a.written, 0);
      assert.equal(a.text, draft);
      assert.equal(draft === v1, same);
      assert.equal(host.disk, initial);
      assert.equal(a.status().head, "saving");
      assert.ok(!heads.includes("saved"));
      if (restart) {
        a.away();
        host.order = new OrderedSession({ ...target, session: "next", limit: 1, allowed: () => true });
        host.state = adapter.read(host.disk);
        a.again();
        await host.drain();
        assert.deepEqual(host.recovery, [draft]);
        assert.equal(a.text, initial);
        a.edit({ part: "diagram", change: { op: { kind: "rename", id: "a", name: "restored" } } });
        await host.drain();
      } else {
        a.event({ type: "live-saved", path: target.document, session: "first", epoch: 1, version: 1 });
        assert.equal(a.status().head, "saving");
        assert.equal(a.written, 1);
        assert.deepEqual(host.recovery, []);
      }
      assert.equal((await a.save()).saved, true);
      assert.equal(a.status().head, "saved");
      assert.equal(host.disk, a.text);
      assert.equal(a.written, a.version);
      const reopened = host.client("new");
      await host.drain();
      assert.equal(reopened.text, host.disk);
      assert.equal(reopened.status().head, "saved");
    });

for (const split of [false, true])
  for (const timing of split ? ["before", "between", "after"] : ["before", "after"])
    test(`opposite endpoint Undo ${timing} ${split ? "split batches" : "one peer batch"} restores the same wires`, async () => {
      const host = new Host(),
        a = host.client("a"),
        b = host.client("b");
      await host.drain();
      const wires = [
        { id: "e", from: "a", to: "b", properties: { gain: 7, label: "forward" } },
        { id: "f", from: "b", to: "a", properties: { gain: 5, label: "return" } },
        { id: "g", from: "b", to: "c", properties: { gain: 2, label: "other" } },
      ];
      b.edit({ part: "diagram", change: { op: { kind: "add", id: "c", x: 1, y: 1, name: "C" } } });
      for (const wire of wires) b.edit({ part: "diagram", change: { op: { kind: "connect", ...wire } } });
      await host.drain();
      const expected = b.text;
      const restore = (client: ObservedSession) => {
        const change = undoCanvas(client.state.diagram);
        assert.ok(change);
        client.edit({ part: "diagram", change });
      };
      // Run only B's next send. A's deletion stays queued until B has restored its endpoint.
      const sendB = async () => {
        assert.equal(host.jobs.length, 2);
        host.jobs.pop()?.();
        await turn();
        assert.equal(b.pending, false);
        assert.equal(a.pending, true);
      };
      a.edit({ part: "diagram", change: { op: { kind: "remove", id: "a" } } });
      if (timing === "before") restore(a);
      b.edit({ part: "diagram", change: { op: { kind: "remove", id: "b" } } });
      if (split) await sendB();
      if (timing === "between") restore(a);
      restore(b);
      await sendB();
      if (timing === "after") {
        assert.deepEqual([...a.state.diagram.edges.keys()], ["g"]);
        restore(a);
      }
      assert.equal(a.text, expected);
      await host.drain();
      assert.equal(host.order.version, 8);
      assert.equal(adapter.write(host.state), expected);
      assert.deepEqual(host.recovery, []);
      assert.equal((await a.save()).saved, true);
      assert.equal(host.disk, expected);
      const reopened = host.client("fresh");
      await host.drain();
      for (const client of [a, b, reopened]) {
        assert.equal(client.version, host.order.version);
        assert.equal(client.confirmedText, expected);
        assert.equal(client.text, expected);
        assert.equal(client.status().head, "saved");
        assert.equal(client.state.diagram.edges.size, wires.length);
        for (const wire of wires) assert.deepEqual(client.state.diagram.edges.get(wire.id), wire);
      }
    });

for (const deletes of ["overlapping", "sequential"] as const)
  for (const restores of ["overlapping", "sequential"] as const)
    for (const first of ["a", "b"] as const)
      test(`${deletes} endpoint deletions then ${restores} Undo starting at ${first}`, async () => {
        const host = new Host(),
          a = host.client("a"),
          b = host.client("b");
        await host.drain();
        const wire = { id: "e", from: "a", to: "b", properties: { label: "kept", gain: 3 } };
        a.edit({ part: "diagram", change: { op: { kind: "connect", ...wire } } });
        await host.drain();
        const expected = a.text;
        a.edit({ part: "diagram", change: { op: { kind: "remove", id: "a" } } });
        if (deletes === "sequential") await host.drain();
        b.edit({ part: "diagram", change: { op: { kind: "remove", id: "b" } } });
        await host.drain();
        assert.equal(host.order.version, 3);
        assert.equal(host.state.diagram.nodes.size, 0);
        const restore = (client: ObservedSession) => {
          const change = undoCanvas(client.state.diagram);
          assert.ok(change);
          client.edit({ part: "diagram", change });
        };
        restore(first === "a" ? a : b);
        if (restores === "sequential") {
          await host.drain();
          assert.equal(host.state.diagram.edges.size, 0);
          assert.equal(host.state.diagram.nodes.size, 1);
          assert.equal((await a.save()).saved, true);
          assert.equal(adapter.read(host.disk).diagram.edges.size, 0);
        }
        restore(first === "a" ? b : a);
        await host.drain();
        assert.equal(host.order.version, 5);
        assert.equal(adapter.write(host.state), expected);
        assert.equal((await b.save()).saved, true);
        assert.equal(host.disk, expected);
        const fresh = host.client("new");
        await host.drain();
        for (const client of [a, b, fresh]) {
          assert.equal(client.version, 5);
          assert.equal(client.confirmedText, expected);
          assert.equal(client.text, expected);
          assert.deepEqual([...client.state.diagram.edges.values()], [wire]);
          assert.equal(client.status().head, "saved");
        }
        assert.deepEqual(host.recovery, []);
      });

for (const remove of ["disconnect", "remove"] as const)
  test(`explicit ${remove} while both endpoints are absent cancels wire restoration`, async () => {
    const host = new Host(),
      a = host.client("a"),
      b = host.client("b"),
      c = host.client("c");
    await host.drain();
    a.edit({ part: "diagram", change: { op: { kind: "connect", id: "e", from: "a", to: "b" } } });
    await host.drain();
    a.edit({ part: "diagram", change: { op: { kind: "remove", id: "a" } } });
    b.edit({ part: "diagram", change: { op: { kind: "remove", id: "b" } } });
    await host.drain();
    c.edit({ part: "diagram", change: { op: { kind: remove, id: "e" } } });
    await host.drain();
    for (const client of [a, b]) {
      const change = undoCanvas(client.state.diagram);
      assert.ok(change);
      client.edit({ part: "diagram", change });
      await host.drain();
    }
    assert.equal((await a.save()).saved, true);
    assert.equal(host.disk, initial);
    for (const client of [a, b, c]) assert.equal(client.text, initial);
  });

for (const kind of ["disconnect", "remove"] as const)
  for (const immediate of [false, true])
    test(`a queued ${kind} survives endpoint deletion with ${immediate ? "immediate" : "later"} Undo`, async () => {
      const host = new Host(),
        a = host.client("a"),
        b = host.client("b");
      await host.drain();
      a.edit({ part: "diagram", change: { op: { kind: "connect", id: "e", from: "a", to: "b" } } });
      await host.drain();
      a.edit({ part: "diagram", change: { op: { kind: "remove", id: "a" } } });
      b.edit({ part: "diagram", change: { op: { kind, id: "e" } } });
      if (!immediate) await host.drain();
      const change = undoCanvas(a.state.diagram);
      assert.ok(change);
      a.edit({ part: "diagram", change });
      await host.drain();
      assert.equal((await a.save()).saved, true);
      assert.equal(host.disk, initial);
      assert.equal(a.text, initial);
      assert.equal(b.text, initial);
      assert.deepEqual(host.recovery, []);
    });

for (const kind of ["disconnect", "remove"] as const)
  for (const sender of ["a", "b"] as const)
    for (const first of ["a", "b"] as const)
      for (const queued of [true, false])
        test(`${sender} cancels hidden wire with ${kind}, ${queued ? "queued" : "committed"} before ${first} restores`, async () => {
          const host = new Host(),
            clients = { a: host.client("a"), b: host.client("b") };
          await host.drain();
          clients.a.edit({
            part: "diagram",
            change: { op: { kind: "connect", id: "e", from: "a", to: "b", properties: { label: "old" } } },
          });
          await host.drain();
          for (const id of ["a", "b"] as const) {
            clients[id].edit({ part: "diagram", change: { op: { kind: "remove", id } } });
            await host.drain();
          }
          clients[sender].edit({ part: "diagram", change: { op: { kind, id: "e" } } });
          if (!queued) await host.drain();
          for (const id of [first, first === "a" ? "b" : "a"] as const) {
            const client = clients[id],
              change = undoCanvas(client.state.diagram);
            assert.ok(change);
            client.edit({ part: "diagram", change });
            if (!queued) await host.drain();
          }
          await host.drain();
          assert.equal((await clients.a.save()).saved, true);
          assert.equal(host.disk, initial);
          assert.equal(adapter.write(host.state), initial);
          const fresh = host.client("new");
          await host.drain();
          for (const client of [clients.a, clients.b, fresh]) {
            assert.equal(client.text, initial);
            assert.equal(client.confirmedText, initial);
            assert.equal(client.version, 6);
          }
          assert.deepEqual(host.recovery, []);
        });

for (const kind of ["disconnect", "remove"] as const)
  for (const cancelFirst of [true, false])
    for (const first of ["a", "b"] as const)
      for (const supersede of [true, false])
        test(`batched ${kind} ${cancelFirst ? "before" : "after"} rename, ${supersede ? "peer replaces" : "sender undoes"} rename, restore ${first} first`, async () => {
          const host = new Host();
          const { nodes } = JSON.parse(graph);
          const graphWith = (name: string, edges: unknown[] = []) =>
            JSON.stringify({
              source: text,
              diagram: JSON.stringify({ nodes: [...nodes, { id: "c", x: 0, y: 4, name }], edges }),
            });
          host.disk = graphWith("C", [{ id: "e", from: "a", to: "b", properties: { label: "old" } }]);
          host.state = adapter.read(host.disk);
          // A separate peer can take the name while B's node Undo is still on top.
          const peer = host.client("peer"),
            a = host.client("a"),
            b = host.client("b");
          await host.drain();
          for (const [client, id] of [
            [a, "a"],
            [b, "b"],
          ] as const) {
            client.edit({ part: "diagram", change: { op: { kind: "remove", id } } });
            await host.drain();
          }
          const restoreA = () => undoCanvas(a.state.diagram)?.op;
          const before = restoreA();
          assert.ok(before?.kind === "add" && before.deferred?.[0].id === "e");
          const cancel = { part: "diagram", change: { op: { kind, id: "e" } } } as const;
          const rename = { part: "diagram", change: { op: { kind: "rename", id: "c", name: "local" } } } as const;
          a.editBatch(cancelFirst ? [cancel, rename] : [rename, cancel]);
          await host.drain();
          assert.equal(a.state.diagram.history.length, 2);
          assert.equal(restoreA()?.kind, "rename");
          const undo = async (client: ObservedSession) => {
            const change = undoCanvas(client.state.diagram);
            assert.ok(change);
            client.edit({ part: "diagram", change });
            await host.drain();
          };
          if (supersede) {
            peer.edit({ part: "diagram", change: { op: { kind: "rename", id: "c", name: "peer" } } });
            await host.drain();
          } else await undo(a);
          const order = first === "a" ? [a, b] : [b, a];
          const histories = [a.state.diagram.history, b.state.diagram.history];
          for (const client of order) {
            await undo(client);
          }
          const expected = graphWith(supersede ? "peer" : "C");
          assert.equal((await a.save()).saved, true);
          assert.equal(host.disk, expected);
          assert.equal(adapter.write(host.state), expected);
          const fresh = host.client("new");
          await host.drain();
          for (const client of [a, b, peer, fresh]) {
            assert.equal(client.text, expected);
            assert.equal(client.confirmedText, expected);
            assert.equal(client.version, 7);
          }
          for (const [index, history] of histories.entries()) {
            const inverse = history.find(([op]) => op.kind === "add")?.[0];
            assert.ok(inverse?.kind === "add");
            assert.equal(inverse.id, index === 0 ? "a" : "b");
            assert.deepEqual(inverse.edges, []);
            assert.equal(inverse.deferred, undefined);
          }
          assert.deepEqual(a.state.diagram.history, []);
          assert.deepEqual(fresh.state.diagram.history, []);
          assert.deepEqual(b.state.diagram.history, []);
          assert.deepEqual(peer.state.diagram.history, supersede ? [[{ kind: "rename", id: "c", name: "local" }]] : []);
          assert.deepEqual(host.recovery, []);
        });

test("Ctrl S while a join is on its way waits for it, or says that the hub is joining again", async () => {
  const host = new Host(),
    a = host.client("a");
  await host.drain();
  a.edit({ part: "source", change: a.state.source.editor.update({ changes: { from: 1, insert: "A" } }) });
  await host.drain();
  let open = () => {};
  host.gate = new Promise((done) => {
    open = done;
  });
  a.again();
  let answer: unknown;
  const saving = a.save().then((r) => {
    answer = r;
  });
  await turn();
  assert.equal(answer, undefined);
  open();
  await saving;
  assert.deepEqual(answer, { saved: true });
  assert.equal(host.disk, a.text);
  await host.drain();
  // one that takes long
  host.gate = new Promise(() => {});
  a.again();
  const slow = a.save();
  await turn();
  for (const job of host.jobs.splice(0)) job();
  assert.deepEqual(await slow, { saved: false, why: "The hub is joining again" });
});
