// A window the server lets in no more, its stream still open: however often it is made to join, one retry waits.
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { FileTextSession } from "@paperboatlab/collab/client";

test("refused joins don't each start a retry of their own", async () => {
  const jobs: (() => void)[] = [];
  let joins = 0,
    letIn = true;
  const window = new FileTextSession({
    path: "note",
    window: "window",
    text: "",
    connected: () => true,
    later: (job) => void jobs.push(job),
    async ask(route) {
      if (route === "join") joins++;
      if (route !== "join" || !letIn) return { status: 403, body: {} };
      return { status: 200, body: { session: "s", epoch: 1, version: 0, text: "one\n", saved: true } };
    },
  });
  window.start();
  await turn();
  assert.equal(window.status().joined, true);
  letIn = false;
  // what a page does every second and a half while its stream is open and the server doesn't have it
  for (let i = 0; i < 20; i++) {
    window.again();
    await turn();
  }
  assert.equal(jobs.length, 1, "one retry waits");
  for (let i = 0; i < 5; i++) {
    const before = joins;
    assert.equal(jobs.length, 1);
    jobs.shift()?.();
    await turn();
    assert.equal(joins, before + 1, "and it asks once");
  }
  // let in again, the retry that waits brings the window back
  letIn = true;
  jobs.shift()?.();
  await turn();
  assert.equal(window.status().away, false);
  assert.equal(jobs.length, 0);
});
