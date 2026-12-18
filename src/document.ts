import { Session, type LiveOptions, type Progress, type Theirs, type Update } from "./transport.js";

/** Pure operations on immutable editor states. Rebase returns [local over peer, peer over local].
 * Wire values carry document edits only. Selection and undo history stay with the window. */
export interface Adapter<S, O> {
  read(text: string): S;
  write(state: S): string;
  decode(json: unknown): O;
  encode(op: O): unknown;
  localOnly?(op: O): boolean;
  apply(state: S, op: O, origin: "local" | "peer"): S;
  rebase(local: O, peer: O): [O, O];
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
    encode({ part, change }) {
      return { part, change: adapter(part).encode(change) };
    },
    apply(state, { part, change }, origin) {
      return { ...state, [part]: adapter(part).apply(state[part], change, origin) };
    },
    rebase(local, peer) {
      if (local.part !== peer.part) return [local, peer];
      const [a, b] = adapter(local.part).rebase(local.change, peer.change);
      return [
        { ...local, change: a },
        { ...peer, change: b },
      ] as [Edit<A>, Edit<A>];
    },
  };
}

type Model<S, O> = Omit<Progress, "unconfirmed"> & { base: S; current: S; unconfirmed: { change: O }[] };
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
    const current = this.adapter.apply(this.state, change, "local");
    this.model = {
      ...this.model,
      current,
      unconfirmed: this.adapter.localOnly?.(change) ? this.model.unconfirmed : [...this.model.unconfirmed, { change }],
    };
    this.after();
  }
  protected put(model: Model<S, O>) {
    const previous = this.state;
    this.model = model;
    if (previous !== this.state) for (const f of this.watched) f(this.text);
    this.after();
  }
  private confirmed(count: number) {
    let state = this.model.base;
    for (const { change } of this.model.unconfirmed.slice(0, count)) state = this.adapter.apply(state, change, "peer");
    return state;
  }
  protected prefix(count: number) {
    return this.adapter.write(this.confirmed(count));
  }
  protected encode(limit: number) {
    return this.model.unconfirmed.slice(0, limit).map(({ change }) => this.adapter.encode(change));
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
  protected receive(steps: unknown[]) {
    let { base, current, unconfirmed } = this.model;
    try {
      for (const json of steps) {
        let peer = this.adapter.decode(json);
        base = this.adapter.apply(base, peer, "peer");
        unconfirmed = unconfirmed.map(({ change }) => {
          const [next, mapped] = this.adapter.rebase(change, peer);
          peer = mapped;
          return { change: next };
        });
        current = this.adapter.apply(current, peer, "peer");
      }
    } catch {
      return null;
    }
    return { tr: { ...this.model, base, current, unconfirmed, version: this.version + steps.length }, lost: null };
  }
  protected whole(snapshot: Theirs) {
    const base = this.adapter.read(snapshot.text);
    return {
      ...this.model,
      base,
      current: base,
      unconfirmed: [],
      epoch: snapshot.epoch,
      version: snapshot.version,
      written: snapshot.version,
    };
  }
  protected resync(snapshot: Theirs, kept = 0) {
    // No operation history across an external replacement. Preserve an ambiguous
    // draft via the host recovery route instead of guessing at offsets in a new file.
    if (this.prefix(kept) !== snapshot.text) {
      return { tr: this.whole(snapshot), lost: this.model.unconfirmed.length > kept ? this.text : null };
    }
    const tr = {
      ...this.model,
      base: this.confirmed(kept),
      unconfirmed: this.model.unconfirmed.slice(kept),
      epoch: snapshot.epoch,
      version: snapshot.version,
      written: snapshot.version,
    };
    return { tr, lost: null };
  }
  protected giveUp() {
    return { ...this.model, current: this.model.base, unconfirmed: [] };
  }
}
