import fs from "node:fs";
import path from "node:path";

/**
 * Role resolution for dispatchers: a role always resolves, it never throws.
 *
 * Three tiers, in order:
 *   1. repo      .hive/roles.yaml has an entry for the role
 *   2. default   the name is one of the built-in roles (adapter dsh, model null,
 *                prompt from .hive/roles/<name>.md when that file exists)
 *   3. synthetic a generated generic contract for any other name, so a card is
 *                never refused because the team has no role config for it
 *
 * The returned object shape is stable and is what the runner/supervisor should
 * consume:
 *
 *   { name, source, adapter, model, prompt, args, stage }
 */

export const DEFAULT_ADAPTER = "dsh";
export const DEFAULT_ROLES = ["coder", "tester", "reviewer", "researcher", "planner", "worker", "queen"];

const SAFE_ROLE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * A deliberately small YAML subset: nested maps, scalars, quoted strings,
 * inline lists and comments. Enough for .hive/roles.yaml, nothing more.
 */
export function parseYaml(text) {
  const root = {};
  const stack = [{ indent: -1, node: root }];
  for (const raw of String(text == null ? "" : text).split("\n")) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim()) continue;
    const indent = line.match(/^\s*/)[0].length;
    const body = line.trim();
    if (body.startsWith("-")) continue;
    const at = body.indexOf(":");
    if (at < 0) continue;
    const key = body.slice(0, at).trim();
    if (!key) continue;
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    const parent = stack[stack.length - 1].node;
    const rest = body.slice(at + 1).trim();
    if (rest === "") {
      const child = {};
      parent[key] = child;
      stack.push({ indent, node: child });
    } else {
      parent[key] = parseScalar(rest);
    }
  }
  return root;
}

function parseScalar(text) {
  const value = String(text).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null" || value === "~") return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  if (value.startsWith("[") && value.endsWith("]")) {
    return value.slice(1, -1).split(",").map((part) => parseScalar(part)).filter((part) => part !== "");
  }
  if (value.startsWith("{") && value.endsWith("}")) return parseFlowMap(value);
  return value;
}

function parseFlowMap(text) {
  const out = {};
  for (const part of splitTop(text.slice(1, -1))) {
    const at = part.indexOf(":");
    if (at < 0) continue;
    out[part.slice(0, at).trim()] = parseScalar(part.slice(at + 1));
  }
  return out;
}

function splitTop(text) {
  const parts = [];
  let current = "";
  let quote = null;
  let depth = 0;
  for (const char of text) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === "[" || char === "{") {
      depth += 1;
      current += char;
    } else if (char === "]" || char === "}") {
      depth -= 1;
      current += char;
    } else if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function repoTop(repo) {
  if (!repo) return null;
  if (typeof repo === "string") return repo;
  return repo.top || repo.repoTop || repo.cwd || null;
}

function readText(file) {
  try {
    if (!file) return null;
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
}

function insideRepo(top, file) {
  if (!top) return false;
  const resolved = path.resolve(top, file);
  const root = path.resolve(top);
  return resolved === root || resolved.startsWith(root + path.sep);
}

function rolePrompt(top, name, explicit) {
  const safeName = SAFE_ROLE_FILE.test(name) ? name : null;
  const candidates = [];
  if (explicit && top && insideRepo(top, explicit)) candidates.push(path.resolve(top, explicit));
  if (safeName && top) candidates.push(path.join(top, ".hive", "roles", safeName + ".md"));
  for (const file of candidates) {
    const text = readText(file);
    if (text !== null) return text;
  }
  return "";
}

function rolesMap(top) {
  if (!top) return {};
  try {
    const file = path.join(top, ".hive", "roles.yaml");
    if (!fs.existsSync(file)) return {};
    const parsed = parseYaml(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function asEntry(value) {
  if (typeof value === "string" && value.trim()) return { adapter: value.trim() };
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  return null;
}

function textOrNull(value) {
  if (value == null || value === "") return null;
  return String(value);
}

function textOr(value, fallback) {
  if (value == null || value === "") return fallback;
  return String(value);
}

function normalizeArgs(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.filter((part) => part != null && part !== "").map(String);
  if (value === "") return [];
  return [String(value)];
}

function syntheticPrompt(name, stage) {
  const lines = [
    'You are acting as "' + name + '" for this repository.',
    "Work only on the task card you were given: read its goal, scope and acceptance, then do the work and report the result.",
  ];
  if (stage) lines.push("Current stage: " + stage + ".");
  lines.push("Edit only the card scope. Report a failure with a concrete reason instead of guessing.");
  return lines.join("\n");
}

/**
 * Resolve a role name against a repository. The first argument is a repoInfo
 * object ({ top }) or a path string. The third argument is either a stage key
 * string or { stage }; the stage is only used by synthetic prompts.
 *
 * Never throws: a missing or malformed roles.yaml, an unreadable prompt file
 * or an unknown role name all resolve to the next tier, ending in synthetic.
 */
export function resolveRole(repo, name, options = {}) {
  const top = repoTop(repo);
  const requested = name == null ? "" : String(name).trim();
  const roleName = requested || "worker";
  let stage = null;
  if (typeof options === "string") stage = options || null;
  else if (options && typeof options === "object" && options.stage != null) stage = String(options.stage);

  const base = {
    name: roleName,
    source: "default",
    adapter: DEFAULT_ADAPTER,
    model: null,
    prompt: "",
    args: [],
    stage: stage || null,
  };

  try {
    const roles = rolesMap(top);
    const entry = Object.prototype.hasOwnProperty.call(roles, roleName) ? asEntry(roles[roleName]) : null;
    if (entry) {
      return {
        ...base,
        source: "repo",
        adapter: textOr(entry.adapter, DEFAULT_ADAPTER),
        model: textOrNull(entry.model),
        prompt: rolePrompt(top, roleName, typeof entry.prompt === "string" ? entry.prompt : null),
        args: normalizeArgs(entry.args),
      };
    }
    if (DEFAULT_ROLES.includes(roleName)) {
      return { ...base, source: "default", prompt: rolePrompt(top, roleName, null) };
    }
    return { ...base, source: "synthetic", prompt: syntheticPrompt(roleName, base.stage) };
  } catch {
    return { ...base, source: "synthetic", prompt: syntheticPrompt(roleName, base.stage) };
  }
}
