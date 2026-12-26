// Ctrl Z of a cut or a paste that reached from a line into a list, a quote or a table, after another person has typed
// in what was left of it. ProseMirror makes such a change as one step that carries the rest of the line along.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { Fragment, type Node, Schema, Slice } from "prosemirror-model";
import { TextSelection } from "prosemirror-state";
import { findWrapping, Transform } from "prosemirror-transform";
import { RichTextSession, undo } from "@paperboatlab/collab/rich-text";
import { note, Server, text, Writer } from "./writers.ts";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    heading: { group: "block", content: "text*" },
    quote: { group: "block", content: "paragraph+" },
    bullet_list: { group: "block", content: "list_item+" },
    list_item: { content: "paragraph+", attrs: { checked: { default: false } } },
    table: { group: "block", content: "table_row+" },
    table_row: { content: "table_cell+" },
    table_cell: { content: "paragraph+", isolating: true },
    code_block: { group: "block", content: "text*", code: true },
    text: {},
  },
  marks: { bold: {} },
});
const { nodes } = schema;
const paragraph = (words: string) => nodes.paragraph.create(null, words ? schema.text(words) : null);

/** A note of every kind of block, each line two words of three letters, no letter twice. */
function start() {
  let next = 0x3400;
  const word = () => String.fromCharCode(next++, next++, next++),
    line = () => `${word()} ${word()}`,
    item = () => nodes.list_item.create(null, paragraph(line())),
    cell = () => nodes.table_cell.create(null, paragraph(line()));
  return nodes.doc.create(null, [
    nodes.heading.create(null, schema.text(line())),
    nodes.bullet_list.create(null, [item(), item()]),
    nodes.quote.create(null, [paragraph(line()), paragraph(line())]),
    nodes.table.create(null, [
      nodes.table_row.create(null, [cell(), cell()]),
      nodes.table_row.create(null, [cell(), cell()]),
    ]),
    nodes.code_block.create(null, schema.text(line())),
    paragraph(line()),
  ]);
}
/** Every place for a caret. A step of the scripts below names one by its number. */
function places(doc: Node) {
  const out: number[] = [];
  doc.descendants((block, pos) => {
    if (block.isTextblock) for (let i = 0; i <= block.content.size; i++) out.push(pos + 1 + i);
    return !block.isTextblock;
  });
  return out;
}
const at = (doc: Node, n: number) => places(doc)[n % places(doc).length];
const selected = (doc: Node, n: number, length: number) => {
  const from = at(doc, n),
    to = Math.min(doc.content.size - 1, from + 1 + (length % 14));
  return TextSelection.between(doc.resolve(from), doc.resolve(to));
};

/** `ada` cuts or pastes, `bob` types, presses Enter or pastes where she has. */
type Act = ["ada" | "bob", "cut" | "paste" | "type" | "enter" | "send", number?, number?, number?];
function run(acts: Act[]) {
  const server = new Server(start()),
    people = { ada: new Writer(server, 1), bob: new Writer(server, 1) };
  let next = 0x4e00;
  const hers = new Set<string>(),
    word = (who: "ada" | "bob", length: number) => {
      const letters = String.fromCharCode(...Array.from({ length }, () => next++));
      if (who === "ada") for (const c of letters) hers.add(c);
      return letters;
    };
  for (const [who, what, n = 0, m = 0, k = 0] of acts) {
    const writer = people[who],
      apply = writer.apply;
    if (what === "send") writer.send();
    else if (what === "cut") {
      apply(writer.state.tr.setSelection(selected(writer.state.doc, n, m)));
      apply(writer.state.tr.deleteSelection());
    } else if (what === "type") {
      writer.select(at(writer.state.doc, n));
      writer.type(word(who, 1 + (m % 3)));
    } else if (what === "enter") {
      writer.select(at(writer.state.doc, n));
      writer.type("\n");
    } else {
      // two lines, or a list between two lines; over selected words when `m` says so
      const { doc } = writer.state,
        two = () => paragraph(`${word(who, 2)} ${word(who, 2)}`),
        over = m % 3 === 1 && who === "ada" ? selected(doc, n, m) : TextSelection.near(doc.resolve(at(doc, n)));
      const lines =
        k % 4 === 1
          ? [two(), nodes.bullet_list.create(null, nodes.list_item.create(null, two())), two()]
          : [two(), two()];
      apply(writer.state.tr.setSelection(over));
      apply(writer.state.tr.replaceSelection(new Slice(Fragment.from(lines), 1, 1)).setMeta("paste", true));
    }
  }
  people.bob.send();
  people.ada.send();
  const before = text(server.doc);
  people.ada.undoAll();
  people.ada.send();
  return { doc: server.doc, before, hers, aside: people.ada.aside };
}

/** Each with a change of Ada's that once stayed in the note, as a whole or in part. */
const rounds: [string, Act[]][] = [
  [
    "a paste into a table, after Bob typed a letter into what was pasted",
    [
      ["ada", "paste", 40, 0, 1],
      ["ada", "send"],
      ["bob", "send"],
      ["bob", "type", 46],
    ],
  ],
  [
    "a paste over words that reach into a quote, after Bob pressed Enter in the line that was left",
    [
      ["ada", "paste", 16, 13],
      ["ada", "send"],
      ["bob", "enter", 27],
    ],
  ],
  [
    "a cut from a line into a list, after Bob pasted into what was left",
    [
      ["ada", "paste"],
      ["ada", "cut", 16, 5],
      ["bob", "paste", 9],
      ["ada", "send"],
    ],
  ],
  [
    "a cut and a paste in a table, after Bob pasted where both were made",
    [
      ["ada", "cut", 54, 6],
      ["bob", "paste", 48],
      ["ada", "paste", 48, 0, 1],
      ["ada", "send"],
    ],
  ],
];
for (const [name, acts] of rounds)
  test(`Ctrl Z brings back the words of ${name}`, () => {
    const { doc, before, hers, aside } = run(acts),
      theirs = (words: string) => [...words].filter((c) => c >= "\u3400" && c < "\u9fff" && !hers.has(c)).join("");
    // the note's words and Bob's, each once and in their order; none of Ada's
    const bobs = [...before].filter((c) => c >= "\u4e00" && !hers.has(c));
    assert.equal(theirs(text(doc)).replace(/[\u4e00-\u9fff]/g, ""), theirs(text(start())));
    assert.deepEqual([...text(doc)].filter((c) => c >= "\u4e00" && c < "\u9fff").sort(), bobs.sort());
    assert.equal(aside.length, 0);
  });

/** The line `alpha one` and a quote of two lines: Ada cuts from the one into the other, Bob has `then` done to the line
 *  that is left, and Ada presses Ctrl Z. `meanwhile` is what Bob does, and has not sent, when that arrives. */
function cut(then: (bob: Writer) => void, meanwhile?: (bob: Writer) => void) {
  const [first, second, third] = note("alpha one", "beta two", "gamma").children,
    block = (line: Node) => paragraph(line.textContent),
    server = new Server(
      nodes.doc.create(null, [block(first), nodes.quote.create(null, [block(second), block(third)])]),
    ),
    ada = new Writer(server, 1),
    bob = new Writer(server, 1);
  ada.select(4, 16); // alp|ha one to bet|a two
  ada.apply(ada.state.tr.deleteSelection());
  ada.send();
  bob.read();
  then(bob);
  bob.send();
  ada.read();
  meanwhile?.(bob);
  ada.undoAll();
  ada.send();
  bob.send();
  return { doc: server.doc, ada, bob };
}

test("Ctrl Z brings a cut back around another person's Enter in the line that was left", () => {
  const { doc, ada } = cut((bob) => {
    bob.select(6); // after `alpa `
    bob.type("\n");
  });
  assert.equal(
    String(doc),
    'doc(paragraph("alpha one"), quote(paragraph("beta "), paragraph("two"), paragraph("gamma")))',
  );
  assert.equal(ada.aside.length, 0);
});

test("Ctrl Z leaves what stays in its place: another person's caret, bold and what they haven't sent", () => {
  const { doc, ada, bob } = cut(
    (bob) => {
      bob.select(6); // after `alpa `
      bob.type("\n");
      bob.apply(bob.state.tr.addMark(8, 11, schema.marks.bold.create())); // `two`
    },
    (bob) => {
      bob.select(19); // after `gamma`, which the cut never touched
      bob.type("NEW");
    },
  );
  assert.equal(
    String(doc),
    'doc(paragraph("alpha one"), quote(paragraph("beta "), paragraph(bold("two")), paragraph("gammaNEW")))',
  );
  assert.equal(bob.state.selection.$head.parent.textContent, "gammaNEW");
  assert.equal(ada.aside.length, 0);
});

/** Ada moves `ntro one`, the item `milk` and the `e` of `eggs` by cut and paste, and Bob does `then` to the note. */
function moved(then: (bob: Writer) => void, meanwhile?: (bob: Writer) => void) {
  const item = (words: string) => nodes.list_item.create(null, paragraph(words)),
    server = new Server(
      nodes.doc.create(null, [
        paragraph("intro one"),
        nodes.bullet_list.create(null, [item("milk"), item("eggs"), item("bread")]),
        paragraph("later"),
      ]),
    ),
    ada = new Writer(server, 1),
    bob = new Writer(server, 1);
  const eggs = places(ada.state.doc).findIndex((p) => ada.state.doc.resolve(p).parent.textContent === "eggs");
  ada.select(2, places(ada.state.doc)[eggs + 1]); // from `i|ntro` to `e|ggs`
  const cut = ada.state.selection.content();
  ada.apply(ada.state.tr.deleteSelection());
  meanwhile?.(bob);
  ada.send();
  ada.rest();
  ada.select(ada.state.doc.content.size - 6); // before `later`
  ada.apply(ada.state.tr.replaceSelection(cut).setMeta("paste", true));
  ada.send();
  bob.read();
  then(bob);
  bob.send();
  ada.read();
  return { server, ada };
}
/** Bob ticks the last item, which Ada pasted. */
const tick = (bob: Writer) => {
  let at = 0;
  bob.state.doc.descendants((node, pos) => {
    if (node.type === nodes.list_item) at = pos;
  });
  bob.apply(bob.state.tr.setNodeMarkup(at, undefined, { checked: true }));
};

for (const [name, then] of [
  [
    "pressed Enter where they were cut and ticked them",
    (bob: Writer) => {
      bob.select(3); // after `ig`
      bob.type("\n");
      tick(bob);
    },
  ],
  ["only ticked them", tick],
] as const)
  test(`words moved by cut and paste don't stand twice after Ctrl Z, when another person has ${name}`, () => {
    const { server, ada } = moved(then),
      before = String(server.doc);
    // the paste has to stay, and so the cut does: its words are there by the paste
    for (const press of [1, 2]) {
      assert.ok(undo(ada.state, ada.apply));
      ada.send();
      assert.equal(String(server.doc), before);
      assert.equal(ada.stayed, press);
    }
    assert.equal(ada.aside.length, 0);
  });

test("a move that has to stay keeps a version with another person's words that the cut took along", () => {
  // Bob types before `milk` while Ada, who hasn't had it, cuts the line
  const { server, ada } = moved(tick, (bob) => {
      bob.select(places(bob.state.doc).find((p) => bob.state.doc.resolve(p).parent.textContent === "milk") as number);
      bob.type("oat ");
      bob.send();
    }),
    before = String(server.doc);
  assert.doesNotMatch(before, /oat/);
  for (const _press of [1, 2]) assert.ok(undo(ada.state, ada.apply));
  ada.send();
  assert.equal(String(server.doc), before);
  assert.match(ada.aside.map(text).join(), /oat milk/);
});

test("Ctrl Z that can't put cut words back leaves the note and puts them aside for a version", () => {
  // Bob has made a list of the line that was left
  const { doc, ada } = cut((bob) => {
    bob.select(3);
    const line = bob.state.selection.$head.blockRange();
    const list = line && findWrapping(line, nodes.bullet_list);
    assert.ok(line && list);
    bob.apply(bob.state.tr.wrap(line, list));
  });
  assert.equal(String(doc), 'doc(bullet_list(list_item(paragraph("alpa two"))), quote(paragraph("gamma")))');
  assert.equal(ada.aside.length, 1);
  assert.equal(text(ada.aside[0]), "alpha one\nbet\na two\ngamma");
});

/** A window on a shared note whose host makes no version until `host.keeps`, after a Ctrl Z that couldn't put words
 *  back: somebody else has made a list of the line that was left of Ada's cut. */
async function unmade() {
  const jobs: (() => void)[] = [],
    host = { keeps: false, version: 0, versions: [] as string[], asked: [] as string[], recovery: [] as string[] };
  const client = new RichTextSession(
    {
      path: "note",
      window: "window",
      text: "",
      connected: () => true,
      later: (job) => jobs.push(job),
      unkept: (words) => host.recovery.push(words),
      async ask(route, body) {
        host.asked.push(route);
        if (route === "keep") {
          host.versions.push(String(body.text));
          return { status: 200, body: { kept: host.keeps } };
        }
        if (route === "steps") host.version += (body.steps as unknown[]).length;
        const joined = { session: "one", epoch: 1, version: host.version, text: "", saved: true };
        return { status: 200, body: route === "join" ? joined : { kept: true, version: host.version, saved: true } };
      },
    },
    {
      snapshot: () =>
        nodes.doc.create(null, [
          paragraph("alpha one"),
          nodes.quote.create(null, [paragraph("beta two"), paragraph("gamma")]),
        ]),
      serialize: text,
    },
  );
  const tick = async () => {
    await turn();
    for (const job of jobs.splice(0)) job();
    await turn();
  };
  client.start();
  await tick();
  client.apply(client.state.tr.setSelection(TextSelection.create(client.state.doc, 4, 16)));
  client.apply(client.state.tr.deleteSelection());
  await tick();
  const theirs = new Transform(client.state.doc),
    line = client.state.doc.resolve(3).blockRange(),
    list = line && findWrapping(line, nodes.bullet_list);
  assert.ok(line && list);
  theirs.wrap(line, list);
  const from = host.version + 1;
  host.version += theirs.steps.length;
  const steps = theirs.steps.map((step) => step.toJSON());
  client.event({ type: "live-steps", path: "note", session: "one", epoch: 1, from, version: host.version, steps });
  await tick();
  assert.deepEqual(host.versions, []);
  undo(client.state, (tr) => client.apply(tr));
  await tick();
  assert.equal(host.versions[0], "alpha one\nbet\na two\ngamma");
  return { client, host, tick };
}

test("a window asks its host to keep a version with the words Ctrl Z couldn't put back", async (t) => {
  const { client, host, tick } = await unmade();
  // no version can be made: what is typed still goes out, and the version is asked for again beside it
  assert.equal(client.status().why, "Ctrl Z couldn't put some words back.");
  // long after it was first said
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 60_000);
  const before = host.version;
  client.apply(client.state.tr.insertText("new ", 3));
  await tick();
  await tick();
  assert.equal(host.version, before + 1);
  assert.ok(host.versions.length > 1);
  assert.equal(client.status().head, "not saved");
  assert.equal(client.status().why, "Ctrl Z couldn't put some words back.");
  assert.ok(client.pending);
  host.keeps = true;
  await tick();
  await tick();
  assert.equal(client.status().why, "Ctrl Z couldn't put some words back. A version with them is kept.");
  assert.ok(!client.pending);
});

test("a window leaves the note while its host makes no such version, and the words stay with the page", async () => {
  const { client, host, tick } = await unmade();
  const left = client.part();
  await tick();
  await tick();
  await left;
  assert.ok(host.asked.includes("leave"));
  assert.ok(!client.pending);
  assert.deepEqual([...new Set(host.recovery)], [host.versions[0]]);
  assert.equal(client.status().why, "Ctrl Z couldn't put some words back. Download a copy to keep it.");
});

test("a window that drops what it hasn't sent ends while its host makes no such version", async () => {
  const { client, host, tick } = await unmade();
  client.drop();
  await tick();
  await tick();
  assert.ok(host.asked.includes("leave"));
  assert.ok(!client.pending);
  assert.deepEqual([...new Set(host.recovery)], [host.versions[0]]);
});
