// Two texts typed from one, merged in their lines (malachite#523).
import assert from "node:assert/strict";
import test from "node:test";
import { diff } from "@paperboatlab/collab/core";
import { merge3 } from "@paperboatlab/collab/merge";

const base = "# T\n\nalpha\n\nmiddle\n\nbeta\n";

test("changes in different places are both kept", () => {
  const mine = base.replace("alpha", "alpha A"),
    theirs = base.replace("beta", "beta B");
  assert.deepEqual(merge3(base, mine, theirs), { text: mine.replace("beta", "beta B"), clashes: 0 });
  // lines next to each other, one each
  assert.deepEqual(merge3("- a\n- b\n", "- a A\n- b\n", "- a\n- b B\n"), { text: "- a A\n- b B\n", clashes: 0 });
  // a new line above a changed one
  assert.deepEqual(merge3("a\nb\n", "a\nnew\nb\n", "a\nb B\n"), { text: "a\nnew\nb B\n", clashes: 0 });
  // one side removed a block, the other added at the end
  assert.deepEqual(merge3(base, base.replace("middle\n\n", ""), `${base}\nend\n`), {
    text: "# T\n\nalpha\n\nbeta\n\nend\n",
    clashes: 0,
  });
});

test("the same line changed on both sides clashes, mine there and their other changes kept", () => {
  const mine = base.replace("middle", "middle A"),
    theirs = base.replace("middle", "middle B").replace("beta", "beta B");
  assert.deepEqual(merge3(base, mine, theirs), { text: mine.replace("beta", "beta B"), clashes: 1 });
  // two new lines at one spot: whose goes first isn't known
  assert.equal(merge3(base, `${base}A\n`, `${base}B\n`).clashes, 1);
});

test("the same change on both sides, or one side unchanged, asks nothing", () => {
  const mine = base.replace("middle", "middle A");
  assert.deepEqual(merge3(base, mine, mine), { text: mine, clashes: 0 });
  assert.deepEqual(merge3(base, base, mine), { text: mine, clashes: 0 });
  assert.deepEqual(merge3(base, mine, base), { text: mine, clashes: 0 });
  assert.deepEqual(merge3(base, mine, mine.replace("beta", "beta B")), {
    text: mine.replace("beta", "beta B"),
    clashes: 0,
  });
});

test("a file with CRLF lines typed over with LF ones (Edit source) is not all changed", () => {
  const crlf = base.replaceAll("\n", "\r\n");
  assert.deepEqual(merge3(crlf, base.replace("alpha", "alpha A"), crlf.replace("beta", "beta B")), {
    text: base.replace("alpha", "alpha A").replace("beta", "beta B"),
    clashes: 0,
  });
});

test("diff: the hunks make a into b, whatever the two are", () => {
  let seed = 7;
  const rnd = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  for (let i = 0; i < 500; i++) {
    const a = Array.from({ length: rnd(12) }, () => "abc"[rnd(3)]),
      b = Array.from({ length: rnd(12) }, () => "abc"[rnd(3)]),
      out: string[] = [];
    let at = 0;
    for (const h of diff(a, b)) {
      assert.ok(h.from >= at && h.to >= h.from, `in order: ${a} → ${b}`);
      out.push(...a.slice(at, h.from), ...h.with);
      at = h.to;
    }
    out.push(...a.slice(at));
    assert.deepEqual(out, b, `${a} → ${b}`);
  }
});

// a line diff takes the blank line for one that stayed, and read their change of the line as two changes
test("a changed line beside a blank one is kept once, whichever side is picked (malachite#575)", () => {
  const texts = ["\nshared words\n", "\nshared words left\nbelow", "above\nshared words right\n\n"];
  for (const eol of ["\n", "\r\n"]) {
    const [was, mine, theirs] = texts.map((t) => t.replaceAll("\n", eol));
    // Keep mine: my line and my end without a newline, and their new first line
    const kept = merge3(was, mine, theirs);
    assert.equal(kept.text, `above${eol}shared words left${eol}below`);
    assert.ok(kept.clashes);
    // Load from disk: their text, whose end has the blank line they added
    const loaded = merge3(was, theirs, mine);
    assert.equal(loaded.text, theirs);
    assert.ok(loaded.clashes);
  }
  // a rule or a fence beside it says as little
  const ruled = merge3(
    "---\nshared words\n---\n",
    "---\nshared words left\n---\n",
    "title\nshared words right\n---\n---\n",
  );
  assert.equal(ruled.text, "title\nshared words left\n---\n---\n");
});

// the old line's place in their text is a blank one: the line diff says it was replaced, not taken out
test("a changed line that a blank one took the place of is still one line (malachite#575)", () => {
  const was = "# Balance\n\nTune the gain\n",
    mine = "# Balance\n\nTune the gain with LQR\nthen check it\n",
    theirs = "# Balance\nMeasured on the bench.\nTune the gain by hand\n\n\n";
  // my line once, and the blank lines they added at the end
  assert.equal(
    merge3(was, mine, theirs).text,
    "# Balance\nMeasured on the bench.\nTune the gain with LQR\nthen check it\n\n\n",
  );
  // their line once, and the line I put in below it
  assert.equal(merge3(was, theirs, mine).text, theirs.replace("by hand\n", "by hand\nthen check it\n"));
});

test("lines said twice on purpose stay twice, and changes apart from each other are both kept", () => {
  const was = "go\n\ngo\n\ngo\n";
  assert.deepEqual(merge3(was, "go\n\nstop\n\ngo\n", "first\n\ngo\n\ngo\n\ngo\n"), {
    text: "first\n\ngo\n\nstop\n\ngo\n",
    clashes: 0,
  });
  // one side moved a paragraph over a blank line, the other changed one further on
  assert.deepEqual(
    merge3(
      "one two\n\nthree four\n\nfive six\n",
      "three four\n\none two\n\nfive six\n",
      "one two\n\nthree four\n\nfive six B\n",
    ),
    { text: "three four\n\none two\n\nfive six B\n", clashes: 0 },
  );
});

// paperboat-collab#55: changed lines that touch are one change, and one of them that both changed took the rest along
const two = "parameter Real J = 1;\nparameter Real d = 0.1;\n";
const J = (v: number) => `parameter Real J = ${v};`,
  d = (v: number) => `parameter Real d = ${v};`;

test("a change on the line beside one that both changed stays", () => {
  const one = `${J(2)}\n${d(0.1)}\n`,
    other = `${J(3)}\n${d(0.3)}\n`;
  // whichever side's lines are kept, the second line is the one that was changed
  assert.deepEqual(merge3(two, one, other), { text: `${J(2)}\n${d(0.3)}\n`, clashes: 1 });
  assert.deepEqual(merge3(two, other, one), { text: other, clashes: 1 });
  // the line above the clash
  assert.deepEqual(merge3(two, `${J(1)}\n${d(2)}\n`, `${J(3)}\n${d(3)}\n`), {
    text: `${J(3)}\n${d(2)}\n`,
    clashes: 1,
  });
});

test("a line put in or taken out beside a clash goes in", () => {
  const added = "parameter Real k = 5;";
  for (const [theirs, text] of [
    [`${J(3)}\n${added}\n${d(0.1)}\n`, `${J(2)}\n${added}\n${d(0.1)}\n`], // put in below
    [`${added}\n${J(3)}\n${d(0.1)}\n`, `${added}\n${J(2)}\n${d(0.1)}\n`], // and above
    [`${J(3)}\n`, `${J(2)}\n`], // taken out below
  ]) {
    assert.deepEqual(merge3(two, `${J(2)}\n${d(0.1)}\n`, theirs), { text, clashes: 1 });
    // the other way round their line is mine, and stays as well
    assert.deepEqual(merge3(two, theirs, `${J(2)}\n${d(0.1)}\n`), { text: theirs, clashes: 1 });
  }
});

test("one place for lines next to each other that both changed, two for two apart", () => {
  const was = "a one\nb two\nc three\n";
  assert.equal(merge3(was, "a one x\nb two x\nc three\n", "a one y\nb two y\nc three y\n").clashes, 1);
  assert.deepEqual(merge3(was, "a one x\nb two\nc three x\n", "a one y\nb two y\nc three y\n"), {
    text: "a one x\nb two y\nc three x\n",
    clashes: 2,
  });
  // the same words on a line are no clash, beside one that is
  assert.deepEqual(merge3(was, "a one x\nb two x\nc three\n", "a one x\nb two x\nc three y\n"), {
    text: "a one x\nb two x\nc three y\n",
    clashes: 0,
  });
});

test("lines that can't be told apart stay one clash, with nobody's words mixed in or said twice", () => {
  const lines = "intro line\nthe quick brown fox jumps over the lazy dog\n",
    typed = "intro line\nthe quick brown fox jumps high over the lazy dog\n";
  // one broke the line in two, the other typed in it: their second half would say its words again
  const broken = "intro line\nthe quick brown fox\njumps over the lazy dog\n";
  assert.deepEqual(merge3(lines, typed, broken), { text: typed, clashes: 1 });
  assert.deepEqual(merge3(lines, broken, typed), { text: broken, clashes: 1 });
  // one joined two lines
  const apart = "the quick brown fox\njumps over the lazy dog\n",
    joined = "the quick brown fox jumps over the lazy dog\n",
    second = "the quick brown fox\njumps over the lazy old dog\n";
  assert.deepEqual(merge3(apart, second, joined), { text: second, clashes: 1 });
  assert.deepEqual(merge3(apart, joined, second), { text: joined, clashes: 1 });
  // both put a block in at one spot
  const block = (w: string) => `top\nfirst of ${w}\nsecond of ${w}\nend\n`;
  assert.deepEqual(merge3("top\nend\n", block("mine"), block("theirs")), { text: block("mine"), clashes: 1 });
  // one broke the line and typed in it too, the other typed at its end: not their lines and mine as well
  const grown = "gain damping angle\n",
    split = "gain mass rotor\ndamping\n";
  assert.deepEqual(merge3("gain damping\n", grown, split), { text: grown, clashes: 1 });
  assert.deepEqual(merge3("gain damping\n", split, grown), { text: split, clashes: 1 });
  // two lines broken and typed in, where a word was taken out of the first: no word of both goes
  const bench = "gain mass\nrotor bench test\n",
    less = "mass\nrotor bench test\n",
    wrapped = "gain\nmass\nrotor value\nbench test\n";
  assert.deepEqual(merge3(bench, less, wrapped), { text: less, clashes: 1 });
  assert.deepEqual(merge3(bench, wrapped, less), { text: wrapped, clashes: 1 });
  // new lines with nothing like them in place of the old ones: neither is half applied
  const was = "alpha beta\ngamma delta\n";
  assert.deepEqual(merge3(was, "alpha beta\ngamma delta too\n", "new words here\n"), {
    text: "alpha beta\ngamma delta too\n",
    clashes: 1,
  });
  // both put the same line in beside the line both changed: once
  const one = "import SI;\nparameter Real J = 2;\n",
    other = "parameter Real J = 3;\nimport SI;\n";
  assert.deepEqual(merge3("parameter Real J = 1;\n", one, other), { text: one, clashes: 1 });
  assert.deepEqual(merge3("parameter Real J = 1;\n", other, one), { text: other, clashes: 1 });
});

// What one person did to the lines of a text: a line `changed` or taken out (null), and new lines put in before one.
type Did = { changed: Map<number, string | null>; put: Map<number, string[]> };

function chance(seed: number) {
  return (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
}

/** A line keeps two words of its own however it is changed, so that which line is which is never in doubt. */
const line = (i: number, by = "as") => `a${i} b${i} ${by}${i}`;
const textOf = (lines: string[]) => lines.map((l) => `${l}\n`).join("");

function written(base: string[], did: Did) {
  const out: string[] = [];
  for (let i = 0; i <= base.length; i++) {
    out.push(...(did.put.get(i) ?? []));
    const now = did.changed.get(i);
    if (i < base.length && now !== null) out.push(now ?? base[i]);
  }
  return out;
}

/** One person's edits, `often` in ten of the lines and places. No new lines beside one that they took out: the two
 *  would read as one line written anew. */
function edits(rnd: (n: number) => number, n: number, by: string, often: number): Did {
  const did: Did = { changed: new Map(), put: new Map() };
  for (let i = 0; i <= n; i++) {
    if (rnd(10) < often / 2 && did.changed.get(i - 1) !== null)
      did.put.set(
        i,
        Array.from({ length: 1 + rnd(3) }, (_, k) => `${by}new${i}x${k} ${by}more${i}x${k}`),
      );
    if (i === n || rnd(10) >= often) continue;
    const take = !did.put.has(i) && rnd(3) === 0;
    did.changed.set(i, take ? null : line(i, by));
  }
  return did;
}

/** The join worked out from what each person did, not from the texts: a line or place that only one of them touched is
 *  as that one left it, and where both did, mine stands. Lines next to each other that both changed are one clash. */
function reference(base: string[], mine: Did, theirs: Did) {
  const out: string[] = [];
  let clashes = 0,
    end = -1; // where the last line or place that both changed ends: place i is i to i, line i is i to i + 1
  const met = (from: number, to: number) => {
    if (from > end) clashes++;
    end = to;
  };
  for (let i = 0; i <= base.length; i++) {
    const [a, b] = [mine.put.get(i), theirs.put.get(i)];
    if (a && b) met(i, i);
    out.push(...(a ?? b ?? []));
    if (i === base.length) break;
    const [m, t] = [mine.changed.get(i), theirs.changed.get(i)];
    if (m !== undefined && t !== undefined && m !== t) met(i, i + 1);
    const now = m !== undefined ? m : t !== undefined ? t : base[i];
    if (now !== null) out.push(now);
  }
  return { text: textOf(out), clashes };
}

/** Two people's edits of one text. Where both put new lines at one place, neither has changed a line beside it, so
 *  that the two blocks are a clash whichever way the lines are read. Now and then both make the same change. */
function two_people(rnd: (n: number) => number, n: number, often: number) {
  const base = Array.from({ length: n }, (_, i) => line(i)),
    mine = edits(rnd, n, "mine", often),
    theirs = edits(rnd, n, "theirs", often);
  for (const [i, now] of mine.changed)
    if (rnd(6) === 0 && !(now === null && (theirs.put.has(i) || theirs.put.has(i + 1)))) theirs.changed.set(i, now);
  const beside = (did: Did, i: number) => did.changed.has(i - 1) || did.changed.has(i);
  for (const i of [...theirs.put.keys()])
    if (mine.put.has(i) && (beside(mine, i) || beside(theirs, i))) theirs.put.delete(i);
  return { base, mine, theirs };
}

test("at random: what only one person touched is as they left it, both ways round", () => {
  for (let seed = 1; seed <= 4000; seed++) {
    const rnd = chance(seed),
      { base, mine, theirs } = two_people(rnd, 1 + rnd(12), 1 + rnd(5));
    const was = textOf(base),
      a = textOf(written(base, mine)),
      b = textOf(written(base, theirs));
    if (a === b || a === was || b === was) continue;
    assert.deepEqual(merge3(was, a, b), reference(base, mine, theirs), `seed ${seed}`);
    assert.deepEqual(merge3(was, b, a), reference(base, theirs, mine), `seed ${seed}, the other way round`);
  }
});

test("at random, anything goes: no line that neither wrote, none twice, and mine are all in", () => {
  for (let seed = 1; seed <= 4000; seed++) {
    const rnd = chance(seed),
      n = 1 + rnd(10),
      plain = seed % 2 === 0; // every other round has no blank lines, and each line once
    const base = Array.from({ length: n }, (_, i) => (!plain && rnd(4) === 0 ? "" : line(i)));
    const person = (by: string) => {
      const out = [...base];
      for (let k = rnd(5); k >= 0; k--) {
        const at = rnd(out.length + 1),
          put = Array.from({ length: rnd(3) }, (_, j) => (!plain && rnd(3) === 0 ? "" : `${by}${k}x${j} new`));
        if (rnd(3) === 0 && at < out.length)
          out[at] = out[at] && `${out[at].split(" ").slice(0, 2).join(" ")} ${by}${k}`;
        else out.splice(at, rnd(3), ...put);
      }
      return out;
    };
    const mine = person("mine"),
      theirs = person("theirs"),
      was = textOf(base),
      { text, clashes } = merge3(was, textOf(mine), textOf(theirs)),
      got = text.split("\n").slice(0, -1),
      said = got.filter((l) => l);
    const at = `seed ${seed}: ${JSON.stringify([base, mine, theirs, got])}`;
    for (const l of said) assert.ok(mine.includes(l) || theirs.includes(l), at);
    if (!plain) continue;
    assert.equal(new Set(said).size, said.length, at);
    // what I wrote is there, and what I took out is not
    for (const l of mine) assert.ok(base.includes(l) || got.includes(l), at);
    for (const l of base) assert.ok(mine.includes(l) || !got.includes(l), at);
    // with no clash, so is what they did, and it makes no difference who keeps theirs
    if (clashes) continue;
    for (const l of theirs) assert.ok(base.includes(l) || got.includes(l), at);
    for (const l of base) assert.ok(theirs.includes(l) || !got.includes(l), at);
    assert.equal(merge3(was, textOf(theirs), textOf(mine)).text, text, at);
  }
});

test("a file of 5000 lines that both changed all over is joined in good time", () => {
  const { base, mine, theirs } = two_people(chance(5), 5000, 2);
  const was = textOf(base),
    a = textOf(written(base, mine)),
    b = textOf(written(base, theirs)),
    from = performance.now();
  const joined = merge3(was, a, b);
  assert.ok(performance.now() - from < 5000);
  assert.deepEqual(joined, reference(base, mine, theirs));
});
