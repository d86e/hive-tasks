import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { git, out } from "./git.js";
import { ensureState, repoInfo } from "./repo.js";
import { listRaw, mutate, readTask } from "./store.js";
import { create, isReady, isReclaimable, order, reopenPatch, transition } from "./task.js";
import { addVerdict, claimLeases, parseTtl, readMode, releaseLeases, toKey } from "./lease.js";
import { append } from "./events.js";

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const USAGE = [
  "hive-tasks " + VERSION,
  "",
  "USAGE",
  "  hive-tasks init                                  create .hive/ and the AGENTS.md section",
  "  hive-tasks add --title T [--role R] [--scope P]... [--after ID]... [--review-of ID]",
  "                    [--tag T] [--priority N] [--goal G] [--acceptance CMD]",
  "  hive-tasks list [--json] [--state S] [--role R]",
  "  hive-tasks show <id> [--json]",
  "  hive-tasks ready [--json] [--limit N] [--role R]",
  "  hive-tasks next [--role R] [--json]              the single best candidate",
  "  hive-tasks claim <id> --agent A [--ttl 5m]       card CAS, then hive leases",
  "  hive-tasks renew <id> [--ttl 5m]                 extend a claim",
  "  hive-tasks plan --file plan.json                 create a whole DAG in one transaction",
  "  hive-tasks done <id> [--sha S] [--verdict pass|fail] [--verify]",
  "  hive-tasks fail <id> --reason R",
  "  hive-tasks retry <id>",
  "  hive-tasks block <id> --reason R | unblock <id>",
  "  hive-tasks reopen <id> [--reason R] [--agent A]   any state back to pending, attempt+1",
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
  const out = { args: [], scopes: [], after: [], tags: [], json: false, reason: null, agent: null, ttl: null, verdict: null, sha: null, state: null, role: null, limit: null, title: null, goal: null, priority: 0, force: false, acceptance: null, verify: false, file: null, reviewOf: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") out.json = true;
    else if (arg === "--force") out.force = true;
    else if (arg === "--scope") out.scopes.push(value(argv, i++, arg));
    else if (arg === "--after") out.after.push(value(argv, i++, arg));
    else if (arg === "--review-of") out.reviewOf = value(argv, i++, arg);
    else if (arg === "--tag") out.tags.push(value(argv, i++, arg));
    else if (arg === "--acceptance") out.acceptance = value(argv, i++, arg);
    else if (arg === "--verify") out.verify = true;
    else if (arg === "--file") out.file = value(argv, i++, arg);
    else if (arg === "--reason") out.reason = value(argv, i++, arg);
    else if (arg === "--agent") out.agent = value(argv, i++, arg);
    else if (arg === "--ttl") out.ttl = value(argv, i++, arg);
    else if (arg === "--verdict") out.verdict = value(argv, i++, arg);
    else if (arg === "--sha") out.sha = value(argv, i++, arg);
    else if (arg === "--state") out.state = value(argv, i++, arg);
    else if (arg === "--role") out.role = value(argv, i++, arg);
    else if (arg === "--limit") out.limit = Number(value(argv, i++, arg));
    else if (arg === "--title") out.title = value(argv, i++, arg);
    else if (arg === "--goal") out.goal = value(argv, i++, arg);
    else if (arg === "--priority") out.priority = Number(value(argv, i++, arg));
    else if (arg.startsWith("-")) fail("unknown option: " + arg, 2);
    else out.args.push(arg);
  }
  return out;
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

function board(repo) {
  return listRaw(repo).map((entry) => entry.value);
}

function byId(tasks) {
  return new Map(tasks.map((task) => [task.id, task]));
}

function readyList(repo, tasks, { role } = {}) {
  const free = readMode(repo) === "free";
  const map = byId(tasks);
  return tasks
    .filter((task) => (!role || task.role === role) && isReady(task, map, { modeFree: free }))
    .sort(order);
}

function publishPresence(repo, { agent, task, state, files }) {
  const key = toKey(agent);
  const ref = "refs/hive/v1/board/" + key + "/__key__";
  const value = { v: 1, agent, task: task ? task.id : "", state, files: files || [], updatedAt: new Date().toISOString(), host: "hive-tasks", pid: process.pid };
  const blob = out(["hash-object", "-w", "--stdin"], { cwd: repo.top, input: JSON.stringify(value) });
  const current = git(["rev-parse", "--verify", "--quiet", ref], { cwd: repo.top, allowFail: true }).stdout.trim();
  git(["update-ref", ref, blob, current || "0".repeat(blob.length)], { cwd: repo.top, allowFail: true });
}

function printTask(task, json) {
  if (json) return process.stdout.write(JSON.stringify(task, null, 2) + "\n");
  const indent = "  ";
  process.stdout.write(task.id + "  [" + task.state + "]  " + task.title + "\n");
  process.stdout.write(indent + "role: " + task.role + "   owner: " + (task.owner || "-") + "   attempt: " + task.attempt + "\n");
  if (task.scope.length) process.stdout.write(indent + "scope: " + task.scope.join(", ") + "\n");
  if (task.after.length) process.stdout.write(indent + "after: " + task.after.join(", ") + "\n");
  if (task.reviewOf) process.stdout.write(indent + "review-of: " + task.reviewOf + "\n");
  if (task.goal) process.stdout.write(indent + "goal: " + task.goal + "\n");
}

function run(argv) {
  const command = argv[0];
  const options = parse(argv.slice(1));
  if (!command || command === "-h" || command === "--help" || command === "help") return process.stdout.write(USAGE + "\n");
  if (command === "-V" || command === "--version" || command === "version") return process.stdout.write(VERSION + "\n");

  const repo = repoInfo(process.cwd());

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

  if (command === "plan") {
    const raw = options.file ? fs.readFileSync(options.file, "utf8") : fs.readFileSync(0, "utf8");
    let plan;
    try { plan = JSON.parse(raw); } catch { fail("plan is not valid JSON", 2); }
    if (!Array.isArray(plan) || plan.length === 0) fail("plan must be a non-empty JSON array", 2);

    const keys = new Map();
    const drafts = plan.map((entry) => {
      if (!entry || !entry.title) fail("every plan entry needs a title", 2);
      const task = create({
        title: entry.title,
        goal: entry.goal,
        role: entry.role,
        scope: entry.scope || [],
        after: [],
        priority: entry.priority,
        tags: entry.tags || [],
        acceptance: entry.acceptance || "",
        createdBy: options.agent || process.env.HIVE_AGENT || "planner",
      });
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
    append(repo, { actor: "planner", kind: "task_plan", count: drafts.length });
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
    append(repo, { actor: agent, kind: "task_renew", task: id });
    process.stdout.write(id + " renewed for " + Math.round(ttlMs / 1000) + "s\n");
    return;
  }

  if (command === "reopen") {
    const id = options.args[0];
    if (!id) fail("reopen needs a task id", 2);
    const agent = options.agent || process.env.HIVE_AGENT || "unknown";
    const reason = options.reason || "reopened";
    const current = readTask(repo, id);
    if (!current) fail("no such task: " + id, 2);

    // Idempotent: a card that is already pending is left untouched.
    if (current.state === "pending") {
      append(repo, { actor: agent, kind: "reopen", task: id, reason, noop: true });
      return printTask(current, options.json);
    }

    let previous = null;
    let reopened = null;
    const result = mutate(repo, (tasks) => {
      previous = null;
      reopened = null;
      const task = byId(tasks).get(id);
      if (!task) throw new Error("no such task: " + id);
      if (task.state === "pending") return null;
      previous = task;
      reopened = transition(task, "pending", reopenPatch(task, reason));
      return tasks.map((entry) => (entry.id === id ? reopened : entry));
    });
    if (!result.ok) fail("could not reopen " + id);

    if (!reopened) {
      append(repo, { actor: agent, kind: "reopen", task: id, reason, noop: true });
      return printTask(readTask(repo, id), options.json);
    }

    // A claimed card may still hold hive leases; release exactly the claim we reset.
    if (previous.state === "claimed") releaseLeases(repo, { paths: previous.scope, agent: previous.owner || agent });
    append(repo, { actor: agent, kind: "reopen", task: id, from: previous.state, reason, attempt: reopened.attempt });
    return printTask(reopened, options.json);
  }

  if (command === "add") {
    if (!options.title) fail("--title is required", 2);
    if (options.reviewOf && !readTask(repo, options.reviewOf)) fail("no such task: " + options.reviewOf, 2);
    const after = [...options.after];
    if (options.reviewOf && !after.includes(options.reviewOf)) after.push(options.reviewOf);
    const task = create({
      title: options.title,
      goal: options.goal,
      role: options.role,
      scope: options.scopes,
      after,
      priority: options.priority,
      tags: options.tags,
      acceptance: options.acceptance || "",
      reviewOf: options.reviewOf,
      createdBy: options.agent || process.env.HIVE_AGENT || "unknown",
    });
    const result = mutate(repo, (tasks) => {
      const ids = byId(tasks);
      for (const dep of task.after) if (!ids.has(dep)) throw new Error("unknown dependency: " + dep);
      return [...tasks, task];
    });
    if (!result.ok) fail("could not write the task board (too much contention)");
    append(repo, { actor: task.createdBy, kind: "task_add", task: task.id });
    return printTask(task, options.json);
  }

  if (command === "list" || command === "ready") {
    const tasks = board(repo);
    const selected = command === "ready"
      ? readyList(repo, tasks, { role: options.role })
      : tasks
          .filter((task) => (!options.state || task.state === options.state) && (!options.role || task.role === options.role))
          .sort(order);
    const limited = options.limit ? selected.slice(0, options.limit) : selected;
    if (options.json) return process.stdout.write(JSON.stringify(limited, null, 2) + "\n");
    if (limited.length === 0) return process.stdout.write(command === "ready" ? "Nothing ready.\n" : "No tasks.\n");
    for (const task of limited) process.stdout.write(task.id.padEnd(34) + task.state.padEnd(9) + task.role.padEnd(11) + task.title + "\n");
    return;
  }

  if (command === "next") {
    const [first] = readyList(repo, board(repo), { role: options.role });
    if (!first) {
      if (options.json) process.stdout.write("null\n");
      else process.stdout.write("Nothing ready.\n");
      return;
    }
    return printTask(first, options.json);
  }

  if (command === "show") {
    const id = options.args[0];
    if (!id) fail("show needs a task id", 2);
    const task = readTask(repo, id);
    if (!task) fail("no such task: " + id, 2);
    return printTask(task, options.json);
  }

  if (command === "claim") {
    const id = options.args[0];
    if (!id) fail("claim needs a task id", 2);
    const agent = identity(repo, options.agent);
    const ttlMs = parseTtl(options.ttl);

    const preview = readTask(repo, id);
    if (!preview) fail("no such task: " + id, 2);
    if (readMode(repo) === "freeze" && !options.force && !(preview.tags || []).includes("fix")) {
      fail("mode is freeze: only fix-tagged cards may be claimed (use --force to override)", 2);
    }
    const reclaim = isReclaimable(preview);
    if (preview.state !== "pending" && !reclaim) fail("task " + id + " is " + preview.state, 2);
    if (!isReady(preview, byId(board(repo)), { modeFree: true })) fail("task " + id + " is not ready (dependencies or mode)", 2);

    let claimed = null;
    try {
      mutate(repo, (tasks) => {
        const map = byId(tasks);
        const task = map.get(id);
        if (!task) throw new Error("no such task: " + id);
        if (task.state !== "pending" && !isReclaimable(task)) throw new Error("task " + id + " is " + task.state);
        if (!isReady(task, map, { modeFree: true })) throw new Error("task " + id + " is not ready (dependencies or mode)");
        claimed = transition(task, "claimed", {
          owner: agent,
          attempt: (task.attempt || 0) + 1,
          reason: null,
          claimedUntil: new Date(Date.now() + ttlMs).toISOString(),
        });
        return tasks.map((entry) => (entry.id === id ? claimed : entry));
      });
    } catch (error) {
      fail(error.message, 2);
    }

    if (!claimed) fail("could not claim " + id, 2);

    const leases = claimLeases(repo, { paths: claimed.scope, agent, ttlMs, taskId: claimed.id });
    if (leases.granted === false) {
      const holder = leases.denied[0];
      mutate(repo, (tasks) => tasks.map((entry) => (entry.id === id ? transition(entry, "pending", { owner: null, reason: "lease held by " + holder.agent }) : entry)));
      const detail = holder ? " (" + holder.agent + " holds " + holder.key + ")" : "";
      fail("could not claim " + id + ": path busy" + detail, 2);
    }

    publishPresence(repo, { agent, task: claimed, state: "working", files: claimed.scope });
    append(repo, { actor: agent, kind: "task_claim", task: claimed.id, attempt: claimed.attempt });
    return printTask(claimed, options.json);
  }

  if (command === "done" || command === "fail" || command === "retry" || command === "block" || command === "unblock") {
    const id = options.args[0];
    if (!id) fail(command + " needs a task id", 2);
    const agent = options.agent || process.env.HIVE_AGENT || "unknown";
    const current = readTask(repo, id);
    if (!current) fail("no such task: " + id, 2);

    if ((command === "done" || command === "fail") && current.state !== "claimed") fail("task " + id + " is " + current.state + ", not claimed", 2);
    if (command === "retry" && current.state !== "failed" && current.state !== "blocked") fail("task " + id + " is " + current.state + ", not failed or blocked", 2);
    if (command === "unblock" && current.state !== "blocked") fail("task " + id + " is " + current.state + ", not blocked", 2);

    if (command === "done" && options.verify) {
      if (!current.acceptance) fail("task " + id + " has no acceptance command", 2);
      const run = spawnSync("sh", ["-c", current.acceptance], { cwd: repo.top, encoding: "utf8" });
      if (run.stdout) process.stdout.write(run.stdout);
      if (run.stderr) process.stderr.write(run.stderr);
      if (run.status !== 0) fail("acceptance failed for " + id, 1);
    }

    const head = git(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: repo.top, allowFail: true }).stdout.trim();
    const targetState = command === "done" ? "done" : command === "fail" ? "failed" : command === "block" ? "blocked" : "pending";
    const patch = {
      owner: null,
      verdict: command === "done" ? (options.verdict || null) : current.verdict,
      reason: options.reason || null,
      resultCommit: command === "done" ? (options.sha || head || null) : current.resultCommit,
      claimedUntil: null,
    };

    // A review card that fails sends its upstream card back to pending, so a
    // rejected implementation becomes claimable again with a fresh attempt.
    const upstreamReason = reviewFailureReason(options.reason);
    let upstreamReopened = null;
    const result = mutate(repo, (tasks) => {
      const map = byId(tasks);
      const task = map.get(id);
      if (!task) throw new Error("no such task: " + id);
      const next = transition(task, targetState, patch);
      upstreamReopened = null;
      if (command === "fail" && task.reviewOf) {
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
    publishPresence(repo, { agent, task: current, state: targetState === "done" ? "idle" : "working", files: [] });
    append(repo, { actor: agent, kind: "task_" + command, task: id, reason: options.reason || undefined });
    if (command === "fail" && current.reviewOf) {
      if (upstreamReopened) {
        append(repo, { actor: agent, kind: "reopen", task: upstreamReopened.id, from: "done", reason: upstreamReason, attempt: upstreamReopened.attempt, via: "review_failed" });
      }
      append(repo, { actor: agent, kind: "review_failed", task: id, reviewOf: current.reviewOf, reopened: Boolean(upstreamReopened), reason: options.reason || undefined });
    }
    return printTask(readTask(repo, id), options.json);
  }

  if (command === "stats") {
    const items = board(repo);
    const byState = {};
    const byRole = {};
    let oldest = null;
    for (const task of items) {
      byState[task.state] = (byState[task.state] || 0) + 1;
      byRole[task.role] = (byRole[task.role] || 0) + 1;
      if (task.state === "pending" && (!oldest || task.createdAt < oldest.createdAt)) oldest = task;
    }
    const summary = { total: items.length, byState, byRole, oldestPending: oldest ? { id: oldest.id, createdAt: oldest.createdAt } : null };
    if (options.json) return process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    process.stdout.write("cards: " + summary.total + "\n");
    for (const [state, count] of Object.entries(byState)) process.stdout.write("  " + state.padEnd(8) + count + "\n");
    if (oldest) process.stdout.write("oldest pending: " + oldest.id + " (" + oldest.createdAt + ")\n");
    return;
  }

  fail("unknown command: " + command, 2);
}

export { run };
