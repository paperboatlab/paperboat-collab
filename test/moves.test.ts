// A drag or a moved block that another person's change meets goes in whole or not at all, and where it doesn't go in,
// the words stay at their old place, once.
import assert from "node:assert/strict";
import test from "node:test";
import type { Node } from "prosemirror-model";
import { TextSelection } from "prosemirror-state";
import { note, schema, Server, text, Writer } from "./writers.ts";

const two = (doc: Node) => {
  const server = new Server(doc);
  return { server, ada: new Writer(server, 1), bob: new Writer(server, 1) };
};
/** Where line `n` begins, counted from 0, and the place `at` letters into it. */
const place = (doc: Node, n: number, at = 0) => {
  const starts: number[] = [];
  doc.descendants((block, pos) => {
    if (block.isTextblock) starts.push(pos + 1);
  });
  return starts[n] + at;
};
/** Block `which` goes in front of block `to` (or to the end), as by its handle. */
const move = ({ state, apply }: Writer, which: number, to: number) => {
  const { doc } = state,
    start = (n: number) => doc.content.content.slice(0, n).reduce((at, block) => at + block.nodeSize, 0),
    { tr } = state;
  tr.delete(start(which), start(which + 1));
  apply(tr.insert(tr.mapping.map(start(to)), doc.child(which)));
};
/** What stands from `from` to `to` is dragged to `at`, as ProseMirror drops it. */
const drag = ({ state, apply }: Writer, from: number, to: number, at: number) => {
  const slice = TextSelection.create(state.doc, from, to).content(),
    tr = state.tr.delete(from, to),
    there = tr.mapping.map(at);
  apply(tr.replaceRange(there, there, slice));
};
/** Both send what they have, the one named `first` before the other, and both read. */
const meet = ({ server, ada, bob }: ReturnType<typeof two>, first: "theirs" | "mine") => {
  (first === "theirs" ? bob : ada).send();
  (first === "theirs" ? ada : bob).send();
  ada.read();
  bob.read();
  assert.equal(ada.state.doc.toString(), server.doc.toString());
  assert.equal(bob.state.doc.toString(), server.doc.toString());
  return server.doc.toString().replaceAll("paragraph", "p");
};

const edits: Record<string, (writer: Writer) => void> = {
  types: (w) => {
    w.select(place(w.state.doc, 1, 2));
    w.type("XY");
  },
  "takes letters out": (w) => w.apply(w.state.tr.delete(place(w.state.doc, 1, 1), place(w.state.doc, 1, 3))),
  "makes a word bold": (w) =>
    w.apply(w.state.tr.addMark(place(w.state.doc, 1), place(w.state.doc, 1, 4), schema.marks.bold.create())),
  "presses Enter": (w) => {
    w.select(place(w.state.doc, 1, 2));
    w.type("\n");
  },
};
const moved: Record<string, string> = {
  types: 'doc(p("beXYta gamma"), p("alpha"))',
  "takes letters out": 'doc(p("ba gamma"), p("alpha"))',
  "makes a word bold": 'doc(p(bold("beta"), " gamma"), p("alpha"))',
  "presses Enter": 'doc(p("be"), p("ta gamma"), p("alpha"))',
};
const dragged: Record<string, string> = {
  types: 'doc(p("alpha"), p(" gammabeXYta"))',
  "takes letters out": 'doc(p("alpha"), p(" gammaba"))',
  "makes a word bold": 'doc(p("alpha"), p(" gamma", bold("beta")))',
  "presses Enter": 'doc(p("alpha"), p(" gammabe"), p("ta"))',
};
for (const [does, edit] of Object.entries(edits))
  for (const first of ["theirs", "mine"] as const) {
    const whose = first === "theirs" ? "the change comes first" : "the move comes first";
    test(`a line moved while another person ${does} in it takes that along, when ${whose}`, () => {
      const writers = two(note("alpha", "beta gamma"));
      edit(writers.bob);
      move(writers.ada, 1, 0);
      assert.equal(meet(writers, first), moved[does]);
      assert.equal(writers.ada.lost + writers.bob.lost, 0);
    });
    test(`a word dragged while another person ${does} in it stays in one piece, when ${whose}`, () => {
      const writers = two(note("alpha", "beta gamma")),
        { ada, bob } = writers;
      edit(bob);
      const from = place(ada.state.doc, 1);
      drag(ada, from, from + 4, place(ada.state.doc, 1, 10));
      // a new line in the word can't be dragged along with it: the drag stays out, and her window is told
      const stays = does === "presses Enter" && first === "theirs";
      assert.equal(meet(writers, first), stays ? 'doc(p("alpha"), p("be"), p("ta gamma"))' : dragged[does]);
      assert.equal(ada.lost, stays ? 1 : 0);
      assert.equal(bob.lost, 0);
    });
  }

test("an empty line moved while another person types into it takes the letters along", () => {
  const writers = two(note("", "alpha", "beta"));
  writers.bob.type("new");
  move(writers.ada, 0, 2);
  assert.equal(meet(writers, "theirs"), 'doc(p("alpha"), p("new"), p("beta"))');
});

// Nothing but a line break is dragged, onto an empty line: ProseMirror puts it in over that line.
test("a line break dragged onto a line that another person has typed in leaves their words", () => {
  const writers = two(note("alpha", "beta")),
    { ada, bob, server } = writers;
  ada.type("\n");
  ada.type("\n");
  drag(ada, place(ada.state.doc, 1), place(ada.state.doc, 2), place(ada.state.doc, 0));
  bob.type("new");
  meet(writers, "theirs");
  assert.equal(text(server.doc).replaceAll("\n", ""), "newalphabeta");
  assert.equal(ada.lost, 1);
});

// From the middle of a line into a quote below it, dragged to the start of a later line.
const quoted = () => {
  const paragraph = (t: string) => schema.node("paragraph", null, schema.text(t));
  return two(
    schema.node("doc", null, [
      paragraph("alpha one"),
      schema.node("quote", null, [paragraph("beta two")]),
      paragraph("gamma"),
      paragraph("delta"),
    ]),
  );
};
for (const [where, line, at] of [
  ["the line it goes to", 3, 2],
  ["the quote it takes from", 1, 7],
  ["the line it begins in", 0, 7],
] as const)
  test(`a drag out of a quote leaves each word there once when another person presses Enter in ${where}`, () => {
    const writers = quoted(),
      { ada, bob, server } = writers;
    bob.select(place(bob.state.doc, line, at));
    bob.type("\n");
    const from = place(ada.state.doc, 0, 6);
    drag(ada, from, place(ada.state.doc, 1, 4), place(ada.state.doc, 3));
    meet(writers, "theirs");
    const words = text(server.doc).replaceAll("\n", "");
    for (const word of ["one", "bet", "two"]) assert.equal(words.split(word).length, 2, `${word} in ${words}`);
    assert.equal(ada.lost, 1);
  });

test("a line that another person has deleted doesn't come back with a move of it", () => {
  const writers = two(note("alpha", "beta", "gamma")),
    { ada, bob } = writers;
  bob.apply(bob.state.tr.delete(place(bob.state.doc, 1) - 1, place(bob.state.doc, 2) - 1));
  move(ada, 1, 3);
  assert.equal(meet(writers, "theirs"), 'doc(p("alpha"), p("gamma"))');
  assert.equal(ada.lost, 1);
});

test("what is typed in a moved line before it is sent lands where it was typed", () => {
  const writers = two(note("alpha", "beta two")),
    { ada, bob } = writers;
  bob.select(place(bob.state.doc, 1));
  bob.type("XX");
  move(ada, 1, 0);
  ada.select(place(ada.state.doc, 0, 4));
  ada.type("q");
  assert.equal(meet(writers, "theirs"), 'doc(p("XXbetaq two"), p("alpha"))');
});

test("what is typed behind a drag that stays out goes back with the words", () => {
  const writers = two(note("alpha", "beta gamma")),
    { ada, bob } = writers;
  edits["presses Enter"](bob);
  const from = place(ada.state.doc, 1);
  drag(ada, from, from + 4, place(ada.state.doc, 1, 10));
  ada.select(place(ada.state.doc, 1, 10));
  ada.type("Z");
  assert.equal(meet(writers, "theirs"), 'doc(p("alpha"), p("be"), p("taZ gamma"))');
});

test("the caret goes with the line that it stands in", () => {
  const { ada, bob } = two(note("alpha", "beta two", "gamma"));
  bob.select(place(bob.state.doc, 1, 4));
  move(ada, 1, 3);
  ada.send();
  bob.read();
  bob.type("Z");
  assert.equal(text(bob.state.doc), "alpha\ngamma\nbetaZ two");
});

for (const [side, [a, i], [b, j], gap] of [
  ["start", [0, 3], [1, 2], 3],
  ["end", [1, 2], [2, 3], 0],
] as const)
  test(`a deletion across the ${side} of a line that has moved away takes no line between`, () => {
    const writers = two(note("alpha", "beta", "gamma")),
      { ada, bob, server } = writers;
    bob.apply(bob.state.tr.delete(place(bob.state.doc, a, i), place(bob.state.doc, b, j)));
    move(ada, 1, gap);
    meet(writers, "mine");
    assert.deepEqual(text(server.doc).split("\n").sort(), ["alpha", "beta", "gamma"]);
  });

test("a line put above one that another person has moved away stays where it was put", () => {
  const writers = two(note("alpha", "beta", "gamma")),
    { ada, bob } = writers;
  move(bob, 0, 3);
  move(ada, 1, 0);
  assert.equal(meet(writers, "theirs"), 'doc(p("beta"), p("gamma"), p("alpha"))');
});
