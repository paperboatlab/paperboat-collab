// A step of a drag, or of a command that moves a line or a block, says so, and only such steps are read as a move: the
// same letter taken out in one place and typed in another is none. The mark goes with the step to the server, which
// passes it on, and to the other windows. A window that doesn't know it reads the step as any other.
import type { Step } from "prosemirror-transform";

/** A command that moves a line or a block says so: `tr.setMeta(moveMeta, true)`. A drop in the editor needn't. */
export const moveMeta = "paperboatMove";

type Marked = Step & { moved?: true };

export const isMoved = (step: Step) => !!(step as Marked).moved;
export const markMoved = (step: Step) => {
  (step as Marked).moved = true;
};
/** The step as it is sent. */
export const stepJSON = (step: Step) => (isMoved(step) ? { ...step.toJSON(), moved: true } : step.toJSON());
