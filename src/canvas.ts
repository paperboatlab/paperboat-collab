import type { Adapter } from "./document.js";

export type Vertex = { id: string; x: number; y: number; name: string };
export type Edge = { id: string; from: string; to: string };
export type CanvasOp =
  | ({ kind: "add"; edges?: Edge[] } & Vertex)
  | ({ kind: "connect" } & Edge)
  | { kind: "move"; id: string; dx: number; dy: number }
  | { kind: "rename"; id: string; name: string }
  | { kind: "remove"; id: string }
  | { kind: "skip"; id: string };
export type CanvasEdit = { op: CanvasOp; undo?: true };
export type Canvas = {
  nodes: ReadonlyMap<string, Vertex>;
  edges: ReadonlyMap<string, Edge>;
  selection: readonly string[];
  history: readonly CanvasOp[];
};

function id(value: unknown): string {
  if (typeof value !== "string" || !value.length) throw new TypeError("Expected stable object ID");
  return value;
}
function edge(value: Edge): Edge {
  return { id: id(value.id), from: id(value.from), to: id(value.to) };
}
function vertex(value: Vertex): Vertex {
  if (!Number.isFinite(value.x) || !Number.isFinite(value.y) || typeof value.name !== "string")
    throw new TypeError("Invalid vertex");
  return { id: id(value.id), x: value.x, y: value.y, name: value.name };
}

function decode(value: unknown): CanvasEdit {
  const op = value as CanvasOp;
  const key = id(op.id);
  switch (op.kind) {
    case "add":
      return { op: { kind: "add", ...vertex(op), edges: op.edges?.map(edge) } };
    case "connect":
      return { op: { kind: "connect", ...edge(op) } };
    case "rename":
      if (typeof op.name === "string") return { op: { kind: "rename", id: key, name: op.name } };
      break;
    case "move":
      if (Number.isFinite(op.dx) && Number.isFinite(op.dy))
        return { op: { kind: "move", id: key, dx: op.dx, dy: op.dy } };
      break;
    case "skip":
    case "remove":
      return { op: { kind: op.kind, id: key } };
  }
  throw new TypeError("Invalid canvas operation");
}

const incident = (e: Edge, key: string) => e.from === key || e.to === key;
const ordered = <T extends { id: string }>(values: Iterable<T>) =>
  Array.from(values).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

export function mapSelection(ids: readonly string[], state: Pick<Canvas, "nodes" | "edges">) {
  return ids.filter((key) => state.nodes.has(key) || state.edges.has(key));
}

/** The inverse is computed against local state, never accepted as an undo command from a peer. */
export function undo(state: Canvas): CanvasEdit | null {
  const op = state.history.at(-1);
  return op ? { op, undo: true } : null;
}

// A peer can take ownership of a field or depend on a node we created.
// Preserve independent inverses. Relative moves still commute.
function safe(inverse: CanvasOp, peer: CanvasOp) {
  if (peer.kind === "skip") return true;
  if (peer.kind === "connect" && inverse.kind === "remove" && incident(peer, inverse.id)) return false;
  if (peer.id !== inverse.id) return true;
  if (peer.kind === "remove" || inverse.kind === "remove" || inverse.kind === "add") return false;
  return !(peer.kind === "rename" && inverse.kind === "rename");
}
function apply(state: Canvas, edit: CanvasEdit, origin: "local" | "peer"): Canvas {
  const { op } = edit;
  const nodes = new Map(state.nodes),
    edges = new Map(state.edges),
    key = op.id;
  const node = nodes.get(key),
    wire = edges.get(key);
  let inverse: CanvasOp | undefined;
  function connect(e: Edge) {
    if (!nodes.has(e.from) || !nodes.has(e.to)) return false;
    if (edges.has(e.id) || nodes.has(e.id)) throw new RangeError("Duplicate object ID");
    edges.set(e.id, edge(e));
    return true;
  }
  switch (op.kind) {
    case "add":
      if (node || wire) throw new RangeError("Duplicate object ID");
      nodes.set(key, vertex(op));
      for (const e of op.edges ?? []) if (incident(e, key)) connect(e);
      inverse = { kind: "remove", id: key };
      break;
    case "connect":
      if (connect(op)) inverse = { kind: "remove", id: key };
      break;
    case "remove":
      if (node) {
        const removed = Array.from(edges.values()).filter((e) => incident(e, key));
        for (const e of removed) edges.delete(e.id);
        nodes.delete(key);
        inverse = { kind: "add", ...node, edges: removed };
      } else if (wire) {
        edges.delete(key);
        inverse = { kind: "connect", ...wire };
      }
      break;
    case "move":
      if (node) {
        nodes.set(key, vertex({ ...node, x: node.x + op.dx, y: node.y + op.dy }));
        inverse = { ...op, dx: -op.dx, dy: -op.dy };
      }
      break;
    case "rename":
      if (node) {
        nodes.set(key, vertex({ ...node, name: op.name }));
        inverse = { ...op, name: node.name };
      }
      break;
  }
  const history =
    origin === "peer"
      ? state.history.filter(
          (item) => safe(item, op) && !(item.kind === "remove" && state.edges.has(item.id) && !edges.has(item.id)),
        )
      : edit.undo
        ? state.history.slice(0, -1)
        : inverse
          ? [...state.history, inverse]
          : state.history;
  return { nodes, edges, history, selection: mapSelection(state.selection, { nodes, edges }) };
}

export const canvas: Adapter<Canvas, CanvasEdit> = {
  read(text) {
    const data = JSON.parse(text) as { nodes: Vertex[]; edges: Edge[] };
    const nodes = new Map<string, Vertex>(),
      edges = new Map<string, Edge>();
    for (const n of data.nodes) {
      if (nodes.has(n.id)) throw new RangeError("Duplicate object ID");
      nodes.set(n.id, vertex(n));
    }
    for (const e of data.edges) {
      if (nodes.has(e.id) || edges.has(e.id) || !nodes.has(e.from) || !nodes.has(e.to))
        throw new RangeError("Invalid connection");
      edges.set(e.id, edge(e));
    }
    return { nodes, edges, history: [], selection: [] };
  },
  write(state) {
    return JSON.stringify({ nodes: ordered(state.nodes.values()), edges: ordered(state.edges.values()) });
  },
  decode,
  encode(edit) {
    return edit.op;
  },
  apply,
  rebase(local, peer) {
    // A concurrent deletion removes incident connections and makes edits to the target inert.
    // First accepted rename wins. A move remains independent of a rename.
    const a = local.op,
      b = peer.op;
    if (
      (a.id === b.id && (b.kind === "remove" || (a.kind === "rename" && b.kind === "rename"))) ||
      (b.kind === "remove" && a.kind === "connect" && incident(a, b.id))
    )
      return [{ op: { kind: "skip", id: a.id } }, peer];
    return [local, peer];
  },
};
