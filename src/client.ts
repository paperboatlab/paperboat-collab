// A page's side of one shared text file: its session with the host, the edits its view makes and their history, and
// the stream and socket that carry them.
import { historyField, invertedEffects, isolateHistory } from "@codemirror/commands";
import {
  type AnnotationType,
  type ChangeDesc,
  ChangeSet,
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  Prec,
  StateEffect,
  type Text,
  Transaction,
} from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { type CodeChange, follow, type Step } from "./code.js";
import { DocumentSession } from "./document.js";
import { bytes, LIMIT, UNFIT, unfit } from "./fit.js";
import { type Break, type FileText, fileText, formatted, mapBreak, whole } from "./text.js";
import type { Ask, LiveOptions, LiveRoute, Session } from "./transport.js";
import { type SessionConnection, SessionSocket } from "./websocket.js";

const sizes = new WeakMap<Text, number>();
/** The bytes of a text, each line break one. A change leaves most parts of a text as they are: those aren't counted
 *  again. */
function size(text: Text): number {
  let sum = sizes.get(text);
  if (sum === undefined) {
    sum = text.children?.reduce((n, part) => n + size(part) + 1, -1) ?? bytes(text.toString());
    sizes.set(text, sum);
  }
  return sum;
}

/** Changes of the view that its undo history can't be moved over: it begins again with them. */
const afresh = new WeakSet<ChangeSet>();

export class FileTextSession extends DocumentSession<FileText, CodeChange> {
  /** The view the others' changes go in (`followView`). */
  view?: () => EditorView | null;
  constructor(options: LiveOptions) {
    super(options, fileText);
  }
  /** The browser moves the caret for a touch at once, and the view reads it later. A change that came in between would put
   *  the old selection back, and the next letter would take its place. So the view reads it first, as it does at a key. */
  protected look() {
    const view = this.view?.() as (EditorView & { observer: { forceFlush(): void } }) | null | undefined;
    view?.observer.forceFlush();
  }
  editBatch(changes: readonly CodeChange[]) {
    let { doc } = this.state.editor;
    super.editBatch(
      changes.map((op) => {
        const change = op instanceof Transaction ? op.changes : op,
          next = whole(change, doc);
        doc = change.apply(doc);
        return next === change ? op : next;
      }),
    );
  }
  /** The changes typed here that the host hasn't taken yet. */
  get pendingChanges() {
    return this.live.unconfirmed.map(({ change }) => (change instanceof Transaction ? change.changes : change));
  }
  /** The length of the text the host has. */
  get confirmedLength() {
    return this.live.base.editor.doc.length;
  }
  /** The whole text is read only when what was typed, or the size, makes it possible. */
  protected unfitting(count: number) {
    const { unconfirmed } = this.live,
      { editor, bom, endings } = count < unconfirmed.length ? this.confirmed(count) : this.state;
    let possible = size(editor.doc) + (bom ? 3 : 0) + endings.filter((end) => end === "\r\n").length > LIMIT;
    for (const change of this.pendingChanges.slice(0, count))
      change.iterChanges((_a, _b, _c, _d, insert) => {
        possible ||= insert.toString().search(UNFIT) >= 0;
      });
    return possible ? unfit(this.prefix(count)) : undefined;
  }
  /** The view goes on as if somebody else had taken the changes given up back. What was typed after them stays, but not
   *  where it took out something of theirs: that may be their undo, which would put the text they had replaced in twice. */
  protected giveUp(count = Number.POSITIVE_INFINITY) {
    const live = this.live,
      { doc } = live.base.editor,
      typed = this.pendingChanges;
    let gone = typed.slice(0, count).reduce((a, b) => a.compose(b), ChangeSet.empty(doc.length)),
      left = live.unconfirmed.slice(count),
      again = false;
    const rest = typed.slice(count).reduce((a, b) => a.compose(b), ChangeSet.empty(gone.newLength));
    gone.iterChangedRanges((from, to, start, end) => {
      again ||= to > from;
      if (to > from && left.length)
        rest.iterChangedRanges((a, b) => {
          if (start === end || (a < b && a < end && b > start)) left = [];
        }, true);
    }, true);
    if (!left.length) gone = gone.compose(rest);
    const base = fileText.apply(live.base, gone, "peer"),
      update = this.receive([gone.invert(doc).toJSON()], { ...live, base, unconfirmed: left });
    if (!update) return super.giveUp();
    const model = this.ordered({ ...update.tr, base: live.base });
    // the view's history would still bring that text back, too
    if (again && model.current.delta) afresh.add(model.current.delta);
    return { ...model, version: live.version };
  }
  protected receive(steps: unknown[], model = this.live) {
    const update = super.receive(steps, model);
    if (update) update.tr = this.ordered(update.tr);
    return update;
  }
  // Another's insert can separate a CR and an LF which touched only here. The host's order of line ends holds, and
  // the change that updates the view stays as it is, with its history.
  private ordered(model: typeof this.live) {
    const { endings, eol } = model.unconfirmed.reduce((s, { change }) => fileText.apply(s, change, "peer"), model.base);
    return { ...model, current: { ...model.current, endings, eol } };
  }
}

// History maps effects in the edited document. Deleted breaks belong to the result of the inverse, which may be much
// longer than that document.
const restore = StateEffect.define<{ inverse: ChangeDesc; breaks: Break[] }>({
  map({ inverse, breaks }, mapping) {
    if (inverse.length !== mapping.length) return;
    const before = mapping.mapDesc(inverse, true);
    const moved: Break[] = [];
    for (const entry of breaks) {
      const next = mapBreak(entry, before);
      if (next) moved.push(next);
    }
    if (moved.length) return { inverse: inverse.mapDesc(mapping), breaks: moved };
  },
});

// CodeMirror's history keeps the selection of each step, and moves it over what others change. Where all that was
// selected has been replaced, its two ends cross, and the next letter is refused. An undo or redo that brings one back
// leaves a caret, behind what came in.
function uncross({ view }: ViewUpdate) {
  const { ranges, mainIndex } = view.state.selection;
  if (!ranges.some((r) => r.from > r.to)) return;
  view.dispatch({
    selection: EditorSelection.create(
      ranges.map((r) => (r.from > r.to ? EditorSelection.cursor(r.from) : r)),
      mainIndex,
    ),
    annotations: Transaction.addToHistory.of(false),
  });
}
const uncrossed = EditorView.updateListener.of(uncross);

// Enter beside spaces takes them out and begins the new line in one replacement. What others type at its end would
// then go to the new line, into this person's words. So it is sent as two changes: the new line, and then the spaces out.
function apart(change: ChangeSet, { doc, selection }: EditorState) {
  const put: { from: number; to?: number; insert: Text }[] = [],
    out: { from: number; to: number }[] = [];
  change.iterChanges((from, to, _a, _b, insert) => {
    if (insert.lines > 1 && !insert.line(1).length && /^[^\S\n]+$/.test(doc.sliceString(from, to))) {
      // the new line goes where the caret was, so that what others type before the text behind it stays with that text;
      // on a blank line it goes behind all the spaces, and their words stay on the old line
      const line = doc.lineAt(from),
        blank = from === line.from && to === line.to,
        at = blank ? to : (selection.ranges.find((r) => r.from >= from && r.from <= to)?.from ?? from);
      put.push({ from: at, insert });
      if (from < at) out.push({ from, to: at });
      if (at < to) out.push({ from: at, to });
    } else put.push({ from, to, insert });
  });
  if (!out.length) return [change];
  const first = ChangeSet.of(put, change.length);
  const moved = out.map(({ from, to }) => ({ from: first.mapPos(from, 1), to: first.mapPos(to, -1) }));
  return [first, ChangeSet.of(moved, first.newLength)];
}

const past = new Compartment();
/** An undo history with nothing in it, ahead of the one the editor has. */
const none = () =>
  Prec.highest(historyField.init(() => EditorState.create({ extensions: historyField }).field(historyField)));

/** For the view's editor, beside its `history()`: sends what this person types, and keeps the line ends an undo has to
 *  bring back. Changes marked remote are the others' and are neither sent nor undone. */
export function fileTextHistory(session: FileTextSession): Extension {
  return [
    past.of([]),
    EditorState.transactionExtender.of((tr) => (afresh.has(tr.changes) ? { effects: past.reconfigure(none()) } : null)),
    // The editor's history holds whole characters, too: an undo would bring half of one back where another took it out.
    EditorState.transactionFilter.of((tr) => {
      if (!tr.docChanged || tr.annotation(Transaction.remote)) return tr;
      const changes = whole(tr.changes, tr.startState.doc);
      if (changes === tr.changes) return tr;
      const { selection, effects, scrollIntoView } = tr;
      const kept = <T>(type: AnnotationType<T>) => {
        const value = tr.annotation(type);
        return value === undefined ? [] : [type.of(value)];
      };
      const annotations = [...kept(Transaction.userEvent), ...kept(Transaction.addToHistory), ...kept(isolateHistory)];
      return { changes, selection, effects, scrollIntoView, annotations };
    }),
    // An inverse carrying deleted line ends stays apart from typing groups, so its mapping always starts at the same
    // history boundary.
    EditorState.transactionExtender.of((tr) => {
      if (!tr.docChanged || tr.annotation(Transaction.remote)) return null;
      const doc = tr.startState.doc;
      let separate = false;
      tr.changes.iterChangedRanges((from, to) => {
        const first = doc.lineAt(from).number;
        if (first !== doc.lineAt(to).number || (first > 1 && session.state.endings[first - 2] === "\r"))
          separate = true;
      });
      return separate ? { annotations: isolateHistory.of("full") } : null;
    }),
    invertedEffects.of((tr) => {
      const breaks: Break[] = [];
      const doc = tr.startState.doc,
        endings = session.state.endings;
      tr.changes.iterChangedRanges((from, to) => {
        // the CR before, too: removing text can join it with an LF
        const first = doc.lineAt(from).number;
        if (first > 1 && endings[first - 2] === "\r") breaks.push([doc.line(first - 1).to, "\r"]);
        for (let i = first; i < doc.lineAt(to).number; i++) breaks.push([doc.line(i).to, endings[i - 1]]);
      });
      return breaks.length ? [restore.of({ inverse: tr.changes.invertedDesc, breaks })] : [];
    }),
    EditorView.updateListener.of((u) => {
      for (const tr of u.transactions) {
        if (!tr.docChanged || tr.annotation(Transaction.remote)) continue;
        const changes = apart(tr.changes, tr.startState).map((change, i, all) => {
          const breaks: Break[] = [];
          change.iterChanges((_a, _b, from, _to, text) => {
            for (let n = 1; n < text.lines; n++) breaks.push([from + text.line(n).to, session.state.eol]);
          });
          // an undo's line ends are where the whole change leaves them
          if (i === all.length - 1)
            for (const e of tr.effects) if (e.is(restore)) for (const entry of e.value.breaks) breaks.push(entry);
          return formatted(change, breaks);
        });
        session.editBatch(changes);
      }
    }),
    uncrossed,
  ];
}

/** What `followView` needs of a session: a `FileTextSession`, or one of a page's own. */
export type FollowedSession = {
  /** The view the others' changes go in, while it is followed. */
  view?: () => EditorView | null;
  watch(listener: () => void): () => void;
  /** `delta`: the change that made this state; `steps`: the others' changes it is made of, when there are several.
   *  `typed`: where the last letter typed here ended. */
  readonly state: { delta?: ChangeSet | null; steps?: readonly Step[]; editor: { doc: Text }; typed?: number };
};

/** Puts what others change into the view's editor; `reset` when the view has to be made again. */
export function followView(session: FollowedSession, view: () => EditorView | null, reset: () => void) {
  session.view = view;
  const off = session.watch(() => {
    const v = view(),
      { delta, typed } = session.state;
    if (!v || !delta || delta.length !== v.state.doc.length || !delta.apply(v.state.doc).eq(session.state.editor.doc))
      return reset();
    try {
      v.dispatch({
        changes: delta,
        selection: follow(v.state.selection, v.state.doc, delta, session.state.steps ?? [{ delta, typed }]),
        // an editor that sends its changes itself has no `fileTextHistory`, and its history crosses the same way
        effects: v.state.facet(EditorView.updateListener).includes(uncross)
          ? []
          : StateEffect.appendConfig.of(uncrossed),
        filter: false,
        annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)],
      });
    } catch {
      // a failed view update must not leave the previous text labelled Saved
      reset();
    }
  });
  return () => {
    off();
    if (session.view === view) session.view = undefined;
  };
}

/** The page's event stream, as an EventSource is one. */
export type LiveStream = {
  /** 0 connecting, 1 open, 2 closed. */
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((message: { data: string }) => void) | null;
  onerror: (() => void) | null;
  close(): void;
};
const OPEN = 1,
  CLOSED = 2;

/** How a page gets to the host's live routes. By default they are beside the page (`base`); a page whose own server
 *  passes them on brings its own. */
export type Reach = {
  /** The event stream of the window `window`; `actor`: who is signed in. */
  events(window: string, actor?: string): LiveStream;
  /** A `POST` of a live route, answered as `fetch` answers. */
  post(
    route: LiveRoute,
    body: Record<string, unknown>,
    init: { keepalive?: boolean; signal: AbortSignal },
  ): Promise<Pick<Response, "ok" | "status" | "json">>;
  /** The window's WebSocket. */
  socket(window: string): SessionConnection;
};

/** The live routes beside the page, under `base`: what `connect` takes when given `base`, and what a page with a way of
 *  its own for some of the three takes the others from. */
export const reachBeside = (base: string): Reach => ({
  events: (window, actor) =>
    new EventSource(`${base}events?${new URLSearchParams({ ...(actor && { actor }), window })}`) as LiveStream,
  post: (route, body, init) =>
    fetch(base + route, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      ...init,
    }),
  socket(window) {
    const url = new URL(`${base}socket?window=${window}`, location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return new WebSocket(url);
  },
});

export type ConnectOptions<S> = {
  /** The file, as the host names it. */
  path: string;
  /** Who is signed in; the host refuses the stream to another. */
  actor?: string;
  /** The host no longer answers this person: signed out, or the share was started again. What was typed stays here;
   *  `resume` takes it up once they have signed in again. */
  revoked(): void;
  /** For a document that isn't a file's text: its session. It hands `keep` the words it had to give up. */
  open?(options: LiveOptions, keep: (words: string | null | undefined) => void): S;
  /** An event of the host that isn't the session's; true when it was taken. */
  event?(event: Record<string, unknown>): boolean | undefined;
} & (
  | {
      /** Where the live routes are, relative to the page: `live/`. */
      base: string;
      reach?: undefined;
    }
  | { base?: undefined; reach: Reach }
);

/** A window's id, in the form of `crypto.randomUUID`, which a page over plain http at another address has not:
 *  `getRandomValues` it has. */
function windowId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = ((bytes[6] as number) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] as number) & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function connect<S extends Session<unknown> = FileTextSession>(options: ConnectOptions<S>) {
  const { path, revoked } = options,
    reach = options.reach === undefined ? reachBeside(options.base) : options.reach;
  let actor = options.actor,
    closed = false,
    detached = false;
  const id = windowId();
  const open = () => reach.events(id, actor);
  let stream = open();
  const online = () => stream.readyState === OPEN;
  // Words that have no place in the file any more, for the page to offer as a download until the host keeps them.
  const recovery = new Set<string>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  // Recovery writes are serial: note displaced words before they are queued, so that a second loss while the first is
  // being written is offered too.
  const remember = (words: string | null | undefined) => {
    if (words == null || recovery.has(words)) return;
    recovery.add(words);
    changed();
  };

  const fallback: Ask = async (route, body, keepalive) => {
    if (closed) throw new Error("Session closed");
    if (route === "keep" && typeof body.text === "string") remember(body.text);
    const response = await reach.post(route, body, { keepalive, signal: AbortSignal.timeout(15000) });
    if (!closed && (response.status === 401 || response.status === 403)) revoked();
    const answer = await response.json();
    // the host has no stream for this window (it was started again): open one and ask later
    if (!closed && response.status === 409 && answer?.missingWindow) {
      disconnect();
      reconnect();
      throw new Error("Rejoining window");
    }
    if (response.ok) {
      if (route === "join") detached = false;
      if (route === "leave") detached = answer?.saved !== false;
      if (!closed && route === "keep" && answer?.kept === true && recovery.delete(body.text as string)) changed();
    }
    return { status: response.status, body: answer };
  };
  const socket = new SessionSocket({
    online,
    fallback,
    connect: () => reach.socket(id),
    onEvent: (e) => session.event(e),
    recover: () => session.again(),
  });
  const own: LiveOptions = { path, window: id, ask: socket.ask, connected: online, text: "", unkept: remember };
  const session = (options.open?.(own, remember) ?? new FileTextSession(own)) as S;
  function listen() {
    stream.onmessage = (message) => {
      const event = JSON.parse(message.data);
      if (event.type === "revoked") return revoked();
      if (!options.event?.(event)) session.event(event);
    };
    stream.onerror = () => {
      session.away();
      socket.close();
      if (stream.readyState === CLOSED) revoked();
    };
    stream.onopen = () => session.again();
  }
  listen();
  function disconnect() {
    session.away();
    stream.close();
    socket.close();
  }
  function reconnect() {
    if (closed || stream.readyState !== CLOSED || navigator.onLine === false) return;
    stream = open();
    listen();
  }
  window.addEventListener("offline", disconnect);
  window.addEventListener("online", reconnect);
  const retry = setInterval(() => {
    if (online() && session.status().away) session.again();
  }, 1500);

  return {
    session,
    /** Also the presence channel. */
    socket,
    id,
    recovery,
    /** Also hears a recovery text appear or be kept, which changes no status. */
    subscribe(listener: () => void) {
      listeners.add(listener);
      const off = session.subscribe(listener);
      return () => {
        listeners.delete(listener);
        off();
      };
    },
    /** Leaves the file. False when something is not written yet, or could not be just now: the window stays on it. */
    async depart() {
      const { why } = session.status();
      await session.part();
      const status = session.status();
      if (
        detached &&
        !closed &&
        !status.away &&
        !status.off &&
        !status.gone &&
        !session.pending &&
        // a file in the trash has nothing to wait for: what was typed is with the host
        (status.trash !== undefined || (status.head === "saved" && (!status.why || status.why === why)))
      ) {
        await session.close();
        return !closed;
      }
      if (!closed) session.show();
      return false;
    },
    /** After signing in again: opens the stream anew and joins with what was typed. `as` is the actor the host knows
     *  them by now, since a sign-in can make a new one. */
    resume(as?: string) {
      actor = as ?? actor;
      disconnect();
      reconnect();
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(retry);
      window.removeEventListener("offline", disconnect);
      window.removeEventListener("online", reconnect);
      stream.close();
      socket.close();
      void session.close(true);
    },
  };
}
export type Connection<S extends Session<unknown> = FileTextSession> = ReturnType<typeof connect<S>>;
