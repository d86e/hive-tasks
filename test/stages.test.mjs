import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { add, git, list, makeRepo, tasks } from "./helpers.mjs";
import { resolveRole } from "../src/role.js";

const byId = (dir, id) => list(dir).find((task) => task.id === id);

function events(dir) {
  const file = path.join(dir, ".hive", "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function stageEvents(dir, kind) {
  return events(dir).filter((event) => event.kind === kind);
}

function readyIds(dir, args = []) {
  return JSON.parse(tasks(dir, ["ready", "--json", ...args]).stdout).map((task) => task.id);
}

function writeStages(dir, stages) {
  const file = path.join(dir, "stages.json");
  fs.writeFileSync(file, JSON.stringify(stages));
  return file;
}

function chain(card) {
  return card.stages.map((stage) => stage.key + ":" + stage.state);
}

test("add --stage builds a chain and list --json exposes the stage fields", () => {
  const dir = makeRepo();
  const id = add(dir, [
    "--title", "ship auth",
    "--stage", "coder",
    "--stage", "tester:npm test",
    "--stage", "reviewer:true",
  ]);

  const card = byId(dir, id);
  assert.deepEqual(card.stages.map((stage) => stage.key), ["coder", "tester", "reviewer"]);
  assert.deepEqual(card.stages.map((stage) => stage.role), ["coder", "tester", "reviewer"]);
  assert.equal(card.stages[1].acceptance, "npm test");
  assert.equal(card.stages[2].acceptance, "true");
  assert.equal(card.stages[0].acceptance, undefined);
  assert.deepEqual(chain(card), ["coder:pending", "tester:pending", "reviewer:pending"]);
  assert.equal(card.stage, "coder");
  assert.equal(card.stageState, "pending");
  assert.equal(card.state, "pending");
  assert.equal(card.role, "coder");

  const listed = JSON.parse(tasks(dir, ["list", "--json"]).stdout)[0];
  assert.equal(listed.stage, "coder");
  assert.equal(listed.stageState, "pending");
  assert.equal(listed.stages.length, 3);

  // An acceptance command containing a colon keeps everything after the first.
  const colon = add(dir, ["--title", "colon", "--stage", "tester:npm test -- --grep=a:b"]);
  assert.equal(byId(dir, colon).stages[0].acceptance, "npm test -- --grep=a:b");

  // Keys are derived from roles and stay unique when a role repeats.
  const twice = add(dir, ["--title", "twice", "--stage", "coder", "--stage", "coder"]);
  assert.deepEqual(byId(dir, twice).stages.map((stage) => stage.key), ["coder", "coder-2"]);
});

test("bad stage input is refused without writing a card", () => {
  const dir = makeRepo();
  const both = tasks(dir, ["add", "--title", "both", "--acceptance", "true", "--stage", "coder", "--stages", "x.json"]);
  assert.equal(both.status, 2);
  assert.match(both.stderr, /not both/);

  const emptyRole = tasks(dir, ["add", "--title", "empty", "--acceptance", "true", "--stage", ":accept"]);
  assert.equal(emptyRole.status, 2);
  assert.match(emptyRole.stderr, /needs a role/);

  const badKey = tasks(dir, ["add", "--title", "bad", "--acceptance", "true", "--stages", writeStages(dir, [{ key: "Code!", role: "coder" }])]);
  assert.equal(badKey.status, 2);
  assert.match(badKey.stderr, /key matching/);

  const badOnFail = tasks(dir, ["add", "--title", "bad", "--acceptance", "true", "--stages", writeStages(dir, [{ key: "code", role: "coder", onFail: "nope" }])]);
  assert.equal(badOnFail.status, 2);
  assert.match(badOnFail.stderr, /onFail target is not in this chain/);

  const missingFile = tasks(dir, ["add", "--title", "bad", "--acceptance", "true", "--stages", path.join(dir, "missing.json")]);
  assert.equal(missingFile.status, 2);
  assert.match(missingFile.stderr, /could not read stages file/);

  assert.equal(list(dir).length, 0);
});

test("a chain advances across roles and stays claimable until the last stage", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "staged", "--stage", "coder", "--stage", "tester", "--stage", "reviewer"]);

  assert.deepEqual(readyIds(dir), [id]);
  const ready = JSON.parse(tasks(dir, ["ready", "--json"]).stdout)[0];
  assert.equal(ready.readyRole, "coder");
  assert.deepEqual(readyIds(dir, ["--role", "coder"]), [id]);
  assert.deepEqual(readyIds(dir, ["--role", "tester"]), []);

  assert.equal(tasks(dir, ["claim", id, "--agent", "A"]).status, 0);
  assert.equal(tasks(dir, ["claim", id, "--agent", "B"]).status, 2);
  assert.deepEqual(readyIds(dir), [], "a claimed stage is not ready");

  const first = JSON.parse(tasks(dir, ["done", id, "--json"]).stdout);
  assert.equal(first.state, "pending");
  assert.equal(first.stage, "tester");
  assert.equal(first.stageState, "pending");
  assert.equal(first.nextStage, "tester");
  assert.equal(first.owner, null);
  assert.deepEqual(first.stages.map((stage) => stage.state), ["done", "pending", "pending"]);

  assert.deepEqual(readyIds(dir, ["--role", "coder"]), []);
  assert.deepEqual(readyIds(dir, ["--role", "tester"]), [id]);
  const readyTester = JSON.parse(tasks(dir, ["ready", "--json", "--role", "tester"]).stdout)[0];
  assert.equal(readyTester.readyRole, "tester");

  assert.equal(tasks(dir, ["claim", id, "--agent", "B"]).status, 0);
  const second = JSON.parse(tasks(dir, ["done", id, "--json"]).stdout);
  assert.equal(second.stage, "reviewer");
  assert.equal(second.nextStage, "reviewer");

  assert.equal(tasks(dir, ["claim", id, "--agent", "C"]).status, 0);
  const third = JSON.parse(tasks(dir, ["done", id, "--json"]).stdout);
  assert.equal(third.state, "done");
  assert.equal(third.stage, "reviewer");
  assert.equal(third.stageState, "done");
  assert.equal(third.nextStage, null);
  assert.deepEqual(chain(third), ["coder:done", "tester:done", "reviewer:done"]);

  assert.equal(stageEvents(dir, "stage_done").length, 3);
  assert.equal(stageEvents(dir, "stage_advanced").length, 2);
  assert.deepEqual(stageEvents(dir, "stage_advanced").map((event) => event.stage), ["tester", "reviewer"]);
});

test("claim only accepts the current pending stage", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "gated", "--stage", "coder", "--stage", "tester"]);
  tasks(dir, ["claim", id, "--agent", "A"]);
  assert.equal(tasks(dir, ["claim", id, "--agent", "B"]).status, 2);
  tasks(dir, ["done", id]);

  // Failed at the current stage with no onFail: the card stops, no claim.
  tasks(dir, ["claim", id, "--agent", "B"]);
  assert.equal(tasks(dir, ["fail", id, "--reason", "red"]).status, 0);
  const stopped = byId(dir, id);
  assert.equal(stopped.state, "failed");
  assert.equal(stopped.stageState, "failed");
  assert.equal(tasks(dir, ["claim", id, "--agent", "C"]).status, 2);

  // retry reopens the failed stage without restarting the chain.
  assert.equal(tasks(dir, ["retry", id]).status, 0);
  const retried = byId(dir, id);
  assert.equal(retried.state, "pending");
  assert.equal(retried.stage, "tester");
  assert.equal(retried.stageState, "pending");
  assert.deepEqual(chain(retried), ["coder:done", "tester:pending"]);
  assert.equal(tasks(dir, ["claim", id, "--agent", "C"]).status, 0);
});

test("onFail rewinds to a done target and keeps the card runnable", () => {
  const dir = makeRepo();
  const file = writeStages(dir, [
    { key: "code", role: "coder" },
    { key: "test", role: "tester", onFail: "code" },
    { key: "review", role: "reviewer" },
  ]);
  const id = add(dir, ["--title", "rework", "--stages", file]);

  tasks(dir, ["claim", id, "--agent", "A"]);
  tasks(dir, ["done", id]);
  assert.equal(byId(dir, id).stage, "test");

  tasks(dir, ["claim", id, "--agent", "B"]);
  const failed = tasks(dir, ["fail", id, "--reason", "auth tests failed"]);
  assert.equal(failed.status, 0, failed.stderr);

  const rewound = byId(dir, id);
  assert.equal(rewound.state, "pending");
  assert.equal(rewound.stage, "code");
  assert.equal(rewound.stageState, "pending");
  assert.equal(rewound.owner, null);
  assert.equal(rewound.attempt, 3);
  assert.equal(rewound.reason, "auth tests failed");
  assert.deepEqual(chain(rewound), ["code:pending", "test:failed", "review:pending"]);
  assert.deepEqual(readyIds(dir), [id]);
  assert.equal(JSON.parse(tasks(dir, ["ready", "--json"]).stdout)[0].readyRole, "coder");

  const rewindEvent = stageEvents(dir, "stage_rewound")[0];
  assert.equal(rewindEvent.from, "test");
  assert.equal(rewindEvent.stage, "code");
  assert.equal(rewindEvent.attempt, 3);
  assert.equal(stageEvents(dir, "stage_failed")[0].stage, "test");

  // The chain is intact: code can run again and flow into test.
  assert.equal(tasks(dir, ["claim", id, "--agent", "C"]).status, 0);
  tasks(dir, ["done", id]);
  assert.equal(byId(dir, id).stage, "test");

  // Without a done onFail target there is no rewind: the whole card fails.
  assert.equal(tasks(dir, ["reopen", id, "--stage", "code", "--reason", "reset"]).status, 0);
  assert.equal(tasks(dir, ["reopen", id, "--stage", "test", "--reason", "skip code"]).status, 0);
  const skipped = byId(dir, id);
  assert.equal(skipped.stage, "test");
  assert.equal(skipped.stages.find((stage) => stage.key === "code").state, "pending");
  tasks(dir, ["claim", id, "--agent", "D"]);
  assert.equal(tasks(dir, ["fail", id, "--reason", "red"]).status, 0);
  const stopped = byId(dir, id);
  assert.equal(stopped.state, "failed");
  assert.equal(stopped.stage, "test");
  assert.equal(stopped.stages.find((stage) => stage.key === "code").state, "pending");
});

test("reopen --stage resets a chain, defaulting to the first stage", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "reopen chain", "--stage", "code", "--stage", "test", "--stage", "review"]);
  tasks(dir, ["claim", id, "--agent", "A"]);
  tasks(dir, ["done", id]);
  tasks(dir, ["claim", id, "--agent", "B"]);
  tasks(dir, ["done", id]);
  assert.equal(byId(dir, id).stage, "review");

  const toCode = JSON.parse(tasks(dir, ["reopen", id, "--stage", "code", "--json"]).stdout);
  assert.equal(toCode.state, "pending");
  assert.equal(toCode.stage, "code");
  assert.equal(toCode.stageState, "pending");
  assert.equal(toCode.attempt, 3);
  assert.deepEqual(chain(toCode), ["code:pending", "test:pending", "review:pending"]);
  assert.deepEqual(readyIds(dir, ["--role", "code"]), [id]);

  tasks(dir, ["claim", id, "--agent", "C"]);
  tasks(dir, ["done", id]);
  const toTest = JSON.parse(tasks(dir, ["reopen", id, "--stage", "test", "--json"]).stdout);
  assert.equal(toTest.stage, "test");
  assert.deepEqual(chain(toTest), ["code:done", "test:pending", "review:pending"]);

  const unknown = tasks(dir, ["reopen", id, "--stage", "nope"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no such stage/);

  // The default target is the first stage.
  tasks(dir, ["claim", id, "--agent", "D"]);
  tasks(dir, ["done", id]);
  const reset = JSON.parse(tasks(dir, ["reopen", id, "--json"]).stdout);
  assert.equal(reset.stage, "code");
  assert.deepEqual(chain(reset), ["code:pending", "test:pending", "review:pending"]);
});

test("legacy cards keep one implicit stage and exactly the old behaviour", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "legacy", "--role", "coder"]);

  const card = byId(dir, id);
  assert.equal(card.stage, null);
  assert.equal(card.stageState, null);
  assert.deepEqual(card.stages, []);
  // The stored blob has no stage fields at all; only the JSON view adds them.
  const raw = git(dir, ["cat-file", "blob", "refs/hive/v1/tasks:" + id]);
  const stored = JSON.parse(raw);
  assert.equal("stages" in stored, false);
  assert.equal("stage" in stored, false);
  assert.equal("stageState" in stored, false);

  assert.deepEqual(readyIds(dir), [id]);
  assert.equal(tasks(dir, ["claim", id, "--agent", "A"]).status, 0);
  const done = JSON.parse(tasks(dir, ["done", id, "--json"]).stdout);
  assert.equal(done.state, "done");
  assert.equal(done.nextStage, null);
  assert.equal(done.stage, null);
  assert.equal(done.stageState, null);

  const legacy = add(dir, ["--title", "legacy 2"]);
  assert.equal(tasks(dir, ["claim", legacy, "--agent", "A"]).status, 0);
  assert.equal(tasks(dir, ["fail", legacy, "--reason", "boom"]).status, 0);
  assert.equal(byId(dir, legacy).state, "failed");
  assert.equal(tasks(dir, ["retry", legacy]).status, 0);
  assert.equal(byId(dir, legacy).state, "pending");
  assert.equal(tasks(dir, ["reopen", legacy]).status, 0);
  assert.equal(byId(dir, legacy).state, "pending");
  assert.equal(byId(dir, legacy).attempt, 1, "a pending legacy reopen is a no-op and keeps attempt");
  const lastReopen = events(dir).filter((event) => event.kind === "reopen").at(-1);
  assert.equal(lastReopen.noop, true);
});

test("resolveRole falls back repo -> default -> synthetic and never throws", () => {
  const dir = makeRepo();
  fs.mkdirSync(path.join(dir, ".hive", "roles"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".hive", "roles", "coder.md"), "ROLE-MARKER: keep it small\n");
  fs.writeFileSync(path.join(dir, ".hive", "roles", "tester.md"), "TEST-MARKER: prove it\n");
  fs.writeFileSync(path.join(dir, ".hive", "roles.yaml"), [
    "# role config for the runner",
    "coder:",
    "  adapter: custom",
    "  model: test-model",
    "  args: [--flag, value]",
    "  prompt: .hive/roles/coder.md",
    "queen: {adapter: inline, model: queen-model}",
    "",
  ].join("\n"));

  const repo = { top: dir };
  const coder = resolveRole(repo, "coder");
  assert.deepEqual(Object.keys(coder).sort(), ["adapter", "args", "model", "name", "prompt", "source", "stage"]);
  assert.equal(coder.source, "repo");
  assert.equal(coder.name, "coder");
  assert.equal(coder.adapter, "custom");
  assert.equal(coder.model, "test-model");
  assert.equal(coder.prompt, "ROLE-MARKER: keep it small");
  assert.deepEqual(coder.args, ["--flag", "value"]);
  assert.equal(coder.stage, null);

  const queen = resolveRole(repo, "queen");
  assert.equal(queen.source, "repo");
  assert.equal(queen.adapter, "inline");
  assert.equal(queen.model, "queen-model");

  const tester = resolveRole(repo, "tester");
  assert.equal(tester.source, "default");
  assert.equal(tester.adapter, "dsh");
  assert.equal(tester.model, null);
  assert.equal(tester.prompt, "TEST-MARKER: prove it");
  assert.deepEqual(tester.args, []);

  const worker = resolveRole(repo, "worker");
  assert.equal(worker.source, "default");
  assert.equal(worker.prompt, "");

  const wizard = resolveRole(repo, "wizard", "summon");
  assert.equal(wizard.source, "synthetic");
  assert.equal(wizard.adapter, "dsh");
  assert.equal(wizard.model, null);
  assert.equal(wizard.stage, "summon");
  assert.match(wizard.prompt, /wizard/);
  assert.match(wizard.prompt, /Current stage: summon/);
  assert.deepEqual(wizard.args, []);

  // Unknown names, odd names and a missing repo all resolve, never throw.
  assert.equal(resolveRole(repo, "role with spaces").source, "synthetic");
  assert.equal(resolveRole(repo, "../../etc/passwd").source, "synthetic");
  assert.equal(resolveRole(repo, null).source, "default");
  assert.equal(resolveRole(repo, null).name, "worker");
  assert.equal(resolveRole(path.join(dir, "missing"), "coder").source, "default");
  assert.equal(resolveRole({}, "reviewer").source, "default");

  // Stable: two calls produce the same plain object.
  assert.deepEqual(resolveRole(repo, "coder"), resolveRole(repo, "coder"));
  assert.deepEqual(resolveRole(repo, "wizard", "summon"), resolveRole(repo, "wizard", "summon"));
});

test("show reports the resolved role source and claim never rejects a missing role", () => {
  const dir = makeRepo();
  fs.mkdirSync(path.join(dir, ".hive", "roles"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".hive", "roles.yaml"), "coder:\n  adapter: custom\n");

  const defaultCard = add(dir, ["--title", "default role", "--role", "tester"]);
  const shownDefault = JSON.parse(tasks(dir, ["show", defaultCard, "--json"]).stdout);
  assert.equal(shownDefault.roleSource, "default");
  assert.equal(shownDefault.roleResolved.source, "default");

  const repoCard = add(dir, ["--title", "repo role", "--role", "coder"]);
  const shownRepo = JSON.parse(tasks(dir, ["show", repoCard, "--json"]).stdout);
  assert.equal(shownRepo.roleSource, "repo");
  assert.equal(shownRepo.roleResolved.adapter, "custom");

  const synthetic = add(dir, ["--title", "unknown role", "--role", "wizard"]);
  const shownSynthetic = JSON.parse(tasks(dir, ["show", synthetic, "--json"]).stdout);
  assert.equal(shownSynthetic.roleSource, "synthetic");
  assert.equal(shownSynthetic.roleResolved.source, "synthetic");
  assert.match(shownSynthetic.roleResolved.prompt, /wizard/);
  assert.equal(tasks(dir, ["claim", synthetic, "--agent", "anyone"]).status, 0, "claim must not reject an unknown role");

  // A staged card resolves the role of the stage it is on.
  const staged = add(dir, ["--title", "staged role", "--stage", "wizard", "--stage", "reviewer"]);
  const shownStage = JSON.parse(tasks(dir, ["show", staged, "--json"]).stdout);
  assert.equal(shownStage.stage, "wizard");
  assert.equal(shownStage.roleResolved.name, "wizard");
  assert.equal(shownStage.roleResolved.stage, "wizard");
  assert.equal(shownStage.roleResolved.source, "synthetic");
});

test("done --verify runs the acceptance command of the current stage", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "verify stage", "--stage", "coder:true", "--stage", "tester:true"]);
  tasks(dir, ["claim", id, "--agent", "A"]);
  const first = tasks(dir, ["done", id, "--verify"]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(byId(dir, id).stage, "tester");

  const bad = add(dir, ["--title", "verify fails", "--stage", "coder:false"]);
  tasks(dir, ["claim", bad, "--agent", "A"]);
  const failed = tasks(dir, ["done", bad, "--verify"]);
  assert.equal(failed.status, 1);
  assert.equal(byId(dir, bad).state, "claimed", "a refused acceptance leaves the stage claimed");
  assert.equal(byId(dir, bad).stageState, "claimed");
});
