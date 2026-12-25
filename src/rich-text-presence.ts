import type { Mapping } from "prosemirror-transform";
import type { EditorView } from "prosemirror-view";
import { mapPresence, textPresence, type Pointer, type TextPresence } from "./presence.js";
import type { RichTextSession } from "./rich-text.js";
import type { PresenceChannel } from "./websocket.js";

export type TextPointer = {
  id: string;
  name: string;
  color: string;
  pos: number;
  edge: { left: number; top: number; bottom: number };
};

export type RichTextPresenceOptions = {
  color: (index: number) => string;
  /** Called after each overlay rebuild with viewport edges. An empty set clears all state, including on teardown. */
  textPointers?: (layer: HTMLElement, content: HTMLElement) => (points: TextPointer[]) => void;
  /** Return the node view root for an embedded surface. Other targets use text edges. */
  pointTarget?: (target: Element) => Element | null;
  /** Whether this field inside the editor writes the editor's text, and keeps the editor's selection where its own caret is
   *  (a card's). While another one has the focus (a code block's language) nobody is told of a selection. */
  writes?: (field: Element) => boolean;
  /** Where the text from `from` to `to` (a caret: both the same) is on the screen, when a node view draws it as something
   *  else than text: in viewport pixels, none when it can't be seen. Undefined: it is text. */
  drawn?: (view: EditorView, from: number, to: number) => readonly Box[] | undefined;
  /** Told where the others' selections are in the document, each time one of them or the document has changed: a change
   *  that can be made in more than one way (a block moved past another) can leave alone what somebody writes in. */
  others?: (view: EditorView, selections: readonly { anchor: number; head: number }[]) => void;
};
type Box = { left: number; top: number; right: number; bottom: number };

type Peer = { name: string; color: number; value: TextPresence; expires: number };
const HEARTBEAT = 2000;
const EXPIRY = 6500;

// In prose and code use a text edge. Inside a rendered card, keep the
// fractional offset within its node instead of sending viewport pixels.
function pointerAt(view: EditorView, e: MouseEvent, options: RichTextPresenceOptions): Pointer | null {
  const el = e.target instanceof Element && options.pointTarget?.(e.target);
  if (el) {
    const parent = el.parentNode;
    if (!parent) return null;
    const pos = view.posAtDOM(parent, Array.from(parent.childNodes).indexOf(el), 1);
    const r = el.getBoundingClientRect();
    const unit = (n: number) => Math.max(0, Math.min(1, n));
    return { pos, point: { x: unit((e.clientX - r.left) / r.width), y: unit((e.clientY - r.top) / r.height) } };
  }
  const hit = view.posAtCoords({ left: e.clientX, top: e.clientY });
  return hit ? { pos: hit.pos } : null;
}

function remap(value: TextPresence, mapping: Mapping) {
  const local = mapPresence(value, (pos, bias) => mapping.map(pos, bias));
  if (value.pointer && mapping.mapResult(value.pointer.pos, 1).deleted) local.pointer = null;
  return local;
}

// The overlay is a sibling of the editable root. It never dispatches a
// transaction, modifies a node view or touches the browser selection.
export function attachRichTextPresence(
  view: EditorView,
  session: RichTextSession,
  socket: PresenceChannel,
  options: RichTextPresenceOptions,
) {
  const layer = document.createElement("div");
  layer.className = "peer-layer";
  layer.setAttribute("aria-hidden", "true");
  view.dom.after(layer);
  const render = options.textPointers?.(layer, view.dom);
  const peers = new Map<string, Peer>();
  let pointer: Pointer | null = null;
  let frame = 0,
    timer = 0,
    sent = "",
    lastSent = 0;
  let base = session.presenceBase;
  function publish(force = false) {
    const current = session.presenceBase;
    if (!current) return;
    const { anchor, head } = view.state.selection;
    const at = document.activeElement;
    const writing = at === view.dom || (!!at && view.dom.contains(at) && !!options.writes?.(at));
    const local = { selection: writing ? { anchor, head } : null, pointer };
    // A reply may be delayed after the writer accepted a prefix. Send the
    // positions on both possible bases, never the unsubmitted content.
    const mapping = session.pendingMapping;
    const prefix = session.presenceSubmission;
    const submitted =
      prefix && (local.selection || local.pointer)
        ? { ...prefix, value: remap(local, mapping.slice(prefix.count).invert()) }
        : undefined;
    const data = { ...current, ...remap(local, mapping.invert()), ...(submitted && { submitted }) };
    const key = JSON.stringify(data);
    if (!force && sent === key) return;
    if (!sent && !local.selection && !local.pointer) return;
    if (socket.publish(data)) {
      sent = local.selection || local.pointer ? key : "";
      lastSent = performance.now();
    }
  }
  function schedule() {
    if (timer) return;
    timer = window.setTimeout(
      () => {
        timer = 0;
        publish();
      },
      Math.max(0, 50 + lastSent - performance.now()),
    );
  }

  function tell() {
    options.others?.(
      view,
      [...peers.values()].flatMap((peer) => peer.value.selection ?? []),
    );
  }
  function draw() {
    frame = 0;
    layer.replaceChildren();
    const area = layer.getBoundingClientRect();
    const points: TextPointer[] = [];
    if (!area.width || !area.height) return render?.([]);
    const sx = layer.offsetWidth / area.width,
      sy = layer.offsetHeight / area.height;
    function mark(peer: Peer, kind: string, x: number, y: number, width?: number, height?: number) {
      const el = document.createElement("span");
      el.className = `peer-${kind}`;
      el.style.color = options.color(peer.color);
      el.style.left = `${(x - area.left) * sx}px`;
      el.style.top = `${(y - area.top) * sy}px`;
      if (width !== undefined) el.style.width = `${width * sx}px`;
      if (height !== undefined) el.style.height = `${height * sy}px`;
      if (kind === "pointer" || kind === "caret") el.dataset.name = peer.name;
      layer.append(el);
    }
    for (const [id, peer] of peers) {
      const { selection, pointer } = peer.value;
      if (selection) {
        const { head, anchor } = selection;
        if (anchor !== head) {
          const from = Math.min(head, anchor),
            to = Math.max(head, anchor);
          const node = view.state.doc.nodeAt(from);
          const atom = node?.isAtom && !node.isText && node.nodeSize === to - from && view.nodeDOM(from);
          const boxes = options.drawn?.(view, from, to);
          if (boxes) {
            for (const b of boxes) mark(peer, "selection", b.left, b.top, b.right - b.left, b.bottom - b.top);
          } else if (atom instanceof Element) {
            const r = atom.getBoundingClientRect();
            mark(peer, "selection", r.left, r.top, r.width, r.height);
          } else {
            const start = view.domAtPos(from),
              end = view.domAtPos(to);
            const range = document.createRange();
            range.setStart(start.node, start.offset);
            range.setEnd(end.node, end.offset);
            // DOM ranges include wrapping elements as well as their text.
            const rects = range.getClientRects();
            let painted = 0;
            for (let i = 0; i < rects.length && painted < 256; i++) {
              const r = rects[i];
              if (!r.width || !r.height || r.top > innerHeight || r.bottom < 0) continue;
              const next = rects[i + 1];
              if (next && next.left >= r.left && next.right <= r.right && next.top >= r.top && next.bottom <= r.bottom)
                continue;
              mark(peer, "selection", r.left, r.top, r.width, r.height);
              painted++;
            }
          }
        }
        const boxes = options.drawn?.(view, head, head);
        const edge = boxes ? boxes[0] : view.coordsAtPos(head);
        if (edge) mark(peer, "caret", edge.left, edge.top, undefined, edge.bottom - edge.top);
      }
      if (pointer) {
        const { pos, point } = pointer;
        if (point) {
          const el = view.nodeDOM(pos);
          if (el instanceof Element) {
            const r = el.getBoundingClientRect();
            mark(peer, "pointer", r.left + point.x * r.width, r.top + point.y * r.height);
          }
        } else {
          const r = view.coordsAtPos(pos);
          if (render) points.push({ id, name: peer.name, color: options.color(peer.color), pos, edge: r });
          else mark(peer, "pointer", r.left, (r.top + r.bottom) / 2);
        }
      }
    }
    render?.(points);
  }
  /** Somebody came, went or moved. */
  function changed() {
    tell();
    repaint();
  }
  function repaint() {
    if (!frame) frame = requestAnimationFrame(draw);
  }
  function reset() {
    sent = "";
    render?.([]);
    peers.clear();
    tell();
    layer.replaceChildren();
  }
  const unlisten = socket.listenPresence((e) => {
    if (!e) {
      reset();
      schedule();
      return;
    }
    const current = session.presenceBase;
    if (
      !current ||
      e.path !== current.path ||
      e.session !== current.session ||
      e.epoch !== current.epoch ||
      typeof e.by !== "string"
    )
      return;
    if (e.value === null) {
      peers.delete(e.by);
      changed();
      return;
    }
    if (e.version !== current.version || typeof e.name !== "string" || typeof e.color !== "number") return;
    const mapping = session.pendingMapping;
    const value = textPresence(e.value, Number.MAX_SAFE_INTEGER);
    if (!value) return;
    const local = remap(value, mapping);
    if (!textPresence(local, view.state.doc.content.size)) return;
    peers.set(e.by, { name: e.name, color: e.color, value: local, expires: performance.now() + EXPIRY });
    changed();
  });
  const unobserve = session.observe((changes) => {
    const current = session.presenceBase;
    if (!current || current.session !== base?.session || current.epoch !== base?.epoch) {
      reset();
      pointer = null;
    }
    base = current;
    for (const tr of changes) {
      if (!tr.docChanged) continue;
      for (const peer of peers.values()) peer.value = remap(peer.value, tr.mapping);
      if (pointer) {
        const moved = tr.mapping.mapResult(pointer.pos, 1);
        pointer = moved.deleted ? null : { ...pointer, pos: moved.pos };
      }
    }
    schedule();
    if (peers.size) changed();
  });
  const move = (e: MouseEvent) => {
    pointer = pointerAt(view, e, options);
    schedule();
  };
  const leave = () => {
    pointer = null;
    schedule();
  };
  const resize = new ResizeObserver(repaint);
  resize.observe(view.dom);
  const cancel = new AbortController();
  const opts = { signal: cancel.signal };
  view.dom.addEventListener("mousemove", move, opts);
  view.dom.addEventListener("mouseleave", leave, opts);
  view.dom.addEventListener("focusin", schedule, opts);
  view.dom.addEventListener("focusout", schedule, opts);
  window.addEventListener("scroll", repaint, { ...opts, capture: true });
  window.addEventListener("resize", repaint, opts);
  const heartbeat = setInterval(() => publish(true), HEARTBEAT);
  const sweep = setInterval(() => {
    for (const [id, p] of peers)
      if (p.expires <= performance.now()) {
        peers.delete(id);
        changed();
      }
  }, 500);
  schedule();
  return () => {
    if (base && sent) socket.publish({ ...base, pointer: null, selection: null });
    cancel.abort();
    resize.disconnect();
    unlisten();
    unobserve();
    clearInterval(heartbeat);
    clearInterval(sweep);
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    render?.([]);
    peers.clear();
    tell();
    layer.remove();
  };
}
