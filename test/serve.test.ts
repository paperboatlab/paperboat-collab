import "./ownFolders.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ChangeSet } from "@codemirror/state";
import { liveFile } from "@paperboatlab/collab/file";
import { type Member, serveLive } from "@paperboatlab/collab/serve";
import { type Answer, DocumentSession, type LiveRoute } from "@paperboatlab/collab/session";
import { fileText } from "@paperboatlab/collab/text";
import { WebSocket, WebSocketServer } from "ws";

const file = "example.jl",
  renamed = "renamed.jl";
type Fields = Record<string, unknown>;

/** A folder with one file, served to whoever holds one of two sign-ins. */
async function host(t: TestContext, text: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "serve-"));
  const target = path.join(root, file);
  fs.writeFileSync(target, text);
  const kept: string[] = [];
  const signedIn = new Set<string>([crypto.randomUUID(), crypto.randomUUID()]);
  const cookies = [...signedIn];
  const member = (req: http.IncomingMessage): Member | undefined => {
    const session = req.headers.cookie;
    return session && signedIn.has(session) ? { session, name: "Test", color: 1 } : undefined;
  };
  const live = serveLive<Member>({
    workspace: root,
    may: (_who, asked) => [file, renamed, `box/${file}`, `crate/${file}`].includes(asked),
    open: (asked, allowed, emit) => {
      let at = path.join(root, asked);
      const document = liveFile({
        workspace: root,
        path: asked,
        read: () => fs.readFileSync(at, "utf8"),
        write(next, unchanged) {
          unchanged();
          fs.writeFileSync(at, next);
        },
        keep: (copy) => kept.push(copy) > 0,
        allowed,
        emit,
      });
      return {
        ...document,
        moved(to: string) {
          at = path.join(root, to);
          document.moved(to);
        },
      };
    },
    sockets: new WebSocketServer({ noServer: true }),
  });
  const asked = (req: http.IncomingMessage) => new URL(req.url ?? "/", "http://host");
  const server = http.createServer(async (req, res) => {
    const url = asked(req);
    if (!member(req)) return void res.writeHead(401).end("{}");
    if (url.pathname === "/events")
      return void live.events(res, url.searchParams.get("window") ?? "", () => member(req));
    let sent = "";
    for await (const chunk of req) sent += chunk;
    const body = JSON.parse(sent);
    const window = live.window(body.window, () => member(req));
    const answer = "refused" in window ? window.refused : window.post(url.pathname.slice(1) as LiveRoute, body);
    res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
  });
  server.on("upgrade", (req, socket, head) =>
    live.upgrade(req, socket, head, asked(req).searchParams.get("window") ?? "", member(req)),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const streams = new AbortController();
  t.after(() => {
    streams.abort();
    live.close();
    server.close();
    server.closeAllConnections();
    if (fs.existsSync(target)) fs.chmodSync(target, 0o644);
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A page of the person behind `cookie`, with its stream open and every notice on it read. */
  async function open(cookie: string) {
    const headers = { cookie };
    const window = crypto.randomUUID();
    const heard: Fields[] = [];
    let ended = false;
    const register = async () => {
      const response = await fetch(`${url}events?window=${window}`, { headers, signal: streams.signal });
      assert.equal(response.status, 200);
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      void (async () => {
        const decoder = new TextDecoder();
        for (let read = await reader.read(); !read.done; read = await reader.read())
          for (const line of decoder.decode(read.value).split("\n"))
            if (line.startsWith("data: ")) heard.push(JSON.parse(line.slice(6)));
        ended = true;
      })().catch(() => {});
      return reader;
    };
    let stream = await register();
    return {
      window,
      heard,
      get ended() {
        return ended;
      },
      async reconnect() {
        await stream.cancel();
        stream = await register();
      },
      async request(route: string, body: Fields = {}, as = window): Promise<Answer> {
        const response = await fetch(url + route, {
          method: "POST",
          headers,
          body: JSON.stringify({ path: file, ...body, window: as }),
        });
        return { status: response.status, body: (await response.json()) as Fields };
      },
      socket() {
        const socket = new WebSocket(`${url.replace("http", "ws")}socket?window=${window}`, { headers });
        t.after(() => socket.terminate());
        return socket;
      },
    };
  }
  /** The host renames a file or folder, on disk and in the live copies. */
  function rename(from = file, to = renamed) {
    fs.renameSync(path.join(root, from), path.join(root, to));
    live.moved(from, to);
  }
  /** The host puts a file or folder in the trash as `entry`, and brings it back as `to`. */
  function trash(entry: string, from = file) {
    fs.mkdirSync(path.join(root, ".trash", entry), { recursive: true });
    fs.renameSync(path.join(root, from), path.join(root, ".trash", entry, from));
    live.trashed(from, entry);
  }
  function restore(entry: string, from = file, to = from) {
    fs.renameSync(path.join(root, ".trash", entry, from), path.join(root, to));
    live.restored(entry, to);
  }
  /** The host deletes an entry of the trash for good. */
  function remove(entry: string) {
    fs.rmSync(path.join(root, ".trash", entry), { recursive: true, force: true });
    live.deleted(entry);
  }
  return { root, target, kept, cookies, signedIn, open, rename, trash, restore, remove };
}
async function until(done: () => boolean) {
  for (let i = 0; !done(); i++) {
    assert.ok(i < 500, "Timed out waiting");
    await delay(10);
  }
}

// The stream's notices are lost to this client: its rejoin is the only evidence it gets of the other's write while the
// reply to its own first Save is on the way.
for (const oldSuccess of [false, true])
  test(`a rejoin supersedes a delayed Save ${oldSuccess ? "success" : "failure"} with missed notices`, async (t) => {
    const hub = await host(t, "\ufeffa = 1\r\nb = 2");
    const { target } = hub;
    const [first, peer] = await Promise.all(hub.cookies.map(hub.open));
    const disk = () => fs.readFileSync(target, "utf8");
    const start = disk(),
      draft = start.replace("=", "==");
    const base = await peer.request("join");
    assert.equal(base.status, 200);
    const original = fileText.read(start).editor.doc;
    if (!oldSuccess) fs.chmodSync(target, 0o444);
    const accepted = await peer.request("steps", {
      ...base.body,
      steps: [ChangeSet.of({ from: original.toString().indexOf("="), insert: "=" }, original.length).toJSON()],
    });
    assert.equal(accepted.status, 200);
    const position = accepted.body as Fields;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let delayed: Answer | undefined;
    const leaves: Fields[] = [];
    const client = new DocumentSession(
      {
        window: first.window,
        path: file,
        text: "",
        connected: () => true,
        async ask(route, body) {
          const result = await first.request(route, body);
          if (route === "save" && !delayed) {
            delayed = result;
            await gate;
          }
          if (route === "leave") leaves.push(body);
          return result;
        },
      },
      fileText,
    );
    client.start();
    await until(() => client.status().joined && client.status().head === (oldSuccess ? "saved" : "not saved"));
    const pending = client.save();
    await until(() => !!delayed);
    assert.equal(delayed?.status, 200);
    assert.equal(delayed?.body?.saved, oldSuccess);
    for (const key of ["session", "epoch", "version"]) assert.equal(delayed?.body?.[key], position[key]);
    client.away();
    fs.chmodSync(target, oldSuccess ? 0o444 : 0o644);
    const current = oldSuccess
      ? await peer.request("steps", {
          ...position,
          steps: [ChangeSet.of({ from: 0, insert: "next" }, original.length + 1).toJSON()],
        })
      : await peer.request("save", position);
    assert.equal(current.status, 200);
    assert.equal(current.body?.session, position.session);
    assert.equal(current.body?.epoch, position.epoch);
    assert.equal(current.body?.version, Number(position.version) + Number(oldSuccess));
    await first.reconnect();
    client.again();
    const expected = oldSuccess ? "not saved" : "saved";
    await until(() => client.version === current.body?.version && client.status().head === expected);
    release();
    assert.equal((await pending).saved, !oldSuccess);
    assert.equal(client.status().head, expected);
    assert.equal(disk(), draft);
    const text = oldSuccess ? draft.replace(/^(\uFEFF?)/, "$1next") : draft;
    assert.equal(client.text, text);
    assert.ok(hub.kept.includes(text));
    await client.part();
    if (oldSuccess) {
      assert.equal(leaves.length, 0);
      assert.equal(client.status().head, "not saved");
      fs.chmodSync(target, 0o644);
      assert.equal((await client.save()).saved, true);
      await client.part();
    }
    assert.equal(leaves.length, 1);
    assert.equal(leaves[0].flush, false);
    assert.equal(client.status().head, "saved");
    assert.equal(disk(), text);
    const fresh = await hub.open(hub.cookies[0]);
    const reopened = await fresh.request("join");
    assert.equal(reopened.body?.saved, true);
    assert.equal(reopened.body?.text, text);
  });

test("a request from no open window asks the page to open its stream again", async (t) => {
  const hub = await host(t, "a = 1\n");
  const page = await hub.open(hub.cookies[0]);
  assert.equal((await page.request("here")).status, 409, "a window on no file");
  const unknown = await page.request("join", {}, crypto.randomUUID());
  assert.deepEqual([unknown.status, unknown.body], [409, { missingWindow: true }]);
});

test("who signs out is told, and their window closed; the file shows what another wrote", async (t) => {
  const hub = await host(t, "a = 1\nb = 2\n");
  const [first, peer] = await Promise.all(hub.cookies.map(hub.open));
  await first.request("join");
  await peer.request("join");
  fs.writeFileSync(hub.target, "a = 1\nb = 3\n");
  await until(() => peer.heard.some((e) => e.type === "live-steps"));
  hub.signedIn.delete(hub.cookies[0]);
  await until(() => first.ended);
  assert.equal(first.heard.at(-1)?.type, "revoked");
  assert.equal((await first.request("here")).status, 401);
  assert.equal(peer.ended, false);
});

test("a caret sent over one window's socket reaches the other on the file, with its owner's name", async (t) => {
  const hub = await host(t, "a = 1\n");
  const [first, peer] = await Promise.all(hub.cookies.map(hub.open));
  const joined = (await first.request("join")).body as Fields;
  await peer.request("join");
  const sender = first.socket(),
    receiver = peer.socket();
  const got: Fields[] = [];
  receiver.on("message", (data) => got.push(JSON.parse(String(data))));
  await Promise.all([sender, receiver].map((s) => new Promise((done) => s.once("open", done))));
  const { session, epoch, version } = joined;
  sender.send(
    JSON.stringify({
      type: "presence",
      body: { path: file, session, epoch, version, pointer: null, selection: { anchor: 0, head: 1 } },
    }),
  );
  await until(() => got.length > 0);
  const event = got[0].event as Fields;
  assert.equal(event.type, "live-presence");
  assert.equal(event.by, first.window);
  assert.equal(event.name, "Test");
});

test("a renamed file keeps its live copy: the same session, and what was typed goes into the new name", async (t) => {
  const hub = await host(t, "a = 1\n");
  const [first, peer] = await Promise.all(hub.cookies.map(hub.open));
  const disk = () => fs.readFileSync(path.join(hub.root, renamed), "utf8");
  const client = new DocumentSession(
    {
      window: first.window,
      path: file,
      text: "",
      connected: () => true,
      ask: (route, body) => first.request(route, body),
    },
    fileText,
  );
  client.start();
  await until(() => client.status().joined);
  const type = (words: string) =>
    client.edit(client.state.editor.update({ changes: { from: client.state.editor.doc.length, insert: words } }));
  type("b = 2\n");
  await until(() => !client.pending);
  const base = (await peer.request("join")).body as Fields;

  hub.rename();
  // sent before the window heard of the move: busy, not gone and not a new session
  const late = await peer.request("steps", { ...base, steps: [] });
  assert.deepEqual([late.status, late.body?.busy], [409, true]);
  const rejoined = await peer.request("join");
  assert.deepEqual([rejoined.status, rejoined.body?.busy], [409, true]);

  client.moved(renamed);
  type("c = 3\n");
  await until(() => !client.pending);
  assert.equal(disk(), "a = 1\nb = 2\nc = 3\n");
  assert.ok(!fs.existsSync(hub.target));
  const after = (await peer.request("join", { path: renamed })).body as Fields;
  assert.deepEqual([after.session, after.epoch, after.path], [base.session, base.epoch, renamed]);
});

test("a renamed folder takes the live copies of its files along", async (t) => {
  const hub = await host(t, "a = 1\n");
  const [first] = await Promise.all(hub.cookies.map(hub.open));
  fs.mkdirSync(path.join(hub.root, "box"));
  fs.writeFileSync(path.join(hub.root, "box", file), "b = 2\n");
  const base = (await first.request("join", { path: `box/${file}` })).body as Fields;
  hub.rename("box", "crate");
  const after = (await first.request("join", { path: `crate/${file}` })).body as Fields;
  assert.deepEqual([after.session, after.path], [base.session, `crate/${file}`]);
});

/** A page's session on `file`, with the notices of its stream read; `asked` counts what it sends. */
async function typing(t: TestContext, hub: Awaited<ReturnType<typeof host>>, deaf = false) {
  const page = await hub.open(hub.cookies[0]);
  const asked: string[] = [],
    unkept: string[] = [];
  const client = new DocumentSession(
    {
      window: page.window,
      path: file,
      text: "",
      connected: () => true,
      ask: (route, body) => {
        asked.push(route);
        return page.request(route, body);
      },
      unkept: (text) => unkept.push(text),
    },
    fileText,
  );
  let read = 0;
  const notices = setInterval(() => {
    while (!deaf && read < page.heard.length) client.event(page.heard[read++]);
  }, 10);
  t.after(() => {
    clearInterval(notices);
    void client.close(true);
  });
  client.start();
  await until(() => client.status().joined);
  return {
    page,
    client,
    asked,
    unkept,
    type: (words: string) =>
      client.edit(client.state.editor.update({ changes: { from: client.state.editor.doc.length, insert: words } })),
  };
}

// A page hears of its file's new name from the app, and of the words by its socket or stream: in either order.
for (const first of ["the words", "the new name"])
  test(`a window gets what was typed as its file was renamed, when it hears ${first} first`, async (t) => {
    const hub = await host(t, "a = 1\n");
    const writer = await typing(t, hub),
      reader = await typing(t, hub, true); // its notices are handed to it here
    const came = () => reader.page.heard.some((e) => e.type === "live-steps");
    const hear = () => {
      for (const e of reader.page.heard.splice(0)) reader.client.event(e);
    };
    if (first === "the words") {
      hub.rename();
      writer.client.moved(renamed);
    }
    writer.type("b = 2\n");
    await until(() => !writer.client.pending);
    await until(came);
    if (first === "the words") {
      hear();
      reader.client.moved(renamed);
    } else {
      hub.rename();
      writer.client.moved(renamed);
      reader.client.moved(renamed);
      hear();
    }
    await until(() => reader.client.text === "a = 1\nb = 2\n");
  });

test("a file in the trash keeps its live copy: nothing is written, its name is free, and it goes on where it is restored", async (t) => {
  const hub = await host(t, "a = 1\n");
  const [first, peer] = await Promise.all(hub.cookies.map(hub.open));
  const base = (await first.request("join")).body as Fields;
  const step = { ...base, steps: [ChangeSet.of({ from: 0, insert: "# one\n" }, 6).toJSON()] };
  hub.trash("t1");
  const busy = [409, { busy: true, trash: "t1" }];
  for (const route of ["join", "steps", "save"]) {
    const answer = await first.request(route, step);
    assert.deepEqual([answer.status, answer.body], busy, route);
  }
  assert.deepEqual((await first.request("keep", { ...step, text: "typed\n" })).body, { kept: true });
  assert.ok(hub.kept.includes("typed\n"));
  // somebody who opens the name waits for the file too, while there is none
  const late = await peer.request("join");
  assert.deepEqual([late.status, late.body], busy);
  // and another file of that name is another document
  fs.writeFileSync(hub.target, "other = 1\n");
  const third = await hub.open(hub.cookies[1]);
  const other = (await third.request("join")).body as Fields;
  assert.equal(other.text, "other = 1\n");
  assert.notEqual(other.session, base.session);
  assert.deepEqual((await first.request("steps", step)).body, busy[1]);

  hub.restore("t1", file, renamed);
  const back = (await first.request("join", { path: renamed })).body as Fields;
  assert.deepEqual([back.session, back.path], [base.session, renamed]);
  assert.equal((await first.request("steps", { ...step, path: renamed })).status, 200);
  assert.equal(fs.readFileSync(path.join(hub.root, renamed), "utf8"), "# one\na = 1\n");
  assert.equal(fs.readFileSync(hub.target, "utf8"), "other = 1\n");
  assert.equal(((await peer.request("join", { path: renamed })).body as Fields).session, base.session);
});

test("what is typed while a file is in the trash waits in the page, which asks seldom, and goes in once it is back", async (t) => {
  const hub = await host(t, "a = 1\n");
  const { client, asked, type } = await typing(t, hub);
  hub.trash("t1");
  type("b = 2\n");
  await until(() => client.status().trash === "t1");
  assert.equal(client.status().head, "not saved");
  assert.equal(client.status().away, false);
  const before = asked.length;
  await delay(1500);
  assert.ok(asked.length - before <= 2, `asked ${asked.length - before} times`);
  assert.deepEqual(await client.save(), { saved: false, trash: "t1" });
  // words with nowhere else to be keep the window on the file
  await client.part();
  assert.ok(client.pending);
  client.show();

  hub.restore("t1");
  await until(() => client.status().head === "saved");
  assert.equal(client.status().trash, undefined);
  assert.equal(fs.readFileSync(hub.target, "utf8"), "a = 1\nb = 2\n");
});

test("a page with nothing unsent leaves a trashed file, and may come back to it", async (t) => {
  const hub = await host(t, "a = 1\n");
  const { client, asked } = await typing(t, hub);
  hub.trash("t1");
  assert.deepEqual(await client.save(), { saved: false, trash: "t1" });
  await client.part();
  const left = asked.length;
  await delay(1500);
  assert.equal(asked.length, left, "nothing more is asked once it has left");
  client.show();
  await until(() => asked.length > left && client.status().trash === "t1");
  assert.equal(client.status().gone, false, "it is in the trash still, not gone");
  hub.restore("t1");
  await until(() => client.status().trash === undefined && client.status().head === "saved");
});

test("a write that was refused is made where the file is after a move, or once it is back from the trash", async (t) => {
  for (const way of ["moved", "restored"]) {
    const hub = await host(t, "a = 1\n");
    const { client, type } = await typing(t, hub);
    fs.chmodSync(hub.target, 0o444);
    type("b = 2\n");
    await until(() => client.status().head === "not saved");
    // kept as soon as the write failed: a copy set aside has nothing that only the host's memory holds
    assert.ok(hub.kept.includes("a = 1\nb = 2\n"), way);
    if (way === "restored") hub.trash("t1");
    const at = way === "moved" ? hub.target : path.join(hub.root, ".trash", "t1", file);
    fs.chmodSync(at, 0o644);
    if (way === "moved") hub.rename();
    else hub.restore("t1", file, renamed);
    client.moved(renamed);
    await until(() => client.status().head === "saved");
    assert.equal(fs.readFileSync(path.join(hub.root, renamed), "utf8"), "a = 1\nb = 2\n", way);
  }
});

test("a trashed folder takes the live copies of its files along, and gives them back", async (t) => {
  const hub = await host(t, "a = 1\n");
  const [first] = await Promise.all(hub.cookies.map(hub.open));
  fs.mkdirSync(path.join(hub.root, "box"));
  fs.writeFileSync(path.join(hub.root, "box", file), "b = 2\n");
  const base = (await first.request("join", { path: `box/${file}` })).body as Fields;
  hub.trash("t1", "box");
  assert.equal((await first.request("join", { path: `box/${file}` })).body?.trash, "t1");
  hub.restore("t1", "box", "crate");
  const after = (await first.request("join", { path: `crate/${file}` })).body as Fields;
  assert.deepEqual([after.session, after.path], [base.session, `crate/${file}`]);
});

test("a file deleted from the trash is gone for its pages, which keep what was typed for a download", async (t) => {
  for (const deaf of [false, true]) {
    const hub = await host(t, "a = 1\n");
    const { client, asked, unkept, type } = await typing(t, hub, deaf);
    hub.trash("t1");
    type("b = 2\n");
    await until(() => client.status().trash === "t1");
    hub.remove("t1");
    await until(() => client.status().gone);
    assert.equal(client.status().trash, undefined);
    assert.deepEqual(unkept, ["a = 1\nb = 2\n"], `notice ${deaf ? "lost" : "heard"}`);
    const left = asked.length;
    await delay(1500);
    assert.equal(asked.length, left, "it asks no more");
  }
});

test("a page with nothing unsent hears that a trashed file is gone, and has nothing to keep", async (t) => {
  const hub = await host(t, "a = 1\n");
  const { client, unkept } = await typing(t, hub);
  hub.trash("t1");
  hub.remove("t1");
  await until(() => client.status().gone);
  assert.deepEqual(unkept, []);
});
