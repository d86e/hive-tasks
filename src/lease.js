import { git, out } from "./git.js";

export const NS = "refs/hive/v1";
export const KEY_LEAF = "__key__";
export const MODE_REF = NS + "/mode";
export const VERDICT_NOTES = "hive/verdict";

function encodeSegment(segment) {
  let value = encodeURIComponent(segment);
  if (value.startsWith(".")) value = "%2E" + value.slice(1);
  if (/\.lock$/i.test(segment)) value = value.replace(/\.lock$/i, "%2Elock");
  return value;
}

export function toKey(path) {
  const parts = String(path).trim().split("/").filter((part) => part && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) throw new Error("invalid path: " + path);
  return parts.map(encodeSegment).join("/");
}

/**
 * The lease key for one path, or null when the path is unusable as a key.
 * Legacy cards can still carry a scope that only became invalid later (".", "..",
 * "a/../b"); announcements are advisory metadata, so those entries are skipped
 * instead of throwing after the claim that already persisted the card.
 */
export function keyOrNull(path) {
  try {
    return toKey(path);
  } catch {
    return null;
  }
}

export function leaseRef(key) {
  return NS + "/lease/" + key + "/" + KEY_LEAF;
}

export function parseTtl(input) {
  if (!input) return 5 * 60 * 1000;
  const match = String(input).match(/^(\d+)([smh])?$/);
  if (!match) throw new Error("invalid ttl: " + input);
  return Number(match[1]) * ({ s: 1000, m: 60000, h: 3600000 }[match[2]] || 1000);
}

function readBlob(repo, ref) {
  const rev = git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true });
  if (rev.status !== 0) return null;
  try { return JSON.parse(out(["cat-file", "blob", rev.stdout.trim()], { cwd: repo.top })); } catch { return null; }
}

export function readMode(repo) {
  return (readBlob(repo, MODE_REF) || { mode: "free" }).mode;
}

/** One consistent observation of a lease ref: its sha and parsed blob. */
function readEntry(repo, ref) {
  const rev = git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true });
  if (rev.status !== 0) return { sha: null, value: null };
  const sha = rev.stdout.trim();
  try {
    return { sha, value: JSON.parse(out(["cat-file", "blob", sha], { cwd: repo.top })) };
  } catch {
    return { sha, value: null };
  }
}

/** Write one announcement with no compare-and-swap: the last announcer wins. */
function replaceAnnouncement(repo, ref, value) {
  const blob = out(["hash-object", "-w", "--stdin"], { cwd: repo.top, input: JSON.stringify(value) });
  return git(["update-ref", ref, blob], { cwd: repo.top, allowFail: true }).status === 0;
}

/**
 * Announce every scope path. Announcements never fail and never block a claim.
 *
 * The consensus layer is a shared announcement board: the latest announcer per
 * key wins, and a live announcement by another agent is reported as an overlap
 * (information) instead of refusing the card. merge-on-commit reconciles two
 * agents writing the same file at commit time.
 *
 * Returns { granted: true, keys, overlaps: [{ key, agent, task, expiresAt }] }.
 */
export function claimLeases(repo, { paths, agent, ttlMs, taskId }) {
  const keys = [];
  for (const path of paths) {
    const key = keyOrNull(path);
    if (key !== null && !keys.includes(key)) keys.push(key);
  }
  if (keys.length === 0) return { granted: true, keys, overlaps: [] };

  let overlaps = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    const now = Date.now();
    const entries = new Map();
    overlaps = [];
    for (const key of keys) {
      const entry = readEntry(repo, leaseRef(key));
      entries.set(key, entry);
      const current = entry.value;
      if (
        current &&
        Date.parse(current.expiresAt) > now &&
        (current.agent !== agent || (current.task || "") !== (taskId || ""))
      ) {
        overlaps.push({ key, agent: current.agent, task: current.task || "", expiresAt: current.expiresAt });
      }
    }

    const lines = ["start"];
    for (const key of keys) {
      const entry = entries.get(key);
      const value = {
        v: 1,
        agent,
        task: taskId || "",
        key,
        startedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + ttlMs).toISOString(),
      };
      const blob = out(["hash-object", "-w", "--stdin"], { cwd: repo.top, input: JSON.stringify(value) });
      lines.push("update " + leaseRef(key) + " " + blob + " " + (entry.sha || "0".repeat(blob.length)));
    }
    lines.push("prepare", "commit");
    const result = git(["update-ref", "--stdin"], { cwd: repo.top, input: lines.join("\n") + "\n", allowFail: true });
    if (result.status === 0) return { granted: true, keys, overlaps };
  }

  // Announcements are advisory: after repeated contention the last write wins
  // instead of turning an announcement into a failure.
  const now = Date.now();
  for (const key of keys) {
    replaceAnnouncement(repo, leaseRef(key), {
      v: 1,
      agent,
      task: taskId || "",
      key,
      startedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    });
  }
  return { granted: true, keys, overlaps };
}

/** Every announcement currently on the board: [{ key, value }]. */
export function listLeases(repo) {
  const raw = git(["for-each-ref", "refs/hive/v1/lease", "--format=%(refname)"], { cwd: repo.top }).stdout.trim();
  if (!raw) return [];
  const prefix = NS + "/lease/";
  return raw
    .split("\n")
    .filter((ref) => ref.endsWith("/" + KEY_LEAF))
    .map((ref) => ({ key: ref.slice(prefix.length, -(KEY_LEAF.length + 1)), value: readBlob(repo, ref) }))
    .filter((entry) => entry.value);
}

export function releaseLeases(repo, { paths, agent }) {
  const released = [];
  for (const key of paths.map(keyOrNull)) {
    if (key === null) continue;
    const ref = leaseRef(key);
    const current = readBlob(repo, ref);
    if (!current || current.agent !== agent) continue;
    const sha = out(["rev-parse", ref], { cwd: repo.top });
    if (git(["update-ref", "-d", ref, sha], { cwd: repo.top, allowFail: true }).status === 0) released.push(key);
  }
  return released;
}

export function addVerdict(repo, { sha, result, note }) {
  const target = sha ? out(["rev-parse", sha], { cwd: repo.top }) : out(["rev-parse", "HEAD"], { cwd: repo.top });
  const text = result + (note ? ": " + note : "");
  git(["notes", "--ref=" + VERDICT_NOTES, "add", "-f", "-m", text, target], { cwd: repo.top });
  return { sha: target, text };
}
