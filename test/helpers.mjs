import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CLI = path.resolve(import.meta.dirname, "..", "bin", "hive-tasks.js");

export function git(cwd, args, options = {}) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", ...options });
  if (result.status !== 0 && !options.allowFail) {
    throw new Error("git " + args.join(" ") + " failed: " + (result.stderr || result.stdout));
  }
  return result.stdout.trim();
}

export function tasks(cwd, args, { agent, env } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...(agent ? { HIVE_AGENT: agent } : {}), ...(env || {}) },
  });
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "" };
}

export function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ht-test-"));
  git(dir, ["init", "-q", "."]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "a\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  return dir;
}

// add requires --acceptance unless --draft; tests that do not care about the
// requirement get a trivially passing command (tests that check the rule call
// tasks() directly so they see the refusal).
export function add(cwd, args = []) {
  const hasRuleFlag = args.includes("--acceptance") || args.includes("--draft");
  const result = tasks(cwd, ["add", ...(hasRuleFlag ? args : [...args, "--acceptance", "true"])]);
  if (result.status !== 0) throw new Error("add failed: " + result.stderr);
  return result.stdout.split("\n")[0].split(/\s+/)[0];
}

export function list(cwd, args = []) {
  return JSON.parse(tasks(cwd, ["list", "--json", ...args]).stdout);
}
