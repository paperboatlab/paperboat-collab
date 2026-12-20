import type { Adapter } from "./document.js";

export type Vertex = { id: string; x: number; y: number; name: string; properties?: Readonly<Record<string, unknown>> };
export type Edge = { id: string; from: string; to: string; properties?: Readonly<Record<string, unknown>> };
export type CanvasOp =
  // Deferred wires accompany a restoration while their other endpoint is
  // absent. Only a later, validated add can put them back into the graph.
  | ({ kind: "add"; edges?: Edge[]; deferred?: Edge[] } & Vertex)
  | ({ kind: "connect" } & Edge)
  | { kind: "disconnect"; id: string }
  | { kind: "move"; id: string; dx: number; dy: number }
  | { kind: "rename"; id: string; name: string }
  | { kind: "set"; id: string; property: string; value: unknown }
  | { kind: "unset"; id: string; property: string }
  | { kind: "remove"; id: string }
  | { kind: "skip"; id: string };
export type CanvasEdit = {
  op: CanvasOp;
  undo?: true;
  rest?: readonly CanvasOp[];
  /** Local only. Each hidden peer wire belongs to the first pending endpoint removal. */
  detachedBy?: ReadonlyMap<string, string>;
};
export type Canvas = {
  nodes: ReadonlyMap<string, Vertex>;
  edges: ReadonlyMap<string, Edge>;
  selection: readonly string[];
  history: readonly (readonly CanvasOp[])[];
};

const ID_MAX = 128;
const RESERVED = new Set(["__proto__", "prototype", "constructor", "id", "from", "to"]);

function id(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > ID_MAX ||
    [...value].some((char) => char.charCodeAt(0) < 32)
  )
    throw new TypeError("Expected stable object ID");
  return value;
}
function properties(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid object properties");
  const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  for (const key of Object.keys(copy)) property(key);
  return copy;
}
function property(value: unknown): string {
  if (typeof value !== "string" || !value.length || value.length > ID_MAX || RESERVED.has(value))
    throw new TypeError("Expected editable property name");
  return value;
}
function jsonValue(value: unknown) {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError("Expected a JSON property value");
  return JSON.parse(encoded) as unknown;
}
function edge(value: Edge): Edge {
  return {
    id: id(value.id),
    from: id(value.from),
    to: id(value.to),
    ...(value.properties !== undefined && { properties: properties(value.properties) }),
  };
}
function vertex(value: Vertex): Vertex {
  if (!Number.isFinite(value.x) || !Number.isFinite(value.y) || typeof value.name !== "string")
    throw new TypeError("Invalid vertex");
  return {
    id: id(value.id),
    x: value.x,
    y: value.y,
    name: value.name,
    ...(value.properties !== undefined && { properties: properties(value.properties) }),
  };
}

// Structural edits depend on both peers carrying deferred wires and
// cancelling their own inverses. Reject older encoders before committing.
export const CANVAS_WIRE_VERSION = 2;
export class CanvasCompatibilityError extends RangeError {
  constructor() {
    super("Incompatible canvas wire version");
    this.name = "CanvasCompatibilityError";
  }
}
function needsWireVersion(op: CanvasOp) {
  return op.kind === "remove" || op.kind === "disconnect" || op.kind === "add";
}
function decode(value: unknown): CanvasEdit {
  const op = value as CanvasOp & { wireVersion?: unknown };
  const key = id(op.id);
  if (needsWireVersion(op) && op.wireVersion !== CANVAS_WIRE_VERSION) throw new CanvasCompatibilityError();
  switch (op.kind) {
    case "add":
      return {
        op: {
          kind: "add",
          ...vertex(op),
          edges: op.edges?.map(edge),
          ...(op.deferred !== undefined && { deferred: op.deferred.map(edge) }),
        },
      };
    case "connect":
      return { op: { kind: "connect", ...edge(op) } };
    case "disconnect":
      return { op: { kind: "disconnect", id: key } };
    case "rename":
      if (typeof op.name === "string") return { op: { kind: "rename", id: key, name: op.name } };
      break;
    case "set":
      return { op: { kind: "set", id: key, property: property(op.property), value: jsonValue(op.value) } };
    case "unset":
      return { op: { kind: "unset", id: key, property: property(op.property) } };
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

export type CanvasValidator = (
  candidate: Canvas,
  previous: Canvas,
  edits: readonly CanvasEdit[],
  origin: "local" | "peer",
) => boolean;
export class CanvasValidationError extends RangeError {
  constructor() {
    super("Canvas validation rejected the batch");
    this.name = "CanvasValidationError";
  }
}

export function mapSelection(ids: readonly string[], state: Pick<Canvas, "nodes" | "edges">) {
  return ids.filter((key) => state.nodes.has(key) || state.edges.has(key));
}

/** The inverse is computed against local state, never accepted as an undo command from a peer. */
export function undo(state: Canvas): CanvasEdit | null {
  const gesture = state.history.at(-1);
  if (!gesture) return null;
  const [op, ...rest] = gesture;
  return { op, undo: true, ...(rest.length && { rest }) };
}

// A peer can take ownership of a field or depend on a node we created.
// Preserve independent inverses. Relative moves still commute.
function field(op: CanvasOp): string | undefined {
  if (op.kind === "rename") return "name";
  if (op.kind === "set" || op.kind === "unset") return op.property;
  return undefined;
}
function safe(inverse: CanvasOp, peer: CanvasOp) {
  if (peer.kind === "skip") return true;
  if (peer.kind === "connect" && inverse.kind === "remove" && incident(peer, inverse.id)) return false;
  if (peer.kind === "remove" && inverse.kind === "connect" && incident(inverse, peer.id)) return false;
  if (peer.id !== inverse.id) return true;
  if (peer.kind === "disconnect" || peer.kind === "add" || peer.kind === "connect") return false;
  if (
    (inverse.kind === "move" && ["x", "y"].includes(field(peer) ?? "")) ||
    (peer.kind === "move" && ["x", "y"].includes(field(inverse) ?? ""))
  )
    return false;
  if (peer.kind === "remove" || inverse.kind === "remove") return false;
  return !(field(peer) && field(peer) === field(inverse));
}
// Gesture inverses are expanded only at the adapter boundary. Each wire
// operation remains a plain delta and can be transformed independently.
function expand(edit: CanvasEdit): readonly CanvasEdit[] {
  return edit.rest ? [edit.op, ...edit.rest].map((op) => ({ op, undo: true })) : [edit];
}

// Use the same field semantics on a visible node and on a node held by
// the local Undo history while its deletion is still in flight.
function updateNode(node: Vertex, op: CanvasOp): Vertex {
  switch (op.kind) {
    case "move":
      return vertex({ ...node, x: node.x + op.dx, y: node.y + op.dy });
    case "rename":
      return vertex({ ...node, name: op.name });
    case "set":
      return op.property === "x" || op.property === "y" || op.property === "name"
        ? vertex({ ...node, [op.property]: op.value } as Vertex)
        : vertex({ ...node, properties: { ...node.properties, [op.property]: op.value } });
    case "unset": {
      if (!Object.hasOwn(node.properties ?? {}, op.property)) return node;
      const { properties, ...rest } = node;
      const props = { ...properties };
      delete props[op.property];
      return vertex({ ...rest, ...(Object.keys(props).length && { properties: props }) });
    }
    default:
      return node;
  }
}

function restoreWire(wire: Edge, peer: CanvasOp): Edge {
  if (wire.id !== peer.id || (peer.kind !== "set" && peer.kind !== "unset")) return wire;
  const props = { ...wire.properties };
  if (peer.kind === "set") props[peer.property] = peer.value;
  else delete props[peer.property];
  return edge({ id: wire.id, from: wire.from, to: wire.to, ...(Object.keys(props).length && { properties: props }) });
}

function connections(op: CanvasOp): readonly Edge[] {
  if (op.kind === "connect") return [op];
  return op.kind === "add" ? (op.edges?.filter((wire) => incident(wire, op.id)) ?? []) : [];
}

// Peer edits still apply to a locally removed object. Update both the inverse
// in history and a restoration already queued for submission.
function restore(op: CanvasOp, peer: CanvasOp, detachedBy?: CanvasEdit["detachedBy"]): CanvasOp {
  if (op.kind === "connect") return { kind: "connect", ...restoreWire(op, peer) };
  if (op.kind === "add") {
    const node = op.id === peer.id ? updateNode(op, peer) : op;
    const active = new Map<string, Edge>(),
      waiting = new Map<string, Edge>();
    function retain(wire: Edge, hidden: boolean) {
      if ((peer.kind === "disconnect" || peer.kind === "remove") && peer.id === wire.id) return;
      (hidden ? waiting : active).set(wire.id, restoreWire(wire, peer));
    }
    for (const wire of op.edges ?? []) retain(wire, peer.kind === "remove" && incident(wire, peer.id));
    for (const wire of op.deferred ?? []) retain(wire, peer.kind !== "add" || !incident(wire, peer.id));
    // Either window may have observed the first removal before making
    // its own. Transfer the common wires to whichever inverse runs last.
    if (peer.kind === "add") {
      for (const wire of peer.deferred ?? []) {
        if (incident(wire, peer.id) && incident(wire, op.id) && !active.has(wire.id)) active.set(wire.id, wire);
      }
    }
    if (detachedBy) {
      for (const wire of connections(peer)) {
        if (detachedBy.get(wire.id) === op.id) active.set(wire.id, edge(wire));
      }
    }
    return {
      kind: "add",
      ...vertex(node),
      edges: [...active.values()],
      ...(waiting.size && { deferred: [...waiting.values()] }),
    };
  }
  return op;
}

function applyOne(state: Canvas, edit: CanvasEdit, origin: "local" | "peer", inverses: CanvasOp[]): Canvas {
  const { op } = edit;
  const nodes = new Map(state.nodes),
    edges = new Map(state.edges),
    key = id(op.id);
  if (op.kind === "set" || op.kind === "unset") property(op.property);
  const node = nodes.get(key),
    wire = edges.get(key);
  let inverse: CanvasOp | undefined;
  function connect(e: Edge) {
    const hidden = origin === "peer" && edit.detachedBy?.get(e.id);
    if (hidden && !nodes.has(hidden)) return false;
    if (!nodes.has(e.from) || !nodes.has(e.to)) throw new RangeError("Missing connection endpoint");
    if (edges.has(e.id) || nodes.has(e.id)) throw new RangeError("Duplicate object ID");
    edges.set(e.id, edge(e));
    return true;
  }
  switch (op.kind) {
    case "add":
      if (node || wire) throw new RangeError("Duplicate object ID");
      nodes.set(key, vertex(op));
      for (const e of connections(op)) connect(e);
      if (op.deferred?.length) {
        const seen = new Set<string>();
        for (const e of op.deferred) {
          if (
            !incident(e, key) ||
            (nodes.has(e.from) && nodes.has(e.to)) ||
            seen.has(e.id) ||
            edges.has(e.id) ||
            nodes.has(e.id)
          )
            throw new RangeError("Invalid deferred connection");
          seen.add(e.id);
        }
      }
      inverse = { kind: "remove", id: key };
      break;
    case "connect":
      if (connect(op)) inverse = { kind: "remove", id: key };
      break;
    case "disconnect":
      if (wire) {
        edges.delete(key);
        inverse = { kind: "connect", ...wire };
      }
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
        nodes.set(key, updateNode(node, op));
        inverse = { ...op, dx: -op.dx, dy: -op.dy };
      }
      break;
    case "rename":
      if (node) {
        nodes.set(key, updateNode(node, op));
        inverse = { ...op, name: node.name };
      }
      break;
    case "set":
      if (node) {
        const old =
          op.property === "x" || op.property === "y" || op.property === "name"
            ? node[op.property]
            : Object.hasOwn(node.properties ?? {}, op.property)
              ? node.properties?.[op.property]
              : undefined;
        nodes.set(key, updateNode(node, op));
        inverse =
          old === undefined
            ? { kind: "unset", id: key, property: op.property }
            : { kind: "set", id: key, property: op.property, value: old };
      } else if (wire) {
        const old = Object.hasOwn(wire.properties ?? {}, op.property) ? wire.properties?.[op.property] : undefined;
        const next = edge({ ...wire, properties: { ...wire.properties, [op.property]: op.value } });
        edges.set(key, next);
        inverse =
          old === undefined
            ? { kind: "unset", id: key, property: op.property }
            : { kind: "set", id: key, property: op.property, value: old };
      }
      break;
    case "unset":
      if (node && Object.hasOwn(node.properties ?? {}, op.property)) {
        const old = node.properties?.[op.property];
        nodes.set(key, updateNode(node, op));
        inverse = { kind: "set", id: key, property: op.property, value: old };
      } else if (wire && Object.hasOwn(wire.properties ?? {}, op.property)) {
        const properties = wire.properties ?? {};
        const old = properties[op.property];
        const props = { ...properties };
        delete props[op.property];
        const { properties: _properties, ...rest } = wire;
        edges.set(key, edge({ ...rest, ...(Object.keys(props).length && { properties: props }) }));
        inverse = { kind: "set", id: key, property: op.property, value: old };
      }
      break;
    case "skip":
      break;
  }
  if (origin === "local" && inverse) inverses.push(inverse);
  // A local cancellation of an already hidden wire has no inverse and
  // receives no sender echo. Remove it from stored and in-progress gestures.
  const cancel = origin === "local" && !node && !wire && (op.kind === "disconnect" || op.kind === "remove");
  const withoutWire = (item: CanvasOp) => (item.kind === "add" ? restore(item, op) : item);
  if (cancel) {
    for (let i = 0; i < inverses.length; i++) inverses[i] = withoutWire(inverses[i]);
  }
  // Never leave half of a dependent gesture on the Undo stack.
  const history =
    origin === "peer"
      ? state.history
          .filter((group) =>
            group.every((item) => safe(item, op) && !(state.edges.has(item.id) && !edges.has(item.id))),
          )
          .map((group) => group.map((item) => restore(item, op, edit.detachedBy)))
      : cancel
        ? state.history.map((group) => group.map(withoutWire))
        : state.history;
  return { nodes, edges, history, selection: mapSelection(state.selection, { nodes, edges }) };
}

export function createCanvasAdapter(validate?: CanvasValidator): Adapter<Canvas, CanvasEdit> {
  function applyBatch(state: Canvas, edits: readonly CanvasEdit[], origin: "local" | "peer"): Canvas {
    if (!edits.length) return state;
    const inverses: CanvasOp[] = [];
    const ops = origin === "local" ? edits.flatMap(expand) : edits;
    let candidate = ops.reduce((next, edit) => applyOne(next, edit, origin, inverses), state);
    if (origin === "local") {
      const undoCount = edits.filter((edit) => edit.undo).length;
      if (undoCount && edits.length !== 1) throw new RangeError("Undo is a separate gesture");
      if (undoCount) candidate = { ...candidate, history: candidate.history.slice(0, -1) };
      else if (inverses.length) candidate = { ...candidate, history: [...candidate.history, inverses.reverse()] };
    }
    if (validate?.(candidate, state, ops, origin) === false) throw new CanvasValidationError();
    return candidate;
  }
  return {
    read(text) {
      const data = JSON.parse(text) as { nodes: Vertex[]; edges: Edge[] };
      if (!data || !Array.isArray(data.nodes) || !Array.isArray(data.edges))
        throw new TypeError("Invalid canvas snapshot");
      const nodes = new Map<string, Vertex>(),
        edges = new Map<string, Edge>();
      for (const value of data.nodes) {
        const n = vertex(value);
        if (nodes.has(n.id)) throw new RangeError("Duplicate object ID");
        nodes.set(n.id, n);
      }
      for (const value of data.edges) {
        const e = edge(value);
        if (nodes.has(e.id) || edges.has(e.id) || !nodes.has(e.from) || !nodes.has(e.to))
          throw new RangeError("Invalid connection");
        edges.set(e.id, e);
      }
      const state = { nodes, edges, history: [], selection: [] } as Canvas;
      if (validate?.(state, state, [], "peer") === false) throw new CanvasValidationError();
      return state;
    },
    write(state) {
      return JSON.stringify({ nodes: ordered(state.nodes.values()), edges: ordered(state.edges.values()) });
    },
    decode,
    expand,
    encode(edit) {
      if (edit.rest) throw new RangeError("Expand the gesture before encoding");
      return needsWireVersion(edit.op) ? { ...edit.op, wireVersion: CANVAS_WIRE_VERSION } : edit.op;
    },
    apply(state, edit, origin) {
      return applyBatch(state, [edit], origin);
    },
    applyBatch,
    superseded(local, mapped) {
      return local.op.kind !== "skip" && mapped.op.kind === "skip";
    },
    rebase(local, peer, previous) {
      // Relative moves commute. For one stable object's property, the first accepted write wins.
      // A peer deletion makes edits to the target or new wires into it inert.
      const a = local.op,
        b = peer.op,
        sameProperty = a.id === b.id && !!field(a) && field(a) === field(b),
        sameAdd = a.id === b.id && a.kind === "add" && b.kind === "add",
        wire = previous?.edges.get(a.id),
        staleTarget =
          (a.id === b.id && (b.kind === "remove" || b.kind === "disconnect")) ||
          (wire && b.kind === "remove" && incident(wire, b.id) && a.kind !== "remove" && a.kind !== "disconnect");
      if (sameProperty || sameAdd || staleTarget || (b.kind === "remove" && a.kind === "connect" && incident(a, b.id)))
        return [{ op: { kind: "skip", id: a.id } }, peer];
      // An explicit wire removal still matters when a concurrent endpoint
      // removal hid the wire. Keep it over a later peer restoration too.
      if (
        (a.kind === "disconnect" || a.kind === "remove") &&
        b.kind === "add" &&
        (b.edges?.some((e) => e.id === a.id) || b.deferred?.some((e) => e.id === a.id))
      )
        return [local, { ...peer, op: restore(b, a) }];
      if (local.undo && (a.kind === "connect" || a.kind === "add")) {
        const restored = restore(a, b, peer.detachedBy);
        // Both endpoints can already be back optimistically. Project the
        // same reconnection into the peer step applied to that local view.
        if (a.kind === "add" && b.kind === "add" && (a.deferred || b.deferred)) {
          return [
            { ...local, op: restored },
            { ...peer, op: restore(b, a) },
          ];
        }
        return [{ ...local, op: restored }, peer];
      }
      if (a.id === b.id && a.kind === "move" && b.kind === "set" && (b.property === "x" || b.property === "y")) {
        const next = { ...a, dx: b.property === "x" ? 0 : a.dx, dy: b.property === "y" ? 0 : a.dy };
        return [next.dx || next.dy ? { ...local, op: next } : { op: { kind: "skip", id: a.id } }, peer];
      }
      if (a.id === b.id && a.kind === "set" && b.kind === "move" && typeof a.value === "number") {
        if (a.property === "x") return [{ ...local, op: { ...a, value: a.value + b.dx } }, peer];
        if (a.property === "y") return [{ ...local, op: { ...a, value: a.value + b.dy } }, peer];
      }
      // The first removed endpoint owns the wire inverse. If both are
      // removed together, reverse-order Undo restores that endpoint last.
      if (a.kind === "remove") {
        let detached: Map<string, string> | undefined;
        for (const wire of connections(b)) {
          if (!incident(wire, a.id) || peer.detachedBy?.has(wire.id)) continue;
          detached ??= new Map(peer.detachedBy);
          detached.set(wire.id, a.id);
        }
        if (detached) return [local, { ...peer, detachedBy: detached }];
      }
      return [local, peer];
    },
  };
}

export const canvas = createCanvasAdapter();
