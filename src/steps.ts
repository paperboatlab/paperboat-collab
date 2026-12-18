import type { Node } from "prosemirror-model";
import { Step } from "prosemirror-transform";

/** Decode and apply the entire batch to an immutable candidate. Leave final validation to the host. */
export function applySteps(doc: Node, steps: readonly unknown[]): Node | null {
  try {
    for (const json of steps) {
      if (!json || typeof json !== "object") return null;
      const result = Step.fromJSON(doc.type.schema, json).apply(doc);
      if (result.failed || !result.doc) return null;
      doc = result.doc;
    }
    return doc;
  } catch {
    return null;
  }
}
