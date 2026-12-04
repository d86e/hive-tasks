import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { add, git, list, makeRepo, tasks } from "./helpers.mjs";

const byId = (dir, id) => list(dir).find((task) => task.id === id);
const rawCard = (dir, id) => JSON.parse(git(dir, ["cat-file", "blob", "refs/hive/v1/tasks:" + id]));

/**
 * Rewrite one card blob directly, the way an external metadata edit (title,
 * goal, tags) would: the tree ref moves, the lane does not.
 */
function rewriteCard(dir, id, change) {
  const tree = git(dir, ["rev-parse", "refs/hive/v1/tasks"]);
  const next = change(rawCard(dir, id));
  const blob = git(dir, ["hash-object", "-w", "--stdin"], { input: JSON.stringify(next) });
  const index = path.join(dir, ".git", "state-changed-test-index");
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    git(dir, ["read-tree", tree], { env });
    git(dir, ["update-index", "--add", "--cacheinfo", "100644," + blob + "," + id], { env });
    const updatedTree = git(dir, ["write-tree"], { env });
    git(dir, ["update-ref", "refs/hive/v1/tasks", updatedTree], { env });
  } finally {
    fs.rmSync(index, { force: true });
  }
}

test("stateChangedAt moves on a real lane change and not on renew", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "timed card"]);
  const created = byId(dir, id);
  assert.match(created.stateChangedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(created.stateChangedAt, created.createdAt);

  assert.equal(tasks(dir, ["claim", id, "--agent", "agent-A"]).status, 0);
  const claimed = byId(dir, id);
  assert.equal(claimed.state, "claimed");
  assert.notEqual(claimed.stateChangedAt, created.stateChangedAt);

  // renew only extends the claim: the lane is the same, so it must not move.
  assert.equal(tasks(dir, ["renew", id, "--agent", "agent-A", "--ttl", "2m"]).status, 0);
  assert.equal(byId(dir, id).stateChangedAt, claimed.stateChangedAt);

  assert.equal(tasks(dir, ["fail", id, "--reason", "boom"]).status, 0);
  const failed = byId(dir, id);
  assert.equal(failed.state, "failed");
  assert.notEqual(failed.stateChangedAt, claimed.stateChangedAt);

  assert.equal(tasks(dir, ["retry", id]).status, 0);
  const retried = byId(dir, id);
  assert.equal(retried.state, "pending");
  assert.notEqual(retried.stateChangedAt, failed.stateChangedAt);

  assert.equal(tasks(dir, ["claim", id, "--agent", "agent-A"]).status, 0);
  const reclaimed = byId(dir, id);
  assert.equal(reclaimed.state, "claimed");
  assert.notEqual(reclaimed.stateChangedAt, retried.stateChangedAt);

  assert.equal(tasks(dir, ["reopen", id, "--reason", "again"]).status, 0);
  assert.notEqual(byId(dir, id).stateChangedAt, reclaimed.stateChangedAt);

  // Reopening an already pending card is a no-op: the lane did not move.
  const pending = byId(dir, id);
  assert.equal(tasks(dir, ["reopen", id]).status, 0);
  assert.equal(byId(dir, id).stateChangedAt, pending.stateChangedAt);
});

test("a stage advance moves stateChangedAt while the card stays pending", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "pipeline", "--stage", "coder", "--stage", "tester"]);
  const created = byId(dir, id);
  assert.equal(tasks(dir, ["claim", id, "--agent", "agent-A"]).status, 0);
  const claimed = byId(dir, id);
  assert.equal(claimed.stageState, "claimed");

  // done opens the next stage and keeps the card pending: a real stage change.
  assert.equal(tasks(dir, ["done", id]).status, 0);
  const advanced = byId(dir, id);
  assert.equal(advanced.state, "pending");
  assert.equal(advanced.stage, "tester");
  assert.notEqual(advanced.stateChangedAt, claimed.stateChangedAt);
  assert.notEqual(advanced.stateChangedAt, created.createdAt);

  assert.equal(tasks(dir, ["claim", id, "--agent", "agent-A"]).status, 0);
  assert.notEqual(byId(dir, id).stateChangedAt, advanced.stateChangedAt);
});

test("a title-only metadata edit keeps stateChangedAt", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "original title"]);
  assert.equal(tasks(dir, ["claim", id, "--agent", "agent-A"]).status, 0);
  const before = byId(dir, id);

  rewriteCard(dir, id, (card) => ({
    ...card,
    title: "renamed by an external metadata edit",
    updatedAt: new Date(Date.now() + 60_000).toISOString(),
  }));

  const edited = byId(dir, id);
  assert.equal(edited.title, "renamed by an external metadata edit");
  assert.equal(edited.state, "claimed");
  assert.equal(edited.stateChangedAt, before.stateChangedAt);
  assert.notEqual(edited.updatedAt, before.updatedAt);

  // The next real lane change still moves it.
  assert.equal(tasks(dir, ["done", id]).status, 0);
  assert.notEqual(byId(dir, id).stateChangedAt, before.stateChangedAt);
});

test("a card without stateChangedAt reads as updatedAt", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "legacy"]);
  rewriteCard(dir, id, (card) => {
    const { stateChangedAt, ...rest } = card;
    return { ...rest, updatedAt: "2026-01-02T03:04:05.000Z" };
  });

  assert.equal("stateChangedAt" in rawCard(dir, id), false);
  const read = byId(dir, id);
  assert.equal(read.stateChangedAt, "2026-01-02T03:04:05.000Z");
  assert.equal(read.stateChangedAt, read.updatedAt);

  const shown = JSON.parse(tasks(dir, ["show", id, "--json"]).stdout);
  assert.equal(shown.stateChangedAt, "2026-01-02T03:04:05.000Z");
});
