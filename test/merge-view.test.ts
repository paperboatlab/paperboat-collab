// Another's lines put into a text being typed in (malachite#523): the text is the merged one, the caret stays in the
// words it was in, and Ctrl Z takes back only what was typed here.
import assert from "node:assert/strict";
import test from "node:test";
import { history, redo, undo } from "@codemirror/commands";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { merge3 } from "@paperboatlab/collab/merge";
import { mergeView } from "@paperboatlab/collab/merge/view";

/** One window on `doc`, without a page. */
class Window {
  state: EditorState;
  constructor(doc: string) {
    this.state = EditorState.create({ doc, extensions: [history()] });
  }
  dispatch = (spec: TransactionSpec) => {
    this.state = this.state.update(spec).state;
  };
  get text() {
    return this.state.doc.toString();
  }
  take = (text: string, step = false) => mergeView(this as unknown as EditorView, text, step);
  /** Typed behind `words`. */
  type(words: string, insert: string) {
    const from = this.text.indexOf(words) + words.length;
    this.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, userEvent: "input.type" });
  }
  back = () => undo({ state: this.state, dispatch: this.dispatch });
  again = () => redo({ state: this.state, dispatch: this.dispatch });
}

test("the text is the merged one, whatever changed", () => {
  let seed = 11;
  const rnd = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  const lines = () => Array.from({ length: rnd(8) }, () => ["a", "bb", ""][rnd(3)]).join("\n");
  for (let i = 0; i < 2000; i++) {
    const was = lines(),
      now = lines(),
      w = new Window(was);
    w.take(now);
    assert.equal(w.text, now, `${JSON.stringify(was)} → ${JSON.stringify(now)}`);
  }
});

test("the caret stays in its line, and Ctrl Z takes back what was typed here, not another's lines", () => {
  const was = "alpha\nbeta\ngamma\n",
    theirs = "alpha A\nbeta\nnew\ngamma G\n",
    w = new Window(was);
  w.type("beta", " mine");
  w.take(merge3(was, w.text, theirs).text);
  assert.equal(w.text, "alpha A\nbeta mine\nnew\ngamma G\n");
  assert.equal(w.text.slice(0, w.state.selection.main.head), "alpha A\nbeta mine");
  assert.ok(w.back());
  assert.equal(w.text, theirs);
  assert.equal(w.back(), false, "nothing of theirs to take back");
  assert.ok(w.again());
  assert.equal(w.text, "alpha A\nbeta mine\nnew\ngamma G\n");
});

test("lines the person picked over their own are a step that Ctrl Z takes back", () => {
  const w = new Window("alpha\nbeta\n");
  w.type("beta", " mine");
  w.take("alpha\nbeta theirs\n", true);
  assert.equal(w.text, "alpha\nbeta theirs\n");
  assert.ok(w.back());
  assert.equal(w.text, "alpha\nbeta mine\n");
});
