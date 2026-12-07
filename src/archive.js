import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { git, out } from "./git.js";
import { buildTreeFromEntries, listRaw, mutate, readTasksTree, taskSortTime } from "./store.js";

export const ARCHIVE_PREFIX = "refs/hive/v1/archive/";
export const ARCHIVE_INDEX_REF = "refs/hive/v1/archive-index";
export const ARCHIVE_INDEX_VERSION = 1;
export const EVENTS_PATH = "events.jsonl.gz";
export const EVENTS_FILE = "events.jsonl";
/** Keep the newest 4 MiB of .hive/events.jsonl by default. */
export const DEFAULT_KEEP_EVENTS_BYTES = 4 * 1024 * 1024;

const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Strict ISO-8601 instant for gc --before: full date and time, an explicit UTC
 * designator or offset, and real calendar components (2026-02-30 is rejected).
 */
export function parseBefore(input) {
  const text = input === undefined || input === null ? "" : String(input).trim();
  if (text === "") throw new Error("--before needs an ISO-8601 timestamp");
  const match = ISO_INSTANT.exec(text);
  if (!match) {
    throw new Error("invalid --before time: " + JSON.stringify(text) + " (expected ISO-8601, e.g. 2026-12-01T00:00:00Z)");
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) throw new Error("invalid --before time: " + JSON.stringify(text) + " (not a real instant)");
  const offsetMinutes = match[8] === "Z" ? 0 : (match[9] === "-" ? -1 : 1) * (Number(match[10]) * 60 + Number(match[11]));
  const wall = new Date(ms + offsetMinutes * 60000).toISOString().slice(0, 19);
  const expected = [
    match[1], "-", match[2], "-", match[3], "T", match[4], ":", match[5], ":", match[6] || "00",
  ].join("");
  if (wall !== expected) throw new Error("invalid --before time: " + JSON.stringify(text) + " (not a real calendar date)");
  return new Date(ms);
}

/** --keep-events-mb: a non-negative number of MiB; returns bytes. */
export function parseKeepEventsBytes(input) {
  if (input === undefined || input === null) return DEFAULT_KEEP_EVENTS_BYTES;
  const text = String(input).trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) throw new Error("--keep-events-mb needs a non-negative number of MiB");
  const mib = Number(text);
  if (!Number.isFinite(mib) || mib < 0) throw new Error("--keep-events-mb needs a non-negative number of MiB");
  return Math.floor(mib * 1024 * 1024);
}

function refExists(repo, ref) {
  return git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true }).status === 0;
}

function deleteRef(repo, ref) {
  git(["update-ref", "-d", ref], { cwd: repo.top, allowFail: true });
}

function uniqueArchiveRef(repo, now) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  let counter = 1;
  let ref = ARCHIVE_PREFIX + stamp;
  while (refExists(repo, ref)) ref = ARCHIVE_PREFIX + stamp + "-" + counter++;
  return ref;
}

/** Archive index: { v, batches: [...], tasks: { id: { ref, path } } }. */
export function readArchiveIndex(repo) {
  const empty = { v: ARCHIVE_INDEX_VERSION, batches: [], tasks: {} };
  const sha = git(["rev-parse", "--verify", "--quiet", ARCHIVE_INDEX_REF], { cwd: repo.top, allowFail: true });
  if (sha.status !== 0) return empty;
  const blob = git(["cat-file", "blob", sha.stdout.trim()], { cwd: repo.top, allowFail: true });
  if (blob.status !== 0) return empty;
  let parsed;
  try { parsed = JSON.parse(blob.stdout); } catch { return empty; }
  if (!parsed || parsed.v !== ARCHIVE_INDEX_VERSION || !Array.isArray(parsed.batches) || typeof parsed.tasks !== "object" || parsed.tasks === null) return empty;
  return parsed;
}

function writeArchiveIndex(repo, value) {
  const text = JSON.stringify(value, null, 2);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const current = git(["rev-parse", "--verify", "--quiet", ARCHIVE_INDEX_REF], { cwd: repo.top, allowFail: true });
    const expected = current.status === 0 ? current.stdout.trim() : "0".repeat(40);
    const blob = out(["hash-object", "-w", "--stdin"], { cwd: repo.top, input: text });
    const update = git(["update-ref", ARCHIVE_INDEX_REF, blob, expected], { cwd: repo.top, allowFail: true });
    if (update.status === 0) return true;
  }
  return false;
}

/** Terminal lane: done, failed, or the superseded flag (the task leaves dispatch). */
function isTerminal(task) {
  return task.state === "done" || task.state === "failed" || task.superseded === true;
}

/** Ids referenced by another task's after list (or reviewOf). */
function referencedIds(tasks) {
  const referenced = new Set();
  for (const task of tasks) {
    for (const dep of Array.isArray(task.after) ? task.after : []) referenced.add(dep);
    if (task.reviewOf) referenced.add(task.reviewOf);
  }
  return referenced;
}

/**
 * Archivable tasks: terminal, older than --before, and referenced by no task
 * that stays on the board. Eliminating protected tasks can protect the tasks
 * they depend on, so the candidate set is shrunk to a fixpoint.
 */
export function selectArchivable(tasks, beforeMs) {
  let candidates = tasks.filter((task) => isTerminal(task) && taskSortTime(task) < beforeMs);
  for (let guard = 0; guard < 100 && candidates.length > 0; guard += 1) {
    const candidateIds = new Set(candidates.map((task) => task.id));
    const remaining = tasks.filter((task) => !candidateIds.has(task.id));
    const referenced = referencedIds(remaining);
    const next = candidates.filter((task) => !referenced.has(task.id));
    if (next.length === candidates.length) break;
    candidates = next;
  }
  return candidates;
}

function eventsFile(repo) {
  return path.join(repo.stateDir, EVENTS_FILE);
}

/** Plan the event-log rotation without touching the file. */
function planEvents(repo, keepBytes) {
  const file = eventsFile(repo);
  let buffer;
  let mode = 0o644;
  try {
    buffer = fs.readFileSync(file);
    mode = fs.statSync(file).mode & 0o7777;
  } catch {
    return { file, oldLen: 0, oldBuffer: null, tail: null, compressed: null, mode };
  }
  if (buffer.length === 0 || buffer.length <= keepBytes) {
    return { file, oldLen: 0, oldBuffer: null, tail: null, compressed: null, mode };
  }
  let cut = Math.max(0, buffer.length - keepBytes);
  const newline = buffer.indexOf(0x0a, cut);
  cut = newline === -1 ? buffer.length : newline + 1;
  if (cut <= 0) return { file, oldLen: 0, oldBuffer: null, tail: null, compressed: null, mode };
  const oldBuffer = buffer.subarray(0, cut);
  return { file, oldLen: cut, oldBuffer, tail: buffer.subarray(cut), compressed: zlib.gzipSync(oldBuffer), mode };
}

/** Atomic rewrite of the retained event tail (temp file in the same directory). */
function writeEventsAtomic(repo, tail, mode) {
  fs.mkdirSync(repo.stateDir, { recursive: true });
  const temp = path.join(repo.stateDir, "." + EVENTS_FILE + ".tmp-" + process.pid + "-" + crypto.randomBytes(4).toString("hex"));
  try {
    fs.writeFileSync(temp, tail, { mode });
    try { fs.chmodSync(temp, mode); } catch { /* best effort */ }
    fs.renameSync(temp, eventsFile(repo));
  } finally {
    try { fs.rmSync(temp, { force: true }); } catch { /* already gone */ }
  }
}

class ClaimedError extends Error {
  constructor(ids) {
    super("claimed tasks: " + ids.join(", "));
    this.ids = ids;
  }
}

class StaleError extends Error {}

/**
 * Delete the refs a settled task no longer needs: its run record and expired
 * lease/board announcements. Failures are recorded and never abort the archive.
 */
function cleanupTaskRefs(repo, ids, { now = Date.now() } = {}) {
  const archived = new Set(ids);
  const warnings = [];
  let removedRunRefs = 0;
  const blobJson = (ref) => {
    const result = git(["cat-file", "blob", ref], { cwd: repo.top, allowFail: true });
    if (result.status !== 0) return null;
    try { return JSON.parse(result.stdout); } catch { return null; }
  };
  for (const id of ids) {
    const ref = "refs/hive/v1/runs/" + id;
    const exists = git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true });
    if (exists.status !== 0) continue;
    const deleted = git(["update-ref", "-d", ref], { cwd: repo.top, allowFail: true });
    if (deleted.status === 0) removedRunRefs += 1;
    else warnings.push("could not delete " + ref + ": " + String(deleted.stderr || "").trim());
  }
  const listed = git(["for-each-ref", "refs/hive/v1/lease", "refs/hive/v1/board", "--format=%(refname)"], { cwd: repo.top, allowFail: true });
  if (listed.status === 0) {
    for (const ref of String(listed.stdout || "").split("\n").filter(Boolean)) {
      const segments = ref.split("/");
      const task = blobJson(ref);
      const taskId = task && typeof task.task === "string" ? task.task : null;
      const matchesTask = (taskId !== null && archived.has(taskId)) || ids.some((id) => segments.includes(id));
      if (!matchesTask) continue;
      // Lease announcements expire; board presence rows carry no expiry and are
      // stale once the task left the board, so both are removed for archived ids.
      if (task && typeof task.expiresAt === "string") {
        const expiresAt = Date.parse(task.expiresAt);
        if (Number.isFinite(expiresAt) && expiresAt > now) continue;
      }
      const deleted = git(["update-ref", "-d", ref], { cwd: repo.top, allowFail: true });
      if (deleted.status !== 0) warnings.push("could not delete " + ref + ": " + String(deleted.stderr || "").trim());
    }
  } else {
    warnings.push("could not list lease/board refs: " + String(listed.stderr || "").trim());
  }
  return { removedRunRefs, warnings };
}

/** Pack loose refs; a failure is reported as a warning and never aborts gc. */
function packRefs(repo) {
  const result = git(["pack-refs", "--all", "--prune"], { cwd: repo.top, allowFail: true });
  if (result.status === 0) return { ok: true, warnings: [] };
  return { ok: false, warnings: ["git pack-refs --all --prune failed: " + String(result.stderr || "").trim()] };
}

/**
 * Archive terminal tasks and rotate the event log.
 *
 * Returns { ok: true, archivedTasks, archivedEventsBytes, keptTasks, batch } or
 * { ok: false, code: "claimed", claimed } when a claimed task exists. The task
 * ref is the only source of truth; archive refs are write-once batches.
 */
export function gcArchive(repo, { before, keepEventsBytes = DEFAULT_KEEP_EVENTS_BYTES, now = Date.now() } = {}) {
  if (!(before instanceof Date) || !Number.isFinite(before.getTime())) throw new Error("gc needs a valid --before time");
  if (!Number.isFinite(keepEventsBytes) || keepEventsBytes < 0) throw new Error("gc needs a non-negative --keep-events-bytes");
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const board = listRaw(repo).map((entry) => entry.value);
    const claimed = board.filter((task) => task.state === "claimed").map((task) => task.id);
    if (claimed.length > 0) return { ok: false, code: "claimed", claimed };
    const candidates = selectArchivable(board, before.getTime());
    const planned = planEvents(repo, keepEventsBytes);
    if (candidates.length === 0 && planned.oldLen === 0) {
      return { ok: true, archivedTasks: 0, archivedEventsBytes: 0, keptTasks: board.length, removedRunRefs: 0, packedRefs: false, warnings: [], batch: null };
    }

    const treeRows = new Map(readTasksTree(repo).map((entry) => [entry.id, entry.blobSha]));
    const entries = [];
    for (const task of candidates) {
      const blobSha = treeRows.get(task.id);
      if (!blobSha) throw new Error("task " + task.id + " is not in the task tree");
      entries.push({ path: task.id, blobSha });
    }
    if (planned.oldLen > 0) {
      const eventsSha = out(["hash-object", "-w", "--stdin"], { cwd: repo.top, input: planned.compressed });
      entries.push({ path: EVENTS_PATH, blobSha: eventsSha });
    }
    const tree = buildTreeFromEntries(repo, entries);
    const ref = uniqueArchiveRef(repo, Date.now());
    git(["update-ref", ref, tree], { cwd: repo.top });

    const ids = new Set(candidates.map((task) => task.id));
    let result;
    try {
      result = mutate(repo, (current) => {
        const claimedNow = current.filter((task) => task.state === "claimed").map((task) => task.id);
        if (claimedNow.length > 0) throw new ClaimedError(claimedNow);
        const eligible = new Set(selectArchivable(current, before.getTime()).map((task) => task.id));
        for (const id of ids) if (!eligible.has(id)) throw new StaleError("board changed");
        return current.filter((task) => !ids.has(task.id));
      });
    } catch (error) {
      deleteRef(repo, ref);
      if (error instanceof ClaimedError) return { ok: false, code: "claimed", claimed: error.ids };
      if (error instanceof StaleError) continue;
      throw error;
    }
    if (!result.ok) {
      deleteRef(repo, ref);
      continue;
    }

    if (planned.oldLen > 0) writeEventsAtomic(repo, planned.tail, planned.mode);
    const batch = {
      ref,
      tree,
      archivedAt: new Date(now).toISOString(),
      tasks: candidates.length,
      eventsPath: planned.oldLen > 0 ? EVENTS_PATH : null,
      eventsBytes: planned.oldLen > 0 ? planned.compressed.length : 0,
      eventsOriginalBytes: planned.oldLen,
    };
    const index = readArchiveIndex(repo);
    index.batches.push(batch);
    for (const task of candidates) index.tasks[task.id] = { ref, path: task.id };
    if (!writeArchiveIndex(repo, index)) throw new Error("could not write " + ARCHIVE_INDEX_REF);
    // Git-native cleanup after the batch is durable: drop run/announcement refs for
    // the archived ids, then pack loose refs. Neither step may fail the archive.
    const cleaned = cleanupTaskRefs(repo, candidates.map((task) => task.id), { now });
    const packed = packRefs(repo);
    return {
      ok: true,
      archivedTasks: candidates.length,
      archivedEventsBytes: planned.oldLen,
      keptTasks: result.tasks.length,
      removedRunRefs: cleaned.removedRunRefs,
      packedRefs: packed.ok,
      warnings: [...cleaned.warnings, ...packed.warnings],
      batch,
    };
  }
  return { ok: false, code: "contention" };
}

/** Batches from the index, plus any archive ref the index has not recorded yet. */
export function listArchiveBatches(repo) {
  const index = readArchiveIndex(repo);
  const batches = Array.isArray(index.batches) ? index.batches.slice() : [];
  const known = new Set(batches.map((batch) => batch && batch.ref).filter(Boolean));
  const refs = git(["for-each-ref", ARCHIVE_PREFIX, "--format=%(refname) %(objectname)"], { cwd: repo.top, allowFail: true });
  if (refs.status === 0) {
    const rows = String(refs.stdout || "").split("\n").filter(Boolean).map((line) => line.split(" "));
    for (const [ref, tree] of rows) {
      if (!ref || known.has(ref)) continue;
      const names = git(["ls-tree", "--name-only", ref], { cwd: repo.top, allowFail: true });
      const files = names.status === 0 ? String(names.stdout || "").split("\n").filter(Boolean) : [];
      batches.push({
        ref,
        tree,
        archivedAt: null,
        tasks: files.filter((name) => name !== EVENTS_PATH).length,
        eventsPath: files.includes(EVENTS_PATH) ? EVENTS_PATH : null,
        eventsBytes: 0,
        eventsOriginalBytes: 0,
        indexed: false,
      });
    }
  }
  return batches;
}
