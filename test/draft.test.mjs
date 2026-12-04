import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { add, git, list, makeRepo, tasks } from "./helpers.mjs";

const byId = (dir, id) => list(dir).find((task) => task.id === id);
const rawCard = (dir, id) => JSON.parse(git(dir, ["cat-file", "blob", "refs/hive/v1/tasks:" + id]));
const readyIds = (dir, args = []) => JSON.parse(tasks(dir, ["ready", "--json", ...args]).stdout).map((task) => task.id);

test("add requires --acceptance unless --draft is passed", () => {
  const dir = makeRepo();
  const refused = tasks(dir, ["add", "--title", "no acceptance"]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /add: --acceptance is required/);
  assert.match(refused.stderr, /--draft/);
  assert.deepEqual(list(dir), [], "a refused add must not write a card");

  // Both exits from the rule work: a command to judge the card, or a draft.
  const accepted = add(dir, ["--title", "has acceptance", "--acceptance", "npm test"]);
  assert.equal(byId(dir, accepted).acceptance, "npm test");
  const draft = add(dir, ["--title", "parked idea", "--draft"]);
  assert.equal(byId(dir, draft).state, "pending");
  assert.equal(byId(dir, draft).acceptance, "");
  assert.equal(list(dir).length, 2);
});

test("add --draft stores draft:true and normal cards omit the key", () => {
  const dir = makeRepo();
  const normal = add(dir, ["--title", "normal"]);
  const draft = add(dir, ["--title", "draft card", "--draft"]);
  const draftWithAcceptance = add(dir, ["--title", "draft with command", "--draft", "--acceptance", "npm test"]);

  assert.equal("draft" in rawCard(dir, normal), false, "a normal blob must not carry the optional key");
  assert.equal(rawCard(dir, draft).draft, true);
  assert.equal(rawCard(dir, draft).state, "pending");
  assert.equal(rawCard(dir, draft).acceptance, "");
  assert.equal(rawCard(dir, draftWithAcceptance).draft, true);
  assert.equal(rawCard(dir, draftWithAcceptance).acceptance, "npm test");

  const listed = list(dir);
  assert.equal(listed.find((task) => task.id === draft).draft, true);
  assert.equal("draft" in listed.find((task) => task.id === normal), false);
  assert.equal(JSON.parse(tasks(dir, ["show", draft, "--json"]).stdout).draft, true);
  assert.match(tasks(dir, ["show", draft]).stdout, /draft: true/);
  assert.match(tasks(dir, ["list"]).stdout, /\[draft\]/);
});

test("drafts are excluded from ready and next and claim refuses them", () => {
  const dir = makeRepo();
  const normal = add(dir, ["--title", "dispatchable", "--role", "coder", "--acceptance", "true", "--priority", "5"]);
  const draft = add(dir, ["--title", "not dispatchable", "--draft", "--priority", "100"]);
  const staged = add(dir, ["--title", "staged draft", "--stage", "coder", "--stage", "tester", "--draft"]);

  // Priority does not smuggle a draft into the queue.
  assert.deepEqual(readyIds(dir), [normal]);
  assert.deepEqual(readyIds(dir, ["--role", "coder"]), [normal]);
  assert.equal(JSON.parse(tasks(dir, ["next", "--json"]).stdout).id, normal);

  for (const id of [draft, staged]) {
    const refused = tasks(dir, ["claim", id, "--agent", "agent-A"]);
    assert.equal(refused.status, 2, id + " must not be claimable");
    assert.match(refused.stderr, /is a draft/);
    assert.match(refused.stderr, /--acceptance/);
    assert.equal(byId(dir, id).state, "pending");
    assert.equal(byId(dir, id).owner, null);
    assert.equal(byId(dir, id).attempt, 0);
  }

  // Once the dispatchable card is gone, the queue is genuinely empty.
  assert.equal(tasks(dir, ["claim", normal, "--agent", "agent-A"]).status, 0);
  assert.equal(tasks(dir, ["done", normal]).status, 0);
  assert.deepEqual(readyIds(dir), []);
  assert.equal(tasks(dir, ["next", "--json"]).stdout.trim(), "null");
});

test("plan rejects every entry without acceptance unless it is a draft, naming the entry", () => {
  const dir = makeRepo();
  const file = path.join(dir, "plan.json");
  fs.writeFileSync(file, JSON.stringify([
    { title: "first entry", acceptance: "true" },
    { title: "second entry", role: "coder" },
  ]));

  const refused = tasks(dir, ["plan", "--file", file]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /plan\[1\]/);
  assert.match(refused.stderr, /second entry/);
  assert.match(refused.stderr, /acceptance is required/);
  assert.deepEqual(list(dir), [], "a rejected plan must not write any card");

  // The first violation is named, not just the last.
  fs.writeFileSync(file, JSON.stringify([{ title: "no command" }, { title: "also no command" }]));
  const firstRefused = tasks(dir, ["plan", "--file", file]);
  assert.equal(firstRefused.status, 2);
  assert.match(firstRefused.stderr, /plan\[0\]/);
  assert.match(firstRefused.stderr, /no command/);
  assert.deepEqual(list(dir), []);
});

test("plan accepts draft:true entries without acceptance and keeps them out of the queue", () => {
  const dir = makeRepo();
  const file = path.join(dir, "plan.json");
  fs.writeFileSync(file, JSON.stringify([
    { key: "impl", title: "implement api", acceptance: "true" },
    { key: "idea", title: "park idea", draft: true },
    { key: "review", title: "review api", acceptance: "true", after: ["impl"] },
  ]));

  const planned = tasks(dir, ["plan", "--file", file]);
  assert.equal(planned.status, 0, planned.stderr);
  const all = list(dir);
  assert.equal(all.length, 3);

  const byTitle = new Map(all.map((task) => [task.title, task]));
  assert.equal(byTitle.get("park idea").draft, true);
  assert.equal(byTitle.get("implement api").draft, undefined);
  assert.equal("draft" in rawCard(dir, byTitle.get("implement api").id), false);

  const impl = byTitle.get("implement api").id;
  assert.deepEqual(readyIds(dir), [impl]);
  assert.deepEqual(readyIds(dir, ["--role", "worker"]), [impl]);
  const refused = tasks(dir, ["claim", byTitle.get("park idea").id, "--agent", "agent-A"]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /is a draft/);
});
