import assert from "node:assert/strict";
import test from "node:test";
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
