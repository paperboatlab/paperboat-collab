// The door between a running `paperboat share` and the host's own app servers on the same computer: a Unix socket in
// Paperboat's runtime folder that speaks HTTP. A file has one live copy, at the share. So a share takes the folder before
// it starts anything (`openDoor`), and a second share of it can't. When it is ready, an app's server finds it by the
// folder it works in (`findShare`) and passes its page's live requests, event stream and WebSocket on (`passOn`,
// `passUpgrade`).
//
// Only the user who shares can open the socket, so nothing on it asks who is there: it is the host. An app without a
// share finds none and works as ever.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";

/** What a share says it is for, at `GET /` on its socket. */
export type ShareHello = {
  version: 1;
  /** The hub's id. */
  hub: string;
  /** The shared folder, links resolved. */
  root: string;
  /** Which app has the live copy of which files, by their ending without its dot; `*`: every other text. Not there while
   *  the share is still starting. */
  live?: Record<string, string[]>;
};
export type RunningShare = Required<ShareHello> & { socket: string };

/** The longest a share may take to say what it is for. */
const HELLO_MS = 1000;
/** A socket's path has room for so many bytes on every system. */
const PATH_MAX = 103;

const doors = (runtimeDir: string) => path.join(runtimeDir, "shares");

/** Whether `file` is this user's: made by them, and no link. */
function own(file: string, kind: "isDirectory" | "isSocket") {
  const s = fs.lstatSync(file, { throwIfNoEntry: false });
  return !!s?.[kind]() && s.uid === process.geteuid?.();
}
/** And closed to everybody else. */
const ownAlone = (file: string, kind: "isDirectory" | "isSocket") =>
  own(file, kind) && (fs.lstatSync(file).mode & 0o077) === 0;

/** What the share behind `socket` says; `gone` when nobody listens there any more, undefined when it gives no sense. */
function ask(socket: string): Promise<ShareHello | "gone" | undefined> {
  return new Promise((resolve) => {
    const signal = AbortSignal.timeout(HELLO_MS);
    http
      .get({ socketPath: socket, path: "/", agent: false, signal }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (some: string) => {
          text += some;
        });
        res.on("error", () => resolve(undefined));
        res.on("end", () => {
          try {
            const said = JSON.parse(text) as ShareHello;
            resolve(said.version === 1 && typeof said.root === "string" ? said : undefined);
          } catch {
            resolve(undefined);
          }
        });
      })
      .on("error", (e: NodeJS.ErrnoException) =>
        resolve(e.code === "ECONNREFUSED" || e.code === "ENOENT" ? "gone" : undefined),
      );
  });
}

/** The sockets of shares of `root` (its real path) in the runtime folder that are this user's, the last made first. They
 *  are numbered: a share takes the next number, which only one can, and one that was killed leaves its own behind. */
function sockets(runtimeDir: string, root: string) {
  const folder = doors(runtimeDir),
    name = createHash("sha256").update(root).digest("hex").slice(0, 16);
  const at = (n: number) => path.join(folder, `${name}-${n}.sock`);
  const numbers = ownAlone(folder, "isDirectory")
    ? fs.readdirSync(folder).flatMap((file) => {
        const n = Number(file.startsWith(`${name}-`) ? /-([1-9]\d{0,8})\.sock$/.exec(file)?.[1] : undefined);
        return n && ownAlone(at(n), "isSocket") ? [n] : [];
      })
    : [];
  numbers.sort((a, b) => b - a);
  return { found: numbers.map(at), next: at((numbers[0] ?? 0) + 1) };
}

/** The running share of the folder `root`, or undefined, also while it is still starting. Cheap enough to ask every two
 *  seconds while a file is open: it reads one small folder and asks what is in it. `runtimeDir`: Paperboat's runtime
 *  folder. */
export async function findShare(runtimeDir: string, root: string): Promise<RunningShare | undefined> {
  let real: string;
  let found: string[];
  try {
    real = fs.realpathSync(root);
    ({ found } = sockets(runtimeDir, real));
  } catch {
    return undefined;
  }
  for (const socket of found) {
    const said = await ask(socket);
    if (said !== "gone" && said?.root === real && said.live) return { ...said, live: said.live, socket };
  }
  return undefined;
}

/** The headers that go with a request to the share, and with its answer back: never one that says who somebody is. */
const ASKED = ["content-type", "content-length", "accept", "last-event-id"];
const ANSWERED = ["content-type", "content-length", "cache-control", "x-accel-buffering"];
const pick = (from: IncomingHttpHeaders, names: string[]) =>
  Object.fromEntries(names.flatMap((name) => (from[name] === undefined ? [] : [[name, from[name]]])));

/** A page's request answered by the share, a stream too: `to` is the app and the route there (`/malachite/events?…`).
 *  503 when the share has gone: the page tries again, and by then `findShare` finds none. */
export function passOn(share: RunningShare, to: string, req: IncomingMessage, res: ServerResponse) {
  const on = http.request({
    socketPath: share.socket,
    path: to,
    method: req.method,
    // closed from here once the answer is there: were the share to close it, an answer that comes before the request is
    // all written would be lost
    headers: { ...pick(req.headers, ASKED), connection: "keep-alive" },
    agent: false,
  });
  on.on("response", (answer) => {
    res.writeHead(answer.statusCode ?? 502, pick(answer.headers, ANSWERED));
    res.flushHeaders();
    // cut off in the middle: the page must not take it for the whole
    answer.on("error", () => res.destroy());
    answer.pipe(res);
  });
  on.on("error", () => {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else res.writeHead(503, { "cache-control": "no-store" }).end();
  });
  res.on("close", () => {
    on.destroy();
    req.unpipe(on).resume(); // the rest of it, after an early answer: the page's next request is behind it
  });
  req.pipe(on);
}

const UPGRADE = [
  "connection",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-protocol",
  "sec-websocket-extensions",
  "sec-websocket-accept",
];

/** A page's WebSocket led to the share, from a server's `upgrade` event. */
export function passUpgrade(share: RunningShare, to: string, req: IncomingMessage, socket: Duplex, head: Buffer) {
  const on = http.request({
    socketPath: share.socket,
    path: to,
    headers: pick(req.headers, UPGRADE),
    agent: false,
  });
  socket.on("error", () => on.destroy());
  socket.on("close", () => on.destroy());
  on.on("error", () => socket.destroy());
  on.on("response", (answer) => {
    answer.resume();
    socket.end(
      `HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  });
  on.on("upgrade", (answer, there, first) => {
    const lines = Object.entries(pick(answer.headers, UPGRADE)).map(([name, value]) => `${name}: ${value}\r\n`);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("")}\r\n`);
    socket.write(first);
    there.write(head);
    for (const [one, other] of [
      [socket, there],
      [there, socket],
    ]) {
      one.on("error", () => other.destroy());
      one.on("close", () => other.destroy());
      one.pipe(other);
    }
  });
  on.end();
}

/** `openDoor` when another share of this folder runs already. */
export class SharedAlready extends Error {}

export type Door = {
  /** Its socket. */
  socket: string;
  /** The share's servers answer: apps find it from now on, and what they pass on goes to `request` and `upgrade`. */
  open(o: {
    live: Required<ShareHello>["live"];
    request(req: IncomingMessage, res: ServerResponse): void;
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  }): void;
  /** The share is about to end: no app finds it any more, and no other share gets the folder yet. Who came through it
   *  already stays until the share lets them go: it writes first. */
  end(): void;
  /** The folder is free. */
  close(): void;
};

/** The share takes the folder `root`, before it starts anything: of two that begin at once, one gets it. The socket
 *  answers `GET /` with what the share is for, and hands every other request, and each WebSocket, to the share once that
 *  has opened it. Throws `SharedAlready`, or an Error when the runtime folder isn't this user's, its path is too long
 *  or something that is no share's socket holds the socket's name. */
export async function openDoor(o: { runtimeDir: string; hub: string; root: string }): Promise<Door> {
  const folder = doors(o.runtimeDir);
  const root = fs.realpathSync(o.root);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!own(folder, "isDirectory")) throw new Error(`${folder} is not a folder of this user's`);
  fs.chmodSync(folder, 0o700);
  const hello: ShareHello = { version: 1, hub: o.hub, root };
  let to: Parameters<Door["open"]>[0] | undefined;
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(hello));
    } else if (to) to.request(req, res);
    else res.writeHead(503, { "cache-control": "no-store" }).end();
  });
  server.on("upgrade", (req, socket, head) => (to ? to.upgrade(req, socket, head) : socket.destroy()));

  /** The sockets that killed shares of this folder left, and the next number. Any other share has the folder, also one
   *  that is too busy to answer. */
  const look = async (own?: string) => {
    const { found, next } = sockets(o.runtimeDir, root),
      old = found.filter((one) => one !== own);
    for (const one of old) if ((await ask(one)) !== "gone") throw new SharedAlready(`${root} is shared already`);
    return { old, next };
  };
  // made under another name: a socket that is found always answers
  const made = path.join(folder, `${process.pid}-${randomBytes(4).toString("hex")}`);
  let socket = "";
  try {
    while (!socket) {
      const { next } = await look();
      if (Buffer.byteLength(next) > PATH_MAX) throw new Error(`${next} is too long for a socket`);
      if (!server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(made, resolve);
        });
        fs.chmodSync(made, 0o600);
      }
      try {
        fs.linkSync(made, next); // fails when another share took that number meanwhile
        socket = next;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        // What `look` doesn't take for a share's socket would be the next number for ever. Gone again: one more try.
        const there = fs.lstatSync(next, { throwIfNoEntry: false });
        if (there && !(there.isSocket() && there.uid === process.geteuid?.() && (there.mode & 0o077) === 0))
          throw new Error(`${next} is in the way of the share's socket: remove it`);
      }
    }
    for (const one of (await look(socket)).old) fs.rmSync(one, { force: true });
  } catch (e) {
    if (socket) fs.rmSync(socket, { force: true });
    server.close();
    throw e;
  } finally {
    fs.rmSync(made, { force: true });
  }
  return {
    socket,
    open(then) {
      to = then;
      hello.live = then.live;
    },
    end() {
      hello.live = undefined;
    },
    close() {
      fs.rmSync(socket, { force: true });
      server.close();
    },
  };
}
