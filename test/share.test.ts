// The door of a running share (share.ts): the host's app server finds it by the folder it works in and passes its page's
// requests, stream and WebSocket on. With real sockets in a runtime folder of the test's own.
import "./ownFolders.ts";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { findShare, openDoor, passOn, passUpgrade, SharedAlready } from "@paperboatlab/collab/share";
import { WebSocket, WebSocketServer } from "ws";

function folders(t: TestContext) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sh-")));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "hub");
  fs.mkdirSync(root);
  return { tmp, root, runtimeDir: tmp, shares: path.join(tmp, "shares") };
}
const live = { malachite: ["md"], julix: ["*"] };

/** A share of `root` that answers as an app would, and the host's app server in front of it. */
async function both(t: TestContext, at: ReturnType<typeof folders>) {
  const asked: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const sockets = new WebSocketServer({ noServer: true });
  const door = await openDoor({ ...at, hub: "h_furuta" });
  door.open({
    live,
    request: async (req, res) => {
      if (req.url?.includes("too-large")) return void res.writeHead(413).end("no");
      let body = "";
      for await (const some of req) body += some;
      asked.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (req.url?.includes("events")) {
        res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "a=b" });
        res.write("data: 1\n\n");
        res.on("close", () => asked.push({ method: "closed", headers: {}, body: "" }));
      } else res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ got: body.length }));
    },
    upgrade: (req, socket, head) => {
      asked.push({ method: "upgrade", url: req.url, headers: req.headers, body: "" });
      if (req.url?.includes("refused")) return void socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      sockets.handleUpgrade(req, socket, head, (ws) => {
        ws.send("welcome");
        ws.on("message", (words) => ws.send(`heard ${words}`));
      });
    },
  });
  const share = await findShare(at.runtimeDir, at.root);
  assert.ok(share);
  const app = http.createServer((req, res) => passOn(share, `/malachite${req.url}`, req, res));
  app.on("upgrade", (req, socket, head) => passUpgrade(share, `/malachite${req.url}`, req, socket, head));
  await new Promise<void>((ok) => app.listen(0, "127.0.0.1", ok));
  t.after(() => {
    door.close();
    for (const ws of sockets.clients) ws.terminate();
    app.closeAllConnections();
    app.close();
  });
  return { door, sockets, share, asked, url: `http://127.0.0.1:${(app.address() as AddressInfo).port}` };
}

test("an app finds the share of its own folder, also by a link to it, and no other", async (t) => {
  const at = folders(t);
  assert.equal(await findShare(at.runtimeDir, at.root), undefined);
  const { door } = await both(t, at);
  assert.deepEqual(await findShare(at.runtimeDir, at.root), {
    version: 1,
    hub: "h_furuta",
    root: at.root,
    live,
    socket: door.socket,
  });
  fs.symlinkSync(at.root, path.join(at.tmp, "link"));
  assert.equal((await findShare(at.runtimeDir, path.join(at.tmp, "link")))?.socket, door.socket);
  fs.mkdirSync(path.join(at.root, "sub"));
  for (const other of [path.join(at.root, "sub"), at.tmp, path.join(at.tmp, "none")])
    assert.equal(await findShare(at.runtimeDir, other), undefined);
  assert.equal(fs.statSync(at.shares).mode & 0o777, 0o700);
  assert.equal(fs.statSync(door.socket).mode & 0o777, 0o600);
  door.close();
  assert.deepEqual(fs.readdirSync(at.shares), []);
  assert.equal(await findShare(at.runtimeDir, at.root), undefined);
});

test("a request goes on with its body and its answer comes back, without a word on who asks", async (t) => {
  const { url, asked } = await both(t, folders(t));
  const res = await fetch(`${url}/api/live/steps?window=w1`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-paperboat-person-id": "someone", cookie: "k=v" },
    body: "x".repeat(200_000),
  });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { got: 200_000 });
  assert.equal(asked[0].method, "POST");
  assert.equal(asked[0].url, "/malachite/api/live/steps?window=w1");
  assert.equal(asked[0].headers["content-type"], "application/json");
  for (const name of ["x-paperboat-person-id", "cookie", "origin"]) assert.equal(asked[0].headers[name], undefined);
  // the share may answer before it has all of a request
  for (let i = 0; i < 10; i++) {
    const early = await fetch(`${url}/too-large`, { method: "POST", body: "x".repeat(3_000_000) });
    assert.deepEqual([early.status, await early.text()], [413, "no"]);
  }
});

test("a stream comes event by event, and ends on both sides when the page goes", async (t) => {
  const { url, asked } = await both(t, folders(t));
  const page = new AbortController();
  const res = await fetch(`${url}/events?window=w1`, { signal: page.signal });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  assert.equal(res.headers.get("set-cookie"), null);
  const { value } = (await res.body?.getReader().read()) ?? {};
  assert.equal(new TextDecoder().decode(value), "data: 1\n\n");
  page.abort();
  for (let i = 0; i < 100 && asked.at(-1)?.method !== "closed"; i++) await new Promise((ok) => setTimeout(ok, 20));
  assert.equal(asked.at(-1)?.method, "closed");
});

test("a WebSocket goes on both ways; one the share refuses is refused", async (t) => {
  const at = folders(t),
    { url, door, sockets } = await both(t, at);
  const ws = new WebSocket(`${url.replace("http", "ws")}/api/live/socket?window=w1`);
  const words: string[] = [];
  ws.on("message", (some) => words.push(String(some)));
  await once(ws, "open");
  ws.send("hello");
  while (words.length < 2) await once(ws, "message");
  assert.deepEqual(words, ["welcome", "heard hello"]);
  const no = new WebSocket(`${url.replace("http", "ws")}/refused`);
  const [e] = await once(no, "error");
  assert.match(String(e), /403/);
  // a share that ends can't be found any more, and has its folder and who came until it lets them go
  door.end();
  assert.equal(await findShare(at.runtimeDir, at.root), undefined);
  await assert.rejects(openDoor({ ...at, hub: "h" }), SharedAlready);
  ws.send("last");
  while (words.length < 3) await once(ws, "message");
  assert.equal(words[2], "heard last");
  for (const one of sockets.clients) one.terminate();
  await once(ws, "close");
});

test("a share that is killed: its page hears it, no app finds it, and the next share takes its place", async (t) => {
  const at = folders(t);
  const script = `
    import { openDoor } from ${JSON.stringify(import.meta.resolve("@paperboatlab/collab/share"))};
    const door = await openDoor({ runtimeDir: process.argv[1], hub: "h", root: process.argv[2] });
    door.open({ live: {}, request: (_, res) => void res.writeHead(200).write("one"), upgrade: () => {} });
    console.log("open");`;
  const killed = spawn(process.execPath, ["--input-type=module", "-e", script, at.runtimeDir, at.root]);
  t.after(() => killed.kill("SIGKILL"));
  await once(killed.stdout, "data");
  const share = await findShare(at.runtimeDir, at.root);
  assert.ok(share);
  const app = http.createServer((req, res) => passOn(share, "/x", req, res)).listen(0, "127.0.0.1");
  t.after(() => app.close());
  await once(app, "listening");
  const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const stream = await fetch(url);
  await assert.rejects(openDoor({ ...at, hub: "h" }), SharedAlready);

  killed.kill("SIGKILL");
  await assert.rejects(stream.text()); // cut off, not ended
  assert.equal((await fetch(url)).status, 503);
  assert.deepEqual(fs.readdirSync(at.shares), [path.basename(share.socket)]);
  assert.equal(await findShare(at.runtimeDir, at.root), undefined);
  // of several that start at once, one takes it
  const all = await Promise.allSettled(Array.from({ length: 8 }, () => openDoor({ ...at, hub: "h" })));
  const [door, ...more] = all.flatMap((one) => (one.status === "fulfilled" ? [one.value] : []));
  assert.equal(more.length, 0);
  for (const one of all) if (one.status === "rejected") assert.ok(one.reason instanceof SharedAlready);
  assert.deepEqual(fs.readdirSync(at.shares), [path.basename(door.socket)]);
  door.close();
});

test("a share has its folder from its first step, and no app finds it before it is ready", async (t) => {
  const at = folders(t);
  const door = await openDoor({ ...at, hub: "h" });
  t.after(() => door.close());
  await assert.rejects(openDoor({ ...at, hub: "h" }), SharedAlready);
  assert.equal(await findShare(at.runtimeDir, at.root), undefined);
  const early = http.get({ socketPath: door.socket, path: "/malachite/events", agent: false });
  const [res] = (await once(early, "response")) as [http.IncomingMessage];
  assert.equal(res.resume().statusCode, 503);
  const other = path.join(at.tmp, "other");
  fs.mkdirSync(other);
  (await openDoor({ ...at, hub: "o", root: other })).close(); // another folder is free
  door.open({ live, request: (_, answer) => void answer.end("here"), upgrade: () => {} });
  assert.equal((await findShare(at.runtimeDir, at.root))?.socket, door.socket);
});

test("what holds the name of a share's socket and is none is named, not tried for ever", async (t) => {
  const at = folders(t);
  const first = await openDoor({ ...at, hub: "h" });
  const taken = first.socket;
  first.close();
  const script = `
    import { openDoor } from ${JSON.stringify(import.meta.resolve("@paperboatlab/collab/share"))};
    const door = await openDoor({ runtimeDir: process.argv[1], hub: "h", root: process.argv[2] }).catch((e) => e);
    console.log(door.message ?? "open");
    process.exit();`;
  // in a process of its own: one that goes round for ever answers nothing
  const said = () =>
    spawnSync(process.execPath, ["--input-type=module", "-e", script, at.runtimeDir, at.root], {
      encoding: "utf8",
      timeout: 10_000,
      killSignal: "SIGKILL",
    }).stdout;
  const named = `${taken} is in the way of the share's socket: remove it\n`;
  fs.writeFileSync(taken, "left over");
  assert.equal(said(), named);
  fs.rmSync(taken);
  fs.mkdirSync(taken);
  assert.equal(said(), named);
  fs.rmdirSync(taken);
  // the socket of a share that others were let write to
  const door = await openDoor({ ...at, hub: "h" });
  t.after(() => door.close());
  fs.chmodSync(door.socket, 0o666);
  assert.equal(said(), named);
});

test("a folder or a socket that others can write is no share, and one that is a link neither", async (t) => {
  const at = folders(t);
  const { door } = await both(t, at);
  fs.chmodSync(door.socket, 0o666);
  assert.equal(await findShare(at.runtimeDir, at.root), undefined);
  fs.chmodSync(door.socket, 0o600);
  fs.chmodSync(at.shares, 0o755);
  assert.equal(await findShare(at.runtimeDir, at.root), undefined);
  fs.chmodSync(at.shares, 0o700);
  assert.ok(await findShare(at.runtimeDir, at.root));
  const other = path.join(at.tmp, "other");
  fs.mkdirSync(other);
  fs.symlinkSync(at.shares, path.join(other, "shares"));
  assert.equal(await findShare(other, at.root), undefined);
  await assert.rejects(openDoor({ runtimeDir: other, root: other, hub: "h" }), /is not a folder of this user's/);
});

const somebody = [
  ["sudo", "-n", "-u", "nobody"],
  ["podman", "unshare", "setpriv", "--reuid=33", "--clear-groups"],
].find(([c, ...rest]) => spawnSync(c, [...rest, "true"]).status === 0);
test("another user of the computer can't open the socket", {
  skip: !somebody && "neither sudo nor podman lets this be another user",
}, async (t) => {
  const at = folders(t);
  const { door, asked } = await both(t, at);
  fs.chmodSync(at.tmp, 0o755); // as /tmp is: the folder in it is what is closed
  const [c, ...rest] = [...(somebody ?? []), "curl", "-s", "--unix-socket", door.socket, "http://share/"];
  await assert.rejects(promisify(execFile)(c, rest), { code: 7 });
  assert.deepEqual(asked, []);
});
