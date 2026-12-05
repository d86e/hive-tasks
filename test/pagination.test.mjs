import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { add, git, list, makeRepo, tasks } from "./helpers.mjs";
import { INDEX_VERSION, paginateIndexEntries, summarizeEntries } from "../src/store.js";

const BASE = Date.UTC(2026, 0, 1);

const taskSortTime = (task) => {
  const value = task && (task.stateChangedAt || task.updatedAt || task.createdAt);
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? time : 0;
};

const newestFirst = (left, right) => {
  const delta = taskSortTime(right) - taskSortTime(left);
  return delta !== 0 ? delta : String(left.id).localeCompare(String(right.id));
};

const liveTasks = (dir) => list(dir).filter((task) => task.superseded !== true);

function pageOf(dir, args, env) {
  const result = tasks(dir, ["list", "--json", ...args], { env });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function walkPages(dir, { state, role, limit, env, includeSuperseded = false } = {}) {
  const base = ["list", "--json"];
  if (state) base.push("--state", state);
  if (role) base.push("--role", role);
  if (includeSuperseded) base.push("--include-superseded");
  const ids = [];
  let cursor = 0;
  let total = null;
  for (let guard = 0; guard < 1000; guard += 1) {
    const page = pageOf(dir, [...base, "--limit", String(limit), "--cursor", String(cursor)], env);
    assert.equal(page.items.length <= limit, true, "a page must never exceed the limit");
    assert.equal(page.skipped, 0, "a healthy board skips nothing");
    if (total === null) total = page.total;
    assert.equal(page.total, total, "total must not change while walking");
    ids.push(...page.items.map((task) => task.id));
    if (!page.hasMore) { assert.equal(page.cursor, page.total); break; }
    assert.equal(page.cursor, cursor + page.items.length);
    cursor = page.cursor;
  }
  return { ids, total };
}

/** [{ id, blobSha }] written straight into refs/hive/v1/tasks. */
function seedTree(dir, cards) {
  const lines = cards.map((card) => {
    const blob = git(dir, ["hash-object", "-w", "--stdin"], { input: JSON.stringify(card.value) });
    return "100644 blob " + blob + "\t" + card.id;
  });
  const tree = git(dir, ["mktree"], { input: lines.join("\n") + "\n" });
  git(dir, ["update-ref", "refs/hive/v1/tasks", tree]);
  return tree;
}

function indexRow(id, overrides = {}) {
  const state = overrides.state || "pending";
  const role = overrides.role || "worker";
  const time = overrides.time === undefined ? BASE : overrides.time;
  const createdAt = overrides.createdAt || new Date(BASE).toISOString();
  return [
    id,
    state,
    role,
    time,
    createdAt,
    overrides.flags || 0,
    overrides.priority || 0,
    overrides.after === undefined ? null : overrides.after,
    overrides.stageState === undefined ? null : overrides.stageState,
    overrides.claimedUntil === undefined ? null : overrides.claimedUntil,
    overrides.stageRole === undefined ? null : overrides.stageRole,
  ];
}

function writeIndex(dir, tree, entries) {
  const blob = git(dir, ["hash-object", "-w", "--stdin"], { input: JSON.stringify({ v: INDEX_VERSION, tasks: tree, entries }) });
  git(dir, ["update-ref", "refs/hive/v1/tasks-index", blob]);
  return blob;
}

function indexRefSha(dir) {
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/hive/v1/tasks-index"], { cwd: dir, encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

function chmodTree(root, mode) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) chmodTree(full, mode);
    fs.chmodSync(full, mode);
  }
}

/** Make the whole git dir non-writable (files and directory roots included). */
function makeReadOnly(dir) {
  const gitDir = path.join(dir, ".git");
  chmodTree(path.join(gitDir, "objects"), 0o555);
  chmodTree(path.join(gitDir, "refs"), 0o555);
  fs.chmodSync(path.join(gitDir, "objects"), 0o555);
  fs.chmodSync(path.join(gitDir, "refs"), 0o555);
  fs.chmodSync(gitDir, 0o555);
}

function makeWritable(dir) {
  const gitDir = path.join(dir, ".git");
  fs.chmodSync(gitDir, 0o755);
  fs.chmodSync(path.join(gitDir, "objects"), 0o755);
  fs.chmodSync(path.join(gitDir, "refs"), 0o755);
  chmodTree(path.join(gitDir, "objects"), 0o755);
  chmodTree(path.join(gitDir, "refs"), 0o755);
}

test("paginated list walks the live board newest stateChangedAt first", () => {
  const dir = makeRepo();
  const ids = [];
  for (let index = 0; index < 7; index += 1) {
    ids.push(add(dir, ["--title", "task " + index, "--role", index % 2 === 0 ? "coder" : "tester"]));
  }
  assert.equal(tasks(dir, ["claim", ids[0], "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["done", ids[0]]).status, 0);
  assert.equal(tasks(dir, ["claim", ids[1], "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["fail", ids[1], "--reason", "boom"]).status, 0);
  assert.equal(tasks(dir, ["supersede", ids[2], "--reason", "retired"]).status, 0);

  // Paginated list hides superseded cards by default: the page total matches
  // counts.byState/live, and --include-superseded brings them back.
  const live = liveTasks(dir).sort(newestFirst).map((task) => task.id);
  const walked = walkPages(dir, { limit: 2 });
  assert.deepEqual(walked.ids, live);
  assert.equal(walked.total, live.length);
  const all = list(dir).sort(newestFirst).map((task) => task.id);
  const walkedAll = walkPages(dir, { limit: 2, includeSuperseded: true });
  assert.deepEqual(walkedAll.ids, all);
  assert.equal(walkedAll.total, all.length);

  const pending = liveTasks(dir).filter((task) => task.state === "pending").sort(newestFirst).map((task) => task.id);
  const pendingWalk = walkPages(dir, { state: "pending", limit: 3 });
  assert.deepEqual(pendingWalk.ids, pending);

  const coders = liveTasks(dir).filter((task) => task.role === "coder").sort(newestFirst).map((task) => task.id);
  const coderWalk = walkPages(dir, { role: "coder", limit: 2 });
  assert.deepEqual(coderWalk.ids, coders);
});

test("counts and the paginated list share the superseded definition", () => {
  const dir = makeRepo();
  const cards = [];
  for (let index = 0; index < 6; index += 1) cards.push(add(dir, ["--title", "counted " + index]));
  assert.equal(tasks(dir, ["claim", cards[0], "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["done", cards[0]]).status, 0);
  assert.equal(tasks(dir, ["claim", cards[1], "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["done", cards[1]]).status, 0);
  assert.equal(tasks(dir, ["claim", cards[2], "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["fail", cards[2], "--reason", "boom"]).status, 0);
  assert.equal(tasks(dir, ["claim", cards[3], "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["supersede", cards[4], "--reason", "retired"]).status, 0);

  const counts = JSON.parse(tasks(dir, ["counts", "--json"]).stdout);
  const stats = JSON.parse(tasks(dir, ["stats", "--json"]).stdout);
  const all = list(dir);
  const byState = {};
  for (const task of all) {
    if (task.superseded === true) continue;
    byState[task.state] = (byState[task.state] || 0) + 1;
  }
  assert.equal(counts.total, all.length);
  assert.equal(counts.live, counts.total - counts.superseded);
  assert.deepEqual(counts.byState, byState);
  assert.equal(counts.superseded, all.filter((task) => task.superseded === true).length);
  assert.deepEqual(counts.byState, stats.byState);
  assert.equal(counts.superseded, stats.superseded);
  assert.deepEqual(counts.oldestPending, stats.oldestPending);

  // A full page (no state filter) and every per-state page add up to the counts.
  const allLive = pageOf(dir, ["--limit", "100", "--cursor", "0"]);
  assert.equal(allLive.total, counts.live);
  assert.equal(allLive.items.length, counts.live);
  assert.equal(allLive.items.filter((task) => task.superseded === true).length, 0);
  let stateSum = 0;
  for (const [state, count] of Object.entries(counts.byState)) {
    const page = pageOf(dir, ["--state", state, "--limit", "100", "--cursor", "0"]);
    assert.equal(page.total, count, "state page total must equal counts." + state);
    stateSum += page.total;
  }
  assert.equal(stateSum, counts.live);
  const inventory = pageOf(dir, ["--limit", "100", "--cursor", "0", "--include-superseded"]);
  assert.equal(inventory.total, counts.total);
});

test("pagination boundaries and strict integer flags", () => {
  const dir = makeRepo();
  const ids = [];
  for (let index = 0; index < 5; index += 1) ids.push(add(dir, ["--title", "boundary " + index]));

  const beyond = pageOf(dir, ["--limit", "5", "--cursor", String(ids.length)]);
  assert.equal(beyond.items.length, 0);
  assert.equal(beyond.hasMore, false);
  assert.equal(beyond.cursor, ids.length);
  const huge = pageOf(dir, ["--limit", "100", "--cursor", "0"]);
  assert.equal(huge.items.length, ids.length);
  assert.equal(huge.hasMore, false);
  // --cursor alone uses the default limit and starts at the cursor.
  const cursorOnly = pageOf(dir, ["--cursor", "2"]);
  assert.equal(cursorOnly.items.length, 3);
  assert.equal(cursorOnly.cursor, 5);

  for (const token of ["0x10", "1e1", "+3", "2.0", " 5 ", "-0", "Infinity", "3abc", "0", "-2"]) {
    const refused = tasks(dir, ["list", "--json", "--limit", token]);
    assert.equal(refused.status, 2, "--limit " + JSON.stringify(token) + " must be refused");
    assert.match(refused.stderr, /list: --limit/);
  }
  for (const token of ["1e1", "0x10", "2.0", " 5 ", "-0", "-1", "x"]) {
    const refused = tasks(dir, ["list", "--json", "--limit", "2", "--cursor", token]);
    assert.equal(refused.status, 2, "--cursor " + JSON.stringify(token) + " must be refused");
    assert.match(refused.stderr, /list: --cursor/);
  }
});

test("read commands never write the index; missing/stale/corrupt are served in memory", () => {
  const dir = makeRepo();
  for (let index = 0; index < 4; index += 1) add(dir, ["--title", "idx " + index]);
  const pinned = indexRefSha(dir);
  assert.ok(pinned, "a write persists the index");

  // The index is a cache; a read never moves it.
  const beforeRefs = git(dir, ["for-each-ref", "refs/hive", "--format=%(refname) %(objectname)"]);
  const pageOk = pageOf(dir, ["--limit", "2", "--cursor", "0"]);
  assert.equal(pageOk.total, 4);
  assert.equal(tasks(dir, ["counts", "--json"]).status, 0);
  assert.equal(tasks(dir, ["stats", "--json"]).status, 0);
  assert.equal(tasks(dir, ["ready", "--json"]).status, 0);
  assert.equal(git(dir, ["for-each-ref", "refs/hive", "--format=%(refname) %(objectname)"]), beforeRefs);

  // Missing: served from the task tree, and the ref stays absent.
  git(dir, ["update-ref", "-d", "refs/hive/v1/tasks-index"]);
  const missing = tasks(dir, ["list", "--json", "--limit", "2", "--cursor", "0"]);
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(JSON.parse(missing.stdout).total, 4);
  assert.match(missing.stderr, /task index missing or stale/);
  assert.equal(indexRefSha(dir), null, "a read command must not create the index ref");

  // reindex is the explicit write path that persists it again.
  assert.equal(tasks(dir, ["reindex"]).status, 0);
  const healed = indexRefSha(dir);
  assert.ok(healed);
  const quiet = tasks(dir, ["counts", "--json"]);
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stderr, "");

  // Stale (pinned to a different tree): read again in memory, ref unchanged.
  writeIndex(dir, "0".repeat(40), []);
  const stalePinned = indexRefSha(dir);
  const stale = tasks(dir, ["counts", "--json"]);
  assert.equal(stale.status, 0);
  assert.equal(JSON.parse(stale.stdout).total, 4);
  assert.match(stale.stderr, /task index missing or stale/);
  assert.equal(indexRefSha(dir), stalePinned, "a stale index is not rewritten by a read");

  // Corrupt entries (wrong shape, duplicate id, ghost id): rebuilt in memory.
  const tree = git(dir, ["rev-parse", "refs/hive/v1/tasks"]);
  const ids = git(dir, ["ls-tree", "--name-only", tree]).split("\n");
  const badVariants = [
    [["only", "pending"]],
    [indexRow(ids[0]), indexRow(ids[0])],
    [indexRow("ghost-000000")],
  ];
  for (const entries of badVariants) {
    writeIndex(dir, tree, entries);
    const refBefore = indexRefSha(dir);
    const result = tasks(dir, ["counts", "--json"]);
    assert.equal(result.status, 0, "corrupt index must not crash a read: " + result.stderr);
    assert.equal(JSON.parse(result.stdout).total, 4);
    assert.match(result.stderr, /task index missing or stale/);
    assert.equal(indexRefSha(dir), refBefore, "a corrupt index is not rewritten by a read");
  }
  assert.equal(tasks(dir, ["reindex"]).status, 0);
});

test("read-only checkout with a missing index fails clearly instead of scanning or crashing", () => {
  const dir = makeRepo();
  add(dir, ["--title", "ro one"]);
  add(dir, ["--title", "ro two"]);
  assert.equal(tasks(dir, ["reindex"]).status, 0);

  // A read-only checkout with a valid index still answers reads.
  makeReadOnly(dir);
  const withIndex = tasks(dir, ["counts", "--json"]);
  makeWritable(dir);
  assert.equal(withIndex.status, 0, "a cached index serves a read-only checkout: " + withIndex.stderr);
  assert.equal(JSON.parse(withIndex.stdout).total, 2);

  // Without the index a read-only checkout must say so (no writes, no scan).
  git(dir, ["update-ref", "-d", "refs/hive/v1/tasks-index"]);
  makeReadOnly(dir);
  const refused = tasks(dir, ["counts", "--json"]);
  makeWritable(dir);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /read-only/);
  assert.match(refused.stderr, /reindex/);
});

function realGit() {
  const found = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" });
  return String(found.stdout || "").trim();
}

function gitCounter(dir) {
  const real = realGit();
  assert.ok(real, "git must exist");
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

test("page and counts read the index, and show reads one card", () => {
  const dir = makeRepo();
  for (let index = 0; index < 3; index += 1) add(dir, ["--title", "small " + index]);
  const counter = gitCounter(dir);
  try {
    counter.reset();
    assert.equal(pageOf(dir, ["--limit", "2", "--cursor", "0"], counter.env).total, 3);
    const pageCalls = counter.calls();
    assert.equal(pageCalls.filter((call) => call.startsWith("cat-file --batch")).length, 1, "the page cards are read in one batch:\n" + pageCalls.join("\n"));
    assert.equal(pageCalls.filter((call) => call.startsWith("cat-file blob")).length, 1, "only the index blob plus the batch:\n" + pageCalls.join("\n"));
    assert.equal(pageCalls.filter((call) => call.startsWith("ls-tree")).length <= 1, true, "tree names are checked once:\n" + pageCalls.join("\n"));

    counter.reset();
    assert.equal(JSON.parse(tasks(dir, ["counts", "--json"], { env: counter.env }).stdout).total, 3);
    const countCalls = counter.calls();
    assert.equal(countCalls.filter((call) => call.startsWith("cat-file --batch")).length, 0, "counts must not parse card blobs:\n" + countCalls.join("\n"));

    counter.reset();
    const show = JSON.parse(tasks(dir, ["show", list(dir)[0].id, "--json"], { env: counter.env }).stdout);
    assert.ok(show.id);
    assert.equal(counter.calls().filter((call) => call.startsWith("cat-file blob")).length, 1, "show reads one card blob");
  } finally {
    fs.rmSync(path.join(dir, ".git-wrapper"), { recursive: true, force: true });
  }
});

test("index/card id mismatches are counted as skipped and show refuses them", () => {
  const dir = makeRepo();
  const blob = git(dir, ["hash-object", "-w", "--stdin"], {
    input: JSON.stringify({ v: 1, id: "not-the-entry", title: "mismatch", role: "worker", state: "pending", scope: [], after: [], acceptance: "true", draft: false, stages: [], priority: 0, createdAt: new Date(BASE).toISOString(), updatedAt: new Date(BASE).toISOString(), stateChangedAt: new Date(BASE).toISOString() }),
  });
  const cards = [];
  for (let index = 0; index < 5; index += 1) cards.push({ id: "t-00000" + index, blobShm: blob });
  const lines = cards.map((card) => "100644 blob " + blob + "\t" + card.id);
  const tree = git(dir, ["mktree"], { input: lines.join("\n") + "\n" });
  git(dir, ["update-ref", "refs/hive/v1/tasks", tree]);
  writeIndex(dir, tree, cards.map((card) => indexRow(card.id, { time: BASE })));

  const page = pageOf(dir, ["--limit", "5", "--cursor", "0"]);
  assert.equal(page.total, 5);
  assert.equal(page.items.length, 0);
  assert.equal(page.skipped, 5, "total > 0 with zero items must be counted, not silent");
  const raw = tasks(dir, ["list", "--json", "--limit", "5", "--cursor", "0"]);
  assert.match(raw.stderr, /skipped/);

  const shown = tasks(dir, ["show", "t-000000", "--json"]);
  assert.equal(shown.status, 1);
  assert.match(shown.stderr, /inconsistent/);
  assert.match(shown.stderr, /reindex/);
});

test("100k tasks: one page, counts and ready --limit come from the index", { timeout: 180000 }, () => {
  const dir = makeRepo();
  const COUNT = 100000;
  const shared = git(dir, ["hash-object", "-w", "--stdin"], { input: JSON.stringify({ id: "filler", title: "filler", role: "worker", state: "pending", stages: [] }) });
  const proper = [];
  for (let index = 0; index < 20; index += 1) {
    const id = "t-" + String(index).padStart(6, "0");
    proper.push(git(dir, ["hash-object", "-w", "--stdin"], { input: JSON.stringify({ v: 1, id, title: "ready " + index, role: "worker", state: "pending", scope: [], after: [], acceptance: "true", draft: false, stages: [], priority: 0, owner: null, attempt: 0, tags: [], createdAt: new Date(BASE + index * 1000).toISOString(), updatedAt: new Date(BASE + index * 1000).toISOString(), stateChangedAt: new Date(BASE + index * 1000).toISOString() }) }));
  }
  const lines = [];
  const entries = [];
  for (let index = 0; index < COUNT; index += 1) {
    const id = "t-" + String(index).padStart(6, "0");
    const blob = index < proper.length ? proper[index] : shared;
    lines.push("100644 blob " + blob + "\t" + id);
    entries.push(indexRow(id, { time: BASE - index * 1000, createdAt: new Date(BASE + index * 1000).toISOString() }));
  }
  const tree = git(dir, ["mktree"], { input: lines.join("\n") + "\n" });
  git(dir, ["update-ref", "refs/hive/v1/tasks", tree]);
  writeIndex(dir, tree, entries);

  const wrap = gitCounter(dir);
  try {
    wrap.reset();
    const startReady = Date.now();
    const ready = JSON.parse(tasks(dir, ["ready", "--json", "--limit", "5"], { env: wrap.env }).stdout);
    const readyMs = Date.now() - startReady;
    assert.deepEqual(ready.map((task) => task.id), ["t-000000", "t-000001", "t-000002", "t-000003", "t-000004"]);
    assert.equal(ready.every((task) => task.readyRole === "worker"), true);
    assert.ok(readyMs < 8000, "ready --limit on 100k tasks must not parse the whole board (" + readyMs + "ms)");
    const readyCalls = wrap.calls();
    assert.equal(readyCalls.filter((call) => call.startsWith("cat-file --batch")).length, 1, "ready reads only the returned cards");

    wrap.reset();
    const startPage = Date.now();
    const page = pageOf(dir, ["--limit", "20", "--cursor", "0"], wrap.env);
    const pageMs = Date.now() - startPage;
    assert.equal(page.total, COUNT);
    assert.equal(page.items.length, 20);
    assert.equal(page.items[0].id, "t-000000");
    assert.ok(pageMs < 8000, "one page on 100k tasks must be fast (" + pageMs + "ms)");

    const startCounts = Date.now();
    const counts = JSON.parse(tasks(dir, ["counts", "--json"], { env: wrap.env }).stdout);
    const countsMs = Date.now() - startCounts;
    assert.equal(counts.total, COUNT);
    assert.equal(counts.byState.pending, COUNT);
    assert.ok(countsMs < 8000, "counts on 100k tasks must be fast (" + countsMs + "ms)");
  } finally {
    fs.rmSync(path.join(dir, ".git-wrapper"), { recursive: true, force: true });
  }
});

test("pure index paging stays cheap on 100k rows", () => {
  const entries = [];
  for (let index = 0; index < 100000; index += 1) {
    entries.push(indexRow("t-" + String(index).padStart(6, "0"), { time: BASE - index * 1000, createdAt: new Date(BASE + index * 1000).toISOString() }));
  }
  const start = Date.now();
  const first = paginateIndexEntries(entries, { limit: 20, cursor: 0 });
  const last = paginateIndexEntries(entries, { limit: 20, cursor: 99980 });
  const summary = summarizeEntries(entries);
  const elapsed = Date.now() - start;
  assert.equal(first.total, 100000);
  assert.equal(first.page.length, 20);
  assert.equal(first.hasMore, true);
  assert.equal(last.page.length, 20);
  assert.equal(last.hasMore, false);
  assert.equal(summary.total, 100000);
  assert.equal(summary.live, 100000);
  assert.equal(summary.byState.pending, 100000);
  assert.ok(elapsed < 3000, "pure paging must stay cheap (" + elapsed + "ms)");
});
