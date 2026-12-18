import assert from "node:assert/strict";
import test from "node:test";
import { OrderedSession, Receipts } from "@paperboatlab/collab/core";
import { people } from "@paperboatlab/collab/presence";

const target = { workspace: "one", document: "plan" };
const alice = { ...target, actor: "alice", window: "A" },
  bob = { ...target, actor: "bob", window: "B" };
const first = { session: "v1", epoch: 1, version: 0, batch: "one", steps: ["a", "a"] };

test("access is checked before submission, catch-up, duplicate acknowledgment and receipt lookup", () => {
  let authorized = true;
  const order = new OrderedSession<string>({
    ...target,
    session: first.session,
    allowed: (s) => authorized && s.actor === "alice" && s.window === "A",
  });
  assert.equal(order.submit(alice, first, () => true).kind, "accepted");
  for (const scope of [
    { ...alice, workspace: "two" },
    { ...alice, document: "notes" },
    { ...alice, actor: "bob" },
    { ...alice, window: "B" },
    bob,
    alice,
  ]) {
    if (scope === alice) authorized = false;
    for (const steps of [first.steps, []]) {
      assert.deepEqual(
        order.submit(scope, { ...first, steps }, () => assert.fail()),
        { kind: "forbidden" },
      );
      assert.equal(order.receipt(scope), undefined);
    }
  }
  assert.equal(order.version, 2);
});

test("atomic batches, stale log recovery and receipts survive the last viewer leaving", () => {
  const receipts = new Receipts();
  const options = { ...target, session: first.session, receipts, allowed: () => true, limit: 2 };
  const order = new OrderedSession<string>(options);
  assert.equal(order.submit(alice, first, () => false).kind, "resync");
  assert.equal(order.version, 0);
  assert.equal(order.receipt(alice), undefined);
  assert.deepEqual(
    order.submit(alice, first, () => true),
    { kind: "accepted", from: 1, version: 2 },
  );
  assert.deepEqual(
    order.submit(bob, first, () => assert.fail()),
    {
      kind: "behind",
      version: 2,
      steps: [
        { version: 1, step: "a", by: "A", batch: "one" },
        { version: 2, step: "a", by: "A", batch: "one" },
      ],
    },
  );
  assert.equal(order.submit(bob, { ...first, version: 2 }, () => true).kind, "accepted");
  assert.deepEqual(
    order.submit(alice, first, () => assert.fail()),
    { kind: "duplicate", version: 2 },
  );
  assert.equal(order.submit(alice, { ...first, steps: [] }, () => assert.fail()).kind, "resync");
  order.reset();
  assert.equal(order.submit(alice, first, () => assert.fail()).kind, "resync");
  const reopened = new OrderedSession<string>({ ...options, session: "v2" });
  assert.equal(reopened.submit(alice, first, () => assert.fail()).kind, "rejoin");
  assert.deepEqual(reopened.receipt(alice), { session: "v1", epoch: 1, version: 0, count: 2, batch: "one" });
});

test("presence hides inaccessible paths before grouping windows", () => {
  const peer = { actor: "a", name: "A", online: false, lostAt: 10, documents: ["file", "hidden", "private"] };
  const viewer = { actor: "b", document: "file" };
  assert.deepEqual(
    people(
      viewer,
      [peer, { ...peer, online: true, documents: ["file"] }, { ...peer, actor: "b" }],
      (p) => p === "file",
    ),
    [
      { name: "A", state: "here", document: "file" },
      { name: "A", state: "lost", since: 10 },
    ],
  );
});
