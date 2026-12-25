// Two people edit one note live, and the first takes back all they did: nothing of the second one's goes with it, and
// nothing of their own stays. Rounds of edits at random find what breaks that; a round that fails is made as small as it
// gets, and is printed with its seed. More rounds than the few here, or one of them again:
//   UNDO_ROUNDS=240000 node --test test/undo.test.ts
//   UNDO_SEED=17 node --test test/undo.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { type Act, type Kind, made, smallest, wrong } from "./rounds.ts";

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
];
for (const [name, kind, acts] of found) test(name, () => assert.equal(wrong(acts, kind, true), undefined));

const { UNDO_ROUNDS, UNDO_SEED, UNDO_FAILURES = 1 } = process.env;
for (const [kind, few] of [
  ["adds", 800],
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
