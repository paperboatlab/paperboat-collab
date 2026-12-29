import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { history, redo, undo } from "@codemirror/commands";
import { ChangeSet, EditorState, type Transaction } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { type Connection, connect, fileTextHistory, followView, type Reach } from "@paperboatlab/collab/client";
import { type LiveFile, liveFile } from "@paperboatlab/collab/file";
import type { LiveRoute } from "@paperboatlab/collab/session";

const path = "Models/Pendulum.mo";

/** A host over a file in memory, and the browser's stream, routes and socket to it. */
function browser(t: TestContext, text: string) {
  const disk = { text, kept: [] as string[], full: false };
  // `actor`: who is signed in; a new sign-in is a new one
  // `slow`: what its answers wait for; `sent`: the routes asked, in order
  const server = {
    up: true,
    signedIn: true,
    actor: "first",
    host: undefined as unknown as LiveFile,
    asked: 0,
    sent: [] as string[],
    slow: undefined as Promise<void> | undefined,
  };
  const streams = new Map<string, Stream>();
  const restart = () => {
    server.host = liveFile({
      workspace: "hub",
      path,
      read: () => disk.text,
      write(next, unchanged) {
        unchanged();
        disk.text = next;
      },
      keep: (copy) => !disk.full && !!disk.kept.push(copy),
      allowed: () => true,
      emit(event, except) {
        for (const [id, stream] of streams) if (id !== except) stream.onmessage?.({ data: JSON.stringify(event) });
      },
    });
  };
  restart();
  class Stream {
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = 0;
    onmessage: ((e: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onopen: (() => void) | null = null;
    private readonly id: string;
    constructor(url: string) {
      const query = new URL(url, "http://host/").searchParams;
      this.id = query.get("window") as string;
      // the host refuses the stream to another than who is signed in
      const actor = query.get("actor");
      queueMicrotask(() => {
        if (server.up && server.signedIn && (actor === null || actor === server.actor)) {
          this.readyState = 1;
          streams.set(this.id, this);
          this.onopen?.();
        } else this.fail();
      });
    }
    fail() {
      this.readyState = 2;
      streams.delete(this.id);
      this.onerror?.();
    }
    close() {
      this.readyState = 2;
      streams.delete(this.id);
    }
  }
  // a socket that never opens: everything goes by the routes
  class Socket {
    readyState = 0;
    bufferedAmount = 0;
    addEventListener() {}
    removeEventListener() {}
    close() {}
    send() {}
  }
  const fetch = async (url: string, init: { body: string }) => {
    if (!server.up) throw new Error("offline");
    const answer = (status: number, body: unknown) => ({ status, ok: status < 300, json: async () => body });
    if (!server.signedIn) return answer(401, {});
    const body = JSON.parse(init.body);
    if (!streams.has(body.window)) return answer(409, { missingWindow: true });
    const scope = { workspace: "hub", document: path, actor: body.window, window: body.window };
    const reply = server.host.handle(scope, url.slice("live/".length) as LiveRoute, body);
    server.asked++;
    server.sent.push(url.slice("live/".length));
    await server.slow;
    return answer(reply.status, reply.body);
  };
  // Node has not all of a browser's globals, and what it has is put back
  const global = globalThis as unknown as Record<string, unknown>;
  const fakes = {
    EventSource: Stream,
    WebSocket: Socket,
    fetch,
    window: new EventTarget(),
    location: { href: "https://host/h/id/articula/" },
  };
  const before = Object.fromEntries(Object.keys(fakes).map((name) => [name, global[name]]));
  Object.assign(global, fakes);
  const pages: Connection[] = [];
  t.after(() => {
    for (const page of pages) page.close();
    Object.assign(global, before);
  });
  return {
    disk,
    server,
    restart,
    /** Closed before the globals are put back. */
    pages,
    drop: () => {
      for (const stream of [...streams.values()]) stream.fail();
    },
    say(event: object) {
      for (const stream of streams.values()) stream.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
    },
    /** The stream and the routes, for a page that brings its own way here. */
    reach: {
      events: (window: string, actor?: string) =>
        new Stream(`events?${new URLSearchParams({ ...(actor && { actor }), window })}`),
      post: (route: LiveRoute, body: Record<string, unknown>) => fetch(`live/${route}`, { body: JSON.stringify(body) }),
      socket: () => new Socket() as unknown as ReturnType<Reach["socket"]>,
    } satisfies Reach,
    async page(
      revoked: () => void = () => {},
      heard?: (event: Record<string, unknown>) => boolean | undefined,
      actor?: string,
    ) {
      const page = connect({ path, base: "live/", actor, revoked, event: heard });
      pages.push(page);
      await until(() => page.session.status().joined);
      return page;
    },
  };
}
async function until(done: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (done()) return;
    await delay(10);
  }
  assert.fail("nothing came of it");
}
/** What `followView` takes for a view. `touched`: where a touch has put the caret, while the editor hasn't heard of it.
 *  An update of the editor puts its own caret back on the screen. */
function shown(view: ReturnType<typeof editor>, screen: { touched?: number } = {}) {
  const dispatch = (spec: object) => {
    screen.touched = undefined;
    view.dispatch(view.state.update(spec));
  };
  return {
    get state() {
      return view.state;
    },
    dispatch,
    observer: {
      forceFlush() {
        if (screen.touched !== undefined) dispatch({ selection: { anchor: screen.touched } });
      },
    },
  } as unknown as EditorView;
}
/** An editor as a view has it, without one: its own history, and its transactions told to the listeners. */
function editor(page: Connection) {
  let state = EditorState.create({
    doc: page.session.state.editor.doc,
    extensions: [history(), fileTextHistory(page.session)],
  });
  const dispatch = (tr: Transaction) => {
    state = tr.state;
    for (const listener of state.facet(EditorView.updateListener))
      listener({ transactions: [tr], view } as unknown as ViewUpdate);
  };
  const view = {
    get state() {
      return state;
    },
    dispatch,
    change(from: number, to: number, insert: string) {
      dispatch(state.update({ changes: { from, to, insert }, userEvent: "input" }));
    },
  };
  return view;
}

test("two pages type into one file and both see it", async (t) => {
  const host = browser(t, "model A\nend A;\n"),
    a = await host.page(),
    b = await host.page();
  editor(a).change(8, 8, "  Real x;\n");
  await until(() => b.session.text === "model A\n  Real x;\nend A;\n");
  assert.equal(host.disk.text, b.session.text);
});

test("a page over plain http at another address, which has no crypto.randomUUID, joins and types", async (t) => {
  const host = browser(t, "model A\nend A;\n");
  const { randomUUID } = crypto;
  Object.defineProperty(crypto, "randomUUID", { configurable: true, value: undefined });
  t.after(() => Object.defineProperty(crypto, "randomUUID", { configurable: true, value: randomUUID }));
  const a = await host.page();
  // a host takes a window by an id of this form (serve.ts)
  assert.match(a.id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  editor(a).change(8, 8, "  Real x;\n");
  await until(() => host.disk.text === "model A\n  Real x;\nend A;\n");
});

test("a page whose own server passes the live routes on brings its own stream, routes and socket", async (t) => {
  const host = browser(t, "model A\nend A;\n"),
    used: string[] = [];
  const reach: Reach = {
    events(window, actor) {
      used.push("events");
      return host.reach.events(window, actor);
    },
    post(route, body) {
      used.push(route);
      return host.reach.post(route, body);
    },
    socket() {
      used.push("socket");
      return host.reach.socket();
    },
  };
  // nothing is asked beside the page
  const global = globalThis as unknown as Record<string, unknown>;
  global.EventSource = global.WebSocket = global.fetch = undefined;
  const page = connect({ path, reach, revoked: () => {} });
  host.pages.push(page);
  await until(() => page.session.status().joined);
  editor(page).change(8, 8, "  Real x;\n");
  await until(() => host.disk.text === "model A\n  Real x;\nend A;\n");
  assert.deepEqual([...new Set(used)].sort(), ["events", "join", "socket", "steps"]);
});

test("a view follows a session of a page's own", () => {
  let state = EditorState.create({ doc: "one\n" });
  const view = {
    get state() {
      return state;
    },
    dispatch(spec: object) {
      state = state.update(spec).state;
    },
  } as unknown as EditorView;
  const told = new Set<() => void>();
  const session = {
    view: undefined as (() => EditorView | null) | undefined,
    state: { delta: null as ChangeSet | null, editor: { doc: state.doc } },
    watch(listener: () => void) {
      told.add(listener);
      return () => void told.delete(listener);
    },
  };
  let resets = 0;
  const off = followView(
    session,
    () => view,
    () => resets++,
  );
  assert.equal(session.view?.(), view);
  const delta = ChangeSet.of({ from: 4, insert: "two\n" }, 4);
  session.state = { delta, editor: { doc: delta.apply(state.doc) } };
  for (const listener of told) listener();
  assert.equal(state.doc.toString(), "one\ntwo\n");
  assert.equal(resets, 0);
  off();
  assert.deepEqual([session.view, told.size], [undefined, 0]);
});

test("what another types reaches an open view, outside its undo history", async (t) => {
  const host = browser(t, "model A\nend A;\n"),
    a = await host.page(),
    b = await host.page(),
    view = editor(b);
  let resets = 0;
  t.after(
    followView(
      b.session,
      () => shown(view),
      () => resets++,
    ),
  );
  editor(a).change(8, 8, "  Real x;\n");
  await until(() => view.state.doc.toString() === "model A\n  Real x;\nend A;\n");
  assert.equal(undo({ state: view.state, dispatch: view.dispatch }), false);
  assert.equal(resets, 0);
});

const MB = 1 << 20,
  line = `${"x".repeat(63)}\n`,
  large = "x".repeat(8 * MB);
for (const [what, words, why] of [
  [
    "a character that no file holds",
    "a\0b\n",
    "it has a character that a text file can't hold. A copy without it is kept.",
  ],
  ["more than a file may have", large, "it would be larger than 8 MB. A copy is kept."],
])
  test(`${what} goes into a copy: the rest that was typed is saved, and an undo doesn't bring it back`, async (t) => {
    const host = browser(t, "model A\nend A;\n"),
      ada = await host.page(),
      bob = await host.page(),
      mine = editor(ada);
    t.after(
      followView(
        ada.session,
        () => shown(mine),
        () => assert.fail("the view was made again"),
      ),
    );
    mine.change(8, 8, "  Real before;\n");
    mine.change(23, 23, words);
    mine.change(23 + words.length, 23 + words.length, "  Real after;\n");
    editor(bob).change(0, 0, "// theirs\n");
    const { doc } = mine.state;
    const saved = "// theirs\nmodel A\n  Real before;\n  Real after;\nend A;\n";
    await until(() => host.disk.text === saved && ada.session.status().head === "saved");
    assert.equal(ada.session.status().why, `What you typed can't be saved in this file: ${why}`);
    assert.deepEqual(
      host.disk.kept.map((copy) => copy.replace("// theirs\n", "")),
      [doc.toString().replace("\0", "")],
    );
    assert.equal(ada.recovery.size, 0);
    assert.equal(mine.state.doc.toString(), saved);
    assert.equal(bob.session.text, saved);
    assert.equal(bob.session.status().why, undefined);
    while (undo(mine)) assert.ok(mine.state.doc.length <= saved.length);
    assert.equal(mine.state.doc.toString(), "// theirs\nmodel A\nend A;\n");
    while (redo(mine));
    assert.equal(mine.state.doc.toString(), saved);
    await until(() => host.disk.text === saved && ada.session.status().head === "saved");
    assert.equal(host.disk.kept.length, 1);
  });

for (const undone of [false, true])
  test(`what a file can't hold leaves the text it was put over, once${undone ? ", also when that was undone meanwhile" : ""}`, async (t) => {
    const saved = "model A\r\n  Real x;\r\nend A;\n",
      host = browser(t, saved),
      ada = await host.page(),
      mine = editor(ada);
    t.after(
      followView(
        ada.session,
        () => shown(mine),
        () => assert.fail("the view was made again"),
      ),
    );
    let answer = () => {};
    host.server.slow = new Promise((done) => {
      answer = done;
    });
    host.server.asked = 0;
    mine.change(0, 0, "// ");
    mine.change(9, 20, "a\0b"); // "A" and the line below it
    await until(() => host.server.asked === 1); // the first of the two is on its way
    if (undone) undo(mine);
    else mine.change(12, 12, " and on");
    answer();
    await until(() => ada.session.status().head === "saved" && host.disk.kept.length === 1);
    assert.equal(host.disk.text, undone ? `// ${saved}` : `// ${saved.replace("x;", "x; and on")}`);
    assert.equal(ada.session.text, host.disk.text);
    assert.equal(mine.state.doc.toString(), host.disk.text.replaceAll("\r", ""));
    assert.deepEqual(host.disk.kept, [undone ? `// ${saved}` : "// model ab and on\r\nend A;\n"]);
    // the history begins again: nothing of it comes back, and what is typed from here on can be undone
    assert.deepEqual([undo(mine), redo(mine)], [false, false]);
    mine.change(0, 3, "");
    assert.equal(undo(mine), true);
    assert.equal(mine.state.doc.toString(), host.disk.text.replaceAll("\r", ""));
  });

test("a line break that goes with what a file can't hold leaves the lines beside it their own ends", async (t) => {
  const host = browser(t, "a\nb\rc\n"),
    { session } = await host.page();
  session.edit(ChangeSet.of({ from: 4, insert: "\n\0" }, 6));
  await until(() => host.disk.kept.length === 1 && session.status().head === "saved");
  assert.equal(session.text, "a\nb\rc\n");
  assert.equal(host.disk.text, session.text);
});

test("while no copy can be kept of what the file can't hold, the page has it", async (t) => {
  const host = browser(t, "model A\nend A;\n"),
    { session, recovery, subscribe } = await host.page();
  const said: (string | undefined)[] = [];
  t.after(subscribe(() => said.push(session.status().why)));
  host.disk.full = true;
  session.edit(ChangeSet.of({ from: 0, insert: "a\0b" }, 15));
  await until(() => recovery.size === 1);
  assert.deepEqual([...recovery], ["abmodel A\nend A;\n"]);
  assert.equal(session.text, host.disk.text);
  await until(() => said.length > 0 && session.status().head === "not saved");
  const why = "What you typed can't be saved in this file: it has a character that a text file can't hold.";
  assert.equal(session.status().why, why);
  host.disk.full = false;
  session.again();
  await until(() => session.status().head === "saved");
  assert.equal(session.status().why, `${why} A copy without it is kept.`);
  assert.deepEqual([host.disk.kept.length, recovery.size], [1, 0]);
});

test("what makes a file too large isn't sent; its copy goes once, or stays with the page when a host can't read so much", async (t) => {
  const host = browser(t, "model A\nend A;\n"),
    { session, recovery, depart } = await host.page();
  const type = async (words: string) => {
    session.edit(ChangeSet.of({ from: 0, insert: words }, session.state.editor.doc.length));
    await until(() => session.status().head === "saved" && host.disk.text === session.text);
  };
  const paste = async (size: number, copy: string) => {
    host.server.sent = [];
    session.edit(ChangeSet.of({ from: 0, insert: line.repeat(size / 64) }, session.state.editor.doc.length));
    const why = `What you typed can't be saved in this file: it would be larger than 8 MB. ${copy}`;
    await until(() => session.status().why === why && session.status().head === "saved");
    await type("// next\n");
  };
  await paste(9 * MB, "A copy is kept.");
  assert.deepEqual(host.server.sent, ["keep", "steps"]);
  assert.deepEqual([host.disk.kept.length, recovery.size], [1, 0]);
  await paste(33 * MB, "Download a copy to keep it.");
  assert.deepEqual(host.server.sent, ["steps"]);
  assert.deepEqual([host.disk.kept.length, recovery.size], [1, 1]);
  assert.equal([...recovery][0], `${line.repeat((33 * MB) / 64)}// next\nmodel A\nend A;\n`);
  assert.equal(await depart(), true);
});

test("a large copy that the host doesn't take is offered once, and what is typed next is saved", async (t) => {
  const host = browser(t, "model A\nend A;\n"),
    { session, recovery } = await host.page();
  host.disk.full = true;
  host.server.sent = [];
  session.edit(ChangeSet.of({ from: 0, insert: large }, 15));
  await until(() => recovery.size === 1 && session.status().head === "saved");
  assert.match(session.status().why ?? "", / larger than 8 MB\. Download a copy to keep it\.$/);
  session.edit(ChangeSet.of({ from: 0, insert: "// next\n" }, 15));
  await until(() => host.disk.text === "// next\nmodel A\nend A;\n");
  assert.deepEqual(host.server.sent, ["keep", "steps"]);
});

test("a paste too large for a copy waits offline, and is the page's to download when the file is another one by then", async (t) => {
  const host = browser(t, "model A\nend A;\n"),
    { session, recovery, resume } = await host.page();
  host.server.up = false;
  host.drop();
  session.edit(ChangeSet.of({ from: 0, insert: line.repeat((33 * MB) / 64) }, 15));
  host.disk.text = "model B\nend B;\n";
  host.restart();
  host.server.sent = [];
  host.server.up = true;
  resume();
  await until(() => session.status().head === "saved" && session.text === host.disk.text);
  assert.equal(session.status().why, "What you typed has no place in this file any more. Download a copy to keep it.");
  assert.equal(recovery.size, 1);
  assert.deepEqual(host.server.sent, ["join"]);
});

test("a file of just 8 MB is one, whatever its letters and line ends, and a letter more is given up", async (t) => {
  // 3 bytes, lines of 64, and 61
  const text = `\ufeff${`${"é".repeat(31)}\r\n`.repeat((8 * MB) / 64 - 1)}${"x".repeat(61)}`;
  assert.equal(Buffer.byteLength(text), 8 * MB);
  const host = browser(t, text.slice(0, -1)),
    { session } = await host.page();
  host.server.sent = [];
  const end = () => session.state.editor.doc.length;
  session.edit(ChangeSet.of({ from: end(), insert: "x" }, end()));
  await until(() => session.status().head === "saved" && host.disk.text === text);
  session.edit(ChangeSet.of({ from: end(), insert: "x" }, end()));
  await until(() => host.disk.kept.length === 1 && session.status().head === "saved");
  assert.equal(host.disk.text, text);
  assert.deepEqual(host.server.sent, ["steps", "keep"]);
});

test("the page says that something can't be saved for a while, also to somebody who is just leaving the file", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const host = browser(t, "model A\nend A;\n"),
    { session, depart } = await host.page();
  const type = async (words: string) => {
    session.edit(ChangeSet.of({ from: 0, insert: words }, session.state.editor.doc.length));
    await until(() => session.status().head === "saved" && host.disk.text === session.text);
  };
  session.edit(ChangeSet.of({ from: 0, insert: "\0" }, 15));
  assert.equal(await depart(), false);
  assert.match(session.status().why ?? "", /can't be saved/);
  t.mock.timers.tick(9_000);
  await type("// 1\n");
  assert.match(session.status().why ?? "", /can't be saved/);
  t.mock.timers.tick(2_000);
  assert.match(session.status().why ?? "", /can't be saved/);
  await type("// 2\n");
  assert.equal(session.status().why, undefined);
  session.edit(ChangeSet.of({ from: 0, insert: "\0" }, session.state.editor.doc.length));
  assert.equal(await depart(), false);
  assert.equal(await depart(), true);
});

test("a caret that a touch has just moved stays there when another's words come in", async (t) => {
  const host = browser(t, "model A\nend A;\n"),
    a = await host.page(),
    b = await host.page(),
    view = editor(b),
    screen: { touched?: number } = {},
    onScreen = shown(view, screen);
  const off = followView(
    b.session,
    () => onScreen,
    () => assert.fail("the view was made again"),
  );
  // "A" is selected, and a touch takes the caret behind "end A"
  onScreen.dispatch({ selection: { anchor: 6, head: 7 } });
  screen.touched = 13;
  editor(a).change(0, 0, "// theirs\n");
  await until(() => view.state.doc.lines === 4);
  onScreen.dispatch(view.state.replaceSelection(" /* mine */"));
  const text = "// theirs\nmodel A\nend A /* mine */;\n";
  assert.equal(view.state.doc.toString(), text);
  await until(() => host.disk.text === text);
  // a view that no longer follows the session is left alone
  off();
  screen.touched = 0;
  editor(a).change(0, 0, "// more\n");
  await until(() => b.session.text === `// more\n${text}`);
  assert.equal(screen.touched, 0);
});

test("an app's own event is its to take", async (t) => {
  const host = browser(t, "model A\nend A;\n"),
    taken: unknown[] = [];
  const page = await host.page(undefined, (event) => (event.type === "runtime" ? taken.push(event) > 0 : undefined));
  host.say({ type: "runtime", running: true });
  assert.deepEqual(taken, [{ type: "runtime", running: true }]);
  assert.equal(page.session.status().joined, true);
});

test("undo takes back only what this person typed, and brings the line ends back", async (t) => {
  const text = "model A\r\n  Real x;\r\n  Real y;\r\nend A;\r\n";
  const host = browser(t, text),
    a = await host.page(),
    b = await host.page(),
    view = editor(a);
  t.after(
    followView(
      a.session,
      () => shown(view),
      () => assert.fail("the view was made again"),
    ),
  );
  const line = view.state.doc.line(2);
  view.change(line.from, line.to + 1, "");
  await until(() => b.session.text === "model A\r\n  Real y;\r\nend A;\r\n");
  editor(b).change(0, 0, "// theirs ");
  await until(() => view.state.doc.toString().startsWith("// theirs "));
  assert.ok(undo({ state: view.state, dispatch: view.dispatch }));
  assert.equal(view.state.doc.toString(), `// theirs ${text.replace(/\r\n/g, "\n")}`);
  await until(() => host.disk.text === `// theirs ${text}`);
});

test("after the share was started again, what was typed waits and goes once they have signed in", async (t) => {
  const host = browser(t, "model A\nend A;\n");
  let revoked = 0;
  const a = await host.page(() => revoked++);
  host.server.up = false;
  host.drop();
  editor(a).change(8, 8, "  Real x;\n");
  host.server.signedIn = false;
  host.server.up = true;
  host.restart();
  a.resume();
  await until(() => revoked > 0);
  assert.equal(a.session.text, "model A\n  Real x;\nend A;\n");
  assert.equal(host.disk.text, "model A\nend A;\n");
  host.server.signedIn = true;
  a.resume();
  await until(() => host.disk.text === "model A\n  Real x;\nend A;\n");
  assert.equal(a.session.text, host.disk.text);
});

test("a new sign-in is a new actor, and what was typed goes as them", async (t) => {
  const host = browser(t, "model A\nend A;\n");
  let revoked = 0;
  const a = await host.page(() => revoked++, undefined, "first");
  host.server.signedIn = false;
  host.drop();
  await until(() => revoked > 0);
  editor(a).change(8, 8, "  Real x;\n");
  host.server.signedIn = true;
  host.server.actor = "second";
  a.resume("second");
  await until(() => host.disk.text === "model A\n  Real x;\nend A;\n");
  assert.equal(a.session.text, host.disk.text);
});
