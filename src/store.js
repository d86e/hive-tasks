import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, gitBuffer, out } from "./git.js";
import { currentStage, isStaged } from "./stage.js";
import { order } from "./task.js";

export const TASKS_REF = "refs/hive/v1/tasks";
/**
 * A lightweight board index next to the task tree: one blob holding a compact
 * row per task. It is a pure cache: writes refresh it after the task ref moves,
 * and read commands never write it (a missing/stale index is rebuilt in memory
 * for that command; `hive-tasks reindex` or the next write persists it).
 *
 * Row layout (array, fixed length 11):
 *   [id, state, role, sortTime(ms), createdAt, flags, priority,
 *    after|null, stageState|null, claimedUntil(ms)|null, stageRole|null]
 * flags: 1 = superseded, 2 = draft, 4 = has the "fix" tag.
 */
export const TASKS_INDEX_REF = "refs/hive/v1/tasks-index";
export const INDEX_VERSION = 2;
/** Thin index stored inside the task tree itself; it is not a separate ref. */
export const TASK_INDEX_PATH = "_index.json";
export const THIN_INDEX_VERSION = 1;
export const DEFAULT_PAGE_LIMIT = 50;
export const ENTRY_LENGTH = 11;
export const ROW = Object.freeze({
  id: 0, state: 1, role: 2, time: 3, createdAt: 4, flags: 5,
  priority: 6, after: 7, stageState: 8, claimedUntil: 9, stageRole: 10,
});
export const FLAG = Object.freeze({ superseded: 1, draft: 2, fix: 4 });

const STATES = new Set(["pending", "claimed", "done", "failed"]);

function readRefSha(repo, ref) {
  const result = git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function refSha(repo) {
  return readRefSha(repo, TASKS_REF);
}

/** True when this checkout can persist refs/objects (used to decide read-only errors). */
export function repositoryWritable(repo) {
  try {
    fs.accessSync(path.join(repo.gitDir, "objects"), fs.constants.W_OK);
    fs.accessSync(path.join(repo.gitDir, "refs"), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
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

/** Read blobs by object name in one process: specs -> string[] (null per missing). */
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

/** Full cards for the entries of one tree (used by rebuilds and listRaw). */
function readTreeTasks(repo, tree) {
  if (tree.length === 0) return [];
  const blobs = readBlobs(repo, tree.map((entry) => entry.blobSha));
  const rows = [];
  for (let index = 0; index < tree.length; index += 1) {
    const text = blobs[index];
    if (text === null) continue;
    let value = null;
    try { value = JSON.parse(text); } catch { value = null; }
    if (value && tree[index].id !== TASK_INDEX_PATH) rows.push({ id: tree[index].id, value });
  }
  return rows;
}

/** [{ id, blobSha }] for the current task tree; [] when the ref is missing. */
export function readTasksTree(repo) {
  return readTree(repo, refSha(repo)).filter((entry) => entry.id !== TASK_INDEX_PATH);
}

/**
 * Build a tree object from [path, blobSha] entries. Uses a temp Git index under
 * os.tmpdir() (same cleanup rules as board writes), then lets git write the tree.
 */
export function buildTreeFromEntries(repo, entries) {
  const indexFile = tempIndexPath();
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    git(["read-tree", "--empty"], { cwd: repo.top, env });
    if (entries.length > 0) {
      const info = entries.map((entry) => "100644 " + entry.blobSha + "\t" + entry.path).join("\n") + "\n";
      git(["update-index", "--index-info"], { cwd: repo.top, env, input: info });
    }
    return out(["write-tree"], { cwd: repo.top, env });
  } finally {
    removeTempIndex(indexFile);
  }
}

function thinEntry(task) {
  return {
    id: task.id,
    state: task.state,
    role: typeof task.role === "string" ? task.role : "",
    priority: Number.isFinite(task.priority) ? task.priority : 0,
    updatedAt: task.updatedAt || task.stateChangedAt || task.createdAt || "",
    effort: typeof task.effort === "string" ? task.effort : "",
  };
}

/**
 * The thin index written into the task tree: one row per card with the fields
 * list/ready need for filtering and ordering. It is rebuilt atomically with
 * every board write, so a failed CAS leaves the previous tree (and index) in
 * place and never leaves an index for a task set that did not land.
 */
export function buildThinIndex(tasks) {
  const entries = tasks.slice().sort((left, right) => String(left.id).localeCompare(String(right.id))).map(thinEntry);
  return { v: THIN_INDEX_VERSION, entries };
}

/**
 * Read and validate _index.json from the current task tree. Returns null when
 * the index is missing, unreadable, malformed or its id set does not match the
 * tree; callers then fall back to reading the card blobs.
 */
export function readThinIndex(repo) {
  const treeSha = refSha(repo);
  if (!treeSha) return null;
  const tree = readTree(repo, treeSha);
  const indexEntry = tree.find((entry) => entry.id === TASK_INDEX_PATH);
  if (!indexEntry) return null;
  const blob = git(["cat-file", "blob", treeSha + ":" + TASK_INDEX_PATH], { cwd: repo.top, allowFail: true });
  if (blob.status !== 0) return null;
  let parsed;
  try { parsed = JSON.parse(blob.stdout); } catch { return null; }
  if (!parsed || parsed.v !== THIN_INDEX_VERSION || !Array.isArray(parsed.entries)) return null;
  const names = tree.filter((entry) => entry.id !== TASK_INDEX_PATH).map((entry) => entry.id).sort();
  const entries = [];
  const seen = new Set();
  for (const entry of parsed.entries) {
    if (!entry || typeof entry.id !== "string" || seen.has(entry.id)) return null;
    if (!STATES.has(entry.state)) return null;
    if (typeof entry.role !== "string" || !Number.isFinite(entry.priority)) return null;
    if (typeof entry.updatedAt !== "string" || typeof entry.effort !== "string") return null;
    seen.add(entry.id);
    entries.push(entry);
  }
  const ids = entries.map((entry) => entry.id).sort();
  if (ids.length !== names.length) return null;
  for (let index = 0; index < ids.length; index += 1) if (ids[index] !== names[index]) return null;
  return { entries, byId: new Map(entries.map((entry) => [entry.id, entry])), treeSha, tree };
}

/** [{ id, value }] from the task tree. An absent ref is an empty board. */
export function listRaw(repo) {
  const sha = refSha(repo);
  if (!sha) return [];
  return readTreeTasks(repo, readTree(repo, sha));
}

/** One card by id: a single blob read, never the whole tree. */
export function readTask(repo, id) {
  const sha = refSha(repo);
  if (!sha) return null;
  const result = git(["cat-file", "blob", sha + ":" + id], { cwd: repo.top, allowFail: true });
  if (result.status !== 0) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

/** Full cards for a known list of ids, aligned with the input (null per miss). */
export function readTasksByIdsAligned(repo, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const sha = refSha(repo);
  if (!sha) return ids.map(() => null);
  const blobs = readBlobs(repo, ids.map((id) => sha + ":" + id));
  return blobs.map((text) => {
    if (text === null) return null;
    try { return JSON.parse(text); } catch { return null; }
  });
}

/** Full cards for a known list of ids, skipping misses. */
export function readTasksByIds(repo, ids) {
  return readTasksByIdsAligned(repo, ids).filter(Boolean);
}

/** Sort key shared by the index writer and readers: newest lane change first. */
export function taskSortTime(task) {
  const value = task && (task.stateChangedAt || task.updatedAt || task.createdAt);
  const time = Date.parse(value || "");
  return Number.isFinite(time) ? time : 0;
}

function flagsOf(task) {
  let flags = 0;
  if (task.superseded === true) flags |= FLAG.superseded;
  if (task.draft === true) flags |= FLAG.draft;
  if (Array.isArray(task.tags) && task.tags.includes("fix")) flags |= FLAG.fix;
  return flags;
}

function stageStateOf(task) {
  return isStaged(task) && typeof task.stageState === "string" ? task.stageState : null;
}

function stageRoleOf(task) {
  if (!isStaged(task)) return null;
  const stage = currentStage(task);
  return stage && typeof stage.role === "string" ? stage.role : null;
}

function claimedUntilOf(task) {
  if (!task.claimedUntil) return null;
  const time = Date.parse(task.claimedUntil);
  return Number.isFinite(time) ? time : null;
}

function buildEntry(id, task) {
  return [
    id,
    task.state,
    typeof task.role === "string" ? task.role : "",
    taskSortTime(task),
    typeof task.createdAt === "string" ? task.createdAt : "",
    flagsOf(task),
    Number.isFinite(task.priority) ? task.priority : 0,
    Array.isArray(task.after) && task.after.length > 0 ? [...task.after] : null,
    stageStateOf(task),
    claimedUntilOf(task),
    stageRoleOf(task),
  ];
}

/** Rows for the write path: every task already carries its immutable tree id. */
export function buildIndexEntries(tasks) {
  return tasks.map((task) => buildEntry(task.id, task));
}

/** Rows for a rebuild: the tree entry name wins over the blob's id field. */
function buildEntriesFromRows(rows) {
  return rows.map((row) => buildEntry(row.id, row.value));
}

function readIndexBlob(repo) {
  const sha = readRefSha(repo, TASKS_INDEX_REF);
  if (!sha) return null;
  const result = git(["cat-file", "blob", sha], { cwd: repo.top, allowFail: true });
  if (result.status !== 0) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

/** Delete the derived index (empty board / no tasks ref). */
function clearIndex(repo) {
  git(["update-ref", "-d", TASKS_INDEX_REF], { cwd: repo.top, allowFail: true });
}

/** Write the index blob; returns false when the ref cannot be updated. */
function writeIndex(repo, tasksSha, entries) {
  const blob = out(["hash-object", "-w", "--stdin"], {
    cwd: repo.top,
    input: JSON.stringify({ v: INDEX_VERSION, tasks: tasksSha, entries }),
  });
  return git(["update-ref", TASKS_INDEX_REF, blob], { cwd: repo.top, allowFail: true }).status === 0;
}

function validEntry(entry, treeNames) {
  if (!Array.isArray(entry) || entry.length !== ENTRY_LENGTH) return false;
  const [id, state, role, time, createdAt, flags, priority, after, stageState, claimedUntil, stageRole] = entry;
  if (typeof id !== "string" || id === "" || !treeNames.has(id)) return false;
  if (!STATES.has(state)) return false;
  if (typeof role !== "string") return false;
  if (!Number.isFinite(time) || typeof createdAt !== "string") return false;
  if (!Number.isInteger(flags) || flags < 0 || flags > 7) return false;
  if (!Number.isFinite(priority)) return false;
  if (after !== null && (!Array.isArray(after) || after.some((dep) => typeof dep !== "string"))) return false;
  if (stageState !== null && !STATES.has(stageState)) return false;
  if (claimedUntil !== null && !Number.isFinite(claimedUntil)) return false;
  if (stageRole !== null && typeof stageRole !== "string") return false;
  return true;
}

/** Validated entries, or null when the cache is corrupt/stale/duplicated. */
function validateEntries(entries, treeNames) {
  if (!Array.isArray(entries)) return null;
  const seen = new Set();
  for (const entry of entries) {
    if (!validEntry(entry, treeNames)) return null;
    if (seen.has(entry[ROW.id])) return null;
    seen.add(entry[ROW.id]);
  }
  return entries;
}

/**
 * Index rows for a read-only consumer. Never writes: a missing, stale or corrupt
 * index is rebuilt in memory for this call (the caller can surface `rebuilt`).
 */
export function readIndexForRead(repo) {
  const tasksSha = refSha(repo);
  if (!tasksSha) return { tasksSha: null, entries: [], rebuilt: false };
  const tree = readTree(repo, tasksSha);
  const treeNames = new Set(tree.map((entry) => entry.id));
  const cached = readIndexBlob(repo);
  if (cached && cached.v === INDEX_VERSION && cached.tasks === tasksSha) {
    const entries = validateEntries(cached.entries, treeNames);
    if (entries) return { tasksSha, entries, rebuilt: false };
  }
  const rows = readTreeTasks(repo, tree);
  return { tasksSha, entries: buildEntriesFromRows(rows), rebuilt: true };
}

/**
 * Explicit rebuild of the derived index (the `reindex` command). Writes the
 * index ref only; the task tree and the working tree are untouched.
 */
export function reindex(repo) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const tasksSha = refSha(repo);
    if (!tasksSha) {
      clearIndex(repo);
      return { ok: true, tasks: null, entries: 0 };
    }
    const tree = readTree(repo, tasksSha);
    const entries = buildEntriesFromRows(readTreeTasks(repo, tree));
    if (!writeIndex(repo, tasksSha, entries)) continue;
    if (refSha(repo) === tasksSha) return { ok: true, tasks: tasksSha, entries: entries.length };
  }
  return { ok: false, tasks: null, entries: 0 };
}

/** Newest stateChangedAt first; ids break ties so paging is deterministic. */
export function compareIndexRows(left, right) {
  if (left[ROW.time] !== right[ROW.time]) return right[ROW.time] - left[ROW.time];
  return String(left[ROW.id]).localeCompare(String(right[ROW.id]));
}

/**
 * Pure page computation over index rows: filter, sort newest-first, cut one
 * page. Superseded rows are hidden by default so page totals match counts.
 */
export function paginateIndexEntries(entries, { state = null, role = null, limit = DEFAULT_PAGE_LIMIT, cursor = 0, includeSuperseded = false } = {}) {
  let rows = entries;
  if (!includeSuperseded) rows = rows.filter((entry) => (entry[ROW.flags] & FLAG.superseded) === 0);
  if (state) rows = rows.filter((entry) => entry[ROW.state] === state);
  if (role) rows = rows.filter((entry) => entry[ROW.role] === role);
  rows = rows.slice().sort(compareIndexRows);
  const total = rows.length;
  const start = Math.min(Math.max(0, cursor), total);
  const page = rows.slice(start, start + limit);
  const next = start + page.length;
  return { page, total, cursor: next, hasMore: next < total };
}

/** Page payload with cards; index/card id mismatches are counted as skipped. */
export function pageFromEntries(repo, entries, options) {
  const page = paginateIndexEntries(entries, options);
  const ids = page.page.map((entry) => entry[ROW.id]);
  const cards = readTasksByIdsAligned(repo, ids);
  const items = [];
  let skipped = 0;
  for (let index = 0; index < ids.length; index += 1) {
    const card = cards[index];
    if (!card || card.id !== ids[index]) { skipped += 1; continue; }
    items.push(card);
  }
  return { items, total: page.total, cursor: page.cursor, hasMore: page.hasMore, skipped };
}

/**
 * Ready rows computed from the index only: dependencies, draft/superseded/fix
 * flags, stage readiness and the reclaim rule, then the queue order.
 */
export function readyEntries(entries, { modeFree = true, now = Date.now() } = {}) {
  const stateById = new Map(entries.map((entry) => [entry[ROW.id], entry[ROW.state]]));
  const rows = [];
  for (const entry of entries) {
    const flags = entry[ROW.flags];
    if ((flags & (FLAG.superseded | FLAG.draft)) !== 0) continue;
    const state = entry[ROW.state];
    const claimedUntil = entry[ROW.claimedUntil];
    const reclaimable = state === "claimed" && claimedUntil !== null && claimedUntil <= now;
    if (state !== "pending" && !reclaimable) continue;
    const after = entry[ROW.after];
    if (after && after.some((dep) => stateById.get(dep) !== "done")) continue;
    const stageState = entry[ROW.stageState];
    if (stageState !== null && !(stageState === "pending" || (stageState === "claimed" && reclaimable))) continue;
    if (!modeFree && (flags & FLAG.fix) === 0) continue;
    rows.push({
      id: entry[ROW.id],
      role: entry[ROW.stageRole] ?? entry[ROW.role],
      priority: entry[ROW.priority],
      createdAt: entry[ROW.createdAt],
    });
  }
  rows.sort((left, right) => order({ priority: left.priority, createdAt: left.createdAt }, { priority: right.priority, createdAt: right.createdAt }));
  return rows;
}

/**
 * Counts over index rows. Superseded tasks are counted separately and never
 * inside byState/byRole; `live` is the non-superseded total so a paginated
 * list (which hides superseded rows too) has a matching total.
 */
export function summarizeEntries(entries) {
  const byState = {};
  const byRole = {};
  let superseded = 0;
  let oldest = null;
  for (const entry of entries) {
    if ((entry[ROW.flags] & FLAG.superseded) !== 0) { superseded += 1; continue; }
    byState[entry[ROW.state]] = (byState[entry[ROW.state]] || 0) + 1;
    byRole[entry[ROW.role]] = (byRole[entry[ROW.role]] || 0) + 1;
    if (entry[ROW.state] === "pending" && (oldest === null || String(entry[ROW.createdAt]) < String(oldest.createdAt))) {
      oldest = { id: entry[ROW.id], createdAt: String(entry[ROW.createdAt]) };
    }
  }
  return { total: entries.length, live: entries.length - superseded, byState, byRole, superseded, oldestPending: oldest };
}

/** Whole-board summary (index-backed, read-only). */
export function summarizeIndex(repo) {
  return summarizeEntries(readIndexForRead(repo).entries);
}

/** GIT_INDEX_FILE temp files never live in the repository. Old releases wrote
 * `index-tasks-*` into .hive/, so a killed process leaked binary Git index files
 * there; startup cleanup removes stale ones (older than 10 minutes and a dead pid).
 */
export const TEMP_INDEX_PREFIX = "hive-tasks-index-";
const LEGACY_INDEX_PREFIX = "index-tasks-";
const STALE_TEMP_INDEX_MS = 10 * 60 * 1000;
const activeTempIndexes = new Set();
let exitCleanupInstalled = false;

function installExitCleanup() {
  if (exitCleanupInstalled) return;
  exitCleanupInstalled = true;
  // Best effort for a normal exit path; killed processes are covered by the
  // startup sweep. `finally` in write() handles every thrown error.
  process.once("exit", () => {
    for (const file of activeTempIndexes) {
      try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
    }
  });
}

function tempIndexPath() {
  installExitCleanup();
  const file = path.join(os.tmpdir(), TEMP_INDEX_PREFIX + process.pid + "-" + crypto.randomBytes(6).toString("hex"));
  activeTempIndexes.add(file);
  return file;
}

function removeTempIndex(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* already gone */ }
  activeTempIndexes.delete(file);
}

function indexFilePid(name) {
  for (const prefix of [LEGACY_INDEX_PREFIX, TEMP_INDEX_PREFIX]) {
    if (!name.startsWith(prefix)) continue;
    const match = /^(\d+)(?:-|$)/.exec(name.slice(prefix.length));
    return match ? Number(match[1]) : null;
  }
  return null;
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === "EPERM");
  }
}

/**
 * Remove temp Git index files left behind by killed processes. A file is stale
 * only when it is older than ten minutes and its embedded pid is no longer alive;
 * fresh files and live writers are kept. Scans the repository state dir (legacy
 * `index-tasks-*` names) and os.tmpdir() (current `hive-tasks-index-*`).
 */
export function cleanupStaleTempIndexes(repo, { now = Date.now(), isAlive = processAlive } = {}) {
  const dirs = [];
  if (repo && repo.stateDir) dirs.push(repo.stateDir);
  dirs.push(os.tmpdir());
  const seen = new Set();
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!name.startsWith(LEGACY_INDEX_PREFIX) && !name.startsWith(TEMP_INDEX_PREFIX)) continue;
      const file = path.join(dir, name);
      let stat;
      try { stat = fs.statSync(file); } catch { continue; }
      if (!stat.isFile()) continue;
      if (now - stat.mtimeMs <= STALE_TEMP_INDEX_MS) continue;
      const pid = indexFilePid(name);
      if (pid !== null && isAlive(pid)) continue;
      try { fs.rmSync(file, { force: true }); } catch { /* best effort */ }
    }
  }
}

function hashBlob(repo, value) {
  return out(["hash-object", "-w", "--stdin"], { cwd: repo.top, input: JSON.stringify(value) });
}

/**
 * Replace the whole board with the given tasks, compare-and-swap on the ref.
 * The lightweight index is refreshed after the task ref moves (cache only; a
 * failure to write it never fails the task write). Returns false when the ref
 * moved underneath us (caller retries).
 */
function write(repo, tasks, expectedSha) {
  // The temp index goes to the system temp dir, not the repository: a killed
  // process must never leave a binary Git index inside .hive/.
  const indexFile = tempIndexPath();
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
    const indexBlob = hashBlob(repo, buildThinIndex(tasks));
    git(["update-index", "--add", "--cacheinfo", "100644," + indexBlob + "," + TASK_INDEX_PATH], { cwd: repo.top, env });
    const tree = out(["write-tree"], { cwd: repo.top, env });
    const update = git(["update-ref", TASKS_REF, tree, expectedSha || "0".repeat(tree.length)], {
      cwd: repo.top,
      allowFail: true,
    });
    if (update.status !== 0) return false;
    writeIndex(repo, tree, buildIndexEntries(tasks));
    return true;
  } finally {
    removeTempIndex(indexFile);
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

/**
 * Backwards-compatible page reader (read-only; rebuilds in memory when needed).
 */
export function readTaskPage(repo, options = {}) {
  return pageFromEntries(repo, readIndexForRead(repo).entries, options);
}
