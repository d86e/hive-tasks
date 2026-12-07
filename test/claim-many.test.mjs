import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { add, git, makeRepo, tasks } from "./helpers.mjs";

function j(dir, args) {
  const result = tasks(dir, args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function raw(dir, id) {
  return JSON.parse(git(dir, ["cat-file", "blob", "refs/hive/v1/tasks:" + id]));
}

function events(dir) {
  const file = path.join(dir, ".hive", "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function spawnCli(dir, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "bin", "hive-tasks.js"), ...args], { cwd: dir });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function realGit() {
  const found = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" });
  return String(found.stdout || "").trim();
}

function gitCounter(dir) {
  const real = realGit();
  const wrapperDir = path.join(dir, ".git-wrapper");
  fs.mkdirSync(wrapperDir, { recursive: true });
  const log = path.join(wrapperDir, "calls.log");
  const script = path.join(wrapperDir, "git");
  fs.writeFileSync(script, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$GIT_LOG\"\nexec \"$GIT_REAL\" \"$@\"\n");
  fs.chmodSync(script, 0o755);
  const env = { ...process.env, PATH: wrapperDir + ":" + (process.env.PATH || ""), GIT_LOG: log, GIT_REAL: real };
  return {
    env,
    calls() {
      if (!fs.existsSync(log)) return [];
      return fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
    },
    reset() { fs.rmSync(log, { force: true }); },
  };
}

test("claim-many claims several cards in one write, skips claimed and unknown ids", () => {
  const dir = makeRepo();
  const first = add(dir, ["--title", "first"]);
  const second = add(dir, ["--title", "second"]);
  const already = add(dir, ["--title", "already"]);
  assert.equal(tasks(dir, ["claim", already, "--agent", "owner"]).status, 0);

  const result = j(dir, ["claim-many", "--agent", "multi", "--ids", first + "," + second + "," + already + ",missing", "--json"]);
  assert.deepEqual(result.claimed.sort(), [first, second].sort());
  const statuses = new Map(result.results.map((row) => [row.id, row.status]));
  assert.equal(statuses.get(first), "claimed");
  assert.equal(statuses.get(second), "claimed");
  assert.equal(statuses.get(already), "skipped");
  assert.equal(statuses.get("missing"), "skipped");
  assert.match(result.skipped.find((row) => row.id === already).reason, /claimed/);
  assert.match(result.skipped.find((row) => row.id === "missing").reason, /no such task/);

  assert.equal(raw(dir, first).state, "claimed");
  assert.equal(raw(dir, first).owner, "multi");
  assert.equal(raw(dir, second).owner, "multi");
  assert.equal(raw(dir, already).owner, "owner");
  const claimEvents = events(dir).filter((event) => event.kind === "task_claim" && [first, second, already].includes(event.task));
  assert.equal(claimEvents.length, 3, "the earlier claim and both new claims have one event each");
});

test("claim-many is atomic: a failed CAS changes nothing", () => {
  const dir = makeRepo();
  const first = add(dir, ["--title", "first"]);
  const second = add(dir, ["--title", "second"]);
  const tree = git(dir, ["rev-parse", "refs/hive/v1/tasks"]);
  const lock = path.join(dir, ".git", "refs", "hive", "v1", "tasks.lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, "locked");
  let failed;
  try {
    failed = tasks(dir, ["claim-many", "--agent", "multi", "--ids", first + "," + second, "--json"]);
  } finally {
    fs.rmSync(lock, { force: true });
  }
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /contention/);
  assert.equal(git(dir, ["rev-parse", "refs/hive/v1/tasks"]), tree);
  assert.equal(raw(dir, first).state, "pending");
  assert.equal(raw(dir, second).state, "pending");
  assert.equal(events(dir).filter((event) => event.kind === "task_claim").length, 0);
});

test("concurrent claim-many runs: every id is claimed by exactly one process", async () => {
  const dir = makeRepo();
  const ids = [first(dir), second(dir), third(dir)];
  const [left, right] = await Promise.all([
    spawnCli(dir, ["claim-many", "--agent", "agent-L", "--ids", ids.join(","), "--json"]),
    spawnCli(dir, ["claim-many", "--agent", "agent-R", "--ids", ids.join(","), "--json"]),
  ]);
  assert.equal(left.status, 0, left.stderr);
  assert.equal(right.status, 0, right.stderr);
  const leftJson = JSON.parse(left.stdout);
  const rightJson = JSON.parse(right.stdout);
  const claimed = [...leftJson.claimed, ...rightJson.claimed];
  assert.deepEqual(claimed.sort(), ids.slice().sort(), "each id is claimed exactly once");
  for (const id of ids) {
    const owner = raw(dir, id).owner;
    const byLeft = leftJson.claimed.includes(id);
    const byRight = rightJson.claimed.includes(id);
    assert.equal(byLeft !== byRight, true, id + " must have one winner");
    assert.equal(owner, byLeft ? "agent-L" : "agent-R");
  }
});

function first(dir) { return add(dir, ["--title", "one"]); }
function second(dir) { return add(dir, ["--title", "two"]); }
function third(dir) { return add(dir, ["--title", "three"]); }

test("claim-many reads the board in one cat-file batch", () => {
  const dir = makeRepo();
  const ids = [add(dir, ["--title", "one"]), add(dir, ["--title", "two"]), add(dir, ["--title", "three"])];
  const counter = gitCounter(dir);
  try {
    counter.reset();
    const result = tasks(dir, ["claim-many", "--agent", "multi", "--ids", ids.join(","), "--json"], { env: counter.env });
    assert.equal(result.status, 0, result.stderr);
    const calls = counter.calls();
    assert.ok(calls.filter((call) => call.startsWith("cat-file --batch")).length >= 1, "the board is read in a batch:\n" + calls.join("\n"));
    assert.equal(calls.filter((call) => call.startsWith("cat-file blob ") && ids.some((id) => call.endsWith(":" + id))).length, 0, "no per-id card spawn:\n" + calls.join("\n"));
  } finally {
    fs.rmSync(path.join(dir, ".git-wrapper"), { recursive: true, force: true });
  }
});

test("claim-many validates its arguments", () => {
  const dir = makeRepo();
  add(dir, ["--title", "one"]);
  assert.equal(tasks(dir, ["claim-many", "--agent", "multi"]).status, 2);
  assert.equal(tasks(dir, ["claim-many", "--ids", "x"]).status, 2);
});
