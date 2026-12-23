import assert from "node:assert/strict";
import test from "node:test";
import { OrderedSession, Receipts } from "@paperboatlab/collab/core";
import { type Presence, people } from "@paperboatlab/collab/presence";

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

test("a renamed document keeps its session and steps, asked for under its new name only", () => {
  const order = new OrderedSession<string>({ ...target, session: first.session, allowed: () => true });
  order.submit(alice, first, () => true);
  order.moved("draft");
  assert.equal(order.submit(bob, { ...first, version: 2 }, () => assert.fail()).kind, "forbidden");
  const behind = order.submit({ ...bob, document: "draft" }, first, () => assert.fail());
  assert.equal(behind.kind, "behind");
  assert.deepEqual(order.position, { session: first.session, epoch: 1, version: 2 });
});

test("presence hides inaccessible paths before grouping windows", () => {
  const peer = { actor: "a", name: "A", online: false, lostAt: 10, documents: ["file", "hidden", "private"] };
  const viewer = { actor: "b", document: "file" };
  const expected: Presence[] = [
    { actor: "a", name: "A", state: "here", document: "file" },
    { actor: "a", name: "A", state: "lost", since: 10 },
  ];
  assert.deepEqual(
    people(
      viewer,
      [peer, { ...peer, online: true, documents: ["file"] }, { ...peer, actor: "b" }],
      (p) => p === "file",
    ),
    expected,
  );
});

test("presence keeps distinct actors with identical display names separate", () => {
  const viewer = { actor: "viewer", document: "file" };
  const visible = (doc: string, actor: string) =>
    doc === "file" || doc === "other" || (doc === "scoped" && actor === "a1");

  // Same document, viewer with the same name excluded
  assert.deepEqual(
    people(
      viewer,
      [
        { actor: "viewer", name: "Alex", online: true, lostAt: 0, documents: ["file"] },
        { actor: "a1", name: "Alex", online: true, lostAt: 0, documents: ["file"] },
        { actor: "a2", name: "Alex", online: true, lostAt: 0, documents: ["file"] },
      ],
      visible,
    ),
    [
      { actor: "a1", name: "Alex", state: "here", document: "file" },
      { actor: "a2", name: "Alex", state: "here", document: "file" },
    ],
  );

  // Different documents
  assert.deepEqual(
    people(
      viewer,
      [
        { actor: "a1", name: "Alex", online: true, lostAt: 0, documents: ["file"] },
        { actor: "a2", name: "Alex", online: true, lostAt: 0, documents: ["other"] },
      ],
      visible,
    ),
    [
      { actor: "a1", name: "Alex", state: "here", document: "file" },
      { actor: "a2", name: "Alex", state: "away", document: "other" },
    ],
  );

  // Hidden documents collapse per actor without merging distinct actors, respecting per-actor visibility
  assert.deepEqual(
    people(
      viewer,
      [
        { actor: "a1", name: "Alex", online: true, lostAt: 0, documents: ["hidden-1", "hidden-2", "scoped"] },
        { actor: "a2", name: "Alex", online: true, lostAt: 0, documents: ["hidden-1", "scoped"] },
      ],
      visible,
    ),
    [
      { actor: "a1", name: "Alex", state: "away" },
      { actor: "a1", name: "Alex", state: "away", document: "scoped" },
      { actor: "a2", name: "Alex", state: "away" },
    ],
  );

  // Disconnect and reconnect stay scoped to each actor
  assert.deepEqual(
    people(
      viewer,
      [
        { actor: "a1", name: "Alex", online: false, lostAt: 100, documents: ["file", "hidden"] },
        { actor: "a2", name: "Alex", online: true, lostAt: 0, documents: ["file", "hidden"] },
      ],
      visible,
    ),
    [
      { actor: "a1", name: "Alex", state: "lost", document: "file", since: 100 },
      { actor: "a1", name: "Alex", state: "lost", since: 100 },
      { actor: "a2", name: "Alex", state: "here", document: "file" },
      { actor: "a2", name: "Alex", state: "away" },
    ],
  );

  assert.deepEqual(
    people(
      viewer,
      [
        { actor: "a1", name: "Alex", online: true, lostAt: 0, documents: ["file"] },
        { actor: "a2", name: "Alex", online: false, lostAt: 200, documents: ["file"] },
      ],
      visible,
    ),
    [
      { actor: "a1", name: "Alex", state: "here", document: "file" },
      { actor: "a2", name: "Alex", state: "lost", document: "file", since: 200 },
    ],
  );
});

test("presence merges multi-window sessions for the same actor and document", () => {
  const viewer = { actor: "viewer", document: "file" };
  const visible = (doc: string) => doc === "file" || doc === "other";

  // Multiple lost windows merge using the latest lostAt
  assert.deepEqual(
    people(
      viewer,
      [
        { actor: "a1", name: "Alex", online: false, lostAt: 10, documents: ["file", "hidden-1"] },
        { actor: "a1", name: "Alex", online: false, lostAt: 25, documents: ["file", "hidden-2"] },
        { actor: "a1", name: "Alex", online: false, lostAt: 15, documents: ["file", null] },
      ],
      visible,
    ),
    [
      { actor: "a1", name: "Alex", state: "lost", document: "file", since: 25 },
      { actor: "a1", name: "Alex", state: "lost", since: 25 },
    ],
  );

  // Any online window makes the merged (actor, document) entry online and drops since
  assert.deepEqual(
    people(
      viewer,
      [
        { actor: "a1", name: "Alex", online: false, lostAt: 30, documents: ["file", "other", "hidden-1"] },
        { actor: "a1", name: "Alex", online: true, lostAt: 0, documents: ["file", "hidden-2"] },
        { actor: "a1", name: "Alex", online: false, lostAt: 40, documents: ["other"] },
      ],
      visible,
    ),
    [
      { actor: "a1", name: "Alex", state: "here", document: "file" },
      { actor: "a1", name: "Alex", state: "lost", document: "other", since: 40 },
      { actor: "a1", name: "Alex", state: "away" },
    ],
  );
});
