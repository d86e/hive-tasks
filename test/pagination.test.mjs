import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { add, git, list, makeRepo, tasks } from "./helpers.mjs";
import { paginateIndexEntries, summarizeEntries } from "../src/store.js";

const taskSortTime = (task) => {
  const value = task && (task.stateChangedAt || task.updatedAt || task.createdAt);
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? time : 0;
};

const newestFirst = (left, right) => {
  const delta = taskSortTime(right) - taskSortTime(left);
  return delta !== 0 ? delta : String(left.id).localeCompare(String(right.id));
};

function pageOf(dir, args, env) {
  const result = tasks(dir, ["list", "--json", ...args], { env });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function walkPages(dir, { state, role, limit, env } = {}) {
  const base = ["list", "--json"];
  if (state) base.push("--state", state);
  if (role) base.push("--role", role);
  const ids = [];
  let cursor = 0;
  let total = null;
  for (let guard = 0; guard < 1000; guard += 1) {
    const page = pageOf(dir, [...base, "--limit", String(limit), "--cursor", String(cursor)], env);
    assert.equal(page.items.length <= limit, true, "a page must never exceed the limit");
    if (total === null) total = page.total;
    assert.equal(page.total, total, "total must not change while walking");
    ids.push(...page.items.map((task) => task.id));
    if (!page.hasMore) { assert.equal(page.cursor, page.total); break; }
    assert.equal(page.cursor, cursor + page.items.length);
    cursor = page.cursor;
  }
  return { ids, total };
}

test("paginated list walks the filtered board newest stateChangedAt first", () => {
  const dir = makeRepo();
  const ids = [];
  for (let index = 0; index < 7; index += 1) {
    const id = add(dir, ["--title", "task " + index, "--acceptance", "true", "--role", index % 2 === 0 ? "coder" : "tester"]);
    ids.push(id);
  }
  // Move some cards through lanes so the newest lane change is not creation order.
  assert.equal(tasks(dir, ["claim", ids[0], "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["done", ids[0]]).status, 0);
  assert.equal(tasks(dir, ["claim", ids[1], "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["fail", ids[1], "--reason", "boom"]).status, 0);
  assert.equal(tasks(dir, ["supersede", ids[2], "--reason", "retired"]).status, 0);

  const full = list(dir).slice().sort(newestFirst).map((task) => task.id);
  const walked = walkPages(dir, { limit: 2 });
  assert.deepEqual(walked.ids, full);
  assert.equal(walked.total, full.length);

  // The same walk applies the state filter server-side.
  const pending = list(dir).filter((task) => task.state === "pending").sort(newestFirst).map((task) => task.id);
  const pendingWalk = walkPages(dir, { state: "pending", limit: 3 });
  assert.deepEqual(pendingWalk.ids, pending);

  // Role filtering also happens before the page is cut.
  const coders = list(dir).filter((task) => task.role === "coder").sort(newestFirst).map((task) => task.id);
  const coderWalk = walkPages(dir, { role: "coder", limit: 2 });
  assert.deepEqual(coderWalk.ids, coders);

  // Boundaries: a cursor at the end is an empty page, and the last page can be short.
  const beyond = pageOf(dir, ["--limit", "5", "--cursor", String(full.length)]);
  assert.equal(beyond.items.length, 0);
  assert.equal(beyond.hasMore, false);
  assert.equal(beyond.cursor, full.length);
  const huge = pageOf(dir, ["--limit", "100", "--cursor", "0"]);
  assert.equal(huge.items.length, full.length);
  assert.equal(huge.hasMore, false);
});

test("counts matches stats and the full list", () => {
  const dir = makeRepo();
  const cards = [];
  for (let index = 0; index < 6; index += 1) {
    cards.push(add(dir, ["--title", "counted " + index, "--acceptance", "true"]));
  }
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
  const oldest = all
    .filter((task) => task.state === "pending" && task.superseded !== true)
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)) || String(left.id).localeCompare(String(right.id)))[0];

  assert.equal(counts.total, all.length);
  assert.deepEqual(counts.byState, byState);
  assert.equal(counts.superseded, all.filter((task) => task.superseded === true).length);
  assert.equal(counts.oldestPending && counts.oldestPending.id, oldest && oldest.id);
  assert.deepEqual(counts.byState, stats.byState);
  assert.equal(counts.superseded, stats.superseded);
  assert.deepEqual(counts.oldestPending, stats.oldestPending);

  const text = tasks(dir, ["counts"]).stdout;
  assert.match(text, /cards: 6/);
  assert.match(text, /pending/);
});

test("the lightweight index is rebuilt when missing or stale", () => {
  const dir = makeRepo();
  for (let index = 0; index < 4; index += 1) add(dir, ["--title", "idx " + index, "--acceptance", "true"]);

  // First paginated read builds and stores the index.
  assert.equal(pageOf(dir, ["--limit", "2", "--cursor", "0"]).total, 4);
  assert.match(git(dir, ["for-each-ref", "refs/hive/v1/tasks-index", "--format=%(refname)"]), /tasks-index/);

  // A missing index is rebuilt from the task tree, not trusted blindly.
  git(dir, ["update-ref", "-d", "refs/hive/v1/tasks-index"]);
  assert.equal(pageOf(dir, ["--limit", "2", "--cursor", "0"]).total, 4);
  assert.match(git(dir, ["for-each-ref", "refs/hive/v1/tasks-index", "--format=%(refname)"]), /tasks-index/);

  // A stale index (pinned to another tree) is detected by the tasks sha.
  const stale = JSON.stringify({ v: 1, tasks: "0".repeat(40), entries: [] });
  const blob = git(dir, ["hash-object", "-w", "--stdin"], { input: stale });
  git(dir, ["update-ref", "refs/hive/v1/tasks-index", blob]);
  const page = pageOf(dir, ["--limit", "10", "--cursor", "0"]);
  assert.equal(page.total, 4);
  assert.equal(page.items.length, 4);
});

test("invalid pagination arguments are refused", () => {
  const dir = makeRepo();
  add(dir, ["--title", "one", "--acceptance", "true"]);

  for (const args of [["--limit", "0"], ["--limit", "-2"], ["--limit", "1.5"], ["--cursor", "-1"], ["--cursor", "x"]]) {
    const refused = tasks(dir, ["list", "--json", ...args]);
    assert.equal(refused.status, 2, args.join(" ") + " must be refused");
    assert.match(refused.stderr, /list: --(limit|cursor)/);
  }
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
  for (let index = 0; index < 3; index += 1) add(dir, ["--title", "small " + index, "--acceptance", "true"]);
  const counter = gitCounter(dir);
  try {
    counter.reset();
    assert.equal(pageOf(dir, ["--limit", "2", "--cursor", "0"], counter.env).total, 3);
    const listCalls = counter.calls();
    assert.equal(listCalls.some((call) => call.startsWith("ls-tree")), false, "a page must come from the index, not a tree scan:\n" + listCalls.join("\n"));
    assert.ok(listCalls.some((call) => call.startsWith("cat-file --batch")), "the page cards are read in one batch");

    counter.reset();
    assert.equal(JSON.parse(tasks(dir, ["counts", "--json"], { env: counter.env }).stdout).total, 3);
    const countCalls = counter.calls();
    assert.equal(countCalls.some((call) => call.startsWith("ls-tree")), false, "counts must stay index-only:\n" + countCalls.join("\n"));

    // show must touch the single blob only; no tree scan and no batch.
    const shownId = JSON.parse(tasks(dir, ["list", "--json"]).stdout)[0].id;
    counter.reset();
    const shown = tasks(dir, ["show", shownId, "--json"], { env: counter.env });
    assert.equal(shown.status, 0, shown.stderr);
    const showCalls = counter.calls();
    assert.equal(showCalls.some((call) => call.startsWith("ls-tree")), false, "show must not scan the tree");
    assert.ok(showCalls.some((call) => call.startsWith("cat-file blob")), "show reads exactly one blob");
  } finally {
    fs.rmSync(path.join(dir, ".git-wrapper"), { recursive: true, force: true });
  }
});

test("a 100k mock index paginates and counts exactly", () => {
  const count = 100000;
  const base = Date.UTC(2026, 0, 1);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const id = "t-" + String(index).padStart(6, "0");
    // stateChangedAt decreases with the index, so id order is also newest-first.
    entries.push([
      id,
      index % 7 === 0 ? "pending" : index % 7 === 1 ? "claimed" : index % 7 === 2 ? "done" : "failed",
      index % 3 === 0 ? "coder" : "worker",
      base - index * 1000,
      new Date(base + index * 1000).toISOString(),
      index % 50 === 0 ? 1 : 0,
    ]);
  }

  const first = paginateIndexEntries(entries, { limit: 20, cursor: 0 });
  assert.equal(first.total, count);
  assert.equal(first.page.length, 20);
  assert.equal(first.hasMore, true);
  assert.equal(first.cursor, 20);
  assert.deepEqual(first.page.map((entry) => entry[0]), Array.from({ length: 20 }, (_, index) => "t-" + String(index).padStart(6, "0")));

  // Walking every page is exactly the full ordered set, with no gap or duplicate.
  const walked = [];
  let cursor = 0;
  for (let guard = 0; guard < 200; guard += 1) {
    const page = paginateIndexEntries(entries, { limit: 5000, cursor });
    walked.push(...page.page.map((entry) => entry[0]));
    cursor = page.cursor;
    if (!page.hasMore) break;
  }
  const oneShot = paginateIndexEntries(entries, { limit: count, cursor: 0 });
  assert.equal(walked.length, count);
  assert.deepEqual(walked, oneShot.page.map((entry) => entry[0]));

  // A filtered walk only keeps the requested lane and role.
  const pending = paginateIndexEntries(entries, { state: "pending", limit: 1000, cursor: 0 });
  assert.equal(pending.page.every((entry) => entry[1] === "pending"), true);
  assert.equal(pending.total, entries.filter((entry) => entry[1] === "pending").length);
  const coders = paginateIndexEntries(entries, { role: "coder", limit: 10, cursor: 0 });
  assert.equal(coders.page.every((entry) => entry[2] === "coder"), true);

  const summary = summarizeEntries(entries);
  assert.equal(summary.total, count);
  assert.equal(summary.superseded, entries.filter((entry) => entry[5] === 1).length);
  const live = entries.filter((entry) => entry[5] !== 1);
  assert.equal(Object.values(summary.byState).reduce((sum, value) => sum + value, 0), live.length);
  const oldestPending = live.filter((entry) => entry[1] === "pending").sort((left, right) => String(left[4]).localeCompare(String(right[4])))[0];
  assert.equal(summary.oldestPending.id, oldestPending[0]);
});
