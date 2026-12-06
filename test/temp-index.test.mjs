import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { add, makeRepo, tasks } from "./helpers.mjs";

const OLD = new Date(Date.now() - 11 * 60 * 1000);

/** Isolate os.tmpdir() for the CLI child and return it. */
function tempRoot(dir) {
  const root = path.join(dir, "tmp");
  fs.mkdirSync(root, { recursive: true });
  return root;
}

function oldFile(file) {
  fs.writeFileSync(file, "DIRC");
  fs.utimesSync(file, OLD, OLD);
}

function stateIndexFiles(dir) {
  const state = path.join(dir, ".hive");
  if (!fs.existsSync(state)) return [];
  return fs.readdirSync(state).filter((name) => name.startsWith("index-tasks-") || name.startsWith("hive-tasks-index-"));
}

function tempIndexFiles(root) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((name) => name.startsWith("index-tasks-") || name.startsWith("hive-tasks-index-"));
}

function addWithEnv(dir, env, title) {
  const result = tasks(dir, ["add", "--title", title, "--acceptance", "true"], { env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split("\n")[0].split(/\s+/)[0];
}

function chmodTree(root, mode) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) chmodTree(full, mode);
    fs.chmodSync(full, mode);
  }
  fs.chmodSync(root, mode);
}

test("a successful write leaves no temp Git index in .hive or the temp dir", () => {
  const dir = makeRepo();
  const tmp = tempRoot(dir);
  const env = { TMPDIR: tmp };
  const id = addWithEnv(dir, env, "no residue on success");
  assert.equal(tasks(dir, ["claim", id, "--agent", "a"], { env }).status, 0);
  assert.equal(tasks(dir, ["done", id], { env }).status, 0);
  assert.deepEqual(stateIndexFiles(dir), [], "a write must not put index files in .hive");
  assert.deepEqual(tempIndexFiles(tmp), [], "the temp GIT_INDEX_FILE must be removed after the write");
});

test("a write that throws still removes its temp Git index", () => {
  const dir = makeRepo();
  const tmp = tempRoot(dir);
  const env = { TMPDIR: tmp };
  const id = addWithEnv(dir, env, "failure cleanup");
  const objects = path.join(dir, ".git", "objects");
  chmodTree(objects, 0o555);
  let failed;
  try {
    // The board write cannot create blobs: the temp index exists when git
    // hash-object fails, so this exercises the exception path.
    failed = tasks(dir, ["edit", id, "--title", "renamed"], { env });
  } finally {
    chmodTree(objects, 0o755);
  }
  assert.notEqual(failed.status, 0, "the write must fail: " + failed.stderr);
  assert.match(failed.stderr, /hash-object|insufficient permission/);
  assert.deepEqual(tempIndexFiles(tmp), [], "the finally block must remove the temp index");
  assert.deepEqual(stateIndexFiles(dir), [], "no legacy index file may be left in .hive");
  assert.equal(tasks(dir, ["list", "--json"], { env }).status, 0, "the board stays readable after the failure");
});

test("startup removes stale legacy and temp index files but keeps live or fresh ones", () => {
  const dir = makeRepo();
  add(dir, ["--title", "cleanup board"]);
  const tmp = tempRoot(dir);
  const env = { TMPDIR: tmp };
  const state = path.join(dir, ".hive");
  fs.mkdirSync(state, { recursive: true });
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
  assert.ok(Number.isInteger(dead) && dead > 0);

  const staleLegacy = path.join(state, "index-tasks-" + dead + "-deadbeef");
  oldFile(staleLegacy);
  const liveLegacy = path.join(state, "index-tasks-" + process.pid + "-cafebabe");
  oldFile(liveLegacy);
  const freshDeadLegacy = path.join(state, "index-tasks-" + dead + "-freshaa");
  fs.writeFileSync(freshDeadLegacy, "DIRC");
  const staleTemp = path.join(tmp, "hive-tasks-index-" + dead + "-deadbeef");
  oldFile(staleTemp);
  const liveTemp = path.join(tmp, "hive-tasks-index-" + process.pid + "-cafebabe");
  oldFile(liveTemp);
  const freshDeadTemp = path.join(tmp, "hive-tasks-index-" + dead + "-freshaa");
  fs.writeFileSync(freshDeadTemp, "DIRC");

  const result = tasks(dir, ["list", "--json"], { env });
  assert.equal(result.status, 0, result.stderr);

  assert.equal(fs.existsSync(staleLegacy), false, "an old legacy index with a dead pid is removed");
  assert.equal(fs.existsSync(staleTemp), false, "an old temp index with a dead pid is removed");
  assert.equal(fs.existsSync(liveLegacy), true, "a legacy index whose pid is alive is kept");
  assert.equal(fs.existsSync(liveTemp), true, "a temp index whose pid is alive is kept");
  assert.equal(fs.existsSync(freshDeadLegacy), true, "a fresh file is not judged stale yet");
  assert.equal(fs.existsSync(freshDeadTemp), true, "a fresh temp file is not judged stale yet");
});
