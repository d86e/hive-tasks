import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { git, out } from "./git.js";
import { ensureState, repoInfo } from "./repo.js";
import { DEFAULT_PAGE_LIMIT, cleanupStaleTempIndexes, listRaw, mutate, pageFromEntries, readIndexForRead, readTask, readTasksByIdsAligned, readThinIndex, readyEntries, reindex, repositoryWritable, summarizeEntries } from "./store.js";
import { assertScopePath, create, isDraft, isReady, isReclaimable, isSuperseded, normalizeEffort, normalizeModel, now, order, reopenPatch, transition } from "./task.js";
import {
  advanceStage,
  currentStage,
  failStage,
  isStaged,
  matchesRole,
  normalizeStages,
  resetStage,
  stageIndex,
  stageRole,
  stageStatePatch,
  stageView,
  stagesFromFlags,
} from "./stage.js";
import { resolveRole } from "./role.js";
import { addVerdict, claimLeases, listLeases, parseTtl, readMode, releaseLeases, toKey } from "./lease.js";
import { append } from "./events.js";
import { gcArchive, listArchiveBatches, parseBefore, parseKeepEventsBytes } from "./archive.js";

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const USAGE = [
  "hive-tasks " + VERSION,
  "",
  "USAGE",
  "  hive-tasks init                                  create .hive/ and the AGENTS.md section",
  "  hive-tasks add --title T (--acceptance CMD | --draft) [--role R] [--scope P]...",
  "                    [--after ID]... [--review-of ID] [--tag T] [--priority N] [--goal G]",
  "                    [--effort none|off|low|medium|high|max] [--model M]",
  "                    [--stage ROLE[:ACCEPTANCE]]... [--stages FILE]",
  "  hive-tasks edit <id> [--title T] [--scope-add P]... [--scope-remove P]...",
  "                    [--acceptance CMD] [--priority N] [--after-set ID,ID] [--tag +T|-T]... [--role R]",
  "                    [--effort none|off|low|medium|high|max] [--model M]",
  "                                                   change only the fields you pass",
  "  hive-tasks split <id> --into '<json array>' [--keep] [--reason R] [--json]",
  "                                                   replace a task with finer entries; the old",
  "                                                   task is superseded and points at the first subtask",
  "  hive-tasks supersede <id> --reason R [--replaced-by ID]",
  "                                                   retire a task without done/failed; never dispatched",
  "  hive-tasks list [--json] [--state S] [--role R] [--limit N] [--cursor C]",
  "                    [--include-superseded]         a page of live tasks newest stateChangedAt",
  "                                                   first (superseded cards are hidden): the",
  "                                                   page total matches counts byState",
  "  hive-tasks counts [--json]                       live per-state counts + the oldest pending task",
  "  hive-tasks reindex [--json]                      rebuild the derived task index; read commands",
  "                                                   never write it (a missing/stale index is",
  "                                                   served from the task tree for that command)",
  "  hive-tasks gc [--archive --before ISO [--keep-events-mb N] | --list] [--json]",
  "                                                   archive terminal, unreferenced, old tasks",
  "                                                   and compress the part of .hive/events.jsonl",
  "                                                   older than the retained tail",
  "  hive-tasks show <id> [--json]                    card plus the resolved role source",
  "  hive-tasks ready [--json] [--limit N] [--role R]",
  "  hive-tasks next [--role R] [--json]              the single best candidate",
  "  hive-tasks claim <id> --agent A [--ttl 5m]       card CAS, then announce scope paths",
  "  hive-tasks claim-many --agent A --ids id,id,... [--ttl 5m] [--json]",
  "                                                   claim several cards in one board CAS;",
  "                                                   already-claimed ids are skipped",
  "  hive-tasks renew <id> [--ttl 5m]                 extend a claim",
  "  hive-tasks unstick [--agent A] [--json]           reopen claims whose TTL expired",
  "                                                   (recovery for a run that died without",
  "                                                   releasing its claims)",
  "  hive-tasks plan --file plan.json                 create a whole DAG in one transaction;",
  "                                                   every entry needs acceptance unless draft: true",
  "  hive-tasks done <id> [--sha S] [--verdict pass|fail] [--verify]",
  "  hive-tasks fail <id> --reason R",
  "  hive-tasks retry <id> [--stage KEY]              failed back to pending",
  "  hive-tasks reopen <id> [--reason R] [--agent A] [--stage KEY]",
  "                                      any state back to pending, attempt+1; a staged card",
  "                                      resets to KEY (default the first stage)",
  "  hive-tasks rm <id> [--force] [--json]            delete a card; a claimed card needs --force",
  "",
  "CARD RULES",
  "  add requires --acceptance unless --draft is passed; done --verify runs the command.",
  "  edit refuses an empty --acceptance; pass --acceptance - to clear it on a draft card.",
  "  --draft stores draft: true: the card stays on the board but is never ready, next or",
  "  claimable. Draft is a flag, not a state: pending/claimed/done/failed are unchanged.",
  "  superseded is a flag too: edit --superseded/--no-superseded on a pending or failed",
  "  task, or supersede in any state. A superseded task is never ready or claimable.",
  "",
  "ENVIRONMENT",
  "  HIVE_AGENT=name   identity used for claims",
].join("\n");

function fail(message, code = 1) {
  process.stderr.write("hive-tasks: " + message + "\n");
  process.exit(code);
}

function value(argv, index, flag) {
  const next = argv[index + 1];
  if (next === undefined) fail(flag + " needs a value", 2);
  return next;
}

function parse(argv) {
  const out = { args: [], scopes: [], scopeAdd: [], scopeRemove: [], after: [], afterSet: null, tags: [], stageArgs: [], into: [], json: false, keep: false, reason: null, agent: null, ttl: null, verdict: null, sha: null, state: null, role: null, limit: null, limitToken: null, cursor: null, cursorToken: null, includeSuperseded: false, title: null, goal: null, priority: null, force: false, acceptance: null, verify: false, file: null, stagesFile: null, reviewOf: null, replacedBy: null, supersedeFlag: null, draft: false, archive: false, list: false, before: null, keepEventsMb: null, effort: null, model: null, ids: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") out.json = true;
    else if (arg === "--force") out.force = true;
    else if (arg === "--scope") out.scopes.push(value(argv, i++, arg));
    else if (arg === "--scope-add") out.scopeAdd.push(value(argv, i++, arg));
    else if (arg === "--scope-remove") out.scopeRemove.push(value(argv, i++, arg));
    else if (arg === "--after") out.after.push(value(argv, i++, arg));
    else if (arg === "--after-set") out.afterSet = value(argv, i++, arg);
    else if (arg === "--into") out.into.push(value(argv, i++, arg));
    else if (arg === "--keep") out.keep = true;
    else if (arg === "--replaced-by") out.replacedBy = value(argv, i++, arg);
    else if (arg === "--superseded") out.supersedeFlag = true;
    else if (arg === "--no-superseded") out.supersedeFlag = false;
    else if (arg === "--review-of") out.reviewOf = value(argv, i++, arg);
    else if (arg === "--tag") out.tags.push(value(argv, i++, arg));
    else if (arg === "--acceptance") out.acceptance = value(argv, i++, arg);
    else if (arg === "--draft") out.draft = true;
    else if (arg === "--verify") out.verify = true;
    else if (arg === "--file") out.file = value(argv, i++, arg);
    else if (arg === "--stages") out.stagesFile = value(argv, i++, arg);
    else if (arg === "--stage") out.stageArgs.push(value(argv, i++, arg));
    else if (arg === "--reason") out.reason = value(argv, i++, arg);
    else if (arg === "--agent") out.agent = value(argv, i++, arg);
    else if (arg === "--ttl") out.ttl = value(argv, i++, arg);
    else if (arg === "--verdict") out.verdict = value(argv, i++, arg);
    else if (arg === "--sha") out.sha = value(argv, i++, arg);
    else if (arg === "--state") out.state = value(argv, i++, arg);
    else if (arg === "--role") out.role = value(argv, i++, arg);
    else if (arg === "--limit") {
      const raw = value(argv, i++, arg);
      out.limitToken = raw;
      out.limit = Number(raw);
    } else if (arg === "--cursor") {
      const raw = value(argv, i++, arg);
      out.cursorToken = raw;
      out.cursor = Number(raw);
    } else if (arg === "--include-superseded") out.includeSuperseded = true;
    else if (arg === "--archive") out.archive = true;
    else if (arg === "--list") out.list = true;
    else if (arg === "--before") out.before = value(argv, i++, arg);
    else if (arg === "--keep-events-mb") out.keepEventsMb = value(argv, i++, arg);
    else if (arg === "--effort") out.effort = value(argv, i++, arg);
    else if (arg === "--model") out.model = value(argv, i++, arg);
    else if (arg === "--ids") out.ids.push(...String(value(argv, i++, arg)).split(/[,\s]+/).filter(Boolean));
    else if (arg === "--title") out.title = value(argv, i++, arg);
    else if (arg === "--goal") out.goal = value(argv, i++, arg);
    else if (arg === "--priority") out.priority = Number(value(argv, i++, arg));
    else if (arg.startsWith("-")) fail("unknown option: " + arg, 2);
    else out.args.push(arg);
  }
  return out;
}

function eventActor(fallback) {
  const value = (process.env.HIVE_EVENT_ACTOR || '').trim();
  return value !== '' ? value : (fallback || 'unknown');
}

function identity(repo, explicit) {
  const name = explicit || process.env.HIVE_AGENT || git(["config", "--get", "hive.agent"], { cwd: repo.top, allowFail: true }).stdout.trim();
  if (!name) fail("an identity is required (--agent, HIVE_AGENT, or git config hive.agent)", 2);
  return name;
}

const SUMMARY_MAX = 120;

/** One-line reason summary stored on the card that is reopened by a failed review. */
function summarize(text) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > SUMMARY_MAX ? flat.slice(0, SUMMARY_MAX - 1) + "…" : flat;
}

function reviewFailureReason(reason) {
  const detail = summarize(reason);
  return detail ? "test failed: " + detail : "test failed";
}

/** One message for both the preview and the CAS: a draft is never dispatchable. */
function draftClaimMessage(id) {
  return "task " + id + " is a draft and cannot be claimed (rm it and re-add with --acceptance)";
}

/** A superseded task keeps its lane but is never dispatched again. */
function supersededClaimMessage(task) {
  const replaced = task.replacedBy ? " (replaced by " + task.replacedBy + ")" : "";
  return "task " + task.id + " is superseded" + replaced + " and cannot be claimed";
}

function board(repo) {
  return listRaw(repo).map((entry) => entry.value);
}

function byId(tasks) {
  return new Map(tasks.map((task) => [task.id, task]));
}

/** Parse --after-set: a comma list of dependency ids; an empty value clears it. */
function parseAfterSet(text) {
  const ids = [];
  for (const part of String(text).split(",")) {
    const id = part.trim();
    if (id !== "" && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** True when following `afterIds` from the edited task can reach the task itself. */
function dependencyCycle(map, taskId, afterIds) {
  const seen = new Set();
  const stack = [...afterIds];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === taskId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const task = map.get(id);
    if (!task) continue;
    stack.push(...(task.after || []));
  }
  return false;
}

/**
 * Compute the patch and the changed field names for `edit`. Only fields the
 * caller passed can change; every validation throws and the caller turns the
 * message into exit 2 inside the CAS. Values are never stored in the event.
 */
function planEdit(task, options, map) {
  const patch = {};
  const fields = [];

  if (options.title !== null) {
    const title = String(options.title).trim();
    if (title === "") throw new Error("edit: --title must not be empty");
    if (title !== task.title) { patch.title = title; fields.push("title"); }
  }
  if (options.role !== null) {
    const role = String(options.role).trim();
    if (role === "") throw new Error("edit: --role must not be empty");
    if (role !== task.role) { patch.role = role; fields.push("role"); }
  }
  if (options.priority !== null) {
    if (!Number.isInteger(options.priority)) throw new Error("edit: --priority must be an integer");
    if (options.priority !== task.priority) { patch.priority = options.priority; fields.push("priority"); }
  }
  if (options.acceptance !== null) {
    const text = String(options.acceptance).trim();
    if (text === "") throw new Error("edit: --acceptance must not be empty (use --acceptance - to clear it)");
    if (text === "-") {
      if (!isDraft(task)) throw new Error("edit: only a draft card can clear its acceptance (--acceptance -)");
      if (task.acceptance !== "") { patch.acceptance = ""; fields.push("acceptance"); }
    } else if (text !== task.acceptance) {
      patch.acceptance = text;
      fields.push("acceptance");
    }
  }
  if (options.scopeAdd.length > 0 || options.scopeRemove.length > 0) {
    const add = [];
    for (const raw of options.scopeAdd) {
      const path = String(raw).trim();
      if (path === "") throw new Error("edit: --scope-add needs a non-empty path");
      assertScopePath(path);
      if (!add.includes(path)) add.push(path);
    }
    const remove = [];
    for (const raw of options.scopeRemove) {
      const path = String(raw).trim();
      if (path === "") throw new Error("edit: --scope-remove needs a non-empty path");
      if (!remove.includes(path)) remove.push(path);
    }
    for (const path of add) {
      if (remove.includes(path)) throw new Error("edit: scope path " + path + " is both added and removed");
    }
    const missing = remove.filter((path) => !task.scope.includes(path));
    if (missing.length > 0) throw new Error("edit: --scope-remove: not in scope: " + missing.join(", "));
    const scope = task.scope.filter((path) => !remove.includes(path));
    for (const path of add) if (!scope.includes(path)) scope.push(path);
    const same = scope.length === task.scope.length && scope.every((path, index) => path === task.scope[index]);
    if (!same) { patch.scope = scope; fields.push("scope"); }
  }
  if (options.afterSet !== null) {
    const ids = parseAfterSet(options.afterSet);
    for (const dep of ids) {
      if (dep === task.id) throw new Error("edit: a card cannot depend on itself");
      if (!map.has(dep)) throw new Error("edit: --after-set: no such task: " + dep);
    }
    if (task.reviewOf && !ids.includes(task.reviewOf)) {
      throw new Error("edit: --after-set must keep the review-of card " + task.reviewOf);
    }
    const same = ids.length === task.after.length
      && [...ids].sort().join("\u0000") === [...task.after].sort().join("\u0000");
    if (!same) {
      if (dependencyCycle(map, task.id, ids)) {
        throw new Error("edit: --after-set would create a dependency cycle through " + task.id);
      }
      patch.after = ids;
      fields.push("after");
    }
  }
  if (options.tags.length > 0) {
    const add = [];
    const remove = [];
    for (const raw of options.tags) {
      const text = String(raw).trim();
      if (text.length < 2 || (text[0] !== "+" && text[0] !== "-")) {
        throw new Error("edit: --tag must look like +name or -name");
      }
      const name = text.slice(1).trim();
      if (name === "") throw new Error("edit: --tag must look like +name or -name");
      if (text[0] === "+") { if (!add.includes(name)) add.push(name); }
      else if (!remove.includes(name)) remove.push(name);
    }
    for (const name of add) {
      if (remove.includes(name)) throw new Error("edit: tag " + name + " is both added and removed");
    }
    const tags = task.tags.filter((tag) => !remove.includes(tag));
    for (const name of add) if (!tags.includes(name)) tags.push(name);
    const same = tags.length === task.tags.length
      && [...tags].sort().join("\u0000") === [...task.tags].sort().join("\u0000");
    if (!same) { patch.tags = tags; fields.push("tags"); }
  }
  if (options.effort !== null) {
    const raw = String(options.effort).trim();
    if (raw !== "") {
      const effort = normalizeEffort(raw);
      if (effort !== (task.effort || "")) { patch.effort = effort; fields.push("effort"); }
    }
  }
  if (options.model !== null) {
    const raw = String(options.model).trim();
    if (raw !== "") {
      const model = normalizeModel(raw);
      if (model !== (task.model || "")) { patch.model = model; fields.push("model"); }
    }
  }
  const clear = [];
  if (options.supersedeFlag !== null) {
    if (options.supersedeFlag === true) {
      if (task.superseded !== true) {
        patch.superseded = true;
        patch.supersededReason = options.reason !== null ? String(options.reason).trim() : "superseded by edit";
        fields.push("superseded");
      }
    } else if (task.superseded === true) {
      clear.push("superseded", "supersededReason", "replacedBy");
      fields.push("superseded");
    }
  }
  return { patch, fields, clear };
}

/** A JSON array of strings, per split entry field. */
function splitStringList(value, where) {
  if (!Array.isArray(value)) throw new Error(where + " must be a JSON array of strings");
  const list = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") throw new Error(where + " must contain non-empty strings");
    if (!list.includes(entry.trim())) list.push(entry.trim());
  }
  return list;
}

/** One --into entry: { title, role?, scope?, acceptance?, after? }. */
function splitItem(entry, index) {
  const where = "split: --into[" + index + "]";
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(where + " must be an object");
  const title = typeof entry.title === "string" ? entry.title.trim() : "";
  if (title === "") throw new Error(where + " needs a non-empty title");
  const item = { title };
  if (entry.role !== undefined) {
    if (typeof entry.role !== "string" || entry.role.trim() === "") throw new Error(where + ".role must be a non-empty string");
    item.role = entry.role.trim();
  }
  if (entry.scope !== undefined) item.scope = splitStringList(entry.scope, where + ".scope");
  if (entry.acceptance !== undefined) {
    if (typeof entry.acceptance !== "string" || entry.acceptance.trim() === "") throw new Error(where + ".acceptance must be a non-empty string");
    item.acceptance = entry.acceptance.trim();
  }
  if (entry.after !== undefined) item.after = splitStringList(entry.after, where + ".after");
  return item;
}

/** --into takes one JSON array with at least two entries. */
function splitItems(values) {
  const raw = values.map((value) => String(value).trim()).filter((value) => value !== "");
  const text = raw.length === 1 ? raw[0] : raw.join(" ");
  if (text === "") throw new Error("split needs --into '<json array>'");
  if (!text.startsWith("[")) throw new Error("split: --into must be a JSON array");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("split: --into is not valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length < 2) throw new Error("split: --into JSON array needs at least two entries");
  return parsed.map((entry, index) => splitItem(entry, index));
}

/** The target key of a retry/reopen --stage flag (the last one wins). */
function stageTarget(options) {
  return options.stageArgs.length ? options.stageArgs[options.stageArgs.length - 1] : null;
}

/**
 * Index rows for a read-only command. Never writes: a missing, stale or corrupt
 * index is rebuilt in memory for this call. A read-only checkout gets a clear
 * error instead of a silent failure or a crash.
 */
function readableIndex(repo) {
  const index = readIndexForRead(repo);
  if (!index.rebuilt) return index.entries;
  if (!repositoryWritable(repo)) {
    fail("task index is missing or stale and this repository is read-only; run hive-tasks reindex from a writable checkout");
  }
  process.stderr.write("hive-tasks: task index missing or stale; served from the task tree for this command (run hive-tasks reindex to persist it)\n");
  return index.entries;
}

function printListLine(task) {
  const tags = (task.draft ? "  [draft]" : "") + (task.superseded ? "  [superseded]" : "");
  process.stdout.write(task.id.padEnd(34) + task.state.padEnd(9) + stageRole(task).padEnd(11) + task.title + tags + "\n");
}

function warnSkipped(skipped) {
  process.stderr.write("hive-tasks: " + skipped + " card(s) were skipped: the index row id and the card id differ (run hive-tasks reindex after repairing the card)\n");
}

/** Fetch the cards for index rows, aligned; row/card id mismatches are counted. */
function alignedCards(repo, rows) {
  const cards = readTasksByIdsAligned(repo, rows.map((row) => row.id));
  const good = [];
  let skipped = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const card = cards[index];
    if (!card || card.id !== rows[index].id) { skipped += 1; continue; }
    good.push(card);
  }
  return { cards: good, skipped };
}

/** Does a thin-index row still describe this card? */
function thinRowMatchesCard(row, card) {
  return Boolean(card)
    && row.state === card.state
    && row.role === (typeof card.role === "string" ? card.role : "")
    && row.priority === (Number.isFinite(card.priority) ? card.priority : 0)
    && row.updatedAt === (card.updatedAt || card.stateChangedAt || card.createdAt || "")
    && row.effort === (typeof card.effort === "string" ? card.effort : "");
}

/**
 * Cards loaded through the in-tree thin index, all in one git cat-file batch.
 * Returns null when the index is missing or stale (a card disagrees with its
 * row), so callers fall back to the older whole-board path.
 */
function readThinCards(repo) {
  const thin = readThinIndex(repo);
  if (!thin) return null;
  const cards = readTasksByIdsAligned(repo, thin.entries.map((entry) => entry.id));
  if (cards.length !== thin.entries.length) return null;
  for (let index = 0; index < thin.entries.length; index += 1) {
    const card = cards[index];
    if (!card || card.id !== thin.entries[index].id) return null;
    if (!thinRowMatchesCard(thin.entries[index], card)) return null;
  }
  return { thin, cards };
}

/**
 * JSON/print view of a card: stages, stage and stageState are always present.
 * Cards written before 1.8.1 have no stateChangedAt; they read as updatedAt.
 */
function viewTask(task) {
  return {
    ...task,
    // Old blobs do not carry these optional hints; readers see them as empty.
    effort: typeof task.effort === "string" ? task.effort : "",
    model: typeof task.model === "string" ? task.model : "",
    ...stageView(task),
    stateChangedAt: task.stateChangedAt || task.updatedAt,
  };
}

function printTask(task, json, extra = {}, extraLines = []) {
  if (json) return process.stdout.write(JSON.stringify({ ...viewTask(task), ...extra }, null, 2) + "\n");
  const indent = "  ";
  process.stdout.write(task.id + "  [" + task.state + "]  " + task.title + "\n");
  process.stdout.write(indent + "role: " + task.role + "   owner: " + (task.owner || "-") + "   attempt: " + task.attempt + "\n");
  if (isStaged(task)) {
    const stage = currentStage(task);
    const parts = ["stage: " + task.stage + " (" + task.stageState + ")   stage-role: " + (stage ? stage.role : "-")];
    if (stage && stage.acceptance) parts.push("acceptance: " + stage.acceptance);
    process.stdout.write(indent + parts.join("   ") + "\n");
    if (task.stages.length > 1) {
      process.stdout.write(indent + "chain: " + task.stages.map((entry) => entry.key + ":" + entry.state).join(" -> ") + "\n");
    }
  }
  if (task.draft) process.stdout.write(indent + "draft: true (never ready, not claimable)\n");
  if (task.superseded) {
    const parts = ["superseded: true"];
    if (task.supersededReason) parts.push("reason: " + task.supersededReason);
    if (task.replacedBy) parts.push("replaced by: " + task.replacedBy);
    process.stdout.write(indent + parts.join("   ") + "\n");
  }
  if (task.scope.length) process.stdout.write(indent + "scope: " + task.scope.join(", ") + "\n");
  if (task.after.length) process.stdout.write(indent + "after: " + task.after.join(", ") + "\n");
  if (task.reviewOf) process.stdout.write(indent + "review-of: " + task.reviewOf + "\n");
  if (task.goal) process.stdout.write(indent + "goal: " + task.goal + "\n");
  for (const line of extraLines) process.stdout.write(indent + line + "\n");
}

function readStagesFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error("could not read stages file: " + file);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("stages file is not valid JSON: " + file);
  }
  if (!Array.isArray(parsed)) throw new Error("stages file must be a JSON array");
  return parsed;
}

function publishPresence(repo, { agent, task, state, files }) {
  const key = toKey(agent);
  const ref = "refs/hive/v1/board/" + key + "/__key__";
  const value = { v: 1, agent, task: task ? task.id : "", state, files: files || [], updatedAt: new Date().toISOString(), host: "hive-tasks", pid: process.pid };
  const blob = out(["hash-object", "-w", "--stdin"], { cwd: repo.top, input: JSON.stringify(value) });
  const current = git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true }).stdout.trim();
  git(["update-ref", ref, blob, current || "0".repeat(blob.length)], { cwd: repo.top, allowFail: true });
}

function run(argv) {
  const command = argv[0];
  const options = parse(argv.slice(1));
  if (!command || command === "-h" || command === "--help" || command === "help") return process.stdout.write(USAGE + "\n");
  if (command === "-V" || command === "--version" || command === "version") return process.stdout.write(VERSION + "\n");

  const repo = repoInfo(process.cwd());
  // Remove temp Git index files left by killed writers before doing any work.
  cleanupStaleTempIndexes(repo);

  if (command === "init") {
    ensureState(repo);
    const file = path.join(repo.top, "AGENTS.md");
    const marker = "<!-- hive-tasks:start -->";
    const snippet = [marker, "## Tasks (hive-tasks)", "", "- Look for work: hive-tasks ready", "- Take one: hive-tasks claim <id> --agent <name>", "- Finish: hive-tasks done <id>", "<!-- hive-tasks:end -->", ""].join("\n");
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (!current.includes(marker)) fs.writeFileSync(file, current.replace(/\s*$/, "") + (current ? "\n\n" : "") + snippet);
    process.stdout.write("initialised " + path.relative(repo.top, repo.stateDir) + "\n");
    return;
  }

  if (command === "reindex") {
    // The index is a cache: every write refreshes it, and this command heals a
    // missing/stale/corrupt one explicitly. Read commands never write it.
    const result = reindex(repo);
    if (!result.ok) fail("could not rebuild the task index (read-only refs/objects or too much contention); reindex needs a writable checkout", 1);
    if (options.json) return process.stdout.write(JSON.stringify({ tasks: result.tasks, entries: result.entries }, null, 2) + "\n");
    if (result.tasks === null) return process.stdout.write("reindexed: empty board, index removed\n");
    return process.stdout.write("reindexed " + result.entries + " task(s) into refs/hive/v1/tasks-index\n");
  }

  if (command === "gc") {
    if (options.list) {
      const batches = listArchiveBatches(repo);
      if (options.json) return process.stdout.write(JSON.stringify(batches, null, 2) + "\n");
      if (batches.length === 0) return process.stdout.write("no archive batches\n");
      for (const batch of batches) {
        process.stdout.write(String(batch.ref) + "  tasks=" + (batch.tasks || 0) + "  events=" + (batch.eventsBytes || 0) + (batch.archivedAt ? "  archivedAt=" + batch.archivedAt : "") + "\n");
      }
      return;
    }
    if (!options.archive) fail("gc needs --archive or --list", 2);
    if (options.before === null) fail("gc --archive needs --before <ISO-8601>", 2);
    let before;
    try { before = parseBefore(options.before); } catch (error) { fail(error.message, 2); }
    let keepEventsBytes;
    try { keepEventsBytes = parseKeepEventsBytes(options.keepEventsMb); } catch (error) { fail(error.message, 2); }
    let result;
    try {
      result = gcArchive(repo, { before, keepEventsBytes });
    } catch (error) {
      fail("could not gc: " + (error && error.message ? error.message : String(error)), 1);
    }
    if (!result.ok) {
      if (result.code === "claimed") {
        const shown = result.claimed.slice(0, 3).join(", ") + (result.claimed.length > 3 ? ", ..." : "");
        fail("refusing to gc while " + result.claimed.length + " task(s) are claimed (" + shown + "); pause the runner and release or reopen them first", 1);
      }
      fail("could not gc: the task board kept changing; retry", 1);
    }
    for (const warning of result.warnings || []) process.stderr.write("hive-tasks: warning: " + warning + "\n");
    const payload = { archivedTasks: result.archivedTasks, archivedEventsBytes: result.archivedEventsBytes, keptTasks: result.keptTasks, removedRunRefs: result.removedRunRefs || 0, packedRefs: Boolean(result.packedRefs), warnings: result.warnings || [], batch: result.batch };
    if (options.json) return process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    process.stdout.write("archived " + result.archivedTasks + " task(s); archived events: " + result.archivedEventsBytes + " byte(s); kept " + result.keptTasks + " task(s); removed " + (result.removedRunRefs || 0) + " run ref(s); packed refs: " + (result.packedRefs ? "yes" : "no") + "\n");
    if (result.batch) process.stdout.write("batch: " + result.batch.ref + "\n");
    return;
  }

  if (command === "plan") {
    const raw = options.file ? fs.readFileSync(options.file, "utf8") : fs.readFileSync(0, "utf8");
    let plan;
    try { plan = JSON.parse(raw); } catch { fail("plan is not valid JSON", 2); }
    if (!Array.isArray(plan) || plan.length === 0) fail("plan must be a non-empty JSON array", 2);

    const keys = new Map();
    const drafts = plan.map((entry, index) => {
      const where = "plan[" + index + "]";
      if (!entry || !entry.title) fail(where + " needs a title", 2);
      const isDraftEntry = entry.draft === true;
      if (!entry.acceptance && !isDraftEntry) {
        fail(where + " (\"" + entry.title + "\"): acceptance is required (or set \"draft\": true)", 2);
      }
      let task;
      try {
        task = create({
          title: entry.title,
          goal: entry.goal,
          role: entry.role,
          scope: entry.scope || [],
          after: [],
          priority: entry.priority,
          tags: entry.tags || [],
          acceptance: entry.acceptance || "",
          draft: isDraftEntry,
          createdBy: options.agent || process.env.HIVE_AGENT || "planner",
          stages: entry.stages,
        });
      } catch (error) {
        fail(error.message, 2);
      }
      if (entry.key) keys.set(entry.key, task.id);
      return { entry, task };
    });
    for (const draft of drafts) {
      draft.task.after = (draft.entry.after || []).map((dep) => keys.get(dep) || dep);
    }

    const result = mutate(repo, (tasks) => {
      const known = new Set([...tasks.map((task) => task.id), ...drafts.map((draft) => draft.task.id)]);
      for (const draft of drafts) {
        for (const dep of draft.task.after) if (!known.has(dep)) throw new Error("unknown dependency: " + dep);
      }
      return [...tasks, ...drafts.map((draft) => draft.task)];
    });
    if (!result.ok) fail("could not write the task board");
    append(repo, { actor: eventActor("planner"), kind: "task_plan", count: drafts.length });
    for (const draft of drafts) process.stdout.write(draft.task.id + "  " + draft.task.title + "\n");
    return;
  }

  if (command === "renew") {
    const id = options.args[0];
    if (!id) fail("renew needs a task id", 2);
    const agent = identity(repo, options.agent);
    const ttlMs = parseTtl(options.ttl);
    const current = readTask(repo, id);
    if (!current) fail("no such task: " + id, 2);
    if (current.state !== "claimed" || current.owner !== agent) fail("task " + id + " is not claimed by " + agent, 2);
    const result = mutate(repo, (tasks) => tasks.map((entry) => (entry.id === id ? { ...entry, claimedUntil: new Date(Date.now() + ttlMs).toISOString(), updatedAt: new Date().toISOString() } : entry)));
    if (!result.ok) fail("could not renew " + id);
    append(repo, { actor: eventActor(agent), kind: "task_renew", task: id });
    process.stdout.write(id + " renewed for " + Math.round(ttlMs / 1000) + "s\n");
    return;
  }

  if (command === "unstick") {
    // A run that died without releasing its claims (SIGKILL, host crash, a closed
    // terminal) leaves cards claimed forever: CLI mode has no resident supervisor
    // to reconcile them, and `ready` never returns a claimed card. Reopen every
    // claim whose TTL expired so the next round picks the work up again.
    const actor = options.agent || process.env.HIVE_AGENT || "supervisor";
    const at = Date.now();
    let reopened = [];
    let result;
    try {
      result = mutate(repo, (tasks) => {
        reopened = [];
        const next = [];
        for (const task of tasks) {
          if (!isReclaimable(task, at)) { next.push(task); continue; }
          const patch = isStaged(task)
            ? { ...reopenPatch(task, "claim expired (unstick)"), ...resetStage(task, task.stage).patch }
            : reopenPatch(task, "claim expired (unstick)");
          reopened.push({ card: transition(task, "pending", patch), previous: task });
          next.push(reopened[reopened.length - 1].card);
        }
        return reopened.length === 0 ? null : next;
      });
    } catch (error) {
      fail(error.message, 2);
    }
    if (!result.ok) fail("could not reopen expired claims (task board write contention; retry)", 1);
    for (const entry of reopened) {
      releaseLeases(repo, { paths: entry.previous.scope || [], agent: entry.previous.owner || actor });
      append(repo, { actor: eventActor(actor), kind: "reopen", task: entry.card.id, from: "claimed", reason: "claim expired (unstick)", attempt: entry.card.attempt });
    }
    if (options.json) return process.stdout.write(JSON.stringify({ reopened: reopened.map((entry) => entry.card.id) }, null, 2) + "\n");
    if (reopened.length === 0) return process.stdout.write("no expired claims\n");
    for (const entry of reopened) process.stdout.write(entry.card.id + "  reopened  " + entry.card.title + "\n");
    return;
  }

  if (command === "reopen") {
    const id = options.args[0];
    if (!id) fail("reopen needs a task id", 2);
    const agent = options.agent || process.env.HIVE_AGENT || "unknown";
    const reason = options.reason || "reopened";
    const target = stageTarget(options);
    const current = readTask(repo, id);
    if (!current) fail("no such task: " + id, 2);
    if (target && !isStaged(current)) fail("--stage only applies to a card with stages", 2);
    if (target && isStaged(current) && stageIndex(current, target) < 0) fail("no such stage: " + target, 2);

    // Legacy cards keep the idempotent no-op. A staged card always resets to
    // the requested stage (default the first), so a chain can be re-run.
    if (!isStaged(current) && current.state === "pending") {
      append(repo, { actor: eventActor(agent), kind: "reopen", task: id, reason, noop: true });
      return printTask(current, options.json);
    }

    let previous = null;
    let reopened = null;
    const result = mutate(repo, (tasks) => {
      previous = null;
      reopened = null;
      const task = byId(tasks).get(id);
      if (!task) throw new Error("no such task: " + id);
      if (!isStaged(task) && task.state === "pending") return null;
      previous = task;
      if (isStaged(task)) {
        const reset = resetStage(task, target);
        reopened = transition(task, "pending", { ...reopenPatch(task, reason), ...reset.patch });
      } else {
        reopened = transition(task, "pending", reopenPatch(task, reason));
      }
      return tasks.map((entry) => (entry.id === id ? reopened : entry));
    });
    if (!result.ok) fail("could not reopen " + id);

    if (!reopened) {
      append(repo, { actor: eventActor(agent), kind: "reopen", task: id, reason, noop: true });
      return printTask(readTask(repo, id), options.json);
    }

    // A claimed card may still hold announcements; release exactly the claim we reset.
    if (previous.state === "claimed") releaseLeases(repo, { paths: previous.scope, agent: previous.owner || agent });
    append(repo, { actor: eventActor(agent), kind: "reopen", task: id, from: previous.state, reason, attempt: reopened.attempt, stage: isStaged(reopened) ? reopened.stage : undefined });
    return printTask(reopened, options.json);
  }

  if (command === "rm") {
    const id = options.args[0];
    if (!id) fail("rm needs a task id", 2);
    const agent = options.agent || process.env.HIVE_AGENT || "unknown";
    const current = readTask(repo, id);
    if (!current) fail("no such task: " + id, 2);
    if (current.state === "claimed" && !options.force) {
      fail("task " + id + " is claimed by " + (current.owner || "another agent") + "; release or reopen it first, or use --force", 2);
    }

    // The blob is removed by the same CAS that reads the board, so a card that
    // moved meanwhile (another writer, a concurrent claim) is re-checked
    // instead of racing the tree write.
    let deleted = null;
    try {
      const result = mutate(repo, (tasks) => {
        const task = byId(tasks).get(id);
        if (!task) throw new Error("no such task: " + id);
        if (task.state === "claimed" && !options.force) {
          throw new Error("task " + id + " is claimed by " + (task.owner || "another agent") + "; release or reopen it first, or use --force");
        }
        deleted = task;
        return tasks.filter((entry) => entry.id !== id);
      });
      if (!result.ok) fail("could not delete " + id + " (too much contention)");
    } catch (error) {
      fail(error.message, 2);
    }

    // --force deletes a claimed card only after releasing exactly the announcements
    // that claim holds, so a forced delete cannot strand them.
    if (deleted.state === "claimed") releaseLeases(repo, { paths: deleted.scope, agent: deleted.owner || agent });
    append(repo, { actor: eventActor(agent), kind: "task_delete", task: id, id, state: deleted.state });
    if (options.json) return process.stdout.write(JSON.stringify({ ...viewTask(deleted), deleted: true }, null, 2) + "\n");
    return process.stdout.write(id + "  deleted  [" + deleted.state + "]  " + deleted.title + "\n");
  }

  if (command === "edit") {
    const id = options.args[0];
    if (!id) fail("edit needs a task id", 2);
    const actor = options.agent || process.env.HIVE_AGENT || "unknown";
    if (!readTask(repo, id)) fail("no such task: " + id, 2);
    const hasEdit = options.title !== null
      || options.role !== null
      || options.priority !== null
      || options.acceptance !== null
      || options.scopeAdd.length > 0
      || options.scopeRemove.length > 0
      || options.afterSet !== null
      || options.tags.length > 0
      || options.supersedeFlag !== null
      || options.effort !== null
      || options.model !== null;
    if (!hasEdit) {
      fail("edit needs at least one field: --title, --scope-add, --scope-remove, --acceptance, --priority, --after-set, --tag, --role, --superseded, --effort, --model", 2);
    }

    // Metadata only: the lane (state/stage/stageState) never changes here, so
    // stateChangedAt is left alone and only updatedAt moves.
    let previous = null;
    let updated = null;
    let fields = [];
    try {
      const result = mutate(repo, (tasks) => {
        const map = byId(tasks);
        const task = map.get(id);
        if (!task) throw new Error("no such task: " + id);
        if (task.state !== "pending" && task.state !== "failed") {
          const hint = task.state === "claimed" ? "; done or fail it first" : task.state === "done" ? "; reopen it first" : "";
          throw new Error("edit: task " + id + " is " + task.state + hint + " (edit only works on pending or failed tasks)");
        }
        const plan = planEdit(task, options, map);
        if (plan.fields.length === 0) { updated = task; fields = []; return null; }
        previous = task;
        fields = plan.fields;
        updated = { ...task, ...plan.patch, updatedAt: now() };
        for (const key of plan.clear) delete updated[key];
        return tasks.map((entry) => (entry.id === id ? updated : entry));
      });
      if (!result.ok) fail("could not edit " + id + " (too much contention)");
    } catch (error) {
      fail(error.message, 2);
    }

    // Keep the announcement board in sync with the task scope: added paths are
    // announced under the task announcer (or the editor) and removed paths a
    // claim of this task wrote are released.
    if (fields.includes("scope")) {
      const added = updated.scope.filter((path) => !previous.scope.includes(path));
      const removed = previous.scope.filter((path) => !updated.scope.includes(path));
      const announced = listLeases(repo).filter((entry) => (entry.value.task || "") === id);
      const ttlMs = parseTtl(options.ttl);
      const announcer = announced.length > 0 ? announced[0].value.agent : actor;
      if (added.length > 0) claimLeases(repo, { paths: added, agent: announcer, ttlMs, taskId: id });
      if (removed.length > 0) {
        for (const agent of new Set(announced.map((entry) => entry.value.agent))) {
          releaseLeases(repo, { paths: removed, agent });
        }
      }
    }
    if (fields.length > 0) {
      const changed = {};
      for (const name of fields) changed[name] = true;
      append(repo, { actor: eventActor(actor), kind: "task_edit", task: id, fields: changed });
    }
    return printTask(updated, options.json);
  }

  if (command === "split") {
    const id = options.args[0];
    if (!id) fail("split needs a task id", 2);
    const actor = options.agent || process.env.HIVE_AGENT || "unknown";
    if (!readTask(repo, id)) fail("no such task: " + id, 2);
    if (options.into.length === 0) fail("split needs --into '<json array>'", 2);

    let parent = null;
    let cards = [];
    try {
      const result = mutate(repo, (tasks) => {
        const map = byId(tasks);
        const task = map.get(id);
        if (!task) throw new Error("no such task: " + id);
        if (task.state !== "pending" && task.state !== "failed") {
          const hint = task.state === "claimed" ? "; done or fail it first" : task.state === "done" ? "; reopen it first" : "";
          throw new Error("split: task " + id + " is " + task.state + hint + " (split only works on pending or failed tasks)");
        }
        if (isSuperseded(task)) throw new Error("split: task " + id + " is already superseded");
        const items = splitItems(options.into);
        const parentDeps = Array.isArray(task.after) ? task.after.filter((dep) => dep !== id) : [];
        cards = items.map((item, index) => {
          const acceptance = item.acceptance !== undefined ? item.acceptance : task.acceptance;
          if (!String(acceptance || "").trim()) {
            throw new Error("split: --into[" + index + "] needs an acceptance command (the parent has none to inherit)");
          }
          const after = item.after !== undefined ? [...item.after] : [...parentDeps];
          for (const dep of after) {
            if (dep === id) throw new Error("split: --into[" + index + "].after cannot depend on the task being split");
            if (!map.has(dep)) throw new Error("split: --into[" + index + "].after: no such task: " + dep);
          }
          const childAfter = options.keep && !after.includes(id) ? [...after, id] : after;
          return create({
            title: item.title,
            role: item.role !== undefined ? item.role : task.role,
            scope: item.scope !== undefined ? [...item.scope] : [...(task.scope || [])],
            after: childAfter,
            priority: task.priority,
            tags: [...(task.tags || [])],
            acceptance,
            createdBy: actor,
          });
        });
        if (options.keep) {
          parent = task;
          return [...tasks, ...cards];
        }
        const reason = options.reason !== null ? String(options.reason).trim() : "split into " + cards.length;
        parent = { ...task, superseded: true, supersededReason: reason, replacedBy: cards[0].id, updatedAt: now() };
        return [...tasks.map((entry) => (entry.id === id ? parent : entry)), ...cards];
      });
      if (!result.ok) fail("could not split " + id + " (too much contention)");
    } catch (error) {
      fail(error.message, 2);
    }

    const event = { actor: eventActor(actor), kind: "task_split", task: id, cards: cards.map((card) => card.id), kept: Boolean(options.keep) };
    if (!options.keep) event.replacedBy = cards[0].id;
    append(repo, event);
    if (options.json) {
      const payload = { task: viewTask(parent), cards: cards.map((card) => viewTask(card)) };
      return process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    }
    printTask(parent, false);
    for (const card of cards) process.stdout.write("  " + card.id + "  " + card.title + "\n");
    return;
  }

  if (command === "supersede") {
    const id = options.args[0];
    if (!id) fail("supersede needs a task id", 2);
    const reason = options.reason === null ? "" : String(options.reason).trim();
    if (reason === "") fail("supersede needs --reason R", 2);
    const actor = options.agent || process.env.HIVE_AGENT || "unknown";
    if (!readTask(repo, id)) fail("no such task: " + id, 2);
    let updated = null;
    try {
      const result = mutate(repo, (tasks) => {
        const map = byId(tasks);
        const task = map.get(id);
        if (!task) throw new Error("no such task: " + id);
        if (isSuperseded(task)) throw new Error("task " + id + " is already superseded");
        const patch = { superseded: true, supersededReason: reason, updatedAt: now() };
        if (options.replacedBy !== null) {
          const replacement = String(options.replacedBy).trim();
          if (replacement === "") throw new Error("supersede: --replaced-by must not be empty");
          if (replacement === id) throw new Error("supersede: a task cannot replace itself");
          if (!map.has(replacement)) throw new Error("supersede: --replaced-by: no such task: " + replacement);
          patch.replacedBy = replacement;
        }
        updated = { ...task, ...patch };
        return tasks.map((entry) => (entry.id === id ? updated : entry));
      });
      if (!result.ok) fail("could not supersede " + id + " (too much contention)");
    } catch (error) {
      fail(error.message, 2);
    }
    const event = { actor: eventActor(actor), kind: "task_supersede", task: id, reason };
    if (updated.replacedBy) event.replacedBy = updated.replacedBy;
    append(repo, event);
    return printTask(updated, options.json);
  }

  if (command === "add") {
    if (!options.title) fail("--title is required", 2);
    // Mechanical enforcement of the acceptance rule: a card that can be dispatched
    // must say how it will be judged, unless it is deliberately parked as a draft.
    if (!options.acceptance && !options.draft) {
      fail("add: --acceptance is required (or pass --draft for a draft card)", 2);
    }
    if (options.reviewOf && !readTask(repo, options.reviewOf)) fail("no such task: " + options.reviewOf, 2);
    if (options.stageArgs.length && options.stagesFile) fail("use --stage or --stages, not both", 2);
    let stages = null;
    try {
      if (options.stagesFile) stages = normalizeStages(readStagesFile(options.stagesFile));
      else if (options.stageArgs.length) stages = stagesFromFlags(options.stageArgs);
    } catch (error) {
      fail(error.message, 2);
    }
    const after = [...options.after];
    if (options.reviewOf && !after.includes(options.reviewOf)) after.push(options.reviewOf);
    let effort = null;
    let model = null;
    try {
      effort = normalizeEffort(options.effort);
      model = normalizeModel(options.model);
    } catch (error) {
      fail(error.message, 2);
    }
    let task;
    try {
      task = create({
        title: options.title,
        goal: options.goal,
        role: options.role,
        scope: options.scopes,
        after,
        priority: options.priority,
        tags: options.tags,
        acceptance: options.acceptance || "",
        reviewOf: options.reviewOf,
        draft: options.draft,
        createdBy: options.agent || process.env.HIVE_AGENT || "unknown",
        stages,
        effort,
        model,
      });
    } catch (error) {
      fail(error.message, 2);
    }
    const result = mutate(repo, (tasks) => {
      const ids = byId(tasks);
      for (const dep of task.after) if (!ids.has(dep)) throw new Error("unknown dependency: " + dep);
      return [...tasks, task];
    });
    if (!result.ok) fail("could not write the task board (too much contention)");
    append(repo, { actor: eventActor(task.createdBy), kind: "task_add", task: task.id, stages: isStaged(task) ? task.stages.length : undefined });
    return printTask(task, options.json);
  }

  if (command === "list") {
    // Paginated list: the index filters/orders/counts, and only the page's
    // cards are parsed, so a page costs the same on a 10-task board and a
    // 100k-task board. Read-only: a missing/stale index is rebuilt in memory
    // for this command, never persisted.
    if (options.limitToken !== null || options.cursorToken !== null) {
      let limit = DEFAULT_PAGE_LIMIT;
      if (options.limitToken !== null) {
        if (!/^\d+$/.test(options.limitToken)) fail("list: --limit must be a positive integer", 2);
        limit = Number(options.limitToken);
        if (!Number.isSafeInteger(limit) || limit <= 0) fail("list: --limit must be a positive integer", 2);
      }
      let cursor = 0;
      if (options.cursorToken !== null) {
        if (!/^\d+$/.test(options.cursorToken)) fail("list: --cursor must be a non-negative integer", 2);
        cursor = Number(options.cursorToken);
        if (!Number.isSafeInteger(cursor)) fail("list: --cursor must be a non-negative integer", 2);
      }
      const page = pageFromEntries(repo, readableIndex(repo), {
        state: options.state,
        role: options.role,
        limit,
        cursor,
        includeSuperseded: options.includeSuperseded,
      });
      if (page.skipped > 0) warnSkipped(page.skipped);
      if (options.json) {
        const payload = {
          items: page.items.map((task) => viewTask(task)),
          total: page.total,
          cursor: page.cursor,
          hasMore: page.hasMore,
          skipped: page.skipped,
        };
        return process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
      }
      if (page.items.length === 0) return process.stdout.write("No tasks.\n");
      for (const task of page.items) printListLine(task);
      process.stdout.write("\n" + page.items.length + " of " + page.total + " tasks" + (page.hasMore ? "; next cursor: " + page.cursor : "") + (page.skipped > 0 ? "; skipped " + page.skipped : "") + "\n");
      return;
    }
    // Prefer the thin in-tree index: it narrows the batch read to the rows list
    // needs; a missing/stale index falls back to the whole board.
    const thinView = readThinCards(repo);
    const tasks = thinView ? thinView.cards : board(repo);
    const selected = tasks
      .filter((task) => (!options.state || task.state === options.state) && matchesRole(task, options.role))
      .sort(order);
    const limited = options.limit ? selected.slice(0, options.limit) : selected;
    if (options.json) return process.stdout.write(JSON.stringify(limited.map((task) => viewTask(task)), null, 2) + "\n");
    if (limited.length === 0) return process.stdout.write("No tasks.\n");
    for (const task of limited) printListLine(task);
    return;
  }

  if (command === "ready") {
    // Prefer the thin in-tree index: pending/claimed rows are loaded in one batch
    // and the dependency states come from the rows; stale or missing falls back.
    const thinReady = readThinCards(repo);
    if (thinReady) {
      const byIdMap = new Map(thinReady.thin.entries.map((entry) => [entry.id, { state: entry.state }]));
      for (const card of thinReady.cards) byIdMap.set(card.id, card);
      const free = readMode(repo) === "free";
      const readyCards = thinReady.cards
        .filter((card) => matchesRole(card, options.role) && isReady(card, byIdMap, { modeFree: free }))
        .sort(order);
      const limited = options.limit ? readyCards.slice(0, options.limit) : readyCards;
      if (options.json) {
        return process.stdout.write(JSON.stringify(limited.map((task) => ({ ...viewTask(task), readyRole: stageRole(task) })), null, 2) + "\n");
      }
      if (limited.length === 0) return process.stdout.write("Nothing ready.\n");
      for (const task of limited) printListLine(task);
      return;
    }
    // Ready is index-backed: dependencies, flags, stage readiness and the queue
    // order come from the compact rows; only the returned cards are parsed.
    let rows = readyEntries(readableIndex(repo), { modeFree: readMode(repo) === "free" });
    if (options.role) rows = rows.filter((row) => row.role === options.role);
    const limited = options.limit ? rows.slice(0, options.limit) : rows;
    const { cards, skipped } = alignedCards(repo, limited);
    if (skipped > 0) warnSkipped(skipped);
    if (options.json) {
      return process.stdout.write(JSON.stringify(cards.map((task) => ({ ...viewTask(task), readyRole: stageRole(task) })), null, 2) + "\n");
    }
    if (cards.length === 0) return process.stdout.write("Nothing ready.\n");
    for (const task of cards) printListLine(task);
    return;
  }

  if (command === "counts") {
    // Same cache as the paginated list: byState hides superseded cards and
    // counts.live matches the paginated list total (which hides them too).
    const summary = summarizeEntries(readableIndex(repo));
    const payload = { total: summary.total, live: summary.live, byState: summary.byState, superseded: summary.superseded, oldestPending: summary.oldestPending };
    if (options.json) return process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    process.stdout.write("cards: " + summary.total + "\n");
    for (const [state, count] of Object.entries(summary.byState)) process.stdout.write("  " + state.padEnd(8) + count + "\n");
    if (summary.superseded > 0) process.stdout.write("  " + "superseded".padEnd(8) + summary.superseded + "\n");
    if (summary.oldestPending) process.stdout.write("oldest pending: " + summary.oldestPending.id + " (" + summary.oldestPending.createdAt + ")\n");
    return;
  }

  if (command === "next") {
    const rows = readyEntries(readableIndex(repo), { modeFree: readMode(repo) === "free" })
      .filter((row) => !options.role || row.role === options.role);
    if (rows.length === 0) {
      if (options.json) process.stdout.write("null\n");
      else process.stdout.write("Nothing ready.\n");
      return;
    }
    const { cards } = alignedCards(repo, rows.slice(0, 1));
    const [first] = cards;
    if (!first) fail("task index and task tree disagree for the next ready card; run hive-tasks reindex", 1);
    return printTask(first, options.json, { readyRole: stageRole(first) });
  }

  if (command === "show") {
    const id = options.args[0];
    if (!id) fail("show needs a task id", 2);
    const task = readTask(repo, id);
    if (!task) fail("no such task: " + id, 2);
    if (task.id !== id) fail("task " + id + " is inconsistent: tree entry " + id + " holds a card with id " + task.id + "; run hive-tasks reindex after repairing the card", 1);
    const active = stageRole(task);
    const resolved = resolveRole(repo, active, isStaged(task) ? task.stage : {});
    const lines = ["role-source: " + resolved.source + " (adapter " + resolved.adapter + ", model " + (resolved.model || "-") + ")"];
    return printTask(task, options.json, { roleSource: resolved.source, roleResolved: resolved }, lines);
  }

  if (command === "claim-many") {
    const agent = identity(repo, options.agent);
    const ttlMs = parseTtl(options.ttl);
    const ids = [...new Set(options.ids)];
    if (ids.length === 0) fail("claim-many needs --ids id,id,...", 2);
    let claimedCards = [];
    let outcomes = [];
    let result;
    try {
      result = mutate(repo, (tasks) => {
        const map = byId(tasks);
        const claimed = [];
        const rows = [];
        for (const id of ids) {
          const task = map.get(id);
          if (!task) { rows.push({ id, status: "skipped", reason: "no such task" }); continue; }
          if (isDraft(task)) { rows.push({ id, status: "skipped", reason: draftClaimMessage(id) }); continue; }
          if (isSuperseded(task)) { rows.push({ id, status: "skipped", reason: supersededClaimMessage(task) }); continue; }
          const canReclaim = isReclaimable(task);
          if (task.state !== "pending" && !canReclaim) {
            rows.push({ id, status: "skipped", reason: "task " + id + " is " + task.state });
            continue;
          }
          if (isStaged(task) && task.stageState !== "pending" && !(task.stageState === "claimed" && canReclaim)) {
            rows.push({ id, status: "skipped", reason: "task " + id + " stage " + task.stage + " is " + task.stageState });
            continue;
          }
          if (!isReady(task, map, { modeFree: true })) {
            rows.push({ id, status: "skipped", reason: "not ready (dependencies or mode)" });
            continue;
          }
          const next = transition(task, "claimed", {
            owner: agent,
            attempt: (task.attempt || 0) + 1,
            reason: null,
            claimedUntil: new Date(Date.now() + ttlMs).toISOString(),
            ...stageStatePatch(task, "claimed"),
          });
          claimed.push(next);
          map.set(id, next);
          rows.push({ id, status: "claimed" });
        }
        claimedCards = claimed;
        outcomes = rows;
        if (claimed.length === 0) return null;
        const claimedById = new Map(claimed.map((task) => [task.id, task]));
        return tasks.map((task) => claimedById.get(task.id) || task);
      });
    } catch (error) {
      fail(error.message, 2);
    }
    if (!result.ok) fail("could not claim the requested tasks (task board write contention; retry)", 1);
    for (const task of claimedCards) {
      claimLeases(repo, { paths: task.scope, agent, ttlMs, taskId: task.id });
      publishPresence(repo, { agent, task, state: "working", files: task.scope });
      append(repo, { actor: eventActor(agent), kind: "task_claim", task: task.id, attempt: task.attempt, stage: isStaged(task) ? task.stage : undefined });
    }
    const claimedById = new Map(claimedCards.map((task) => [task.id, task]));
    const results = outcomes.map((row) => row.status === "claimed" ? { id: row.id, status: "claimed", task: viewTask(claimedById.get(row.id)) } : row);
    if (options.json) {
      return process.stdout.write(JSON.stringify({ results, claimed: claimedCards.map((task) => task.id), skipped: outcomes.filter((row) => row.status === "skipped").map((row) => ({ id: row.id, reason: row.reason })) }, null, 2) + "\n");
    }
    for (const row of results) {
      process.stdout.write(row.id.padEnd(34) + (row.status === "claimed" ? "claimed" : "skipped: " + row.reason) + "\n");
    }
    process.stdout.write("\nclaimed " + claimedCards.length + " of " + ids.length + " task(s)\n");
    return;
  }

  if (command === "claim") {
    const id = options.args[0];
    if (!id) fail("claim needs a task id", 2);
    const agent = identity(repo, options.agent);
    const ttlMs = parseTtl(options.ttl);
    const stageOf = (task) => (isStaged(task) ? " at stage " + task.stage : "");

    const preview = readTask(repo, id);
    if (!preview) fail("no such task: " + id, 2);
    if (isDraft(preview)) fail(draftClaimMessage(id), 2);
    if (isSuperseded(preview)) fail(supersededClaimMessage(preview), 2);
    if (readMode(repo) === "freeze" && !options.force && !(preview.tags || []).includes("fix")) {
      fail("mode is freeze: only fix-tagged cards may be claimed (use --force to override)", 2);
    }
    const reclaim = isReclaimable(preview);
    if (preview.state !== "pending" && !reclaim) fail("task " + id + " is " + preview.state + stageOf(preview), 2);
    if (isStaged(preview) && preview.stageState !== "pending" && !(preview.stageState === "claimed" && reclaim)) {
      fail("task " + id + " stage " + preview.stage + " is " + preview.stageState, 2);
    }
    // Readiness comes from the index rows, not from parsing every card blob.
    const readyIds = new Set(readyEntries(readableIndex(repo), { modeFree: true }).map((row) => row.id));
    if (!readyIds.has(id)) fail("task " + id + " is not ready (dependencies or mode)", 2);

    let claimed = null;
    try {
      const result = mutate(repo, (tasks) => {
        const map = byId(tasks);
        const task = map.get(id);
        if (!task) throw new Error("no such task: " + id);
        if (isDraft(task)) throw new Error(draftClaimMessage(id));
        if (isSuperseded(task)) throw new Error(supersededClaimMessage(task));
        const canReclaim = isReclaimable(task);
        if (task.state !== "pending" && !canReclaim) throw new Error("task " + id + " is " + task.state + stageOf(task));
        if (isStaged(task) && task.stageState !== "pending" && !(task.stageState === "claimed" && canReclaim)) {
          throw new Error("task " + id + " stage " + task.stage + " is " + task.stageState);
        }
        if (!isReady(task, map, { modeFree: true })) throw new Error("task " + id + " is not ready (dependencies or mode)");
        const patch = {
          owner: agent,
          attempt: (task.attempt || 0) + 1,
          reason: null,
          claimedUntil: new Date(Date.now() + ttlMs).toISOString(),
          ...stageStatePatch(task, "claimed"),
        };
        const next = transition(task, "claimed", patch);
        return tasks.map((entry) => (entry.id === id ? next : entry));
      });
      // A failed CAS (8 retries exhausted) must fail loudly: an event, an
      // announcement or a presence ref for an unpersisted claim is a ghost.
      if (!result.ok) fail("could not claim " + id + " (task board write contention; retry)", 1);
      claimed = result.tasks.find((task) => task.id === id) || null;
    } catch (error) {
      fail(error.message, 2);
    }

    if (!claimed) fail("could not claim " + id + " (the board was written but the card is missing)", 1);

    // Announcements are information, never a gate: the card claim already
    // succeeded, and a live announcement by someone else is reported as an
    // overlap instead of reverting the card.
    const announcements = claimLeases(repo, { paths: claimed.scope, agent, ttlMs, taskId: claimed.id });
    publishPresence(repo, { agent, task: claimed, state: "working", files: claimed.scope });
    append(repo, {
      actor: eventActor(agent),
      kind: "task_claim",
      task: claimed.id,
      attempt: claimed.attempt,
      stage: isStaged(claimed) ? claimed.stage : undefined,
      ...(announcements.overlaps.length > 0 ? { overlaps: announcements.overlaps } : {}),
    });
    const extra = announcements.overlaps.length > 0 ? { overlaps: announcements.overlaps } : {};
    return printTask(claimed, options.json, extra);
  }

  if (command === "done" || command === "fail" || command === "retry") {
    const id = options.args[0];
    if (!id) fail(command + " needs a task id", 2);
    const agent = options.agent || process.env.HIVE_AGENT || "unknown";
    const current = readTask(repo, id);
    if (!current) fail("no such task: " + id, 2);
    const target = stageTarget(options);
    if (target && command !== "retry") fail("--stage only applies to retry and reopen", 2);
    if (target && !isStaged(current)) fail("--stage only applies to a card with stages", 2);
    if (target && isStaged(current) && stageIndex(current, target) < 0) fail("no such stage: " + target, 2);

    if ((command === "done" || command === "fail") && current.state !== "claimed") fail("task " + id + " is " + current.state + ", not claimed", 2);
    if ((command === "done" || command === "fail") && isStaged(current) && current.stageState !== "claimed") fail("task " + id + " stage " + current.stage + " is " + current.stageState + ", not claimed", 2);
    if (command === "retry" && current.state !== "failed") fail("task " + id + " is " + current.state + ", not failed", 2);

    if (command === "done" && options.verify) {
      const acceptance = isStaged(current) ? ((currentStage(current) || {}).acceptance || current.acceptance) : current.acceptance;
      if (!acceptance) fail("task " + id + " has no acceptance command", 2);
      const runVerify = spawnSync("sh", ["-c", acceptance], { cwd: repo.top, encoding: "utf8" });
      if (runVerify.stdout) process.stdout.write(runVerify.stdout);
      if (runVerify.stderr) process.stderr.write(runVerify.stderr);
      if (runVerify.status !== 0) fail("acceptance failed for " + id, 1);
    }

    const head = git(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: repo.top, allowFail: true }).stdout.trim();

    // Build the transition from the card as it is inside the CAS, so two
    // writers cannot advance the same stage twice.
    function planCommand(task) {
      if (command === "done") {
        if (isStaged(task)) {
          if (task.stageState !== "claimed") throw new Error("task " + id + " stage " + task.stage + " is " + task.stageState + ", not claimed");
          const advanced = advanceStage(task);
          const events = [{ kind: "stage_done", stage: task.stage }];
          if (advanced.nextStage) events.push({ kind: "stage_advanced", from: task.stage, stage: advanced.nextStage });
          return {
            targetState: advanced.finished ? "done" : "pending",
            nextStage: advanced.nextStage,
            patch: {
              owner: null,
              claimedUntil: null,
              reason: null,
              resultCommit: options.sha || head || null,
              verdict: advanced.finished ? (options.verdict || null) : task.verdict,
              ...advanced.patch,
            },
            events,
          };
        }
        return {
          targetState: "done",
          nextStage: null,
          patch: { owner: null, claimedUntil: null, reason: options.reason || null, verdict: options.verdict || null, resultCommit: options.sha || head || null },
          events: [],
        };
      }
      if (command === "fail") {
        if (isStaged(task)) {
          const failed = failStage(task, "failed");
          const events = [{ kind: "stage_failed", stage: failed.from, state: "failed" }];
          if (failed.rewound) events.push({ kind: "stage_rewound", from: failed.from, stage: failed.to, attempt: (task.attempt || 0) + 1 });
          return {
            targetState: failed.rewound ? "pending" : "failed",
            nextStage: null,
            patch: { owner: null, claimedUntil: null, reason: options.reason || null, ...failed.patch },
            events,
          };
        }
        return { targetState: "failed", nextStage: null, patch: { owner: null, claimedUntil: null, reason: options.reason || null }, events: [] };
      }
      if (command === "retry") {
        if (isStaged(task)) {
          const reset = resetStage(task, target || task.stage);
          return { targetState: "pending", nextStage: null, patch: { owner: null, claimedUntil: null, reason: options.reason || null, ...reset.patch }, events: [] };
        }
        return { targetState: "pending", nextStage: null, patch: { owner: null, claimedUntil: null, reason: options.reason || null }, events: [] };
      }
    }

    // A review card that fails sends its upstream card back to pending, so a
    // rejected implementation becomes claimable again with a fresh attempt.
    const upstreamReason = reviewFailureReason(options.reason);
    let upstreamReopened = null;
    let outcome = null;
    const result = mutate(repo, (tasks) => {
      const map = byId(tasks);
      const task = map.get(id);
      if (!task) throw new Error("no such task: " + id);
      outcome = planCommand(task);
      const next = transition(task, outcome.targetState, outcome.patch);
      upstreamReopened = null;
      if (command === "fail" && outcome.targetState === "failed" && task.reviewOf) {
        const upstream = map.get(task.reviewOf);
        if (upstream && upstream.state === "done") {
          upstreamReopened = transition(upstream, "pending", reopenPatch(upstream, upstreamReason));
        }
      }
      return tasks.map((entry) => {
        if (entry.id === id) return next;
        if (upstreamReopened && entry.id === upstreamReopened.id) return upstreamReopened;
        return entry;
      });
    });
    if (!result.ok) fail("could not update " + id);

    if (current.state === "claimed") releaseLeases(repo, { paths: current.scope, agent: current.owner || agent });
    if (command === "done" && options.verdict && options.sha) {
      addVerdict(repo, { sha: options.sha, result: options.verdict });
    }
    publishPresence(repo, { agent, task: current, state: outcome.targetState === "done" ? "idle" : "working", files: [] });
    append(repo, { actor: eventActor(agent), kind: "task_" + command, task: id, reason: options.reason || undefined, stage: isStaged(current) ? current.stage : undefined });
    for (const event of outcome.events) append(repo, { actor: eventActor(agent), task: id, ...event });
    if (command === "fail" && current.reviewOf && outcome.targetState === "failed") {
      if (upstreamReopened) {
        append(repo, { actor: eventActor(agent), kind: "reopen", task: upstreamReopened.id, from: "done", reason: upstreamReason, attempt: upstreamReopened.attempt, via: "review_failed" });
      }
      append(repo, { actor: eventActor(agent), kind: "review_failed", task: id, reviewOf: current.reviewOf, reopened: Boolean(upstreamReopened), reason: options.reason || undefined });
    }

    const finalCard = readTask(repo, id);
    const lines = [];
    if (command === "done" && isStaged(current)) {
      lines.push(outcome.nextStage ? "next stage: " + outcome.nextStage + " (card stays pending)" : "stage chain complete");
    }
    const extra = command === "done" ? { nextStage: outcome.nextStage } : {};
    return printTask(finalCard, options.json, extra, lines);
  }

  if (command === "stats") {
    // Same output shape as before, but from the lightweight index: no card
    // blobs are parsed for a board-wide summary.
    const summary = summarizeEntries(readableIndex(repo));
    if (options.json) {
      const payload = { total: summary.total, byState: summary.byState, byRole: summary.byRole, superseded: summary.superseded, oldestPending: summary.oldestPending };
      return process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    }
    process.stdout.write("cards: " + summary.total + "\n");
    for (const [state, count] of Object.entries(summary.byState)) process.stdout.write("  " + state.padEnd(8) + count + "\n");
    if (summary.superseded > 0) process.stdout.write("  " + "superseded".padEnd(8) + summary.superseded + "\n");
    if (summary.oldestPending) process.stdout.write("oldest pending: " + summary.oldestPending.id + " (" + summary.oldestPending.createdAt + ")\n");
    return;
  }

  fail("unknown command: " + command, 2);
}

export { run };
