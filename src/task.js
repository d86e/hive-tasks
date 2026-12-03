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

export function create({ title, goal, role, scope, after, priority, createdBy }) {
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
    verdict: null,
    reason: null,
    createdBy: createdBy || "unknown",
    createdAt: time,
    updatedAt: time,
  };
}

/** A task is ready when it is pending, unlocked by mode, and its deps are done. */
export function isReady(task, byId, { modeFree = true } = {}) {
  if (task.state !== "pending") return false;
  if (!modeFree) return false;
  return (task.after || []).every((id) => byId.get(id) && byId.get(id).state === "done");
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
