import type { OrderedSession, Position, Scope } from "./core.js";

export type Participant = {
  actor: string;
  name: string;
  documents: Iterable<string | null>;
  online: boolean;
  lostAt: number;
};
export type Presence = {
  actor: string;
  name: string;
  state: "here" | "away" | "lost";
  document?: string;
  since?: number;
};

/** Group after visibility filtering. Two hidden paths must not disclose a document count. */
export function people(
  viewer: { actor: string; document: string | null },
  participants: Iterable<Participant>,
  visible: (document: string, actor: string) => boolean,
): Presence[] {
  const all = new Map<
    string,
    { actor: string; name: string; document: string | null; online: boolean; since: number }
  >();
  for (const peer of participants) {
    if (peer.actor === viewer.actor) continue;
    for (const path of peer.documents) {
      const document = path && visible(path, peer.actor) ? path : null;
      const key = JSON.stringify([peer.actor, document]),
        p = all.get(key) ?? { actor: peer.actor, name: peer.name, document, online: false, since: 0 };
      p.online ||= peer.online;
      if (!peer.online) p.since = Math.max(p.since, peer.lostAt);
      all.set(key, p);
    }
  }
  return [...all.values()].map((p) => ({
    actor: p.actor,
    name: p.name,
    state: !p.online ? "lost" : p.document && p.document === viewer.document ? "here" : "away",
    ...(p.document && { document: p.document }),
    ...(!p.online && p.since && { since: p.since }),
  }));
}

export type Range = { anchor: number; head: number };
/** Keep a backwards selection backwards and don't extend it for inserts at its edges. */
export function mapRange(range: Range, map: (pos: number, bias: -1 | 1) => number): Range {
  const { anchor, head } = range;
  const start = map(Math.min(anchor, head), 1);
  if (anchor === head) return { anchor: start, head: start };
  const end = Math.max(start, map(Math.max(anchor, head), -1));
  return anchor < head ? { anchor: start, head: end } : { anchor: end, head: start };
}

/** A text edge, or a point within the node starting at that edge. */
export type Pointer = { pos: number; point?: { x: number; y: number } };
export type TextPresence = { pointer: Pointer | null; selection: Range | null };

const at = (p: unknown, size: number): p is number =>
  typeof p === "number" && Number.isSafeInteger(p) && p >= 0 && p <= size;
const fraction = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 1;

/** Validate against the host's document and discard any extra fields, including claimed identities. */
export function textPresence(value: unknown, size: number): TextPresence | undefined {
  if (!value || typeof value !== "object") return;
  const { pointer, selection } = value as TextPresence;
  if (selection !== null && (!selection || !at(selection.anchor, size) || !at(selection.head, size))) return;
  if (pointer !== null && (!pointer || !at(pointer.pos, size))) return;
  const point = pointer?.point;
  if (point !== undefined && (!point || pointer?.pos === size || !fraction(point.x) || !fraction(point.y))) return;
  return {
    selection: selection && { anchor: selection.anchor, head: selection.head },
    pointer: pointer && { pos: pointer.pos, ...(point ? { point: { x: point.x, y: point.y } } : {}) },
  };
}

export function mapPresence(value: TextPresence, map: (pos: number, bias: -1 | 1) => number): TextPresence {
  return {
    selection: value.selection && mapRange(value.selection, map),
    pointer: value.pointer && { ...value.pointer, pos: map(value.pointer.pos, 1) },
  };
}

type PresenceSource = Position & { path: string; by: string; name: string; color: number };
export type TextPresenceEvent = PresenceSource & { type: "live-presence"; value: TextPresence | null };

/** One relay per workspace. The host supplies the authenticated scope and
 * identity and delivers only to authorized windows displaying this document.
 * Retain routing metadata for departures, never the positions themselves. */
export class TextPresenceRelay {
  private readonly active = new Map<string, { scope: Scope; source: PresenceSource }>();
  private readonly emit: (scope: Scope, event: TextPresenceEvent) => void;

  constructor(emit: (scope: Scope, event: TextPresenceEvent) => void) {
    this.emit = emit;
  }

  receive(
    order: OrderedSession<unknown>,
    scope: Scope,
    identity: { name: string; color: number },
    size: number,
    body: Record<string, unknown>,
  ) {
    if (
      !order.permits(scope) ||
      body.path !== scope.document ||
      body.session !== order.id ||
      body.epoch !== order.epoch ||
      typeof body.version !== "number" ||
      !Number.isSafeInteger(body.version) ||
      body.version < 0 ||
      body.version > order.version
    )
      return;
    let positions: unknown = body;
    if (body.version !== order.version) {
      // A departure has no coordinates and stays valid across edits in this epoch.
      if (body.pointer === null && body.selection === null && !body.submitted)
        return this.clear(scope.window, scope.document);
      const submitted = body.submitted as Record<string, unknown> | undefined;
      const receipt = order.receipt(scope);
      if (
        !submitted ||
        !receipt?.batch ||
        receipt.session !== order.id ||
        receipt.epoch !== order.epoch ||
        receipt.batch !== submitted.batch ||
        receipt.count !== submitted.count ||
        receipt.version !== body.version ||
        receipt.version + receipt.count !== order.version
      )
        return;
      positions = submitted.value;
    }
    const value = textPresence(positions, size);
    if (!value) return;
    if (!value.pointer && !value.selection) return this.clear(scope.window, scope.document);
    const previous = this.active.get(scope.window)?.source;
    if (
      previous &&
      (previous.path !== scope.document || previous.session !== order.id || previous.epoch !== order.epoch)
    ) {
      this.clear(scope.window);
    }
    const source = {
      path: scope.document,
      session: order.id,
      epoch: order.epoch,
      version: order.version,
      by: scope.window,
      name: identity.name,
      color: identity.color,
    };
    this.active.set(scope.window, { scope, source });
    this.emit(scope, { ...source, type: "live-presence", value });
  }

  clear(id: string, document?: string) {
    const entry = this.active.get(id);
    if (!entry || (document !== undefined && entry.source.path !== document)) return;
    const { scope, source } = entry;
    this.active.delete(id);
    this.emit(scope, { ...source, type: "live-presence", value: null });
  }
}
