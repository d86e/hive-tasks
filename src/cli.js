import fs from "node:fs";
import path from "node:path";
import { git, out } from "./git.js";
import { ensureState, repoInfo } from "./repo.js";
import { listRaw, mutate, readTask } from "./store.js";
import { create, isReady, order, transition } from "./task.js";
import { addVerdict, claimLeases, parseTtl, readMode, releaseLeases, toKey } from "./lease.js";
import { append } from "./events.js";

const VERSION = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const USAGE = [
  "hive-tasks " + VERSION,
  "",
  "USAGE",
  "  hive-tasks init                                  create .hive/ and the AGENTS.md section",
  "  hive-tasks add --title T [--role R] [--scope P]... [--after ID]... [--goal G] [--priority N]",
  "  hive-tasks list [--json] [--state S] [--role R]",
  "  hive-tasks show <id> [--json]",
  "  hive-tasks ready [--json] [--limit N] [--role R]",
  "  hive-tasks next [--role R] [--json]              the single best candidate",
  "  hive-tasks claim <id> --agent A [--ttl 5m]       card CAS, then hive leases",
  "  hive-tasks done <id> [--sha S] [--verdict pass|fail]",
  "  hive-tasks fail <id> --reason R",
  "  hive-tasks retry <id>",
  "  hive-tasks block <id> --reason R | unblock <id>",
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
  const out = { args: [], scopes: [], after: [], json: false, reason: null, agent: null, ttl: null, verdict: null, sha: null, state: null, role: null, limit: null, title: null, goal: null, priority: 0, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") out.json = true;
    else if (arg === "--force") out.force = true;
    else if (arg === "--scope") out.scopes.push(value(argv, i++, arg));
    else if (arg === "--after") out.after.push(value(argv, i++, arg));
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
  if (task.goal) process.stdout.write(indent + "goal: " + task.goal + "\n");
}

function run(argv) {
  const command = argv[0];
  const options = parse(argv.slice(1));
  const repo = repoInfo(process.cwd());

  if (!command || command === "-h" || command === "--help" || command === "help") return process.stdout.write(USAGE + "\n");
  if (command === "-V" || command === "--version" || command === "version") return process.stdout.write(VERSION + "\n");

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

  if (command === "add") {
    if (!options.title) fail("--title is required", 2);
    const task = create({
      title: options.title,
      goal: options.goal,
      role: options.role,
      scope: options.scopes,
      after: options.after,
      priority: options.priority,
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
    if (readMode(repo) === "freeze" && !options.force) fail("mode is freeze: no new work (use --force to override)", 2);

    const preview = readTask(repo, id);
    if (!preview) fail("no such task: " + id, 2);
    if (preview.state !== "pending") fail("task " + id + " is " + preview.state, 2);
    if (!isReady(preview, byId(board(repo)), { modeFree: true })) fail("task " + id + " is not ready (dependencies or mode)", 2);

    let claimed = null;
    try {
      mutate(repo, (tasks) => {
        const map = byId(tasks);
        const task = map.get(id);
        if (!task) throw new Error("no such task: " + id);
        if (task.state !== "pending") throw new Error("task " + id + " is " + task.state);
        if (!isReady(task, map, { modeFree: true })) throw new Error("task " + id + " is not ready (dependencies or mode)");
        claimed = transition(task, "claimed", { owner: agent, attempt: (task.attempt || 0) + 1, reason: null });
        return tasks.map((entry) => (entry.id === id ? claimed : entry));
      });
    } catch (error) {
      fail(error.message, 2);
    }

    if (!claimed) fail("could not claim " + id, 2);

    const ttlMs = parseTtl(options.ttl);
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

    const targetState = command === "done" ? "done" : command === "fail" ? "failed" : command === "block" ? "blocked" : "pending";
    const patch = {
      owner: null,
      verdict: command === "done" ? (options.verdict || null) : current.verdict,
      reason: options.reason || null,
    };

    const result = mutate(repo, (tasks) => tasks.map((entry) => (entry.id === id ? transition(entry, targetState, patch) : entry)));
    if (!result.ok) fail("could not update " + id);

    if (current.state === "claimed") releaseLeases(repo, { paths: current.scope, agent: current.owner || agent });
    if (command === "done" && options.verdict && options.sha) {
      addVerdict(repo, { sha: options.sha, result: options.verdict });
    }
    publishPresence(repo, { agent, task: current, state: targetState === "done" ? "idle" : "working", files: [] });
    append(repo, { actor: agent, kind: "task_" + command, task: id, reason: options.reason || undefined });
    return printTask(readTask(repo, id), options.json);
  }

  fail("unknown command: " + command, 2);
}

export { run };
