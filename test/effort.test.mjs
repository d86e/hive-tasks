import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { add, git, makeRepo, tasks } from "./helpers.mjs";

function j(dir, args) {
  const result = tasks(dir, args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function raw(dir, id) {
  return JSON.parse(git(dir, ["cat-file", "blob", "refs/hive/v1/tasks:" + id]));
}

function rewriteCard(dir, id, change) {
  const tree = git(dir, ["rev-parse", "refs/hive/v1/tasks"]);
  const next = change(raw(dir, id));
  const blob = git(dir, ["hash-object", "-w", "--stdin"], { input: JSON.stringify(next) });
  const index = dir + "/.git/effort-rewrite-index";
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    git(dir, ["read-tree", tree], { env });
    git(dir, ["update-index", "--add", "--cacheinfo", "100644," + blob + "," + id], { env });
    const updatedTree = git(dir, ["write-tree"], { env });
    git(dir, ["update-ref", "refs/hive/v1/tasks", updatedTree], { env });
  } finally {
    fs.rmSync(index, { force: true });
  }
}

test("add --effort/--model stores the hints in the blob and prints them", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "effort card", "--effort", "high", "--model", "gpt-5.2-codex"]);
  const card = raw(dir, id);
  assert.equal(card.effort, "high");
  assert.equal(card.model, "gpt-5.2-codex");

  const listed = j(dir, ["list", "--json"]).find((task) => task.id === id);
  assert.equal(listed.effort, "high");
  assert.equal(listed.model, "gpt-5.2-codex");

  const shown = j(dir, ["show", id, "--json"]);
  assert.equal(shown.effort, "high");
  assert.equal(shown.model, "gpt-5.2-codex");

  const maxId = add(dir, ["--title", "max effort", "--effort", "max"]);
  assert.equal(raw(dir, maxId).effort, "max");
  assert.equal(j(dir, ["show", maxId, "--json"]).effort, "max");

  // off is the explicit "do not think" alias and is stored verbatim.
  const offId = add(dir, ["--title", "off effort", "--effort", "off"]);
  assert.equal(raw(dir, offId).effort, "off");
  assert.equal(j(dir, ["show", offId, "--json"]).effort, "off");
});

test("a card without hints carries no fields and prints empty strings", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "plain card"]);
  const card = raw(dir, id);
  assert.equal("effort" in card, false);
  assert.equal("model" in card, false);
  const listed = j(dir, ["list", "--json"])[0];
  assert.equal(listed.effort, "");
  assert.equal(listed.model, "");
  const shown = j(dir, ["show", id, "--json"]);
  assert.equal(shown.effort, "");
  assert.equal(shown.model, "");
});

test("add validates the effort level and leaves the board untouched", () => {
  const dir = makeRepo();
  add(dir, ["--title", "existing"]);
  for (const value of ["extreme", "HIGH", "1", "nonee"]) {
    const refused = tasks(dir, ["add", "--title", "bad", "--acceptance", "true", "--effort", value]);
    assert.equal(refused.status, 2, value + " must be refused");
    assert.match(refused.stderr, /effort must be one of none, off, low, medium, high, max/);
  }
  // Empty and omitted both mean "no hint"; empty is not an error.
  const empty = tasks(dir, ["add", "--title", "empty hint", "--acceptance", "true", "--effort", "", "--json"]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(JSON.parse(empty.stdout).effort, "");
  const model = tasks(dir, ["add", "--title", "empty model", "--acceptance", "true", "--model", "", "--json"]);
  assert.equal(model.status, 0, model.stderr);
  assert.equal(JSON.parse(model.stdout).model, "");
  assert.equal(j(dir, ["list", "--json"]).length, 3);
});

test("edit sets and keeps the hints; an empty value does not override", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "editable"]);
  const edited = tasks(dir, ["edit", id, "--effort", "low", "--model", "m-small", "--json"]);
  assert.equal(edited.status, 0, edited.stderr);
  const card = raw(dir, id);
  assert.equal(card.effort, "low");
  assert.equal(card.model, "m-small");
  assert.equal(j(dir, ["show", id, "--json"]).effort, "low");
  assert.equal(tasks(dir, ["edit", id, "--effort", "max"]).status, 0);
  assert.equal(raw(dir, id).effort, "max");
  assert.equal(tasks(dir, ["edit", id, "--effort", "low"]).status, 0);

  // Passing nothing relevant (or an empty value) keeps the existing hints.
  const emptyEffort = tasks(dir, ["edit", id, "--effort", "", "--json"]);
  assert.equal(emptyEffort.status, 0, emptyEffort.stderr);
  assert.equal(raw(dir, id).effort, "low");
  const otherEdit = tasks(dir, ["edit", id, "--title", "renamed", "--json"]);
  assert.equal(otherEdit.status, 0, otherEdit.stderr);
  assert.equal(raw(dir, id).effort, "low");
  assert.equal(raw(dir, id).model, "m-small");

  const events = fs.readFileSync(dir + "/.hive/events.jsonl", "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const editEvent = events.find((event) => event.kind === "task_edit" && event.task === id && event.fields && event.fields.effort);
  assert.ok(editEvent, "the edit event records the changed effort/model fields");
  assert.equal(editEvent.fields.model, true);

  // Invalid values are refused and change nothing.
  for (const value of ["extreme", "HIGH", "2"]) {
    const refused = tasks(dir, ["edit", id, "--effort", value]);
    assert.equal(refused.status, 2, value + " must be refused");
    assert.match(refused.stderr, /effort must be one of none, off, low, medium, high, max/);
    assert.equal(raw(dir, id).effort, "low");
  }
});

test("legacy cards without the hints read as empty", () => {
  const dir = makeRepo();
  const id = add(dir, ["--title", "legacy", "--effort", "medium", "--model", "m"]);
  rewriteCard(dir, id, (card) => {
    const { effort, model, ...rest } = card;
    return rest;
  });
  const card = raw(dir, id);
  assert.equal("effort" in card, false);
  assert.equal("model" in card, false);
  const listed = j(dir, ["list", "--json"])[0];
  assert.equal(listed.effort, "");
  assert.equal(listed.model, "");
  const shown = j(dir, ["show", id, "--json"]);
  assert.equal(shown.effort, "");
  assert.equal(shown.model, "");
});

test("paginated output carries the hints", () => {
  const dir = makeRepo();
  add(dir, ["--title", "one"]);
  const hinted = add(dir, ["--title", "two", "--effort", "none", "--model", "cheap"]);
  add(dir, ["--title", "three"]);
  const page = j(dir, ["list", "--json", "--limit", "3", "--cursor", "0"]);
  assert.equal(page.items.length, 3);
  const card = page.items.find((task) => task.id === hinted);
  assert.equal(card.effort, "none");
  assert.equal(card.model, "cheap");
  assert.equal(page.items.filter((task) => task.id !== hinted).every((task) => task.effort === "" && task.model === ""), true);
});
