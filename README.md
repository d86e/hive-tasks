# hive-tasks

**English** · [简体中文](README.zh-CN.md)

[![CI](https://github.com/d86e/hive-tasks/actions/workflows/ci.yml/badge.svg)](https://github.com/d86e/hive-tasks/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**When several agents share a repository, "what is left to do, in what order, and who is doing it" lives in a chat prompt and dies with the session. hive-tasks makes it a query: every unit of work is a task in one git tree, behind one ref, with a state machine, optional stage chains, dependencies and a role.**

```
refs/hive/v1/tasks      -> tree
  auth-token-a1b2       -> blob (the task)
```

No server, no database, no queue process. A claim is a compare-and-swap on that one ref, so exactly one agent wins a task; the paths it touches are announced on the [hive-consensus](https://github.com/d86e/hive-consensus) board, where overlaps are visible information rather than a refusal.

> ~1,600 lines, zero dependencies, Node.js >= 22.19, git >= 2.40

**Built for**: agent teams that already coordinate with hive; a queen that hands out work; a dispatcher that needs a stable list instead of a conversation.

**Not built for**: single-agent projects; anyone who wants a scheduler (this package never starts an agent); work that has no shared repository.

---

## The problem

An agent crashes mid-run. Was task 4 done? Nobody knows. Another agent finishes a task and the queen's list is stale. Two agents pick up "the tests" because both read the same paragraph.

A task fixes that: it has an id, a state, an owner, an attempt count and a verdict. The answer to "what is left" is a command, not a memory.

## Install

hive-tasks needs Node.js >= 22.19 and git >= 2.40. `init` creates `.hive/` and adds a
short hive-tasks section to `AGENTS.md`:

```bash
npx hive-tasks init
npx hive-tasks add --title "auth takes an object" --role coder --scope src/auth.ts --acceptance "npm test -- auth"
```

`--acceptance` is required for every task that is not a draft: a task has to say how it
will be judged.

## 60-second demo

```bash
$ hive-tasks add --title "auth takes an object" --role coder --scope src/auth.ts --acceptance "npm test -- auth"
auth-takes-an-object-dea2  [pending]  auth takes an object
  role: coder   owner: -   attempt: 0
  scope: src/auth.ts

$ hive-tasks ready
auth-takes-an-object-dea2         pending  coder      auth takes an object

$ hive-tasks claim auth-takes-an-object-dea2 --agent agent-A
auth-takes-an-object-dea2  [claimed]  auth takes an object
  role: coder   owner: agent-A   attempt: 1
  scope: src/auth.ts

$ hive-tasks claim auth-takes-an-object-dea2 --agent agent-B
hive-tasks: task auth-takes-an-object-dea2 is claimed      # exit 2

$ hive-tasks add --title "token tests" --role tester --after auth-takes-an-object-dea2 --acceptance "npm test -- token"
$ hive-tasks ready
Nothing ready.

$ hive-tasks done auth-takes-an-object-dea2 --verdict pass
$ hive-tasks ready
token-tests-ba66                  pending  tester     token tests
```

## Commands

| Command | Effect |
| --- | --- |
| init | create .hive/ and the hive-tasks section in AGENTS.md |
| add --title T (--acceptance CMD \| --draft) [--role R] [--scope P] [--after ID] [--review-of ID] [--tag T] [--priority N] [--goal G] [--effort none\|off\|low\|medium\|high\|max] [--model M] [--stage ROLE[:ACCEPTANCE]] [--stages FILE] | create a task; --acceptance is required unless --draft; --review-of links it to the task it tests; --stage/--stages build a stage chain |
| edit <id> [--title T] [--scope-add P] [--scope-remove P] [--acceptance CMD] [--priority N] [--after-set ID,ID] [--tag +T/-T] [--role R] [--effort none\|off\|low\|medium\|high\|max] [--model M] [--superseded\|--no-superseded] | change only the fields you pass, on a pending or failed task; an empty --acceptance is refused and --acceptance - clears it on a draft; a scope edit syncs the task's announcements |
| split <id> --into '<json array>' [--keep] [--reason R] [--json] | replace a task with finer tasks; the parent is marked superseded unless --keep keeps it and gates the tasks on it |
| supersede <id> --reason R [--replaced-by ID] | retire a task without done/failed; it leaves ready, next and claim |
| list [--state S] [--role R] [--json] [--limit N] [--cursor C] [--include-superseded] | every task, or one server-side live page (`{ items, total, cursor, hasMore, skipped }`) newest stateChangedAt first; superseded tasks are hidden unless --include-superseded |
| show <id> [--json] | one task, its stage chain, the draft and superseded flags, and the resolved role source |
| ready [--limit N] [--role R] [--json] | pending, non-draft, non-superseded tasks whose dependencies are done, ordered by priority then age |
| next [--role R] [--json] | the single best candidate |
| claim <id> --agent A [--ttl 5m] | task CAS, then announce the scope paths on the hive-consensus board |
| claim-many --agent A --ids id,id,... [--ttl 5m] [--json] | claim several cards in one board CAS; already-claimed, unknown or not-ready ids come back as `skipped`, not errors |
| renew <id> [--ttl 5m] | extend a claim so a long but healthy run is not recovered mid-flight |
| done <id> [--sha S] [--verdict pass\|fail] [--verify] | finish, release the claim's announcements, record resultCommit; on a staged task it opens the next stage; --verify runs the current stage acceptance first |
| plan --file plan.json | create a whole dependency tree in one transaction; entries take title, key, acceptance (or "draft": true), role, scope, after, priority, tags, goal and stages |
| fail <id> --reason R | failure is data: attempt stays; a stage with a done onFail target rewinds instead |
| retry <id> [--stage KEY] | failed back to pending (or reset a chain to KEY) |
| reopen <id> [--reason R] [--agent A] [--stage KEY] | every state back to pending; clears owner, claim, result and verdict, attempt + 1; releases the claim's announcements; a staged task resets to KEY (default the first stage) |
| rm <id> [--force] [--json] | delete a pending/failed/done task; a claimed task is refused (exit 2) unless --force, which releases its announcements first |
| counts [--json] | live per-state counts, `live`, the superseded count and the oldest pending task, from the lightweight index |
| reindex [--json] | rebuild and persist the derived task index; read commands never write it |
| gc --archive --before ISO [--keep-events-mb N] [--json], gc --list [--json] | archive settled history into write-once batch refs, rotate the event log, drop run/announcement refs of archived tasks and pack refs; refuses while a task is claimed |
| stats [--json] | counts by state and role, plus the oldest pending task (index-backed) |

Exit codes: 0 success, 1 internal error (including a `gc --archive` refused while a task
is claimed), 2 refused (already claimed, wrong state, unknown task, dependency missing,
mode freeze, invalid stage chain, missing --acceptance, draft claim, invalid gc flags).

## Timestamps

Each task stores `stateChangedAt`, the ISO time it last really moved lane or stage (lane =
state plus current stage and stage state). Claiming a pending task, done, fail, retry,
reopen and stage transitions move it when they change the lane, including a stage advance
that keeps the task pending. Anything that leaves the lane alone — renew, an external
title or goal edit, or reclaiming an expired claim while the task stays claimed — leaves
it unchanged. list, ready, next and show JSON expose it; tasks written before 1.8.1 have
no such field and readers fall back to `updatedAt`.

## Resource keys

scope entries are usually paths, but the announcement layer does not care: any stable
string works. Use a prefix for shared things that are not files:

~~~bash
hive-tasks add --title "run the dev server" --acceptance "curl -sf localhost:3000/health" --scope src/web --scope resource:port:3000
hive-tasks add --title "migrate"            --acceptance "npm run migrate:verify" --scope resource:db:dev
~~~

Two tasks that name the same resource can be claimed at the same time: the claim
announces the key and reports an existing live announcement as an overlap. Nothing else
is required: no daemon watches ports, and no claim is refused because of one.

## Reasoning hints

A task can carry two optional hints for the agent that will work it: `effort`
(`none`, `off`, `low`, `medium`, `high`, `max`) and a free-form `model` string. Set them on creation
with `--effort`/`--model`, or later with `edit` while the task is pending or failed. An
empty value means "no hint" on add and "do not override" on edit.

~~~bash
$ hive-tasks add --title "refactor auth" --acceptance "npm test -- auth" --effort high --model gpt-5.2-codex
~~~

The hints are stored in the task blob and printed by `list`, `show`, paginated list and
`ready --json`. They are metadata only: dispatch, readiness and claim never read them,
and tasks written before 1.14.0 (or without a hint) read as empty strings.

## Stats
## Stats

~~~bash
hive-tasks stats
hive-tasks stats --json
~~~

Counts by state and role, plus the oldest pending task. Superseded tasks keep their
lane but are counted separately: `superseded` in the JSON and its own line in the text
output; they are not part of byState/byRole or the oldest pending task.

## Pagination and counts

Large boards are served a page at a time. `--limit` and/or `--cursor` switch
`list` into server-side pagination:

~~~bash
$ hive-tasks list --json --state pending --limit 50 --cursor 0
{ "items": [ ... ], "total": 1234, "cursor": 50, "hasMore": true, "skipped": 0 }
$ hive-tasks list --json --state pending --limit 50 --cursor 50   # next page
~~~

- rows are ordered by `stateChangedAt` descending, ties broken by id so a walk is
  deterministic;
- `cursor` is the numeric offset printed by the previous page; `--limit` and
  `--cursor` only accept decimal integers in their documented ranges (`0x10`, `1e1`,
  `+3`, `2.0`, a padded `" 5 "` and `-0` are refused);
- `total` is the filtered live count, so the caller knows how many pages remain;
- superseded tasks are hidden by default, so the page total matches `counts`;
  `--include-superseded` returns the inventory view instead;
- only the page's tasks are read from git; filtering, ordering and the total come from
  a lightweight index (`refs/hive/v1/tasks-index`). Read commands never write that
  index — a missing/stale/corrupt one is rebuilt in memory for that command and
  `reindex` persists it; a read-only checkout with no usable index fails with a clear
  error. A row whose task id disagrees with the tree entry is counted in `skipped`
  (and `show` refuses it) instead of disappearing silently.

The temporary `GIT_INDEX_FILE` used by a board write lives under the system temp
directory, not `.hive/`, and is removed on success and on failures. A command start
also sweeps stale temp index files older than ten minutes whose pid is dead, so a
killed writer cannot grow a pile of binary index files in the repository.

A `list` without `--limit`/`--cursor` keeps returning the full array. `counts --json`
returns the per-state numbers from that index without parsing any task:

~~~bash
$ hive-tasks counts --json
{ "total": 1234, "live": 1232, "byState": { "pending": 1200, "claimed": 3, "done": 30, "failed": 1 },
  "superseded": 2, "oldestPending": { "id": "auth-token-a1b2", "createdAt": "..." } }
~~~

`show <id> --json` reads exactly that one task blob. `stats` keeps its older shape
(byState, byRole, superseded, oldestPending) and is index-backed too. `ready` and `next`
are index-backed as well: dependencies, draft/superseded/fix flags, stage readiness,
reclaim expiry and queue order come from the index, so a dispatcher on a 100k-task board
no longer scans every task.

## How a claim works

1. the task CAS moves pending -> claimed in the task tree (one winner per task). If every
   CAS retry loses to another writer the claim exits 1 with a contention message and
   announces nothing; events and presence refs are written only after the task persists;
2. every scope path is announced on the hive-consensus announcement board; the latest
   announcement wins and a live announcement by another agent is reported as an
   overlap;
3. done, fail, reopen and rm --force release the announcements their claim owns.

`claim-many --agent A --ids a,b,c [--ttl 5m]` performs the same CAS for several cards at
once: every claimable id is computed in one pass and committed in one new tree, then each
claim is announced. Already-claimed, unknown, draft/superseded or not-ready ids are
reported as `skipped` (the command still exits 0); if the board CAS is lost the whole
command exits 1 and changes nothing. `--json` returns `{ results, claimed, skipped }`.

Announcements never refuse a task: two agents may hold two tasks whose scope overlaps,
which is exactly what the queue must allow. merge-on-commit reconciles the two edits at
commit time; the task is the authority, the announcement is visibility for the board.

## Editing, splitting and superseding tasks

`edit` changes only the fields you pass, and only on a pending or failed task (a claimed
task must be done or failed first, a done task reopened first):

~~~bash
$ hive-tasks edit auth-takes-an-object-dea2 --title "auth takes options" --tag +api --priority 5
$ hive-tasks edit auth-takes-an-object-dea2 --scope-add src/token.ts --scope-remove src/legacy.ts
$ hive-tasks edit auth-takes-an-object-dea2 --after-set schema-migration-7c1d
$ hive-tasks edit idea-1a2b --acceptance -              # only a draft may clear its acceptance
$ hive-tasks edit old-plan-1a2b --superseded --reason "replaced"   # or --no-superseded
~~~

An empty `--acceptance` is refused; `--acceptance -` clears it on a draft task.
`--priority` must be an integer, `--after-set` refuses a dependency cycle, and a scope
edit keeps the task's announcements in sync: added paths are announced under the task's
announcer (or the editor) and removed paths that a claim of this task wrote are released.
The edit event stores `{ task, fields }` where `fields` names the changed fields, never
their values, and stateChangedAt does not move because the lane did not change.

`split` replaces one task with at least two finer tasks given as a JSON array:

~~~bash
$ hive-tasks split auth-takes-an-object-dea2 --into '[
    { "title": "auth schema", "scope": ["src/schema.ts"], "acceptance": "npm test -- schema" },
    { "title": "auth api", "role": "tester" }
  ]'
~~~

Each entry takes title (required), role, scope, acceptance and after; missing fields are
inherited from the parent, and every resulting task must have an acceptance command. The
parent is marked superseded (its lane is unchanged) and `replacedBy` points at the first
new task; `--keep` keeps the parent and makes every task list it in `after`, so the tasks
only become ready after the parent is done. `--json` returns `{ task, cards }`; the
task_split event records the parent and task ids. A claimed or done task cannot be split,
and splitting an already superseded task is refused.

`supersede <id> --reason R [--replaced-by ID]` retires a task without changing its lane:
it is excluded from ready, next and claim, and stats counts it separately. A superseded
task is a flag, not a fifth state: its pending/failed/done/claimed lane is unchanged.

## When an agent dies

Every claim carries claimedUntil (the --ttl, 5 minutes by default). Once it passes, the
task is **reclaimable**: the next agent that claims it takes over as if the task were
pending, incrementing attempt. No operator and no manual cleanup:

~~~bash
$ hive-tasks claim slow-task-1a2b --agent agent-A --ttl 1s
$ # agent A dies here
$ sleep 2
$ hive-tasks claim slow-task-1a2b --agent agent-B     # attempt 2, owner agent-B
~~~

A long but healthy run calls renew to keep its claim.

## Archiving old tasks

`gc --archive --before <ISO-8601> [--keep-events-mb N] [--json]` moves settled history out
of the live board. A task is archivable when it is terminal (done, failed, or the
superseded flag), its last lane change is older than `--before`, and no task that stays on
the board references it in `after` or `reviewOf`; dependency protection is transitive.

~~~bash
$ hive-tasks gc --archive --before 2026-11-01T00:00:00Z --json
{ "archivedTasks": 42, "archivedEventsBytes": 1048576, "keptTasks": 17,
  "batch": { "ref": "refs/hive/v1/archive/2026-12-07T15-45-50-829Z", ... } }
~~~

- the selected task blobs become one write-once tree at
  `refs/hive/v1/archive/<utc-timestamp>` and are removed from `refs/hive/v1/tasks`;
- `refs/hive/v1/archive-index` maps every archived id to `{ ref, path }` so an archived
  task can be read later with `git cat-file blob <ref>:<id>`;
- the command refuses (exit 1) while any task is claimed: pause the runner, then release
  or reopen the claim before archiving;
- `--keep-events-mb N` (default 4) keeps the newest N MiB of `.hive/events.jsonl`; older
  complete lines are gzip-compressed into the same batch as `events.jsonl.gz` and the
  live log is rewritten atomically, so it cannot grow without bound;
- `archivedEventsBytes` counts the event-log bytes moved out, `keptTasks` is the board
  size after the run; a second run with the same cutoff creates no batch (idempotent);
- after a batch is written gc also deletes `refs/hive/v1/runs/<id>` for each archived task,
  drops its expired lease announcements and stale board presence refs, then runs
  `git pack-refs --all --prune`; a failed ref deletion is reported in `warnings` and a
  failed pack-refs only warns, never failing the archive;
- `gc --list [--json]` lists the batches.

Where this fits in the wider day-two map (lesson decay, cross-repo watches):
[hive docs/OPERATIONS.md](https://github.com/d86e/hive/blob/main/docs/OPERATIONS.md).

## Deleting a task
## Deleting a task

Remove a task that should not stay on the board:

~~~bash
$ hive-tasks rm stale-task-1a2b
stale-task-1a2b  deleted  [pending]  stale task

$ hive-tasks rm working-task-9f8e
hive-tasks: task working-task-9f8e is claimed by agent-A; release or reopen it first, or use --force   # exit 2
$ hive-tasks rm working-task-9f8e --force     # releases the claim's announcements, then deletes
~~~

pending, failed and done tasks are deletable, and so is a draft task (draft is a flag,
not a state). A claimed task is protected on purpose: delete it with --force, which
releases exactly that claim's announcements first, so no announcement is stranded. An
unknown id is exit 2, and a second delete reports "no such task" instead of pretending to
succeed.

## Acceptance and freeze

Every new task must carry an acceptance command, or be created as a draft. The command is
**not** executed by default, because a task is repository content and executing it would
mean running code someone else pushed:

~~~bash
$ hive-tasks add --title "auth takes an object" --acceptance "npm test -- auth"
$ hive-tasks done auth-takes-an-object-dea2 --verify      # runs it, records resultCommit
$ hive-tasks done auth-takes-an-object-dea2               # records resultCommit only
~~~

The rule is mechanical: add without either flag exits 2 and writes no task.

~~~bash
$ hive-tasks add --title "auth takes an object"
hive-tasks: add: --acceptance is required (or pass --draft for a draft task)   # exit 2
~~~

When hive mode is freeze, ready returns only tasks tagged fix and claim refuses anything
else (exit 2) unless --force is passed, so the hotfix can run while the pipeline is red.
Everything else waits.

## Draft tasks

Use --draft for work that should be on the board but must not be picked up yet. It skips
the acceptance requirement and stores `draft: true` on the blob (a normal task omits the
key entirely):

~~~bash
$ hive-tasks add --title "auth takes an object" --draft
auth-takes-an-object-dea2  [pending]  auth takes an object
  role: worker   owner: -   attempt: 0
  draft: true (never ready, not claimable)
~~~

draft is a **flag, not a state**: it adds no fifth state and changes no transition, so a
draft task stays pending (claim refuses it with exit 2) and ready and next never return
it. list and show expose the flag. There is no un-draft command: to dispatch a parked
task, remove it and add it again with --acceptance.

plan --file takes the same rule per entry, and every entry may instead opt out with
"draft": true; a missing acceptance refuses the whole plan and names the entry:

~~~json
[
  { "key": "impl",  "title": "implement auth",    "acceptance": "npm test" },
  { "key": "idea",  "title": "park the redesign", "draft": true }
]
~~~

## Review tasks

A review task tests another task. Link it when you create it:

~~~bash
$ hive-tasks add --title "review auth" --role reviewer --review-of auth-takes-an-object-dea2 --acceptance "npm test -- auth"
~~~

reviewOf is stored, and the upstream id is added to after, so the review only becomes
ready once the implementation is done. When the review fails and the upstream is done,
the upstream task is reopened automatically (attempt + 1, reason "test failed: ...")
while the review task becomes failed and can be retried; if the upstream is missing or not
done, the review still fails and nothing is reopened. A passing review leaves the upstream
alone.

## Stage chains

One task can carry an ordered chain of stages instead of a single role. Every stage has a
role, an optional acceptance command and an optional onFail target:

~~~bash
$ hive-tasks add --title "ship auth" --acceptance "npm test" --stage coder --stage tester:"npm test" --stage reviewer
$ hive-tasks claim ship-auth-1a2b --agent agent-A     # the coder stage
$ hive-tasks done ship-auth-1a2b                      # stage done, next stage opens, task stays pending
$ hive-tasks ready --role tester                      # the same task, now routed to the tester
~~~

done marks the current stage done and opens the next one, releasing the claim but not the
task; only the last stage finishes the task. claim accepts only the current pending stage
(or an expired claim on it), so two agents cannot work two stages at once. --stages FILE
writes explicit keys, per-stage acceptance and onFail in one JSON array:

~~~json
[
  { "key": "code", "role": "coder" },
  { "key": "test", "role": "tester", "onFail": "code" }
]
~~~

When a stage with onFail fails and its target is done, the chain rewinds: the target and
every later stage become pending again (the failed stage is kept as history), attempt + 1,
and the task is ready for the earlier role instead of dying. fail without a usable onFail
still fails the whole task. reopen --stage KEY (default the first stage) resets a chain so
it can run again. Tasks
created without stages keep the old single-implicit-stage behaviour and store no stage
fields.

## Role resolution

A role is a free string, never an enum, so resolving one must never refuse a task. show
prints where the role came from:

~~~bash
$ hive-tasks show ship-auth-1a2b
  role-source: default (adapter dsh, model -)
~~~

resolveRole(repo, name) tries three tiers and never throws:

1. repo: .hive/roles.yaml (the same file the runner reads) has an entry for the name; its
   adapter, model and prompt file are used;
2. default: a built-in role (coder, tester, reviewer, researcher, planner, worker, queen)
   gets adapter dsh, model null and .hive/roles/<name>.md as the prompt when it exists;
3. synthetic: any other name gets a generated generic contract that mentions the name and
   the current stage key.

show --json returns the whole resolution as roleResolved ({ name, source, adapter, model,
prompt, args, stage }) plus roleSource, so a runner or supervisor can consume it directly;
claim never refuses a task because its role is not configured.

## Works with

| Project | Question |
| --- | --- |
| [merge-on-commit](https://github.com/d86e/merge-on-commit) | nobody lost their changes |
| [hive-consensus](https://github.com/d86e/hive-consensus) | who is doing what, may I touch this |
| hive-tasks | what is left, in which order, is it done |

## Board reads and the thin index

The task tree itself carries a thin index at `_index.json`: one row per card with
`id`, `state`, `role`, `priority`, `updatedAt` and `effort`. Every board write rebuilds
it in the same `write-tree` as the cards, so the ref CAS commits tasks and index
together; a failed CAS leaves the previous tree and its index untouched, never an index
for a task set that did not land.

`list` and `ready` read that index first (one blob read, then one `git cat-file --batch`
for the cards they need). A missing, malformed, stale or id-mismatched index falls back
to reading the card blobs directly, and the card blobs always win over a stale row. The
paginated `list`, `counts` and `stats` still use the richer derived
`refs/hive/v1/tasks-index` cache for stateChangedAt ordering and board totals; `ready`
falls back to it when the in-tree index is unavailable.

## Design

- [SPEC.md](SPEC.md): ref layout, task schema, state machine, claim algorithm, exit codes.
- [docs/RFC-0001-task-cards.md](docs/RFC-0001-task-cards.md): why one tree instead of one ref per task, and why the queue is derived.

## Limits

- **Not a scheduler.** It never starts an agent; a dispatcher reads ready/next and spawns.
- **One ref means one writer at a time.** Claims serialize and retry; that is intended.
- **No per-task history.** Use .hive/events.jsonl, or turn on reflog for the one ref.
- **Single repository.** Tasks do not cross repositories.

## License

MIT
