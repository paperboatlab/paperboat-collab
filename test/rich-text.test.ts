import assert from "node:assert/strict";
import test from "node:test";
import { closeHistory } from "prosemirror-history";
import { Schema } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import { liveKey, livePlugin, mapSelection, ownHistory, receive, undo } from "@paperboatlab/collab/rich-text";
import { applySteps } from "@paperboatlab/collab/rich-text/server";

const schema = new Schema({ nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*" }, text: {} } });
const doc = schema.node("doc", null, schema.node("paragraph", null, schema.text("red blue")));
const start = () =>
  EditorState.create({
    doc,
    plugins: [...ownHistory(100), livePlugin({ serialize: (d) => d.textContent, snapshot: () => doc })],
  });

test("peer edits move a pending selection and stay through local undo", () => {
  let state = start();
  state = state.apply(state.tr.setMeta(liveKey, { joined: { epoch: 1, version: 0, written: 0, unconfirmed: [] } }));
  state = state.apply(state.tr.setSelection(TextSelection.create(doc, 9)).insertText(" green"));
  const peer = start().tr.insertText("bright ", 1);
  assert.deepEqual(mapSelection({ anchor: 9, head: 5 }, peer.mapping), { anchor: 16, head: 12 });
  const result = receive(state, peer.steps);
  assert.ok(result);
  assert.equal(result.lost, null);
  state = state.apply(result.tr);
  assert.equal(state.doc.textContent, "bright red blue green");
  assert.equal(state.selection.head, 22);
  const live = liveKey.getState(state);
  assert.ok(live);
  assert.equal(live.unconfirmed.length, 1);
  const steps = [...peer.steps, ...live.unconfirmed.map((u) => u.step)].map((s) => s.toJSON());
  assert.ok(applySteps(doc, steps)?.eq(state.doc));
  assert.equal(applySteps(doc, [...steps, {}]), null);
  assert.equal(doc.textContent, "red blue");
  state = state.apply(state.tr.setMeta(liveKey, { ack: 1, version: 2 }));
  assert.ok(
    undo(state, (tr) => {
      state = state.apply(tr);
    }),
  );
  assert.equal(state.doc.textContent, "bright red blue");
});

test("the undo of a move leaves the block where it is when its old place is gone", () => {
  const blocks = new Schema({
    nodes: {
      doc: { content: "block+" },
      paragraph: { group: "block", content: "text*" },
      quote: { group: "block", content: "block+" },
      text: {},
    },
  });
  const line = (text: string) => blocks.node("paragraph", null, blocks.text(text));
  for (const live of [false, true]) {
    let state = EditorState.create({
      doc: blocks.node("doc", null, [blocks.node("quote", null, [line("one"), line("theirs")]), line("last")]),
      plugins: [...ownHistory(100), ...(live ? [livePlugin({ serialize: String, snapshot: () => state.doc })] : [])],
    });
    const back = () =>
      undo(state, (tr) => {
        state = state.apply(tr);
      });
    state = state.apply(state.tr.insertText("my ", 16));
    const moved = closeHistory(state.tr).delete(6, 14);
    state = state.apply(moved.insert(moved.doc.content.size, line("theirs")));
    const kept = state;
    assert.equal(String(state.doc), 'doc(quote(paragraph("one")), paragraph("my last"), paragraph("theirs"))');
    // with its old place there it goes back
    back();
    assert.equal(String(state.doc), 'doc(quote(paragraph("one"), paragraph("theirs")), paragraph("my last"))');
    // another person writes the quote anew as a line
    state = kept.apply(kept.tr.replaceWith(0, 7, line("new")).setMeta("addToHistory", false));
    const text = 'doc(paragraph("new"), paragraph("my last"), paragraph("theirs"))';
    assert.equal(String(state.doc), text);
    assert.ok(back());
    assert.equal(String(state.doc), text, "the move has to stay, and this Ctrl Z ends there");
    assert.ok(back());
    assert.equal(String(state.doc), text.replace("my ", ""), "the change before it is taken back");
    assert.ok(!back());
  }
});

test("Ctrl Z after a program wrote the line anew that an empty one was moved from", () => {
  const line = (text: string) => schema.node("paragraph", null, text ? schema.text(text) : []);
  let state = EditorState.create({
    doc: schema.node("doc", null, [line("first words"), line("last")]),
    plugins: [...ownHistory(100), livePlugin({ serialize: String, snapshot: () => state.doc })],
  });
  state = state.apply(state.tr.setMeta(liveKey, { joined: { epoch: 1, version: 0, written: 0, unconfirmed: [] } }));
  // Enter before the line, and the empty one moved behind it
  state = state.apply(state.tr.split(1));
  state = state.apply(state.tr.delete(0, 2).insert(13, line("")));
  const count = liveKey.getState(state)?.unconfirmed.length;
  state = state.apply(state.tr.setMeta(liveKey, { ack: count, version: count }));
  const result = receive(state, state.tr.delete(0, 13).insert(0, [line("first"), line("new"), line("words")]).steps);
  assert.ok(result);
  state = state.apply(result.tr);
  assert.equal(state.doc.textBetween(0, state.doc.content.size, "|"), "first|new|words||last");
  while (
    undo(state, (tr) => {
      state = state.apply(tr);
    })
  );
  assert.match(state.doc.textBetween(0, state.doc.content.size, "|"), /first\|new\|words\|+last$/);
});
