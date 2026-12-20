import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { Schema } from "prosemirror-model";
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
        if (host.fail) return ok({ kept: false });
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
