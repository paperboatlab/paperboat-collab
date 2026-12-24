import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { ChangeSet } from "@codemirror/state";
import { Schema } from "prosemirror-model";
import { Transform } from "prosemirror-transform";
import { OrderedSession, type Batch } from "@paperboatlab/collab/core";
import { code, type Code, type CodeChange } from "@paperboatlab/collab/code";
import { RichTextSession } from "@paperboatlab/collab/rich-text";
import { applySteps } from "@paperboatlab/collab/rich-text/server";
import { DocumentSession, type LiveOptions } from "@paperboatlab/collab/session";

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
  get progress() {
    return this.live;
  }
}
class CodeEditor extends DocumentSession<Code, CodeChange> {
  constructor(options: LiveOptions) {
    super(options, source);
  }
  type(insert: string) {
    this.edit(this.state.editor.update({ changes: { from: 0, insert } }));
  }
  get progress() {
    return this.live;
  }
}

const target = { workspace: "workspace", document: "note" };
const ordered = (session: string) => new OrderedSession<unknown>({ ...target, session, limit: 1, allowed: () => true });

for (const Editor of [Rich, CodeEditor])
  for (const timing of ["older", "equal", "more typing", "restart", "replacement", "interval", "held"] as const)
    test(`${Editor.name} handles a delayed steps conflict after streamed edits: ${timing}`, async () => {
      let host = ordered("one"),
        disk = "red",
        text = disk,
        blocked = false;
      const jobs: (() => void)[] = [],
        drafts: string[] = [],
        requests: number[] = [],
        heads: string[] = [];
      let release!: () => void;
      const delay = new Promise<void>((done) => {
        release = done;
      });
      const snapshot = () => ({ session: host.id, epoch: host.epoch, version: host.version, text });
      function submit(window: string, request: Batch<unknown>) {
        return host.submit({ ...target, window, actor: window }, request, (steps) => {
          if (Editor === Rich) {
            const next = applySteps(doc(text), steps);
            assert.ok(next);
            text = next.textContent;
          } else
            for (const step of steps) text = source.write(source.apply(source.read(text), source.decode(step), "peer"));
          return true;
        });
      }
      const options: LiveOptions = {
        window: "a",
        path: target.document,
        text: disk,
        connected: () => true,
        later: (job) => jobs.push(job),
        async ask(route, body) {
          const ok = (body: Record<string, unknown>) => ({ status: 200, body });
          if (route === "join") return ok({ ...snapshot(), saved: disk === text });
          if (route === "keep") {
            drafts.push(String(body.text));
            return ok({ kept: true });
          }
          if (route === "save" || route === "leave") {
            if (route === "leave" && !body.flush) return ok({});
            if (blocked) return ok({ ...snapshot(), saved: false, why: "full" });
            disk = text;
            return ok({ ...snapshot(), saved: true });
          }
          assert.equal(route, "steps");
          requests.push(Number(body.version));
          const result = submit("a", body as Batch<unknown>);
          if (result.kind === "accepted") return ok({ version: result.version });
          assert.equal(result.kind, timing === "interval" ? "behind" : "resync");
          const reply = result.kind === "behind" ? result : { ...snapshot(), resync: true };
          await delay;
          return { status: 409, body: reply };
        },
      };
      const a = new Editor(options);
      const tick = async () => {
        await turn();
        for (const job of jobs.splice(0)) job();
        await turn();
      };
      function peer(insert: string) {
        const pos = text.length + 1;
        const step =
          Editor === Rich
            ? new Transform(doc(text)).insert(pos, schema.text(insert)).steps[0].toJSON()
            : ChangeSet.of({ from: text.length, insert }, text.length).toJSON();
        const result = submit("b", { ...snapshot(), steps: [step] });
        assert.equal(result.kind, "accepted");
        return { ...snapshot(), path: target.document, type: "live-steps", from: host.version, steps: [step] };
      }
      a.start();
      await tick();
      a.type("one ");
      await tick();
      assert.equal(a.progress.version, 1);
      const events = [peer(" two")];
      if (timing !== "interval") events.push(peer(" three"));
      if (timing === "replacement") {
        host.reset();
        disk = text = "replacement";
      }
      a.type("mine ");
      await tick();
      assert.deepEqual(requests, [0, 1]);
      if (timing !== "equal" && timing !== "replacement") events.push(peer(" last"));
      for (const event of events) a.event(event);
      if (timing === "more typing") {
        a.type("later ");
        disk = "one red";
        a.event({ ...events[0], type: "live-saved", version: 1 });
      }
      if (timing === "held") a.event({ ...events[0], type: "live-held", why: "full" });
      const draft = a.text,
        before = a.progress;
      assert.equal(before.version, 1 + events.length);
      assert.equal(a.pending, true);
      assert.equal(draft, `${timing === "more typing" ? "later " : ""}mine ${events.at(-1)?.text}`);
      const versions: number[] = [];
      a.watch(() => versions.push(a.progress.version));
      a.subscribe((s) => heads.push(s.head));
      release();
      await tick();
      if (timing === "replacement") {
        assert.deepEqual(drafts, [draft]);
        assert.equal(a.text, disk);
        assert.equal(a.progress.epoch, 2);
        assert.equal(a.progress.version, 0);
        return;
      }
      assert.equal(a.progress.version, before.version + before.unconfirmed.length);
      assert.equal(a.progress.written, before.written);
      assert.ok(versions.every((v) => v >= before.version));
      assert.deepEqual(requests, [0, 1, before.version]);
      assert.equal(a.pending, false);
      assert.equal(a.text, draft);
      assert.equal(text, draft);
      assert.deepEqual(drafts, []);
      assert.equal(a.status().head, timing === "held" ? "not saved" : "saving");
      assert.ok(!heads.includes("saved"));
      blocked = true;
      assert.deepEqual(await a.save(), { saved: false, why: "full" });
      assert.equal(a.status().head, "not saved");
      assert.notEqual(disk, draft);
      if (timing === "restart") {
        a.away();
        host = ordered("next");
        text = disk;
        a.again();
        await tick();
        assert.deepEqual(drafts, [draft]);
        assert.equal(a.text, disk);
        a.type("new ");
        await tick();
      }
      blocked = false;
      assert.equal((await a.save()).saved, true);
      assert.equal(disk, timing === "restart" ? "new red" : draft);
      assert.equal(a.progress.written, host.version);
      const reopened = new Editor({ ...options, window: "fresh", text: disk });
      reopened.start();
      await tick();
      assert.equal(reopened.text, disk);
      assert.equal(reopened.status().head, "saved");
    });

for (const Editor of [Rich, CodeEditor])
  test(`${Editor.name} tells a page that draws during a late join when the document is saved again`, async () => {
    const host = ordered("one"),
      heads: string[] = [];
    let answered: Promise<void> | undefined, answer!: () => void;
    const a = new Editor({
      window: "a",
      path: target.document,
      text: "red",
      connected: () => true,
      later: () => {},
      async ask(route) {
        if (route !== "join") return { status: 200, body: {} };
        await answered;
        return { status: 200, body: { session: host.id, epoch: host.epoch, version: 0, text: "red", saved: true } };
      },
    });
    a.subscribe((s) => heads.push(s.head));
    a.show();
    await turn();
    await a.part();
    assert.equal(heads.at(-1), "saved");
    heads.length = 0;
    answered = new Promise((done) => {
      answer = done;
    });
    a.show();
    await turn();
    assert.equal(a.status().head, "saving");
    answer();
    await turn();
    assert.equal(a.status().head, "saved");
    assert.deepEqual(heads, ["saving", "saved"]);
  });

for (const Editor of [Rich, CodeEditor])
  test(`${Editor.name} keeps an ACK that overtakes an in-flight join of the same session`, async () => {
    const jobs: (() => void)[] = [];
    let ack!: () => void,
      joined!: () => void,
      joins = 0;
    const steps = new Promise<void>((done) => {
      ack = done;
    });
    const joining = new Promise<void>((done) => {
      joined = done;
    });
    const a = new Editor({
      window: "a",
      path: target.document,
      text: "red",
      connected: () => true,
      later: (job) => jobs.push(job),
      async ask(route) {
        if (route === "join") {
          if (joins++) await joining;
          return { status: 200, body: { session: "one", epoch: 1, version: 0, text: "red", saved: true } };
        }
        assert.equal(route, "steps");
        await steps;
        return { status: 200, body: { version: 1 } };
      },
    });
    a.start();
    await turn();
    a.type("one ");
    for (const job of jobs.splice(0)) job();
    a.again();
    await turn();
    assert.equal(joins, 2);
    ack();
    await turn();
    assert.equal(a.progress.version, 1);
    joined();
    await turn();
    assert.equal(a.progress.version, 1);
    assert.equal(a.progress.written, 0);
    assert.equal(a.text, "one red");
    assert.equal(a.status().head, "saving");
  });

for (const Editor of [Rich, CodeEditor])
  for (const timing of ["leave", "failed leave", "restart", "saved notice", "newer reset", "stream", "join"] as const)
    test(`${Editor.name} requires write evidence after a missed reset: ${timing}`, async () => {
      const jobs: (() => void)[] = [],
        drafts: string[] = [],
        heads: string[] = [],
        flushes: unknown[] = [];
      let session = "one",
        epoch = 1,
        version = 0,
        text = "old",
        disk = text,
        blocked = timing === "failed leave";
      let release!: () => void;
      const delay = new Promise<void>((done) => {
        release = done;
      });
      const snapshot = () => ({ session, epoch, version, text });
      const options: LiveOptions = {
        window: "a",
        path: target.document,
        text,
        connected: () => true,
        later: (job) => jobs.push(job),
        async ask(route, body) {
          const ok = (body: Record<string, unknown>) => ({ status: 200, body });
          if (route === "join") return ok({ ...snapshot(), saved: disk === text });
          if (route === "steps") {
            assert.deepEqual([body.epoch, body.version], [1, 0]);
            const reply = { ...snapshot(), resync: true };
            await delay;
            return { status: 409, body: reply };
          }
          if (route === "keep") {
            drafts.push(String(body.text));
            return ok({ kept: true });
          }
          if (route === "leave") {
            flushes.push(body.flush);
            if (!body.flush) return ok({});
          } else assert.equal(route, "save");
          if (blocked) return ok({ ...snapshot(), saved: false, why: "full" });
          disk = text;
          return ok({ ...snapshot(), saved: true });
        },
      };
      const a = new Editor(options);
      a.start();
      await turn();
      const old = snapshot();
      epoch = 2;
      version = 1;
      disk = "replacement";
      text = "replacement peer";
      const stream = (type: string) => a.event({ ...snapshot(), type, path: target.document });
      const editing = timing !== "stream" && timing !== "join";
      if (editing) a.type("local ");
      a.subscribe((s) => heads.push(s.head));
      if (timing === "stream") stream("live-resync");
      else if (timing === "join") a.again();
      else {
        for (const job of jobs.splice(0)) job();
        await turn();
        if (timing === "newer reset") {
          epoch = 3;
          text = "newer peer";
          disk = "newer";
          stream("live-resync");
          await turn();
        }
        release();
      }
      await turn();
      assert.deepEqual(drafts, editing ? ["local old"] : []);
      assert.equal(a.text, text);
      assert.equal(a.progress.epoch, epoch);
      assert.equal(a.progress.version, 1);
      a.event({ ...old, type: "live-saved", path: target.document, version: 1 });
      assert.equal(a.progress.written, 0);
      assert.equal(a.status().head, "saving");
      assert.ok(!heads.includes("saved"));
      if (timing === "restart") {
        a.away();
        session = "two";
        epoch = 1;
        version = 0;
        text = disk;
        a.again();
        await turn();
        assert.deepEqual(drafts, ["local old", "replacement peer"]);
        assert.equal(a.text, disk);
      } else {
        if (timing === "saved notice") {
          disk = text;
          stream("live-saved");
        }
        await a.part();
        assert.deepEqual(flushes, [timing !== "saved notice"]);
        if (blocked) {
          assert.equal(disk, "replacement");
          assert.equal(a.status().head, "not saved");
          assert.equal(a.progress.written, 0);
          blocked = false;
          assert.equal((await a.save()).saved, true);
        }
        assert.equal(a.progress.written, 1);
      }
      assert.equal(disk, text);
      const fresh = new Editor({ ...options, window: "new", text: disk });
      fresh.start();
      await turn();
      assert.equal(fresh.text, disk);
      assert.equal(fresh.status().head, "saved");
    });

for (const Editor of [Rich, CodeEditor])
  for (const route of ["save", "leave"] as const)
    for (const fault of [
      "before",
      "during",
      "missing",
      "stale failure",
      "session",
      "epoch",
      "version",
      "delayed",
      "failure",
      "restart",
    ] as const)
      test(`${Editor.name} checks ${route} confirmation: ${fault}`, async () => {
        const jobs: (() => void)[] = [],
          recovery: string[] = [],
          stale: string[] = [],
          requests: Record<string, unknown>[] = [];
        let session = "one",
          epoch = 1,
          version = 0,
          disk = "red",
          text = disk,
          joins = 0;
        const position = () => ({ session, epoch, version });
        let release!: () => void;
        const delay = new Promise<void>((done) => {
          release = done;
        });
        function reset() {
          recovery.push(text);
          epoch++;
          version = 0;
          text = disk = "replacement";
        }
        const options: LiveOptions = {
          path: "note",
          window: "a",
          text,
          connected: () => true,
          later: (job) => jobs.push(job),
          async ask(name, body) {
            const ok = (body: Record<string, unknown>) => ({ status: 200, body });
            if (name === "join") {
              joins++;
              return ok({ ...position(), text, saved: text === disk });
            }
            if (name === "steps") {
              text = "draft red";
              return ok({ version: ++version });
            }
            if (name === "keep") {
              recovery.push(String(body.text));
              return ok({ kept: true });
            }
            if (name === "leave" && !body.flush) return ok({});
            requests.push(body);
            const observed = position();
            if (requests.length === 1) {
              if (fault === "during") reset();
              if (fault === "before" || fault === "during") return { status: 409, body: { join: true } };
              if (fault === "failure") return ok({ ...observed, saved: false, why: "full" });
              if (fault === "missing") return ok({ saved: true });
              if (fault === "stale failure") return ok({ ...observed, epoch: 0, saved: false, why: "stale" });
              if (fault === "restart") {
                session = "two";
                version = 0;
                text = disk;
                return { status: 409, body: { join: true } };
              }
              if (fault === "delayed") await delay;
              else return ok({ ...observed, [fault]: fault === "session" ? "different" : 0, saved: true });
            } else disk = text;
            return ok({ ...observed, saved: true });
          },
        };
        const a = new Editor(options);
        a.start();
        await turn();
        a.type("draft ");
        for (const job of jobs.splice(0)) job();
        await turn();
        assert.equal(a.pending, false);
        assert.equal(a.progress.version, 1);
        assert.equal(a.progress.written, 0);
        const expected = position();
        a.subscribe((s) => {
          if (s.head === "saved" && a.text !== disk) stale.push(a.text);
        });
        if (fault === "before") reset();
        const writing = route === "save" ? a.save() : a.part();
        if (fault === "delayed") {
          await turn();
          reset();
          a.event({ ...position(), text, path: "note", type: "live-resync" });
          release();
        }
        const result = await writing;
        await turn();
        if (route === "save") assert.equal(result?.saved, false);
        assert.deepEqual(stale, []);
        assert.equal(requests.length, 1);
        const { session: sent, epoch: generation, version: base } = requests[0];
        assert.deepEqual({ session: sent, epoch: generation, version: base }, expected);
        if (fault === "before" || fault === "during" || fault === "delayed" || fault === "restart") {
          assert.deepEqual(recovery, ["draft red"]);
          assert.equal(a.text, disk);
          assert.equal(a.progress.version, 0);
        } else {
          if (fault === "failure") assert.equal(a.status().head, "not saved");
          else assert.ok(joins >= 2);
          assert.equal(a.progress.written, 0);
          assert.equal(disk, "red");
          assert.equal((await a.save()).saved, true);
          assert.equal(disk, "draft red");
        }
        const fresh = new Editor({ ...options, window: "new", text: disk });
        fresh.start();
        await turn();
        assert.equal(fresh.status().head, "saved");
        assert.equal(fresh.text, disk);
      });

for (const Editor of [Rich, CodeEditor])
  for (const timing of [
    "retry",
    "failure",
    "success",
    "catch-up",
    "lost",
    "stream",
    "failure after successful catch-up",
    "second Save",
    "flushed leave",
    "lost leave",
  ] as const)
    test(`${Editor.name} preserves newer write evidence across a delayed ${timing}`, async () => {
      let version = 0,
        text = "red",
        disk = text,
        held = false,
        joins = 0,
        saves = 0,
        leaves = 0;
      const jobs: (() => void)[] = [];
      const position = () => ({ session: "one", epoch: 1, version });
      const step =
        Editor === Rich
          ? new Transform(doc("first red")).insert(10, schema.text(" two")).steps[0].toJSON()
          : ChangeSet.of({ from: 9, insert: " two" }, 9).toJSON();
      let release!: () => void, resume!: () => void;
      const old = new Promise<void>((done) => {
        release = done;
      });
      const catchingUp = new Promise<void>((done) => {
        resume = done;
      });
      const options: LiveOptions = {
        path: "note",
        window: "a",
        text,
        connected: () => true,
        later: (job) => jobs.push(job),
        async ask(route, body) {
          const ok = (body: Record<string, unknown>) => ({ status: 200, body });
          if (route === "join") {
            joins++;
            return ok({ ...position(), text, saved: text === disk, ...(held && { why: "new failure" }) });
          }
          if (route === "steps") {
            if ((body.steps as unknown[]).length) {
              text = "first red";
              return ok({ version: ++version });
            }
            if (timing === "catch-up") await catchingUp;
            return { status: 409, body: { version, steps: [{ by: "b", version, step }] } };
          }
          if (route === "leave") {
            leaves++;
            if (!body.flush) return ok({});
            disk = text;
            if (timing === "lost leave") throw new Error("offline");
            return ok({ ...position(), saved: true });
          }
          assert.equal(route, "save");
          if (++saves === 1) {
            const failed = [
              "retry",
              "failure after successful catch-up",
              "second Save",
              "flushed leave",
              "stream",
            ].includes(timing);
            if (!failed) disk = text;
            const receipt = { ...position(), saved: !failed, ...(failed && { why: "old failure" }) };
            await old;
            if (timing === "lost") throw new Error("offline");
            return ok(receipt);
          }
          disk = text;
          held = false;
          return ok({ ...position(), saved: true });
        },
      };
      const a = new Editor(options);
      a.start();
      await turn();
      a.type("first ");
      for (const job of jobs.splice(0)) job();
      await turn();
      assert.deepEqual([a.progress.version, a.progress.written], [1, 0]);
      if (timing === "lost leave") {
        await a.part();
        assert.equal(a.progress.written, 0);
        assert.equal(a.status().away, true);
        a.again();
        await turn();
        assert.equal(joins, 2);
      } else {
        const answer = a.save();
        await turn();
        if (timing === "second Save") assert.equal((await a.save()).saved, true);
        else if (timing === "flushed leave") await a.part();
        else {
          if (timing !== "retry") {
            version++;
            text += " two";
          }
          held = timing === "failure" || timing === "catch-up";
          if (timing === "stream") a.event({ ...position(), type: "live-steps", path: "note", from: 2, steps: [step] });
          else {
            if (!held) disk = text;
            a.away();
            a.again();
            await turn();
            assert.equal(joins, 2);
          }
        }
        release();
        const result = await answer;
        resume();
        await turn();
        assert.equal(result.why, held ? "new failure" : undefined);
        assert.equal(result.saved, version === 1);
      }
      assert.equal(a.text, text);
      assert.equal(a.status().away, false);
      assert.equal(a.status().why, held ? "new failure" : undefined);
      assert.equal(a.progress.written, disk === text ? version : 0);
      assert.equal(a.status().head, held ? "not saved" : disk === text ? "saved" : "saving");
      if (disk !== text) assert.equal((await a.save()).saved, true);
      await a.part();
      assert.equal(leaves, timing === "lost leave" ? 2 : 1);
      assert.equal(a.progress.written, version);
      assert.equal(disk, text);
      const fresh = new Editor({ ...options, window: "fresh", text: disk });
      fresh.start();
      await turn();
      assert.equal(fresh.status().head, "saved");
      assert.equal(fresh.text, disk);
    });

for (const Editor of [Rich, CodeEditor])
  for (const timing of [
    "held first",
    "both late",
    "both early",
    "lost notice",
    "duplicate",
    "unsequenced",
    "unsequenced new failure",
    "retry before failed receipt",
    "save before leave",
    "new failure",
    "replacement",
    "new session",
    "close",
  ] as const)
    test(`${Editor.name} reconciles a reader's flush across competing write notices: ${timing}`, async () => {
      let session = "one",
        epoch = 1,
        version = 0,
        sequence = 0,
        text = "red",
        disk = text,
        why: string | undefined;
      const position = () => ({ session, epoch, version });
      const newerFailure = timing.endsWith("new failure");
      const sequenced = !timing.startsWith("unsequenced");
      const joins = new Set<string>(),
        jobs: (() => void)[] = [],
        drafts: string[] = [],
        states: string[] = [];
      const notices: Record<string, unknown>[] = [];
      const steps: unknown[] = [];
      const notice = (type: string) =>
        notices.push({ ...position(), type, why, path: "note", ...(sequenced && { sequence }) });
      let release!: () => void;
      const wait = new Promise<void>((done) => {
        release = done;
      });
      const options: LiveOptions = {
        path: "note",
        window: "a",
        text,
        connected: () => true,
        later: (job) => jobs.push(job),
        async ask(route, body) {
          const ok = (body: Record<string, unknown>) => ({ status: 200, body });
          const id = String(body.window);
          if (route === "join") {
            joins.add(id);
            return ok({ ...position(), text, saved: disk === text, why, ...(sequenced && { sequence }) });
          }
          if (route === "keep") {
            drafts.push(String(body.text));
            return ok({ kept: true });
          }
          if (route === "steps") {
            const batch = body.steps as unknown[];
            if (!batch.length)
              return {
                status: 409,
                body: {
                  version,
                  steps: steps.map((step, i) => ({ version: i + 1, step, by: "a" })).slice(Number(body.version)),
                },
              };
            steps.push(...batch);
            text = writer.text;
            return ok({ version: ++version });
          }
          if (route === "save") {
            if (id === "b") {
              why = undefined;
              disk = text;
              sequence++;
              notice("live-saved");
              return ok({ ...position(), saved: true });
            }
            why = version === 1 ? "old failure" : "new failure";
            sequence++;
            notice("live-held");
            return ok({ ...position(), saved: false, why });
          }
          assert.equal(route, "leave");
          if (body.flush && timing === "retry before failed receipt") {
            const failed = { ...position(), saved: false, why };
            // The writer retries while the refused leave response is still in flight.
            disk = text;
            why = undefined;
            sequence++;
            notice("live-saved");
            await wait;
            return ok(failed);
          }
          joins.delete(id);
          if (!body.flush) {
            await wait;
            return ok({});
          }
          disk = text;
          why = undefined;
          sequence++;
          notice("live-saved");
          const receipt = { ...position(), saved: true };
          await wait;
          return ok(receipt);
        },
      };
      const writer = new Editor(options),
        reader = new Editor({ ...options, window: "b" });
      async function tick() {
        await turn();
        for (const job of jobs.splice(0)) job();
        await turn();
      }
      writer.start();
      reader.start();
      await tick();
      writer.type("one ");
      await tick();
      reader.event({ ...position(), type: "live-steps", path: "note", from: 1, steps: [...steps] });
      assert.deepEqual([reader.text, reader.progress.written, reader.pending], ["one red", 0, false]);
      reader.subscribe((s) => states.push(s.head));
      assert.equal((await writer.save()).saved, false);
      if (timing === "save before leave") assert.equal((await reader.save()).saved, true);
      const leaving = timing === "close" ? reader.close() : reader.part();
      await turn();
      assert.equal(disk, "one red");
      assert.equal(joins.has("b"), timing === "retry before failed receipt");
      const [held, saved] = notices;
      if (timing !== "both late") reader.event(held);
      if (timing === "both early" || timing === "retry before failed receipt") reader.event(saved);
      if (newerFailure) {
        writer.type("two ");
        await tick();
        assert.equal((await writer.save()).saved, false);
      }
      if (timing === "replacement" || timing === "new session") {
        if (timing === "replacement") epoch++;
        else session = "two";
        version = 0;
        text = disk = "replacement";
      }
      release();
      await leaving;
      if (timing === "both late" || timing === "duplicate") reader.event(held);
      if (timing !== "lost notice" && timing !== "both early") reader.event(saved);
      await tick();
      assert.equal(reader.text, text);
      if (newerFailure) {
        assert.equal(joins.has("b"), true);
        assert.equal(reader.status().why, "new failure");
        assert.ok(!states.includes("saved"));
        assert.deepEqual([reader.progress.written, reader.progress.version], [1, 2]);
        disk = text;
        why = undefined;
        reader.event({ ...position(), path: "note", type: "live-saved", sequence: ++sequence });
        await tick();
      }
      assert.equal(reader.status().head, "saved");
      assert.equal(reader.status().why, undefined);
      assert.equal(states.at(-1), "saved");
      assert.equal(joins.has("b"), false);
      assert.equal(reader.progress.written, version);
      assert.equal(reader.text, disk);
      if (timing === "close") {
        reader.show();
        await tick();
        assert.equal(joins.has("b"), false, "closed readers cannot rejoin");
      }
      const fresh = new Editor({ ...options, window: "c", text: disk });
      fresh.start();
      await tick();
      assert.equal(fresh.status().head, "saved");
      assert.equal(fresh.text, disk);
      assert.deepEqual(drafts, []);
    });
