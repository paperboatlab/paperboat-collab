import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { Schema, Slice } from "prosemirror-model";
import { ReplaceStep } from "prosemirror-transform";
import { canvas } from "@paperboatlab/collab/canvas";
import { code } from "@paperboatlab/collab/code";
import { RichTextSession, undo } from "@paperboatlab/collab/rich-text";
import { compose, DocumentSession, type LiveOptions } from "@paperboatlab/collab/session";

const schema = new Schema({ nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*" }, text: {} } });
const graph = JSON.stringify({ nodes: [{ id: "a", x: 0, y: 0, name: "red" }], edges: [] });
const source = code();
const parts = compose({ source, canvas });
const rename = (name: string) => ({ op: { kind: "rename", id: "a", name } }) as const;

function rich(options: LiveOptions) {
  const client = new RichTextSession(options, {
    snapshot: ({ text }) => schema.node("doc", null, schema.node("paragraph", null, schema.text(text))),
    serialize: (doc) => doc.textContent,
  });
  return { client, type: (insert: string) => client.apply(client.state.tr.insertText(insert, 1)) };
}
const editors = {
  rich,
  code(options: LiveOptions) {
    const client = new DocumentSession(options, source);
    return {
      client,
      type: (insert: string) => client.edit(client.state.editor.update({ changes: { from: 0, insert } })),
    };
  },
  canvas(options: LiveOptions) {
    const client = new DocumentSession({ ...options, text: graph }, canvas);
    return { client, type: (name: string) => client.edit(rename(name)) };
  },
  composed(options: LiveOptions) {
    const client = new DocumentSession(
      { ...options, text: JSON.stringify({ source: options.text, canvas: graph }) },
      parts,
    );
    return {
      client,
      type(insert: string) {
        client.edit({ part: "source", change: client.state.source.editor.update({ changes: { from: 0, insert } }) });
        client.edit({ part: "canvas", change: rename(insert) });
      },
    };
  },
};

type Editor = ReturnType<(typeof editors)[keyof typeof editors]>;
function fixture<E extends Editor>(editor: (options: LiveOptions) => E) {
  const jobs: (() => void)[] = [],
    routes: string[] = [],
    versions: string[] = [];
  const host = {
    session: "one",
    disk: "",
    version: 0,
    fail: true,
    delay: Promise.resolve(),
    loseLeave: false,
    loseAck: false,
  };
  let receipt: Record<string, unknown> | undefined;
  const page = editor({
    path: "note",
    window: "window",
    text: "red",
    connected: () => true,
    later: (f) => jobs.push(f),
    async ask(route, body) {
      routes.push(route);
      const ok = (body: Record<string, unknown>) => ({ status: 200, body });
      if (route === "join")
        return ok({
          session: host.session,
          epoch: 1,
          version: host.version,
          text: host.disk,
          saved: true,
          sequence: 0,
          receipt,
        });
      if (route === "steps") {
        const count = (body.steps as unknown[]).length;
        if (count === 0 && body.version !== host.version) {
          return {
            status: 409,
            body: {
              resync: true,
              session: host.session,
              epoch: 1,
              version: host.version,
              text: host.disk,
              saved: true,
            },
          };
        }
        host.version += count;
        if (host.loseAck) {
          host.loseAck = false;
          receipt = { session: body.session, batch: body.batch, epoch: body.epoch, version: body.version, count };
          throw new Error("offline");
        }
        return ok({ version: host.version });
      }
      if (route === "keep") {
        assert.equal(body.version, undefined, "a previous session has no position in the new log");
        await host.delay;
        // nor of one it no longer has
        if (host.fail || body.session !== host.session) return ok({ kept: false });
        versions.push(String(body.text));
        return ok({ kept: true });
      }
      if (route === "leave" && host.loseLeave) throw new Error("offline");
      if (host.fail) return ok({ session: host.session, epoch: 1, version: host.version, saved: false, why: "full" });
      host.disk = page.client.text;
      return ok({ session: host.session, epoch: 1, version: host.version, saved: true });
    },
  });
  host.disk = page.client.text;
  page.client.start();
  return {
    ...page,
    host,
    routes,
    versions,
    async tick() {
      await turn();
      for (const job of jobs.splice(0)) job();
      await turn();
    },
    restart() {
      page.client.away();
      host.session = "two";
      host.version = 0;
      page.client.again();
    },
  };
}

for (const [name, editor] of Object.entries(editors)) {
  test(`${name} protects an acknowledged draft before replacing it after a failed write`, async () => {
    const { client, host, routes, versions, type, tick, restart } = fixture<Editor>(editor);
    await tick();
    type("owner35;");
    await tick();
    const draft = client.text;
    assert.notEqual(draft, host.disk);
    assert.equal(client.pending, false);
    assert.deepEqual(await client.save(), { saved: false, why: "full" });
    const heads: string[] = [];
    client.subscribe((s) => heads.push(s.head));
    client.watch(() => heads.push(client.status().head));
    restart();
    await tick();
    assert.equal(client.text, host.disk);
    assert.equal(client.status().head, "not saved");
    assert.equal(client.pending, true);
    assert.equal((await client.save()).saved, false);
    await client.part();
    assert.ok(!routes.includes("leave"));
    assert.ok(!heads.includes("saved"));
    assert.deepEqual(versions, []);
    host.fail = false;
    await tick();
    assert.deepEqual(versions, [draft]);
    assert.equal(client.pending, false);
    assert.equal(client.status().head, "saved");
    assert.equal(routes.at(-1), "leave");
    assert.equal(routes.filter((r) => r === "steps").length, 1);
  });
}

test("a window told to join again while its join is on the way joins once more", async () => {
  // the server takes a window out of the document when its old stream ends, which can be after it answered this join
  let joins = 0,
    answer!: () => void;
  const first = new Promise<void>((done) => (answer = done));
  const page = rich({
    path: "note",
    window: "window",
    text: "red",
    connected: () => true,
    later: (f) => setImmediate(f),
    async ask() {
      if (++joins === 1) await first;
      return { status: 200, body: { session: "one", epoch: 1, version: 0, text: "red", saved: true, sequence: 0 } };
    },
  });
  page.client.start();
  await turn();
  page.client.again();
  page.client.again();
  await turn();
  assert.equal(joins, 1);
  answer();
  await turn();
  await turn();
  assert.equal(joins, 2);
  assert.equal(page.client.status().head, "saved");
});

test("a window told to join again while parked is in the document when it shows again", async () => {
  let joins = 0,
    answer!: () => void;
  const first = new Promise<void>((done) => (answer = done));
  const page = rich({
    path: "note",
    window: "window",
    text: "red",
    connected: () => true,
    later: (f) => setImmediate(f),
    async ask(route) {
      if (route === "join" && ++joins === 1) await first;
      return { status: 200, body: { session: "one", epoch: 1, version: 0, text: "red", saved: true, sequence: 0 } };
    },
  });
  page.client.start();
  await turn();
  void page.client.part();
  page.client.again();
  page.client.show();
  answer();
  for (let i = 0; i < 4; i++) await turn();
  assert.equal(joins, 2);
});

test("a window whose keep is refused because the host doesn't have it in the document joins again", async () => {
  // no new stream tells it: only the refusal does
  let session = "one",
    text = "red",
    inside = false,
    joins = 0;
  const kept: string[] = [],
    jobs: (() => void)[] = [];
  const page = rich({
    path: "note",
    window: "window",
    text,
    connected: () => true,
    later: (f) => jobs.push(f),
    async ask(route, body) {
      const ok = (body: Record<string, unknown>) => ({ status: 200, body });
      if (route === "join") {
        // the host takes the window out again after it answered the second join
        inside = ++joins !== 2;
        return ok({ session, epoch: 1, version: 0, text, saved: true, sequence: 0 });
      }
      if (route === "steps") throw new Error("offline");
      if (!inside) return { status: 409, body: { error: "the note is not open in this window" } };
      kept.push(String(body.text));
      return ok({ kept: true });
    },
  });
  const tick = async () => {
    await turn();
    for (const job of jobs.splice(0)) job();
    await turn();
  };
  page.client.start();
  await tick();
  page.type("draft ");
  await tick();
  // the host started again, on a file that another program wrote
  session = "two";
  text = "other";
  page.client.again();
  for (let i = 0; i < 4; i++) await tick();
  assert.deepEqual(kept, ["draft red"]);
  assert.equal(joins, 3);
  assert.equal(page.client.status().head, "saved");
});

test("a join answered while the document is being begun again leaves no save unheard", async () => {
  const host = { session: "one", epoch: 1, version: 0, text: "red", sequence: 0, saved: true };
  let kept!: () => void;
  const keeping = new Promise<void>((done) => (kept = done));
  const jobs: (() => void)[] = [];
  const page = rich({
    path: "note",
    window: "window",
    text: "red",
    connected: () => true,
    later: (f) => jobs.push(f),
    async ask(route) {
      const ok = (body: Record<string, unknown>) => ({ status: 200, body });
      if (route === "join") return ok({ ...host });
      if (route === "steps") return { status: 409, body: { ...host, resync: true } };
      await keeping;
      return ok({ kept: true });
    },
  });
  const tick = async () => {
    await turn();
    for (const job of jobs.splice(0)) job();
    await turn();
  };
  page.client.start();
  await tick();
  // another program writes the file; the page keeps its words before it takes that text
  Object.assign(host, { epoch: 2, text: "other" });
  page.type("draft ");
  await tick();
  // others write on, and the page joins again while it is still keeping them
  Object.assign(host, { version: 1, text: "other more", sequence: 3 });
  page.client.again();
  await tick();
  const at = { path: "note", session: "one", epoch: 2 };
  const step = { stepType: "replace", from: 6, to: 6, slice: { content: [{ type: "text", text: " more" }] } };
  page.client.event({ ...at, type: "live-steps", from: 1, version: 1, steps: [step] });
  page.client.event({ ...at, type: "live-saved", version: 1, sequence: 3 });
  kept();
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(page.client.text, "other more");
  assert.equal(page.client.status().head, "saved");
});

test("a matching written prefix keeps its pending tail and undo without a recovery copy", async () => {
  const { client, host, versions, type, tick, restart } = fixture(rich);
  await tick();
  type("A");
  await tick();
  host.disk = client.text;
  host.fail = false;
  type("B");
  restart();
  await tick();
  assert.deepEqual(await client.save(), { saved: true });
  assert.equal(host.disk, "BAred");
  assert.deepEqual(versions, []);
  assert.ok(undo(client.state, (tr) => client.apply(tr)));
  assert.equal(client.text, "red");
});

test("typing during a delayed recovery follows peer changes and stays undoable", async () => {
  const { client, host, routes, versions, type, tick, restart } = fixture(rich);
  await tick();
  type("owner35; ");
  await tick();
  let release!: () => void;
  host.delay = new Promise<void>((done) => (release = done));
  host.fail = false;
  restart();
  await tick();
  assert.equal(client.status().head, "not saved");
  assert.equal(routes.at(-1), "keep");
  const event = { path: "note", epoch: 1, version: 1, session: "two" };
  for (const type of ["live-saved", "live-held", "live-gone", "live-resync"])
    client.event({ ...event, type, session: "one", sequence: 10, text: "old" });
  const steps = client.state.tr.insertText(" peer", 4).steps.map((s) => s.toJSON());
  client.event({ ...event, type: "live-steps", from: 1, steps });
  host.version = 1;
  host.disk = "red peer";
  client.event({ ...event, type: "live-saved", sequence: 1 });
  assert.equal(client.status().head, "not saved");
  type("late ");
  await tick();
  assert.equal(routes.at(-1), "keep");
  assert.equal((await client.save()).saved, false);
  release();
  await tick();
  assert.deepEqual(versions, ["owner35; red"]);
  assert.deepEqual(await client.save(), { saved: true });
  assert.equal(host.disk, "late red peer");
  assert.ok(undo(client.state, (tr) => client.apply(tr)));
  assert.equal(client.text, "red peer");
});

test("a parked window rejoins after a lost flush and cannot close before recovery", async () => {
  const { client, host, routes, versions, type, tick, restart } = fixture(rich);
  await tick();
  type("draft ");
  await tick();
  host.loseLeave = true;
  await client.part();
  host.loseLeave = false;
  restart();
  await tick();
  await client.close();
  assert.equal(client.status().head, "not saved");
  assert.equal(routes.at(-1), "keep");
  host.fail = false;
  await tick();
  assert.deepEqual(versions, ["draft red"]);
  assert.equal(routes.at(-1), "leave");
});

test("a changed base protects the whole draft while replaying only the pending tail", async () => {
  const { client, host, versions, type, tick, restart } = fixture(rich);
  await tick();
  type("accepted ");
  await tick();
  type("offline ");
  host.fail = false;
  restart();
  await tick();
  assert.deepEqual(versions, ["offline accepted red"]);
  assert.deepEqual(await client.save(), { saved: true });
  assert.equal(host.disk, "offline red");
});

test("a receipt from a previous session proves acceptance without proving a write", async () => {
  const { client, host, routes, versions, type, tick, restart } = fixture(rich);
  await tick();
  host.loseAck = true;
  type("received ");
  await tick();
  assert.equal(client.status().head, "not sent");
  host.fail = false;
  restart();
  await tick();
  assert.deepEqual(versions, ["received red"]);
  assert.equal(client.text, "red");
  assert.equal(routes.filter((r) => r === "steps").length, 1);
});

test("head announcements detect missing saves and missed edits only in the current session", async () => {
  const { client, host, type, tick, routes } = fixture(rich);
  await tick();
  const head = { type: "live-head", path: "note", session: "one", epoch: 1, saved: true, version: 1, sequence: 1 };
  type("new ");
  client.event(head);
  assert.deepEqual(routes, ["join"]);
  await tick();
  assert.equal(client.presenceBase?.version, 1);
  assert.equal(client.status().head, "saving");
  host.disk = client.text;
  client.event({ ...head, session: "stale" });
  assert.equal(client.status().head, "saving");
  client.event(head);
  assert.equal(client.status().head, "saved");
  host.disk = "changed";
  host.version = 2;
  client.event({ ...head, version: 2, session: "stale" });
  await tick();
  assert.deepEqual(routes, ["join", "steps"]);
  client.event({ ...head, version: 2, sequence: 2 });
  await tick();
  assert.equal(client.text, host.disk);
  assert.equal(client.presenceBase?.version, 2);
  assert.equal(client.status().head, "saved");
  assert.equal(routes.filter((r) => r === "join").length, 2);
});

// julix#365: the host let the document go while the page was away, and the file was replaced meanwhile. A note's words
// find their place in the new text (rich-text); a script's and a diagram's have none there
const replaced = {
  code: "blue",
  canvas: graph.replace("red", "blue"),
  composed: JSON.stringify({ source: "blue", canvas: graph }),
};
for (const [name, text] of Object.entries(replaced)) {
  test(`${name} shows what was typed while away until it is a version, when a new session has another text`, async () => {
    const editor = editors[name as keyof typeof replaced] as (options: LiveOptions) => Editor;
    const { client, host, versions, type, tick } = fixture<Editor>(editor);
    await tick();
    client.away();
    type("owner35;");
    const draft = client.text;
    let answer!: () => void;
    host.delay = new Promise<void>((done) => (answer = done));
    host.session = "two";
    host.disk = text;
    client.again();
    await tick();
    assert.equal(client.text, draft, "shown while the version is on its way");
    assert.equal(client.status().head, "not saved");
    answer();
    await tick();
    assert.equal(client.text, draft, "shown while no version can be made");
    assert.equal(client.status().head, "not saved");
    assert.deepEqual(versions, []);
    host.fail = false;
    for (let i = 0; i < 3; i++) await tick();
    assert.equal(client.text, text);
    assert.equal(client.status().head, "saved");
    assert.equal(client.pending, false);
    assert.ok(versions.length);
    for (const version of versions) assert.equal(version, draft);
  });
}

test("a copy no version could be made of before a restart is asked for without its old place", async () => {
  const jobs: (() => void)[] = [],
    copies: Record<string, unknown>[] = [];
  const host = { session: "one", version: 0, text: "alpha\nbeta", room: false };
  const client = new RichTextSession(
    {
      path: "note",
      window: "window",
      text: host.text,
      connected: () => true,
      later: (f) => jobs.push(f),
      async ask(route, body) {
        if (route === "join") return { status: 200, body: { ...host, epoch: 1, saved: true } };
        if (route !== "keep") throw new Error("offline");
        if (body.session !== host.session) return { status: 409, body: { join: true } };
        copies.push(body);
        return { status: 200, body: { kept: host.room } };
      },
    },
    {
      snapshot: ({ text }) =>
        schema.node(
          "doc",
          null,
          text.split("\n").map((line) => schema.node("paragraph", null, schema.text(line))),
        ),
      serialize: (doc) => doc.textBetween(0, doc.content.size, "\n"),
    },
  );
  const tick = async () => {
    await turn();
    for (const job of jobs.splice(0)) job();
    await turn();
  };
  client.start();
  await turn();
  client.apply(client.state.tr.insertText("mine", 9));
  // somebody else deletes the paragraph that was typed in
  const steps = [new ReplaceStep(7, 13, Slice.empty).toJSON()];
  client.event({ type: "live-steps", path: "note", session: "one", epoch: 1, from: 1, version: 1, steps });
  await tick();
  assert.equal(copies.at(-1)?.version, 0, "in its own session it has a place");
  client.apply(client.state.tr.insertText("more", 3));
  await turn();
  client.away();
  Object.assign(host, { session: "two", text: "other" });
  copies.length = 0;
  client.again();
  for (let i = 0; i < 4; i++) await tick();
  assert.ok(copies.length > 1);
  assert.deepEqual(
    copies.filter((copy) => copy.version !== undefined),
    [],
  );
  host.room = true;
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(client.text, "other");
  for (const text of ["alpha\nbmineeta", "almorepha"]) assert.ok(copies.some((copy) => copy.text === text));
  assert.equal(client.pending, false);
});

for (const [name, editor] of Object.entries(editors)) {
  test(`${name} goes on under a document's new name: it asks for that one and hears that one`, async () => {
    const asked: unknown[] = [],
      jobs: (() => void)[] = [];
    let version = 0;
    const page = (editor as (options: LiveOptions) => Editor)({
      path: "old",
      window: "window",
      text: "red",
      connected: () => true,
      later: (f) => jobs.push(f),
      async ask(route, body) {
        asked.push(`${route} ${body.path}`);
        if (route === "join")
          return { status: 200, body: { session: "one", epoch: 1, version, text: page.client.text, saved: true } };
        version += (body.steps as unknown[]).length;
        return { status: 200, body: { version } };
      },
    });
    const tick = async () => {
      await turn();
      for (const job of jobs.splice(0)) job();
      await turn();
    };
    page.client.start();
    await tick();
    page.client.moved("new");
    assert.equal(page.client.path, "new");
    page.type("owner35;");
    await tick();
    assert.equal(page.client.pending, false);
    // joined again under the new name, for what may have been said of it while the names differed
    assert.deepEqual(asked, ["join old", "join new", "steps new"]);
    // the file's write, said of the old name, is not this document's any more; of the new one it is
    page.client.event({ type: "live-saved", path: "old", epoch: 1, version });
    assert.equal(page.client.status().head, "saving");
    page.client.event({ type: "live-saved", path: "new", epoch: 1, version });
    assert.equal(page.client.status().head, "saved");
  });
}
