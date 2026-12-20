import assert from "node:assert/strict";
import { test } from "node:test";
import { OrderedSession } from "@paperboatlab/collab/core";
import { SessionSocket, WebSocketAsk, WebSocketEndpoint, type WebSocketChannel } from "@paperboatlab/collab/websocket";

class MemoryChannel implements WebSocketChannel {
  peer?: MemoryChannel;
  open = true;
  drop?: (text: string) => boolean;
  private readonly messages = new Set<(text: string) => void>();
  private readonly opens = new Set<() => void>();
  private readonly closes = new Set<() => void>();
  isOpen() {
    return this.open;
  }
  send(text: string) {
    if (!this.open) throw new Error("closed");
    if (this.drop?.(text)) return;
    queueMicrotask(() => {
      if (this.peer?.open) for (const listener of this.peer.messages) listener(text);
    });
  }
  onMessage(listener: (text: string) => void) {
    this.messages.add(listener);
    return () => void this.messages.delete(listener);
  }
  onOpen(listener: () => void) {
    this.opens.add(listener);
    return () => void this.opens.delete(listener);
  }
  onClose(listener: () => void) {
    this.closes.add(listener);
    return () => void this.closes.delete(listener);
  }
  close() {
    if (!this.open) return;
    this.open = false;
    for (const listener of this.closes) listener();
    if (this.peer?.open) {
      this.peer.open = false;
      for (const listener of this.peer.closes) listener();
    }
  }
  reopen() {
    this.open = true;
    for (const listener of this.opens) listener();
  }
}

function pair() {
  const client = new MemoryChannel(),
    server = new MemoryChannel();
  client.peer = server;
  server.peer = client;
  return { client, server };
}

test("socket asks send edit batches, keep lifecycle on HTTP, and deliver events", async () => {
  const { client: wire, server: peer } = pair(),
    calls: unknown[] = [],
    http: string[] = [],
    endpoint = new WebSocketEndpoint(peer, (route, body) => {
      calls.push({ route, body });
      return { status: 200, body: { version: 4 } };
    }),
    link = new WebSocketAsk(wire, async (route) => {
      http.push(route);
      return { status: 200, body: { saved: true } };
    });
  const received: Record<string, unknown>[] = [];
  link.onEvent((event) => received.push(event));
  const batch = { session: "s", epoch: 1, version: 3, batch: "b", steps: [{ step: 1 }, { step: 2 }] };
  assert.deepEqual(await link.ask("join", { window: "w" }), { status: 200, body: { saved: true } });
  assert.deepEqual(await link.ask("steps", batch), { status: 200, body: { version: 4 } });
  assert.deepEqual(http, ["join"]);
  assert.deepEqual(calls, [{ route: "steps", body: batch }]);
  assert.equal(endpoint.event({ type: "live-steps", path: "a.md", from: 4, version: 4, steps: [] }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(received, [{ type: "live-steps", path: "a.md", from: 4, version: 4, steps: [] }]);
  endpoint.dispose();
  link.dispose();
});

test("socket endpoint serializes async batches in arrival order", async () => {
  const { client: wire, server: peer } = pair(),
    order: string[] = [],
    endpoint = new WebSocketEndpoint(peer, async (_route, body) => {
      const id = body.id as string;
      order.push(`start-${id}`);
      if (id === "one") await new Promise((resolve) => setTimeout(resolve, 10));
      order.push(`end-${id}`);
      return { status: 200, body: { id } };
    }),
    link = new WebSocketAsk(wire, async () => ({ status: 500, body: null }));
  const first = link.ask("steps", { id: "one" }),
    second = link.ask("steps", { id: "two" });
  assert.deepEqual(await Promise.all([first, second]), [
    { status: 200, body: { id: "one" } },
    { status: 200, body: { id: "two" } },
  ]);
  assert.deepEqual(order, ["start-one", "end-one", "start-two", "end-two"]);
  endpoint.dispose();
  link.dispose();
});

test("a lost accepted reply can be retried with the same batch without applying it twice", async () => {
  const { client: wire, server: peer } = pair(),
    accepted: string[] = [],
    ordered = new OrderedSession<string>({
      workspace: "hub",
      document: "a.md",
      session: "session",
      allowed: ({ actor, window }) => actor === "ada" && window === "w1",
    }),
    endpoint = new WebSocketEndpoint(peer, (_route, body) => {
      const result = ordered.submit(
        { workspace: "hub", document: "a.md", actor: "ada", window: "w1" },
        body as { session: string; epoch: number; version: number; batch: string; steps: string[] },
        (steps) => {
          accepted.push(...steps);
          return true;
        },
      );
      if (result.kind === "accepted" || result.kind === "duplicate" || result.kind === "current")
        return { status: 200, body: { version: result.version } };
      return { status: 409, body: { kind: result.kind } };
    }),
    link = new WebSocketAsk(wire, async () => ({ status: 500, body: null }), { timeoutMs: 20 });
  peer.drop = (text) => {
    const packet = JSON.parse(text) as { type: string };
    if (packet.type !== "response") return false;
    peer.drop = undefined;
    return true;
  };
  const request = { session: "session", epoch: 1, version: 0, batch: "once", steps: ["accepted"] };
  await assert.rejects(link.ask("steps", request), /timed out/);
  assert.deepEqual(accepted, ["accepted"]);
  assert.deepEqual(await link.ask("steps", request), { status: 200, body: { version: 1 } });
  assert.deepEqual(accepted, ["accepted"]);
  assert.equal(ordered.version, 1);
  endpoint.dispose();
  link.dispose();
});

test("closed sockets use the host fallback and a dropped reply does not invent an acknowledgement", async () => {
  const { client: wire, server: peer } = pair(),
    link = new WebSocketAsk(wire, async (route) => ({ status: 200, body: { route } }), { timeoutMs: 10 }),
    endpoint = new WebSocketEndpoint(peer, (route) => ({ status: 200, body: { route, socket: true } }));
  assert.deepEqual(await link.ask("steps", { version: 0 }), { status: 200, body: { route: "steps", socket: true } });
  peer.drop = () => true;
  const unanswered = link.ask("steps", { version: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  wire.close();
  await assert.rejects(unanswered, /closed/);
  endpoint.dispose();
  assert.deepEqual(await link.ask("steps", { version: 0 }), { status: 200, body: { route: "steps" } });
  link.dispose();
  peer.close();
});

test("ephemeral frames have no replies or retries and a flood cannot occupy the edit queue", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  const { client, server } = pair();
  const link = new WebSocketAsk(client, async () => assert.fail("no fallback"));
  const endpoint = new WebSocketEndpoint(server, () => ({ status: 200, body: { version: 1 } }));
  let count = 0,
    replies = 0;
  client.onMessage(() => replies++);
  endpoint.onPresence((body) => {
    count++;
    assert.equal(body.pos, 1);
  });
  assert.equal(link.presence({ payload: "a".repeat(4096) }), false);
  for (let i = 0; i < 80; i++) link.presence({ pos: 1 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([count, replies], [32, 0]);
  assert.equal((await link.ask("steps", {})).status, 200);
  t.mock.timers.tick(1000);
  link.presence({ pos: 1 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([count, replies], [33, 1]);
  client.close();
  assert.equal(link.presence({ pos: 1 }), false);
  client.reopen();
  await new Promise((r) => setImmediate(r));
  assert.equal(count, 33);
  endpoint.dispose();
  link.dispose();
});

test("a session socket starts after a join, separates transient events and rejoins on a lost reply", async () => {
  const frames: string[] = [],
    http: string[] = [],
    events: unknown[] = [],
    presence: unknown[] = [];
  let connected = 0;
  const wire = Object.assign(new EventTarget(), {
    readyState: 1 as 1 | 3,
    bufferedAmount: 0,
    close() {
      this.readyState = 3;
    },
    send(data: unknown) {
      frames.push(String(data));
    },
  });
  let recovered = () => {};
  const rejoining = new Promise<void>((resolve) => {
    recovered = resolve;
  });
  const socket = new SessionSocket({
    online: () => true,
    recover: () => recovered(),
    connect() {
      connected++;
      return wire;
    },
    onEvent: (e) => events.push(e),
    fallback: async (route) => {
      http.push(route);
      return { status: 200, body: { session: "s" } };
    },
  });
  const off = socket.listenPresence((e) => presence.push(e));
  await socket.ask("steps", {});
  assert.equal(connected, 0);
  await socket.ask("join", {});
  await socket.ask("join", {});
  assert.equal(connected, 1);
  wire.dispatchEvent(new Event("open"));
  for (const type of ["live-presence", "live-steps"]) {
    wire.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "event", event: { type } }) }));
  }
  assert.deepEqual(events, [{ type: "live-steps" }]);
  assert.deepEqual(presence, [undefined, { type: "live-presence" }]);
  assert.equal(socket.publish({ pos: 1 }), true);
  wire.bufferedAmount = 65536;
  assert.equal(socket.publish({ pos: 2 }), false);
  const ack = socket.ask("steps", { batch: "b" });
  wire.dispatchEvent(new Event("close"));
  await assert.rejects(ack, /closed/);
  assert.deepEqual(
    frames.map((f) => JSON.parse(f).type),
    ["presence", "request"],
  );
  assert.deepEqual(http, ["steps", "join", "join"]);
  await rejoining;
  assert.deepEqual(presence, [undefined, { type: "live-presence" }, undefined]);
  assert.equal(socket.publish({ pos: 3 }), false);
  off();
  socket.close();
});

test("backpressure drops presence while edit notifications still go through", async () => {
  const { client, server } = pair();
  const endpoint = new WebSocketEndpoint(Object.assign(server, { bufferedAmount: () => 65536 }), () => ({
    status: 200,
    body: null,
  }));
  const messages: string[] = [];
  client.onMessage((raw) => messages.push(JSON.parse(raw).event.type));
  assert.equal(endpoint.event({ type: "live-presence" }), false);
  assert.equal(endpoint.event({ type: "live-steps" }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(messages, ["live-steps"]);
  endpoint.dispose();
});
