# hive-tasks protocol

Status: implemented, 1.8.1. Protocol version v1 (card blobs keep `v: 1`).

## 1. Scope

hive-tasks stores work items for a team that coordinates through hive-consensus. It
defines:

- where a task lives (a git ref, same namespace family as hive);
- the task blob and its state machine;
- how a task is claimed, finished and failed, with compare-and-swap;
- optional stage chains, so one card can move across roles without being released;
- what "ready" means, and the CLI surface a dispatcher consumes.

It does not start agents, split goals, run tests, or store patches. It never starts a
process and never calls a model: role resolution returns a description a dispatcher can
use.

## 2. Namespace

The whole board is one git tree, behind one ref:

    refs/hive/v1/tasks          -> tree
      <id>                      -> blob (the task JSON)

<id> is the tree entry name: a short slug, lowercase letters, digits and dashes, 4 to
40 characters, generated from the title and a random suffix (for example
auth-token-a1b2). It is immutable once created.

Why a tree and not one ref per task:

- a mutation reads the tree, replaces one entry, writes a new tree and moves the ref
  with compare-and-swap - one atomic operation, and several tasks can change at once;
- the number of refs stays at one, so for-each-ref and packed-refs do not grow with the
  backlog;
- the board pushes and fetches as a single object.

The cost is that all task mutations serialize on one ref: two claims racing means one
wins and the other retries. For a work queue that is the behavior we want.

Implementation sketch (plumbing, no working tree involved):

    GIT_INDEX_FILE=tmp git read-tree refs/hive/v1/tasks      # or an empty tree at first
    GIT_INDEX_FILE=tmp git update-index --add --cacheinfo 100644,<blob>,<id>
    GIT_INDEX_FILE=tmp git write-tree                        # new tree
    git update-ref refs/hive/v1/tasks <new-tree> <old-tree>

## 3. Task blob

```json
{
  "v": 1,
  "id": "auth-token-a1b2",
  "title": "auth() takes an object",
  "goal": "Change auth(token) to auth({ token }) and update call sites.",
  "role": "coder",
  "scope": ["src/auth.ts", "src/token.ts"],
  "after": ["schema-migration-7c1d"],
  "state": "pending",
  "owner": null,
  "attempt": 0,
  "priority": 0,
  "tags": [],
  "acceptance": "",
  "claimedUntil": null,
  "resultCommit": null,
  "verdict": null,
  "reason": null,
  "reviewOf": null,
  "createdBy": "queen",
  "createdAt": "2026-12-03T15:00:00.000Z",
  "updatedAt": "2026-12-03T15:00:00.000Z",
  "stateChangedAt": "2026-12-03T15:00:00.000Z",

  "stages": [
    { "key": "code", "role": "coder", "acceptance": "npm test", "state": "done" },
    { "key": "review", "role": "reviewer", "onFail": "code", "state": "pending" }
  ],
  "stage": "review",
  "stageState": "pending"
}
```

| Field | Meaning |
| --- | --- |
| goal | what the worker should achieve; free text, no format |
| role | who may claim: a role name the team agrees on (coder, tester, reviewer, ...). For a staged card it is the fallback/display role; routing uses the stage role |
| scope | paths or resource keys the task expects to touch; announced on the hive-consensus lease board, where a live overlap is information, never a refusal. A resource key is any stable string such as resource:port:3000 |
| after | ids that must be done before this becomes ready |
| state | see below |
| owner | agent id while claimed |
| attempt | incremented on every claim and every reopen, and on an onFail rewind; used to stop retry loops |
| verdict | pass or fail, copied from the hive verdict when the card itself is done |
| reason | why the card is in its current state: the text passed to fail or reopen, or "test failed: ..." after a review reflow |
| stateChangedAt | ISO time of the last real lane or stage change: claim, done, fail, retry, reopen and stage transitions, including a stage advance that keeps the card pending. Metadata-only updates do not move it. Cards written before 1.8.1 do not store it and readers fall back to updatedAt |
| reviewOf | id of the card this review card tests; the id is also added to after, so the review is ready only when its upstream is done |
| tags | free labels; "fix" is special (see mode) |
| acceptance | shell command used by done --verify when the card has no stages. Required when the card is created, unless the card is a draft |
| draft | optional boolean, stored as true only on a draft card (section 3.2). Normal cards omit the key entirely. A draft is a flag, not a state: it keeps the same four states but is never dispatched |
| claimedUntil | expiry of the current claim; a claimed card past it is reclaimable |
| resultCommit | the commit recorded when the card or its current stage was finished |
| stages | optional ordered stage chain. Absent or [] means a card without stages |
| stage | current stage key, or null for a card without stages |
| stageState | state of the current stage: pending, claimed, done, failed; null for a card without stages |

Fields at the end are only stored when the card has stages. A card created without
`--stage`/`--stages` has exactly the 1.3.0 blob: `stages`, `stage` and
`stageState` are not written, and the JSON view reports `stages: []`, `stage: null`,
`stageState: null`. That is the "single implicit stage": every command behaves as before.

`draft` is written only when the card is created with `--draft`; a normal card has no
`draft` key at all, so an ordinary 1.8.0 blob is byte-identical to a 1.7.0 blob.

### 3.1 Stage object

```yaml
- key: code            # unique inside the card, ^[a-z][a-z0-9-]{0,31}$
  role: coder          # any string, not enumerated
  acceptance: "npm test"   # optional, used by done --verify at this stage
  onFail: code          # optional, the key to rewind to when this stage fails
  state: pending        # runtime: pending | claimed | done | failed
```

| Field | Meaning |
| --- | --- |
| key | unique and stable inside the card; the stage identifier |
| role | free-form role name; resolved to an adapter/model/prompt by the dispatcher (section 7) |
| acceptance | optional command; done --verify runs the current stage's command before it advances |
| onFail | optional key of an earlier stage. When this stage fails and that target is done, the chain rewinds to it instead of failing the card |
| state | runtime stage state, maintained by every transition |

Stage state and card state move together for the current stage: a claimed stage means
card state claimed, a failed stage without a rewind means card state failed, and so on.
Once a non-final stage is done the card returns to pending while the next stage opens.
The card's stateChangedAt moves whenever this lane or the current stage really changes,
so a stage advance that keeps the card pending is still recorded.

### 3.2 Draft cards

A card exists to be worked, so it must say how it is judged. `add` therefore requires
`--acceptance CMD` unless `--draft` is passed:

    hive-tasks add --title "auth takes an object" --acceptance "npm test -- auth"
    hive-tasks add --title "park the redesign" --draft

Without either flag `add` refuses with exit 2 and

    hive-tasks: add: --acceptance is required (or pass --draft for a draft card)

`--draft` stores `draft: true` and an empty acceptance command. draft is a flag, not a
state: a draft card is still pending, claimed, done or failed exactly like any other
card, but

1. ready, next and every dispatch-ready computation exclude it (section 5);
2. claim refuses it with exit 2 and a message naming the flag, even if its dependencies
   and stages would otherwise make it ready;
3. list and show expose `draft: true` (JSON and text), and the stored blob keeps the flag
   through every transition.

There is no un-draft command: a draft that should run is removed with `rm` and created
again with an acceptance command. `draft` is not part of the state machine, so it never
adds a fifth state or changes the transition table.

`plan --file` applies the same rule to every entry: an entry without `acceptance` is
rejected unless it sets `"draft": true`, and the refusal names the entry by array index
and title (`plan[1] ("park the redesign")`). The whole plan is refused before any card
is written. An entry may carry both `acceptance` and `"draft": true`; the flag still
keeps that card out of dispatch.

## 4. State machine

```
                        claim
      pending ─────────────────────▶ claimed
         ▲                            │ │
         │                            │ └──── fail ──▶ failed
         │                            └───── done ───▶ done
         │
         ├── retry   (failed)
         └── reopen  (every stored state)
```

`reopen` is the universal escape hatch: no stored state is a one-way door. It moves the
card back to pending, clears owner, claimedUntil, resultCommit and verdict, keeps attempt
and increments it, records reason (default "reopened") and writes a reopen event.
Reopening a pending card is a no-op (exit 0) and does not change attempt. Reopening a
claimed card releases its announcements, so no orphan announcement is left behind. On a staged
card reopen always resets the chain (default first stage, --stage KEY selects another),
including a card that is currently pending.

`rm` is the only destructive command: it removes the card's blob from the task tree in
one CAS. pending, failed and done cards are deletable. A claimed card is refused
(exit 2, with a hint to release or reopen it) unless --force is given; --force releases
exactly that claim's announcements and then deletes the card, so a forced delete cannot
strand an announcement. Deleting a card is not idempotent: an unknown id is exit 2, and a second
`rm` of the same id reports "no such task". Cards that named the deleted id in `after`
now have a missing dependency, which the ready computation reports as a data error.

| From | Command | To | Effect |
| --- | --- | --- | --- |
| pending | claim | claimed | CAS winner; attempt + 1 |
| claimed | done | done | releases the claim's announcements; records resultCommit and verdict |
| claimed | fail | failed | releases the claim's announcements; attempt kept |
| claimed | reopen | pending | releases the claim's announcements; attempt + 1 |
| done | reopen | pending | attempt + 1; clears resultCommit and verdict |
| failed | retry | pending | attempt kept |
| failed | reopen | pending | attempt + 1 |
| pending | reopen | pending | no-op (exit 0) |
| pending/failed/done | rm | deleted | removes the blob in one CAS |
| claimed | rm --force | deleted | releases the claim's announcements, then removes the blob |

- pending: exists, dependencies not satisfied (or no capacity to run it).
- ready: pending with every id in after in state done. Computed, never stored.
- claimed: a dispatcher claimed it; owner and attempt are set.
- done: owner finished and (optionally) a verdict was recorded.
- failed: the run failed; retry moves it back to pending with attempt preserved.

Stored states are pending, claimed, done, failed. ready is always computed. draft is
not a state: it is an independent boolean flag that only removes a card from dispatch
(section 3.2), so the transition table below is unchanged for draft cards.

A claimed card carries claimedUntil. Once that time passes the card is **reclaimable**:
claim may take it over exactly as if it were pending, incrementing attempt. This is how
a crashed or starved agent is recovered without an operator.

Every transition is a compare-and-swap on the task ref: read the blob, verify the
current state, write the new blob with the ref's current sha as the expected value.
Two claimants therefore cannot both win.

### 4.1 Review cards (review-of)

A review card names the card it tests:

    hive-tasks add --title "review auth" --role reviewer --review-of <upstream-id>

The CLI stores reviewOf and adds the upstream id to after when it is not there yet, so
the review card becomes ready only once the upstream is done.

When the review card fails:

1. if the upstream exists and is done, it is reopened (state pending, attempt + 1,
   reason "test failed: <reason summary>", claimedUntil/resultCommit/verdict cleared) in
   the same tree write that moves the review card to failed;
2. the review card itself becomes failed and can be retried;
3. the events record task_fail, reopen (via review_failed) and review_failed.

When the review card is done the upstream is not touched: passing the review settles it.
If the upstream is missing or not done, the review still fails and no upstream is
reopened; review_failed records reopened: false. If a staged review stage rewinds through
onFail the card does not fail, so the upstream is not reopened.

### 4.2 Stage chains

A stage chain turns one card into an ordered pipeline, each stage owned by a role. This
is how a single card moves coder -> tester -> reviewer without a new card per role.

Rules:

1. **Current stage only.** claim accepts the card only when its current stage is pending
   (or when a claim expired, in which case the stage is reclaimed like any claim).
   done and fail accept only a claimed current stage.
2. **Advance, do not release.** done marks the current stage done, opens the next stage
   (pending, owner cleared, announcements released) and keeps the card pending. The last stage
   finishes the card (state done, stageState done). done returns `nextStage` (null when
   the chain is complete).
3. **Fail stops or rewinds.** fail marks the current stage failed. If the stage has
   onFail and that target stage is done, the chain rewinds: the target and all later
   stages become pending, the current stage stays failed as history, the card becomes
   pending and ready again, and attempt is incremented. Without a usable onFail target
   the whole card becomes failed, exactly as before.
4. **Retry and reopen reset stages.** retry resets the failed stage (or the
   --stage target) to pending and keeps earlier done stages; reopen resets to the target
   (default the first stage) and increments attempt.
5. **Acceptance is per stage.** done --verify runs the current stage acceptance, falling
   back to the card acceptance when the stage has none.
6. **Legacy cards are unchanged.** Without stages there is a single implicit stage and
   every rule in section 4 applies verbatim.

| Card / stageState | Command | Result | Effect |
| --- | --- | --- | --- |
| pending / pending | claim | claimed / claimed | owner, announcements, attempt + 1; stage state claimed |
| claimed / claimed | done (more stages) | pending / pending at next | stage done, next pending, owner cleared, announcements released; nextStage returned |
| claimed / claimed | done (last stage) | done / done | stage done; card done; resultCommit/verdict recorded |
| claimed / claimed | fail, onFail target done | pending / pending at target | stage failed; target..end pending; attempt + 1; card ready again |
| claimed / claimed | fail, no usable onFail | failed / failed | whole card failed; stage failed |
| failed / failed | retry [--stage KEY] | pending / pending at KEY | KEY..end reset to pending, attempt kept |
| any / any | reopen [--stage KEY] | pending / pending at KEY | KEY..end reset (default first), attempt + 1, announcements released |

## 5. Ready computation

A task is ready when:

1. the card is not a draft: draft: true keeps it out of every dispatch computation,
   whatever its state;
2. state is pending (or a claim expired and is reclaimable);
3. every id in after exists and is done;
4. hive mode is free, or the card is tagged "fix" (the fix must be able to run while the
   pipeline is frozen);
5. for a staged card: stageState is pending, or claimed with an expired claim so it can
   be recovered;
6. when a role filter is given, the role that works the card now matches it: the current
   stage role for a staged card, the card role otherwise. Without a role filter every
   ready card is visible; ready/list JSON adds `readyRole` and the text output prints it,
   so a dispatcher can route without guessing.

A missing dependency id is a data error: report it, do not treat it as satisfied.

The queue is that set, sorted by priority (descending) and then createdAt (ascending).
There is no stored queue and no head pointer: ordering is a query over the task tree, so
it cannot drift from the cards. Two dispatchers that read the list at the same moment
see the same order; the claim CAS still gives exactly one winner per card.

## 6. CLI

    hive-tasks add --title T (--acceptance CMD | --draft) --role coder --scope src/auth.ts [--scope ...]
                   [--after ID]... [--goal G] [--review-of ID]
                   [--stage ROLE[:ACCEPTANCE]]... [--stages FILE]
    hive-tasks plan --file plan.json
    hive-tasks list [--json] [--state S] [--role R]
    hive-tasks ready [--json] [--limit N] [--role R]
    hive-tasks next [--role R] [--json]      # the single best candidate, or null
    hive-tasks show <id> [--json]            # card plus resolved role source
    hive-tasks claim <id> --agent A [--ttl 5m]
    hive-tasks done <id> [--sha S] [--verdict pass|fail] [--verify]
    hive-tasks fail <id> --reason R
    hive-tasks retry <id> [--stage KEY]
    hive-tasks reopen <id> [--reason R] [--stage KEY]
    hive-tasks rm <id> [--force] [--json]

add requires `--acceptance` unless `--draft` is passed; without either it exits 2 with
`add: --acceptance is required (or pass --draft for a draft card)`. The rule applies to
staged cards too: per-stage acceptance is what done --verify runs, but card creation still
needs an acceptance command unless the card is a draft (section 3.2).

`plan --file FILE` takes a JSON array of entries and is the way to create a whole
dependency tree in one transaction. Every entry needs `acceptance`, unless it sets
`"draft": true`; a missing acceptance refuses the whole plan (exit 2) and names the
offending entry as `plan[N] ("title")`.

`--stage ROLE[:ACCEPTANCE]` is repeatable: each flag adds one stage in order, and the
stage key is derived from the role (duplicates become role-2, role-3...). `--stages
FILE` takes a JSON array of stage objects and is the way to set explicit keys, onFail and
per-stage acceptance in one shot. The two flags are mutually exclusive.

Exit codes: 0 success; 1 internal error; 2 refused (already claimed, wrong state,
dependency missing, mode freeze, invalid stage chain, missing --acceptance, draft claim).

claim couples the card with the hive-consensus announcement board, card first:

1. CAS the card from pending to claimed (this is what picks the single winner);
2. announce every scope path (refs/hive/v1/lease/<key>/__key__). The claim always
   succeeds: the latest announcement wins, and a live announcement by another agent is
   returned as an overlap (in the claim event and in --json) and is otherwise ignored;
3. done, fail, retry, reopen and rm --force release the announcements the claim owns.

Announcements are advisory and never refuse a claim: two agents may hold two cards whose
scope overlaps, and merge-on-commit reconciles the two edits at commit time. The card is
the authority; the announcement is the board's visibility. An announcement blob is
{"v": 1, "agent", "task", "key", "startedAt", "expiresAt"}; release is a
compare-and-delete of the announcement the caller still owns, so a newer announcer's blob
is never deleted by an older claim.

done releases the announcements and records the verdict (or opens the next stage). fail
releases the announcements and keeps the attempt counter. retry accepts failed cards and
returns the card to pending (or resets the chain to a stage). reopen accepts every stored
state, returns the card to pending and releases a claimed card's announcements
(section 4). add --review-of links a review card to its upstream (section 4.1). rm
deletes pending, failed and done cards, and refuses a claimed card (exit 2) unless
--force, which releases the claim's announcements first; it prints the deleted card
(with `deleted: true`) under --json.

## 7. Role resolution (dispatchers)

A dispatcher needs an adapter, a model and a prompt for the role that works a card.
Roles are free strings, so resolving one must never fail. `resolveRole(repo, name,
options)` in src/role.js returns a plain object with a stable shape:

```js
{
  name: "coder",          // the resolved role name ("" becomes "worker")
  source: "repo",         // "repo" | "default" | "synthetic"
  adapter: "dsh",         // default "dsh"
  model: null,            // default null
  prompt: "…",            // role contract text, "" when there is none
  args: [],               // extra adapter arguments
  stage: null             // optional stage key, used by synthetic prompts
}
```

Resolution is a three-tier fallback:

1. **repo** - `.hive/roles.yaml` (the same file hive-runner reads) has an entry for the
   name. `adapter`, `model`, `args` and a `prompt` path are taken from it; the prompt
   file is read to text (a missing file falls back to the default prompt path).
2. **default** - the name is one of the built-in roles (coder, tester, reviewer,
   researcher, planner, worker, queen): adapter `dsh`, model `null`, prompt from
   `.hive/roles/<name>.md` when that file exists, otherwise empty.
3. **synthetic** - any other name gets a generated generic contract that mentions the
   name and, when the dispatcher passes one, the stage key. Nothing is refused.

The function never throws: a missing or malformed roles.yaml, an unreadable prompt file,
a relative path outside the repository or an unknown name all fall through to the next
tier. It only reads files under the repository top and does not mutate the input.
`hive-tasks show` prints the resolved source and, with --json, the whole object as
`roleResolved` (plus `roleSource`).

## 8. Events

Each command appends one line to .hive/events.jsonl:

```json
{ "ts": "...", "actor": "worker-3", "kind": "task_claim", "task": "auth-token-a1b2", "attempt": 1 }
```

kinds: task_add, task_claim, task_done, task_fail, task_retry, task_renew, task_plan,
task_delete, reopen, review_failed, stage_done, stage_failed, stage_advanced,
stage_rewound.

`task_delete` records the removed card: it carries both `task` and `id` (the card id),
`state` (the state the card had when it was deleted) and `actor`.

A review card that fails appends two extra events: reopen for the upstream card it sends
back to pending, and review_failed for the review itself (with reviewOf and reopened).

Stage events are additional lines next to the task event:

- stage_done: a stage finished (task done or advanced); carries stage.
- stage_advanced: the card opened the next stage; carries from and stage.
- stage_failed: the current stage failed; carries stage and state.
- stage_rewound: an onFail target took the card back; carries from and stage (the target).

## 9. Requirements

- hive-consensus >= 1.5.0 (announcement board, board, mode, verdict, events).
- git >= 2.40.
- No network, no database, no daemon.

## 10. Open questions

See docs/RFC-0001-task-cards.md section "Open questions".
