import crypto from "node:crypto";
import { initialStageFields, isStageReady } from "./stage.js";

export const STATES = ["pending", "claimed", "done", "failed"];
export const ROLES = ["coder", "tester", "reviewer", "researcher", "planner", "worker"];
/** Optional reasoning-effort hint; it is routing metadata only, never dispatch. */
export const EFFORT_LEVELS = ["none", "off", "low", "medium", "high", "max"];

/** "" / null keep the field absent; an invalid level is a usage error. */
export function normalizeEffort(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (text === "") return null;
  if (!EFFORT_LEVELS.includes(text)) throw new Error("effort must be one of none, off, low, medium, high, max");
  return text;
}

/** Optional model id; "" / null keep the field absent. */
export function normalizeModel(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (text === "") return null;
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new Error("model must be a non-empty string without control characters");
  return text;
}

/**
 * Reject a scope entry that cannot become a lease key: a path whose segments are
 * all empty ("", ".", "/") or that walks up ("../x"). add and edit validate it
 * up front; before this check such a card was accepted and only failed at claim
 * time, which left a claim nobody could release.
 */
export function assertScopePath(path) {
  const parts = String(path).trim().split("/").filter((part) => part && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) {
    throw new Error("invalid scope path: " + JSON.stringify(String(path)) + " (use a repo-relative path such as src/a.ts, or omit --scope)");
  }
}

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

export function create({ title, goal, role, scope, after, priority, createdBy, tags, acceptance, reviewOf, stages, draft, effort, model }) {
  if (!title || !title.trim()) throw new Error("title is required");
  for (const path of Array.isArray(scope) ? scope : []) assertScopePath(path);
  const time = now();
  const firstRole = Array.isArray(stages) && stages[0] ? stages[0].role : null;
  const task = {
    v: 1,
    id: newId(title),
    title: title.trim(),
    goal: goal || "",
    role: role || firstRole || "worker",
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
    stateChangedAt: time,
  };
  // draft is an optional flag, never a state: a draft card keeps the normal
  // pending/claimed/done/failed machine but is never dispatched. Normal cards
  // omit the key entirely, exactly like the other optional fields.
  if (draft) task.draft = true;
  // Optional model hints are stored only when set; old blobs simply omit them
  // and readers treat a missing value as empty.
  const normalizedEffort = normalizeEffort(effort);
  if (normalizedEffort !== null) task.effort = normalizedEffort;
  const normalizedModel = normalizeModel(model);
  if (normalizedModel !== null) task.model = normalizedModel;
  // A card without stages is untouched: no stage fields are stored at all, so
  // 1.3.0 blobs and 1.4.0 legacy blobs are identical.
  if (stages && stages.length > 0) Object.assign(task, initialStageFields(stages));
  return task;
}

/** A draft is a flag, not a state: it only removes the card from dispatch. */
export function isDraft(task) {
  return Boolean(task && task.draft === true);
}

/** superseded is a flag, not a state: the task keeps its lane but is never dispatched. */
export function isSuperseded(task) {
  return Boolean(task && task.superseded === true);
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
 * A staged card is additionally ready only when its current stage is open
 * (pending, or claimed and expired so it can be recovered).
 */
export function isReady(task, byId, { modeFree = true, now = Date.now() } = {}) {
  // Draft and superseded never enter a dispatch computation, whatever their state.
  if (isDraft(task) || isSuperseded(task)) return false;
  const claimable = task.state === "pending" || isReclaimable(task, now);
  if (!claimable) return false;
  if (!depsDone(task, byId)) return false;
  if (!isStageReady(task, now)) return false;
  if (modeFree) return true;
  return Array.isArray(task.tags) && task.tags.includes("fix");
}

/** Queue order: higher priority first, then oldest first. */
export function order(a, b) {
  if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);
  return a.createdAt < b.createdAt ? -1 : 1;
}

/**
 * The lane a card is in: its state plus the current stage and stage state. A
 * stage advance can keep the card pending, so state alone is not enough.
 */
function laneKey(task) {
  return [task.state, task.stage == null ? "" : task.stage, task.stageState == null ? "" : task.stageState].join("\u0000");
}

export function transition(task, next, patch = {}) {
  if (!STATES.includes(next)) throw new Error("unknown state: " + next);
  const updated = { ...task, ...patch, state: next };
  // stateChangedAt tracks real lane/stage moves only; a patch that leaves the
  // lane alone (a reason, a verdict, metadata) must not reset it.
  if (laneKey(updated) !== laneKey(task)) updated.stateChangedAt = now();
  updated.updatedAt = now();
  return updated;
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
