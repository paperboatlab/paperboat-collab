import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { history, undo } from "@codemirror/commands";
import { ChangeSet, EditorState, type Transaction } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { type Connection, connect, fileTextHistory, followView } from "@paperboatlab/collab/client";
import { type LiveFile, liveFile } from "@paperboatlab/collab/file";
import type { LiveRoute } from "@paperboatlab/collab/session";

const path = "Models/Pendulum.mo";

/** A host over a file in memory, and the browser's stream, routes and socket to it. */
function browser(t: TestContext, text: string) {
  const disk = { text };
  // `actor`: who is signed in; a new sign-in is a new one
  const server = { up: true, signedIn: true, actor: "first", host: undefined as unknown as LiveFile };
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
      keep: () => true,
      allowed: () => true,
      emit(event, except) {
        for (const [id, stream] of streams)
          if (id !== except) stream.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
      },
    });
  };
  restart();
  class Stream {
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = 0;
    onmessage?: (e: MessageEvent) => void;
    onerror?: () => void;
    onopen?: () => void;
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
    drop: () => {
      for (const stream of [...streams.values()]) stream.fail();
    },
    say(event: object) {
      for (const stream of streams.values()) stream.onmessage?.({ data: JSON.stringify(event) } as MessageEvent);
    },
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
