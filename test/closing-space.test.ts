// A server that starts again reads the note from its file, where a paragraph's closing spaces are written and not
// read back. A word typed after one stays a word of its own.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { type Node, Schema } from "prosemirror-model";
import { TextSelection } from "prosemirror-state";
import { RichTextSession, undo } from "@paperboatlab/collab/rich-text";
import { applySteps } from "@paperboatlab/collab/rich-text/server";

const schema = new Schema({ nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*" }, text: {} } });
/** As a Markdown file is read: a paragraph's closing spaces are no part of it. */
const read = (file: string) =>
  schema.node(
    "doc",
    null,
    file.split("\n\n").map((line) => {
      const text = line.trimEnd();
      return schema.node("paragraph", null, text ? schema.text(text) : []);
    }),
  );
const write = (doc: Node) => doc.content.content.map((p) => p.textContent).join("\n\n");

/** A server for one note, which can start again, and a window on it. */
async function fixture(note: string) {
  const jobs: (() => void)[] = [],
    versions: string[] = [],
    server = { session: "one", doc: read(note), version: 0, file: note, unreachable: false };
  const client = new RichTextSession(
    {
      path: "note",
      window: "window",
      text: note,
      connected: () => true,
      later: (f) => jobs.push(f),
      async ask(route, body) {
        const ok = (body: Record<string, unknown>) => ({ status: 200, body });
        const head = () => ({ session: server.session, epoch: 1, version: server.version });
        const whole = () => ({ ...head(), text: write(server.doc), doc: server.doc.toJSON(), saved: false });
        if (route === "join") return ok({ ...whole(), sequence: 0 });
        if (route === "keep") {
          versions.push(String(body.text));
          return ok({ kept: true });
        }
        if (route === "steps") {
          if (server.unreachable) throw new Error("offline");
          if (body.version !== server.version) return { status: 409, body: { resync: true, ...whole() } };
          const steps = body.steps as unknown[];
          const next = applySteps(server.doc, steps);
          assert.ok(next);
          server.doc = next;
          server.version += steps.length;
          return ok({ version: server.version });
        }
        server.file = write(server.doc);
        return ok({ ...head(), saved: true });
      },
    },
    {
      snapshot: ({ text, doc }) => (doc ? schema.nodeFromJSON(doc) : read(text)),
      serialize: write,
    },
  );
  const tick = async () => {
    for (let i = 0; i < 5; i++) {
      await turn();
      for (const job of jobs.splice(0)) job();
    }
  };
  client.start();
  await tick();
  return {
    client,
    server,
    versions,
    tick,
    /** `keys` typed one by one where `after` ends. */
    type(keys: string, after: string) {
      let at = -1;
      client.state.doc.descendants((n, pos) => {
        const i = n.text?.indexOf(after) ?? -1;
        if (i >= 0) at = pos + i + after.length;
      });
      assert.ok(at >= 0, `${after} is in ${JSON.stringify(client.text)}`);
      client.apply(client.state.tr.setSelection(TextSelection.create(client.state.doc, at)));
      for (const key of keys) client.apply(client.state.tr.insertText(key));
    },
    /** The server stops; `file` is what it reads when it starts. */
    restart(file = server.file) {
      client.away();
      server.session = "two";
      server.file = file;
      server.doc = read(file);
      server.version = 0;
      server.unreachable = false;
    },
    async rejoin() {
      client.again();
      await tick();
      await client.save();
      await tick();
    },
  };
}

test("a word typed after a restart stays apart from the word before", async () => {
  const w = await fixture("gamma");
  w.type(" a; ", "gamma");
  await w.tick();
  await w.client.save();
  assert.equal(w.server.file, "gamma a; ");
  w.restart();
  w.type("b; c;", "a; ");
  await w.rejoin();
  assert.deepEqual([w.client.text, w.server.file, w.versions], ["gamma a; b; c;", "gamma a; b; c;", []]);
  // what was typed here can still be taken back, and leaves the rest as it was
  while (undo(w.client.state, (tr) => w.client.apply(tr)));
  assert.match(w.client.text, /^gamma ?$/);
});

test("a word typed after a restart stays apart when another place was typed in first", async () => {
  const w = await fixture("alpha\n\ngamma");
  w.type(" a; ", "gamma");
  await w.tick();
  await w.client.save();
  w.restart();
  w.type(" first", "alpha");
  w.type("b;", "a; ");
  await w.rejoin();
  const note = "alpha first\n\ngamma a; b;";
  assert.deepEqual([w.client.text, w.server.file, w.versions], [note, note, []]);
  // one Ctrl Z takes back the last word typed, and no more
  assert.ok(undo(w.client.state, (tr) => w.client.apply(tr)));
  assert.match(w.client.text, /^alpha first\n\ngamma a; ?$/);
});

test("a space no server took comes back with the word typed after it, and what was uncertain is a version", async () => {
  const w = await fixture("alpha\n\nbeta\n\ngamma");
  w.type(" a;", "gamma");
  await w.tick();
  await w.client.save();
  w.server.unreachable = true;
  w.type(" ", "a;");
  await w.tick();
  w.restart("alpha peer\n\nbeta\n\ngamma a;");
  w.type("b;", "a; ");
  await w.rejoin();
  const note = "alpha peer\n\nbeta\n\ngamma a; b;";
  assert.deepEqual([w.client.text, w.server.file, w.versions], [note, note, ["alpha\n\nbeta\n\ngamma a; "]]);
});

// The server hasn't the steps to send (its log is shorter than what was missed), so the whole note comes.
for (const moved of [true, false])
  test(
    moved
      ? "a word that would now join a peer's is kept as a version whole, not cut after its first letter"
      : "a word typed on from one's own space stays behind it, whatever a peer put there",
    async () => {
      const w = await fixture("gamma");
      w.type(" a; ", "gamma");
      await w.tick();
      w.client.away();
      if (moved) w.type("", "gamma"); // the caret was somewhere else in between
      w.type("bee;", "a; ");
      w.server.doc = schema.node("doc", null, schema.node("paragraph", null, schema.text("gamma a; peer")));
      w.server.version += 1;
      await w.rejoin();
      const note = moved ? "gamma a; peer" : "gamma a; bee;peer";
      assert.deepEqual([w.client.text, w.server.file, w.versions], [note, note, moved ? ["gamma a; bee;"] : []]);
    },
  );
