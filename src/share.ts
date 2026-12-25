// The door between a running `paperboat share` and the host's own app servers on the same computer: a Unix socket in
// Paperboat's runtime folder that speaks HTTP. A file has one live copy, at the share. So the share opens the door
// (`openDoor`), and an app's server finds it by the folder it works in (`findShare`) and passes its page's live requests,
// event stream and WebSocket on (`passOn`, `passUpgrade`).
//
// Only the user who shares can open the socket, so nothing on it asks who is there: it is the host. An app without a
// share finds none and works as ever.
import { randomBytes } from "node:crypto";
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
  /** Which app has the live copy of which files, by their ending without its dot; `*`: every other text. */
  live: Record<string, string[]>;
};
export type RunningShare = ShareHello & { socket: string };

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
            resolve(said.version === 1 && typeof said.root === "string" && said.live ? said : undefined);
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

/** The sockets in the runtime folder that are this user's. */
function sockets(runtimeDir: string) {
  const folder = doors(runtimeDir);
  if (!ownAlone(folder, "isDirectory")) return [];
  return fs
    .readdirSync(folder)
    .filter((name) => name.endsWith(".sock"))
    .map((name) => path.join(folder, name))
    .filter((file) => ownAlone(file, "isSocket"));
}

/** The running share of the folder `root`, or undefined. Cheap enough to ask every two seconds while a file is open: it
 *  reads one small folder and asks what is in it. `runtimeDir`: Paperboat's runtime folder. */
export async function findShare(runtimeDir: string, root: string): Promise<RunningShare | undefined> {
  let real: string;
  let found: string[];
  try {
    real = fs.realpathSync(root);
    found = sockets(runtimeDir);
  } catch {
    return undefined;
  }
  for (const socket of found) {
    const said = await ask(socket);
    if (said !== "gone" && said?.root === real) return { ...said, socket };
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
    headers: pick(req.headers, ASKED),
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
  res.on("close", () => on.destroy());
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
  /** Nobody finds it any more, and who came through it is let go. */
  close(): void;
};

/** The share's side: a socket that answers `GET /` with what the share is for, and hands every other request, and each
 *  WebSocket, to the share. Open it when the share's servers answer. The sockets that killed shares left are removed.
 *  Throws `SharedAlready`, or an Error when that folder isn't this user's or its path is too long. */
export async function openDoor(o: {
  runtimeDir: string;
  hub: string;
  root: string;
  live: ShareHello["live"];
  request(req: IncomingMessage, res: ServerResponse): void;
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
}): Promise<Door> {
  const folder = doors(o.runtimeDir);
  const root = fs.realpathSync(o.root);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (!own(folder, "isDirectory")) throw new Error(`${folder} is not a folder of this user's`);
  fs.chmodSync(folder, 0o700);
  for (const socket of sockets(o.runtimeDir)) {
    const said = await ask(socket);
    if (said === "gone") fs.rmSync(socket, { force: true });
    else if (said?.root === root) throw new SharedAlready(`${root} is shared already`);
  }
  const name = path.join(folder, `${process.pid}-${randomBytes(4).toString("hex")}`);
  const socket = `${name}.sock`;
  if (Buffer.byteLength(socket) > PATH_MAX) throw new Error(`${socket} is too long for a socket`);
  const hello: ShareHello = { version: 1, hub: o.hub, root, live: o.live };
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/") return o.request(req, res);
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(hello));
  });
  const led = new Set<Duplex>();
  server.on("upgrade", (req, socket, head) => {
    led.add(socket);
    socket.on("close", () => led.delete(socket));
    o.upgrade(req, socket, head);
  });
  // made under another name: a socket that is found always answers
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(`${name}.new`, resolve);
  });
  fs.chmodSync(`${name}.new`, 0o600);
  fs.renameSync(`${name}.new`, socket);
  return {
    socket,
    close() {
      fs.rmSync(socket, { force: true });
      server.close();
      server.closeAllConnections();
      for (const one of led) one.destroy();
    },
  };
}
