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
