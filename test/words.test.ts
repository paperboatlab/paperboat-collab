// Several people type at one place of a note at once: each word stays whole, whoever's change comes first.
import assert from "node:assert/strict";
import test from "node:test";
import { type Node, Schema } from "prosemirror-model";
import { EditorState, TextSelection, type Transaction } from "prosemirror-state";
import type { ReplaceStep, Step } from "prosemirror-transform";
import { liveKey, livePlugin, ownHistory, receive, undo } from "@paperboatlab/collab/rich-text";

const schema = new Schema({ nodes: { doc: { content: "paragraph+" }, paragraph: { content: "text*" }, text: {} } });
const note = (...lines: string[]) =>
  schema.node(
    "doc",
    null,
    lines.map((line) => schema.node("paragraph", null, line ? [schema.text(line)] : [])),
  );
const text = (doc: Node) => doc.textBetween(0, doc.content.size, "\n");

/** What the server does: changes go in one after the other, and only on top of all that came before. */
class Server {
  readonly log: Step[] = [];
  doc: Node;
  constructor(doc: Node) {
    this.doc = doc;
  }
  take(steps: readonly Step[]) {
    for (const step of steps) {
      const next = step.apply(this.doc).doc;
      assert.ok(next);
      this.doc = next;
      this.log.push(step);
    }
  }
}
class Writer {
  state: EditorState;
  /** How often the window was told that words have no place. */
  lost = 0;
  private readonly server: Server;
  constructor(server: Server, caret: number) {
    this.server = server;
    this.state = EditorState.create({
      doc: server.doc,
      plugins: [...ownHistory(100), livePlugin({ serialize: text, snapshot: () => server.doc })],
    });
    this.apply(this.state.tr.setMeta(liveKey, { joined: { epoch: 1, version: 0, written: 0, unconfirmed: [] } }));
    this.select(caret);
  }
  private readonly apply = (tr: Transaction) => {
    this.state = this.state.apply(tr);
  };
  get live() {
    const live = liveKey.getState(this.state);
    assert.ok(live);
    return live;
  }
  select(anchor: number, head = anchor) {
    this.apply(this.state.tr.setSelection(TextSelection.create(this.state.doc, anchor, head)));
  }
  type(letters: string) {
    for (const letter of letters)
      this.apply(letter === "\n" ? this.state.tr.split(this.state.selection.head) : this.state.tr.insertText(letter));
  }
  /** The others' changes come in. */
  read() {
    const news = this.server.log.slice(this.live.version);
    if (!news.length) return;
    const got = receive(this.state, news);
    assert.ok(got);
    if (got.lost !== null) this.lost++;
    this.apply(got.tr);
  }
  /** What is still to be sent goes out, and the server takes it. */
  send() {
    this.read();
    const { unconfirmed } = this.live;
    this.server.take(unconfirmed.map((u) => u.step));
    this.apply(this.state.tr.setMeta(liveKey, { ack: unconfirmed.length, version: this.server.log.length }));
  }
  undoAll() {
    while (undo(this.state, this.apply));
  }
}
function two(line: string, caret = line.length + 1) {
  const server = new Server(note(line, "end"));
  return { server, ada: new Writer(server, caret), bob: new Writer(server, caret) };
}

test("a word goes on where it was begun when another's words come in at the caret", () => {
  const { server, ada, bob } = two("start ");
  bob.type("bob1;");
  ada.type("a");
  ada.send();
  bob.send(); // behind the "a", where Ada's caret is
  ada.read();
  ada.type("da1;");
  ada.send();
  assert.equal(text(server.doc), "start ada1;bob1;\nend");
  assert.equal(ada.lost, 0);
});

test("letters still to be sent stay with the word they go on with", () => {
  const { server, ada, bob } = two("start ");
  ada.type("a");
  ada.send();
  bob.type("bob1;");
  bob.send();
  ada.type("da"); // before Bob's word has come in
  ada.read();
  ada.type("1;");
  ada.send();
  assert.equal(text(server.doc), "start ada1;bob1;\nend");
  assert.equal(ada.lost, 0);
});

test("a word begun late goes behind the one another person is still typing", () => {
  const { server, ada, bob } = two("start ");
  ada.type("a");
  ada.send();
  bob.type("b");
  bob.read(); // the "b" stands behind Ada's "a", and isn't sent yet
  ada.type("d");
  ada.send();
  bob.read();
  bob.type("ob1;");
  bob.send();
  ada.read();
  ada.type("a1;");
  ada.send();
  assert.equal(text(server.doc), "start ada1;bob1;\nend");
  assert.equal(ada.lost + bob.lost, 0);
});

test("a line begun late doesn't cut the one another person is typing", () => {
  const { server, ada, bob } = two("start");
  bob.type("\nbob1;"); // held back
  ada.type("\nad");
  ada.send();
  bob.send();
  ada.read();
  ada.type("a1;");
  ada.send();
  assert.equal(text(server.doc), "start\nada1;\nbob1;\nend");
});

test("a sentence typed while the connection was slow stays in one piece", () => {
  const { server, ada, bob } = two("start ");
  ada.type("the quick ");
  ada.send();
  bob.type("Bob was here. ");
  bob.send();
  ada.type("brown fox\njumps"); // Bob's words haven't come in
  ada.send();
  assert.equal(text(server.doc), "start the quick brown fox\njumpsBob was here. \nend");
  assert.equal(ada.lost, 0);
});

test("an ending goes to the word that stood there, not behind another's next word", () => {
  const { server, ada, bob } = two("one dog");
  bob.type(" two");
  bob.send();
  ada.type("s");
  ada.send();
  assert.equal(text(server.doc), "one dogs two\nend");
  assert.equal(ada.lost, 0);
});

test("two endings for one word: the later window is told", () => {
  const { server, ada, bob } = two("one dog");
  bob.type("gy");
  bob.send();
  ada.type("s");
  ada.send();
  assert.equal(text(server.doc), "one doggys\nend");
  assert.equal(ada.lost, 1);
});

test("typing over a selection goes on in one piece", () => {
  const { server, ada, bob } = two("one two");
  ada.select(5, 8);
  ada.type("t");
  ada.send();
  bob.read();
  bob.select(6);
  bob.type("Bob");
  bob.send();
  ada.type("en");
  ada.send();
  assert.equal(text(server.doc), "one tenBob\nend");
});

for (const first of ["ada", "bob"])
  test(`two words begun at one place at one moment: every window ends with the same (${first} is first)`, () => {
    const server = new Server(note("start ", "end")),
      ada = new Writer(server, 7),
      bob = new Writer(server, 7),
      cyd = new Writer(server, 1),
      order = first === "ada" ? [ada, bob] : [bob, ada];
    for (let i = 0; i < 5; i++) {
      ada.type("ada1;"[i]);
      bob.type("bob1;"[i]);
      for (const w of order) w.send();
    }
    for (const w of [ada, bob, cyd]) w.read();
    // the one the server took first stands first
    const expected = `start ${first === "ada" ? "ada1;bob1;" : "bob1;ada1;"}\nend`;
    assert.deepEqual(
      [ada, bob, cyd].map((w) => text(w.state.doc)),
      [expected, expected, expected],
    );
    assert.equal(ada.lost + bob.lost, 0);
  });

test("three new lines at one place at one moment are three whole lines, and the old line goes on", () => {
  const server = new Server(note("start", "end")),
    people = ["ada", "bob", "cyd"].map((name) => ({ name, writer: new Writer(server, 6) })),
    dan = new Writer(server, 6);
  for (let i = 0; i < 6; i++)
    for (const { name, writer } of people) {
      writer.type(`\n${name}1;`[i]);
      writer.send();
    }
  dan.type(" dan1;"); // on the old line, and late
  dan.send();
  const lines = text(server.doc).split("\n");
  assert.deepEqual([lines[0], lines.at(-1), lines.length], ["start dan1;", "end", 5]);
  assert.deepEqual(lines.slice(1, -1).sort(), ["ada1;", "bob1;", "cyd1;"]);
});

for (const back of [false, true])
  test(`what another person types beside a selection isn't taken with it${back ? ", backwards" : ""}`, () => {
    const { server, ada, bob } = two("one two");
    if (back) ada.select(8, 5);
    else ada.select(5, 8);
    bob.type("; bob1;");
    bob.send();
    bob.select(5);
    bob.type("bob2; ");
    bob.send();
    ada.read();
    ada.type("ada1");
    ada.send();
    assert.equal(text(server.doc), "one bob2; ada1; bob1;\nend");
  });

for (const [where, from, to] of [
  ["with the caret behind it", 8, 8],
  ["with the caret in it", 6, 6],
  ["with the caret in front of it", 5, 5],
  ["with the same word selected", 5, 8],
  ["with the same word selected, backwards", 8, 5],
  ["with a part of it selected", 6, 7],
] as const)
  for (const longer of [false, true])
    test(`what a person types over ${longer ? "a longer piece" : "a word"} stays in one piece, ${where}`, () => {
      for (const slow of [false, true]) {
        const { server, ada, bob } = two("one two three");
        ada.select(from, to);
        if (longer) bob.select(3, 11);
        else bob.select(5, 8);
        for (const letter of "Quick") {
          bob.type(letter);
          bob.send();
          if (!slow) ada.read(); // else all of it comes in at once
        }
        ada.read();
        ada.type("ada1");
        ada.send();
        const line = text(server.doc).split("\n")[0];
        assert.ok(line.includes("Quick"), line);
        assert.ok(line.includes("ada1"), line);
        assert.equal(line.length, (longer ? 5 : 10) + 9, line);
        assert.equal(ada.lost, 0);
      }
    });

test("a caret put behind a word that another person is still typing goes behind the whole word", () => {
  const { server, ada, bob } = two("start ");
  bob.type("bo");
  bob.send();
  ada.read();
  ada.select(9);
  bob.type("b1; bob2;");
  bob.send();
  ada.read();
  ada.type("ada1;");
  ada.send();
  assert.match(text(server.doc), /bob1;.*bob2;/);
  assert.match(text(server.doc), /ada1;/);
});

test("letters that go on with a word another person has just replaced don't cut the new one", () => {
  const { server, ada, bob } = two("start ");
  ada.type("ad");
  ada.send();
  bob.read();
  bob.select(7, 9);
  bob.type("b");
  bob.send();
  ada.type("a1;"); // before Bob's word has come in
  ada.read();
  bob.type("ob1;");
  bob.send();
  ada.send();
  assert.equal(text(server.doc), "start bob1;a1;\nend");
});

test("a caret goes behind the word that another person types over one's own", () => {
  const { server, ada, bob } = two("start ");
  ada.type("ad");
  ada.send();
  bob.read();
  bob.select(7, 9);
  for (const letter of "bob1;") {
    bob.type(letter);
    bob.send();
    ada.read();
  }
  ada.type("a1;");
  ada.send();
  assert.equal(text(server.doc), "start bob1;a1;\nend");
});

for (const [what, from, to] of [
  ["beside", 8, 8],
  ["over", 5, 8],
] as const)
  test(`words typed over a selection leave what another person has just typed ${what} it`, () => {
    const { server, ada, bob } = two("one two");
    ada.select(5, 8);
    bob.select(from, to);
    bob.type("Bob");
    bob.send();
    ada.type("ada"); // before Bob's word has come in
    ada.send();
    assert.equal(text(server.doc), what === "over" ? "one Bobada\nend" : "one adaBob\nend");
    assert.equal(ada.lost, 0);
  });

function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("three people type at one place at random: everyone's lines stay in one piece, and undo takes back only one's own", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = random(seed),
      server = new Server(note("start ", "end")),
      people = ["ada", "bob", "cyd"].map((name) => ({
        name,
        writer: new Writer(server, 7),
        words: [] as string[],
        run: "",
        keys: "",
        // each connection has its own pace
        reads: 0.05 + rnd() * 0.4,
        sends: 0.05 + rnd() * 0.4,
      }));
    for (let turn = 0; turn < 300; turn++)
      for (const p of people) {
        if (!p.keys && turn < 250) {
          const word = `${p.name}${p.words.length + 1};`,
            before = rnd();
          p.words.push(word);
          p.keys = (before < 0.2 ? "\n" : before < 0.6 ? " " : "") + word;
          p.run += p.keys;
        }
        if (p.keys && rnd() < 0.4) {
          p.writer.type(p.keys[0]);
          p.keys = p.keys.slice(1);
        }
        if (rnd() < p.reads) p.writer.read();
        if (rnd() < p.sends) p.writer.send();
      }
    for (const p of people) {
      p.writer.type(p.keys);
      p.writer.send();
    }
    const whole = (words: string[]) => words.filter((word) => text(server.doc).split(word).length !== 2);
    for (const p of people) {
      p.writer.read();
      assert.ok(p.writer.state.doc.eq(server.doc), `seed ${seed}: ${p.name}'s note is another one`);
      assert.deepEqual(whole(p.words), [], `seed ${seed}: words in pieces`);
      const cut = p.run.split("\n").filter((line) => !text(server.doc).includes(line));
      assert.deepEqual(cut, [], `seed ${seed}: ${p.name}'s lines in pieces`);
      assert.equal(p.writer.lost, 0, `seed ${seed}: ${p.name} was told of words without a place`);
    }
    const [ada, ...others] = people;
    ada.writer.undoAll();
    ada.writer.send();
    assert.doesNotMatch(text(server.doc).replace("start", ""), /a/, `seed ${seed}: undo left some of it`);
    assert.deepEqual(whole(others.flatMap((p) => p.words)), [], `seed ${seed}: undo took another's`);
  }
});

test("three people type over words and beside them at random: no word is cut, and no letter goes unseen", () => {
  for (let seed = 1; seed <= 100; seed++) {
    const rnd = random(seed),
      any = (n: number) => Math.floor(rnd() * n),
      // each letter is another one, so that the test can tell where it went
      letters: { word: number; at: number }[] = [],
      sign = (i: number) => String.fromCharCode(0xe000 + i),
      signs = (s: string) => [...s].filter((c) => c >= sign(0));
    let words = 0;
    const word = (length: number) => {
      const from = letters.length;
      for (let at = 0; at < length; at++) letters.push({ word: words, at });
      words++;
      return Array.from({ length }, (_, at) => sign(from + at)).join("");
    };
    const line = () => Array.from({ length: 4 }, () => word(3)).join(" "),
      server = new Server(note(line(), line())),
      // what somebody typed over, or what had no place any more in a window that was told
      known = new Set<string>(),
      people = [0, 1, 2].map(() => ({
        writer: new Writer(server, 1),
        keys: "",
        selected: new Set<string>(),
        one: new Set<string | undefined>(), // the first letters typed over a word selected alone
        reads: 0.05 + rnd() * 0.4,
        sends: 0.05 + rnd() * 0.4,
      }));
    const whole = (doc: Node) => {
      const last = new Map<number, { at: number; pos: number }>();
      [...text(doc)].forEach((c, pos) => {
        const { word, at } = letters[c.charCodeAt(0) - 0xe000] ?? { word: -1, at: 0 },
          before = last.get(word);
        if (word < 0) return;
        assert.ok(!before || (before.pos === pos - 1 && before.at < at), `seed ${seed}: word ${word} is cut`);
        last.set(word, { at, pos });
      });
    };
    const read = ({ writer }: (typeof people)[number]) => {
      const pending = writer.live.unconfirmed.flatMap((u) => signs(JSON.stringify(u.step))),
        { lost } = writer;
      writer.read();
      const left = text(writer.state.doc);
      whole(writer.state.doc);
      if (writer.lost > lost) for (const c of pending) if (!left.includes(c)) known.add(c);
    };
    const send = (p: (typeof people)[number]) => {
      read(p);
      let { doc } = server;
      for (const { step } of p.writer.live.unconfirmed) {
        const { from, to, slice } = step as ReplaceStep,
          over = signs(doc.textBetween(from, to));
        for (const c of over) known.add(c);
        // others can put words between a few selected ones, but not into one
        if (p.one.has(slice.content.firstChild?.text))
          assert.ok(
            over.every((c) => p.selected.has(c)),
            `seed ${seed}: a selection took in what others put beside it or in its place`,
          );
        doc = step.apply(doc).doc ?? doc;
      }
      p.writer.send();
    };
    for (let turn = 0; turn < 200; turn++)
      for (const p of people) {
        const { state } = p.writer;
        if (!p.keys && turn < 160 && rnd() < 0.3) {
          // a word or a few of them, or the caret beside one
          const line = any(2),
            start = line ? state.doc.child(0).nodeSize + 1 : 1,
            all = [...state.doc.child(line).textContent.matchAll(/\S+/g)];
          if (!all.length) continue;
          const i = any(all.length),
            last = all[Math.min(all.length - 1, i + (rnd() < 0.7 ? 0 : any(3)))],
            from = start + all[i].index,
            to = start + last.index + last[0].length,
            how = rnd();
          if (how < 0.25) p.writer.select(from);
          else if (how < 0.5) p.writer.select(to);
          else {
            if (how < 0.75) p.writer.select(from, to);
            else p.writer.select(to, from);
            const over = signs(state.doc.textBetween(from, to));
            for (const c of over) p.selected.add(c);
            // two words can stand side by side with no space
            if (new Set(over.map((c) => letters[c.charCodeAt(0) - 0xe000].word)).size === 1)
              p.one.add(sign(letters.length));
          }
          p.keys = word(2 + any(4)) + (rnd() < 0.5 ? ` ${word(3)}` : "");
        } else if (p.keys && rnd() < 0.5) {
          const { from, to } = state.selection;
          for (const c of signs(state.doc.textBetween(from, to))) known.add(c);
          p.writer.type(p.keys[0]);
          p.keys = p.keys.slice(1);
        }
        if (rnd() < p.reads) read(p);
        if (rnd() < p.sends) send(p);
      }
    for (const p of people) {
      p.writer.type(p.keys);
      send(p);
    }
    whole(server.doc);
    for (const p of people) {
      read(p);
      assert.ok(p.writer.state.doc.eq(server.doc), `seed ${seed}: a window has another note`);
    }
    const left = text(server.doc),
      unseen = letters.filter((_, i) => !left.includes(sign(i)) && !known.has(sign(i)));
    assert.deepEqual(unseen, [], `seed ${seed}: letters are gone that nobody took away`);
  }
});
