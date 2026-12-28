// A window's side of an ordered document session. Editor states own the pending
// prefix and its inverses. This class owns the stream, requests and recovery.
import { matchesPosition, type Entry, type Receipt } from "./core.js";
import { LIMIT, UNFIT } from "./fit.js";

export type Theirs = { epoch: number; version: number; text: string; doc?: unknown };
export type Progress = {
  epoch: number;
  version: number;
  written: number;
  closed: boolean;
  unconfirmed: readonly object[];
};
// Each epoch opens from disk at version zero. A replacement snapshot can
// already contain later, unwritten edits. Only the writer can confirm those.
export function snapshotWritten(live: Progress, theirs: Theirs, reopened = false) {
  return reopened || live.epoch !== theirs.epoch ? 0 : live.written;
}

export type Update = { ack: number; version: number } | { written: number } | { closed: boolean };
export type Rebased<T> = { tr: T; lost: string | null };

export type LiveRoute = "join" | "steps" | "here" | "leave" | "keep" | "save";
type Fields = Record<string, unknown>;
export type Answer = { status: number; body: Fields | null };
type Snapshot = Fields & Theirs & { session?: string; sequence?: number; receipt?: Receipt };
function snapshot(value: Fields): value is Snapshot {
  const receipt = value.receipt as Partial<Receipt> | undefined;
  return (
    typeof value.text === "string" &&
    Number.isSafeInteger(value.epoch) &&
    Number.isSafeInteger(value.version) &&
    (value.session === undefined || typeof value.session === "string") &&
    (value.sequence === undefined || Number.isSafeInteger(value.sequence)) &&
    (receipt === undefined ||
      (!!receipt &&
        typeof receipt.session === "string" &&
        Number.isSafeInteger(receipt.epoch) &&
        Number.isSafeInteger(receipt.version)))
  );
}
function interval(value: Fields): value is Fields & { version: number; steps: Entry<unknown>[] } {
  return (
    Number.isSafeInteger(value.version) &&
    Array.isArray(value.steps) &&
    value.steps.every((s) => s && Number.isSafeInteger(s.version) && typeof s.by === "string")
  );
}
/** A request to the server; it throws when nothing answers. `keepalive`: the page is going
 *  away, and the request has to outlive it. */
export type Ask = (route: LiveRoute, body: Record<string, unknown>, keepalive?: boolean) => Promise<Answer>;

/** What the document's crumb says. */
export type Head = "saved" | "saving" | "not sent" | "not saved";
export type LiveStatus = {
  joined: boolean;
  /** A sealed document is only looked at: the session says who is here and sends nothing. */
  sealed: boolean;
  head: Head;
  /** Why the file isn't written, when the server said; or, with nothing left to write, what of the typing here the file
   *  could never take. */
  why?: string;
  /** Nothing answers: blocks are closed, what was typed waits. */
  away: boolean;
  /** The document is gone, or was sealed: the app reads it again. */
  gone: boolean;
  /** The workspace isn't shared (any more): the document is saved the way it always was. */
  off: boolean;
  /** The file is in the trash, under the app's name for that: nothing of it is written until it is back. */
  trash?: string;
};

export type LiveOptions = {
  /** The page's name for this window; the server answers only the window that opened its stream. */
  window: string;
  path: string;
  /** The document's text as the page read it. */
  text: string;
  refusal?: (answer: Answer) => "off" | "gone" | undefined;
  ask: Ask;
  /** Whether the server answers now. */
  connected: () => boolean;
  /** Later; the tests run it themselves. */
  later?: (fn: () => void, ms: number) => void;
  /** How long typing is gathered before it is sent. */
  debounceMs?: number;
  /** How long to wait when the server is busy writing the workspace's files. */
  busyMs?: number;
  /** How long to wait before the server is asked again after it refused, or sent too much. */
  slowMs?: number;
  /** How long to wait before words that couldn't be kept are offered again. */
  keepMs?: number;
  /** Words too many to go to the host as a copy: the page has them, for a download. */
  unkept?: (text: string) => void;
};

/** Typing is gathered this long before it is sent: a burst of letters is one request, and what one person types shows
 *  in the other windows letter by letter all the same. */
const DEBOUNCE_MS = 100;
/** The server takes 5000 steps in one request at most; fewer at a time keeps an answer small. */
export const STEPS = 1000;
/** How long it is said at least that something typed here can't be saved. */
const TOLD_MS = 10_000;
/** How long Ctrl S waits for a join before it says that one is on its way. */
const JOIN_MS = 5000;
/** How often an initial join may fail before the document is saved without live editing. */
const REFUSALS = 8;

export abstract class Session<T> {
  private name: string;
  /** The document's name, as the server is asked for it and speaks of it. */
  get path() {
    return this.name;
  }
  protected abstract get live(): Progress;
  abstract get text(): string;
  protected abstract put(tr: T): void;
  protected abstract set(meta: Update): void;
  protected abstract encode(pending: number): unknown[];
  protected abstract receive(steps: unknown[]): Rebased<T> | null;
  protected abstract resync(snapshot: Theirs, kept?: number, reopened?: boolean): Rebased<T>;
  protected abstract whole(snapshot: Theirs): T;
  /** The changes typed here and not sent are given up: the first `count` of them, or all. More may go with them. */
  protected abstract giveUp(count?: number): T | null;
  protected abstract prefix(count: number): string;
  /** Why the file could never hold the text with the first `count` changes, when the page can tell. */
  protected unfitting(_count: number): string | undefined {
    return undefined;
  }
  /** Before anything from outside changes the document: a view tells now of a caret or a letter it hasn't told of yet. */
  protected look() {}
  private readonly refusal?: LiveOptions["refusal"];
  private readonly unkept?: LiveOptions["unkept"];
  private readonly window: string;
  private readonly ask: Ask;
  private readonly connected: () => boolean;
  private readonly later: (fn: () => void, ms: number) => void;
  private readonly debounceMs: number;
  private readonly busyMs: number;
  private readonly slowMs: number;
  private readonly keepMs: number;
  private joined = false;
  private session?: string;
  /** The session the host has now, by its last join: a version is asked of that one, also before the page takes its text. */
  private hosts?: string;
  // Only the last request in flight could have reached disk without an answer. It stays here until one says what became
  // of its steps.
  private sending?: { first: object; batch: string; count: number; epoch: number; version: number };
  /** Events can arrive on the stream before the HTTP reply that gives us their starting document. */
  private early: Record<string, unknown>[] = [];
  private sealed = false;
  private ended = false;
  private gone = false;
  private off = false;
  /** Why the server can't write the file, while it can't. */
  private held: string | undefined;
  /** The trashing that has the file, by the last answer. */
  private trash: string | undefined;
  /** New write requests, stream notices and authoritative joins supersede older HTTP receipts,
   * even when a retry writes the very same version. */
  private writeGeneration = 0;
  private writeSequence = 0;
  /** Words that have no place in the document any more and couldn't be kept as a version yet: nothing is sent until they are. */
  private keeping: { version?: number; text: string }[] = [];
  private keepingNow = false;
  /** Texts with words that Ctrl Z couldn't put back, until each is a version. Sending goes on beside them: no change
   *  took their place, so there is none they have to be kept before. */
  private beside: string[] = [];
  private besideNow = false;
  /** What is said of a change the server can never take, and of its copy. */
  private unfit?: { said: string; copy: string; at: number };
  /** The changes one request takes: fewer while the one that the server can't take is looked for. */
  private most = STEPS;
  /** Such words are on their way to being a version, and still shown (join). */
  private displacing = false;
  private queued = false;
  private running: Promise<void> | undefined;
  private settling: Promise<void> | undefined;
  /** Asked to join again while a join was on its way. */
  private asked = false;
  /** Where the last join said the document is, until the page is there. */
  private said: { epoch: number; version: number; saved: boolean } | undefined;
  private catching = false;
  private restarting: Promise<boolean> | undefined;
  private refusals = 0;
  /** A join that was refused waits to be asked again. */
  private retrying = false;
  private closing: Promise<void> | undefined;
  /** The window shows another document: it leaves this one as soon as nothing waits here. */
  private parked = false;
  /** The server has this window in the document. */
  private here = false;
  private leaving: Promise<void> | undefined;
  // A refused flush must not immediately repeat on every unsaved join.
  private awaitingWrite = false;
  private readonly heard = new Set<(status: LiveStatus) => void>();
  protected readonly watched = new Set<(text: string) => void>();
  private last: LiveStatus | undefined;

  constructor(o: LiveOptions) {
    this.name = o.path;
    this.window = o.window;
    this.ask = async (...request) => {
      try {
        return await o.ask(...request);
      } finally {
        this.look();
      }
    };
    this.connected = o.connected;
    this.later = o.later ?? ((fn, ms) => void setTimeout(fn, ms));
    this.debounceMs = o.debounceMs ?? DEBOUNCE_MS;
    this.busyMs = o.busyMs ?? 250;
    this.slowMs = o.slowMs ?? 1000;
    this.keepMs = o.keepMs ?? 5000;
    this.refusal = o.refusal;
    this.unkept = o.unkept;
  }

  /** Joins the document: the window shows it. */
  start() {
    if (this.parked) return;
    void this.settle();
  }

  /** The window shows the document again: it joins it once more. */
  show() {
    if (this.ended) return;
    this.parked = false;
    this.awaitingWrite = false;
    this.start();
  }

  /**
   * The window shows another document: what was typed goes to the server, and the window leaves the document. The session
   * stays, with its document and history, for when the document shows again. Words that can't be sent keep the window in the
   * document until they are (`again`).
   */
  part(): Promise<void> {
    if (this.ended || this.closing) return Promise.resolve();
    this.parked = true;
    return this.leave();
  }
  private async leave(): Promise<void> {
    if (!this.leaving)
      this.leaving = this.go().finally(() => {
        this.leaving = undefined;
      });
    await this.leaving;
    // A conflicting receipt schedules a join, which itself waits for go().
    if (this.awaitingWrite && this.settling) {
      await this.settling;
      // A clean parked rejoin starts a final, non-flushing leave.
      await this.leaving;
    }
  }
  private async go(): Promise<void> {
    await this.settling; // a join on its way: this window's way into the document
    if (this.ended || !this.here) return;
    if (this.wanted()) await Promise.race([this.pump(), this.wait(this.slowMs)]);
    // shown again while it was leaving: it stays
    if (this.ended || !this.here || !this.parked) return;
    // A version the host doesn't make holds no window: one more try, and its words are with the page.
    if (this.beside.length && !this.live.unconfirmed.length && !this.keeping.length && !this.held && !this.restarting) {
      await Promise.race([this.keepBeside(), this.wait(this.slowMs)]);
      if (this.ended || !this.here || !this.parked) return;
      this.giveBeside();
    }
    // words that couldn't be sent keep the window in the document until they are (after()); in the trash no write is
    // to be heard of
    const trashed = this.trash !== undefined;
    if (this.pending || (this.held && !trashed) || this.restarting) return; // still need to hear when a failed write succeeds
    const generation = ++this.writeGeneration,
      session = this.session,
      { epoch, version } = this.live,
      flush = !this.sealed && !trashed && version !== this.live.written;
    try {
      const reply = await this.ask("leave", {
        window: this.window,
        path: this.path,
        session,
        flush,
        ...(flush && { epoch, version }),
      });
      if (this.ended || this.live.epoch !== epoch || this.session !== session) return;
      // it went to the trash: there is nothing to write first
      if (flush && this.inTrash(reply)) return this.go();
      if (
        reply.status !== 200 ||
        (flush &&
          (!matchesPosition({ session, epoch, version }, reply.body) ||
            typeof reply.body?.saved !== "boolean" ||
            this.live.version !== version))
      ) {
        this.awaitingWrite = true;
        // join() waits for this leave to finish.
        void this.settle();
        return;
      }
      // Stream and HTTP delivery can invert either way. A successful flush
      // already detached us on the host. A failed one kept us subscribed.
      // Resolve conflicting evidence by rejoining before finalizing leave.
      const consistent =
        flush && !reply.body?.saved ? !!this.held : !this.held && this.live.written === this.live.version;
      if (generation !== this.writeGeneration && !consistent) {
        this.awaitingWrite = true;
        void this.settle();
        // The matching receipt proves this prefix even if a different
        // session answers the join. Keep any error until we hear back.
        if (flush && reply.body?.saved) this.set({ written: Math.max(version, this.live.written) });
        return;
      }
      if (reply.body?.saved === false) {
        // A failed flush leaves the window subscribed to the writer's retry.
        if (generation === this.writeGeneration)
          this.held = typeof reply.body.why === "string" ? reply.body.why : "held";
        this.after();
        return;
      }
      this.here = false;
      this.awaitingWrite = false;
      if (flush && generation === this.writeGeneration) this.set({ written: Math.max(version, this.live.written) });
    } catch {
      // A lost flush may have committed. Rejoin before considering it closed.
      if (flush) {
        this.awaitingWrite = true;
        this.away();
      } else this.here = false;
    }
  }

  /** Only a joined, visible document may publish ephemeral positions. */
  get presenceBase() {
    if (!this.here || !this.session || this.parked || this.ended || this.gone || this.off || this.live.closed)
      return undefined;
    const { epoch, version } = this.live;
    return { path: this.path, session: this.session, epoch, version };
  }

  /** The exact optimistic prefix whose reply may still be in transit. */
  get presenceSubmission() {
    const sent = this.sending,
      live = this.live;
    if (sent && sent.version === live.version && sent.epoch === live.epoch && sent.first === live.unconfirmed[0])
      return { batch: sent.batch, count: sent.count };
    return undefined;
  }

  /** The document was renamed or moved: asked for, and heard of, under `path` from here on. The session stays, with
   *  what was typed here and its history; the server's side has it under that name too (OrderedSession.moved). */
  moved(path: string) {
    if (path === this.name) return;
    this.name = path;
    // The name and what is said of the document come by different channels, in either order: what was said under the
    // other name was not taken, so the document is joined again for it.
    if (this.joined || this.settling) this.again();
  }

  subscribe(f: (status: LiveStatus) => void) {
    this.heard.add(f);
    return () => void this.heard.delete(f);
  }
  /** Called with the document's text when it changes by something other than this window's own editing. */
  watch(f: (text: string) => void) {
    this.watched.add(f);
    return () => void this.watched.delete(f);
  }

  status(): LiveStatus {
    const live = this.live;
    const head: Head =
      live.closed && live.unconfirmed.length
        ? "not sent"
        : this.held ||
            this.keeping.length ||
            this.beside.length ||
            this.displacing ||
            (this.trash !== undefined && (live.unconfirmed.length || live.written !== live.version))
          ? "not saved"
          : !this.joined ||
              this.settling ||
              this.early.length ||
              live.unconfirmed.length ||
              live.written !== live.version
            ? "saving"
            : "saved";
    const why =
      this.held ?? (this.unfit && this.unfit.said + (this.keeping.length || this.beside.length ? "" : this.unfit.copy));
    return {
      joined: this.joined,
      sealed: this.sealed,
      head,
      ...(why ? { why } : {}),
      away: live.closed,
      gone: this.gone,
      off: this.off,
      ...(this.trash !== undefined && { trash: this.trash }),
    };
  }

  /** Nothing answers any more: blocks are closed, what was typed waits. */
  away() {
    if (this.ended) return;
    this.look();
    this.set({ closed: true });
  }
  /** The server answers again, or the page's stream opened again: make sure the document is joined and nothing was missed. */
  again() {
    if (this.ended || this.closing) return;
    if (!this.connected()) return this.away();
    this.look();
    // a document that no longer shows is joined again only for the words that wait in it
    if (!this.settling && this.parked && !this.pending && !this.held && this.live.version === this.live.written)
      return this.set({ closed: false });
    void this.rejoin();
    this.set({ closed: false });
    void this.keepAgain();
  }

  /** What the server says of this document (live-head, live-steps, live-resync, live-saved, live-held, live-gone). */
  event(input: Record<string, unknown>) {
    let e = input;
    if (this.ended || e.path !== this.path) return;
    this.look();
    if (e.type === "live-head") {
      const { epoch, version } = e;
      if (typeof epoch !== "number" || typeof version !== "number") return;
      const live = this.live;
      // The writer's reply may still be on its way. Its own steps already
      // check the base version, and a later head can catch any remaining gap.
      if (live.unconfirmed.length) return;
      // An empty interval at the server's head lets the shared session detect
      // a gap with its usual session checks, even on a read-only window.
      if (epoch > live.epoch || (epoch === live.epoch && version > live.version))
        e = { ...e, type: "live-steps", from: version + 1, steps: [] };
      else if (e.saved && epoch === live.epoch && version === live.version && version > live.written)
        e = { ...e, type: "live-saved" };
      else return;
    }
    // A restart can reuse epoch and version numbers. Only the join identifies the new session.
    if (this.settling || this.restarting) return void this.early.push(e);
    if (!this.here || (e.session !== undefined && e.session !== this.session)) return;
    // only a copy that is read and written again speaks of itself
    if (e.session !== undefined) this.trash = undefined;
    if ((e.type === "live-saved" || e.type === "live-held") && e.sequence !== undefined) {
      if (e.epoch !== this.live.epoch || typeof e.sequence !== "number" || e.sequence <= this.writeSequence) return;
      this.writeSequence = e.sequence;
    }
    if (e.type === "live-steps") this.came(e as { epoch: number; from: number; version: number; steps: unknown[] });
    else if (e.type === "live-resync") {
      if (
        typeof e.epoch !== "number" ||
        e.epoch <= this.live.epoch ||
        typeof e.text !== "string" ||
        typeof e.version !== "number"
      )
        return;
      void this.restart(e as Theirs).then(() => this.after());
    } else if (e.type === "live-saved") {
      if (e.epoch !== this.live.epoch || typeof e.version !== "number" || e.version < this.live.written) return;
      // Without a sequence, an older prefix cannot clear a newer failure.
      if (e.sequence === undefined && e.version < this.live.version) {
        if (e.version > this.live.written) this.set({ written: e.version });
        return;
      }
      this.writeGeneration++;
      this.held = undefined;
      this.set({ written: e.version });
    } else if (e.type === "live-held") {
      if (e.epoch !== undefined && e.epoch !== this.live.epoch) return;
      this.writeGeneration++;
      this.held = typeof e.why === "string" ? e.why : "held";
      this.after();
    } else if (e.type === "live-gone") {
      if (typeof e.trash === "string" || this.trash !== undefined) this.lost();
      else this.stop("gone");
    }
  }
  private replay() {
    while (this.here && !this.settling && !this.restarting && this.early.length) {
      const event = this.early.shift();
      if (event) this.event(event);
    }
  }
  /** The others' steps, made on the version this window has. */
  private came(e: { epoch: number; from: number; version: number; steps: unknown[] }) {
    const live = this.live;
    if (e.epoch < live.epoch) return;
    if (
      e.epoch !== live.epoch ||
      e.from !== live.version + 1 ||
      !Array.isArray(e.steps) ||
      e.version !== live.version + e.steps.length
    ) {
      // a gap, or the document was read from the file again: what was missed comes with the next join
      if (e.epoch > live.epoch || e.version > live.version) void this.settle();
      return;
    }
    const got = this.receive(e.steps);
    if (!got) return void this.settle();
    this.rebased(live.version, got);
  }

  /** Words typed here that the server hasn't taken yet. */
  get pending(): boolean {
    return this.live.unconfirmed.length > 0 || this.keeping.length > 0 || this.beside.length > 0;
  }

  /** What was typed here and not sent is given up: the document is what the server has, and the session ends. */
  drop() {
    if (this.ended) return;
    const got = this.giveUp();
    if (got) this.put(got);
    this.giveBeside();
    void this.close();
  }

  /**
   * Ctrl S: what was typed is written to the file now. `saved`: the file holds the text as it is here. `movedOn`: the
   * server took what was typed up to the asking, and the text has changed since, so it isn't `saved`: the newer words
   * are still to be written. Neither: it isn't in the file, and `why` may say what stops it.
   */
  async save(): Promise<{ saved: boolean; movedOn?: boolean; why?: string; trash?: string }> {
    if (this.ended) return { saved: false };
    if (!this.joined) void this.settle();
    let late: Promise<boolean> | undefined;
    for (let sent = 0; ; sent++) {
      // a join on its way, or a document being begun again, is this window's way back in: the answer waits for it
      while ((this.settling || this.restarting) && !this.ended) {
        const on: Promise<unknown> = this.settling ?? (this.restarting as Promise<boolean>);
        late ??= this.wait(JOIN_MS).then(() => true);
        if (await Promise.race([on.then(() => false), late])) return { saved: false, why: "The hub is joining again" };
      }
      if (sent >= 5 || !this.live.unconfirmed.length || this.ended) break;
      if (!this.wanted()) return { saved: false };
      await this.pump();
      if (this.trash !== undefined) return { saved: false, trash: this.trash };
    }
    if (this.ended || this.pending || this.settling || this.restarting) return { saved: false };
    const generation = ++this.writeGeneration,
      session = this.session,
      { epoch, version } = this.live;
    // Nothing waited here when the server was asked. Newer words are no failure of what was asked.
    const since = (wrote: boolean) =>
      !this.held && (this.live.version > version || (wrote && this.pending)) && { movedOn: true };
    try {
      const r = await this.ask("save", { window: this.window, path: this.path, session, epoch, version });
      if (session !== this.session || this.live.epoch !== epoch || this.ended) return { saved: false };
      if (this.inTrash(r)) {
        this.after();
        return { saved: false, trash: this.trash };
      }
      if (r.status === 200) this.trash = undefined;
      // the server's word for what was asked: that much is in the file, whatever has come since
      const wrote = r.status === 200 && r.body?.saved === true && matchesPosition({ session, epoch, version }, r.body);
      // 409: the server is past what was asked
      const took = wrote || r.status === 409;
      if (generation !== this.writeGeneration) {
        const saved = this.live.version === version && this.status().head === "saved";
        return { saved, ...(!saved && took && since(wrote)), ...(this.held && { why: this.held }) };
      }
      if (
        r.status === 409 ||
        (r.status === 200 &&
          (!matchesPosition({ session, epoch, version }, r.body) || typeof r.body?.saved !== "boolean"))
      ) {
        await this.settle();
        const same = session === this.session && this.live.epoch === epoch;
        return { saved: false, ...(took && same && since(false)) };
      }
      if (!wrote && this.live.version !== version) return { saved: false };
      const why = typeof r.body?.why === "string" ? r.body.why : undefined;
      if (wrote) {
        this.held = undefined;
        this.set({ written: Math.max(version, this.live.written) });
      } else if (why) {
        this.held = why;
        this.after();
      }
      const saved = wrote && this.live.version === version && !this.pending && !this.held;
      return { saved, ...(!saved && since(wrote)), ...(why ? { why } : {}) };
    } catch {
      if (
        generation === this.writeGeneration &&
        session === this.session &&
        epoch === this.live.epoch &&
        version === this.live.version
      )
        this.away();
      return { saved: false };
    }
  }

  /** The window shows another document, or goes away (`closing`). What was typed goes to the server first. */
  close(closing = false): Promise<void> {
    if (!this.closing)
      this.closing = (async () => {
        if (!closing && !this.ended) {
          // a document that no longer shows isn't joined again just to leave it
          if (!this.joined && !this.parked) await this.settle();
          this.parked = true;
          await this.leave();
          const unwritten = this.trash === undefined && (this.held || this.live.version > this.live.written);
          if (this.here || this.pending || this.restarting || unwritten) return;
        }
        this.giveBeside();
        this.ended = true;
        if (!this.here) return;
        try {
          await this.ask("leave", { window: this.window, path: this.path, closing }, closing);
        } catch {
          /* nothing answers: the server lets the window go when its stream closes */
        }
        this.here = false;
      })().finally(() => {
        if (!this.ended) this.closing = undefined;
      });
    return this.closing;
  }

  // ── joining, and what was missed meanwhile ──

  /** The server may not have this window in the document any more: its stream is a new one, or a request said so. A
   *  join on its way may have been answered before that, so it is followed by another. */
  private rejoin(): Promise<void> {
    if (this.settling) this.asked = true;
    return this.settle();
  }

  private settle(): Promise<void> {
    if (this.ended) return Promise.resolve();
    if (!this.settling) {
      this.asked = false;
      this.settling = this.join().finally(() => {
        this.settling = undefined;
        if (!this.here) this.early = [];
        this.replay();
        // Not part of the promise above: a leave that waits for that one goes first, and this join waits for it.
        if (this.asked) void this.settle();
        this.after();
      });
      // a page that draws meanwhile shows the join, so it hears of the start too, or it wouldn't hear of the end
      this.tell();
    }
    return this.settling;
  }

  /** The page can get to where a join said later than its answer, or not by it: a document being begun again from an
   *  older answer, or words no version could be made of yet. What is still missing is asked for, and a write the
   *  answer told of is taken once the page is at its version: its own notice counts as heard. */
  private arrived() {
    const said = this.said;
    if (!said || this.ended || !this.here) return;
    const { epoch, version, written } = this.live;
    if (epoch < said.epoch || (epoch === said.epoch && version < said.version)) {
      if (this.catching || this.keeping.length || !this.connected()) return;
      this.catching = true;
      this.later(() => {
        this.catching = false;
        void this.settle();
      }, this.busyMs);
      return;
    }
    this.said = undefined;
    if (said.saved && epoch === said.epoch && said.version > written) this.set({ written: said.version });
  }
  private async join() {
    // shown again while it was leaving: one after the other, so that the leave doesn't come after the join
    await this.leaving;
    if (this.ended) return;
    if (!this.connected()) return this.away();
    let j: Answer;
    try {
      // a document that no longer shows is joined only to send what waits in it: the window still shows its own document
      j = await this.ask("join", {
        window: this.window,
        path: this.path,
        shown: !this.parked,
        receipt: !!this.sending,
        scoped: true,
      });
    } catch {
      return this.away();
    }
    if (this.inTrash(j)) {
      // the server has this window on the copy that waits: it is asked till the file is back
      this.here = true;
      this.joinLater(this.slowMs);
      return;
    }
    // it was in the trash and there is no such file now: deleted for good, though its notice never came
    if (j.status === 404 && this.trash !== undefined) return this.lost();
    if (j.status !== 200) return this.refused(j);
    this.trash = undefined;
    this.refusals = 0;
    if (this.live.closed && this.connected()) this.set({ closed: false });
    const b = j.body ?? {},
      first = !this.joined;
    if (b.sealed) {
      this.writeGeneration++;
      this.joined = this.here = this.sealed = true;
      return;
    }
    if (!snapshot(b)) return this.refused(j);
    this.joined = this.here = true;
    this.hosts = b.session;
    // Words typed here that a new session's text has no place for are a version first, as when a session reads its
    // file again (rebegin): the window shows them till then.
    let kept: string | undefined;
    if (!first && b.session !== this.session && this.displaced(b)) {
      kept = this.text;
      this.displacing = true;
      this.after();
      const done = await this.keep(undefined, kept);
      this.displacing = false;
      if (!done) {
        if (!this.keeping.length) this.hold(kept);
        this.later(() => void this.settle(), this.keepMs);
        return;
      }
      if (this.ended) return;
    }
    const live = this.live;
    // An in-flight batch can be acknowledged after this join was read.
    // Only a new session or epoch can start again at a lower version.
    if (
      !first &&
      b.session === this.session &&
      (b.epoch < live.epoch || (b.epoch === live.epoch && b.version < live.version))
    )
      return;
    this.said = { epoch: b.epoch, version: b.version, saved: b.saved === true };
    // Invalidate outstanding Saves before awaiting any catch-up steps.
    this.writeGeneration++;
    this.held = !b.saved && typeof b.why === "string" ? b.why : undefined;
    const previous = this.session,
      reopened = !first && b.session !== previous;
    this.session = b.session;
    this.writeSequence = b.sequence ?? 0;
    if (first || reopened) {
      this.snapshot(b, previous, b.receipt, reopened, kept);
    } else if (b.epoch !== live.epoch) {
      if (!(await this.restart(b))) return;
    } else if (b.version > live.version) {
      // what was missed, if anything: asked for as steps, so that the history and the words typed here stay
      let r: Answer;
      try {
        r = await this.ask("steps", {
          window: this.window,
          path: this.path,
          session: this.session,
          epoch: live.epoch,
          version: live.version,
          steps: [],
        });
      } catch {
        return this.away();
      }
      const s = r.body ?? {};
      if (r.status === 409 && interval(s)) {
        if (!this.missed(s)) return;
      } else if (r.status === 409 && s.resync && snapshot(s)) {
        if (!(await this.given(s, b.receipt))) return;
      } else if (r.status === 409 && s.busy) this.later(() => void this.settle(), this.busyMs);
      else if (r.status !== 200) this.refused(r);
    }
  }

  /** The server wouldn't take the join: it has no stream of this window (yet), the workspace isn't shared, the document is gone. */
  private refused(r: Answer) {
    const reason = this.refusal?.(r);
    if (reason) return this.stop(reason);
    if (this.ended) return;
    // A stream can take longer to reopen than the first join. Once live, this draft
    // includes peer steps absent from the original disk base. Falling back to a
    // whole-file merge would insert those changes a second time.
    if (this.joined) {
      this.here = false;
      this.away();
    } else if (++this.refusals > REFUSALS) return this.stop("off");
    this.joinLater(r.status >= 500 || r.status === 429 ? this.keepMs : this.slowMs);
  }
  /** One retry waits at a time. Others ask to join too (the page's stream and its timer), and if each refusal began a
   *  retry of its own, they would pile up until one join followed the next. */
  private joinLater(ms: number) {
    if (this.retrying) return;
    this.retrying = true;
    this.later(() => {
      this.retrying = false;
      // a document that no longer shows, and has nothing to send, stays left
      if (this.trash === undefined || !this.parked || this.pending) void this.settle();
    }, ms);
  }
  /** The file was deleted from the trash: nothing of it comes back. Words typed here that no file has are the page's, for
   *  a download. */
  private lost() {
    if (this.live.unconfirmed.length || this.live.written !== this.live.version) this.unkept?.(this.text);
    for (const { text } of this.keeping.splice(0)) this.unkept?.(text);
    for (const text of this.beside.splice(0)) this.unkept?.(text);
    this.trash = undefined;
    this.stop("gone");
  }
  /** Whether an answer says that the file is in the trash. */
  private inTrash(r: Answer): boolean {
    const entry = r.status === 409 ? r.body?.trash : undefined;
    if (typeof entry !== "string") return false;
    this.trash = entry;
    return true;
  }
  private stop(how: "gone" | "off") {
    if (this.ended) return;
    this.ended = true;
    this.gone = how === "gone";
    this.off = how === "off";
    this.after();
  }

  /** The steps this window missed, each with the window that made it: its own among them are what the server took
   *  without saying so. Whether the pump goes on. */
  private missed(b: { version: number; steps: Entry<unknown>[] }): boolean {
    const all = b.steps.filter((s) => s.version > this.live.version);
    const sent = this.sending;
    const mine = (entry: Entry<unknown>) =>
      entry.by === this.window && !!sent && (!entry.batch || entry.batch === sent.batch);
    const ownCount = all.filter(mine).length;
    if (!all.length && b.version <= this.live.version) return true; // nothing new: the answer to an older ask
    // Never partially acknowledge a malformed interval, or another incarnation of this window.
    if (
      !all.length ||
      all.at(-1)?.version !== b.version ||
      (ownCount > 0 && (ownCount !== sent?.count || sent.first !== this.live.unconfirmed[0])) ||
      all.some((entry, i) => entry.version !== this.live.version + i + 1 || (i < ownCount ? !mine(entry) : mine(entry)))
    ) {
      this.later(() => void this.settle(), this.busyMs);
      return false;
    }
    if (ownCount) {
      this.sending = undefined;
      this.set({ ack: ownCount, version: all[ownCount - 1].version });
    }
    if (ownCount === all.length) return true;
    const before = this.live.version,
      got = this.receive(all.slice(ownCount).map((s) => s.step));
    if (!got) {
      this.later(() => void this.settle(), this.busyMs);
      return false;
    }
    this.rebased(before, got);
    return true;
  }

  /** The server gives the document as it has it: its steps didn't fit, or it was read from the file again. */
  private async given(b: Theirs, receipt?: Receipt): Promise<boolean> {
    const live = this.live;
    if (b.epoch < live.epoch) return true;
    if (b.epoch !== live.epoch) return this.restart(b);
    // Streamed edits already rebased the pending batch past this conflict.
    // Retry on that base without changing the last confirmed write.
    if (b.version < live.version) return true;
    this.snapshot(b, this.session, receipt);
    return true;
  }

  /** Whether words typed here would go with `theirs`, a new session's text. The request in question may have made it. */
  private displaced(theirs: Theirs): boolean {
    const sent = this.sending,
      first = this.live.unconfirmed[0];
    if (!first || (sent?.first === first && this.prefix(sent.count) === theirs.text)) return false;
    return this.resync(theirs, undefined, true).lost !== null;
  }

  /** After a restart or a truncated log, only a receipt can identify a batch in a changed document.
   *  Keep an uncertain prefix in Versions and rebase just the later typing on the server's document.
   *  `kept`: words already a version. */
  private snapshot(theirs: Theirs, previous?: string, receipt?: Receipt, reopened = false, kept?: string) {
    const sent = this.sending,
      live = this.live;
    this.sending = undefined;
    // An ACK (including a receipt) advances the base, not the file. Compare the
    // confirmed prefix so a matching file still gets just the unsent tail.
    // Positions from a previous session cannot order a recovery in this one.
    if (reopened) for (const draft of this.keeping) delete draft.version;
    const version = reopened ? undefined : live.version,
      replay = (acknowledged = false) => {
        const got = this.resync(theirs, undefined, reopened);
        if (reopened && (live.version > live.written || acknowledged) && this.prefix(0) !== theirs.text)
          got.lost = this.text;
        this.rebased(version, got, kept);
      };
    if (!sent || live.unconfirmed[0] !== sent.first) return replay();

    const accepted =
      receipt &&
      receipt.session === previous &&
      receipt.epoch === sent.epoch &&
      receipt.version === sent.version &&
      (receipt.batch === undefined || (receipt.batch === sent.batch && receipt.count === sent.count));
    if (!accepted) {
      // Reconstruct both ends of the request. An unchanged base still needs the entire batch.
      const prefix = this.prefix(sent.count);
      if (prefix !== theirs.text) {
        if (this.prefix(0) === theirs.text) return replay();
        const got = this.resync(theirs, sent.count, reopened);
        const draft = reopened && live.version > live.written ? this.text : prefix;
        return this.rebased(undefined, { tr: got.tr, lost: got.lost ?? draft }, kept);
      }
    }
    this.set({ ack: sent.count, version: live.version });
    replay(true);
  }

  /** The server's document is another one than this window's (the file changed on disk, the server started again): what
   *  was typed here is a version of its own first, as what the server had is when the file changes under it. */
  private restart(theirs: Theirs): Promise<boolean> {
    // one at a time: the pump may meet the same change while the document is being begun again
    if (!this.restarting)
      this.restarting = this.rebegin(theirs).finally(() => {
        this.restarting = undefined;
        this.replay();
      });
    return this.restarting;
  }
  private async rebegin(theirs: Theirs): Promise<boolean> {
    const live = this.live;
    this.held = "why" in theirs && typeof theirs.why === "string" ? theirs.why : undefined;
    if (!live.unconfirmed.length) {
      this.put(this.resync(theirs).tr);
      return true;
    }
    const text = this.text;
    const session = this.session,
      recovered = await this.keep(undefined, text);
    if (session !== this.session || this.ended) return false;
    if (recovered) {
      // Only the prefix existed in the version just kept. Later typing is based on that version.
      // A steps reply may also have acknowledged part of that prefix during the wait.
      const last = live.unconfirmed[live.unconfirmed.length - 1],
        kept = this.live.unconfirmed.indexOf(last) + 1;
      if (this.live.unconfirmed.length === kept) this.put(this.whole(theirs));
      else {
        const got = this.resync(theirs, kept);
        this.rebased(undefined, got);
      }
      return true;
    }
    // no version can be made of them now: they go on top of the server's document where they still fit, and wait for
    // another try when some have no place there
    const got = this.resync(theirs);
    if (got.lost !== null) {
      this.hold(got.lost);
      return false;
    }
    this.put(got.tr);
    return true;
  }

  // ── words that have no place in the document any more ──

  /** Kept as a version of their own, before the change that took their place. */
  private async keep(at: number | undefined, words: string): Promise<boolean> {
    const text = words.replace(UNFIT, "");
    // more than a host reads in one request
    if (this.unkept && text.length > 4 * LIMIT) return this.stays(text);
    const session = this.hosts,
      version = session === this.session ? at : undefined; // a place in this page's session is none in the host's new one
    try {
      const r = await this.ask("keep", { window: this.window, path: this.path, session, version, text });
      // the server doesn't have this window in the document: it joins again, and the words are asked for once more
      if (r.status === 409 && !r.body?.busy) void this.rejoin();
      if (r.status === 409) return false;
      if (r.status === 200 && r.body?.kept === true) return true;
    } catch {
      /* nothing answers, or not to that much */
    }
    // One try with more than a file may be: on a slow line, each would take all of it, and nothing else goes meanwhile.
    return !!this.unkept && text.length > LIMIT && this.connected() && this.stays(text);
  }
  /** Words that stay with the page alone, and this person is told. */
  private stays(text: string): true {
    this.unkept?.(text);
    const said = this.unfit?.said ?? "What you typed has no place in this file any more.";
    this.unfit = { said, copy: " Download a copy to keep it.", at: Date.now() };
    return true;
  }
  /** Register the recovery before the transaction can announce Saved or let a parked window leave. */
  private rebased(version: number | undefined, got: Rebased<T>, kept?: string) {
    const lost = got.lost === kept ? null : got.lost;
    if (lost !== null) this.keeping.push({ version, text: lost });
    this.put(got.tr);
    if (lost !== null) void this.keepAgain();
  }
  /** Ctrl Z had to leave a change in the note, and put nothing aside: this person is told. */
  protected tellStayed() {
    // what is said of words whose version isn't made yet stays
    if (this.keeping.length || this.beside.length) return;
    const said = "Ctrl Z couldn't take back a change, as somebody has worked on in it.";
    this.unfit = { said, copy: "", at: Date.now() };
  }
  /** Texts with words that Ctrl Z couldn't put back, each to be a version of its own, and this person is told. */
  protected keepAside(texts: string[]) {
    this.beside.push(...texts);
    this.unfit = {
      said: "Ctrl Z couldn't put some words back.",
      copy: " A version with them is kept.",
      at: Date.now(),
    };
    void this.keepBeside();
  }
  private async keepBeside() {
    if (this.besideNow || this.ended) return;
    this.besideNow = true;
    try {
      while (this.beside.length) {
        const text = this.beside[0];
        if (!(await this.keep(undefined, text))) break;
        // they can have been given up meanwhile
        if (this.beside[0] !== text) continue;
        this.beside.shift();
        // the version is there now: that is said for a while, too
        if (!this.beside.length && this.unfit) this.unfit.at = Date.now();
      }
      if (this.beside.length) this.later(() => void this.keepBeside(), this.keepMs);
    } finally {
      this.besideNow = false;
      this.after();
    }
  }
  /** No version is waited for any more: the words stay with the page, as a closed window's do. */
  private giveBeside() {
    if (!this.beside.length) return;
    for (const text of this.beside.splice(0)) this.unkept?.(text.replace(UNFIT, ""));
    if (this.unfit)
      this.unfit = { ...this.unfit, copy: this.unkept ? " Download a copy to keep it." : "", at: Date.now() };
  }
  private hold(text: string) {
    this.keeping.push({ text });
    this.after();
    this.later(() => void this.keepAgain(), this.keepMs);
  }
  private async keepAgain() {
    if (this.keepingNow || this.ended) return;
    this.keepingNow = true;
    try {
      while (this.keeping.length) {
        const k = this.keeping[0];
        if (!(await this.keep(k.version, k.text))) break;
        this.keeping.shift();
      }
      if (this.keeping.length) this.later(() => void this.keepAgain(), this.keepMs);
    } finally {
      this.keepingNow = false;
      this.after();
    }
  }

  // ── sending what was typed here ──

  private wanted(): boolean {
    return (
      this.here &&
      !this.live.closed &&
      !this.sealed &&
      !this.ended &&
      !this.settling &&
      !this.restarting &&
      !this.keeping.length &&
      this.connected() &&
      this.live.unconfirmed.length > 0
    );
  }
  protected after() {
    // not while the document is being joined or begun again: it isn't yet at what its numbers say
    if (!this.settling && !this.restarting) this.arrived();
    if (this.early.length) return;
    this.kick();
    // a document that no longer shows, with nothing left to send: the window leaves it
    if (
      this.parked &&
      (!this.awaitingWrite || this.live.version === this.live.written) &&
      this.here &&
      this.connected() &&
      !this.settling &&
      !this.restarting &&
      !this.leaving &&
      !this.held &&
      !this.live.unconfirmed.length &&
      !this.keeping.length
    )
      void this.leave();
    this.tell();
  }
  /** Says how the document is now, when it isn't as it was said last. */
  private tell() {
    const s = this.status(),
      l = this.last;
    if (
      l &&
      l.joined === s.joined &&
      l.sealed === s.sealed &&
      l.head === s.head &&
      l.why === s.why &&
      l.away === s.away &&
      l.gone === s.gone &&
      l.off === s.off &&
      l.trash === s.trash
    )
      return;
    this.last = s;
    for (const f of [...this.heard]) f(s);
  }
  /** Typing is gathered for a moment, then sent: one request at a time, each on the version the server has. */
  private kick() {
    if (this.queued || this.running || !this.wanted()) return;
    this.queued = true;
    this.later(() => {
      this.queued = false;
      void this.pump();
    }, this.debounceMs);
  }
  private pump(): Promise<void> {
    if (!this.running)
      this.running = this.run().finally(() => {
        this.running = undefined;
        this.after();
      });
    return this.running;
  }
  private async run() {
    this.most = STEPS;
    while (this.wanted() && (await this.once())) {
      /* what was typed meanwhile goes too */
    }
  }
  /** One request with what waits here. Whether to go on. */
  private async once(): Promise<boolean> {
    const live = this.live,
      mine = this.encode(this.most),
      why = this.unfitting(mine.length),
      last = this.sending;
    // The host would refuse it, and it may be more than a host reads at all.
    if (why) return this.cannot(mine.length, why);
    let r: Answer;
    const session = this.session;
    // The same steps on the same base keep their name: the server knows a batch it has already taken.
    const batch =
      last &&
      last.first === live.unconfirmed[0] &&
      last.count === mine.length &&
      last.epoch === live.epoch &&
      last.version === live.version
        ? last.batch
        : crypto.getRandomValues(new Uint32Array(4)).join("-");
    const sent = {
      first: live.unconfirmed[0],
      batch,
      count: mine.length,
      epoch: live.epoch,
      version: live.version,
    };
    this.sending = sent;
    try {
      r = await this.ask("steps", {
        session,
        batch,
        window: this.window,
        path: this.path,
        epoch: live.epoch,
        version: live.version,
        steps: mine,
      });
    } catch {
      if (this.sending === sent && this.live.epoch === live.epoch) this.away();
      return false;
    }
    if (this.ended || session !== this.session || this.sending !== sent || this.live.epoch !== live.epoch) return false;
    this.sending = undefined;
    const b = r.body ?? {};
    if (r.status === 200) {
      this.trash = undefined;
      // A reconnect may already have confirmed these steps from the log.
      if (this.live.version === live.version && this.live.epoch === live.epoch) {
        if (b.version !== live.version + mine.length || this.live.unconfirmed[0] !== sent.first) {
          this.sending = sent;
          void this.settle();
          return false;
        }
        // what is said of words whose version isn't made yet stays as long as "not saved" does
        if (this.unfit && !this.keeping.length && !this.beside.length && Date.now() - this.unfit.at > TOLD_MS)
          this.unfit = undefined;
        this.set({ ack: mine.length, version: b.version });
      }
      return true;
    }
    if (r.status === 409 && interval(b)) return this.missed(b);
    if (r.status === 409 && b.resync && snapshot(b)) return this.given(b);
    if (r.status === 422) return this.cannot(mine.length, typeof b.why === "string" ? b.why : undefined);
    // Any other answer is about this copy of the request alone. A browser sends a request again when the connection closes
    // before an answer comes, so the server may have taken an earlier copy: the batch is still in question.
    this.sending = sent;
    // in the trash: asked far less often than a busy server, and nobody waits for it
    if (this.inTrash(r)) {
      this.tell();
      await this.wait(this.slowMs);
      return false;
    }
    // a route is writing the workspace's files, or this window has sent more than a person could type: wait, then go on
    if ((r.status === 409 && b.busy) || r.status === 429) {
      await this.wait(r.status === 429 ? this.slowMs : this.busyMs);
      return true;
    }
    // the window's stream is closed on the server, or it isn't in the document any more: it joins again
    if (r.status === 409) {
      void this.settle();
      return false;
    }
    this.refused(r);
    return false;
  }
  /** The server can never take these `count` changes. It may be for one of them alone: those before that one go first.
   *  Then it is given up, with a copy of the page's text, and the page goes on from what the server has. */
  private cannot(count: number, why?: string): boolean {
    if (count > 1 && this.most > 1) {
      this.most = Math.min(this.most, count) >> 1;
      return true;
    }
    this.most = STEPS;
    const lost = this.text,
      tr = this.giveUp(count);
    if (!tr) return false;
    this.unfit = {
      said: `What you typed can't be saved in this file${why ? `: ${why}` : ""}.`,
      copy: why && lost.search(UNFIT) >= 0 ? " A copy without it is kept." : " A copy is kept.",
      at: Date.now(),
    };
    this.rebased(this.live.version, { tr, lost });
    return true;
  }
  private wait(ms: number): Promise<void> {
    return new Promise((done) => this.later(done, ms));
  }
}
