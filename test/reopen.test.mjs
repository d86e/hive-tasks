import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { add, git, list, makeRepo, tasks } from "./helpers.mjs";

const byId = (dir, id) => list(dir).find((task) => task.id === id);

function leaseRefs(dir) {
  const refs = git(dir, ["for-each-ref", "refs/hive/v1/lease", "--format=%(refname)"]);
  return refs ? refs.split("\n").filter(Boolean) : [];
}

function events(dir) {
  const file = path.join(dir, ".hive", "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function readyIds(dir) {
  return JSON.parse(tasks(dir, ["ready", "--json"]).stdout).map((task) => task.id);
}

test("reopen returns every stored state to pending", () => {
  const dir = makeRepo();

  const claimed = add(dir, ["--title", "claimed card"]);
  assert.equal(tasks(dir, ["claim", claimed, "--agent", "a"]).status, 0);

  const done = add(dir, ["--title", "done card"]);
  tasks(dir, ["claim", done, "--agent", "a"]);
  assert.equal(tasks(dir, ["done", done, "--verdict", "pass"]).status, 0);

  const failed = add(dir, ["--title", "failed card"]);
  tasks(dir, ["claim", failed, "--agent", "a"]);
  assert.equal(tasks(dir, ["fail", failed, "--reason", "boom"]).status, 0);

  const blocked = add(dir, ["--title", "blocked card"]);
  assert.equal(tasks(dir, ["block", blocked, "--reason", "hold"]).status, 0);

  for (const id of [claimed, done, failed, blocked]) {
    const reopened = tasks(dir, ["reopen", id, "--reason", "rework"]);
    assert.equal(reopened.status, 0, reopened.stderr + reopened.stdout);
    const card = byId(dir, id);
    assert.equal(card.state, "pending");
    assert.equal(card.owner, null);
    assert.equal(card.claimedUntil, null);
    assert.equal(card.resultCommit, null);
    assert.equal(card.verdict, null);
    assert.equal(card.reason, "rework");
  }

  assert.equal(byId(dir, claimed).attempt, 2);
  assert.equal(byId(dir, done).attempt, 2);
  assert.equal(byId(dir, failed).attempt, 2);
  assert.equal(byId(dir, blocked).attempt, 1);
});

test("reopening a pending card is a no-op and stays idempotent", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "still pending"]);

  const first = tasks(dir, ["reopen", id]);
  assert.equal(first.status, 0, first.stderr);
  const second = tasks(dir, ["reopen", id, "--json"]);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).state, "pending");

  const card = byId(dir, id);
  assert.equal(card.state, "pending");
  assert.equal(card.attempt, 0);
  assert.equal(card.owner, null);

  const noops = events(dir).filter((event) => event.kind === "reopen");
  assert.equal(noops.length, 2);
  assert.ok(noops.every((event) => event.noop === true));
});

test("reopen of a claimed card releases its hive leases", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "work", "--scope", "src/a.ts"]);
  const claim = tasks(dir, ["claim", id, "--agent", "agent-A"]);
  assert.equal(claim.status, 0, claim.stderr);
  assert.deepEqual(leaseRefs(dir), ["refs/hive/v1/lease/src/a.ts/__key__"]);

  const reopened = tasks(dir, ["reopen", id, "--agent", "agent-A"]);
  assert.equal(reopened.status, 0, reopened.stderr);
  assert.deepEqual(leaseRefs(dir), []);

  const card = byId(dir, id);
  assert.equal(card.state, "pending");
  assert.equal(card.owner, null);
  assert.equal(card.claimedUntil, null);
  assert.equal(card.attempt, 2);

  const next = tasks(dir, ["claim", id, "--agent", "agent-B"]);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(byId(dir, id).owner, "agent-B");
});

test("reopen --json prints the card, and bad ids are refused", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "json card"]);
  tasks(dir, ["claim", id, "--agent", "a"]);

  const out = tasks(dir, ["reopen", id, "--json"]);
  assert.equal(out.status, 0, out.stderr);
  const card = JSON.parse(out.stdout);
  assert.equal(card.state, "pending");
  assert.equal(card.attempt, 2);
  assert.equal(card.reason, "reopened");

  const missing = tasks(dir, ["reopen"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /needs a task id/);

  const unknown = tasks(dir, ["reopen", "no-such-card"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no such task/);
});

test("add --review-of links the review card and gates it on the upstream", () => {
  const dir = makeRepo();
  const upstream = add(dir, ["--title", "impl"]);
  const review = add(dir, ["--title", "review impl", "--role", "reviewer", "--review-of", upstream]);

  const card = byId(dir, review);
  assert.equal(card.reviewOf, upstream);
  assert.deepEqual(card.after, [upstream]);
  assert.deepEqual(readyIds(dir), [upstream]);

  const listed = JSON.parse(tasks(dir, ["list", "--json"]).stdout).find((task) => task.id === review);
  assert.equal(listed.reviewOf, upstream);

  const explicit = add(dir, ["--title", "review twice", "--review-of", upstream, "--after", upstream]);
  assert.deepEqual(byId(dir, explicit).after, [upstream]);

  const unknown = tasks(dir, ["add", "--title", "review nothing", "--review-of", "missing-card"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no such task/);
  assert.equal(list(dir).length, 3);
});

test("a failed review reopens the done upstream and stays retryable", () => {
  const dir = makeRepo();
  const upstream = add(dir, ["--title", "impl", "--scope", "src/a.ts"]);
  assert.equal(tasks(dir, ["claim", upstream, "--agent", "coder"]).status, 0);
  assert.equal(tasks(dir, ["done", upstream, "--verdict", "pass"]).status, 0);
  const review = add(dir, ["--title", "review impl", "--role", "reviewer", "--review-of", upstream]);

  assert.equal(tasks(dir, ["claim", review, "--agent", "tester"]).status, 0);
  const failed = tasks(dir, ["fail", review, "--reason", "auth tests failed"]);
  assert.equal(failed.status, 0, failed.stderr);

  const reviewCard = byId(dir, review);
  assert.equal(reviewCard.state, "failed");
  assert.equal(reviewCard.reason, "auth tests failed");

  const upstreamCard = byId(dir, upstream);
  assert.equal(upstreamCard.state, "pending");
  assert.equal(upstreamCard.attempt, 2);
  assert.equal(upstreamCard.reason, "test failed: auth tests failed");
  assert.equal(upstreamCard.verdict, null);
  assert.equal(upstreamCard.resultCommit, null);
  assert.deepEqual(leaseRefs(dir), []);

  assert.equal(tasks(dir, ["retry", review]).status, 0);
  assert.equal(byId(dir, review).state, "pending");
  assert.deepEqual(readyIds(dir), [upstream]);

  const reviewEvent = events(dir).find((event) => event.kind === "review_failed");
  assert.equal(reviewEvent.reviewOf, upstream);
  assert.equal(reviewEvent.reopened, true);
  const reopenEvent = events(dir).find((event) => event.kind === "reopen" && event.task === upstream);
  assert.equal(reopenEvent.via, "review_failed");
  assert.equal(reopenEvent.attempt, 2);
});

test("a failed review leaves a not-done upstream alone", () => {
  const dir = makeRepo();
  const upstream = add(dir, ["--title", "impl"]);
  tasks(dir, ["claim", upstream, "--agent", "a"]);
  assert.equal(tasks(dir, ["done", upstream]).status, 0);
  const review = add(dir, ["--title", "review", "--review-of", upstream]);
  assert.equal(tasks(dir, ["claim", review, "--agent", "a"]).status, 0);
  assert.equal(tasks(dir, ["reopen", upstream, "--reason", "manual rework"]).status, 0);

  const failed = tasks(dir, ["fail", review, "--reason", "red"]);
  assert.equal(failed.status, 0, failed.stderr);

  const upstreamCard = byId(dir, upstream);
  assert.equal(upstreamCard.state, "pending");
  assert.equal(upstreamCard.attempt, 2);
  assert.equal(upstreamCard.reason, "manual rework");

  const reviewEvent = events(dir).find((event) => event.kind === "review_failed");
  assert.equal(reviewEvent.reopened, false);
});

test("a failed review without a reason still explains the reflow", () => {
  const dir = makeRepo();
  const upstream = add(dir, ["--title", "impl"]);
  tasks(dir, ["claim", upstream, "--agent", "a"]);
  assert.equal(tasks(dir, ["done", upstream]).status, 0);
  const review = add(dir, ["--title", "review", "--review-of", upstream]);
  assert.equal(tasks(dir, ["claim", review, "--agent", "b"]).status, 0);
  assert.equal(tasks(dir, ["fail", review]).status, 0);

  assert.equal(byId(dir, upstream).reason, "test failed");
  const reviewEvent = events(dir).find((event) => event.kind === "review_failed");
  assert.equal(reviewEvent.reopened, true);
});

test("a passed review settles and leaves the upstream alone", () => {
  const dir = makeRepo();
  const upstream = add(dir, ["--title", "impl"]);
  tasks(dir, ["claim", upstream, "--agent", "a"]);
  assert.equal(tasks(dir, ["done", upstream]).status, 0);
  const review = add(dir, ["--title", "review", "--review-of", upstream]);
  assert.equal(tasks(dir, ["claim", review, "--agent", "b"]).status, 0);

  const done = tasks(dir, ["done", review, "--verdict", "pass"]);
  assert.equal(done.status, 0, done.stderr);

  const upstreamCard = byId(dir, upstream);
  assert.equal(upstreamCard.state, "done");
  assert.equal(upstreamCard.attempt, 1);
  assert.equal(byId(dir, review).state, "done");
  assert.equal(events(dir).filter((event) => event.kind === "review_failed").length, 0);
});

test("a failed review card can itself be reopened", () => {
  const dir = makeRepo();
  const upstream = add(dir, ["--title", "impl"]);
  tasks(dir, ["claim", upstream, "--agent", "a"]);
  assert.equal(tasks(dir, ["done", upstream]).status, 0);
  const review = add(dir, ["--title", "review", "--review-of", upstream]);
  assert.equal(tasks(dir, ["claim", review, "--agent", "b"]).status, 0);
  assert.equal(tasks(dir, ["fail", review, "--reason", "red"]).status, 0);

  const reopened = tasks(dir, ["reopen", review, "--reason", "retest"]);
  assert.equal(reopened.status, 0, reopened.stderr);
  const reviewCard = byId(dir, review);
  assert.equal(reviewCard.state, "pending");
  assert.equal(reviewCard.attempt, 2);
  assert.equal(reviewCard.reviewOf, upstream);
  assert.deepEqual(reviewCard.after, [upstream]);
  assert.equal(byId(dir, upstream).state, "pending");
});
