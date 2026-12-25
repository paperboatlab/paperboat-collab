// A person who writes in a field inside the editor (a card made of a block's text) is seen where they write. The page here
// is the least that the overlay asks of one. And an app hears where the others are.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Schema } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import { Mapping } from "prosemirror-transform";
import type { EditorView } from "prosemirror-view";
import type { RichTextSession } from "@paperboatlab/collab/rich-text";
import { attachRichTextPresence, type RichTextPresenceOptions } from "@paperboatlab/collab/rich-text/presence";
import type { PresenceChannel } from "@paperboatlab/collab/websocket";

class El extends EventTarget {
  className = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: El[] = [];
  offsetWidth = 100;
  offsetHeight = 100;
  append(el: El) {
    this.children.push(el);
  }
  replaceChildren() {
    this.children = [];
  }
  contains(el: El): boolean {
    return el === this || this.children.some((c) => c.contains(el));
  }
  getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
  setAttribute() {}
  after() {}
  remove() {}
}

const schema = new Schema({ nodes: { doc: { content: "text*" }, text: {} } });
const base = { path: "note", session: "1", epoch: 0, version: 0 };
let off = () => {};
afterEach(() => off());

/** An editor with a card's field and a language field in it, and what the overlay sends and draws. */
function page(options: Partial<RichTextPresenceOptions> = {}) {
  const [dom, field, language, elsewhere] = [new El(), new El(), new El(), new El()];
  dom.children = [field, language];
  const layers: El[] = [];
  const document = {
    activeElement: elsewhere as El | null,
    createElement() {
      const el = new El();
      layers.push(el);
      return el;
    },
  };
  class ResizeObserver {
    observe() {}
    disconnect() {}
  }
  Object.assign(globalThis, {
    document,
    window: Object.assign(new EventTarget(), { setTimeout }),
    ResizeObserver,
    Element: El,
    requestAnimationFrame: (draw: () => void) => setTimeout(draw),
    cancelAnimationFrame: clearTimeout,
  });
  const doc = schema.node("doc", null, schema.text("x <- 1"));
  const view = {
    dom,
    state: EditorState.create({ doc, selection: TextSelection.create(doc, 1, 4) }),
    coordsAtPos: (pos: number) => ({ left: pos, right: pos, top: 0, bottom: 10 }),
  };
  const session = {
    presenceBase: base,
    pendingMapping: new Mapping(),
    presenceSubmission: null,
    observe: () => () => {},
  };
  const sent: unknown[] = [];
  let hear: Parameters<PresenceChannel["listenPresence"]>[0] = () => {};
  const socket = {
    publish: (data: { selection: unknown }) => !!sent.push(data.selection),
    listenPresence(listen: typeof hear) {
      hear = listen;
      return () => {};
    },
  };
  off = attachRichTextPresence(
    view as unknown as EditorView,
    session as unknown as RichTextSession,
    socket as unknown as PresenceChannel,
    { color: () => "red", ...options },
  );
  return {
    /** Somebody else's window goes. */
    async gone() {
      hear({ ...base, type: "live-presence", by: "b", name: "Anna", color: 0, value: null });
    },
    field,
    language,
    elsewhere,
    sent,
    async focus(el: El) {
      document.activeElement = el;
      dom.dispatchEvent(new Event("focusin"));
      await sleep(70);
    },
    async peer(anchor: number, head: number) {
      const value = { selection: { anchor, head }, pointer: null };
      hear({ ...base, type: "live-presence", by: "b", name: "Anna", color: 0, value });
      await sleep(20);
      return layers[0].children.map((m) => [m.className, m.style.left, m.style.width]);
    },
  };
}

test("the selection is sent from a field that writes the text, and from no other field", async () => {
  const p = page({ writes: (el) => (el as unknown) === p.field });
  await p.focus(p.field);
  assert.deepEqual(p.sent, [{ anchor: 1, head: 4 }]);
  await p.focus(p.language);
  assert.deepEqual(p.sent.slice(1), [null]);
  await p.focus(p.field);
  await p.focus(p.elsewhere);
  assert.deepEqual(p.sent.slice(2), [{ anchor: 1, head: 4 }, null]);
});

test("without fields that write the text, only the text itself sends a selection", async () => {
  const p = page();
  await p.focus(p.field);
  assert.deepEqual(p.sent, []);
});

test("a peer's caret and selection stand where the app has drawn the text", async () => {
  const at = (left: number, right: number) => ({ left, right, top: 0, bottom: 10 });
  const p = page({ drawn: (_, from, to) => (to > 5 ? [] : to > 3 ? [at(from * 10, to * 10)] : undefined) });
  assert.deepEqual(await p.peer(4, 4), [["peer-caret", "40px", undefined]]);
  assert.deepEqual(await p.peer(1, 4), [
    ["peer-selection", "10px", "30px"],
    ["peer-caret", "40px", undefined],
  ]);
  assert.deepEqual(await p.peer(2, 2), [["peer-caret", "2px", undefined]], "text that is drawn as text");
  assert.deepEqual(await p.peer(6, 6), [], "text that is not on the screen");
});

test("the app is told where the others' selections are, and when they go", async () => {
  const told: unknown[] = [];
  const p = page({ drawn: () => [], others: (_, selections) => told.push(selections) });
  await p.peer(2, 5);
  await p.peer(6, 6);
  await p.gone();
  assert.deepEqual(told, [[{ anchor: 2, head: 5 }], [{ anchor: 6, head: 6 }], []]);
  off();
  assert.deepEqual(told.at(-1), []);
});
