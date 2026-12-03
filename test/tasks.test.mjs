import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { add, CLI, git, list, makeRepo, tasks } from "./helpers.mjs";

test("add, list, show and ready", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "first", "--role", "coder", "--scope", "src/a.ts"]);
  assert.match(id, /^first-/);

  const all = list(dir);
  assert.equal(all.length, 1);
  assert.equal(all[0].state, "pending");
  assert.equal(all[0].role, "coder");
  assert.deepEqual(all[0].scope, ["src/a.ts"]);

  const ready = JSON.parse(tasks(dir, ["ready", "--json"]).stdout);
  assert.deepEqual(ready.map((task) => task.id), [id]);

  const shown = tasks(dir, ["show", id, "--json"]);
  assert.equal(JSON.parse(shown.stdout).id, id);
});

test("dependencies gate readiness", () => {
  const dir = makeRepo();
  const first = add(dir, ["--title", "first"]);
  const second = add(dir, ["--title", "second", "--after", first]);

  assert.equal(list(dir).length, 2);
  assert.deepEqual(JSON.parse(tasks(dir, ["ready", "--json"]).stdout).map((task) => task.id), [first]);

  tasks(dir, ["claim", first, "--agent", "a"]);
  tasks(dir, ["done", first]);
  assert.deepEqual(JSON.parse(tasks(dir, ["ready", "--json"]).stdout).map((task) => task.id), [second]);
});

test("claim sets the owner and takes hive leases", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "work", "--scope", "src/a.ts"]);
  const claimed = tasks(dir, ["claim", id, "--agent", "agent-A"]);
  assert.equal(claimed.status, 0, claimed.stderr);

  const task = list(dir)[0];
  assert.equal(task.state, "claimed");
  assert.equal(task.owner, "agent-A");
  assert.equal(task.attempt, 1);

  const leases = git(dir, ["for-each-ref", "refs/hive/v1/lease", "--format=%(refname)"]);
  assert.equal(leases, "refs/hive/v1/lease/src/a.ts/__key__");

  const second = tasks(dir, ["claim", id, "--agent", "agent-B"]);
  assert.equal(second.status, 2);
});

test("only one of two concurrent claims wins", async () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "race"]);
  const run = (agent) => new Promise((resolve) => {
    const child = spawnSync(process.execPath, [CLI, "claim", id, "--agent", agent], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, HIVE_AGENT: agent },
    });
    resolve(child.status);
  });
  const statuses = await Promise.all([run("a"), run("b")]);
  assert.equal(statuses.filter((status) => status === 0).length, 1);
  assert.equal(list(dir)[0].owner, statuses[0] === 0 ? "a" : "b");
});

test("done releases the lease and records a verdict", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "work", "--scope", "src/a.ts"]);
  tasks(dir, ["claim", id, "--agent", "agent-A"]);
  const done = tasks(dir, ["done", id, "--verdict", "pass"]);
  assert.equal(done.status, 0, done.stderr);

  assert.equal(git(dir, ["for-each-ref", "refs/hive/v1/lease", "--format=%(refname)"]), "");
  assert.equal(list(dir)[0].state, "done");
  assert.equal(list(dir)[0].verdict, "pass");
});

test("fail keeps the attempt counter and retry returns it to pending", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "work"]);
  tasks(dir, ["claim", id, "--agent", "a"]);
  const failed = tasks(dir, ["fail", id, "--reason", "boom"]);
  assert.equal(failed.status, 0, failed.stderr);
  assert.equal(list(dir)[0].state, "failed");
  assert.equal(list(dir)[0].attempt, 1);

  const refused = tasks(dir, ["done", id]);
  assert.equal(refused.status, 2);

  assert.equal(tasks(dir, ["retry", id]).status, 0);
  const task = list(dir)[0];
  assert.equal(task.state, "pending");
  assert.equal(task.attempt, 1);
});

test("block and unblock", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "work"]);
  assert.equal(tasks(dir, ["block", id, "--reason", "waiting on schema"]).status, 0);
  assert.equal(list(dir)[0].state, "blocked");
  assert.equal(tasks(dir, ["unblock", id]).status, 0);
  assert.equal(list(dir)[0].state, "pending");
});

test("ready orders by priority then age, and next picks the first", () => {
  const dir = makeRepo();
  const old = add(dir, ["--title", "old"]);
  const important = add(dir, ["--title", "important", "--priority", "10"]);
  const readyIds = JSON.parse(tasks(dir, ["ready", "--json"]).stdout).map((task) => task.id);
  assert.deepEqual(readyIds, [important, old]);

  const next = JSON.parse(tasks(dir, ["next", "--json"]).stdout);
  assert.equal(next.id, important);
});

test("the board lives in one tree ref", () => {
  const dir = makeRepo();
  add(dir, ["--title", "one"]);
  add(dir, ["--title", "two"]);
  const refs = git(dir, ["for-each-ref", "refs/hive/v1/tasks", "--format=%(refname)"]);
  assert.equal(refs, "refs/hive/v1/tasks");
  const entries = git(dir, ["ls-tree", "--name-only", "refs/hive/v1/tasks"]).split("\n");
  assert.equal(entries.length, 2);
});
