import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git, out } from "./git.js";

export const TASKS_REF = "refs/hive/v1/tasks";

export function refSha(repo) {
  const result = git(["rev-parse", "--verify", "--quiet", TASKS_REF], { cwd: repo.top, allowFail: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** [{ id, value }] from the task tree. An absent ref is an empty board. */
export function listRaw(repo) {
  const sha = refSha(repo);
  if (!sha) return [];
  const raw = git(["ls-tree", sha], { cwd: repo.top }).stdout.trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => {
    const tab = line.indexOf("\t");
    const meta = line.slice(0, tab).split(/\s+/);
    const id = line.slice(tab + 1);
    const blob = git(["cat-file", "blob", meta[2]], { cwd: repo.top, allowFail: true }).stdout;
    let value = null;
    try { value = JSON.parse(blob); } catch { value = null; }
    return { id, value };
  }).filter((entry) => entry.value);
}

function hashBlob(repo, value) {
  return out(["hash-object", "-w", "--stdin"], { cwd: repo.top, input: JSON.stringify(value) });
}

/**
 * Replace the whole board with the given tasks, compare-and-swap on the ref.
 * Returns false when the ref moved underneath us (caller retries).
 */
function write(repo, tasks, expectedSha) {
  const indexFile = path.join(repo.stateDir, "index-tasks-" + process.pid + "-" + crypto.randomBytes(4).toString("hex"));
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    fs.mkdirSync(repo.stateDir, { recursive: true });
    if (expectedSha) git(["read-tree", expectedSha], { cwd: repo.top, env });
    else git(["read-tree", "--empty"], { cwd: repo.top, env });

    const keep = new Set(tasks.map((task) => task.id));
    for (const entry of listRaw(repo)) {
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
    return update.status === 0;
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

export function readTask(repo, id) {
  const found = listRaw(repo).find((entry) => entry.id === id);
  return found ? found.value : null;
}
