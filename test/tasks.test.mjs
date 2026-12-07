import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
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

test("claim sets the owner and announces the scope", () => {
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

test("two cards on one scope are claimed by different agents and both show on the board", () => {
  const dir = makeRepo();
  const first = add(dir, ["--title", "first", "--scope", "src/a.ts"]);
  const second = add(dir, ["--title", "second", "--scope", "src/a.ts"]);

  const a = tasks(dir, ["claim", first, "--agent", "agent-A"]);
  assert.equal(a.status, 0, a.stderr);
  const b = tasks(dir, ["claim", second, "--agent", "agent-B", "--json"]);
  assert.equal(b.status, 0, b.stderr);

  // The claim always succeeds; the other live announcement is information only.
  const announced = JSON.parse(b.stdout);
  assert.equal(announced.state, "claimed");
  assert.equal(announced.owner, "agent-B");
  assert.equal(announced.overlaps.length, 1);
  assert.equal(announced.overlaps[0].agent, "agent-A");
  assert.equal(announced.overlaps[0].key, "src/a.ts");
  assert.equal(announced.overlaps[0].task, first);

  const cards = list(dir);
  const claimed = cards.map((card) => [card.id, card.state, card.owner]).sort();
  assert.deepEqual(claimed, [[first, "claimed", "agent-A"], [second, "claimed", "agent-B"]].sort());
  assert.equal(cards.find((card) => card.id === second).reason, null);

  // The announcement board keeps the latest announcer per key.
  const refs = git(dir, ["for-each-ref", "refs/hive/v1/lease", "--format=%(refname)"]);
  assert.equal(refs, "refs/hive/v1/lease/src/a.ts/__key__");
  const latest = JSON.parse(git(dir, ["cat-file", "blob", "refs/hive/v1/lease/src/a.ts/__key__"]));
  assert.equal(latest.agent, "agent-B");
  assert.equal(latest.task, second);

  // Both agents are visible on the hive board while their claims are live.
  const board = git(dir, ["for-each-ref", "refs/hive/v1/board", "--format=%(refname)"]).split("\n");
  assert.ok(board.includes("refs/hive/v1/board/agent-A/__key__"), "agent-A is not on the board");
  assert.ok(board.includes("refs/hive/v1/board/agent-B/__key__"), "agent-B is not on the board");
  const presence = JSON.parse(git(dir, ["cat-file", "blob", "refs/hive/v1/board/agent-B/__key__"]));
  assert.equal(presence.task, second);
  assert.equal(presence.state, "working");
});

test("done releases only the announcement the finisher still owns", () => {
  const dir = makeRepo();
  const first = add(dir, ["--title", "first", "--scope", "src/a.ts"]);
  const second = add(dir, ["--title", "second", "--scope", "src/a.ts"]);
  assert.equal(tasks(dir, ["claim", first, "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["claim", second, "--agent", "agent-B"]).status, 0);

  // agent-B re-announced the key, so agent-A must leave that announcement alone.
  assert.equal(tasks(dir, ["done", first]).status, 0);
  assert.equal(git(dir, ["for-each-ref", "refs/hive/v1/lease", "--format=%(refname)"]), "refs/hive/v1/lease/src/a.ts/__key__");
  assert.equal(tasks(dir, ["done", second]).status, 0);
  assert.equal(git(dir, ["for-each-ref", "refs/hive/v1/lease", "--format=%(refname)"]), "");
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

test("done releases the announcement and records a verdict", () => {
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

test("block and unblock are gone; fail is the only failure path", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "work"]);

  for (const args of [["block", id, "--reason", "hold"], ["unblock", id]]) {
    const removed = tasks(dir, args);
    assert.equal(removed.status, 2, args[0] + " must no longer be a command");
    assert.match(removed.stderr, /unknown command/);
  }
  assert.equal(list(dir)[0].state, "pending");

  assert.equal(tasks(dir, ["claim", id, "--agent", "a"]).status, 0);
  assert.equal(tasks(dir, ["fail", id, "--reason", "boom"]).status, 0);
  assert.equal(list(dir)[0].state, "failed");
  assert.equal(tasks(dir, ["retry", id]).status, 0);
  assert.equal(list(dir)[0].state, "pending");
});

test("stats and ready only know the four states", () => {
  const dir = makeRepo();
  const pending = add(dir, ["--title", "pending"]);
  const claimed = add(dir, ["--title", "claimed"]);
  const done = add(dir, ["--title", "done"]);
  const failed = add(dir, ["--title", "failed"]);

  assert.equal(tasks(dir, ["claim", claimed, "--agent", "a"]).status, 0);
  assert.equal(tasks(dir, ["claim", done, "--agent", "a"]).status, 0);
  assert.equal(tasks(dir, ["done", done]).status, 0);
  assert.equal(tasks(dir, ["claim", failed, "--agent", "a"]).status, 0);
  assert.equal(tasks(dir, ["fail", failed, "--reason", "boom"]).status, 0);

  const stats = JSON.parse(tasks(dir, ["stats", "--json"]).stdout);
  assert.deepEqual(stats.byState, { pending: 1, claimed: 1, done: 1, failed: 1 });
  assert.deepEqual(Object.keys(stats.byState).sort(), ["claimed", "done", "failed", "pending"]);

  const ready = JSON.parse(tasks(dir, ["ready", "--json"]).stdout);
  assert.deepEqual(ready.map((task) => task.id), [pending]);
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
  const entries = git(dir, ["ls-tree", "--name-only", "refs/hive/v1/tasks"]).split("\n").filter((name) => name !== "" && name !== "_index.json");
  assert.equal(entries.length, 2);
});

test("freeze lets only fix-tagged cards through", () => {
  const dir = makeRepo();
  const normal = add(dir, ["--title", "normal"]);
  const fix = add(dir, ["--title", "hotfix", "--tag", "fix"]);

  const blob = git(dir, ["hash-object", "-w", "--stdin"], {
    input: JSON.stringify({ v: 1, mode: "freeze", reason: "red build", since: new Date().toISOString() }),
  });
  git(dir, ["update-ref", "refs/hive/v1/mode", blob]);

  const ready = JSON.parse(tasks(dir, ["ready", "--json"]).stdout).map((task) => task.id);
  assert.deepEqual(ready, [fix]);
  assert.equal(tasks(dir, ["claim", normal, "--agent", "a"]).status, 2);
  assert.equal(tasks(dir, ["claim", fix, "--agent", "a"]).status, 0);
});

test("an expired claim can be reclaimed by another agent", async () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "slow"]);
  const first = tasks(dir, ["claim", id, "--agent", "a", "--ttl", "1s"]);
  assert.equal(first.status, 0, first.stderr);

  assert.equal(tasks(dir, ["claim", id, "--agent", "b"]).status, 2);
  await new Promise((resolve) => setTimeout(resolve, 1200));

  const second = tasks(dir, ["claim", id, "--agent", "b"]);
  assert.equal(second.status, 0, second.stderr);
  const task = list(dir)[0];
  assert.equal(task.owner, "b");
  assert.equal(task.attempt, 2);
});

test("renew extends the claim", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "long", "--ttl", "1s"]);
  tasks(dir, ["claim", id, "--agent", "a", "--ttl", "60s"]);
  const before = list(dir)[0].claimedUntil;
  const renewed = tasks(dir, ["renew", id, "--agent", "a", "--ttl", "2m"]);
  assert.equal(renewed.status, 0, renewed.stderr);
  const after = list(dir)[0].claimedUntil;
  assert.ok(Date.parse(after) > Date.parse(before));
});

test("done --verify runs the acceptance command", () => {
  const dir = makeRepo();
  const ok = add(dir, ["--title", "ok", "--acceptance", "true"]);
  tasks(dir, ["claim", ok, "--agent", "a"]);
  const passed = tasks(dir, ["done", ok, "--verify"]);
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(list(dir)[0].state, "done");
  assert.ok(list(dir)[0].resultCommit);

  const bad = add(dir, ["--title", "bad", "--acceptance", "false"]);
  tasks(dir, ["claim", bad, "--agent", "a"]);
  const failed = tasks(dir, ["done", bad, "--verify"]);
  assert.equal(failed.status, 1);
  assert.equal(list(dir).find((task) => task.id === bad).state, "claimed");
});

test("plan creates a whole DAG in one transaction", () => {
  const dir = makeRepo();
  const file = path.join(dir, "plan.json");
  fs.writeFileSync(file, JSON.stringify([
    { key: "schema", title: "migrate schema", role: "coder", acceptance: "true" },
    { key: "api", title: "update api", role: "coder", after: ["schema"], acceptance: "true" },
    { key: "tests", title: "write tests", role: "tester", after: ["api"], priority: 5, acceptance: "true" },
  ]));
  const created = tasks(dir, ["plan", "--file", file]);
  assert.equal(created.status, 0, created.stderr);

  const all = list(dir);
  assert.equal(all.length, 3);
  const byTitle = new Map(all.map((task) => [task.title, task]));
  assert.deepEqual(byTitle.get("update api").after, [byTitle.get("migrate schema").id]);
  assert.deepEqual(JSON.parse(tasks(dir, ["ready", "--json"]).stdout).map((task) => task.title), ["migrate schema"]);
});
