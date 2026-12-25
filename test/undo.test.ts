// Two people edit one note live, and the first takes back all they did: nothing of the second one's goes with it, and
// nothing of their own stays. Rounds of edits at random find what breaks that; a round that fails is made as small as it
// gets, and is printed with its seed. More rounds than the few here, or one of them again:
//   UNDO_ROUNDS=240000 node --test test/undo.test.ts
//   UNDO_SEED=17 node --test test/undo.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { type Node, Schema } from "prosemirror-model";
import { liftTarget } from "prosemirror-transform";
import { moveMeta, redo, undo } from "@paperboatlab/collab/rich-text";
import { type Act, type Kind, made, smallest, wrong } from "./rounds.ts";
import { note, schema, Server, Writer } from "./writers.ts";

/** The smallest rounds that have gone wrong. */
const found: [name: string, kind: Kind, acts: Act[]][] = [
  [
    "Ctrl Z after a paste into a word takes none of what another person has typed there since",
    "adds",
    [
      ["bob", "paste"],
      ["ada", "type", 0, 0, 1],
      ["ada", "paste", 0, 1],
      ["ada", "send"],
      ["bob", "send"],
      ["bob", "type", 1],
    ],
  ],
  [
    "Ctrl Z takes back every letter of a paste that another person has typed into",
    "adds",
    [
      ["ada", "paste", 0, 0, 1],
      ["ada", "send"],
      ["bob", "read"],
      ["bob", "type", 1],
    ],
  ],
  [
    "a passage dragged away goes back once, though another person typed into the line it left",
    "adds",
    [
      ["ada", "drag", 9, 3],
      ["ada", "send"],
      ["bob", "read"],
      ["bob", "type", 1],
    ],
  ],
  [
    "an undo that isn't sent yet keeps what another person typed into the block it takes back",
    "adds",
    [
      ["ada", "move", 0, 3],
      ["bob", "goOn"],
      ["ada", "undo"],
    ],
  ],
  [
    "a change undone, redone and undone again before any of it is sent leaves nothing behind",
    "adds",
    [
      ["ada", "goOn"],
      ["ada", "move", 0, 3],
      ["ada", "undo"],
      ["ada", "redo"],
      ["ada", "undo"],
      ["ada", "goOn"],
      ["bob", "type"],
    ],
  ],
  [
    "Ctrl Z of a drag into a quote takes none of a line that another person has split there",
    "quoted",
    [
      ["ada", "drag", 7, 6, 14],
      ["ada", "send"],
      ["bob", "enter", 13],
    ],
  ],
  [
    "Ctrl Z after a drag and a move that found no place in part takes no word away, not even for one step",
    "quoted",
    [
      ["ada", "drag", 7, 6, 24],
      ["ada", "move", 1],
      ["bob", "paste", 25, 0, 1],
    ],
  ],
  [
    "an undo whose words another person has already pasted over is no error",
    "edits",
    [
      ["ada", "type"],
      ["ada", "send"],
      ["bob", "read"],
      ["ada", "undo"],
      ["bob", "paste", 0, 1],
    ],
  ],
  [
    "a paste over what one dragged, where another has dragged a letter off, takes no line between",
    "edits",
    [
      ["bob", "type", 0, 2],
      ["bob", "send"],
      ["ada", "read"],
      ["bob", "drag", 4],
      ["ada", "drag", 2, 2, 43],
      ["ada", "paste", 42, 1],
    ],
  ],
  [
    "a paste over one's own words takes nothing that was dragged in beside them",
    "edits",
    [
      ["bob", "type"],
      ["bob", "send"],
      ["ada", "read"],
      ["ada", "paste"],
      ["ada", "cut", 6, 3],
      ["ada", "drag", 3, 2, 44],
      ["ada", "paste", 0, 4],
      ["bob", "drag", 42, 1],
    ],
  ],
  [
    "Ctrl Z takes back a paste made before a drag that found no place",
    "adds",
    [
      ["ada", "drag", 12, 3, 24],
      ["ada", "rest"],
      ["ada", "paste", 21, 1],
      ["ada", "send"],
      ["ada", "drag", 20, 1],
      ["bob", "paste", 13, 0, 1],
      ["ada", "undo"],
    ],
  ],
  [
    "Ctrl Z of a paste that another person has dragged a word of to the front takes none of what they typed",
    "edits",
    [
      ["ada", "paste"],
      ["ada", "send"],
      ["ada", "undo"],
      ["bob", "send"],
      ["bob", "drag", 1, 1],
      ["bob", "type", 3, 0, 1],
    ],
  ],
];
for (const [name, kind, acts] of found) test(name, () => assert.equal(wrong(acts, kind, true), undefined));

/** Two windows on `doc`, and what their person and the other one do in them. */
function two(doc: Node) {
  const server = new Server(doc),
    ada = new Writer(server, 1),
    bob = new Writer(server, 1);
  return { server, ada, bob, undo: () => undo(ada.state, ada.apply) };
}

const illustrated = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    image: { group: "inline", inline: true },
    text: { group: "inline" },
  },
});
const typedOver: [what: string, doc: Node, from: number, to: number][] = [
  ["three paragraphs", note("alpha", "beta", "gamma", "delta"), 1, 19],
  [
    "a picture",
    illustrated.node("doc", null, [
      illustrated.node("paragraph", null, [
        illustrated.text("see "),
        illustrated.node("image"),
        illustrated.text(" here"),
      ]),
    ]),
    5,
    6,
  ],
  ["a word", note("see PIC here"), 5, 8],
];
for (const [what, doc, from, to] of typedOver)
  for (const sent of [false, true])
    test(`${what} typed over comes back with Ctrl Z and stays, when another person takes out the letter ${sent ? "first" : "before the undo is sent"}`, () => {
      const { server, ada, bob, undo } = two(doc);
      ada.select(from, to);
      ada.type("x");
      ada.send();
      bob.read();
      if (!sent) undo();
      bob.apply(bob.state.tr.delete(from, from + 1));
      bob.send();
      ada.read();
      if (sent) undo();
      ada.send();
      assert.equal(server.doc.toString(), doc.toString());
      assert.equal(ada.state.doc.toString(), doc.toString());
      assert.equal(ada.lost, 0);
    });

/** A note with a quote of two lines between two others, and where its lines stand. */
const quoted = () => {
  const paragraph = (t: string) => schema.node("paragraph", null, schema.text(t)),
    writers = two(
      schema.node("doc", null, [
        paragraph("top"),
        schema.node("quote", null, [paragraph("one"), paragraph("two")]),
        paragraph("end"),
      ]),
    );
  const lines = (doc: Node, line: string) => {
    const at: number[] = [];
    doc.descendants((node, pos) => {
      if (node.type === schema.nodes.paragraph && node.textContent === line) at.push(pos);
    });
    return at;
  };
  // the second line of the quote goes to the top, as by its handle
  const moveUp = () => {
    const { apply, state } = writers.ada,
      [at] = lines(state.doc, "two"),
      line = state.doc.child(1).child(1);
    apply(
      state.tr
        .delete(at, at + line.nodeSize)
        .insert(0, line)
        .setMeta(moveMeta, true),
    );
  };
  return { ...writers, lines, moveUp };
};

for (const earlier of ["nothing", "a sent letter", "a letter still to be sent"])
  test(`a move whose line can't be taken from its old place doesn't go in, after ${earlier}`, () => {
    const { server, ada, bob, undo, lines, moveUp } = quoted();
    if (earlier !== "nothing") {
      ada.select(lines(ada.state.doc, "end")[0] + 4);
      ada.type("X");
      if (earlier === "a sent letter") ada.send();
      bob.read();
      ada.rest();
    }
    moveUp();
    // the other person lifts "one" out meanwhile, and then the quote can't be left empty
    const range = bob.state.doc.resolve(lines(bob.state.doc, "one")[0] + 1).blockRange();
    assert.ok(range);
    bob.apply(bob.state.tr.lift(range, liftTarget(range) ?? 0));
    bob.send();
    ada.read();
    assert.equal(lines(ada.state.doc, "two").length, 1);
    assert.equal(ada.lost, 1);
    for (let i = 0; i < 3; i++) undo();
    ada.send();
    assert.equal(lines(server.doc, "two").length, 1);
    assert.equal(server.doc.textContent.includes("X"), false);
  });

test("a Ctrl Z of a move that can't take the line from its new place keeps both", () => {
  const { server, ada, bob, undo, lines, moveUp } = quoted();
  moveUp();
  ada.send();
  bob.read();
  undo();
  // the other person puts the moved line in a quote of its own meanwhile: that quote can't be left empty
  const range = bob.state.doc.resolve(1).blockRange();
  assert.ok(range);
  bob.apply(bob.state.tr.wrap(range, [{ type: schema.nodes.quote }]));
  bob.send();
  ada.read();
  assert.equal(lines(ada.state.doc, "two").length, 2);
  redo(ada.state, ada.apply);
  assert.equal(lines(ada.state.doc, "two").length, 2);
  undo();
  ada.send();
  assert.equal(lines(server.doc, "two").length, 2);
});

test("a change that comes in walks no list once for each step still to be sent", () => {
  const { ada, bob } = two(note("a", "b"));
  for (let i = 0; i < 500; i++) ada.type("x");
  bob.select(bob.state.doc.content.size - 1);
  bob.type("y");
  bob.send();
  // copies of a list walk through it, and a queue this long would copy one 500 times over
  const walk = Array.prototype[Symbol.iterator];
  let walked = 0;
  Array.prototype[Symbol.iterator] = function <T>(this: T[]) {
    walked += this.length;
    return walk.call(this) as ArrayIterator<T>;
  };
  try {
    ada.read();
  } finally {
    Array.prototype[Symbol.iterator] = walk;
  }
  assert.ok(walked < 50_000, `${walked} items walked`);
});

const { UNDO_ROUNDS, UNDO_SEED, UNDO_FAILURES = 1 } = process.env;
for (const [kind, few] of [
  ["adds", 800],
  ["moves", 800],
  ["quoted", 200],
  ["edits", 200],
] as const) {
  const first = Number(UNDO_SEED ?? 1),
    rounds = Number(UNDO_ROUNDS ?? (UNDO_SEED ? 1 : few));
  test(`rounds at random (${kind}), ${first} to ${first + rounds - 1}`, () => {
    const failed: string[] = [];
    for (let seed = first; seed < first + rounds && failed.length < Number(UNDO_FAILURES); seed++) {
      const all = made(seed, kind);
      if (!wrong(all, kind)) continue;
      const small = smallest(all, kind);
      failed.push(`seed ${seed}: ${wrong(small, kind)}\n  ${small.map((act) => JSON.stringify(act)).join(",\n  ")}`);
    }
    assert.ok(!failed.length, failed.join("\n"));
  });
}
