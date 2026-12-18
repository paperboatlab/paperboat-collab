import { ChangeSet, EditorState, type Extension, Transaction } from "@codemirror/state";
import type { Adapter } from "./document.js";
import { mapRange, type Range } from "./presence.js";

export type Code = { editor: EditorState; bom: boolean; eol: string };
export type CodeChange = ChangeSet | Transaction;
const changes = (op: CodeChange) => (op instanceof Transaction ? op.changes : op);

export function code(extensions: Extension = []): Adapter<Code, CodeChange> {
  return {
    read(text) {
      const bom = text.startsWith("\ufeff"),
        eol = text.match(/\r\n?|\n/)?.[0] ?? "\n";
      const editor = EditorState.create({ doc: text.slice(bom ? 1 : 0), extensions });
      return { editor, bom, eol };
    },
    write({ editor, bom, eol }) {
      return (bom ? "\ufeff" : "") + editor.doc.sliceString(0, editor.doc.length, eol);
    },
    decode(value) {
      return ChangeSet.fromJSON(value);
    },
    localOnly(op) {
      return changes(op).empty || (op instanceof Transaction && !!op.annotation(Transaction.remote));
    },
    encode(op) {
      return changes(op).toJSON();
    },
    apply(state, op, origin) {
      const { editor } = state;
      // Preserve the actual local transaction (including history effects from undo).
      if (origin === "local" && op instanceof Transaction) {
        if (op.startState !== editor) throw new RangeError("Stale CodeMirror transaction");
        return { ...state, editor: op.state };
      }
      const remote = origin === "peer";
      return {
        ...state,
        editor: editor.update({
          changes: changes(op),
          filter: false,
          annotations: remote ? [Transaction.remote.of(true), Transaction.addToHistory.of(false)] : [],
        }).state,
      };
    },
    rebase(local, peer) {
      const a = changes(local),
        b = changes(peer);
      return [a.map(b), b.map(a, true)];
    },
  };
}
export function mapSelection(selection: Range, operation: CodeChange) {
  return mapRange(selection, (pos, bias) => changes(operation).mapPos(pos, bias));
}
