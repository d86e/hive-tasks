import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { add, git, list, makeRepo, tasks } from "./helpers.mjs";

function leaseRefs(dir) {
  const refs = git(dir, ["for-each-ref", "refs/hive/v1/lease", "--format=%(refname)"]);
  return refs ? refs.split("\n").filter(Boolean) : [];
}

function events(dir) {
  const file = path.join(dir, ".hive", "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function treeEntries(dir) {
  const raw = git(dir, ["ls-tree", "--name-only", "refs/hive/v1/tasks"]);
  return raw ? raw.split("\n").filter(Boolean) : [];
}

function byId(dir, id) {
  return list(dir).find((task) => task.id === id);
}

test("rm deletes pending, done, failed and blocked cards and removes their blobs", () => {
  const dir = makeRepo();
  const pending = add(dir, ["--title", "pending card"]);
  const done = add(dir, ["--title", "done card"]);
  const failed = add(dir, ["--title", "failed card"]);
  const blocked = add(dir, ["--title", "blocked card"]);

  for (const id of [done, failed]) assert.equal(tasks(dir, ["claim", id, "--agent", "a"]).status, 0);
  assert.equal(tasks(dir, ["done", done]).status, 0);
  assert.equal(tasks(dir, ["fail", failed, "--reason", "boom"]).status, 0);
  assert.equal(tasks(dir, ["block", blocked, "--reason", "hold"]).status, 0);

  for (const [id, state] of [[pending, "pending"], [done, "done"], [failed, "failed"], [blocked, "blocked"]]) {
    const removed = tasks(dir, ["rm", id, "--agent", "cleaner"]);
    assert.equal(removed.status, 0, removed.stderr);
    assert.match(removed.stdout, new RegExp("\\[" + state + "\\]"));
    assert.equal(byId(dir, id), undefined, id + " is still on the board");
  }

  assert.deepEqual(list(dir), []);
  assert.deepEqual(treeEntries(dir), []);
});

test("a claimed card is refused without --force and keeps its lease", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "claimed card", "--scope", "src/a.ts"]);
  assert.equal(tasks(dir, ["claim", id, "--agent", "agent-A"]).status, 0);
  assert.deepEqual(leaseRefs(dir), ["refs/hive/v1/lease/src/a.ts/__key__"]);

  const refused = tasks(dir, ["rm", id]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /is claimed by agent-A/);
  assert.match(refused.stderr, /release or reopen/);
  assert.match(refused.stderr, /--force/);

  assert.equal(byId(dir, id).state, "claimed");
  assert.deepEqual(leaseRefs(dir), ["refs/hive/v1/lease/src/a.ts/__key__"]);
});

test("rm --force releases the claim's leases before deleting a claimed card", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "force me", "--scope", "src/a.ts"]);
  assert.equal(tasks(dir, ["claim", id, "--agent", "agent-A"]).status, 0);

  const forced = tasks(dir, ["rm", id, "--force", "--agent", "cleaner"]);
  assert.equal(forced.status, 0, forced.stderr);
  assert.deepEqual(leaseRefs(dir), []);
  assert.deepEqual(list(dir), []);
});

test("rm writes one task_delete event with id, state and actor", () => {
  const dir = makeRepo();
  const pending = add(dir, ["--title", "event pending"]);
  assert.equal(tasks(dir, ["rm", pending, "--agent", "cleaner"]).status, 0);

  const claimed = add(dir, ["--title", "event claimed", "--scope", "src/a.ts"]);
  assert.equal(tasks(dir, ["claim", claimed, "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["rm", claimed, "--force", "--agent", "cleaner"]).status, 0);

  const deletes = events(dir).filter((event) => event.kind === "task_delete");
  assert.equal(deletes.length, 2);
  assert.deepEqual(deletes.map((event) => [event.id, event.task, event.state, event.actor]), [
    [pending, pending, "pending", "cleaner"],
    [claimed, claimed, "claimed", "cleaner"],
  ]);
});

test("rm refuses unknown ids, needs an id, and a second delete is not idempotent", () => {
  const dir = makeRepo();
  const missing = tasks(dir, ["rm"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /needs a task id/);

  const unknown = tasks(dir, ["rm", "no-such-card"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no such task/);
  assert.deepEqual(list(dir), []);

  const id = add(dir, ["--title", "once only"]);
  assert.equal(tasks(dir, ["rm", id]).status, 0);

  for (const args of [["rm", id], ["rm", id, "--force"]]) {
    const second = tasks(dir, args);
    assert.equal(second.status, 2, "a second rm must not succeed silently");
    assert.match(second.stderr, /no such task/);
  }
});

test("rm --json prints the deleted card, and only the removed card is gone", () => {
  const dir = makeRepo();
  const keep = add(dir, ["--title", "keep me"]);
  const id = add(dir, ["--title", "json card", "--role", "tester"]);

  const out = tasks(dir, ["rm", id, "--json"]);
  assert.equal(out.status, 0, out.stderr);
  const card = JSON.parse(out.stdout);
  assert.equal(card.id, id);
  assert.equal(card.title, "json card");
  assert.equal(card.state, "pending");
  assert.equal(card.deleted, true);

  assert.deepEqual(list(dir).map((task) => task.id), [keep]);
});
