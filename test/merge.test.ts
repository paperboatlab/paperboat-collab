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
  assert.equal(merge3(was, theirs, mine).text, theirs);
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
