# hive-tasks protocol

Status: implemented, 1.9.0. Protocol version v1 (task blobs keep `v: 1`).

## 1. Scope

hive-tasks stores work items for a team that coordinates through hive-consensus. It
defines:

- where a task lives (a git ref, same namespace family as hive);
- the task blob and its state machine;
- how a task is claimed, finished and failed, with compare-and-swap;
- how a task is edited, and how one task is split into subtasks;
- optional stage chains, so one task can move across roles without being released;
- what "ready" means, and the CLI surface a dispatcher consumes.

It does not start agents, split goals or store patches. The acceptance command runs only
when `done --verify` is passed; role resolution itself returns a description a dispatcher
can use and never calls a model.

## 2. Namespace

The whole board is one git tree, behind one ref:

    refs/hive/v1/tasks          -> tree
      <id>                      -> blob (the task JSON)

<id> is the tree entry name: a slug generated from the title (lowercase letters, digits
and dashes, at most 32 characters) followed by a 4-hex-character random suffix, so at
most 37 characters (for example auth-token-a1b2). It is immutable once created.

The tree also stores a thin index at `_index.json` (not a card): one JSON object
`{ v: 1, entries: [{ id, state, role, priority, updatedAt, effort }] }`. Every board
write rebuilds it in the same `write-tree` as the cards, so the ref CAS atomically
commits the task set and its index; a failed CAS leaves the previous tree and index,
never an index for a set that did not land. `list` and `ready` read it first and then
batch-read the cards they need; a missing, malformed, stale or id-mismatched index
falls back to the card blobs, and the blobs are always the truth.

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

`tmp` is a unique file under `os.tmpdir()` (`hive-tasks-index-<pid>-<random>`), never a
path inside the repository: binary Git index files must not leak into `.hive/` when a
writer is killed. The file is removed in a `finally` block on success and on every
thrown error, and a normal exit also sweeps it. At command startup the CLI removes stale
temp index files — older than ten minutes and whose embedded pid is no longer alive —
scanning both the repository state dir (legacy `index-tasks-*` names from 1.11.0 and
earlier) and `os.tmpdir()` (current names). Fresh files and files owned by a live pid
are kept.

A derived index lives next to the tree and is never the source of truth:

    refs/hive/v1/tasks-index    -> blob { v: 2, tasks: <tasks tree sha>, entries: [...] }

Each entry is a fixed-length array
[id, state, role, sortTime(ms), createdAt, flags, priority, after|null,
stageState|null, claimedUntil(ms)|null, stageRole|null]. flags packs the superseded (1),
draft (2) and fix-tag (4) bits; after/stage fields make readiness computable from the
index alone. The blob pins the task tree sha it describes. A board write refreshes it
after the task ref moves, so a crash between the two updates only costs one rebuild.

Read commands (`list` pagination, `counts`, `stats`, `ready`, `next`) never write the
index: a missing, stale or corrupt one is rebuilt in memory for that command, and a
read-only checkout with no usable index fails with a clear error instead of scanning
the board or crashing. `hive-tasks reindex` (and every board write) persists a clean
cache explicitly. Before using a cached index the reader validates the row shape, ids
unique and present in the pinned tree, and the state/role types; invalid rows are
discarded and rebuilt rather than trusted.

Archive batches are separate write-once refs, never the live board:

    refs/hive/v1/archive/<utc-timestamp>  -> tree of archived task blobs, plus an
                                             optional events.jsonl.gz blob
    refs/hive/v1/archive-index            -> blob { v: 1, batches: [...],
                                                       tasks: { id: { ref, path } } }

The batch tree is self-contained: each archived task is still a normal task blob at its
id, so `git cat-file blob <ref>:<id>` reads it. The index maps every archived id to the
batch ref and the blob path, and carries batch metadata (ref, tree, archivedAt, tasks,
 eventsPath, eventsBytes, eventsOriginalBytes) for `gc --list`. Archive refs are never
moved or rewritten; a retried gc that loses the board CAS deletes its unindexed batch ref
instead of leaving a half-archived task.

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
  "effort": "high",
  "model": "gpt-5.2-codex",
  "tags": [],
  "acceptance": "npm test -- auth",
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
| goal | what the agent should achieve; free text, no format |
| effort | optional reasoning-effort hint: none, off, low, medium, high or max (`off` is the explicit no-thinking alias and is stored verbatim; a dispatcher may map it to none). Stored only when set; cards from before 1.14.0 omit it and readers report "" |
| model | optional free-form model id for the agent that works the card. Stored only when set; cards from before 1.14.0 omit it and readers report "" |
| role | the role the team agrees on (coder, tester, reviewer, ...); routing metadata, never an access check, so claim does not verify it. For a staged task it is the display/fallback role; routing uses the stage role. When --role is omitted at creation, the first stage's role is used for a staged task, else worker |
| scope | paths or resource keys the task expects to touch; announced on the hive-consensus announcement board, where a live overlap is information, never a refusal. A resource key is any stable string such as resource:port:3000 |
| after | ids that must be done before this becomes ready |
| state | see below |
| owner | agent id while claimed |
| attempt | incremented on every claim and every reopen, and on an onFail rewind; a plain counter of how many tries the task has had |
| verdict | pass or fail, recorded by done --verdict; a done that has both --verdict and --sha also writes a git note under refs/notes/hive/verdict |
| reason | why the task is in its current state: the text passed to fail or reopen, or "test failed: ..." after a review reflow |
| stateChangedAt | ISO time of the last real lane or stage change (lane = state + current stage + stageState). A transition moves it when it changes the lane: claim, done, fail, retry, reopen and stage transitions, including a stage advance that keeps the task pending. Anything that leaves the lane alone does not move it (renew, an external title/goal edit, reclaiming an expired claim that stays claimed, reopening into the same lane). Tasks written before 1.8.1 do not store it and readers fall back to updatedAt |
| reviewOf | id of the task this review task tests; the id is also added to after, so the review is ready only when its upstream is done |
| tags | free labels; "fix" is special (see mode) |
| acceptance | shell command used by done --verify. For a staged task the current stage's acceptance is used first and this command is the fallback. Required when the task is created, unless the task is a draft |
| draft | optional boolean, stored as true only on a draft task (section 3.2). Normal tasks omit the key entirely. A draft is a flag, not a state: it adds no state of its own and is never dispatched |
| superseded | optional boolean, stored as true only on a superseded task (section 3.3). Normal tasks omit the key entirely. A superseded task keeps its lane but is never dispatched again |
| supersededReason | why the task was retired; stored only together with `superseded` |
| replacedBy | optional id of the card that replaces this one; stored only together with `superseded` |
| claimedUntil | expiry of the current claim; a claimed task past it is reclaimable |
| resultCommit | the commit recorded when the task or its current stage was finished |
| stages | optional ordered stage chain. Absent or [] means a task without stages |
| stage | current stage key, or null for a task without stages |
| stageState | state of the current stage: pending, claimed, done, failed; null for a task without stages |

Fields at the end are only stored when the task has stages. A task created without
`--stage`/`--stages` has no stage fields: `stages`, `stage` and `stageState` are not
written, and the JSON view reports `stages: []`, `stage: null`, `stageState: null`. That
is the "single implicit stage": every command behaves as before.

`draft` is written only when the task is created with `--draft`; a normal task has no
`draft` key at all. Every task written by 1.8.1 and later also stores `stateChangedAt`;
that field is independent of the draft flag.

### 3.1 Stage object

```yaml
- key: code            # unique inside the task, ^[a-z][a-z0-9-]{0,31}$
  role: coder          # any string, not enumerated
  acceptance: "npm test"   # optional, used by done --verify at this stage
  onFail: code          # optional, the key to rewind to when this stage fails
  state: pending        # runtime: pending | claimed | done | failed
```

| Field | Meaning |
| --- | --- |
| key | unique and stable inside the task; the stage identifier |
| role | free-form role name; resolved to an adapter/model/prompt by the dispatcher (section 7) |
| acceptance | optional command; done --verify runs the current stage's command before it advances |
| onFail | optional key of an earlier stage. When this stage fails and that target is done, the chain rewinds to it instead of failing the task |
| state | runtime stage state, maintained by every transition |

Stage state and task state move together for the current stage: a claimed stage means
task state claimed, a failed stage without a rewind means task state failed, and so on.
Once a non-final stage is done the task returns to pending while the next stage opens.
The task's stateChangedAt moves whenever this lane or the current stage really changes,
so a stage advance that keeps the task pending is still recorded.

### 3.2 Draft tasks

A task exists to be worked, so it must say how it is judged. `add` therefore requires
`--acceptance CMD` unless `--draft` is passed:

    hive-tasks add --title "auth takes an object" --acceptance "npm test -- auth"
    hive-tasks add --title "park the redesign" --draft

Without either flag `add` refuses with exit 2 and

    hive-tasks: add: --acceptance is required (or pass --draft for a draft card)

`--draft` stores `draft: true`; when no acceptance command is passed the field stays
empty, but --draft --acceptance can be combined. draft is a flag, not a state: it adds no
fifth state and changes no transition, so a draft task stays pending because claim
refuses it; the flag stays on the blob. A draft is excluded as follows:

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
and title (`plan[1] ("park the redesign")`). The whole plan is refused before any task
is written. An entry may carry both `acceptance` and `"draft": true`; the flag still
keeps that task out of dispatch.

### 3.3 Superseded tasks

A superseded task is retired without being marked done or failed. The flag is written by
`supersede <id> --reason R [--replaced-by ID]` (any lane) or by `edit --superseded` on a
pending or failed task, and cleared by `edit --no-superseded`. The lane (state, stage,
stageState) is never changed, so `stateChangedAt` does not move; only `updatedAt` does and
`replacedBy` records the successor when there is one. A superseded task is excluded from
ready, next and claim, and `stats` counts it separately (`superseded` in the JSON and its
own line in the text output) instead of inside byState/byRole. `list`/`show` expose the
flag and its fields, and `rm` can delete it like any task. A superseded task is not
a fifth state: pending/claimed/done/failed remain the only stored states.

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
task back to pending, clears owner, claimedUntil, resultCommit and verdict, keeps attempt
and increments it, records reason (default "reopened") and writes a reopen event.
Reopening a pending task without stages is a no-op (exit 0) and does not change attempt.
Reopening a claimed task releases its announcements, so no orphan announcement is left
behind. On a staged task reopen always resets the chain (default first stage, --stage KEY
selects another), including a task that is currently pending.

`rm` is the only destructive command: it removes the task's blob from the task tree in
one CAS. pending, failed and done tasks are deletable. A claimed task is refused
(exit 2, with a hint to release or reopen it) unless --force is given; --force releases
exactly that claim's announcements and then deletes the task, so a forced delete cannot
strand an announcement. Deleting a task is not idempotent: an unknown id is exit 2, and a second
`rm` of the same id reports "no such task". A task that named the deleted id in `after`
then simply never becomes ready: `add` and `plan` refuse unknown dependency ids when the
task is created, but a later delete can leave that reference dangling on the board.

| From | Command | To | Effect |
| --- | --- | --- | --- |
| pending | claim | claimed | CAS winner; attempt + 1 |
| claimed | done | done | releases the claim's announcements; records resultCommit and the optional verdict |
| claimed | fail | failed | releases the claim's announcements; attempt kept |
| claimed | reopen | pending | releases the claim's announcements; attempt + 1 |
| done | reopen | pending | attempt + 1; clears resultCommit and verdict |
| failed | retry | pending | attempt kept |
| failed | reopen | pending | attempt + 1 |
| pending (no stages) | reopen | pending | no-op (exit 0) |
| pending/failed/done | rm | deleted | removes the blob in one CAS |
| claimed | rm --force | deleted | releases the claim's announcements, then removes the blob |

- pending: exists and is not claimed; dependencies may still be open.
- ready: pending with every id in after in state done. Computed, never stored.
- claimed: a dispatcher claimed it; owner and attempt are set.
- done: owner finished and (optionally) a verdict was recorded.
- failed: the run failed; retry moves it back to pending with attempt preserved.

Stored states are pending, claimed, done, failed. ready is always computed. draft and
superseded are not states: they are independent boolean flags that only remove a task
from dispatch (sections 3.2 and 3.3), so the transition table below is unchanged for
them.

A claimed task carries claimedUntil. Once that time passes the task is **reclaimable**:
claim may take it over exactly as if it were pending, incrementing attempt. This is how
a crashed or starved agent is recovered without an operator.

Every transition is a compare-and-swap on the task ref: read the blob, verify the
current state, write the new blob with the ref's current sha as the expected value.
Two claimants therefore cannot both win.

### 4.1 Review tasks (review-of)

A review task names the task it tests:

    hive-tasks add --title "review auth" --role reviewer --review-of <upstream-id>

The CLI stores reviewOf and adds the upstream id to after when it is not there yet, so
the review task becomes ready only once the upstream is done.

When the review task fails:

1. if the upstream exists and is done, it is reopened (state pending, attempt + 1,
   reason "test failed: <reason summary>", claimedUntil/resultCommit/verdict cleared) in
   the same tree write that moves the review task to failed;
2. the review task itself becomes failed and can be retried;
3. when the upstream is reopened, the events record task_fail, reopen (via
   review_failed) and review_failed.

When the review task is done the upstream is not touched: passing the review settles it.
If the upstream is missing or not done, the review still fails and no upstream is
reopened; review_failed records reopened: false. If a staged review stage rewinds through
onFail the task does not fail, so the upstream is not reopened.

### 4.2 Stage chains

A stage chain turns one task into an ordered pipeline, each stage owned by a role. This
is how a single task moves coder -> tester -> reviewer without a new task per role.

Rules:

1. **Current stage only.** claim accepts the task only when its current stage is pending
   (or when a claim expired, in which case the stage is reclaimed like any claim).
   done and fail accept only a claimed current stage.
2. **Advance, do not release.** done marks the current stage done, opens the next stage
   (pending, owner cleared, announcements released) and keeps the task pending. The last stage
   finishes the task (state done, stageState done). done returns `nextStage` (null when
   the chain is complete).
3. **Fail stops or rewinds.** fail marks the current stage failed. If the stage has
   onFail and that target stage is done, the chain rewinds: the target and all later
   stages become pending, the current stage stays failed as history, the task becomes
   pending and ready again, and attempt is incremented. Without a usable onFail target
   the whole task becomes failed, exactly as before.
4. **Retry and reopen reset stages.** retry resets the failed stage (or the
   --stage target) to pending and keeps earlier done stages; reopen resets to the target
   (default the first stage) and increments attempt.
5. **Acceptance is per stage.** done --verify runs the current stage acceptance, falling
   back to the task acceptance when the stage has none.
6. **Legacy tasks are unchanged.** Without stages there is a single implicit stage and
   every rule in section 4 applies verbatim.

| Task / stageState | Command | Result | Effect |
| --- | --- | --- | --- |
| pending / pending | claim | claimed / claimed | owner, announcements, attempt + 1; stage state claimed |
| claimed / claimed | done (more stages) | pending / pending at next | stage done, next pending, owner cleared, announcements released; nextStage returned |
| claimed / claimed | done (last stage) | done / done | stage done; task done; resultCommit/verdict recorded |
| claimed / claimed | fail, onFail target done | pending / pending at target | stage failed; target..end pending; attempt + 1; task ready again |
| claimed / claimed | fail, no usable onFail | failed / failed | whole task failed; stage failed |
| failed / failed | retry [--stage KEY] | pending / pending at KEY | KEY..end reset to pending, attempt kept |
| any / any | reopen [--stage KEY] | pending / pending at KEY | KEY..end reset (default first), attempt + 1, announcements released |

## 5. Ready computation

A task is ready when:

1. the task is not a draft or superseded: either flag keeps it out of every dispatch
   computation, whatever its state;
2. state is pending (or a claim expired and is reclaimable);
3. every id in after exists and is done;
4. hive mode is free, or the task is tagged "fix" (the fix must be able to run while the
   pipeline is frozen);
5. for a staged task: stageState is pending, or claimed with an expired claim so it can
   be recovered;
6. when a role filter is given, the role that works the task now matches it: the current
   stage role for a staged task, the task role otherwise. Without a role filter every
   ready task is visible; ready JSON adds `readyRole`, and the list/ready text output
   prints the role that would work the task, so a dispatcher can route without guessing.

A missing dependency id is never treated as satisfied: the task is not ready. `add` and
`plan` refuse unknown ids up front; a delete can still leave one behind.

claim applies the freeze filter too: while hive mode is freeze it refuses a task that is
not tagged "fix" (exit 2), unless --force is passed.

The queue is that set, sorted by priority (descending) and then createdAt (ascending).
There is no stored queue and no head pointer: ordering is a query over the task tree, so
it cannot drift from the tasks. Two dispatchers that read the list at the same moment
see the same order; the claim CAS still gives exactly one winner per task.

## 6. CLI

    hive-tasks init
    hive-tasks add --title T (--acceptance CMD | --draft) [--role R] [--scope P]...
                   [--after ID]... [--goal G] [--review-of ID] [--tag T]...
                   [--priority N] [--effort none|off|low|medium|high|max] [--model M]
                   [--stage ROLE[:ACCEPTANCE]]... [--stages FILE]
    hive-tasks plan [--file plan.json]        # no --file reads the plan from stdin
    hive-tasks list [--json] [--state S] [--role R] [--limit N] [--cursor C]
                   [--include-superseded]
    hive-tasks counts [--json]
    hive-tasks reindex [--json]
    hive-tasks gc --archive --before ISO [--keep-events-mb N] [--json]
    hive-tasks gc --list [--json]
    hive-tasks ready [--json] [--limit N] [--role R]
    hive-tasks next [--role R] [--json]      # the single best candidate, or null
    hive-tasks show <id> [--json]            # task plus resolved role source
    hive-tasks claim <id> --agent A [--ttl 5m] [--force]
    hive-tasks claim-many --agent A --ids id,id,... [--ttl 5m] [--json]
    hive-tasks renew <id> [--ttl 5m]
    hive-tasks edit <id> [--title T] [--scope-add P]... [--scope-remove P]...
                   [--acceptance CMD] [--priority N] [--after-set ID,ID]
                   [--tag +T|-T]... [--role R]
                   [--effort none|off|low|medium|high|max] [--model M]
    hive-tasks split <id> --into '<json array>' [--keep] [--reason R] [--json]
    hive-tasks supersede <id> --reason R [--replaced-by ID]
    hive-tasks done <id> [--sha S] [--verdict pass|fail] [--verify]
    hive-tasks fail <id> --reason R
    hive-tasks retry <id> [--stage KEY]
    hive-tasks reopen <id> [--reason R] [--agent A] [--stage KEY]
    hive-tasks rm <id> [--force] [--json]
    hive-tasks stats [--json]

add requires `--acceptance` unless `--draft` is passed; without either it exits 2 with
`add: --acceptance is required (or pass --draft for a draft card)`. The rule applies to
staged tasks too: per-stage acceptance is what done --verify runs, but task creation still
needs an acceptance command unless the task is a draft (section 3.2).

`--effort none|off|low|medium|high|max` and `--model M` set two optional reasoning hints on a
card. Empty/missing means no hint on add and "do not override" on edit. The values are
validated (effort is an enum; model must be a non-empty string without control
characters) and are metadata only: ready, claim and dispatch never read them.

`plan --file FILE` takes a JSON array of entries and is the way to create a whole
dependency tree in one transaction; without --file the plan is read from stdin. An
entry takes title (required), acceptance (or `"draft": true`), key, role, scope, after
(entries' keys or existing ids), priority, tags, goal and stages. Every entry needs
`acceptance`, unless it sets `"draft": true`; a missing acceptance refuses the whole plan
(exit 2) and names the offending entry as `plan[N] ("title")`.

`--stage ROLE[:ACCEPTANCE]` is repeatable: each flag adds one stage in order, and the
stage key is derived from the role (a repeated role becomes coder-2, coder-3...). `--stages
FILE` takes a JSON array of stage objects and is the way to set explicit keys, onFail and
per-stage acceptance in one shot. The two flags are mutually exclusive.

Exit codes: 0 success; 1 internal error (including a contended claim whose CAS retries
were exhausted, and a read-only checkout with no usable task index); 2 refused (already
claimed, wrong state, dependency missing, mode freeze, invalid stage chain, missing
--acceptance, draft claim, non-decimal pagination flags).

`list --json --state S --role R --limit N --cursor C` returns one server-side page:
`{ items, total, cursor, hasMore, skipped }`. Rows are ordered by stateChangedAt
descending (ties by id ascending); `cursor` is the numeric offset printed by the previous
page (a cursor at or past the total yields an empty page); --limit and --cursor only
accept decimal integers in their documented ranges (`0x10`, `1e1`, `+3`, `2.0`, a padded
`" 5 "` and `-0` are refused with exit 2). `total` is the filtered live count, and only
the page's card blobs are read. A list without --limit/--cursor keeps returning the
array of all matching tasks (superseded included).

Paginated list hides superseded tasks by default so its `total` equals the corresponding
`counts.byState` number; `--include-superseded` brings them back (inventory view). If an
index row id and the card blob id disagree, that row is not silently dropped: the page
counts it in `skipped`, prints a warning, and `show <id>` refuses the inconsistent card
with exit 1 and a `reindex` hint.

`counts --json` returns `{ total, live, byState, superseded, oldestPending }` from the
lightweight index without parsing card blobs; superseded tasks are counted separately and
do not appear inside byState or oldestPending. `live` is the non-superseded total, so it
matches a paginated list total with no state filter. `stats` keeps its shape (byState,
byRole, superseded, oldestPending) and is index-backed too. `show <id> --json` reads
exactly one card blob.

`ready` and `next` are index-backed as well: dependency states, draft/superseded/fix
flags, stage readiness, reclaim expiry and the queue order come from the index rows, and
only the cards returned to the caller are parsed. `reindex [--json]` rebuilds and persists
the derived cache explicitly.

`claim-many --agent A --ids id,id,... [--ttl 5m]` claims several cards in one board
mutation: every requested id is evaluated against the same board snapshot, the claimable
ones are transitioned in memory and committed in one tree CAS, then each claim is
announced. Already-claimed, unknown, draft/superseded and not-ready ids are reported as
`skipped` (exit 0); a lost CAS fails the whole command (exit 1) and writes nothing.
`--json` returns `{ results, claimed, skipped }` where results preserves the requested
order and claimed entries carry the claimed card.

claim couples the task with the hive-consensus announcement board, task first:

1. CAS the task from pending to claimed (this is what picks the single winner). The CAS
   retries a bounded number of times when another writer wins; if every retry loses, the
   claim exits 1 with a contention message and writes no event, announcement or presence
   ref — a claim is only announced after the card write is persisted;
2. announce every scope path (refs/hive/v1/lease/<key>/__key__). The announcement phase
   never fails the claim: the latest announcement wins, and a live announcement by
   another agent is returned as an overlap (in the claim event and in --json) and is
   otherwise ignored;
3. done, fail, reopen and rm --force release the announcements the closed claim owns (retry
   only accepts failed tasks, whose claim was already released by fail).

Announcements are advisory and never refuse a claim: two agents may hold two tasks whose
scope overlaps, and merge-on-commit reconciles the two edits at commit time. The task is
the authority; the announcement is the board's visibility. An announcement blob is
{"v": 1, "agent", "task", "key", "startedAt", "expiresAt"}; release is a
compare-and-delete of the announcement the caller still owns, so a newer announcer's blob
is never deleted by an older claim.

done releases the announcements and records the optional verdict (or opens the next
stage). fail
releases the announcements and keeps the attempt counter. retry accepts failed tasks and
returns the task to pending (or resets the chain to a stage). reopen accepts every stored
state, returns the task to pending and releases a claimed task's announcements
(section 4). add --review-of links a review task to its upstream (section 4.1). rm
deletes pending, failed and done tasks, and refuses a claimed task (exit 2) unless
--force, which releases the claim's announcements first; it prints the deleted task
(with `deleted: true`) under --json.

`edit <id>` rewrites only the fields that are passed: --title, --scope-add,
--scope-remove, --acceptance, --priority, --after-set (a comma list that replaces the
dependencies; an empty value clears it), --tag +T/-T (repeatable), --role and
`--superseded`/`--no-superseded`. It only works on a pending or failed task (a claimed
task must be done or failed first, a done task reopened first). An empty --acceptance is
refused; `--acceptance -` clears the command on a draft task only; --priority must be an
integer; --after-set refuses a dependency cycle. Edit never moves the lane, so
stateChangedAt is untouched (only updatedAt moves and, with --superseded, the superseded
fields). A scope edit syncs the task's announcements: added paths are announced under the
task announcer (or the editor) and removed paths that a claim of this task wrote are
released. The task_edit event carries `fields`, an object whose keys are the changed field
names; values are never stored.

`split <id> --into '<json array>' [--keep] [--reason R] [--json]` replaces one task with
at least two finer cards. Every entry is an object with title (required), role, scope,
acceptance and after; missing values are inherited from the parent and every resulting
card must have an acceptance command. Without --keep the parent is marked superseded with
the reason (default "split into N") and replacedBy pointing at the first card; with --keep
the parent keeps its lane and every card lists it in after, so the cards only become ready
after the parent is done. A claimed or done task cannot be split, and an already
superseded task cannot be split again. --json returns { task, cards }; the task_split
event carries the parent id as task and the new card ids as cards.

`supersede <id> --reason R [--replaced-by ID]` marks a task superseded without changing
its lane (section 3.3). It is refused when the task is already superseded, and
--replaced-by must name an existing, different task. The task_supersede event carries the
reason and, when present, replacedBy.

`gc --archive --before <ISO-8601> [--keep-events-mb N] [--json]` archives settled
history. A task is archivable when it is terminal (state done or failed, or the
superseded flag is set), its last lane change (stateChangedAt, falling back to
updatedAt/createdAt) is older than --before, and no task that stays on the board
references it through `after` (or `reviewOf`). Protection is a fixpoint: when a
referencing task is itself protected, the tasks it depends on stay too. The command
refuses with exit 1 while any task is in state claimed (pause the runner, then release
or reopen the claim); it validates --before as a strict ISO-8601 instant and
--keep-events-mb as a non-negative MiB count (default 4), both usage errors are exit 2.

One run is one write-once batch: the selected task blobs are copied into a tree under
`refs/hive/v1/archive/<utc-timestamp>`, the task ref is moved with compare-and-swap to
remove those ids, `refs/hive/v1/archive-index` records id -> { ref, path }, and the
event log is rotated: everything older than the retained `--keep-events-mb` tail is
gzip-compressed into the batch tree as `events.jsonl.gz` and the live log is rewritten
atomically (temp file in .hive/, rename). A second run with the same cutoff is a no-op
and creates no batch. The JSON output is `{ archivedTasks, archivedEventsBytes,
keptTasks, batch }`; archivedEventsBytes counts the event-log bytes moved out
(uncompressed), while batch.eventsBytes is the compressed blob size. `gc --list [--json]`
lists the batches from the index (and any archive ref the index has not recorded yet).

After the batch is durable gc also removes the settled tasks' git-native leftovers: each
`refs/hive/v1/runs/<id>` is deleted when present, lease announcements under
`refs/hive/v1/lease/**` whose blob names an archived task are deleted once expired (an
unexpired lease is kept), and stale `refs/hive/v1/board/**` presence blobs for archived
ids are dropped. It then runs `git pack-refs --all --prune`. A failing `update-ref -d` is
recorded in `warnings` and the run continues; a failing pack-refs is a warning only and
never fails the archive. The JSON output also carries `removedRunRefs`, `packedRefs` and
`warnings`.

## 7. Role resolution (dispatchers)

A dispatcher needs an adapter, a model and a prompt for the role that works a task.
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

The third argument may be a stage key string or `{ stage }`; it only feeds the
synthetic prompt. The function never throws: a missing or malformed roles.yaml, an
unreadable prompt file, a relative path outside the repository or an unknown name all
fall through to the next tier. It only reads files under the repository top and does not
mutate the input.
`hive-tasks show` prints the resolved source and, with --json, the whole object as
`roleResolved` (plus `roleSource`).

## 8. Events

Every command that mutates a task appends at least one line to .hive/events.jsonl (a
staged done and a failed review add extra lines, see below):

```json
{ "ts": "...", "actor": "worker-3", "kind": "task_claim", "task": "auth-token-a1b2", "attempt": 1 }
```

kinds: task_add, task_claim, task_done, task_fail, task_retry, task_renew, task_plan,
task_edit, task_split, task_supersede, task_delete, reopen, review_failed, stage_done,
stage_failed, stage_advanced, stage_rewound.

`task_delete` records the removed task: it carries both `task` and `id` (the task id),
`state` (the state the task had when it was deleted) and `actor`.

`task_edit` carries `fields`, an object whose keys are the names of the fields the edit
changed (the values only mark that a field changed; old and new values are never stored).

`task_split` carries the parent id as `task`, the new card ids as `cards`, `kept` (true
when --keep preserved the parent) and, when the parent was replaced, `replacedBy`.

`task_supersede` carries `task`, `reason` and, when given, `replacedBy`.

A review task that fails appends review_failed for the review itself (with reviewOf and
reopened); when it sends an upstream task back to pending, a reopen event is appended
too.

Stage events are additional lines next to the task event:

- stage_done: a stage finished (task done or advanced); carries stage.
- stage_advanced: the task opened the next stage; carries from and stage.
- stage_failed: the current stage failed; carries stage and state.
- stage_rewound: an onFail target took the task back; carries from and stage (the target).

`gc` rotates this file when it grows past the retained tail (`--keep-events-mb`,
default 4 MiB): the older complete lines are gzipped into the batch archive tree as
`events.jsonl.gz` and the live file is atomically replaced with the retained tail.
The live file therefore never grows without bound when gc is run periodically; archived
lines stay readable from the batch ref.

## 9. Requirements

- Node.js >= 22.19.
- hive-consensus >= 1.5.0 (announcement board, board, mode, verdict, events).
- git >= 2.40.
- No network, no database, no daemon.

## 10. Open questions

See docs/RFC-0001-task-cards.md section "Open questions".
