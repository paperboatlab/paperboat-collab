// The host's endpoint for shared files: the windows that are open, their event streams and sockets, and each file's one
// live copy. The app says who may edit what and opens a live copy, checks where a request comes from, and keeps its
// own routes beside these.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Scope } from "./core.js";
import type { LiveFile } from "./file.js";
import { TextPresenceRelay } from "./presence.js";
import type { Answer, LiveRoute } from "./transport.js";
import { socketChannel, WebSocketEndpoint } from "./websocket.js";

/** Who a request comes from: `session` is their sign-in. */
export type Member = { session: string; name: string; color: number };

type Fields = Record<string, unknown>;
type Socket = {
  on(event: "error" | "close", listener: () => void): void;
  terminate(): void;
};

export type LiveHost<M extends Member> = {
  /** The shared folder, as every scope names it. */
  workspace: string;
  /** Whether `who` may edit the file at `path`. Asked on every request and every second. */
  may(who: M, path: string): boolean;
  /** The file's live copy (`liveFile`). Throws when the file can't be shared. */
  open(path: string, allowed: (scope: Scope) => boolean, emit: (event: Fields, except?: string) => void): LiveFile;
  /** The app's `WebSocketServer` from `ws`, made with `noServer`. */
  sockets: {
    // biome-ignore lint/suspicious/noExplicitAny: ws types its sockets, and they aren't the browser's
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, done: (ws: any) => void): void;
    close(): void;
  };
  /** Whether text pointers and carets are passed on for this file. */
  presence?(path: string): boolean;
};

type Client<M> = {
  id: string;
  who: () => M | undefined;
  stream: ServerResponse;
  path?: string;
  /** The name its file had before it was moved: what was sent before the window heard of that still says it. */
  was?: string;
  /** Its file is in the trash: what the app calls that, and the live copy that waits there. */
  held?: { entry: string; doc: LiveFile };
  socket?: Socket;
  endpoint?: WebSocketEndpoint;
};

/** An open window, for a request that speaks for it. */
export type LiveWindow<M> = {
  who(): M | undefined;
  /** The file the window is on, and its live copy. */
  path?: string;
  document?: LiveFile;
  /** `POST join, steps, save, keep, leave, here`. */
  post(route: LiveRoute, body: Record<string, unknown>): Answer;
};

function refuse(res: ServerResponse, status: number) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end("{}");
}

export function serveLive<M extends Member>(o: LiveHost<M>) {
  const clients = new Map<string, Client<M>>();
  const documents = new Map<string, LiveFile>();
  /** The live copies of files that are in the trash: `from` is the file or folder that went, `path` the file. */
  const aside = new Set<{ entry: string; from: string; path: string; doc: LiveFile }>();
  /** Whether `path` is the file or folder `of`, or in it. */
  const within = (path: string, of: string) => path === of || path.startsWith(`${of}/`);
  /** Where `path` is once `from` is `to`; nothing when it wasn't within `from`. */
  const under = (path: string, from: string, to: string) =>
    within(path, from) ? to + path.slice(from.length) : undefined;
  const write = (c: Client<M>, event: object) => c.stream.write(`data: ${JSON.stringify(event)}\n\n`);
  /** The person behind a window, while they may edit the file it is on. */
  const reads = (c: Client<M>, path: unknown) => {
    if (c.path !== path || !c.path || c.held) return;
    const who = c.who();
    return who && o.may(who, c.path) ? who : undefined;
  };
  const allowed = (scope: Scope) => {
    const who = clients.get(scope.window)?.who();
    return !!who && who.session === scope.actor && o.may(who, scope.document);
  };
  function broadcast(event: Fields, except?: string) {
    for (const c of clients.values()) {
      if (c.id === except || !reads(c, event.path)) continue;
      if (!c.endpoint?.event(event)) write(c, event);
    }
  }
  // Lossy socket frames never enter the reliable edit stream.
  const relay = new TextPresenceRelay((scope, event) => {
    for (const c of clients.values()) if (c.id !== scope.window && reads(c, scope.document)) c.endpoint?.event(event);
  });
  function drop(c: Client<M>) {
    if (clients.get(c.id) !== c) return;
    clients.delete(c.id);
    relay.clear(c.id);
    c.socket?.terminate();
    c.stream.end();
  }
  function handle(c: Client<M>, route: LiveRoute, b: Fields): Answer {
    const who = c.who(),
      path = b.path;
    if (!who || typeof path !== "string" || !o.may(who, path) || b.window !== c.id) return { status: 403, body: null };
    // asked before the window heard that its file moved: it asks again, under the new name
    const early = () => (path === c.was ? { status: 409, body: { busy: true } } : undefined);
    const scope = { workspace: o.workspace, window: c.id, actor: who.session, document: path };
    // in the trash: nothing of the file is read or written, and the page keeps what it has and asks again
    const waits = ({ entry, doc }: NonNullable<Client<M>["held"]>) => {
      if (route === "keep") return doc.handle(scope, route, b);
      if (route === "leave" && !b.flush) {
        c.path = c.held = undefined;
        return { status: 200, body: {} };
      }
      return { status: 409, body: { busy: true, trash: entry } };
    };
    if (c.held && c.path === path) return waits(c.held);
    let doc = documents.get(path);
    if (route === "join") {
      if (!doc) {
        try {
          doc = o.open(path, allowed, broadcast);
        } catch {
          const gone = [...aside].findLast((a) => a.path === path);
          if (!gone) return early() ?? { status: 404, body: null };
          relay.clear(c.id);
          c.path = path;
          c.held = gone;
          return waits(gone);
        }
        documents.set(path, doc);
      }
      if (c.path !== path) relay.clear(c.id);
      c.path = path;
      c.held = undefined;
    }
    if (!doc || c.path !== path) return early() ?? { status: 409, body: null };
    const answer = doc.handle(scope, route, b);
    if (route === "leave" && answer.status === 200 && answer.body?.saved !== false) {
      relay.clear(c.id);
      c.path = undefined;
    }
    return answer;
  }

  // once a second: who was signed out, and what changed on disk
  const timer = setInterval(() => {
    const active = new Set<string>();
    for (const c of clients.values()) {
      const who = c.who();
      if (!who || (c.path && !o.may(who, c.path))) {
        write(c, { type: "revoked" });
        drop(c);
      } else if (c.path && !c.held) active.add(c.path);
    }
    for (const [path, doc] of documents) {
      if (!active.has(path)) {
        if (doc.head().saved) documents.delete(path);
        continue;
      }
      try {
        doc.refresh();
      } catch {
        broadcast({ type: "live-held", path, why: "File unavailable. Download your draft." });
      }
    }
  }, 1000);

  return {
    /** `GET events?window=`. `access` is asked again for as long as the window is open. What writes an event of the app's
     *  own to this window; nothing when the request was refused. */
    events(res: ServerResponse, window: string, access: () => M | undefined) {
      const first = access();
      if (!first || !/^[a-f0-9-]{36}$/.test(window)) {
        refuse(res, first ? 400 : 401);
        return;
      }
      const old = clients.get(window);
      if (old) {
        if (old.who()?.session !== first.session) {
          refuse(res, 403);
          return;
        }
        drop(old);
      }
      const who = () => {
        const now = access();
        return now?.session === first.session ? now : undefined;
      };
      const c: Client<M> = { id: window, who, stream: res };
      clients.set(window, c);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(": connected\n\n");
      res.on("close", () => drop(c));
      return (event: object) => void write(c, event);
    },

    /** The window a request speaks for, or the answer that refuses it. `access` is asked after the body was read. */
    window(id: unknown, access: () => M | undefined): LiveWindow<M> | { refused: Answer } {
      const session = access()?.session;
      if (!session) return { refused: { status: 403, body: null } };
      const c = typeof id === "string" ? clients.get(id) : undefined;
      // the page opens its stream again: this host was started since
      if (!c) return { refused: { status: 409, body: { missingWindow: true } } };
      if (c.who()?.session !== session) return { refused: { status: 403, body: null } };
      return {
        who: c.who,
        path: c.path,
        document: c.held?.doc ?? (c.path ? documents.get(c.path) : undefined),
        post: (route, body) => handle(c, route, body),
      };
    },

    /** `socket?window=`, once the app has checked where it comes from. */
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, window: string, who: M | undefined) {
      const c = clients.get(window);
      if (!who || !c?.path || !o.may(who, c.path) || who.session !== c.who()?.session) return socket.destroy();
      o.sockets.handleUpgrade(req, socket, head, (ws) => {
        c.socket?.terminate();
        c.socket = ws as Socket;
        const endpoint = new WebSocketEndpoint(socketChannel(ws), (route, body) =>
          c.socket === ws && route === "steps" ? handle(c, route, body) : { status: 403, body: null },
        );
        c.endpoint = endpoint;
        endpoint.onPresence((body) => {
          const path = c.path,
            now = path ? reads(c, path) : undefined;
          if (c.socket !== ws || !path || !now || o.presence?.(path) === false) return;
          const doc = documents.get(path);
          if (doc)
            relay.receive(
              doc.order,
              { actor: now.session, document: path, window: c.id, workspace: o.workspace },
              now,
              doc.size(),
              body,
            );
        });
        ws.on("error", () => ws.terminate());
        ws.on("close", () => {
          endpoint.dispose();
          if (c.socket === ws) {
            relay.clear(c.id);
            c.socket = undefined;
            c.endpoint = undefined;
          }
        });
      });
    },

    /** The app renamed or moved a file or folder, on disk too: the live copy of each file that was at `from` goes with
     *  it, and the windows on one are on it under its new name, with what they typed and their history. The app tells its
     *  pages, whose sessions take that name (`Session.moved`); what one asks under the old name before is answered as
     *  busy. */
    moved(from: string, to: string) {
      for (const [path, doc] of [...documents]) {
        const next = under(path, from, to);
        if (next === undefined) continue;
        // one asked for under the new name meanwhile has no window's words yet: the moved copy takes its place
        doc.moved(next);
        documents.delete(path);
        documents.set(next, doc);
      }
      for (const c of clients.values()) {
        const next = c.path === undefined || c.held ? undefined : under(c.path, from, to);
        if (next === undefined) continue;
        relay.clear(c.id);
        c.was = c.path;
        c.path = next;
      }
    },

    /** The app put the file or folder at `path` in the trash: `entry` is its name for that, no two alike. The live copy
     *  of each file there waits with its text, history and what isn't written; nothing of it is read or written, and the
     *  windows on it are answered as busy, with `trash: entry`. Its name is free for another file. The app tells its
     *  pages. */
    trashed(path: string, entry: string) {
      for (const [file, doc] of [...documents]) {
        if (!within(file, path)) continue;
        documents.delete(file);
        aside.add({ entry, from: path, path: file, doc });
        for (const c of clients.values()) {
          if (c.path !== file || c.held) continue;
          relay.clear(c.id);
          c.held = { entry, doc };
        }
      }
    },

    /** What went to the trash as `entry` is back, as `to`: its live copies go on there, with the windows on them, as after
     *  `moved`. The app tells its pages. */
    restored(entry: string, to: string) {
      for (const gone of [...aside]) {
        if (gone.entry !== entry) continue;
        aside.delete(gone);
        const next = under(gone.path, gone.from, to) as string;
        gone.doc.moved(next);
        documents.set(next, gone.doc);
        for (const c of clients.values()) {
          if (c.held?.doc !== gone.doc) continue;
          c.held = undefined;
          c.was = gone.path;
          c.path = next;
        }
      }
    },

    /** What went to the trash as `entry` is deleted for good: its copies are let go, and the windows on them are told,
     *  so that a page keeps what was typed in it for a download. */
    deleted(entry: string) {
      for (const gone of [...aside]) {
        if (gone.entry !== entry) continue;
        aside.delete(gone);
        for (const c of clients.values()) {
          if (c.held?.doc !== gone.doc) continue;
          const event = { type: "live-gone", path: c.path, trash: entry };
          if (!c.endpoint?.event(event)) write(c, event);
          c.path = c.held = undefined;
        }
      }
    },

    /** An event of the app's own, to every window: what `event` gives for who is there, if anything. */
    tell(event: (who: M) => object | undefined) {
      for (const c of clients.values()) {
        const who = c.who();
        const said = who && event(who);
        if (said) write(c, said);
      }
    },

    close() {
      clearInterval(timer);
      for (const c of clients.values()) drop(c);
      o.sockets.close();
    },
  };
}
