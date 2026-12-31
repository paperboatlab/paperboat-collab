// A page opens its event stream again while it joins, types and keeps words. The host drops a window from its file when
// that window's stream ends or is replaced, which can be after it answered a join sent meanwhile. In every order of
// requests, answers and streams, each page ends in the file and at "saved".
import "./ownFolders.ts";
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { ChangeSet } from "@codemirror/state";
import { liveFile } from "@paperboatlab/collab/file";
import { serveLive } from "@paperboatlab/collab/serve";
import { type Answer, DocumentSession, type LiveRoute } from "@paperboatlab/collab/session";
import { fileText, formatted } from "@paperboatlab/collab/text";
import { WebSocketServer } from "ws";

const path = "notes.txt";

/** An event stream as the host writes to it, and what hasn't reached the page yet. */
class Stream {
  queue: Record<string, unknown>[] = [];
  private closed?: () => void;
  writeHead() {}
  write(chunk: string) {
    this.queue.push(chunk.startsWith("data: ") ? JSON.parse(chunk.slice(6)) : { type: "open" });
    return true;
  }
  end() {}
  on(_: "close", listener: () => void) {
    this.closed = listener;
  }
  /** The host hears that the connection ended. */
  close() {
    this.closed?.();
  }
}

function random(seed: number) {
  let a = seed;
  return (below: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) % below) | 0;
  };
}

async function run(t: TestContext, seed: number) {
  const roll = random(seed);
  let disk = "one\ntwo\nthree\n";
  /** The recovery copies, and each text the host wrote. */
  const kept: string[] = [],
    typed: string[] = [],
    /** Requests, answers and stream ends on their way, in no order among themselves. */
    wire: (() => void)[] = [],
    // Malachite's host takes a copy only under the session it has now
    strict = seed % 2 === 0;
  let current: unknown;
  const host = serveLive({
    workspace: "hub",
    may: () => true,
    open: (_, allowed, emit) =>
      liveFile({
        workspace: "hub",
        path,
        read: () => disk,
        write(next, unchanged) {
          unchanged();
          disk = next;
          // another program may replace it later, with nobody in the file
          kept.push(next);
        },
        keep: (copy) => kept.push(copy) > 0,
        allowed,
        emit,
      }),
    sockets: new WebSocketServer({ noServer: true }),
  });

  function page(name: string) {
    const id = crypto.randomUUID(),
      who = () => ({ session: name, name, color: 1 }),
      jobs: (() => void)[] = [];
    let stream: Stream | undefined,
      opening = false;
    const session = new DocumentSession(
      {
        path,
        window: id,
        text: disk,
        connected: () => true,
        later: (f) => jobs.push(f),
        ask: (route: LiveRoute, body) =>
          new Promise<Answer>((resolve, reject) => {
            const sent = JSON.parse(JSON.stringify(body));
            wire.push(() => {
              const window = host.window(id, who);
              const other = strict && route === "keep" && sent.session !== current;
              const answer = JSON.parse(
                JSON.stringify(
                  "refused" in window
                    ? window.refused
                    : other
                      ? { status: 409, body: { join: true } }
                      : window.post(route, sent),
                ),
              );
              if (route === "join" && answer.body?.session) current = answer.body.session;
              const lost = roll(20) === 0;
              wire.push(() => (lost || answer.body?.missingWindow ? reject(new Error("no answer")) : resolve(answer)));
            });
          }),
      },
      fileText,
    );
    function open() {
      const next = new Stream();
      host.events(next as unknown as ServerResponse, id, who);
      stream = next;
      opening = false;
    }
    wire.push(open);
    session.start();
    return {
      id,
      who,
      session,
      jobs,
      /** The next notice of the stream the page listens to. */
      hear() {
        const event = stream?.queue.shift();
        if (!event) return false;
        if (event.type === "open") session.again();
        else session.event(event);
        return true;
      },
      get hearing() {
        return !!stream?.queue.length;
      },
      reopen() {
        const old = stream;
        if (!old || opening) return;
        stream = undefined;
        opening = true;
        if (roll(2)) session.away();
        wire.push(() => old.close());
        wire.push(open);
      },
      /** What the page's own timer does while it hears the host and still says it doesn't. */
      retry() {
        if (stream && session.status().away) session.again();
      },
      type() {
        const word = `${name}${typed.length}.`;
        const doc = session.state.editor.doc,
          line = doc.line(1 + roll(doc.lines));
        typed.push(word);
        session.edit(formatted(ChangeSet.of({ from: line.to, insert: word }, doc.length), []));
      },
    };
  }

  const pages = [page("a"), page("b")];
  const step = (queue: (() => void)[]) => queue.splice(roll(queue.length), 1)[0]?.();
  for (let i = 0; i < 300; i++) {
    const p = pages[roll(2)],
      what = roll(21);
    if (what < 7) step(wire);
    else if (what < 10) p.hear();
    else if (what < 13) step(p.jobs);
    else if (what < 15) {
      if (p.session.status().joined) p.type();
    } else if (what === 15) p.reopen();
    else if (what === 16) t.mock.timers.tick(1000);
    else if (what === 17) p.retry();
    else if (what === 18 && roll(4) === 0) void p.session.part();
    else if (what === 19) p.session.show();
    // another program writes the file: a line more, or now and then another text altogether
    else if (roll(3) === 0) disk = roll(3) ? `${disk}more ${i}\n` : `new ${i}\n`;
    await turn();
  }
  // nothing new happens: what is on its way arrives, and every wait runs out
  for (const p of pages) p.session.show();
  for (let i = 0; i < 100; i++) {
    while (wire.length || pages.some((p) => p.hearing)) {
      step(wire);
      for (const p of pages) p.hear();
      await turn();
    }
    for (const p of pages) {
      p.retry();
      for (const job of p.jobs.splice(0)) job();
    }
    t.mock.timers.tick(1000);
    await turn();
  }
  for (const [i, p] of pages.entries()) {
    const window = host.window(p.id, p.who);
    const said = `seed ${seed}, page ${i}`;
    assert.equal("refused" in window ? undefined : window.path, path, `${said} is in the file`);
    assert.equal(p.session.status().head, "saved", said);
    assert.equal(p.session.text, disk, said);
  }
  // every word reached the file, or a copy
  for (const word of typed)
    assert.ok(
      [disk, ...kept].some((text) => text.includes(word)),
      `seed ${seed}: ${word}`,
    );
  host.close();
}

test("pages that open their streams again at any moment end in the file, saved", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  for (let seed = 1; seed <= 400; seed++) await run(t, seed);
});
