/** The host resolves these identities from the authenticated stream and canonical destination. */
export type Destination = { workspace: string; document: string };
export type Scope = Destination & { actor: string; window: string };
export type Position = { session: string; epoch: number; version: number };
/** A write confirms only the requested position in this session's file generation. */
export function matchesPosition(
  expected: { session?: string; epoch: number; version: number },
  actual: { session?: unknown; epoch?: unknown; version?: unknown } | null,
) {
  return (
    !!expected.session &&
    actual?.session === expected.session &&
    actual.epoch === expected.epoch &&
    actual.version === expected.version
  );
}

export type Receipt = Position & { batch?: string; count: number };
export type Entry<T> = { version: number; step: T; by: string; batch?: string };
export type Batch<T> = Position & { batch?: string; steps: readonly T[] };

const key = (scope: Scope) => JSON.stringify([scope.workspace, scope.document, scope.actor, scope.window]);

/** Retain the last accepted prefix even after the last window leaves and the log is discarded. */
export class Receipts {
  private readonly items = new Map<string, Receipt>();
  private readonly limit: number;
  constructor(limit = 2000) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid receipt limit");
    this.limit = limit;
  }
  get(scope: Scope) {
    return this.items.get(key(scope));
  }
  remember(scope: Scope, receipt: Receipt) {
    const id = key(scope);
    this.items.delete(id);
    this.items.set(id, Object.freeze({ ...receipt }));
    if (this.items.size > this.limit) {
      const oldest = this.items.keys().next();
      if (!oldest.done) this.items.delete(oldest.value);
    }
  }
  clear() {
    this.items.clear();
  }
}

export type Delivery<T> =
  | { kind: "accepted"; version: number; from: number }
  | { kind: "duplicate" | "current"; version: number }
  | { kind: "behind"; version: number; steps: Entry<T>[] }
  | { kind: "forbidden" | "invalid" | "rejoin" | "resync" };

/** One instance per open document. No transport, filesystem or editor dependencies.
 * Authorize on every request, including catch-up and retries. The host supplies a fresh
 * session id on reopen and validates the whole candidate before committing it synchronously. */
export class OrderedSession<T> {
  readonly id: string;
  private readonly destination: Destination;
  private readonly allowed: (scope: Scope) => boolean;
  private readonly receipts: Receipts;
  private readonly limit: number;
  private readonly log: Entry<T>[] = [];
  private generation = 1;
  private cursor = 0;
  constructor(
    options: Destination & {
      session: string;
      allowed: (scope: Scope) => boolean;
      receipts?: Receipts;
      limit?: number;
    },
  ) {
    this.destination = { workspace: options.workspace, document: options.document };
    this.id = options.session;
    this.allowed = options.allowed;
    this.receipts = options.receipts ?? new Receipts();
    this.limit = options.limit ?? 2000;
    if (!this.id || !Number.isSafeInteger(this.limit) || this.limit < 0) throw new RangeError("Invalid session");
  }
  get epoch() {
    return this.generation;
  }
  get version() {
    return this.cursor;
  }
  get position(): Position {
    return { session: this.id, epoch: this.epoch, version: this.version };
  }
  reset() {
    this.generation++;
    this.cursor = 0;
    this.log.length = 0;
  }
  /** The document was renamed or moved: the same session, with its steps and versions, is asked for under `document`
   *  from here on. A batch sent before is still known by the steps in the log. */
  moved(document: string) {
    if (!document) throw new RangeError("Invalid session");
    this.destination.document = document;
  }
  permits(scope: Scope) {
    return (
      scope.workspace === this.destination.workspace &&
      scope.document === this.destination.document &&
      this.allowed(scope)
    );
  }
  receipt(scope: Scope) {
    return this.permits(scope) ? this.receipts.get(scope) : undefined;
  }
  submit(scope: Scope, request: Batch<T>, commit: (steps: readonly T[]) => boolean): Delivery<T> {
    if (!this.permits(scope)) return { kind: "forbidden" };
    const { session, epoch, version, steps, batch } = request;
    if (session !== this.id) return { kind: "rejoin" };
    if (epoch !== this.epoch) return { kind: "resync" };
    if (
      !Number.isSafeInteger(version) ||
      version < 0 ||
      version > this.version ||
      !Array.isArray(steps) ||
      (batch !== undefined && (typeof batch !== "string" || !batch.length || batch.length > 128))
    )
      return { kind: "invalid" };
    if (version < this.version) {
      // A retry is identified by its scope, session, epoch, base and nonce. Older
      // clients omit the nonce and learn acceptance from their steps in the log.
      const last = this.receipts.get(scope);
      if (
        batch &&
        last?.session === session &&
        last.epoch === epoch &&
        last.version === version &&
        last.batch === batch &&
        last.count === steps.length
      )
        return { kind: "duplicate", version: version + steps.length };
      const missing = this.version - version;
      if (missing > this.log.length) return { kind: "resync" };
      return { kind: "behind", version: this.version, steps: this.log.slice(-missing) };
    }
    if (!steps.length) return { kind: "current", version };
    if (!commit(steps)) return { kind: "resync" };
    this.receipts.remember(scope, { session, epoch, version, count: steps.length, ...(batch && { batch }) });
    for (const step of steps)
      this.log.push({ version: ++this.cursor, step, by: scope.window, ...(batch && { batch }) });
    if (this.log.length > this.limit) this.log.splice(0, this.log.length - this.limit);
    return { kind: "accepted", from: version + 1, version: this.version };
  }
}
export { common, diff, type Hunk } from "./diff.js";
