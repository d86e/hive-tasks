/**
 * Stage chains: an optional ordered list of stages on one card.
 *
 * A card without stages is a single implicit stage: stage and stageState stay
 * null, and every legacy path behaves exactly as it did in 1.3.0.
 *
 * A stage stores its configuration (key, role, acceptance, onFail) plus its
 * runtime state (pending, claimed, done, failed, blocked). The card records
 * the current stage and its state in stage / stageState.
 */

export const STAGE_STATES = ["pending", "claimed", "done", "failed", "blocked"];
export const STAGE_KEY_RE = /^[a-z][a-z0-9-]{0,31}$/;

export function isStaged(task) {
  return Boolean(task && Array.isArray(task.stages) && task.stages.length > 0);
}

export function stageIndex(task, key) {
  if (!isStaged(task)) return -1;
  return task.stages.findIndex((stage) => stage.key === key);
}

/** The stage the card is on, or null for a card without stages. */
export function currentStage(task) {
  if (!isStaged(task)) return null;
  const index = stageIndex(task, task.stage);
  return index >= 0 ? task.stages[index] : task.stages[0] || null;
}

/** The role that works the card right now: the stage role, or the card role. */
export function stageRole(task) {
  const stage = currentStage(task);
  return stage ? stage.role : task.role;
}

/** An expired claim on a non-pending card can be taken over. */
export function claimExpired(task, now = Date.now()) {
  if (task.state !== "claimed" || !task.claimedUntil) return false;
  return Date.parse(task.claimedUntil) <= now;
}

/**
 * A card is stage-ready when its current stage is pending, or when an expired
 * claim left the stage claimed (the same recovery rule cards already use).
 */
export function isStageReady(task, now = Date.now()) {
  if (!isStaged(task)) return true;
  if (task.stageState === "pending") return true;
  return task.stageState === "claimed" && claimExpired(task, now);
}

/** Role filter for ready/list: a card without stages matches on its own role. */
export function matchesRole(task, role) {
  if (!role) return true;
  return stageRole(task) === role;
}

function keyBase(role) {
  let base = String(role || "stage")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!base) base = "stage";
  if (!/^[a-z]/.test(base)) base = "stage-" + base;
  return base.slice(0, 28) || "stage";
}

/** Derive a valid, unique stage key from a role name. */
export function stageKeyFor(role, used = new Set()) {
  const base = keyBase(role);
  let key = base;
  let n = 2;
  while (used.has(key)) {
    const suffix = "-" + n++;
    key = base.slice(0, 32 - suffix.length) + suffix;
  }
  used.add(key);
  return key;
}

function normalizeStage(stage, index) {
  const where = "stage " + (index + 1);
  if (!stage || typeof stage !== "object" || Array.isArray(stage)) {
    throw new Error(where + " must be an object with key and role");
  }
  const key = String(stage.key || "").trim();
  if (!STAGE_KEY_RE.test(key)) {
    throw new Error(where + " needs a key matching " + STAGE_KEY_RE + " (got " + JSON.stringify(stage.key) + ")");
  }
  const role = String(stage.role == null ? "" : stage.role).trim();
  if (!role) throw new Error(where + " (" + key + ") needs a role");
  const out = { key, role, state: "pending" };
  const acceptance = stage.acceptance == null ? "" : String(stage.acceptance).trim();
  if (acceptance) out.acceptance = acceptance;
  const onFail = stage.onFail == null ? "" : String(stage.onFail).trim();
  if (onFail) out.onFail = onFail;
  return out;
}

/** Validate a stage chain; returns a fresh normalized copy with state pending. */
export function normalizeStages(stages) {
  if (!Array.isArray(stages) || stages.length === 0) {
    throw new Error("stages must be a non-empty array");
  }
  const out = stages.map((stage, index) => normalizeStage(stage, index));
  const keys = new Set();
  for (const stage of out) {
    if (keys.has(stage.key)) throw new Error("duplicate stage key: " + stage.key);
    keys.add(stage.key);
  }
  for (const stage of out) {
    if (stage.onFail && !keys.has(stage.onFail)) {
      throw new Error("stage " + stage.key + " onFail target is not in this chain: " + stage.onFail);
    }
    if (stage.onFail === stage.key) {
      throw new Error("stage " + stage.key + " cannot onFail back to itself");
    }
  }
  return out;
}

/** Parse repeatable --stage role[:acceptance] flags into a chain, keys derived from roles. */
export function stagesFromFlags(values) {
  const used = new Set();
  const drafts = values.map((raw) => {
    const text = String(raw);
    const at = text.indexOf(":");
    const role = (at < 0 ? text : text.slice(0, at)).trim();
    const acceptance = at < 0 ? "" : text.slice(at + 1).trim();
    if (!role) throw new Error("every --stage needs a role before the optional :acceptance");
    return { key: stageKeyFor(role, used), role, acceptance: acceptance || undefined };
  });
  return normalizeStages(drafts);
}

/** Stored fields for a brand new staged card. */
export function initialStageFields(stages) {
  const list = normalizeStages(stages);
  return { stages: list, stage: list[0].key, stageState: "pending" };
}

/** Copy a card's stage view for JSON output; a legacy card reads as empty/null. */
export function stageView(task) {
  return {
    stages: isStaged(task) ? task.stages.map((stage) => ({ ...stage })) : [],
    stage: task.stage == null ? null : task.stage,
    stageState: task.stageState == null ? null : task.stageState,
  };
}

/** Set the current stage's runtime state (claim, lease revert, unblock). */
export function stageStatePatch(task, state) {
  if (!isStaged(task)) return {};
  const index = stageIndex(task, task.stage);
  const stages = task.stages.map((entry, i) => (i === index ? { ...entry, state } : { ...entry }));
  return { stages, stageState: state };
}

/**
 * Complete the current stage. A non-final stage opens the next one and keeps
 * the card pending; the final stage finishes the whole card.
 */
export function advanceStage(task) {
  const index = stageIndex(task, task.stage);
  if (index < 0) throw new Error("card has no current stage: " + JSON.stringify(task.stage));
  const stages = task.stages.map((entry, i) => ({ ...entry }));
  stages[index] = { ...stages[index], state: "done" };
  const next = index + 1 < stages.length ? stages[index + 1] : null;
  if (next) {
    stages[index + 1] = { ...next, state: "pending" };
    return {
      finished: false,
      nextStage: next.key,
      patch: { stages, stage: next.key, stageState: "pending", state: "pending", owner: null, claimedUntil: null },
    };
  }
  return {
    finished: true,
    nextStage: null,
    patch: { stages, stage: stages[index].key, stageState: "done", state: "done", owner: null, claimedUntil: null },
  };
}

/**
 * Fail or block the current stage. When the stage names an onFail target that
 * is already done, the chain rewinds to it (target pending, later stages
 * pending, attempt + 1) and the card stays runnable. Otherwise the whole card
 * takes the failure state.
 */
export function failStage(task, nextState) {
  if (!STAGE_STATES.includes(nextState)) throw new Error("unknown stage state: " + nextState);
  const index = stageIndex(task, task.stage);
  if (index < 0) throw new Error("card has no current stage: " + JSON.stringify(task.stage));
  const stage = task.stages[index];
  const target = stage.onFail ? stageIndex(task, stage.onFail) : -1;

  if (target >= 0 && task.stages[target].state === "done") {
    const stages = task.stages.map((entry, i) => {
      if (i === index) return { ...entry, state: nextState };
      if (i >= target) return { ...entry, state: "pending" };
      return { ...entry };
    });
    stages[target] = { ...stages[target], state: "pending" };
    return {
      rewound: true,
      from: stage.key,
      to: stages[target].key,
      patch: {
        stages,
        stage: stages[target].key,
        stageState: "pending",
        state: "pending",
        owner: null,
        claimedUntil: null,
        attempt: (task.attempt || 0) + 1,
      },
    };
  }

  const stages = task.stages.map((entry, i) => (i === index ? { ...entry, state: nextState } : { ...entry }));
  return {
    rewound: false,
    from: stage.key,
    to: null,
    patch: { stages, stageState: nextState, state: nextState, owner: null, claimedUntil: null },
  };
}

/** Reset a chain to a stage (default the first): that stage and later ones become pending. */
export function resetStage(task, key) {
  if (!isStaged(task)) throw new Error("card has no stages");
  const index = key == null || key === "" ? 0 : stageIndex(task, key);
  if (index < 0) throw new Error("no such stage: " + key);
  const stages = task.stages.map((entry, i) => (i >= index ? { ...entry, state: "pending" } : { ...entry }));
  return {
    stage: stages[index].key,
    patch: { stages, stage: stages[index].key, stageState: "pending", state: "pending" },
  };
}
