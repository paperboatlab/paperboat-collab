import {
  Session,
  snapshotWritten,
  STEPS,
  type LiveOptions,
  type Progress,
  type Theirs,
  type Update,
} from "./transport.js";

/** Pure operations on immutable editor states. Rebase returns [local over peer, peer over local].
 * Wire values carry document edits only. Selection and undo history stay with the window. */
export interface Adapter<S, O> {
  read(text: string): S;
  write(state: S): string;
  decode(json: unknown): O;
  encode(op: O): unknown;
  localOnly?(op: O): boolean;
  /** A local command can enqueue several ordinary deltas in one request. */
  expand?(op: O): readonly O[];
  apply(state: S, op: O, origin: "local" | "peer"): S;
  /** Apply one accepted batch atomically, running host validation once on its final candidate. */
  applyBatch?(state: S, ops: readonly O[], origin: "local" | "peer"): S;
  /** A superseded operation needs a recoverable draft before its replacement can be called saved. */
  superseded?(local: O, mapped: O): boolean;
  rebase(local: O, peer: O, previous?: S): [O, O];
}

function applyBatch<S, O>(adapter: Adapter<S, O>, state: S, ops: readonly O[], origin: "local" | "peer") {
  if (adapter.applyBatch) return adapter.applyBatch(state, ops, origin);
  return ops.reduce((next, op) => adapter.apply(next, op, origin), state);
}

type Parts = Record<string, Adapter<unknown, unknown>>;
type States<A extends Parts> = { [K in keyof A]: ReturnType<A[K]["read"]> };
type Edit<A extends Parts> = { [K in keyof A]: { part: K; change: ReturnType<A[K]["decode"]> } }[keyof A];

/** Independent surfaces sharing a revision and a single ordered queue. Hosts can override
 * read/write together to bind the parts to their own file format. */
export function compose<A extends Parts>(parts: A): Adapter<States<A>, Edit<A>> {
  function adapter(part: unknown) {
    if (typeof part !== "string" || !Object.hasOwn(parts, part)) throw new RangeError("Unknown document part");
    return parts[part];
  }
  return {
    read(text) {
      const data = JSON.parse(text);
      return Object.fromEntries(
        Object.entries(parts).map(([k, a]) => {
          if (typeof data[k] !== "string") throw new RangeError("Missing document part");
          return [k, a.read(data[k])];
        }),
      ) as States<A>;
    },
    write(state) {
      return JSON.stringify(Object.fromEntries(Object.entries(parts).map(([k, a]) => [k, a.write(state[k])])));
    },
    decode(json) {
      const { part, change } = json as { part: string; change: unknown };
      return { part, change: adapter(part).decode(change) } as Edit<A>;
    },
    localOnly({ part, change }) {
      return adapter(part).localOnly?.(change) ?? false;
    },
    expand(edit) {
      const { part, change } = edit;
      return (
        adapter(part)
          .expand?.(change)
          .map((change) => ({ part, change }) as Edit<A>) ?? [edit]
      );
    },
    encode({ part, change }) {
      return { part, change: adapter(part).encode(change) };
    },
    apply(state, { part, change }, origin) {
      return { ...state, [part]: adapter(part).apply(state[part], change, origin) };
    },
    applyBatch(state, changes, origin) {
      const byPart = new Map<string, unknown[]>();
      for (const { part, change } of changes as { part: string; change: unknown }[]) {
        const group = byPart.get(part) ?? [];
        group.push(change);
        byPart.set(part, group);
      }
      const next: Record<string, unknown> = { ...state };
      for (const [part, ops] of byPart) {
        const a = adapter(part);
        next[part] = applyBatch(a, next[part], ops, origin);
      }
      return next as States<A>;
    },
    superseded(local, mapped) {
      return adapter(local.part).superseded?.(local.change, mapped.change) ?? false;
    },
    rebase(local, peer, previous) {
      if (local.part !== peer.part) return [local, peer];
      const [a, b] = adapter(local.part).rebase(local.change, peer.change, previous?.[local.part]);
      return [
        { ...local, change: a },
        { ...peer, change: b },
      ] as [Edit<A>, Edit<A>];
    },
  };
}

type Model<S, O> = Omit<Progress, "unconfirmed"> & { base: S; current: S; unconfirmed: { change: O; end: boolean }[] };
export class DocumentSession<S, O> extends Session<Model<S, O>> {
  private model: Model<S, O>;
  private readonly adapter: Adapter<S, O>;
  constructor(options: LiveOptions, adapter: Adapter<S, O>) {
    super(options);
    this.adapter = adapter;
    const base = adapter.read(options.text);
    this.model = { base, current: base, unconfirmed: [], epoch: 0, version: -1, written: -1, closed: false };
  }
  get state() {
    return this.model.current;
  }
  get text() {
    return this.adapter.write(this.state);
  }
  get version() {
    return this.model.version;
  }
  protected get live() {
    return this.model;
  }

  edit(change: O) {
    this.editBatch([change]);
  }
  /** A gesture and its dependent changes must fit one request, including after a reconnect. */
  editBatch(changes: readonly O[]) {
    if (!changes.length) return;
    const pending = changes
      .filter((change) => !this.adapter.localOnly?.(change))
      .flatMap((change) => this.adapter.expand?.(change) ?? [change]);
    if (pending.length > STEPS) throw new RangeError("Batch exceeds the step limit");
    const current = applyBatch(this.adapter, this.state, changes, "local");
    this.model = {
      ...this.model,
      current,
      unconfirmed: [
        ...this.model.unconfirmed,
        ...pending.map((change, i) => ({ change, end: i === pending.length - 1 })),
      ],
    };
    this.after();
  }
  protected put(model: Model<S, O>) {
    const previous = this.state;
    this.model = model;
    if (previous !== this.state) for (const f of this.watched) f(this.text);
    this.after();
  }
  protected confirmed(count: number) {
    return applyBatch(
      this.adapter,
      this.model.base,
      this.model.unconfirmed.slice(0, count).map((x) => x.change),
      "peer",
    );
  }
  protected prefix(count: number) {
    return this.adapter.write(this.confirmed(count));
  }
  /** The first changes, at most `limit` of them, but never less than a whole gesture. */
  protected encode(limit: number) {
    const { unconfirmed } = this.model;
    let count = Math.min(limit, unconfirmed.length);
    while (count > 0 && !unconfirmed[count - 1].end) count--;
    count ||= unconfirmed.findIndex(({ end }) => end) + 1;
    return unconfirmed.slice(0, count).map(({ change }) => this.adapter.encode(change));
  }
  protected set(meta: Update) {
    if ("ack" in meta) {
      this.put({
        ...this.model,
        version: meta.version,
        base: this.confirmed(meta.ack),
        unconfirmed: this.model.unconfirmed.slice(meta.ack),
      });
    } else this.put({ ...this.model, ...meta });
  }
  protected receive(steps: unknown[], model = this.model) {
    let { unconfirmed } = model;
    try {
      const decoded = steps.map((json) => this.adapter.decode(json));
      const base = applyBatch(this.adapter, model.base, decoded, "peer");
      const rebased: O[] = [];
      let lost: string | null = null;
      for (let peer of decoded) {
        unconfirmed = unconfirmed.map(({ change, end }) => {
          const [next, mapped] = this.adapter.rebase(change, peer, model.base);
          if (this.adapter.superseded?.(change, next)) lost ??= this.text;
          peer = mapped;
          return { change: next, end };
        });
        rebased.push(peer);
      }
      let current: S;
      try {
        current = applyBatch(this.adapter, model.current, rebased, "peer");
      } catch {
        // A valid accepted batch can invalidate a pending gesture (e.g. an occupied port).
        if (!unconfirmed.length || !this.adapter.superseded) return null;
        lost = this.text;
        current = base;
        unconfirmed = [];
      }
      return {
        tr: { ...model, base, current, unconfirmed, version: model.version + steps.length },
        lost,
      };
    } catch {
      return null;
    }
  }
  protected whole(snapshot: Theirs, written = snapshotWritten(this.model, snapshot)) {
    const base = this.adapter.read(snapshot.text);
    return {
      ...this.model,
      base,
      current: base,
      unconfirmed: [],
      epoch: snapshot.epoch,
      version: snapshot.version,
      written,
    };
  }
  protected resync(snapshot: Theirs, kept = 0, reopened = false) {
    const written = snapshotWritten(this.model, snapshot, reopened);
    // No operation history across an external replacement. Preserve an ambiguous
    // draft via the host recovery route instead of guessing at offsets in a new file.
    if (this.prefix(kept) !== snapshot.text) {
      return { tr: this.whole(snapshot, written), lost: this.model.unconfirmed.length > kept ? this.text : null };
    }
    const tr = {
      ...this.model,
      base: this.confirmed(kept),
      unconfirmed: this.model.unconfirmed.slice(kept),
      epoch: snapshot.epoch,
      version: snapshot.version,
      written,
    };
    return { tr, lost: null };
  }
  protected giveUp(_count?: number): Model<S, O> {
    return { ...this.model, current: this.model.base, unconfirmed: [] };
  }
}
