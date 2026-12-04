# hive-tasks

**English** · [简体中文](README.zh-CN.md)

[![CI](https://github.com/d86e/hive-tasks/actions/workflows/ci.yml/badge.svg)](https://github.com/d86e/hive-tasks/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**When several agents share a repository, "what is left to do, in what order, and who is doing it" lives in a chat prompt and dies with the session. hive-tasks makes it a query: every unit of work is a card in one git tree, behind one ref, with a state machine, dependencies and a role.**

```
refs/hive/v1/tasks      -> tree
  auth-token-a1b2       -> blob (the card)
```

No server, no database, no queue process. A claim is a compare-and-swap on that one ref, so exactly one agent wins a card; the paths it touches are announced on the [hive-consensus](https://github.com/d86e/hive-consensus) board, where overlaps are visible information rather than a refusal.

> ~1,400 lines, zero dependencies, git >= 2.40

**Built for**: agent teams that already coordinate with hive; a queen that hands out work; a dispatcher that needs a stable list instead of a conversation.

**Not built for**: single-agent projects; anyone who wants a scheduler (this package never starts an agent); work that has no shared repository.

---

## The problem

An agent crashes mid-run. Was task 4 done? Nobody knows. Another agent finishes a task and the queen's list is stale. Two agents pick up "the tests" because both read the same paragraph.

A card fixes that: it has an id, a state, an owner, an attempt count and a verdict. The answer to "what is left" is a command, not a memory.

## Install

```bash
npx hive-tasks init
npx hive-tasks add --title "auth takes an object" --role coder --scope src/auth.ts --acceptance "npm test -- auth"
```

`--acceptance` is required for every card that is not a draft: a card has to say how it
will be judged.

## 60-second demo

```bash
$ hive-tasks add --title "auth takes an object" --role coder --scope src/auth.ts --acceptance "npm test -- auth"
auth-takes-an-object-dea2  [pending]  auth takes an object

$ hive-tasks ready
auth-takes-an-object-dea2         pending  coder      auth takes an object

$ hive-tasks claim auth-takes-an-object-dea2 --agent agent-A
auth-takes-an-object-dea2  [claimed]  auth takes an object
  role: coder   owner: agent-A   attempt: 1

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
| add --title T (--acceptance CMD \| --draft) [--role R] [--scope P] [--after ID] [--review-of ID] [--priority N] [--stage ROLE[:ACCEPTANCE]] [--stages FILE] | create a card; --acceptance is required unless --draft; --review-of links it to the card it tests; --stage/--stages build a stage chain |
| list [--state S] [--role R] [--json] | every card, drafts included |
| show <id> [--json] | one card, its stage chain, the draft flag and the resolved role source |
| ready [--limit N] [--role R] [--json] | pending, non-draft cards whose dependencies are done, ordered by priority then age |
| next [--role R] | the single best candidate |
| claim <id> --agent A [--ttl 5m] | card CAS, then announce the scope paths on the hive-consensus board |
| renew <id> [--ttl 5m] | extend a claim so a long run is not stolen |
| done <id> [--sha S] [--verdict pass\|fail] [--verify] | finish, release the claim's announcements, record resultCommit; on a staged card it opens the next stage; --verify runs the current stage acceptance first |
| plan --file plan.json | create a whole dependency tree in one transaction; every entry needs --acceptance unless it sets "draft": true |
| fail <id> --reason R | failure is data: attempt stays; a stage with a done onFail target rewinds instead |
| retry <id> [--stage KEY] | failed back to pending (or reset a chain to KEY) |
| reopen <id> [--reason R] [--agent A] [--stage KEY] | every state back to pending; clears owner, claim, result and verdict, attempt + 1; releases the claim's announcements; a staged card resets to KEY (default the first stage) |
| rm <id> [--force] [--json] | delete a pending/failed/done card; a claimed card is refused (exit 2) unless --force, which releases its announcements first |

Exit codes: 0 done, 1 internal error, 2 refused (already claimed, wrong state, dependency missing, mode freeze, missing --acceptance, draft claim).

## Resource keys

scope entries are usually paths, but the lease layer does not care: any stable string
works. Use a prefix for shared things that are not files:

~~~bash
hive-tasks add --title "run the dev server" --acceptance "curl -sf localhost:3000/health" --scope src/web --scope resource:port:3000
hive-tasks add --title "migrate"            --acceptance "npm run migrate:verify" --scope resource:db:dev
~~~

Two cards that name the same resource can be claimed at the same time: the claim
announces the key and reports an existing live announcement as an overlap. Nothing else
is required: no daemon watches ports, and no claim is refused because of one.

## Stats

~~~bash
hive-tasks stats
hive-tasks stats --json
~~~

Counts by state and role, plus the oldest pending card.

## How a claim works

1. the card CAS moves pending -> claimed in the task tree (one winner per card);
2. every scope path is announced on the hive-consensus lease board; the latest
   announcement wins and a live announcement by another agent is reported as an
   overlap;
3. done, fail, retry, reopen and rm --force release the announcements their claim owns.

Announcements never refuse a card: two agents may hold two cards whose scope overlaps,
which is exactly what the queue must allow. merge-on-commit reconciles the two edits at
commit time; the card is the authority, the announcement is visibility for the board.

## When an agent dies

Every claim carries claimedUntil (the --ttl, 5 minutes by default). Once it passes, the
card is **reclaimable**: the next agent that claims it takes over as if the card were
pending, incrementing attempt. No operator, no stale lock:

~~~bash
$ hive-tasks claim slow-task-1a2b --agent agent-A --ttl 1s
$ # agent A dies here
$ sleep 2
$ hive-tasks claim slow-task-1a2b --agent agent-B     # attempt 2, owner agent-B
~~~

A long but healthy run calls renew to keep its claim.

## Deleting a card

Remove a card that should not stay on the board:

~~~bash
$ hive-tasks rm stale-card-1a2b
stale-card-1a2b  deleted  [pending]  stale card

$ hive-tasks rm working-card-9f8e
hive-tasks: task working-card-9f8e is claimed by agent-A; release or reopen it first, or use --force   # exit 2
$ hive-tasks rm working-card-9f8e --force     # releases the claim's announcements, then deletes
~~~

pending, failed and done cards are deletable, and so is a draft card (draft is a flag,
not a state). A claimed card is protected on purpose: delete it with --force, which
releases exactly that claim's announcements first, so no lease is stranded. An unknown
id is exit 2, and a second delete reports "no such task" instead of pretending to
succeed.

## Acceptance and freeze

Every new card must carry an acceptance command, or be created as a draft. The command is
**not** executed by default, because a card is repository content and executing it would
mean running code someone else pushed:

~~~bash
$ hive-tasks add --title "auth takes an object" --acceptance "npm test -- auth"
$ hive-tasks done auth-takes-an-object-dea2 --verify      # runs it, records resultCommit
$ hive-tasks done auth-takes-an-object-dea2               # records resultCommit only
~~~

The rule is mechanical: add without either flag exits 2 and writes no card.

~~~bash
$ hive-tasks add --title "auth takes an object"
hive-tasks: add: --acceptance is required (or pass --draft for a draft card)   # exit 2
~~~

When hive mode is freeze, ready returns only cards tagged fix, so the hotfix can run while
the pipeline is red. Everything else waits.

## Draft cards

Use --draft for work that should be on the board but must not be picked up yet. It skips
the acceptance requirement and stores `draft: true` on the blob (a normal card omits the
key entirely):

~~~bash
$ hive-tasks add --title "auth takes an object (spec first)" --draft
auth-takes-an-object-dea2  [pending]  auth takes an object (spec first)
  role: worker   owner: -   attempt: 0
  draft: true (never ready, not claimable)
~~~

draft is a **flag, not a state**: the card still moves through pending/claimed/done/failed
like any other, but ready and next never return it and claim refuses it with exit 2.
list and show expose the flag. There is no un-draft command: to dispatch a parked card,
remove it and add it again with --acceptance.

plan --file takes the same rule per entry, and every entry may instead opt out with
"draft": true; a missing acceptance refuses the whole plan and names the entry:

~~~json
[
  { "key": "impl",  "title": "implement auth",    "acceptance": "npm test" },
  { "key": "idea",  "title": "park the redesign", "draft": true }
]
~~~

## Review cards

A review card tests another card. Link it when you create it:

~~~bash
$ hive-tasks add --title "review auth" --role reviewer --review-of auth-takes-an-object-dea2 --acceptance "npm test -- auth"
~~~

reviewOf is stored, and the upstream id is added to after, so the review only becomes
ready once the implementation is done. When the review fails, the upstream card is
reopened automatically (attempt + 1, reason "test failed: ...") while the review card
becomes failed and can be retried. A passing review leaves the upstream alone.

## Stage chains

One card can carry an ordered chain of stages instead of a single role. Every stage has a
role, an optional acceptance command and an optional onFail target:

~~~bash
$ hive-tasks add --title "ship auth" --acceptance "npm test" --stage coder --stage tester:"npm test" --stage reviewer
$ hive-tasks claim ship-auth-1a2b --agent agent-A     # the coder stage
$ hive-tasks done ship-auth-1a2b                      # stage done, next stage opens, card stays pending
$ hive-tasks ready --role tester                      # the same card, now routed to the tester
~~~

done marks the current stage done and opens the next one, releasing the claim but not the
card; only the last stage finishes the card. claim accepts only the current pending stage,
so two agents cannot work two stages at once. --stages FILE writes explicit keys,
per-stage acceptance and onFail in one JSON array:

~~~json
[
  { "key": "code", "role": "coder" },
  { "key": "test", "role": "tester", "onFail": "code" }
]
~~~

When a stage with onFail fails and its target is done, the chain rewinds: the target and
everything after it become pending again, attempt + 1, and the card is ready for the
earlier role instead of dying. fail without a usable onFail still fails the whole card.
reopen --stage KEY (default the first stage) resets a chain so it can run again. Cards
created without stages keep the old single-implicit-stage behaviour, stored blob included.

## Role resolution

A role is a free string, never an enum, so resolving one must never refuse a card. show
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
claim never refuses a card because its role is not configured.

## Works with

| Project | Question |
| --- | --- |
| [merge-on-commit](https://github.com/d86e/merge-on-commit) | nobody lost their changes |
| [hive-consensus](https://github.com/d86e/hive-consensus) | who is doing what, may I touch this |
| hive-tasks | what is left, in which order, is it done |

## Design

- [SPEC.md](SPEC.md): ref layout, card schema, state machine, claim algorithm, exit codes.
- [docs/RFC-0001-task-cards.md](docs/RFC-0001-task-cards.md): why one tree instead of one ref per task, and why the queue is derived.

## Limits

- **Not a scheduler.** It never starts an agent; a dispatcher reads ready/next and spawns.
- **One ref means one writer at a time.** Claims serialize and retry; that is intended.
- **No per-card history.** Use .hive/events.jsonl, or turn on reflog for the one ref.
- **Single repository.** Cards do not cross repositories.

## License

MIT
