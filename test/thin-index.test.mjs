import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { add, git, makeRepo, tasks } from "./helpers.mjs";

const INDEX = "_index.json";

function j(dir, args, env) {
  const result = tasks(dir, args, { env });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function indexJson(dir) {
  return JSON.parse(git(dir, ["cat-file", "blob", "refs/hive/v1/tasks:" + INDEX]));
}

function cardIds(dir) {
  return git(dir, ["ls-tree", "--name-only", "refs/hive/v1/tasks"]).split("\n").filter((name) => Boolean(name) && name !== INDEX);
}

function treeSha(dir) {
  return git(dir, ["rev-parse", "refs/hive/v1/tasks"]);
}

/** Rewrite _index.json in place (or add it) without touching the card blobs. */
function writeIndex(dir, value) {
  const tree = treeSha(dir);
  const blob = git(dir, ["hash-object", "-w", "--stdin"], { input: typeof value === "string" ? value : JSON.stringify(value) });
  const indexFile = path.join(dir, ".git", "thin-write-index");
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    git(dir, ["read-tree", tree], { env });
    git(dir, ["update-index", "--add", "--cacheinfo", "100644," + blob + "," + INDEX], { env });
    const next = git(dir, ["write-tree"], { env });
    git(dir, ["update-ref", "refs/hive/v1/tasks", next], { env });
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

/** Rebuild the task tree without the thin index. */
function removeIndex(dir) {
  const tree = treeSha(dir);
  const indexFile = path.join(dir, ".git", "thin-remove-index");
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    git(dir, ["read-tree", tree], { env });
    git(dir, ["update-index", "--force-remove", INDEX], { env });
    const next = git(dir, ["write-tree"], { env });
    git(dir, ["update-ref", "refs/hive/v1/tasks", next], { env });
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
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
    reset() {
      fs.rmSync(log, { force: true });
    },
  };
}

test("writes a thin _index.json into the task tree and keeps it in sync", () => {
  const dir = makeRepo();
  const first = add(dir, ["--title", "first", "--priority", "5", "--effort", "high"]);
  const second = add(dir, ["--title", "second"]);
  assert.ok(cardIds(dir).includes(INDEX) === false, "the index is not a card");
  assert.deepEqual(cardIds(dir).sort(), [first, second].sort());
  let index = indexJson(dir);
  assert.equal(index.v, 1);
  assert.equal(index.entries.length, 2);
  const row = index.entries.find((entry) => entry.id === first);
  assert.deepEqual(Object.keys(row).sort(), ["effort", "id", "priority", "role", "state", "updatedAt"].sort());
  assert.equal(row.state, "pending");
  assert.equal(row.priority, 5);
  assert.equal(row.effort, "high");
  assert.equal(typeof row.updatedAt, "string");

  assert.equal(tasks(dir, ["claim", first, "--agent", "agent-A"]).status, 0);
  index = indexJson(dir);
  assert.equal(index.entries.find((entry) => entry.id === first).state, "claimed");
  assert.equal(tasks(dir, ["done", first]).status, 0);
  assert.equal(indexJson(dir).entries.find((entry) => entry.id === first).state, "done");
});

test("list and ready prefer the thin index and read cards in one batch", () => {
  const dir = makeRepo();
  for (let index = 0; index < 3; index += 1) add(dir, ["--title", "row " + index]);
  const counter = gitCounter(dir);
  try {
    counter.reset();
    const listed = j(dir, ["list", "--json"], counter.env);
    assert.equal(listed.length, 3);
    const listCalls = counter.calls();
    assert.ok(listCalls.some((call) => call.startsWith("cat-file blob ") && call.includes(":" + INDEX)), "list reads _index.json:\n" + listCalls.join("\n"));
    assert.equal(listCalls.filter((call) => call.startsWith("cat-file --batch")).length, 1, "cards are one batch read:\n" + listCalls.join("\n"));
    assert.equal(listCalls.filter((call) => call.startsWith("cat-file blob ") && !call.includes(":" + INDEX)).length, 0, "no per-card blob spawn:\n" + listCalls.join("\n"));

    counter.reset();
    const ready = j(dir, ["ready", "--json"], counter.env);
    assert.equal(ready.length, 3);
    const readyCalls = counter.calls();
    assert.ok(readyCalls.some((call) => call.startsWith("cat-file blob ") && call.includes(":" + INDEX)));
    assert.equal(readyCalls.filter((call) => call.startsWith("cat-file --batch")).length, 1);
  } finally {
    fs.rmSync(path.join(dir, ".git-wrapper"), { recursive: true, force: true });
  }
});

test("a missing index falls back to the card blobs", () => {
  const dir = makeRepo();
  for (let index = 0; index < 3; index += 1) add(dir, ["--title", "fallback " + index]);
  removeIndex(dir);
  assert.equal(cardIds(dir).includes(INDEX), false);
  const listed = j(dir, ["list", "--json"]);
  assert.equal(listed.length, 3);
  assert.equal(j(dir, ["ready", "--json"]).length, 3);
  assert.deepEqual(j(dir, ["list", "--json"]).map((task) => task.title).sort(), ["fallback 0", "fallback 1", "fallback 2"]);
});

test("a corrupt or stale index falls back and does not change the truth", () => {
  const dir = makeRepo();
  const first = add(dir, ["--title", "first"]);
  add(dir, ["--title", "second"]);

  const original = indexJson(dir);
  writeIndex(dir, "this is not json");
  assert.deepEqual(j(dir, ["list", "--json"]).map((task) => task.id).sort(), cardIds(dir).sort());
  assert.equal(j(dir, ["ready", "--json"]).length, 2);

  // Same ids but a stale row: the card blobs win and list/ready ignore it.
  const stale = JSON.parse(JSON.stringify(original));
  const row = stale.entries.find((entry) => entry.id === first);
  row.state = "done";
  row.role = "ghost";
  writeIndex(dir, stale);
  const listed = j(dir, ["list", "--json"]);
  assert.equal(listed.find((task) => task.id === first).state, "pending");
  assert.ok(j(dir, ["ready", "--json"]).some((task) => task.id === first));

  // An id set that disagrees with the tree is also treated as unusable.
  writeIndex(dir, { v: 1, entries: [row] });
  assert.deepEqual(j(dir, ["list", "--json"]).map((task) => task.id).sort(), cardIds(dir).sort());
});

test("a failed CAS leaves the previous tree and index untouched", () => {
  const dir = makeRepo();
  add(dir, ["--title", "first"]);
  const before = treeSha(dir);
  const beforeIndex = indexJson(dir);
  const lock = path.join(dir, ".git", "refs", "hive", "v1", "tasks.lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, "locked");
  let refused;
  try {
    refused = tasks(dir, ["add", "--title", "second", "--acceptance", "true"]);
  } finally {
    fs.rmSync(lock, { force: true });
  }
  assert.notEqual(refused.status, 0);
  assert.equal(treeSha(dir), before, "the tasks ref did not move");
  assert.deepEqual(indexJson(dir), beforeIndex, "the old index is still the one in the old tree");
  assert.equal(j(dir, ["list", "--json"]).length, 1);
});
