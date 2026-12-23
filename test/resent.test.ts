// A browser sends a request again when the connection closes before an answer comes. The server has taken the first
// copy, and what it answers to the second says nothing about the first: the words stay in the document once.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { Schema } from "prosemirror-model";
import { code, type Code, type CodeChange } from "@paperboatlab/collab/code";
import { OrderedSession, Receipts } from "@paperboatlab/collab/core";
import { RichTextSession } from "@paperboatlab/collab/rich-text";
import { applySteps } from "@paperboatlab/collab/rich-text/server";
import { type Answer, DocumentSession, type LiveOptions } from "@paperboatlab/collab/session";

const schema = new Schema({ nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*" }, text: {} } });
const doc = (text: string) => schema.node("doc", null, schema.node("paragraph", null, schema.text(text)));
const source = code();

class Rich extends RichTextSession {
  constructor(options: LiveOptions) {
    super(options, { snapshot: ({ text }) => doc(text), serialize: (node) => node.textContent });
  }
  type(text: string) {
    this.apply(this.state.tr.insertText(text, 1));
  }
}
class CodeEditor extends DocumentSession<Code, CodeChange> {
  constructor(options: LiveOptions) {
    super(options, source);
  }
  type(insert: string) {
    this.edit(this.state.editor.update({ changes: { from: 0, insert } }));
  }
}

const note = { workspace: "workspace", document: "note" };
// what happens to the server between the two copies, and what it answers to the second
const cases = {
  "the window's stream is not open again": { answer: { status: 409, body: {} }, after: "stays" },
  "the server is writing its files": { answer: { status: 409, body: { busy: true } }, after: "stays" },
  "the window has sent too much": { answer: { status: 429, body: {} }, after: "stays" },
  "the note was let go and opened again": { answer: { status: 409, body: {} }, after: "reopens" },
  "the note was opened again and others typed": { answer: { status: 409, body: {} }, after: "reopens with more" },
  "the server started again": { answer: { status: 403, body: {} }, after: "restarts" },
  "the server started again, its session is new": { answer: { status: 409, body: { join: true } }, after: "restarts" },
  "the server started again and the file changed": {
    answer: { status: 409, body: { join: true } },
    after: "restarts with more",
  },
} satisfies Record<string, { answer: Answer; after: string }>;

for (const Editor of [Rich, CodeEditor])
  for (const [name, { answer, after }] of Object.entries(cases))
    test(`${Editor.name}: a batch sent twice is in the document once when ${name}`, async () => {
      const receipts = new Receipts();
      let sessions = 0,
        file = "red",
        twice = true;
      const open = () =>
        new OrderedSession<unknown>({ ...note, session: `${++sessions}`, receipts, allowed: () => true });
      let host = open();
      const jobs: (() => void)[] = [],
        versions: string[] = [];
      const scope = { ...note, actor: "a", window: "a" };
      const head = () => ({ session: host.id, epoch: host.epoch, version: host.version });
      const submit = (body: Record<string, unknown>): Answer => {
        if (body.session !== host.id) return { status: 409, body: { join: true } };
        const result = host.submit(scope, body as never, (steps) => {
          if (Editor === Rich) {
            const next = applySteps(doc(file), steps);
            assert.ok(next);
            file = next.textContent;
          } else
            for (const step of steps) file = source.write(source.apply(source.read(file), source.decode(step), "peer"));
          return true;
        });
        if (result.kind === "behind") return { status: 409, body: { version: result.version, steps: result.steps } };
        assert.ok(result.kind === "accepted" || result.kind === "duplicate" || result.kind === "current", result.kind);
        return { status: 200, body: { version: result.version } };
      };
      const client = new Editor({
        window: "a",
        path: note.document,
        text: file,
        connected: () => true,
        later: (job) => jobs.push(job),
        async ask(route, body) {
          const ok = (body: Record<string, unknown>) => ({ status: 200, body });
          if (route === "join")
            return ok({
              ...head(),
              text: file,
              saved: true,
              ...(body.receipt ? { receipt: host.receipt(scope) } : {}),
            });
          if (route === "keep") {
            versions.push(String(body.text));
            return ok({ kept: true });
          }
          if (route === "save") return ok({ ...head(), saved: true });
          if (route !== "steps") return ok({});
          const first = submit(body);
          if (!twice || !(body.steps as unknown[]).length) return first;
          twice = false;
          assert.equal(first.status, 200);
          if (after.startsWith("restarts")) receipts.clear();
          if (after.endsWith("with more")) file += " peer";
          if (after !== "stays") host = open();
          return answer;
        },
      });
      const settle = async () => {
        for (let i = 0; i < 8; i++) {
          await turn();
          for (const job of jobs.splice(0)) job();
        }
      };
      client.start();
      await settle();
      client.type("one ");
      await settle();
      const expected = after.endsWith("with more") ? "one red peer" : "one red";
      assert.deepEqual([client.text, file, client.pending], [expected, expected, false]);
      // A note that opens again with more in it than the window had: what the window had is a version as well.
      assert.deepEqual(versions, after.endsWith("with more") ? ["one red"] : []);
      client.type("two ");
      await settle();
      assert.deepEqual([client.text, file], [`two ${expected}`, `two ${expected}`]);
    });
