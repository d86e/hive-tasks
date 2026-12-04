import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { add, git, list, makeRepo, tasks } from "./helpers.mjs";

const byId = (dir, id) => list(dir).find((task) => task.id === id);
const rawCard = (dir, id) => JSON.parse(git(dir, ["cat-file", "blob", "refs/hive/v1/tasks:" + id]));

function events(dir) {
  const file = path.join(dir, ".hive", "events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function leaseRefs(dir) {
  const refs = git(dir, ["for-each-ref", "refs/hive/v1/lease", "--format=%(refname)"]);
  return refs ? refs.split("\n").filter(Boolean) : [];
}

function leaseBlob(dir, key) {
  return JSON.parse(git(dir, ["cat-file", "blob", "refs/hive/v1/lease/" + key + "/__key__"]));
}

function readyIds(dir) {
  return JSON.parse(tasks(dir, ["ready", "--json"]).stdout).map((task) => task.id);
}

function announce(dir, { agent, task, key }) {
  const started = Date.now();
  const blob = git(dir, ["hash-object", "-w", "--stdin"], {
    input: JSON.stringify({
      v: 1,
      agent,
      task,
      key,
      startedAt: new Date(started).toISOString(),
      expiresAt: new Date(started + 600000).toISOString(),
    }),
  });
  git(dir, ["update-ref", "refs/hive/v1/lease/" + key + "/__key__", blob]);
}

test("edit changes only the fields that were passed", () => {
  const dir = makeRepo();
  const dep = add(dir, ["--title", "dependency"]);
  const id = add(dir, ["--title", "original", "--role", "coder", "--scope", "src/a.ts", "--priority", "1", "--acceptance", "npm test"]);
  const before = byId(dir, id);

  const refused = tasks(dir, ["edit", id]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /at least one field/);

  const edited = tasks(dir, ["edit", id, "--title", "renamed", "--role", "tester", "--priority", "5", "--tag", "+urgent", "--after-set", dep]);
  assert.equal(edited.status, 0, edited.stderr);
  const after = byId(dir, id);
  assert.equal(after.title, "renamed");
  assert.equal(after.role, "tester");
  assert.equal(after.priority, 5);
  assert.deepEqual(after.tags, ["urgent"]);
  assert.deepEqual(after.after, [dep]);
  // Fields that were not passed keep their value.
  assert.deepEqual(after.scope, before.scope);
  assert.equal(after.acceptance, before.acceptance);
  assert.equal(after.goal, before.goal);
  // A metadata edit never moves the lane timestamp.
  assert.equal(after.state, before.state);
  assert.equal(after.stateChangedAt, before.stateChangedAt);
  assert.notEqual(after.updatedAt, before.updatedAt);

  const edit = events(dir).find((event) => event.kind === "task_edit");
  assert.equal(edit.task, id);
  assert.deepEqual(edit.fields, { title: true, role: true, priority: true, tags: true, after: true });
  assert.equal(JSON.stringify(edit).includes("renamed"), false, "the event must not store field values");

  // Tag removal and clearing the dependency list are the same command.
  assert.equal(tasks(dir, ["edit", id, "--tag", "-urgent", "--after-set", ""]).status, 0);
  assert.deepEqual(byId(dir, id).tags, []);
  assert.deepEqual(byId(dir, id).after, []);

  // Unknown dependencies are refused and nothing is written.
  const unknown = tasks(dir, ["edit", id, "--after-set", "no-such-card"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no such task/);
  assert.deepEqual(byId(dir, id).after, []);
});

test("edit only works on pending or failed tasks", () => {
  const dir = makeRepo();
  const claimed = add(dir, ["--title", "in flight", "--acceptance", "true"]);
  assert.equal(tasks(dir, ["claim", claimed, "--agent", "agent-A"]).status, 0);
  const claimedEdit = tasks(dir, ["edit", claimed, "--title", "nope"]);
  assert.equal(claimedEdit.status, 2);
  assert.match(claimedEdit.stderr, /only works on pending or failed tasks/);
  assert.match(claimedEdit.stderr, /done or fail it first/);

  const done = add(dir, ["--title", "finished", "--acceptance", "true"]);
  assert.equal(tasks(dir, ["claim", done, "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["done", done]).status, 0);
  const doneEdit = tasks(dir, ["edit", done, "--title", "nope"]);
  assert.equal(doneEdit.status, 2);
  assert.match(doneEdit.stderr, /reopen it first/);

  const failed = add(dir, ["--title", "retryable", "--acceptance", "true"]);
  assert.equal(tasks(dir, ["claim", failed, "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["fail", failed, "--reason", "boom"]).status, 0);
  assert.equal(tasks(dir, ["edit", failed, "--title", "still editable"]).status, 0);
  assert.equal(byId(dir, failed).title, "still editable");
});

test("edit validates integer priorities, dependency cycles and the superseded flag", () => {
  const dir = makeRepo();
  const a = add(dir, ["--title", "a", "--acceptance", "true"]);
  const b = add(dir, ["--title", "b", "--acceptance", "true"]);

  const fractional = tasks(dir, ["edit", a, "--priority", "1.5"]);
  assert.equal(fractional.status, 2);
  assert.match(fractional.stderr, /--priority must be an integer/);

  assert.equal(tasks(dir, ["edit", b, "--after-set", a]).status, 0);
  const cycle = tasks(dir, ["edit", a, "--after-set", b]);
  assert.equal(cycle.status, 2);
  assert.match(cycle.stderr, /dependency cycle/);
  assert.deepEqual(byId(dir, a).after, []);
  assert.equal(tasks(dir, ["edit", b, "--after-set", ""]).status, 0);

  const before = byId(dir, a);
  const retired = tasks(dir, ["edit", a, "--superseded", "--reason", "old plan"]);
  assert.equal(retired.status, 0, retired.stderr);
  const superseded = byId(dir, a);
  assert.equal(superseded.superseded, true);
  assert.equal(superseded.supersededReason, "old plan");
  assert.equal(superseded.state, "pending");
  assert.equal(superseded.stateChangedAt, before.stateChangedAt);
  assert.deepEqual(readyIds(dir), [b]);

  const revived = tasks(dir, ["edit", a, "--no-superseded"]);
  assert.equal(revived.status, 0, revived.stderr);
  const restored = byId(dir, a);
  assert.equal("superseded" in restored, false);
  assert.equal("supersededReason" in restored, false);
  assert.equal("replacedBy" in restored, false);
  assert.deepEqual(readyIds(dir).sort(), [a, b].sort());
});

test("editing scope keeps the task's announcements in sync", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "scoped", "--scope", "src/a.ts", "--acceptance", "true"]);
  // A claim of this task left an announcement behind (for example an expired one).
  announce(dir, { agent: "agent-A", task: id, key: "src/a.ts" });
  assert.deepEqual(leaseRefs(dir), ["refs/hive/v1/lease/src/a.ts/__key__"]);
  const before = byId(dir, id);

  const edited = tasks(dir, ["edit", id, "--scope-add", "src/b.ts", "--scope-remove", "src/a.ts"]);
  assert.equal(edited.status, 0, edited.stderr);
  assert.deepEqual(byId(dir, id).scope, ["src/b.ts"]);
  assert.equal(byId(dir, id).stateChangedAt, before.stateChangedAt);
  assert.deepEqual(leaseRefs(dir), ["refs/hive/v1/lease/src/b.ts/__key__"]);
  const announced = leaseBlob(dir, "src/b.ts");
  assert.equal(announced.agent, "agent-A");
  assert.equal(announced.task, id);

  // A non-scope edit leaves the announcement board alone.
  assert.equal(tasks(dir, ["edit", id, "--title", "renamed"]).status, 0);
  assert.deepEqual(leaseRefs(dir), ["refs/hive/v1/lease/src/b.ts/__key__"]);

  const edit = events(dir).find((event) => event.kind === "task_edit" && event.task === id);
  assert.deepEqual(edit.fields, { scope: true });
});

test("edit refuses an empty acceptance and only a draft may clear it", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "judged", "--acceptance", "npm test"]);

  const empty = tasks(dir, ["edit", id, "--acceptance", ""]);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /--acceptance must not be empty/);
  assert.equal(byId(dir, id).acceptance, "npm test");

  const cleared = tasks(dir, ["edit", id, "--acceptance", "-"]);
  assert.equal(cleared.status, 2);
  assert.match(cleared.stderr, /only a draft card can clear its acceptance/);

  assert.equal(tasks(dir, ["edit", id, "--acceptance", "npm run build"]).status, 0);
  assert.equal(byId(dir, id).acceptance, "npm run build");

  const draft = add(dir, ["--title", "idea", "--draft"]);
  assert.equal(byId(dir, draft).draft, true);
  const clearedDraft = tasks(dir, ["edit", draft, "--acceptance", "-"]);
  assert.equal(clearedDraft.status, 0, clearedDraft.stderr);
  assert.equal(byId(dir, draft).acceptance, "");
  assert.equal(byId(dir, draft).draft, true);
  assert.equal(rawCard(dir, draft).acceptance, "");

  assert.equal(tasks(dir, ["edit", draft, "--acceptance", "npm test"]).status, 0);
  assert.equal(byId(dir, draft).acceptance, "npm test");
});

test("split with a JSON array supersedes the parent and creates acceptable cards", () => {
  const dir = makeRepo();
  const parent = add(dir, ["--title", "auth card", "--role", "coder", "--scope", "src/a.ts", "--acceptance", "npm test", "--priority", "2", "--tag", "api"]);
  const before = byId(dir, parent);
  const into = JSON.stringify([
    { title: "schema", scope: ["src/schema.ts"], acceptance: "npm test -- schema" },
    { title: "api", role: "tester" },
  ]);

  const split = tasks(dir, ["split", parent, "--into", into, "--reason", "smaller cards"]);
  assert.equal(split.status, 0, split.stderr);

  const parentCard = byId(dir, parent);
  assert.equal(parentCard.state, "pending");
  assert.equal(parentCard.superseded, true);
  assert.equal(parentCard.supersededReason, "smaller cards");
  assert.equal(parentCard.stateChangedAt, before.stateChangedAt);

  const cards = list(dir).filter((task) => task.id !== parent);
  assert.equal(cards.length, 2);
  const schema = cards.find((card) => card.title === "schema");
  const api = cards.find((card) => card.title === "api");
  assert.equal(parentCard.replacedBy, schema.id);
  assert.equal(schema.role, "coder");
  assert.deepEqual(schema.scope, ["src/schema.ts"]);
  assert.equal(schema.acceptance, "npm test -- schema");
  assert.equal(schema.priority, 2);
  assert.deepEqual(schema.tags, ["api"]);
  assert.equal(api.role, "tester");
  assert.deepEqual(api.scope, ["src/a.ts"]);
  assert.equal(api.acceptance, "npm test");
  assert.deepEqual(api.after, []);
  assert.deepEqual(readyIds(dir).sort(), cards.map((card) => card.id).sort());

  const event = events(dir).find((entry) => entry.kind === "task_split");
  assert.equal(event.task, parent);
  assert.deepEqual(event.cards.sort(), cards.map((card) => card.id).sort());
  assert.equal(event.kept, false);
  assert.equal(event.replacedBy, schema.id);

  // --json returns { task, cards }.
  const other = add(dir, ["--title", "second parent", "--acceptance", "true"]);
  const jsonSplit = tasks(dir, ["split", other, "--into", JSON.stringify([{ title: "one" }, { title: "two" }]), "--json"]);
  assert.equal(jsonSplit.status, 0, jsonSplit.stderr);
  const payload = JSON.parse(jsonSplit.stdout);
  assert.deepEqual(Object.keys(payload).sort(), ["cards", "task"]);
  assert.equal(payload.task.id, other);
  assert.equal(payload.cards.length, 2);
});

test("split --keep keeps the parent and gates the cards on it", () => {
  const dir = makeRepo();
  const parent = add(dir, ["--title", "big card", "--acceptance", "npm test"]);
  const split = tasks(dir, ["split", parent, "--keep", "--into", JSON.stringify([{ title: "alpha" }, { title: "beta" }])]);
  assert.equal(split.status, 0, split.stderr);

  const parentCard = byId(dir, parent);
  assert.equal(parentCard.state, "pending");
  assert.equal(parentCard.superseded, undefined);
  const cards = list(dir).filter((task) => task.id !== parent);
  assert.deepEqual(cards.map((card) => card.title).sort(), ["alpha", "beta"]);
  for (const card of cards) assert.deepEqual(card.after, [parent]);

  assert.deepEqual(readyIds(dir), [parent], "a kept parent is still the card to work");
  assert.equal(tasks(dir, ["claim", parent, "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["done", parent]).status, 0);
  assert.deepEqual(readyIds(dir).sort(), cards.map((card) => card.id).sort());

  const event = events(dir).find((entry) => entry.kind === "task_split");
  assert.equal(event.kept, true);
  assert.equal("replacedBy" in event, false);
});

test("split refuses claimed or done parents and bad --into input", () => {
  const dir = makeRepo();
  const claimed = add(dir, ["--title", "busy", "--acceptance", "true"]);
  assert.equal(tasks(dir, ["claim", claimed, "--agent", "agent-A"]).status, 0);
  const claimedSplit = tasks(dir, ["split", claimed, "--into", JSON.stringify([{ title: "a" }, { title: "b" }])]);
  assert.equal(claimedSplit.status, 2);
  assert.match(claimedSplit.stderr, /only works on pending or failed tasks/);

  const done = add(dir, ["--title", "finished", "--acceptance", "true"]);
  assert.equal(tasks(dir, ["claim", done, "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["done", done]).status, 0);
  const doneSplit = tasks(dir, ["split", done, "--into", JSON.stringify([{ title: "a" }, { title: "b" }])]);
  assert.equal(doneSplit.status, 2);
  assert.match(doneSplit.stderr, /reopen it first/);

  const parent = add(dir, ["--title", "valid parent", "--acceptance", "true"]);
  const notJson = tasks(dir, ["split", parent, "--into", "not json"]);
  assert.equal(notJson.status, 2);
  assert.match(notJson.stderr, /must be a JSON array/);
  const single = tasks(dir, ["split", parent, "--into", JSON.stringify([{ title: "only one" }])]);
  assert.equal(single.status, 2);
  assert.match(single.stderr, /at least two entries/);
  const noTitle = tasks(dir, ["split", parent, "--into", JSON.stringify([{ scope: ["src/a.ts"] }, { title: "ok" }])]);
  assert.equal(noTitle.status, 2);
  assert.match(noTitle.stderr, /needs a non-empty title/);
  const badDep = tasks(dir, ["split", parent, "--into", JSON.stringify([{ title: "a", after: ["no-such-card"] }, { title: "b" }])]);
  assert.equal(badDep.status, 2);
  assert.match(badDep.stderr, /no such task/);
  const selfDep = tasks(dir, ["split", parent, "--into", JSON.stringify([{ title: "a", after: [parent] }, { title: "b" }])]);
  assert.equal(selfDep.status, 2);
  assert.match(selfDep.stderr, /cannot depend on the task being split/);

  const draft = add(dir, ["--title", "idea", "--draft"]);
  const noAcceptance = tasks(dir, ["split", draft, "--into", JSON.stringify([{ title: "a" }, { title: "b" }])]);
  assert.equal(noAcceptance.status, 2);
  assert.match(noAcceptance.stderr, /needs an acceptance command/);
});

test("supersede retires a task without touching its lane and stats counts it separately", () => {
  const dir = makeRepo();
  const replacement = add(dir, ["--title", "new plan", "--acceptance", "true"]);
  const id = add(dir, ["--title", "old plan", "--acceptance", "true"]);
  const before = byId(dir, id);

  const superseded = tasks(dir, ["supersede", id, "--reason", "replaced by a finer plan", "--replaced-by", replacement]);
  assert.equal(superseded.status, 0, superseded.stderr);
  const after = byId(dir, id);
  assert.equal(after.state, "pending");
  assert.equal(after.superseded, true);
  assert.equal(after.supersededReason, "replaced by a finer plan");
  assert.equal(after.replacedBy, replacement);
  assert.equal(after.stateChangedAt, before.stateChangedAt);
  assert.deepEqual(readyIds(dir), [replacement]);

  const claimed = tasks(dir, ["claim", id, "--agent", "agent-A"]);
  assert.equal(claimed.status, 2);
  assert.match(claimed.stderr, /is superseded/);
  assert.match(claimed.stderr, new RegExp("replaced by " + replacement));

  const stats = JSON.parse(tasks(dir, ["stats", "--json"]).stdout);
  assert.equal(stats.total, 2);
  assert.equal(stats.superseded, 1);
  assert.deepEqual(stats.byState, { pending: 1 });
  assert.deepEqual(stats.byRole, { worker: 1 });
  assert.equal(stats.oldestPending.id, replacement);

  const event = events(dir).find((entry) => entry.kind === "task_supersede");
  assert.equal(event.task, id);
  assert.equal(event.reason, "replaced by a finer plan");
  assert.equal(event.replacedBy, replacement);

  const missingReason = tasks(dir, ["supersede", replacement]);
  assert.equal(missingReason.status, 2);
  assert.match(missingReason.stderr, /needs --reason/);
  const unknown = tasks(dir, ["supersede", replacement, "--reason", "x", "--replaced-by", "no-such-card"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no such task/);
  const again = tasks(dir, ["supersede", id, "--reason", "again"]);
  assert.equal(again.status, 2);
  assert.match(again.stderr, /already superseded/);
});

test("a superseded done task is counted as superseded, not done", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "finished", "--acceptance", "true"]);
  assert.equal(tasks(dir, ["claim", id, "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["done", id]).status, 0);
  assert.equal(JSON.parse(tasks(dir, ["stats", "--json"]).stdout).byState.done, 1);

  assert.equal(tasks(dir, ["supersede", id, "--reason", "obsolete"]).status, 0);
  const stats = JSON.parse(tasks(dir, ["stats", "--json"]).stdout);
  assert.equal(stats.superseded, 1);
  assert.equal(stats.byState.done, undefined);
  assert.equal(byId(dir, id).state, "done");
  assert.match(tasks(dir, ["list"]).stdout, /\[superseded\]/);
});
