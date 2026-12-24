// Several people type at one place of a file at once: each word stays whole, whoever's change comes first. The notes'
// tests of the same rule are in words.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { history, indentMore, insertNewlineAndIndent, redo, undo } from "@codemirror/commands";
import {
  EditorSelection,
  EditorState,
  type SelectionRange,
  Transaction,
  type TransactionSpec,
} from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { FileTextSession, fileTextHistory, followView } from "@paperboatlab/collab/client";
import { fileText } from "@paperboatlab/collab/text";

/** What the host does: changes go in one after the other, and only on top of all that came before. */
class Host {
  readonly log: unknown[] = [];
  private state;
  constructor(text: string) {
    this.state = fileText.read(text);
  }
  get text() {
    return fileText.write(this.state);
  }
  take(steps: unknown[]) {
    for (const step of steps) {
      this.state = fileText.apply(this.state, fileText.decode(step), "peer");
      this.log.push(JSON.parse(JSON.stringify(step)));
    }
  }
}
/** A page's session whose requests the test makes itself. */
class Page extends FileTextSession {
  private readonly host: Host;
  constructor(host: Host) {
    const { text } = host;
    super({ window: "page", path: "Models/Pendulum.mo", text, ask: () => assert.fail(), connected: () => false });
    this.host = host;
    this.put(this.whole({ epoch: 1, version: 0, text }));
  }
  /** The others' changes come in. */
  read() {
    const news = this.host.log.slice(this.live.version);
    if (!news.length) return;
    const got = this.receive(news);
    assert.ok(got);
    assert.equal(got.lost, null);
    this.put(got.tr);
  }
  /** What is still to be sent goes out, and the host takes it. */
  send() {
    this.read();
    const steps = this.encode(1000);
    this.host.take(steps);
    this.set({ ack: steps.length, version: this.host.log.length });
  }
}
const sends = (page: Page) =>
  EditorView.updateListener.of((u) => {
    for (const tr of u.transactions) if (tr.docChanged && !tr.annotation(Transaction.remote)) page.edit(tr.changes);
  });
/** A page and its editor, with its own caret and undo. `own`: the editor sends its changes itself, not with
 *  `fileTextHistory`. */
class Writer {
  readonly page: Page;
  state: EditorState;
  last?: Transaction;
  private readonly view: EditorView;
  /** No view follows the page any more: the others' changes wait for `take`. */
  readonly hide: () => void;
  constructor(host: Host, caret: number, own = false) {
    this.page = new Page(host);
    this.state = EditorState.create({
      doc: this.page.state.editor.doc,
      selection: { anchor: caret },
      extensions: [history(), own ? sends(this.page) : fileTextHistory(this.page)],
    });
    const writer = this;
    this.view = {
      get state() {
        return writer.state;
      },
      dispatch: (spec: TransactionSpec) => this.apply(this.state.update(spec)),
      observer: { forceFlush() {} },
    } as unknown as EditorView;
    this.hide = followView(
      this.page,
      () => this.view,
      () => assert.fail("the view was made again"),
    );
  }
  /** The others' last change goes into the editor's state alone, as in a page that keeps a text while no view shows it. */
  take() {
    const { delta } = this.page.state;
    assert.ok(delta);
    this.apply(
      this.state.update({
        changes: delta,
        annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)],
      }),
    );
  }
  private readonly apply = (tr: Transaction) => {
    this.last = tr;
    this.state = tr.state;
    for (const listener of tr.state.facet(EditorView.updateListener))
      listener({ transactions: [tr], view: this.view } as unknown as ViewUpdate);
  };
  get text() {
    assert.equal(this.state.doc.toString(), this.page.state.editor.doc.toString());
    return this.page.text;
  }
  select(anchor: number, head = anchor) {
    this.move(EditorSelection.range(anchor, head));
  }
  move(selection: SelectionRange) {
    this.apply(this.state.update({ selection: EditorSelection.create([selection]) }));
  }
  type(letters: string) {
    for (const letter of letters)
      this.apply(this.state.update(this.state.replaceSelection(letter), { userEvent: "input.type" }));
  }
  /** Something in the place of what is selected. */
  replace(text: string) {
    this.apply(this.state.update(this.state.replaceSelection(text)));
  }
  /** 😀 becomes 😁 as an input method does it: by its second half, the only one that differs. */
  smile() {
    const from = this.state.doc.toString().indexOf("😀") + 1;
    this.apply(
      this.state.update({ changes: { from, to: from + 1, insert: "\ude01" }, userEvent: "input.type.compose" }),
    );
  }
  read() {
    this.page.read();
  }
  send() {
    this.page.send();
  }
  enter() {
    return insertNewlineAndIndent({ state: this.state, dispatch: this.apply });
  }
  /** Tab. */
  indent() {
    return indentMore({ state: this.state, dispatch: this.apply });
  }
  undo() {
    return undo({ state: this.state, dispatch: this.apply });
  }
  redo() {
    return redo({ state: this.state, dispatch: this.apply });
  }
}
function two(line: string, caret = line.length, eol = "\n") {
  const host = new Host(`${line}${eol}end${eol}`);
  return { host, ada: new Writer(host, caret), bob: new Writer(host, caret) };
}

test("a word goes on where it was begun when another's words come in at the caret", () => {
  const { host, ada, bob } = two("start ");
  bob.type("bob1;");
  ada.type("a");
  ada.send();
  bob.send(); // behind the "a", where Ada's caret is
  ada.read();
  ada.type("da1;");
  ada.send();
  assert.equal(host.text, "start ada1;bob1;\nend\n");
});

test("letters still to be sent stay with the word they go on with", () => {
  const { host, ada, bob } = two("start ");
  ada.type("a");
  ada.send();
  bob.type("bob1;");
  bob.send();
  ada.type("da"); // before Bob's word has come in
  ada.read();
  ada.type("1;");
  ada.send();
  assert.equal(host.text, "start ada1;bob1;\nend\n");
});

test("a word begun late goes behind the one another person is still typing", () => {
  const { host, ada, bob } = two("start ");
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
  assert.equal(host.text, "start ada1;bob1;\nend\n");
});

test("a line begun late doesn't cut the one another person is typing", () => {
  const { host, ada, bob } = two("start");
  bob.type("\nbob1;"); // held back
  ada.type("\nad");
  ada.send();
  bob.send();
  ada.read();
  ada.type("a1;");
  ada.send();
  assert.equal(host.text, "start\nada1;\nbob1;\nend\n");
});

test("letters that go on across a new line stay in one piece, with the file's own line ends", () => {
  const { host, ada, bob } = two("start ", 6, "\r\n");
  ada.type("the quick ");
  ada.send();
  bob.type("Bob was\nhere. ");
  bob.send();
  ada.type("brown fox\njumps"); // Bob's words haven't come in
  ada.send();
  bob.read();
  const text = "start the quick brown fox\r\njumpsBob was\r\nhere. \r\nend\r\n";
  assert.deepEqual([host.text, ada.text, bob.text], [text, text, text]);
  // the others' words are in the middle of what Ada typed around them, and stay
  while (ada.undo());
  ada.send();
  assert.equal(host.text, "start Bob was\r\nhere. \r\nend\r\n");
  while (ada.redo());
  ada.send();
  bob.read();
  assert.deepEqual([host.text, ada.text, bob.text], [text, text, text]);
});

test("a file with two kinds of line ends keeps each of them", () => {
  const host = new Host("one\ntwo\r\nthree\n"),
    ada = new Writer(host, 7),
    bob = new Writer(host, 7);
  ada.type(" ada");
  ada.send();
  bob.type(" bob1;\nbob2;");
  bob.send();
  ada.type("1;\nada2;");
  ada.send();
  // a new line gets the end the file has first
  assert.equal(host.text, "one\ntwo ada1;\nada2; bob1;\nbob2;\r\nthree\n");
  assert.equal(ada.text, host.text);
});

test("an ending goes to the word that stood there, not behind another's next word", () => {
  const { host, ada, bob } = two("one dog");
  bob.type(" two");
  bob.send();
  ada.type("s");
  ada.send();
  assert.equal(host.text, "one dogs two\nend\n");
});

test("two endings for one word are both in the file", () => {
  const { host, ada, bob } = two("one dog");
  bob.type("gy");
  bob.send();
  ada.type("s");
  ada.send();
  assert.equal(host.text, "one doggys\nend\n");
});

test("typing over a selection goes on in one piece", () => {
  const { host, ada, bob } = two("one two");
  ada.select(4, 7);
  ada.type("t");
  ada.send();
  bob.read();
  bob.select(5);
  bob.type("Bob");
  bob.send();
  ada.type("en");
  ada.send();
  assert.equal(host.text, "one tenBob\nend\n");
});

for (const own of [false, true])
  test(`an emoji changed by its second half leaves none when somebody takes it out${own ? ", in an editor that sends its changes itself" : ""}`, () => {
    const host = new Host("one 😀 two\nend\n"),
      ada = new Writer(host, 6, own),
      bob = new Writer(host, 0);
    bob.select(4, 6);
    bob.replace("");
    bob.send();
    ada.smile();
    ada.send();
    bob.read();
    // two people change one emoji: what Ada put in its place is there, whole
    assert.deepEqual([host.text, ada.text, bob.text], Array(3).fill("one 😁 two\nend\n"));
  });

test("an undo brings back a whole emoji where somebody took out what was put in its place", () => {
  const host = new Host("one 😀 two\nend\n"),
    ada = new Writer(host, 6),
    bob = new Writer(host, 0);
  ada.smile();
  assert.equal(ada.last?.isUserEvent("input.type.compose"), true);
  ada.send();
  bob.read();
  bob.select(4, 6);
  bob.replace("");
  bob.send();
  ada.read();
  ada.undo();
  ada.send();
  bob.read();
  assert.deepEqual([host.text, ada.text, bob.text], Array(3).fill("one 😀 two\nend\n"));
});

for (const back of [false, true])
  test(`what another person types beside a selection isn't taken with it${back ? ", backwards" : ""}`, () => {
    const { host, ada, bob } = two("one two");
    if (back) ada.select(7, 4);
    else ada.select(4, 7);
    bob.type("; bob1;");
    bob.send();
    bob.select(4);
    bob.type("bob2; ");
    bob.send();
    ada.read();
    ada.type("ada1");
    ada.send();
    assert.equal(host.text, "one bob2; ada1; bob1;\nend\n");
  });

for (const first of ["ada", "bob"])
  test(`two words begun at one place at one moment: every page ends with the same (${first} is first)`, () => {
    const host = new Host("start \nend\n"),
      ada = new Writer(host, 6),
      bob = new Writer(host, 6),
      cyd = new Writer(host, 0),
      order = first === "ada" ? [ada, bob] : [bob, ada];
    for (let i = 0; i < 5; i++) {
      ada.type("ada1;"[i]);
      bob.type("bob1;"[i]);
      for (const w of order) w.send();
    }
    for (const w of [ada, bob, cyd]) w.read();
    // the one the host took first stands first
    const expected = `start ${first === "ada" ? "ada1;bob1;" : "bob1;ada1;"}\nend\n`;
    assert.deepEqual(
      [host, ada, bob, cyd].map((w) => w.text),
      [expected, expected, expected, expected],
    );
  });

test("three new lines at one place at one moment are three whole lines, and the old line goes on", () => {
  const host = new Host("start\nend\n"),
    people = ["ada", "bob", "cyd"].map((name) => ({ name, writer: new Writer(host, 5) })),
    dan = new Writer(host, 5);
  for (let i = 0; i < 6; i++)
    for (const { name, writer } of people) {
      writer.type(`\n${name}1;`[i]);
      writer.send();
    }
  dan.type(" dan1;"); // on the old line, and late
  dan.send();
  const lines = host.text.split("\n");
  assert.deepEqual([lines[0], lines.at(-2), lines.length], ["start dan1;", "end", 6]);
  assert.deepEqual(lines.slice(1, -2).sort(), ["ada1;", "bob1;", "cyd1;"]);
});

for (const eol of ["\n", "\r\n"])
  test(`Enter on a blank indented line: each person's words are on lines of their own (${eol === "\n" ? "LF" : "CRLF"})`, () => {
    const { host, ada, bob } = two(`start${eol}  `, 8, eol);
    ada.enter();
    ada.send();
    bob.read();
    bob.enter();
    bob.type("bob1;");
    ada.type("ada1;"); // before Bob's line has come in
    ada.send();
    bob.send();
    ada.read();
    const text = ["start", "", "bob1;", "  ada1;", "end", ""].join(eol);
    assert.deepEqual([host.text, ada.text, bob.text], [text, text, text]);
  });

for (const first of ["ada", "bob"])
  test(`Enter at the end of an indent doesn't take along what another types there (${first} is first)`, () => {
    for (const rest of ["", "foo"]) {
      const { host, ada, bob } = two(`start\n  ${rest}`, 8);
      ada.enter();
      bob.type("bob1;");
      for (const w of first === "ada" ? [ada, bob] : [bob, ada]) w.send();
      ada.read();
      ada.type("ada1;");
      ada.send();
      bob.read();
      // on a blank line Enter takes the indent along; before a word CodeMirror leaves it
      assert.equal(host.text, `start\n${rest ? "  " : ""}bob1;\n  ada1;${rest}\nend\n`);
      assert.deepEqual([ada.text, bob.text], [host.text, host.text]);
    }
  });

for (const first of ["ada", "bob"])
  test(`Enter in front of an indented line takes along what another types before its text (${first} is first)`, () => {
    const host = new Host("start\n  foo\nend\n"),
      ada = new Writer(host, 6),
      bob = new Writer(host, 8);
    ada.enter();
    bob.type("# ");
    for (const w of first === "ada" ? [ada, bob] : [bob, ada]) w.send();
    for (const w of [ada, bob]) w.read();
    const text = "start\n\n  # foo\nend\n";
    assert.deepEqual([host.text, ada.text, bob.text], [text, text, text]);
  });

test("Enter before the spaces inside a line leaves them out, and others' words stay on their side", () => {
  const { host, ada, bob } = two("one  two", 3);
  ada.enter();
  bob.type("s");
  bob.select(bob.state.doc.line(1).to - 3);
  bob.type("2 ");
  ada.send();
  bob.send();
  ada.read();
  assert.equal(host.text, "ones\n2 two\nend\n");
  assert.equal(ada.text, host.text);
  // and one undo brings the spaces back
  assert.ok(ada.undo());
  ada.send();
  assert.equal(host.text, "ones  2 two\nend\n");
});

test("three people press Enter and type on indented lines at random: each line is one person's", () => {
  for (let seed = 1; seed <= 100; seed++) {
    const rnd = random(seed),
      eol = seed % 2 ? "\n" : "\r\n",
      indent = seed % 3 ? "  " : "    ",
      rest = seed % 5 ? "" : "foo",
      caret = `start\n${indent}`.length,
      host = new Host(`start${eol}${indent}${rest}${eol}end${eol}`),
      // Dan stays on the line that was there, and is last to send
      people = ["ada", "bob", "cyd", "dan"].map((name) => ({
        name,
        writer: new Writer(host, caret),
        words: [] as string[],
        keys: "",
        reads: 0.05 + rnd() * 0.4,
        sends: 0.05 + rnd() * 0.4,
        entered: name === "dan",
      }));
    for (let turn = 0; turn < 300; turn++)
      for (const p of people) {
        if (!p.keys && turn < 250) {
          const word = `${p.name}${p.words.length + 1};`,
            before = rnd();
          p.words.push(word);
          // "\n" is the Enter key
          const enter = p.name !== "dan" && (!p.entered || before < 0.25);
          p.keys = (enter ? (before < 0.05 ? "\n\n" : "\n") : "") + word;
        }
        if (p.keys && rnd() < 0.4) {
          if (p.keys[0] === "\n") {
            p.writer.enter();
            p.entered = true;
          } else p.writer.type(p.keys[0]);
          p.keys = p.keys.slice(1);
        }
        if (rnd() < p.reads) p.writer.read();
        if (rnd() < p.sends && (p.name !== "dan" || people.every((q) => q.entered))) p.writer.send();
      }
    for (const p of people) {
      for (const key of p.keys) key === "\n" ? p.writer.enter() : p.writer.type(key);
      p.writer.send();
    }
    for (const p of people) {
      p.writer.read();
      assert.equal(p.writer.text, host.text, `seed ${seed}: ${p.name}'s file is another one`);
    }
    const whose = (line: string) => new Set(line.match(/ada|bob|cyd|dan/g)).size;
    for (const line of host.text.split(eol))
      assert.ok(whose(line) < 2, `seed ${seed}: two people on one line: ${line}`);
    for (const p of people)
      assert.deepEqual(
        p.words.filter((word) => host.text.split(word).length !== 2),
        [],
        `seed ${seed}: words lost, cut or twice`,
      );
    assert.equal(host.text.replaceAll(eol, "").match(/[\r\n]/), null, `seed ${seed}: another line end`);
  }
});

test("undo takes back only one's own letters where others' words came in, and redo puts them back in the same place", () => {
  const { host, ada, bob } = two("start ");
  ada.type("a");
  ada.send();
  bob.type("bob1; ");
  bob.send();
  ada.type("da"); // before Bob's word has come in
  ada.read();
  ada.type("1; ");
  ada.send();
  assert.equal(host.text, "start ada1; bob1; \nend\n");
  assert.ok(ada.undo());
  assert.equal(ada.undo(), false);
  ada.send();
  assert.equal(host.text, "start bob1; \nend\n");
  bob.read();
  bob.type("bob2;"); // Bob goes on, and Ada hasn't read it
  bob.send();
  assert.ok(ada.redo());
  ada.send();
  assert.equal(host.text, "start ada1; bob1; bob2;\nend\n");
  ada.type("ada2;"); // the caret is back behind Ada's word, too
  ada.send();
  assert.equal(host.text, "start ada1; ada2;bob1; bob2;\nend\n");
});

for (const own of [false, true])
  for (const [what, backwards] of [
    ["an undo", false],
    ["an undo", true],
    ["a redo", false],
    ["an undo and a redo", false],
  ] as const)
    test(`${what} brings back a caret where all that was selected has been replaced${backwards ? ", backwards" : ""}${own ? ", in an editor that sends its changes itself" : ""}`, () => {
      const host = new Host("one two three\nend\n"),
        ada = new Writer(host, 0, own),
        bob = new Writer(host, 0),
        redone = what === "a redo";
      if (backwards) ada.select(7, 4);
      else ada.select(4, 7);
      ada.indent();
      if (redone) ada.undo();
      ada.send();
      bob.read();
      // from "ne" up to "thr", with all of Ada's "two" in it
      if (redone) bob.select(1, 11);
      else bob.select(3, 13);
      bob.type("BOB");
      bob.send();
      ada.read();
      assert.ok(redone ? ada.redo() : ada.undo());
      if (what === "an undo and a redo") assert.ok(ada.redo());
      const line = what === "an undo" ? "oBOBee" : "  oBOBee";
      assert.equal(ada.text, `${line}\nend\n`);
      // behind what came in
      const caret = line.indexOf("ee"),
        { from, to } = ada.state.selection.main;
      assert.deepEqual([from, to], [caret, caret]);
      ada.type("x");
      ada.send();
      assert.equal(host.text, `${line.replace("BOB", "BOBx")}\nend\n`);
    });

test("a history kept while no view showed the text brings back a caret, too", () => {
  const host = new Host("one two three\nend\n"),
    ada = new Writer(host, 0),
    bob = new Writer(host, 0);
  ada.select(4, 7);
  ada.indent();
  ada.send();
  ada.hide();
  bob.read();
  bob.select(3, 13);
  bob.type("BOB");
  bob.send();
  ada.read();
  ada.take();
  // a new view of it, and nothing of the others' has come in since
  assert.ok(ada.undo());
  ada.type("x");
  ada.send();
  assert.equal(host.text, "oBOBxee\nend\n");
});

for (const [where, from, to] of [
  ["with the caret behind it", 7, 7],
  ["with the caret in it", 5, 5],
  ["with the caret in front of it", 4, 4],
  ["with the same word selected", 4, 7],
  ["with the same word selected, backwards", 7, 4],
  ["with a part of it selected", 5, 6],
] as const)
  for (const longer of [false, true])
    test(`what a person types over ${longer ? "a longer piece" : "a word"} stays in one piece, ${where}`, () => {
      for (const slow of [false, true]) {
        const { host, ada, bob } = two("one two three");
        ada.select(from, to);
        if (longer) bob.select(2, 10);
        else bob.select(4, 7);
        for (const letter of "Quick") {
          bob.type(letter);
          bob.send();
          if (!slow) ada.read(); // else all of it comes in at once
        }
        ada.read();
        ada.type("ada1");
        ada.send();
        const line = host.text.split("\n")[0];
        assert.ok(line.includes("Quick"), line);
        assert.ok(line.includes("ada1"), line);
        assert.equal(line.length, (longer ? 5 : 10) + 9, line);
      }
    });

test("a caret put behind a word that another person is still typing goes behind the whole word", () => {
  const { host, ada, bob } = two("start ");
  bob.type("bo");
  bob.send();
  ada.read();
  ada.select(8);
  bob.type("b1; bob2;");
  bob.send();
  ada.read();
  ada.type("ada1;");
  ada.send();
  assert.match(host.text, /bob1;.*bob2;/);
  assert.match(host.text, /ada1;/);
});

for (const late of [false, true])
  test(`letters that go on from a word another person has just replaced don't cut the new one${late ? ", late" : ""}`, () => {
    const { host, ada, bob } = two("start ");
    ada.type("ad");
    ada.send();
    bob.read();
    bob.select(6, 8);
    bob.type("b");
    bob.send();
    if (late) ada.type("a1;"); // before Bob's word has come in
    ada.read();
    bob.type("ob1;");
    bob.send();
    ada.read();
    if (!late) ada.type("a1;");
    ada.send();
    assert.equal(host.text, "start bob1;a1;\nend\n");
  });

for (const [what, from, to] of [
  ["beside", 7, 7],
  ["over", 4, 7],
] as const)
  test(`words typed over a selection leave what another person has just typed ${what} it`, () => {
    const { host, ada, bob } = two("one two");
    ada.select(4, 7);
    bob.select(from, to);
    bob.type("Bob");
    bob.send();
    ada.type("ada"); // before Bob's word has come in
    ada.send();
    assert.equal(host.text, what === "over" ? "one Bobada\nend\n" : "one adaBob\nend\n");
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

test("the others' changes come with a selection only where CodeMirror would put it wrong", () => {
  const { host, ada, bob } = two("one alp two", 7);
  /** Bob types one letter, and Ada's view takes it. */
  const theirs = (at: number, letter: string) => {
    bob.select(at);
    bob.type(letter);
    bob.send();
    ada.read();
    const { last } = ada;
    assert.ok(last);
    assert.deepEqual([last.annotation(Transaction.remote), last.scrollIntoView], [true, false]);
    return last.selection?.main.toJSON();
  };
  const elsewhere = () => {
    for (const at of [0, bob.state.doc.line(1).to, bob.state.doc.length]) assert.equal(theirs(at, "x"), undefined);
  };
  const caret = () => ada.state.selection.main.head;
  elsewhere(); // the caret is behind "alp"
  ada.select(caret() - 2);
  elsewhere(); // in the word
  ada.move(EditorSelection.cursor(caret(), 1, undefined, 40));
  elsewhere(); // and there on the way down, with the column it came from
  ada.select(caret(), caret() + 2);
  elsewhere(); // two letters selected
  ada.select(caret());
  ada.type("s");
  ada.send();
  bob.read();
  elsewhere(); // behind a letter of one's own
  assert.equal(theirs(caret(), "b"), undefined);
  // behind a word that stood there, and that Bob goes on with
  const end = ada.state.doc.line(1).to;
  ada.select(end);
  assert.deepEqual(theirs(end, "s"), { anchor: end + 1, head: end + 1 });
  assert.equal(host.text, ada.text);
});

test("three people type at one place at random: everyone's lines stay in one piece, and undo takes back only one's own", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = random(seed),
      eol = seed % 2 ? "\n" : "\r\n",
      host = new Host(`start ${eol}end${eol}`),
      people = ["ada", "bob", "cyd"].map((name) => ({
        name,
        writer: new Writer(host, 6),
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
    const whole = (words: string[]) => words.filter((word) => host.text.split(word).length !== 2),
      cut = (run: string) => run.split("\n").filter((line) => !host.text.includes(line));
    for (const p of people) {
      p.writer.read();
      assert.equal(p.writer.text, host.text, `seed ${seed}: ${p.name}'s file is another one`);
      assert.deepEqual(whole(p.words), [], `seed ${seed}: words in pieces`);
      assert.deepEqual(cut(p.run), [], `seed ${seed}: ${p.name}'s lines in pieces`);
    }
    assert.equal(host.text.replaceAll(eol, "").match(/[\r\n]/), null, `seed ${seed}: another line end`);
    const [ada, ...others] = people,
      typed = host.text;
    while (ada.writer.undo());
    ada.writer.send();
    assert.doesNotMatch(host.text.replace("start", ""), /a/, `seed ${seed}: undo left some of it`);
    assert.deepEqual(whole(others.flatMap((p) => p.words)), [], `seed ${seed}: undo took another's`);
    while (ada.writer.redo());
    ada.writer.send();
    assert.equal(host.text, typed, `seed ${seed}: redo put it elsewhere`);
  }
});

for (const [what, letters, line] of [
  ["types over", "C", "one adabC"],
  ["takes out", "", "one adab"],
] as const)
  test(`the caret stays behind the word somebody goes on with when a third person ${what} the text behind it`, () => {
    for (const adaFirst of [true, false]) {
      const { host, ada, bob } = two("one two", 4),
        cyd = new Writer(host, 0);
      ada.type("a");
      ada.send();
      cyd.read();
      bob.read();
      bob.select(5);
      ada.type("da");
      cyd.select(5, 8);
      cyd.replace(letters);
      for (const writer of adaFirst ? [ada, cyd] : [cyd, ada]) writer.send();
      bob.read(); // both at once
      bob.type("b");
      bob.send();
      assert.equal(host.text, `${line}\nend\n`);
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
      host = new Host(`${line()}\n${line()}\n`),
      // what somebody typed over
      known = new Set<string>(),
      people = [0, 1, 2].map(() => ({
        writer: new Writer(host, 0),
        keys: "",
        selected: new Set<string>(),
        one: new Set<string>(), // the first letters typed over a word selected alone
        reads: 0.05 + rnd() * 0.4,
        sends: 0.05 + rnd() * 0.4,
      }));
    const whole = (text: string) => {
      const last = new Map<number, { at: number; pos: number }>();
      [...text].forEach((c, pos) => {
        const { word, at } = letters[c.charCodeAt(0) - 0xe000] ?? { word: -1, at: 0 },
          before = last.get(word);
        if (word < 0) return;
        assert.ok(!before || (before.pos === pos - 1 && before.at < at), `seed ${seed}: word ${word} is cut`);
        last.set(word, { at, pos });
      });
    };
    const read = ({ writer }: (typeof people)[number]) => {
      writer.read();
      whole(writer.text);
    };
    const send = (p: (typeof people)[number]) => {
      read(p);
      let doc = EditorState.create({ doc: host.text }).doc;
      for (const change of p.writer.page.pendingChanges) {
        change.iterChanges((from, to, _a, _b, letter) => {
          const over = signs(doc.sliceString(from, to));
          for (const c of over) known.add(c);
          // others can put words between a few selected ones, but not into one
          if (p.one.has(letter.toString()))
            assert.ok(
              over.every((c) => p.selected.has(c)),
              `seed ${seed}: a selection took in what others put beside it or in its place`,
            );
        });
        doc = change.apply(doc);
      }
      p.writer.send();
    };
    for (let turn = 0; turn < 200; turn++)
      for (const p of people) {
        const { state } = p.writer;
        if (!p.keys && turn < 160 && rnd() < 0.3) {
          // a word or a few of them, or the caret beside one
          const line = state.doc.line(any(2) + 1),
            start = line.from,
            all = [...line.text.matchAll(/\S+/g)];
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
            const over = signs(state.doc.sliceString(from, to));
            for (const c of over) p.selected.add(c);
            // two words can stand side by side with no space
            if (new Set(over.map((c) => letters[c.charCodeAt(0) - 0xe000].word)).size === 1)
              p.one.add(sign(letters.length));
          }
          p.keys = word(2 + any(4)) + (rnd() < 0.5 ? ` ${word(3)}` : "");
        } else if (p.keys && rnd() < 0.5) {
          const { from, to } = state.selection.main;
          for (const c of signs(state.doc.sliceString(from, to))) known.add(c);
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
    whole(host.text);
    for (const p of people) {
      read(p);
      assert.equal(p.writer.text, host.text, `seed ${seed}: a page has another file`);
    }
    const left = host.text,
      unseen = letters.filter((_, i) => !left.includes(sign(i)) && !known.has(sign(i)));
    assert.deepEqual(unseen, [], `seed ${seed}: letters are gone that nobody took away`);
  }
});

test("three people type over words, press Enter, indent, undo and redo at random: no selection comes back inside out", () => {
  for (let seed = 1; seed <= 100; seed++) {
    const rnd = random(seed),
      any = (n: number) => Math.floor(rnd() * n),
      host = new Host("one two three four\r\n  \n    five six  seven eight\n"),
      people = [0, 1, 2].map(() => ({
        writer: new Writer(host, 0),
        reads: 0.05 + rnd() * 0.4,
        sends: 0.05 + rnd() * 0.4,
      }));
    for (let turn = 0; turn < 200; turn++)
      for (const { writer, reads, sends } of people) {
        const roll = rnd(),
          { doc } = writer.state;
        if (roll < 0.1) writer.select(any(doc.length + 1), any(doc.length + 1));
        else if (roll < 0.4) writer.type("abc "[any(4)]);
        else if (roll < 0.45) writer.indent();
        else if (roll < 0.55) writer.undo();
        else if (roll < 0.6) writer.redo();
        else if (roll < 0.65) writer.enter();
        const { from, to } = writer.state.selection.main;
        assert.ok(from <= to, `seed ${seed}: a selection from ${from} to ${to}`);
        if (rnd() < reads) writer.read();
        if (rnd() < sends) writer.send();
      }
    for (const { writer } of people) writer.send();
    for (const { writer } of people) {
      writer.read();
      assert.equal(writer.text, host.text, `seed ${seed}: a page has another file`);
    }
  }
});
