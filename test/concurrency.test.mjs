import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import { CLI, git, makeRepo } from "./helpers.mjs";

const BASE = Date.UTC(2026, 0, 1);

/** Seed distinct pending cards directly in the task tree (fast, no CLI adds). */
function seedBoard(dir, count) {
  const lines = [];
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const id = "t-" + String(index).padStart(6, "0");
    const time = new Date(BASE + index * 1000).toISOString();
    const card = {
      v: 1,
      id,
      title: "card " + index,
      goal: "",
      role: "worker",
      scope: [],
      after: [],
      state: "pending",
      owner: null,
      attempt: 0,
      priority: 0,
      tags: [],
      acceptance: "true",
      claimedUntil: null,
      resultCommit: null,
      verdict: null,
      reason: null,
      reviewOf: null,
      createdBy: "seed",
      createdAt: time,
      updatedAt: time,
      stateChangedAt: time,
      stages: [],
      stage: null,
      stageState: null,
      draft: false,
    };
    const blob = git(dir, ["hash-object", "-w", "--stdin"], { input: JSON.stringify(card) });
    lines.push("100644 blob " + blob + "\t" + id);
    ids.push(id);
  }
  const tree = git(dir, ["mktree"], { input: lines.join("\n") + "\n" });
  git(dir, ["update-ref", "refs/hive/v1/tasks", tree]);
  return ids;
}

function claimProcess(dir, id, agent) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "claim", id, "--agent", agent], { cwd: dir });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ id, agent, status, stdout, stderr }));
  });
}

function rawCard(dir, id) {
  return JSON.parse(git(dir, ["cat-file", "blob", "refs/hive/v1/tasks:" + id]));
}

function claimEvents(dir) {
  const file = path.join(dir, ".hive", "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

function presenceRefs(dir) {
  const result = git(dir, ["for-each-ref", "refs/hive/v1/board", "--format=%(refname)"], { allowFail: true });
  return result.split("\n").filter(Boolean);
}

/**
 * A claim may only report success when the card is persisted. Under heavy CAS
 * contention some claims must fail loudly (exit != 0) instead of losing the
 * write, and a failed claim must not write events or presence refs.
 */
async function assertClaimsAreHonest(count, concurrent) {
  const dir = makeRepo();
  const ids = seedBoard(dir, count);
  const targets = ids.slice(0, concurrent);
  const results = await Promise.all(targets.map((id, index) => claimProcess(dir, id, "contend-" + index)));

  const successes = results.filter((result) => result.status === 0);
  const failures = results.filter((result) => result.status !== 0);
  assert.equal(successes.length + failures.length, concurrent);

  let persisted = 0;
  for (const result of results) {
    const card = rawCard(dir, result.id);
    if (result.status === 0) {
      assert.equal(card.state, "claimed", result.id + " reported success but is " + card.state);
      assert.equal(card.owner, result.agent, result.id + " reported success but owner is " + card.owner);
      persisted += 1;
    } else {
      assert.notEqual(card.owner, result.agent, result.id + " failed but was still claimed by " + result.agent);
      assert.notEqual(result.stderr.trim(), "", result.id + " failed without a message");
      assert.match(result.stderr, /could not claim|contention|is claimed|not ready|no such task/, result.id + " failed with: " + result.stderr);
    }
  }
  assert.equal(persisted, successes.length, "every exit-0 claim must be persisted");
  assert.equal(persisted + failures.length, concurrent);

  const events = claimEvents(dir);
  const ghostClaims = events.filter((event) => event.kind === "task_claim" && failures.some((result) => result.id === event.task));
  assert.deepEqual(ghostClaims, [], "a failed claim must not write a task_claim event");
  assert.equal(events.filter((event) => event.kind === "task_claim").length, successes.length, "one event per persisted claim");
  assert.equal(presenceRefs(dir).length, successes.length, "one presence ref per persisted claim");

  // The index stays consistent with the tree whichever way the race went.
  const counts = JSON.parse((await import("node:child_process")).spawnSync(process.execPath, [CLI, "counts", "--json"], { cwd: dir, encoding: "utf8" }).stdout);
  assert.equal(counts.byState.claimed || 0, persisted);
  assert.equal(counts.total, count);
  return { dir, successes: successes.length, failures: failures.length };
}

test("concurrent claims never lose a write silently (12 on 20 cards)", { timeout: 240000 }, async () => {
  const result = await assertClaimsAreHonest(20, 12);
  assert.ok(result.successes > 0, "at least one claim should win");
});

test("concurrent claims never lose a write silently (30 on 60 cards)", { timeout: 600000 }, async () => {
  const result = await assertClaimsAreHonest(60, 30);
  assert.ok(result.successes > 0, "at least one claim should win");
});
