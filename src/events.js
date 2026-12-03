import fs from "node:fs";
import path from "node:path";

/** Append one event to .hive/events.jsonl. Best effort, never fatal. */
export function append(repo, event) {
  try {
    fs.mkdirSync(repo.stateDir, { recursive: true });
    fs.appendFileSync(path.join(repo.stateDir, "events.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
  } catch {
    // telemetry must not break a command
  }
}
