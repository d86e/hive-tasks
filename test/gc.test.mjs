import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { add, git, makeRepo, tasks } from "./helpers.mjs";

const FUTURE = "2099-01-01T00:00:00Z";
const PAST = "2000-01-01T00:00:00Z";

function j(dir, args) {
  const result = tasks(dir, args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function archiveRefs(dir) {
  const out = git(dir, ["for-each-ref", "refs/hive/v1/archive/", "--format=%(refname)"]);
  return out.split("\n").filter(Boolean);
}

function archiveIndex(dir) {
  const sha = git(dir, ["rev-parse", "refs/hive/v1/archive-index"]);
  return JSON.parse(git(dir, ["cat-file", "blob", sha]));
}

function blobText(dir, ref, filePath) {
  return git(dir, ["cat-file", "blob", ref + ":" + filePath]);
}

function refExists(dir, ref) {
  return spawnSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: dir }).status === 0;
}

function writeBlobRef(dir, ref, value) {
  const blob = git(dir, ["hash-object", "-w", "--stdin"], { input: JSON.stringify(value) });
  git(dir, ["update-ref", ref, blob]);
}

function packedRefsFile(dir) {
  return path.join(dir, ".git", "packed-refs");
}

function blobBytes(dir, ref, filePath) {
  const result = spawnSync("git", ["cat-file", "blob", ref + ":" + filePath], { cwd: dir });
  assert.equal(result.status, 0, String(result.stderr || ""));
  return result.stdout;
}

function done(dir, title) {
  const id = add(dir, ["--title", title]);
  assert.equal(tasks(dir, ["claim", id, "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["done", id]).status, 0);
  return id;
}

function failed(dir, title) {
  const id = add(dir, ["--title", title]);
  assert.equal(tasks(dir, ["claim", id, "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["fail", id, "--reason", "boom"]).status, 0);
  return id;
}

function superseded(dir, title) {
  const id = add(dir, ["--title", title]);
  assert.equal(tasks(dir, ["supersede", id, "--reason", "retired"]).status, 0);
  return id;
}

test("gc archives terminal tasks into one batch and maps every id in the index", () => {
  const dir = makeRepo();
  const doneId = done(dir, "archived done");
  const failedId = failed(dir, "archived failed");
  const supersededId = superseded(dir, "archived superseded");
  const pendingId = add(dir, ["--title", "kept pending"]);

  const result = j(dir, ["gc", "--archive", "--before", FUTURE, "--json"]);
  assert.equal(result.archivedTasks, 3);
  assert.equal(result.keptTasks, 1);
  assert.equal(result.batch.tasks, 3);

  const refs = archiveRefs(dir);
  assert.deepEqual(refs, [result.batch.ref]);
  assert.equal(git(dir, ["rev-parse", result.batch.ref]), result.batch.tree);

  const index = archiveIndex(dir);
  assert.equal(index.batches.length, 1);
  assert.equal(index.batches[0].ref, result.batch.ref);
  for (const id of [doneId, failedId, supersededId]) {
    assert.deepEqual(index.tasks[id], { ref: result.batch.ref, path: id });
    const card = JSON.parse(blobText(dir, result.batch.ref, id));
    assert.equal(card.id, id);
  }

  // Removed from the live tree; the pending task stays.
  const tree = git(dir, ["ls-tree", "--name-only", "refs/hive/v1/tasks"]).split("\n").filter((name) => Boolean(name) && name !== "_index.json");
  assert.deepEqual(tree, [pendingId]);
  const listed = j(dir, ["list", "--json"]).map((task) => task.id);
  assert.deepEqual(listed, [pendingId]);
  assert.equal(j(dir, ["counts", "--json"]).total, 1);
});

test("gc protects tasks that a task staying on the board still references", () => {
  const dir = makeRepo();
  const upstream = done(dir, "upstream");
  const independent = done(dir, "independent");
  const blocked = add(dir, ["--title", "blocked", "--after", upstream]);
  const review = add(dir, ["--title", "review", "--review-of", upstream]);

  const result = j(dir, ["gc", "--archive", "--before", FUTURE, "--json"]);
  // upstream is referenced by both blocked and review; independent is free.
  assert.equal(result.archivedTasks, 1);
  assert.equal(result.keptTasks, 3);
  const index = archiveIndex(dir);
  assert.ok(index.tasks[independent]);
  assert.equal(index.tasks[upstream], undefined, "a referenced task must stay");
  const tree = git(dir, ["ls-tree", "--name-only", "refs/hive/v1/tasks"]).split("\n").filter((name) => Boolean(name) && name !== "_index.json");
  assert.deepEqual(tree.sort(), [blocked, review, upstream].sort());

  // Once the referencing tasks are gone, the upstream can be archived next time.
  assert.equal(tasks(dir, ["rm", blocked]).status, 0);
  assert.equal(tasks(dir, ["rm", review]).status, 0);
  const second = j(dir, ["gc", "--archive", "--before", FUTURE, "--json"]);
  assert.equal(second.archivedTasks, 1);
  assert.equal(j(dir, ["list", "--json"]).length, 0);
});

test("gc does not archive a terminal task newer than --before", () => {
  const dir = makeRepo();
  done(dir, "recent done");
  const result = j(dir, ["gc", "--archive", "--before", PAST, "--json"]);
  assert.equal(result.archivedTasks, 0);
  assert.equal(result.keptTasks, 1);
  assert.deepEqual(archiveRefs(dir), []);
});

test("gc refuses while a task is claimed and writes nothing", () => {
  const dir = makeRepo();
  done(dir, "old done");
  const claimed = add(dir, ["--title", "active claim"]);
  assert.equal(tasks(dir, ["claim", claimed, "--agent", "agent-A"]).status, 0);
  const tasksBefore = git(dir, ["rev-parse", "refs/hive/v1/tasks"]);

  const refused = tasks(dir, ["gc", "--archive", "--before", FUTURE, "--json"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /claimed/);
  assert.match(refused.stderr, /pause/);
  assert.deepEqual(archiveRefs(dir), []);
  assert.equal(git(dir, ["rev-parse", "refs/hive/v1/tasks"]), tasksBefore);
  assert.equal(tasks(dir, ["show", claimed, "--json"]).status, 0);
});

test("events rotation keeps the tail and archives the rest readably", () => {
  const dir = makeRepo();
  done(dir, "events done");
  const log = path.join(dir, ".hive", "events.jsonl");
  const lines = [];
  for (let index = 0; index < 2000; index += 1) {
    lines.push(JSON.stringify({ ts: "2020-01-01T00:00:00.000Z", kind: "old", n: index }));
  }
  fs.writeFileSync(log, lines.join("\n") + "\n");
  const beforeBytes = fs.statSync(log).size;

  const result = j(dir, ["gc", "--archive", "--before", FUTURE, "--keep-events-mb", "0.001", "--json"]);
  assert.equal(result.archivedTasks, 1);
  assert.ok(result.archivedEventsBytes > 0);
  assert.ok(result.archivedEventsBytes < beforeBytes);
  const afterBytes = fs.statSync(log).size;
  assert.ok(afterBytes <= 1024 + 64, "the retained tail fits the requested window (" + afterBytes + " bytes)");
  assert.ok(afterBytes < beforeBytes);

  const batch = result.batch;
  assert.equal(batch.eventsPath, "events.jsonl.gz");
  const archived = blobBytes(dir, batch.ref, batch.eventsPath);
  assert.equal(archived[0], 0x1f, "the archived events are gzip");
  const gunzipped = spawnSync(process.execPath, ["-e", "process.stdin.pipe(require('node:zlib').createGunzip()).pipe(process.stdout)"], { input: archived });
  assert.equal(gunzipped.status, 0);
  const archivedLines = gunzipped.stdout.toString("utf8").split("\n").filter(Boolean);
  assert.ok(archivedLines.length > 1900, "nearly all old lines are archived: " + archivedLines.length);
  assert.match(archivedLines[0], /"n":0/);

  const listed = j(dir, ["gc", "--list", "--json"]);
  const entry = listed.find((batch2) => batch2.ref === batch.ref);
  assert.ok(entry);
  assert.equal(entry.eventsPath, "events.jsonl.gz");
  assert.equal(entry.eventsOriginalBytes, result.archivedEventsBytes);
  assert.ok(entry.eventsBytes > 0 && entry.eventsBytes < result.archivedEventsBytes);
});

test("gc is idempotent when nothing new is old enough", () => {
  const dir = makeRepo();
  done(dir, "one");
  const first = j(dir, ["gc", "--archive", "--before", FUTURE, "--json"]);
  assert.equal(first.archivedTasks, 1);
  const refsAfterFirst = archiveRefs(dir);
  const indexAfterFirst = archiveIndex(dir);
  const treeAfterFirst = git(dir, ["rev-parse", "refs/hive/v1/tasks"]);

  const second = j(dir, ["gc", "--archive", "--before", FUTURE, "--json"]);
  assert.equal(second.archivedTasks, 0);
  assert.equal(second.archivedEventsBytes, 0);
  assert.equal(second.batch, null);
  assert.equal(second.keptTasks, first.keptTasks);
  assert.equal(second.removedRunRefs, 0);
  assert.equal(second.packedRefs, false);
  assert.deepEqual(second.warnings, []);
  assert.deepEqual(archiveRefs(dir), refsAfterFirst);
  assert.deepEqual(archiveIndex(dir), indexAfterFirst);
  assert.equal(git(dir, ["rev-parse", "refs/hive/v1/tasks"]), treeAfterFirst);
});

test("gc --list lists every batch, including a second one", () => {
  const dir = makeRepo();
  done(dir, "first");
  const first = j(dir, ["gc", "--archive", "--before", FUTURE, "--json"]);
  assert.ok(first.batch);
  const secondId = done(dir, "second");
  const second = j(dir, ["gc", "--archive", "--before", FUTURE, "--json"]);
  assert.ok(second.batch);
  assert.notEqual(second.batch.ref, first.batch.ref);

  const listed = j(dir, ["gc", "--list", "--json"]);
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.map((batch) => batch.ref).sort(), [first.batch.ref, second.batch.ref].sort());
  const text = tasks(dir, ["gc", "--list"]).stdout;
  assert.match(text, new RegExp(first.batch.ref));
  assert.match(text, new RegExp(second.batch.ref));

  const index = archiveIndex(dir);
  assert.equal(index.batches.length, 2);
  assert.ok(index.tasks[secondId]);
  assert.deepEqual(git(dir, ["ls-tree", "--name-only", "refs/hive/v1/tasks"]).split("\n").filter((name) => Boolean(name) && name !== "_index.json"), []);
});

test("an events-only gc records a batch with zero tasks", () => {
  const dir = makeRepo();
  const pending = add(dir, ["--title", "still pending"]);
  const log = path.join(dir, ".hive", "events.jsonl");
  fs.writeFileSync(log, Array.from({ length: 500 }, (_, index) => JSON.stringify({ kind: "old", n: index })).join("\n") + "\n");
  const result = j(dir, ["gc", "--archive", "--before", FUTURE, "--keep-events-mb", "0.001", "--json"]);
  assert.equal(result.archivedTasks, 0);
  assert.ok(result.archivedEventsBytes > 0);
  assert.equal(result.keptTasks, 1);
  assert.equal(result.batch.tasks, 0);
  assert.deepEqual(git(dir, ["ls-tree", "--name-only", "refs/hive/v1/tasks"]).split("\n").filter((name) => Boolean(name) && name !== "_index.json"), [pending]);
});

test("gc deletes run refs and task announcements, keeps live leases, and packs refs", () => {
  const dir = makeRepo();
  const archivedId = done(dir, "settled task");
  git(dir, ["update-ref", "refs/hive/v1/runs/" + archivedId, "HEAD"]);
  const old = "2020-01-01T00:00:00.000Z";
  writeBlobRef(dir, "refs/hive/v1/lease/src/a.ts/__key__", {
    v: 1, agent: "agent-A", task: archivedId, key: "src/a.ts", startedAt: old, expiresAt: old,
  });
  writeBlobRef(dir, "refs/hive/v1/board/agent-A/__key__", {
    v: 1, agent: "agent-A", task: archivedId, state: "working", files: [], updatedAt: old,
  });
  // An unexpired lease from another task is not touched.
  writeBlobRef(dir, "refs/hive/v1/lease/src/live.ts/__key__", {
    v: 1, agent: "agent-B", task: archivedId, key: "src/live.ts",
    startedAt: old, expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });

  const result = j(dir, ["gc", "--archive", "--before", FUTURE, "--json"]);
  assert.equal(result.archivedTasks, 1);
  assert.equal(result.removedRunRefs, 1);
  assert.equal(result.packedRefs, true);
  assert.deepEqual(result.warnings, []);
  assert.equal(refExists(dir, "refs/hive/v1/runs/" + archivedId), false);
  assert.equal(refExists(dir, "refs/hive/v1/lease/src/a.ts/__key__"), false);
  assert.equal(refExists(dir, "refs/hive/v1/board/agent-A/__key__"), false);
  assert.equal(refExists(dir, "refs/hive/v1/lease/src/live.ts/__key__"), true, "a live lease is kept");
  assert.equal(fs.existsSync(packedRefsFile(dir)), true, "pack-refs wrote .git/packed-refs");
});

test("a failed run-ref update is recorded and does not abort the archive", () => {
  const dir = makeRepo();
  const first = done(dir, "first");
  const second = done(dir, "second");
  git(dir, ["update-ref", "refs/hive/v1/runs/" + first, "HEAD"]);
  git(dir, ["update-ref", "refs/hive/v1/runs/" + second, "HEAD"]);
  const lock = path.join(dir, ".git", "refs", "hive", "v1", "runs", first + ".lock");
  fs.writeFileSync(lock, "locked");
  let result;
  try {
    result = j(dir, ["gc", "--archive", "--before", FUTURE, "--json"]);
  } finally {
    fs.rmSync(lock, { force: true });
  }
  assert.equal(result.archivedTasks, 2);
  assert.equal(result.removedRunRefs, 1);
  assert.ok(result.warnings.some((warning) => /could not delete refs\/hive\/v1\/runs\//.test(warning)), JSON.stringify(result.warnings));
  assert.equal(refExists(dir, "refs/hive/v1/runs/" + first), true, "the locked ref stays");
  assert.equal(refExists(dir, "refs/hive/v1/runs/" + second), false, "the other ref is still deleted");
});

test("a failed pack-refs only warns and keeps the archive", () => {
  const dir = makeRepo();
  done(dir, "packed later");
  const lockDir = path.join(dir, ".git", "packed-refs.lock");
  fs.mkdirSync(lockDir);
  let result;
  try {
    result = j(dir, ["gc", "--archive", "--before", FUTURE, "--json"]);
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
  assert.equal(result.archivedTasks, 1);
  assert.equal(result.packedRefs, false);
  assert.ok(result.warnings.some((warning) => /pack-refs/.test(warning)), JSON.stringify(result.warnings));
  assert.equal(archiveRefs(dir).length, 1, "the batch is still written");
});

test("gc validates its flags", () => {
  const dir = makeRepo();
  add(dir, ["--title", "x"]);

  for (const args of [
    [],
    ["--archive"],
    ["--archive", "--before", "not-a-date"],
    ["--archive", "--before", "2026-02-30T00:00:00Z"],
    ["--archive", "--before", FUTURE, "--keep-events-mb", "x"],
    ["--archive", "--before", FUTURE, "--keep-events-mb", "-1"],
  ]) {
    const refused = tasks(dir, ["gc", ...args]);
    assert.equal(refused.status, 2, "gc " + args.join(" ") + " must be refused: " + refused.stderr);
    assert.match(refused.stderr, /gc |--before|--keep-events-mb|invalid/);
  }
});
