import crypto from "node:crypto";

export const STATES = ["pending", "claimed", "done", "failed", "blocked"];
export const ROLES = ["coder", "tester", "reviewer", "researcher", "planner", "worker"];

export function slug(title) {
  const base = String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return base || "task";
}

export function newId(title) {
  return slug(title) + "-" + crypto.randomBytes(2).toString("hex");
}

export function now() {
  return new Date().toISOString();
}

export function create({ title, goal, role, scope, after, priority, createdBy, tags, acceptance, reviewOf }) {
  if (!title || !title.trim()) throw new Error("title is required");
  const time = now();
  return {
    v: 1,
    id: newId(title),
    title: title.trim(),
    goal: goal || "",
    role: role || "worker",
    scope: scope || [],
    after: after || [],
    state: "pending",
    owner: null,
    attempt: 0,
    priority: Number.isFinite(priority) ? priority : 0,
    tags: tags || [],
    acceptance: acceptance || "",
    claimedUntil: null,
    resultCommit: null,
    verdict: null,
    reason: null,
    reviewOf: reviewOf || null,
    createdBy: createdBy || "unknown",
    createdAt: time,
    updatedAt: time,
  };
}

/** A claimed card whose claim expired can be taken over by the next agent. */
export function isReclaimable(task, now = Date.now()) {
  if (task.state !== "claimed") return false;
  if (!task.claimedUntil) return false;
  return Date.parse(task.claimedUntil) <= now;
}

function depsDone(task, byId) {
  return (task.after || []).every((id) => byId.get(id) && byId.get(id).state === "done");
}

/**
 * Ready = pending (or a reclaimable claim), dependencies done, and allowed by mode:
 * in freeze only tags include "fix", because the fix itself must be able to run.
 */
export function isReady(task, byId, { modeFree = true, now = Date.now() } = {}) {
  const claimable = task.state === "pending" || isReclaimable(task, now);
  if (!claimable) return false;
  if (!depsDone(task, byId)) return false;
  if (modeFree) return true;
  return Array.isArray(task.tags) && task.tags.includes("fix");
}

/** Queue order: higher priority first, then oldest first. */
export function order(a, b) {
  if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);
  return a.createdAt < b.createdAt ? -1 : 1;
}

export function transition(task, next, patch = {}) {
  if (!STATES.includes(next)) throw new Error("unknown state: " + next);
  return { ...task, ...patch, state: next, updatedAt: now() };
}

/**
 * Every stored state can be reopened back to pending, so no card is a one-way
 * door. The old attempt is kept and counted up: the next claim is a new try.
 */
export function reopenPatch(task, reason = "reopened") {
  return {
    owner: null,
    claimedUntil: null,
    resultCommit: null,
    verdict: null,
    attempt: (task.attempt || 0) + 1,
    reason,
  };
}
