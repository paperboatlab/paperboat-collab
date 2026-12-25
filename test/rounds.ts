// Rounds of edits at random for undo.test.ts: two people edit one note live, then the first takes back all they did.
import { type Node, Slice } from "prosemirror-model";
import { TextSelection } from "prosemirror-state";
import { ReplaceStep } from "prosemirror-transform";
import { moveMeta, redo, undo } from "@paperboatlab/collab/rich-text";
import { note, random, schema, Server, text, Writer } from "./writers.ts";

/** What the first (`ada`) or the second person (`bob`) does; the numbers say where, and how much. */
export type Act = ["ada" | "bob", keyof typeof acts, number?, number?, number?];

/**
 * What a round is like. `adds`: Bob only puts something in, and then all of it is judged. `moves`: the same, and Ada
 * only puts in, drags and moves: before any Ctrl Z, too, every letter is then in the note, once. `quoted`: as `adds`,
 * with two lines of the note in a quote, where a change can stay, as a whole: one that made one line of two, which Bob
 * has split again. `edits`: Bob also cuts, drags, makes bold, undoes and redoes; a change of Ada's can stay then, when
 * he has taken out what stood around it, and what both have moved has no one right place. Of the last two only this is
 * judged: both windows have one note, and nothing takes away what isn't Ada's (in `edits`: what is Bob's), until her
 * window has been told that a part of a drag or a move of hers found no place.
 */
export type Kind = "adds" | "moves" | "quoted" | "edits";

/** Every letter of a round is another one, so that it can be told where it went and whose it is. */
export class Round {
  readonly server: Server;
  readonly people: { ada: Writer; bob: Writer };
  readonly owner = new Map<string, "ada" | "bob" | "note">();
  readonly words: string[] = [];
  readonly kind: Kind;
  /** Whether no step may take away what isn't Ada's, also after her window was told such a thing. What is left of a
   *  change that found no place in part can be short of words until the next Ctrl Z. */
  readonly strict: boolean;
  /** The letters that Bob took out himself, or put somewhere else: what becomes of them isn't told by Ada's Ctrl Z. */
  readonly his = new Set<string>();
  /** Whether a drag of Ada's was recorded as more than a cut and a put of the same: what Bob types in it meanwhile
   *  can't go along then, and a window is told. */
  odd = false;
  /** Every letter that the server has had: what was never there isn't missed. */
  readonly had: Set<string>;

  constructor(kind: Kind, strict = kind === "adds" || kind === "moves") {
    this.kind = kind;
    this.strict = strict;
    const line = () => Array.from({ length: 3 }, () => this.word("note", 3)).join(" "),
      lines = note(line(), line(), line(), line()),
      [one, two, three, four] = lines.children;
    this.server = new Server(
      kind === "quoted" ? schema.node("doc", null, [one, schema.node("quote", null, [two, three]), four]) : lines,
    );
    this.people = { ada: new Writer(this.server, 1), bob: new Writer(this.server, 1) };
    this.had = new Set(this.letters(this.server.doc));
  }
  word(who: "ada" | "bob" | "note", length: number) {
    const word = Array.from({ length }, () => {
      const letter = String.fromCharCode(0x4e00 + this.owner.size);
      this.owner.set(letter, who);
      return letter;
    }).join("");
    this.words.push(word);
    return word;
  }
  letters(doc: Node) {
    return [...text(doc)].filter((c) => this.owner.has(c));
  }
  act([who, what, ...n]: Act) {
    const { ada, bob } = this.people;
    if (who === "ada" && what === "send") this.act(["ada", "read"]);
    const was = this.letters(ada.state.doc),
      { length } = bob.live.unconfirmed,
      told = ada.lost,
      queued = ada.live.unconfirmed.length;
    let { doc } = this.server;
    const sent = this.server.log.length;
    acts[what](this, who, n[0] ?? 0, n[1] ?? 0, n[2] ?? 0);
    if (who === "ada" && what === "drag") {
      const [cut, put] = ada.live.unconfirmed.slice(queued);
      if (put?.step instanceof ReplaceStep && cut.inverted instanceof ReplaceStep)
        this.odd ||= put.step.from !== put.step.to || !put.step.slice.eq(cut.inverted.slice);
    }
    if (what === "send")
      for (const step of this.server.log.slice(sent)) {
        const next = step.apply(doc).doc ?? doc,
          now = new Set(this.letters(next));
        // what Bob had unsent can take out more where it goes on: a letter that Ada put in the middle of it
        if (who === "bob") for (const c of this.letters(doc)) if (!now.has(c)) this.his.add(c);
        for (const c of now) this.had.add(c);
        doc = next;
      }
    if (who === "bob" && what !== "read" && what !== "send")
      for (const { inverted } of bob.live.unconfirmed.slice(length))
        if (inverted instanceof ReplaceStep)
          for (const c of inverted.slice.content.textBetween(0, inverted.slice.content.size)) this.his.add(c);
    if (who === "bob" || (what !== "undo" && what !== "read")) return;
    // Ctrl Z takes away only what Ada put in, and what comes in only what Bob took out; else Ada's window is told then
    const now = new Set(this.letters(ada.state.doc)),
      theirs = (c: string) => (this.kind === "edits" ? this.owner.get(c) === "bob" : this.owner.get(c) !== "ada"),
      gone = was.filter((c) => !now.has(c) && theirs(c) && !this.his.has(c));
    if (gone.length && (this.strict ? ada.lost === told : !ada.lost))
      throw new Error(`${what} takes away ${gone.join("")}`);
  }
}
/** The place `n` of those where a caret can stand. */
function place(doc: Node, n: number) {
  const places: number[] = [];
  doc.descendants((block, pos) => {
    if (block.isTextblock) for (let i = 0; i <= block.content.size; i++) places.push(pos + 1 + i);
    return !block.isTextblock;
  });
  return places[n % places.length];
}
const range = (doc: Node, at: number, length: number) => {
  const from = place(doc, at),
    to = Math.min(doc.content.size - 1, from + 1 + (length % 12));
  return TextSelection.between(doc.resolve(from), doc.resolve(to));
};
const acts = {
  type(round: Round, who: "ada" | "bob", at: number, length: number, around: number) {
    const writer = round.people[who];
    writer.select(place(writer.state.doc, at));
    writer.type(`${around & 1 ? " " : ""}${round.word(who, 1 + (length % 3))}${around & 2 ? " " : ""}`);
  },
  goOn(round: Round, who: "ada" | "bob", length: number, before: number) {
    round.people[who].type(`${before & 1 ? " " : ""}${round.word(who, 1 + (length % 3))}`);
  },
  enter(round: Round, who: "ada" | "bob", at: number) {
    const writer = round.people[who];
    writer.select(place(writer.state.doc, at));
    writer.type("\n");
  },
  paste(round: Round, who: "ada" | "bob", at: number, over: number, lines: number) {
    const writer = round.people[who],
      { doc } = writer.state,
      words = Array.from({ length: 1 + (lines % 3) }, () => `${round.word(who, 2)} ${round.word(who, 2)}`);
    writer.apply(
      writer.state.tr.setSelection(
        over % 3 && (who === "ada" ? round.kind !== "moves" : round.kind === "edits")
          ? range(doc, at, over)
          : TextSelection.create(doc, place(doc, at)),
      ),
    );
    writer.apply(writer.state.tr.replaceSelection(new Slice(note(...words).content, 1, 1)).setMeta("paste", true));
  },
  drag(round: Round, who: "ada" | "bob", from: number, length: number, to: number) {
    const writer = round.people[who],
      picked = range(writer.state.doc, from, length),
      slice = picked.content(),
      { tr } = writer.state.apply(writer.state.tr.setSelection(picked)),
      at = place(writer.state.doc, to);
    if (picked.empty || (at >= picked.from && at <= picked.to)) return;
    writer.apply(writer.state.tr.setSelection(picked));
    tr.deleteSelection();
    const there = tr.mapping.map(at);
    tr.replaceRange(there, there, slice);
    writer.apply(tr.setMeta("uiEvent", "drop"));
  },
  /** A whole block goes to another place, as by its handle. */
  move(round: Round, who: "ada" | "bob", which: number, to: number) {
    const { apply, state } = round.people[who],
      blocks: number[] = [],
      gaps: number[] = [];
    state.doc.descendants((node, pos, parent) => {
      if (node.isText) return false;
      if ((parent?.childCount ?? 0) > 1) blocks.push(pos);
      gaps.push(pos, pos + node.nodeSize);
    });
    const from = blocks[which % blocks.length],
      node = from === undefined ? null : state.doc.nodeAt(from),
      at = gaps[to % gaps.length];
    if (!node || (at >= from && at <= from + node.nodeSize)) return;
    const { tr } = state;
    tr.delete(from, from + node.nodeSize);
    apply(tr.insert(tr.mapping.map(at), node).setMeta(moveMeta, true));
  },
  bold(round: Round, who: "ada" | "bob", from: number, length: number) {
    const writer = round.people[who],
      { state } = writer,
      { from: a, to: b } = range(state.doc, from, length),
      { bold } = schema.marks;
    writer.apply(
      state.doc.rangeHasMark(a, b, bold) ? state.tr.removeMark(a, b, bold) : state.tr.addMark(a, b, bold.create()),
    );
  },
  cut(round: Round, who: "ada" | "bob", from: number, length: number) {
    const writer = round.people[who];
    writer.apply(writer.state.tr.setSelection(range(writer.state.doc, from, length)));
    writer.apply(writer.state.tr.deleteSelection());
  },
  /** The next edit is an undo step of its own. */
  rest(round: Round, who: "ada" | "bob") {
    round.people[who].rest();
  },
  undo(round: Round, who: "ada" | "bob") {
    const writer = round.people[who];
    undo(writer.state, writer.apply);
  },
  redo(round: Round, who: "ada" | "bob") {
    const writer = round.people[who];
    redo(writer.state, writer.apply);
  },
  read: (round: Round, who: "ada" | "bob") => round.people[who].read(),
  send: (round: Round, who: "ada" | "bob") => round.people[who].send(),
};

/** Does `all`, takes back all of Ada's, does it again and takes it back once more. What is wrong with the note then, if
 *  anything is. */
export function wrong(all: readonly Act[], kind: Kind, strict?: boolean): string | undefined {
  const round = new Round(kind, strict),
    { ada } = round.people,
    each = (what: "undo" | "redo") => {
      for (let was = ada.state; ; was = ada.state) {
        round.act(["ada", what]);
        if (ada.state === was) return;
      }
    };
  try {
    for (const act of [...all, ["bob", "send"], ["ada", "send"]] as Act[]) round.act(act);
    if (kind === "moves") {
      const letters = round.letters(round.server.doc),
        gone = [...round.owner.keys()].filter((c) => !letters.includes(c));
      const told = ada.lost + round.people.bob.lost;
      if (gone.length && !(round.odd && told)) return `gone before Ctrl Z: ${gone.join("")}`;
      if (new Set(letters).size !== letters.length) return "a letter stands there twice before Ctrl Z";
    }
    for (const when of ["", "again "]) {
      if (when) each("redo");
      each("undo");
      round.act(["ada", "send"]);
      round.act(["bob", "read"]);
      const what = amiss(round);
      if (what) return when + what;
    }
  } catch (e) {
    return `it stops: ${(e as Error).message}`;
  }
}
function amiss(round: Round): string | undefined {
  const { ada, bob } = round.people,
    { doc } = round.server,
    { owner, his, had } = round,
    letters = round.letters(doc).filter((c) => !his.has(c)),
    there = new Set(letters),
    left = letters.filter((c) => owner.get(c) === "ada"),
    due = (c: string) => owner.get(c) !== "ada" && had.has(c) && !his.has(c),
    gone = [...owner.keys()].filter((c) => due(c) && !there.has(c));
  if (!ada.state.doc.eq(doc) || !bob.state.doc.eq(doc)) return "a window has another note";
  if (round.kind !== "adds" && round.kind !== "moves") return;
  if (gone.length) return `gone: ${gone.join("")}`;
  if (left.length) return `left of Ada's: ${left.join("")}`;
  if (there.size !== letters.length) return "a letter stands there twice";
  for (const word of round.words) {
    const at = [...word].filter(due).map((c) => letters.indexOf(c));
    if (at.some((n, i) => i && n < at[i - 1])) return `the letters of a word have changed places: ${word}`;
  }
}

const often: [keyof typeof acts, number][] = [
  ["type", 4],
  ["goOn", 2],
  ["enter", 1],
  ["paste", 3],
  ["drag", 2],
  ["move", 1],
  ["bold", 1],
  ["cut", 1],
  ["rest", 2],
  ["undo", 2],
  ["redo", 1],
  ["read", 3],
  ["send", 4],
];
const adds = new Set<string>(["type", "goOn", "enter", "paste", "rest", "read", "send"]),
  moves = new Set<string>([...adds, "drag", "move"]);
export function made(seed: number, kind: Kind): Act[] {
  const rnd = random(seed),
    any = (n: number) => Math.floor(rnd() * n);
  return Array.from({ length: 5 + any(30) }, (): Act => {
    const who = rnd() < 0.6 ? "ada" : "bob",
      can = often.filter(([what]) =>
        who === "ada" ? kind !== "moves" || moves.has(what) : kind === "edits" || adds.has(what),
      );
    const each = can.flatMap(([what, times]) => Array.from({ length: times }, () => what));
    return [who, each[any(each.length)], any(60), any(60), any(60)];
  });
}

/** The smallest round that is still wrong: `all` without what it doesn't need, and with the smallest numbers. */
export function smallest(all: Act[], kind: Kind): Act[] {
  let now = all;
  for (let again = true; again; ) {
    again = false;
    const better = (next: Act[]) => {
      if (!wrong(next, kind)) return false;
      now = next;
      again = true;
      return true;
    };
    for (let size = now.length >> 1; size; size >>= 1)
      for (let i = 0; i + size <= now.length; ) if (!better(now.toSpliced(i, size))) i++;
    for (let i = 0; i < now.length; i++)
      for (const at of [2, 3, 4])
        for (let n = 0; n < ((now[i][at] as number | undefined) ?? 0); n++) {
          const one = [...now[i]];
          one[at] = n;
          if (better(now.with(i, one as Act))) break;
        }
  }
  return now.map((act) => {
    const short = [...act];
    while (!short.at(-1)) short.pop();
    return short as Act;
  });
}
