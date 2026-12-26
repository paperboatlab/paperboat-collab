// A note that several people edit at once, each in a window of their own: what the tests of live notes share.
import assert from "node:assert/strict";
import { type Node, Schema } from "prosemirror-model";
import { EditorState, TextSelection, type Transaction } from "prosemirror-state";
import type { Step } from "prosemirror-transform";
import { asideMeta, liveKey, livePlugin, ownHistory, receive, stayedMeta, undo } from "@paperboatlab/collab/rich-text";

export const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    quote: { group: "block", content: "block+" },
    text: {},
  },
  marks: { bold: {} },
});
export const note = (...lines: string[]) =>
  schema.node(
    "doc",
    null,
    lines.map((line) => schema.node("paragraph", null, line ? [schema.text(line)] : [])),
  );
export const text = (doc: Node) => doc.textBetween(0, doc.content.size, "\n");

/** What the server does: changes go in one after the other, and only on top of all that came before. */
export class Server {
  readonly log: Step[] = [];
  doc: Node;
  constructor(doc: Node) {
    this.doc = doc;
  }
  take(steps: readonly Step[]) {
    for (const step of steps) {
      const next = step.apply(this.doc).doc;
      assert.ok(next);
      this.doc = next;
      this.log.push(step);
    }
  }
}
export class Writer {
  state: EditorState;
  /** How often the window was told that words have no place. */
  lost = 0;
  /** What Ctrl Z put aside for versions, as it couldn't put words back. */
  readonly aside: Node[] = [];
  /** How often Ctrl Z said that a change has to stay. */
  stayed = 0;
  private readonly server: Server;
  constructor(server: Server, caret: number) {
    this.server = server;
    this.state = EditorState.create({
      doc: server.doc,
      plugins: [...ownHistory(100), livePlugin({ serialize: text, snapshot: () => server.doc })],
    });
    this.apply(this.state.tr.setMeta(liveKey, { joined: { epoch: 1, version: 0, written: 0, unconfirmed: [] } }));
    this.select(caret);
  }
  /** The clock of this window, for what is one undo step: edits at one place with no rest between them. */
  private time = 0;
  readonly apply = (tr: Transaction) => {
    this.aside.push(...((tr.getMeta(asideMeta) as Node[] | undefined) ?? []));
    if (tr.getMeta(stayedMeta)) this.stayed++;
    this.state = this.state.apply(tr.setTime(this.time));
  };
  rest() {
    this.time += 1000;
  }
  get live() {
    const live = liveKey.getState(this.state);
    assert.ok(live);
    return live;
  }
  select(anchor: number, head = anchor) {
    this.apply(this.state.tr.setSelection(TextSelection.create(this.state.doc, anchor, head)));
  }
  type(letters: string) {
    for (const letter of letters)
      this.apply(letter === "\n" ? this.state.tr.split(this.state.selection.head) : this.state.tr.insertText(letter));
  }
  /** The others' changes come in. */
  read() {
    const news = this.server.log.slice(this.live.version);
    if (!news.length) return;
    const got = receive(this.state, news);
    assert.ok(got);
    if (got.lost !== null) this.lost++;
    this.apply(got.tr);
  }
  /** What is still to be sent goes out, and the server takes it. */
  send() {
    this.read();
    const { unconfirmed } = this.live;
    this.server.take(unconfirmed.map((u) => u.step));
    this.apply(this.state.tr.setMeta(liveKey, { ack: unconfirmed.length, version: this.server.log.length }));
  }
  undoAll() {
    while (undo(this.state, this.apply));
  }
}

/** Numbers from 0 to 1, always the same ones for a seed. */
export function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
