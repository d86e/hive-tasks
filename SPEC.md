# hive-tasks protocol (draft)

Status: draft, not implemented. Target: 1.0.0.

## 1. Scope

hive-tasks stores work items for a team that coordinates through hive-consensus. It
defines:

- where a task lives (a git ref, same namespace family as hive);
- the task blob and its state machine;
- how a task is claimed, finished and failed, with compare-and-swap;
- what "ready" means, and the CLI surface a dispatcher consumes.

It does not start agents, split goals, run tests, or store patches.

## 2. Namespace

The whole board is one git tree, behind one ref:

```
refs/hive/v1/tasks          -> tree
  <id>                      -> blob (the task JSON)
```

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

```bash
GIT_INDEX_FILE=tmp git read-tree refs/hive/v1/tasks      # or an empty tree at first
GIT_INDEX_FILE=tmp git update-index --add --cacheinfo 100644,<blob>,<id>
GIT_INDEX_FILE=tmp git write-tree                        # new tree
git update-ref refs/hive/v1/tasks <new-tree> <old-tree>
```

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
  "updatedAt": "2026-12-03T15:00:00.000Z"
}
```

| Field | Meaning |
| --- | --- |
| goal | what the worker should achieve; free text, no format |
| role | who may claim: a role name the team agrees on (coder, tester, reviewer, ...) |
| scope | paths or resource keys the task expects to touch; used for hive leases. A resource key is any stable string such as resource:port:3000 |
| after | ids that must be done before this becomes ready |
| state | see below |
| owner | agent id while claimed |
| attempt | incremented on every claim and every reopen; used to stop retry loops |
| verdict | pass or fail, copied from the hive verdict when done |
| reason | why the card is in its current state: the text passed to fail, block or reopen, or "test failed: ..." after a review reflow |
| reviewOf | id of the card this review card tests; the id is also added to after, so the review is ready only when its upstream is done |
| tags | free labels; "fix" is special (see mode) |
| acceptance | optional shell command; only run by done --verify |
| claimedUntil | expiry of the current claim; a claimed card past it is reclaimable |
| resultCommit | the commit recorded when the card was done |

## 4. State machine

```
                        claim
      pending ─────────────────────▶ claimed
         ▲                            │ │ │
         │                            │ │ └── block ─▶ blocked
         │                            │ └──── fail ──▶ failed
         │                            └───── done ───▶ done
         │
         ├── retry   (failed, blocked)
         ├── unblock (blocked)
         └── reopen  (every stored state)
```

`reopen` is the universal escape hatch: no stored state is a one-way door. It moves the
card back to pending, clears owner, claimedUntil, resultCommit and verdict, keeps attempt
and increments it, records reason (default "reopened") and writes a reopen event.
Reopening a pending card is a no-op (exit 0) and does not change attempt. Reopening a
claimed card releases its hive leases, so no orphan lease is left behind.

| From | Command | To | Effect |
| --- | --- | --- | --- |
| pending | claim | claimed | CAS winner; attempt + 1 |
| claimed | done | done | releases leases; records resultCommit and verdict |
| claimed | fail | failed | releases leases; attempt kept |
| claimed | block | blocked | releases leases |
| claimed | reopen | pending | releases leases; attempt + 1 |
| done | reopen | pending | attempt + 1; clears resultCommit and verdict |
| failed | retry | pending | attempt kept |
| failed | reopen | pending | attempt + 1 |
| blocked | unblock | pending | attempt kept |
| blocked | retry | pending | attempt kept |
| blocked | reopen | pending | attempt + 1 |
| pending | reopen | pending | no-op (exit 0) |
| any stored state | block | blocked | block accepts any state |

- pending: exists, dependencies not satisfied (or no capacity to run it).
- ready: pending with every id in after in state done. Computed, never stored.
- claimed: a dispatcher claimed it; owner and attempt are set.
- done: owner finished and (optionally) a verdict was recorded.
- failed: the run failed; retry moves it back to pending with attempt preserved.
- blocked: cannot proceed (conflict, missing dependency, manual hold).

Stored states are pending, claimed, done, failed, blocked. ready is always computed.

A claimed card carries claimedUntil. Once that time passes the card is **reclaimable**:
claim may take it over exactly as if it were pending, incrementing attempt. This is how
a crashed or starved agent is recovered without an operator.

Every transition is a compare-and-swap on the task ref: read the blob, verify the
current state, write the new blob with the ref's current sha as the expected value.
Two claimants therefore cannot both win.

### 4.1 Review cards (review-of)

A review card names the card it tests:

```bash
hive-tasks add --title "review auth" --role reviewer --review-of <upstream-id>
```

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
reopened; review_failed records reopened: false.

## 5. Ready computation

A task is ready when:

1. state is pending;
2. every id in after exists and is done;
3. hive mode is free, or the card is tagged "fix" (the fix must be able to run while the
   pipeline is frozen).

A missing dependency id is a data error: report it, do not treat it as satisfied.

The queue is that set, sorted by priority (descending) and then createdAt (ascending).
There is no stored queue and no head pointer: ordering is a query over the task tree, so
it cannot drift from the cards. Two dispatchers that read the list at the same moment
see the same order; the claim CAS still gives exactly one winner per card.

## 6. CLI

```
hive-tasks add --title T --role coder --scope src/auth.ts [--scope ...] [--after ID]... [--goal G] [--review-of ID]
hive-tasks list [--json] [--state S] [--role R]
hive-tasks ready [--json] [--limit N] [--role R]
hive-tasks next [--role R] [--json]      # the single best candidate, or null
hive-tasks show <id> [--json]
hive-tasks claim <id> --agent A [--ttl 5m]
hive-tasks done <id> [--sha S] [--verdict pass|fail]
hive-tasks fail <id> --reason R
hive-tasks retry <id>
hive-tasks block <id> --reason R
hive-tasks unblock <id>
hive-tasks reopen <id> [--reason R]
```

Exit codes: 0 success; 1 internal error; 2 refused (already claimed, wrong state,
dependency missing, mode freeze).

claim couples the card with the hive leases, card first:

1. CAS the card from pending to claimed (this is what picks the single winner);
2. claim every scope path as a hive lease, all or nothing;
3. if a lease is refused, CAS the card back to pending with a reason and exit 2.

Card-first is deliberate: a lost card race costs nothing, while lease-first would leave
held leases behind when the card CAS loses. Reverting the card is another CAS we own, so
no state leaks.

done releases the leases and records the verdict. fail releases the leases and keeps the
attempt counter. retry accepts failed or blocked and returns the card to pending. block
accepts any state; unblock accepts blocked. reopen accepts every stored state, returns
the card to pending and releases a claimed card's leases (section 4). add --review-of
links a review card to its upstream (section 4.1).

## 7. Events

Each command appends one line to .hive/events.jsonl:

```json
{ "ts": "...", "actor": "worker-3", "kind": "task_claim", "task": "auth-token-a1b2", "attempt": 1 }
```

kinds: task_add, task_claim, task_done, task_fail, task_retry, task_block,
task_unblock, task_renew, task_plan, reopen, review_failed.

A review card that fails appends two extra events: reopen for the upstream card it sends
back to pending, and review_failed for the review itself (with reviewOf and reopened).

## 8. Requirements

- hive-consensus >= 1.2.0 (leases, board, mode, verdict, events).
- git >= 2.40.
- No network, no database, no daemon.

## 9. Open questions

See docs/RFC-0001-task-cards.md section "Open questions".
