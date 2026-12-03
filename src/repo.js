import fs from "node:fs";
import path from "node:path";
import { out } from "./git.js";

export function repoInfo(cwd = process.cwd()) {
  const gitDir = out(["rev-parse", "--absolute-git-dir"], { cwd });
  const top = out(["rev-parse", "--show-toplevel"], { cwd });
  return { cwd, gitDir, top, stateDir: path.join(top, ".hive") };
}

export function ensureState(repo) {
  fs.mkdirSync(path.join(repo.stateDir, "lessons"), { recursive: true });
}

export function relPath(repo, file) {
  return path.relative(repo.top, path.resolve(repo.cwd, file)).split(path.sep).join("/");
}
