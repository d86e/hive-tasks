import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git, gitBuffer, out } from "./git.js";

export const TASKS_REF = "refs/hive/v1/tasks";
/**
 * A lightweight board index next to the task tree: one blob holding
 * [id, state, role, sortTime(ms), createdAt, superseded] per task. It is
 * written with every board write, so list/counts/stats never have to parse
 * every card blob; a reader that finds the index missing or pinned to an older
 * tree rebuilds it once from the task tree (a single `cat-file --batch`).
 */
export const TASKS_INDEX_REF = "refs/hive/v1/tasks-index";
export const INDEX_VERSION = 1;
export const DEFAULT_PAGE_LIMIT = 50;

function readRefSha(repo, ref) {
  const result = git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function refSha(repo) {
  return readRefSha(repo, TASKS_REF);
}

/** [{ id, blobSha }] for one tree, or [] when the tree is missing. */
function readTree(repo, sha) {
  if (!sha) return [];
  const result = git(["ls-tree", "-z", sha], { cwd: repo.top, allowFail: true });
  if (result.status !== 0) return [];
  const raw = result.stdout;
  if (!raw) return [];
  const entries = [];
  for (const line of raw.split("\u0000")) {
    if (line === "") continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const meta = line.slice(0, tab).split(/\s+/);
    entries.push({ id: line.slice(tab + 1), blobSha: meta[2] });
  }
  return entries;
}

/**
 * Read blobs by object name in one process: [{ spec }] -> string[].
 * A missing object yields null in its slot. Framing follows git's
 * `<oid> <type> <size>\n<payload>\n` (or `<spec> missing\n`).
 */
function readBlobs(repo, specs) {
  if (specs.length === 0) return [];
  const result = gitBuffer(["cat-file", "--batch"], { cwd: repo.top, input: specs.join("\n") + "\n", allowFail: true });
  if (result.status !== 0) {
    const detail = String(result.stderr || "").trim();
    throw new Error("git cat-file --batch failed" + (detail ? ": " + detail : ""));
  }
  const buffer = result.stdout;
  const values = [];
  let offset = 0;
  for (let index = 0; index < specs.length; index += 1) {
    const headerEnd = buffer.indexOf(0x0a, offset);
    if (headerEnd < 0) { values.push(null); continue; }
    const header = buffer.toString("utf8", offset, headerEnd);
    offset = headerEnd + 1;
    const parts = header.split(" ");
    if (parts.length < 3) { values.push(null); continue; }
    const size = Number(parts[2]);
    if (!Number.isInteger(size) || size < 0) { values.push(null); continue; }
    values.push(buffer.subarray(offset, offset + size).toString("utf8"));
    offset += size + 1;
  }
  return values;
}

/** [{ id, value }] from the task tree. An absent ref is an empty board. */
export function listRaw(repo) {
  const sha = refSha(repo);
  if (!sha) return [];
  const entries = readTree(repo, sha);
  if (entries.length === 0) return [];
  const blobs = readBlobs(repo, entries.map((entry) => entry.blobSha));
  const rows = [];
  for (let index = 0; index < entries.length; index += 1) {
    const text = blobs[index];
    if (text === null) continue;
    let value = null;
    try { value = JSON.parse(text); } catch { value = null; }
    if (value) rows.push({ id: entries[index].id, value });
  }
  return rows;
}

/** One card by id: a single blob read, never the whole tree. */
export function readTask(repo, id) {
  const sha = refSha(repo);
  if (!sha) return null;
  const result = git(["cat-file", "blob", sha + ":" + id], { cwd: repo.top, allowFail: true });
  if (result.status !== 0) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

/** Full cards for a known page of ids, in one batch call. */
export function readTasksByIds(repo, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const sha = refSha(repo);
  if (!sha) return [];
  const blobs = readBlobs(repo, ids.map((id) => sha + ":" + id));
  const tasks = [];
  for (const text of blobs) {
    if (text === null) continue;
    try {
      const value = JSON.parse(text);
      if (value) tasks.push(value);
    } catch {
      // A malformed card is skipped, like listRaw does.
    }
  }
  return tasks;
}

/** Sort key shared by the index writer and readers: newest lane change first. */
export function taskSortTime(task) {
  const value = task && (task.stateChangedAt || task.updatedAt || task.createdAt);
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? time : 0;
}

export function buildIndexEntries(tasks) {
  return tasks.map((task) => [
    task.id,
    task.state,
    task.role || "",
    taskSortTime(task),
    task.createdAt || "",
    task.superseded === true ? 1 : 0,
  ]);
}

function readIndexBlob(repo) {
  const sha = readRefSha(repo, TASKS_INDEX_REF);
  if (!sha) return null;
  const result = git(["cat-file", "blob", sha], { cwd: repo.top, allowFail: true });
  if (result.status !== 0) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

function writeIndex(repo, tasksSha, entries) {
  const blob = out(["hash-object", "-w", "--stdin"], {
    cwd: repo.top,
    input: JSON.stringify({ v: INDEX_VERSION, tasks: tasksSha, entries }),
  });
  git(["update-ref", TASKS_INDEX_REF, blob], { cwd: repo.top, allowFail: true });
}

/**
 * Lightweight rows for the whole board: [{ id, state, role, time, createdAt,
 * superseded }]. Uses the index when it is pinned to the current task tree;
 * otherwise rebuilds and stores the index once.
 */
export function readIndex(repo) {
  const tasksSha = refSha(repo);
  if (!tasksSha) return { tasksSha: null, entries: [] };
  const cached = readIndexBlob(repo);
  if (cached && cached.v === INDEX_VERSION && cached.tasks === tasksSha && Array.isArray(cached.entries)) {
    return { tasksSha, entries: cached.entries };
  }
  const tasks = listRaw(repo).map((entry) => entry.value);
  const entries = buildIndexEntries(tasks);
  writeIndex(repo, tasksSha, entries);
  return { tasksSha, entries };
}

/** Newest stateChangedAt first; ids break ties so paging is deterministic. */
export function compareIndexRows(left, right) {
  if (left[3] !== right[3]) return right[3] - left[3];
  return String(left[0]).localeCompare(String(right[0]));
}

/**
 * Pure page computation over index rows: filter, sort newest-first, cut one
 * page. Exported so the 100k-scale behaviour can be tested without git.
 */
export function paginateIndexEntries(entries, { state = null, role = null, limit = DEFAULT_PAGE_LIMIT, cursor = 0 } = {}) {
  let rows = entries;
  if (state) rows = rows.filter((entry) => entry[1] === state);
  if (role) rows = rows.filter((entry) => entry[2] === role);
  rows = rows.slice().sort(compareIndexRows);
  const total = rows.length;
  const start = Math.min(Math.max(0, cursor), total);
  const page = rows.slice(start, start + limit);
  const next = start + page.length;
  return { page, total, cursor: next, hasMore: next < total };
}

/**
 * One server-side page of tasks, newest stateChangedAt first. Only the page's
 * cards are read from git; filtering, ordering and the total come from the
 * lightweight index.
 */
export function readTaskPage(repo, options = {}) {
  const { entries } = readIndex(repo);
  const page = paginateIndexEntries(entries, options);
  const tasks = readTasksByIds(repo, page.page.map((entry) => entry[0]));
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const items = page.page.map((entry) => byId.get(entry[0])).filter(Boolean);
  return { items, total: page.total, cursor: page.cursor, hasMore: page.hasMore };
}

/**
 * Pure counts over index rows: per-state and per-role counts, the superseded
 * count and the oldest pending task. Superseded tasks keep their lane but are
 * counted separately, never inside byState/byRole. Exported for the 100k mock.
 */
export function summarizeEntries(entries) {
  const byState = {};
  const byRole = {};
  let superseded = 0;
  let oldest = null;
  for (const [id, state, role, , createdAt, isSuperseded] of entries) {
    if (isSuperseded) { superseded += 1; continue; }
    byState[state] = (byState[state] || 0) + 1;
    byRole[role] = (byRole[role] || 0) + 1;
    if (state === "pending" && (oldest === null || String(createdAt) < String(oldest.createdAt))) {
      oldest = { id, createdAt: String(createdAt) };
    }
  }
  return { total: entries.length, byState, byRole, superseded, oldestPending: oldest };
}

/** Counts for the whole board from the lightweight index. */
export function summarizeIndex(repo) {
  const { entries } = readIndex(repo);
  return summarizeEntries(entries);
}

function hashBlob(repo, value) {
  return out(["hash-object", "-w", "--stdin"], { cwd: repo.top, input: JSON.stringify(value) });
}

/**
 * Replace the whole board with the given tasks, compare-and-swap on the ref.
 * The lightweight index is written after the task ref moves. Returns false when
 * the ref moved underneath us (caller retries).
 */
function write(repo, tasks, expectedSha) {
  const indexFile = path.join(repo.stateDir, "index-tasks-" + process.pid + "-" + crypto.randomBytes(4).toString("hex"));
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    fs.mkdirSync(repo.stateDir, { recursive: true });
    if (expectedSha) git(["read-tree", expectedSha], { cwd: repo.top, env });
    else git(["read-tree", "--empty"], { cwd: repo.top, env });

    const keep = new Set(tasks.map((task) => task.id));
    for (const entry of readTree(repo, expectedSha)) {
      if (!keep.has(entry.id)) git(["update-index", "--force-remove", entry.id], { cwd: repo.top, env });
    }
    for (const task of tasks) {
      const blob = hashBlob(repo, task);
      git(["update-index", "--add", "--cacheinfo", "100644," + blob + "," + task.id], { cwd: repo.top, env });
    }
    const tree = out(["write-tree"], { cwd: repo.top, env });
    const update = git(["update-ref", TASKS_REF, tree, expectedSha || "0".repeat(tree.length)], {
      cwd: repo.top,
      allowFail: true,
    });
    if (update.status !== 0) return false;
    writeIndex(repo, tree, buildIndexEntries(tasks));
    return true;
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

/** Read, mutate, write; retries when another writer wins the race. */
export function mutate(repo, fn) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const expected = refSha(repo);
    const tasks = listRaw(repo).map((entry) => entry.value);
    const next = fn(tasks);
    if (!next) return { ok: true, tasks };
    if (write(repo, next, expected)) return { ok: true, tasks: next, attempt };
  }
  return { ok: false, tasks: [] };
}
