// Another window's or program's changes (malachite#523) put into a text being typed in: only the lines that differ, so
// the caret stays, and Ctrl Z still takes back what was typed here.
import { isolateHistory } from "@codemirror/commands";
import { type EditorState, Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { diff } from "./diff.js";

/** `view` reads `text` from here. `step`: as a step Ctrl Z takes back, else left out of the history. */
export function mergeView(view: EditorView, text: string, step: boolean) {
  const spec = mergeSpec(view.state, text, step);
  if (spec) view.dispatch(spec);
}

export function mergeSpec({ doc }: EditorState, text: string, step: boolean) {
  const was = doc.toString().split("\n"),
    now = text.split(/\r\n|\n|\r/);
  const starts: number[] = [];
  for (let i = 0, at = 0; i < was.length; at += was[i].length + 1, i++) starts.push(at);
  const changes = diff(was, now).map((h) => {
    let from = starts[h.from] ?? doc.length + 1,
      to = starts[h.to] ?? doc.length,
      insert = h.with.map((l) => `${l}\n`).join("");
    // up to the last line, which ends without a line break: the one before the change goes with it
    if (h.to === was.length) {
      from = Math.max(0, from - 1);
      insert = h.with.map((l) => (h.from ? `\n${l}` : l)).join(h.from ? "" : "\n");
    }
    // only what differs within them, so a caret in the line stays
    const old = doc.sliceString(from, to);
    let a = 0,
      b = 0;
    const most = Math.min(old.length, insert.length);
    while (a < most && old[a] === insert[a]) a++;
    while (b < most - a && old[old.length - 1 - b] === insert[insert.length - 1 - b]) b++;
    return { from: from + a, to: to - b, insert: insert.slice(a, insert.length - b) };
  });
  if (!changes.length) return null;
  return {
    changes,
    annotations: [
      step ? isolateHistory.of("full") : Transaction.addToHistory.of(false),
      Transaction.userEvent.of("reload"),
    ],
  };
}
