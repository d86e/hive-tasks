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

/** Claim every scope path or none of them. An expired lease is taken over. */
export function claimLeases(repo, { paths, agent, ttlMs, taskId }) {
  const keys = paths.map(toKey);
  if (keys.length === 0) return { granted: true, denied: [] };

  const now = Date.now();
  const lines = ["start"];
  const denied = [];

  for (const key of keys) {
    const ref = leaseRef(key);
    const current = readBlob(repo, ref);
    if (current && current.agent !== agent && Date.parse(current.expiresAt) > now) {
      denied.push({ key, agent: current.agent, expiresAt: current.expiresAt });
      continue;
    }
    const value = {
      v: 1,
      agent,
      task: taskId || "",
      key,
      startedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    };
    const blob = out(["hash-object", "-w", "--stdin"], { cwd: repo.top, input: JSON.stringify(value) });
    const currentSha = git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true }).stdout.trim();
    lines.push("update " + ref + " " + blob + " " + (currentSha || "0".repeat(blob.length)));
  }

  if (denied.length > 0) return { granted: false, denied };

  lines.push("prepare", "commit");
  const result = git(["update-ref", "--stdin"], { cwd: repo.top, input: lines.join("\n") + "\n", allowFail: true });
  return { granted: result.status === 0, denied: [], stderr: (result.stderr || "").trim() };
}

export function releaseLeases(repo, { paths, agent }) {
  const released = [];
  for (const key of paths.map(toKey)) {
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
