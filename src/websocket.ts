import type { Answer, Ask, LiveRoute } from "./transport.js";

export type SocketRequest = { type: "request"; id: string; route: LiveRoute; body: Record<string, unknown> };
export type SocketResponse = { type: "response"; id: string; status: number; body: Record<string, unknown> | null };
export type SocketEvent = { type: "event"; event: Record<string, unknown> };
export type SocketMessage = SocketRequest | SocketResponse | SocketEvent;

/** Small host adapter over either a browser WebSocket or a server WebSocket implementation. */
export interface WebSocketChannel {
  bufferedAmount?: () => number;
  isOpen(): boolean;
  send(text: string): void;
  onMessage(listener: (text: string) => void): () => void;
  onOpen(listener: () => void): () => void;
  onClose(listener: () => void): () => void;
}

/** Browser WebSockets and compatible server implementations share this event interface. */
export function socketChannel(
  socket: Pick<WebSocket, "readyState" | "send" | "addEventListener" | "removeEventListener">,
): WebSocketChannel {
  return {
    isOpen: () => socket.readyState === 1,
    send: (text) => socket.send(text),
    onMessage(listener) {
      const receive = (e: MessageEvent) => {
        if (typeof e.data === "string") listener(e.data);
      };
      socket.addEventListener("message", receive);
      return () => socket.removeEventListener("message", receive);
    },
    onOpen(listener) {
      socket.addEventListener("open", listener);
      return () => socket.removeEventListener("open", listener);
    },
    onClose(listener) {
      socket.addEventListener("close", listener);
      return () => socket.removeEventListener("close", listener);
    },
  };
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const routes = new Set<LiveRoute>(["join", "steps", "here", "leave", "keep", "save"]);
const response = (value: unknown): value is SocketResponse =>
  record(value) &&
  value.type === "response" &&
  typeof value.id === "string" &&
  Number.isInteger(value.status) &&
  (value.body === null || record(value.body));

/** Sends accepted edit batches over a socket and leaves document lifecycle requests on the host's normal route. */
export class WebSocketAsk {
  private nextId = 0;
  private readonly channel: WebSocketChannel;
  private readonly pending = new Map<
    string,
    { resolve: (answer: Answer) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly events = new Set<(event: Record<string, unknown>) => void>();
  private readonly opened = new Set<() => void>();
  private readonly closed = new Set<() => void>();
  private readonly off: (() => void)[];
  private readonly timeoutMs: number;
  private readonly maxPending: number;
  private disposed = false;
  readonly ask: Ask;

  constructor(channel: WebSocketChannel, fallback: Ask, options: { timeoutMs?: number; maxPending?: number } = {}) {
    this.channel = channel;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxPending = options.maxPending ?? 32;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) throw new RangeError("Invalid WebSocket timeout");
    if (!Number.isSafeInteger(this.maxPending) || this.maxPending < 1)
      throw new RangeError("Invalid WebSocket queue limit");
    this.off = [
      channel.onMessage((text) => this.message(text)),
      channel.onOpen(() => this.notify(this.opened)),
      channel.onClose(() => this.disconnected()),
    ];
    this.ask = (route, body, keepalive) => {
      if (this.disposed) return Promise.reject(new Error("WebSocket transport is closed"));
      if (route !== "steps" || !channel.isOpen()) return fallback(route, body, keepalive);
      if (this.pending.size >= this.maxPending) return Promise.reject(new Error("WebSocket request queue is full"));
      const id = String(++this.nextId),
        packet: SocketRequest = { type: "request", id, route, body };
      return new Promise<Answer>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error("WebSocket request timed out"));
        }, this.timeoutMs);
        this.pending.set(id, { resolve, reject, timer });
        try {
          channel.send(JSON.stringify(packet));
        } catch (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    };
  }

  /** Best effort only. Never queue, retry or wait for an acknowledgement. */
  presence(body: Record<string, unknown>) {
    if (this.disposed || !this.channel.isOpen()) return false;
    try {
      const frame = JSON.stringify({ type: "presence", body });
      if (frame.length > 4096) return false;
      this.channel.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  onEvent(listener: (event: Record<string, unknown>) => void) {
    this.events.add(listener);
    return () => void this.events.delete(listener);
  }
  onOpen(listener: () => void) {
    this.opened.add(listener);
    return () => void this.opened.delete(listener);
  }
  onClose(listener: () => void) {
    this.closed.add(listener);
    return () => void this.closed.delete(listener);
  }

  private message(text: string) {
    if (this.disposed) return;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return;
    }
    if (response(value)) {
      const pending = this.pending.get(value.id);
      if (!pending) return;
      this.pending.delete(value.id);
      clearTimeout(pending.timer);
      pending.resolve({ status: value.status, body: value.body });
    } else if (record(value) && value.type === "event" && record(value.event)) {
      this.notify(this.events, value.event);
    }
  }

  private disconnected() {
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer);
      request.reject(new Error("WebSocket closed before the request was answered"));
      this.pending.delete(id);
    }
    this.notify(this.closed);
  }

  private notify<T>(listeners: Set<(arg: T) => void>, arg?: T) {
    for (const listener of [...listeners]) {
      try {
        if (arg === undefined) (listener as () => void)();
        else listener(arg);
      } catch {
        // A host listener must not interrupt delivery to other sessions on this socket.
      }
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.off) off();
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer);
      request.reject(new Error("WebSocket transport disposed"));
      this.pending.delete(id);
    }
    this.events.clear();
    this.opened.clear();
    this.closed.clear();
  }
}

/** Serializes a window's requests so asynchronous host checks cannot reorder accepted batches. */
export class WebSocketEndpoint {
  private tail: Promise<void> = Promise.resolve();
  private queued = 0;
  private disposed = false;
  private readonly off: () => void;
  private readonly channel: WebSocketChannel;
  private readonly handle: (route: LiveRoute, body: Record<string, unknown>) => Promise<Answer> | Answer;
  private readonly maxQueued: number;
  constructor(
    channel: WebSocketChannel,
    handle: (route: LiveRoute, body: Record<string, unknown>) => Promise<Answer> | Answer,
    maxQueued = 32,
  ) {
    if (!Number.isSafeInteger(maxQueued) || maxQueued < 1) throw new RangeError("Invalid WebSocket queue limit");
    this.channel = channel;
    this.handle = handle;
    this.maxQueued = maxQueued;
    this.off = channel.onMessage((text) => this.receive(text));
  }

  event(event: Record<string, unknown>) {
    if (event.type === "live-presence" && (this.channel.bufferedAmount?.() ?? 0) >= PRESENCE_BACKLOG) return false;
    return this.send({ type: "event", event });
  }

  private presenceHandler?: (body: Record<string, unknown>) => void;
  private last = 0;
  private remaining = 0;

  onPresence(handler: (body: Record<string, unknown>) => void) {
    this.presenceHandler = handler;
  }

  private receive(text: string) {
    if (this.disposed) return;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return;
    }
    if (record(value) && value.type === "presence") {
      if (!this.presenceHandler || text.length > 4096 || !record(value.body)) return;
      const now = Date.now();
      if (now - this.last >= 1000) {
        this.last = now;
        this.remaining = 32;
      }
      if (this.remaining > 0) {
        this.remaining--;
        try {
          this.presenceHandler(value.body);
        } catch {
          /* Invalid or obsolete presence is discarded. */
        }
      }
      return;
    }
    if (!record(value) || value.type !== "request" || typeof value.id !== "string" || value.id.length > 128) return;
    if (!routes.has(value.route as LiveRoute) || !record(value.body)) {
      this.send({ type: "response", id: value.id, status: 400, body: null });
      return;
    }
    const request = value as SocketRequest;
    if (request.route !== "steps") {
      this.send({ type: "response", id: request.id, status: 404, body: null });
      return;
    }
    if (this.queued >= this.maxQueued) {
      this.send({ type: "response", id: request.id, status: 429, body: { busy: true } });
      return;
    }
    this.queued++;
    this.tail = this.tail
      .then(async () => {
        if (this.disposed || !this.channel.isOpen()) return;
        let answer: Answer;
        try {
          answer = await this.handle(request.route, request.body);
        } catch {
          // Host error conversion and redaction belong to the app connector.
          answer = { status: 500, body: null };
        }
        this.send({ type: "response", id: request.id, status: answer.status, body: answer.body });
      })
      .finally(() => {
        this.queued--;
      });
  }

  private send(message: SocketMessage) {
    if (this.disposed || !this.channel.isOpen()) return false;
    try {
      this.channel.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.off();
  }
}

const PRESENCE_BACKLOG = 64 * 1024;

export interface PresenceChannel {
  listenPresence(listener: (event?: Record<string, unknown>) => void): () => void;
  publish(data: Record<string, unknown>): boolean;
}

/** What a page's socket to the host has: a WebSocket's, as far as the session uses it. */
export type SessionConnection = Pick<
  WebSocket,
  "addEventListener" | "removeEventListener" | "close" | "readyState" | "bufferedAmount" | "send"
>;
export type SessionSocketOptions = {
  fallback: Ask;
  online: () => boolean;
  connect: () => SessionConnection | undefined;
  onEvent: (event: Record<string, unknown>) => void;
  recover: () => void;
};

/** One socket per authenticated window. Only successful joins may start an
 * upgrade. An ambiguous edit needs a rejoin before it can be retried. */
export class SessionSocket implements PresenceChannel {
  private readonly presence = new Set<(event?: Record<string, unknown>) => void>();
  listenPresence(f: (event?: Record<string, unknown>) => void) {
    this.presence.add(f);
    return () => void this.presence.delete(f);
  }
  publish(data: Record<string, unknown>) {
    return (
      this.options.online() &&
      !!this.socket &&
      this.socket.bufferedAmount < PRESENCE_BACKLOG &&
      !!this.link?.presence(data)
    );
  }
  private generation = 0;
  private oversized = false;
  private socket?: SessionConnection;
  private link?: WebSocketAsk;
  private retry?: ReturnType<typeof setTimeout>;
  private readonly options: SessionSocketOptions;
  constructor(options: SessionSocketOptions) {
    this.options = options;
  }

  ask: Ask = async (route, body, keepalive) => {
    if (route === "join") {
      const generation = this.generation;
      const result = await this.options.fallback(route, body, keepalive);
      if (generation === this.generation && result.status === 200 && result.body?.session) this.open();
      return result;
    }
    const link = this.link;
    if (!link || route !== "steps" || this.socket?.readyState !== 1 || !this.options.online())
      return this.options.fallback(route, body, keepalive);
    try {
      return await link.ask(route, body, keepalive);
    } catch (error) {
      // A timeout may follow acceptance. Rejoin for the receipt before sending more.
      if (this.link === link) this.reconnect();
      throw error;
    }
  };

  private open() {
    if (this.oversized || this.socket || !this.options.online()) return;
    let socket: SessionConnection | undefined;
    try {
      socket = this.options.connect();
    } catch {
      return;
    }
    if (!socket) return;
    this.socket = socket;
    // A large paste can exceed the frame limit. Let the ordinary HTTP size
    // check answer it after rejoin instead of reconnecting in a loop.
    socket.addEventListener("close", (e) => {
      if (this.socket === socket && e.code === 1009) this.oversized = true;
    });
    const link = new WebSocketAsk(socketChannel(socket), this.options.fallback);
    this.link = link;
    let opened = false;
    link.onOpen(() => {
      opened = true;
      for (const f of this.presence) f();
    });
    link.onEvent((e) => {
      if (e.type === "live-presence") {
        for (const f of this.presence) f(e);
      } else this.options.onEvent(e);
    });
    link.onClose(() => {
      if (opened) this.reconnect();
      else this.close();
    });
  }

  private reconnect() {
    this.close();
    // Rejected requests mark their sessions offline first. A successful
    // authenticated join opens the replacement socket.
    this.retry = setTimeout(this.options.recover, 250);
  }

  close() {
    this.generation++;
    for (const f of this.presence) f();
    clearTimeout(this.retry);
    this.link?.dispose();
    this.link = undefined;
    this.socket?.close();
    this.socket = undefined;
  }
}
