import test from "node:test";
import assert from "node:assert/strict";
import { add, list, makeRepo, tasks } from "./helpers.mjs";
import { claimLeases, keyOrNull, releaseLeases } from "../src/lease.js";

function leaseRepo() {
  return { top: makeRepo() };
}

function cards(dir) {
  const raw = list(dir);
  return Array.isArray(raw) ? raw : raw.items;
}

test("add refuses a scope that cannot become a lease key", () => {
  const dir = makeRepo();
  for (const bad of [".", "..", "./", "src/../x", ""]) {
    const result = tasks(dir, ["add", "--title", "bad", "--scope", bad, "--acceptance", "true"]);
    assert.equal(result.status, 2, "scope " + JSON.stringify(bad) + " must be refused at add time");
    assert.match(result.stderr, /invalid scope path/);
  }
  const ok = tasks(dir, ["add", "--title", "ok", "--scope", "src/a.ts", "--acceptance", "true"]);
  assert.equal(ok.status, 0);
});

test("edit refuses --scope-add that cannot become a lease key", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "work", "--scope", "src/a.ts"]);
  const result = tasks(dir, ["edit", id, "--scope-add", "."]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /invalid scope path/);
  const after = cards(dir).find((task) => task.id === id);
  assert.deepEqual(after.scope, ["src/a.ts"]);
});

test("keyOrNull skips unusable legacy entries instead of throwing", () => {
  assert.equal(keyOrNull("."), null);
  assert.equal(keyOrNull(".."), null);
  assert.equal(keyOrNull("/"), null);
  assert.equal(keyOrNull("a/../b"), null);
  assert.equal(keyOrNull("src/a.ts"), "src/a.ts");
  assert.ok(keyOrNull("resource:atmos") !== null);
});

test("lease helpers tolerate a legacy card whose scope is unusable", () => {
  const repo = leaseRepo();
  const granted = claimLeases(repo, { paths: [".", "src/a.ts"], agent: "w1", ttlMs: 60000, taskId: "t1" });
  assert.deepEqual(granted.keys, ["src/a.ts"]);
  assert.deepEqual(releaseLeases(repo, { paths: ["."], agent: "w1" }), []);
  assert.deepEqual(releaseLeases(repo, { paths: ["src/a.ts"], agent: "w1" }), ["src/a.ts"]);
});

test("unstick reopens an expired claim and leaves a live one alone", async () => {
  const dir = makeRepo();
  const expired = add(dir, ["--title", "expired", "--scope", "src/a.ts"]);
  const live = add(dir, ["--title", "live", "--scope", "src/b.ts"]);
  assert.equal(tasks(dir, ["claim", expired, "--agent", "w1", "--ttl", "1s"]).status, 0);
  assert.equal(tasks(dir, ["claim", live, "--agent", "w2", "--ttl", "5m"]).status, 0);
  await new Promise((resolve) => setTimeout(resolve, 1200));

  const result = tasks(dir, ["unstick", "--json"]);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout).reopened, [expired]);

  const byId = new Map(cards(dir).map((task) => [task.id, task]));
  assert.equal(byId.get(expired).state, "pending");
  assert.equal(byId.get(live).state, "claimed");
});

test("unstick is a no-op when no claim expired", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "held", "--scope", "src/a.ts"]);
  assert.equal(tasks(dir, ["claim", id, "--agent", "w1", "--ttl", "5m"]).status, 0);
  const result = tasks(dir, ["unstick", "--json"]);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout).reopened, []);
  assert.equal(cards(dir).find((task) => task.id === id).state, "claimed");
});
