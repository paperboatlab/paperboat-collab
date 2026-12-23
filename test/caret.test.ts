// A browser moves the caret for a key or a touch at once and tells the editor in a later task. What the others typed
// can come in between: the caret stays where the person put it, and their next letter goes there.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { Schema } from "prosemirror-model";
import { type EditorState, TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { RichTextSession } from "@paperboatlab/collab/rich-text";
import type { Answer } from "@paperboatlab/collab/session";

const schema = new Schema({ nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*" }, text: {} } });
const doc = (text: string) => schema.node("doc", null, schema.node("paragraph", null, schema.text(text)));
const theirs = { stepType: "replace", from: 1, to: 1, slice: { content: [{ type: "text", text: "Oh, " }] } };

/** The part of a view that matters here: the selection on the screen, and whether the editor has been told of it. */
function show(session: RichTextSession, from: number, to: number) {
  let state: EditorState = session.mounted([]),
    screen = { from, to },
    told = false;
  const tell = () => {
    if (told) return;
    told = true;
    session.apply(state.tr.setSelection(TextSelection.create(state.doc, screen.from, screen.to)));
  };
  session.attach({
    isDestroyed: false,
    updateState(next: EditorState) {
      state = next;
      screen = { from: next.selection.from, to: next.selection.to };
      told = true;
    },
    domObserver: { forceFlush: tell },
  } as unknown as EditorView);
  tell();
  return {
    /** What a key or a touch does before the browser tells of it. */
    move(at: number) {
      screen = { from: at, to: at };
      told = false;
    },
    type(text: string) {
      tell();
      session.apply(state.tr.insertText(text));
    },
  };
}

type Setup = { session: RichTextSession; answer: (reply: Answer | Error) => void };
const arrivals: Record<string, { typed?: boolean; come: (s: Setup) => void; text: string }> = {
  "others' words come in": {
    come: ({ session }) =>
      session.event({ type: "live-steps", path: "note", session: "1", epoch: 0, from: 1, version: 1, steps: [theirs] }),
    text: "Oh, red; blue; green;",
  },
  "the answer to what was typed here holds others' words": {
    typed: true,
    come: ({ answer }) => answer({ status: 409, body: { version: 1, steps: [{ version: 1, by: "b", step: theirs }] } }),
    text: "Oh, my red; blue; green;",
  },
  "the note is read again": {
    come: ({ session }) =>
      session.event({ type: "live-resync", path: "note", session: "1", epoch: 1, version: 0, text: "Oh, red; blue;" }),
    text: "Oh, red; blue; green;",
  },
  "the connection goes": { come: ({ session }) => session.away(), text: "red; blue; green;" },
  "no answer comes": { typed: true, come: ({ answer }) => answer(new Error("offline")), text: "my red; blue; green;" },
};

for (const [name, { typed, come, text }] of Object.entries(arrivals))
  test(`a caret that has just been moved stays there when ${name}`, async () => {
    const jobs: (() => void)[] = [];
    let answer: Setup["answer"] = () => {};
    const session = new RichTextSession(
      {
        window: "a",
        path: "note",
        text: "red; blue;",
        connected: () => true,
        later: (job) => void jobs.push(job),
        ask: async (route) => {
          if (route === "join")
            return { status: 200, body: { session: "1", epoch: 0, version: 0, text: "red; blue;", saved: true } };
          return new Promise((done, fail) => {
            answer = (reply) => (reply instanceof Error ? fail(reply) : done(reply));
          });
        },
      },
      { snapshot: ({ text }) => doc(text), serialize: (node) => node.textContent },
    );
    session.start();
    await turn();
    if (typed) {
      session.apply(session.state.tr.insertText("my ", 1));
      jobs.shift()?.();
      await turn();
    }
    // "blue;" is selected, and End takes the caret behind it
    const end = session.state.doc.content.size - 1,
      window = show(session, end - 5, end);
    window.move(end);
    come({ session, answer });
    await turn();
    window.type(" green;");
    assert.equal(session.text, text);
  });
