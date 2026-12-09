# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Documentation

- README (en + zh): link the gc section to hive `docs/OPERATIONS.md`, the day-two operations map (lesson decay, cross-repo watches).

### Published

- npm: `hive-tasks@1.15.0` on 2026-12-08.

## [1.16.0] - 2026-12-09

### Added

- Scope paths are validated at `add` and `edit`: an entry whose segments are all
  empty (`""`, `"."`, `"/"`) or that walks up (`"../x"`) is rejected up front.
  Before this check such a card was accepted and only failed at claim time, leaving a
  claim nobody could release.
- Legacy scopes are tolerated on read: a lease path that cannot become a key
  (`"."`, `".."`, `"a/../b"`) is skipped when claims and releases compute lease
  keys, so an old card with such a scope no longer throws after the claim persisted.
- `hive-tasks unstick [--agent A] [--json]`: reopens claims whose TTL expired. This
  is the recovery path for a run that died without releasing its claims (SIGKILL, host
  crash, a closed terminal), where CLI mode has no resident supervisor to reconcile and
  `ready` never returns a claimed card. Leases are released and a `reopen` event is
  appended per card.

## [1.14.1] - 2026-12-08

### Documentation

- Terminology unified on "task" (docs, CLI help and error messages no longer say
  card), with the split wording smoothed to match. No code or behavior change.
### Published

- npm: `hive-tasks@1.14.1` on 2026-12-08.

## [1.15.0] - 2026-12-08

### Added

- A thin index `_index.json` lives inside the task tree (one row per card: id, state,
  role, priority, updatedAt, effort). Every board write rebuilds it in the same tree, so
  the CAS commits cards and index together and a failed CAS leaves the previous tree and
  index untouched. `list` and `ready` read it first and batch-read the cards they need,
  falling back to the card blobs when it is missing, malformed, stale or has a
  mismatched id set.
- `claim-many --agent A --ids id,id,... [--ttl 5m] [--json]`: claims several cards in
  one board build/CAS, reports per-id results, and treats already-claimed, unknown,
  draft/superseded and not-ready ids as `skipped` instead of failing the command.
- Multi-card reads go through a single `git cat-file --batch`; `list`/`ready`/
  `claim-many` do not spawn one `git cat-file blob` per card.

### Tests

- `test/thin-index.test.mjs`: index content and sync, list/ready index preference with
  one batch read, missing/corrupt/stale/id-mismatch fallback, and a failed CAS leaving
  the previous tree and index untouched.
- `test/claim-many.test.mjs`: partial success, atomic no-op on a lost CAS, concurrent
  claim-many single-winner behaviour, one batch read and argument validation.
### Performance

- Measured on a local board (times are observed, not estimates): `list --limit 20`
  ≈168 ms; `claim-many --ids` for 5 cards ≈699 ms, versus ≈3616 ms for five
  sequential `claim` calls.
## [1.14.0] - 2026-12-08

### Added

- Optional reasoning hints on a task: `effort` = none|off|low|medium|high|max (unset by
  default; `off` is the explicit no-thinking alias and is saved verbatim) and a free-form `model` string. `add` and `edit` accept `--effort`/`--model`
  and validate them (effort enum, model non-empty without control characters); an empty
  value means no hint on add and "do not override" on edit.
- The task blob stores `effort`/`model` only when set, `list`/`show`/paginated list and
  `ready --json` print them (missing fields read as empty strings), and old tasks are
  unaffected. Dispatch, readiness and claim ignore the hints entirely.

### Tests

- `test/effort.test.mjs`: add/set and output, absent hints, invalid effort values, edit
  set/keep/empty-no-override plus the task_edit fields, legacy cards without the fields,
  and paginated output.
### Published

- npm: `hive-tasks@1.14.0` on 2026-12-08.

## [1.13.0] - 2026-12-07

### Added

- After a gc batch is written, archived tasks are cleaned up in git itself: their
  `refs/hive/v1/runs/<id>` record, expired task lease announcements and stale board
  presence refs are deleted, then `git pack-refs --all --prune` packs the loose refs.
- gc output adds `removedRunRefs`, `packedRefs` and `warnings`. A failing ref deletion is
  recorded in `warnings` and the archive continues; a failing pack-refs is a warning only.

### Tests

- `test/gc.test.mjs`: run/lease/board ref cleanup (live leases kept), packed-refs file
  creation, update-ref failure does not abort the archive, pack-refs failure only warns,
  and the idempotent second run reports zero removed refs and no packing.

## [1.12.0] - 2026-12-07

### Added

- `gc --archive --before <ISO-8601> [--keep-events-mb N] [--json]`: archive settled
  history. Terminal tasks (done, failed, superseded) whose last lane change is older than
  `--before` and that no remaining task references in `after`/`reviewOf` are copied into a
  write-once tree `refs/hive/v1/archive/<utc-timestamp>` and removed from
  `refs/hive/v1/tasks`; `refs/hive/v1/archive-index` maps every archived id to
  `{ ref, path }`. Dependency protection is transitive.
- The command refuses with exit 1 while any task is claimed (pause the runner, release or
  reopen the claim first), validates `--before` as a strict ISO-8601 instant and
  `--keep-events-mb` as a non-negative MiB count.
- Event-log rotation: older complete lines of `.hive/events.jsonl` are gzip-compressed
  into the batch as `events.jsonl.gz` and the live log is atomically rewritten, keeping
  the newest `--keep-events-mb` MiB (default 4). The output is
  `{ archivedTasks, archivedEventsBytes, keptTasks, batch }`.
- `gc --list [--json]` lists archive batches.

### Tests

- `test/gc.test.mjs`: batch ownership and index mapping, transitive dependency
  protection, claimed refusal with no side effects, ref/index integrity, readable
  rotated events, idempotency, `--list`, events-only batches and flag validation.
### Published

- npm: `hive-tasks@1.13.0` on 2026-12-08.

## [1.11.1] - 2026-12-06

### Fixed

- A board write no longer leaves its temporary Git index in `.hive/`: the
  `GIT_INDEX_FILE` lives under `os.tmpdir()` with a unique pid+random name, is
  registered for exit cleanup and is always removed by `finally` on success and on
  thrown errors. Killed writers previously leaked binary `index-tasks-*` files into
  the repository (82 were found in a real checkout).
- Command startup sweeps stale temp index files: legacy `index-tasks-*` in the state
  dir and current `hive-tasks-index-*` in `os.tmpdir()` are removed when older than
  ten minutes and their embedded pid is no longer alive; fresh files and files owned
  by a live process are kept.

### Tests

- `test/temp-index.test.mjs`: a successful write leaves no files in `.hive/` or the
  temp dir, a throwing write still cleans up (and the board stays readable), and the
  startup sweep removes stale dead-pid files while keeping live/fresh ones.

### Published

- npm: `hive-tasks@1.11.1` on 2026-12-06.

## [1.11.0] - 2026-12-06

### Fixed

- `claim` no longer reports success when the task-board CAS exhausts its retries: a
  contended claim exits non-zero with a contention message and writes no `task_claim`
  event, announcement or presence ref. Previously the card stayed pending while the
  command exited 0 and advertised a claim that was never persisted.
- Read-only commands (`list` pagination, `counts`, `stats`, `ready`, `next`) never write
  `refs/hive/v1/tasks-index`: a missing/stale/corrupt index is rebuilt in memory for that
  command. A read-only checkout with no usable index now fails with a clear error instead
  of scanning the whole board or crashing on a failed `hash-object`.
- The index is validated before use (row shape and types, duplicate ids, ids present in
  the pinned tree); corrupt rows are rebuilt once in memory rather than trusted, and
  `reindex` persists a clean cache.
- A page whose index row id differs from the card blob id is no longer silently dropped:
  the page reports `skipped`, prints a warning, and `show` refuses the inconsistent card.
- `counts` and the paginated `list` share the superseded rule: the page hides superseded
  cards by default (`--include-superseded` returns the inventory view) and `counts` adds
  `live`, so `list` totals match `counts` without a second scan.

### Added

- `hive-tasks reindex [--json]`: explicit rebuild/persist of the derived task index.
- `ready` and `next` are index-backed: dependency states, draft/superseded/fix flags,
  stage readiness, reclaim expiry and queue order are computed from the compact rows;
  only the returned cards are parsed, so a dispatcher on a 100k-task board no longer
  scans the whole tree (measured `ready --limit 5` well under the old 12s full scan).
- Strict pagination flags: `--limit` and `--cursor` only accept non-negative decimal
  integers (`0x10`, `1e1`, `+3`, `2.0`, `" 5 "`, `-0` are refused with exit 2).
- Index format v2 with priority, flags, after ids, stage state/role and claim expiry;
  an old v1 index rebuilds automatically in memory.

### Tests

- Added `test/concurrency.test.mjs` (12 concurrent claims on 20 cards, 30 on 60 cards):
  every exit-0 claim must be persisted, failures must be explicit, and a failed claim
  must write no event or presence ref.
- `test/pagination.test.mjs` was rewritten for the read-only index, validation, skipped
  rows, `reindex`, strict flags and the 100k `ready --limit`/page/counts budget.
### Published

- npm: `hive-tasks@1.11.0` on 2026-12-06.

## [1.10.0] - 2026-12-06

### Added

- `HIVE_EVENT_ACTOR` decouples event `actor` from the task owner/claim identity; the
  runner sets it to `worker:<role>` for worker CLI calls while the claim owner stays
  the runner identity.
- `list --json --state S --role R --limit N --cursor C` returns one server-side page,
  `{ items, total, cursor, hasMore }`, ordered by stateChangedAt descending (ties by
  id); only the page's card blobs are read and cursor is the numeric offset returned
  by the previous page.
- `counts --json` returns `{ total, byState, superseded, oldestPending }` from a
  lightweight index; `stats` is index-backed too and keeps its shape.
- `show <id> --json` reads exactly one card blob.
- Derived `refs/hive/v1/tasks-index` cache, refreshed after every board write and
  rebuilt once when missing or stale.

### Tests

- 68 node:test scenarios: the 62 from 1.9.0 unchanged, plus six in
  test/pagination.test.mjs covering page walking against the filtered full list,
  boundaries, counts versus stats, index rebuild after a missing/stale index, pages and
  counts being index-only while show reads one blob, and a 100k-entry mock index.

### Changed

- Documentation aligned with the current implementation. README.md, README.zh-CN.md and
  SPEC.md now use "task" throughout, describe the four states (pending, claimed, done,
  failed), the required `--acceptance`/`--draft` rule, drafts as a flag, stage chains
  and role fallback, `stateChangedAt`, reopen/review-of and `rm`. Statements without
  code support were corrected (for example the missing-dependency "data error", the
  "never starts a process" claim and the generated id length). No behaviour or protocol
  change.

### Published

- npm: `hive-tasks@1.10.0` on 2026-12-06.

## [1.9.0] - 2026-12-04

### Added

- `edit <id>` with `--title`, `--scope-add`/`--scope-remove`, `--acceptance`,
  `--priority`, `--after-set`, `--tag +T/-T`, `--role` and `--superseded`/
  `--no-superseded`. It only works on pending or failed tasks and changes only the
  fields passed. An empty `--acceptance` is refused; `--acceptance -` clears it on a
  draft task; `--priority` must be an integer; `--after-set` refuses a dependency cycle.
  A scope edit keeps the task's announcements in sync (added paths are announced under
  the task announcer and removed paths a claim of the task wrote are released). An edit
  never moves the lane, so `stateChangedAt` is untouched.
- `supersede <id> --reason R [--replaced-by ID]`: retire a task without marking it done
  or failed. The flag keeps the lane but removes the task from ready, next and claim,
  and stats counts superseded tasks separately. `edit --superseded`/`--no-superseded`
  sets and clears the same flag on a pending or failed task.
- `split <id> --into '<json array>' [--keep] [--reason R] [--json]`: replace a task with
  at least two cards described by `{title, role?, scope?, acceptance?, after?}`. Missing
  values are inherited from the parent and every card needs an acceptance command.
  Without --keep the parent is marked superseded and points at the first card via
  replacedBy; with --keep it keeps its lane and every card lists it in after. Claimed or
  done tasks cannot be split. --json returns `{ task, cards }`.
- Events: `task_edit` (`{ task, fields }` where fields names the changed fields, never
  their values), `task_split` (`{ task, cards, kept, replacedBy? }`) and
  `task_supersede` (`{ task, reason, replacedBy? }`).

### Tests

- 62 node:test scenarios: the 52 from 1.8.1 unchanged, plus ten in
  test/edit-split.test.mjs covering per-field edits and the `{ task, fields }` event,
  pending/failed-only edits, integer priority, dependency cycles and the superseded
  toggle, scope announcement sync, the acceptance rules, a JSON-array split that
  supersedes the parent, `--keep` gating, split refusals, `supersede` with
  `--replaced-by`, and stats counting a superseded done task separately.

### Published

- Not published to npm in this change.

### Published

- npm: `hive-tasks@1.9.0` on 2026-12-04.

## [1.8.1] - 2026-12-04

### Added

- `stateChangedAt` (ISO timestamp) on every card: the last time the card really moved
  lane or stage (claim, done, fail, retry, reopen and stage transitions, including a
  stage advance that keeps the card pending). Metadata-only updates such as renew leave
  it unchanged. list/show/next/ready JSON expose it.
- Legacy cards written before 1.8.1 have no field; the read side falls back to
  `updatedAt`.

### Tests

- 52 node:test scenarios: the 48 from 1.8.0 unchanged, plus test/state-changed.test.mjs
  covering lane changes, a stage advance while the card stays pending, renew and a
  title-only metadata edit not moving it, and the updatedAt fallback for legacy cards.

### Published

- npm: `hive-tasks@1.8.1` on 2026-12-04.

## [1.8.0] - 2026-12-04

### Added

- Draft cards: `add --draft` creates a card without an acceptance command and stores
  `draft: true` on the blob (normal cards omit the key entirely). draft is a flag, not a
  state: the card keeps pending/claimed/done/failed, but ready, next and every
  dispatch-ready computation exclude it, and claim refuses it with exit 2 and a clear
  message. list/show expose the flag in JSON and text.
- `plan --file plan.json` accepts `"draft": true` per entry. Every entry without an
  acceptance command and without `"draft": true` is rejected before anything is
  written; the refusal names the offending entry as `plan[N] ("title")`.

### Changed

- `add` now mechanically requires `--acceptance` unless `--draft` is passed:
  `add: --acceptance is required (or pass --draft for a draft card)`, exit 2. The rule
  also applies to staged cards; per-stage acceptance still overrides the card command
  for done --verify.
- USAGE, README.md, README.zh-CN.md and SPEC.md document the required acceptance, the
  draft field and the dispatch rule; the CI smoke test creates its card with --acceptance.

### Tests

- 48 node:test scenarios. The 43 scenarios from 1.7.0 were updated to create cards with
  --acceptance where they only exercised another behaviour; five new scenarios in
  test/draft.test.mjs cover the add refusal and both escapes, the stored flag (and its
  absence on normal cards), ready/next exclusion and claim refusal for plain and staged
  drafts, plan rejection naming the entry, and draft entries in a plan.

### Published

- Not published to npm in this change.

## [1.7.0] - 2026-12-04

### Changed

- claim is announcement-only. A card claim always succeeds; the scope paths are
  announced on the hive-consensus lease board instead of being taken as exclusive
  leases. The latest announcer per key wins, and a live announcement by another agent
  is reported as an overlap in the claim event and in `--json`, never as a refusal.
- done, fail, retry, reopen and rm --force release the announcements the claim owns; a
  release only deletes the blob this claim still wrote, so a newer announcer survives.
- Two agents may claim two cards whose scope overlaps, which is what the queue needs;
  merge-on-commit reconciles the edits at commit time.

### Removed

- The `path busy` refusal and the card-revert branch behind it.

### Tests

- 43 node:test scenarios: the original 41 unchanged, plus two cards on one scope claimed
  by different agents (both claimed, both visible on the hive board, overlap reported)
  and release ownership for a superseded announcement.

### Published

- npm: `hive-tasks@1.7.0` on 2026-12-04.

## [1.6.0] - 2026-12-04

### Changed

- The state machine has exactly four states: pending, claimed, done and failed. The
  blocked state is removed; a card that cannot proceed is failed with a reason.
- Stage runtime states are the same four. fail marks the current stage failed; a stage
  with a done onFail target still rewinds the chain.
- `block` and `unblock` are no longer commands. Use `fail <id> --reason R` to mark a
  failure and `retry <id> [--stage KEY]` to return a failed card to pending.
- Events `task_block` and `task_unblock` are no longer emitted; a failure is `task_fail`.

### Removed

- The blocked card state and stage state from the CLI, list/ready/stats output, SPEC and
  both READMEs; the block and unblock commands; their events.

### Tests

- 41 node:test scenarios: the four-state behaviour, fail/retry on plain and staged
  cards, ready excluding failed cards, stats counting only the four states, and the
  removal of block/unblock as commands.

### Published

- npm: `hive-tasks@1.6.0` on 2026-12-04.

## [1.5.0] - 2026-12-04

### Added

- `rm <id> [--force] [--json]`: delete a task card. pending, failed, blocked and done
  cards are removed by one compare-and-swap on refs/hive/v1/tasks, which drops the
  card's blob from the tree. A claimed card is refused with exit 2 and a hint to
  release or reopen it first; `--force` releases exactly that claim's hive leases
  before deleting, so a forced delete never strands a lease. An unknown id is exit 2
  and a second delete reports "no such task" instead of succeeding silently, so the
  command is never a silent idempotent.
- Events: `task_delete`, carrying the card id, its state before the delete and the actor.

### Tests

- 40 node:test scenarios: the original 34 unchanged, plus test/delete.test.mjs covering
  every deletable state, blob removal, the claimed refusal and its lease, --force lease
  release, the task_delete event, unknown ids, the non-idempotent second delete and
  --json output.

### Published

- npm: `hive-tasks@1.5.0` on 2026-12-04.

## [1.4.0] - 2026-12-04

### Added

- Stage chains: add accepts repeated --stage ROLE[:ACCEPTANCE] flags and a --stages
  FILE JSON array. A card can carry an ordered chain of stages (key, role, acceptance,
  onFail, runtime state) plus the current stage and its stageState.
- done on a non-final stage marks that stage done, opens the next stage (owner cleared,
  leases released) and keeps the card pending; only the last stage finishes the card.
  done returns nextStage. claim accepts only the current pending stage, while an expired
  claim is still reclaimable.
- fail/block mark the current stage failed/blocked. When the stage has an onFail target
  that is done, the chain rewinds to it (target pending, attempt + 1, card ready again)
  instead of failing the whole card; without a usable target the old whole-card failure
  semantics apply. retry and reopen accept --stage KEY; reopen defaults to the first
  stage and resets a chain so it can run again. done --verify runs the current stage's
  acceptance command.
- Events: stage_done, stage_failed, stage_advanced and stage_rewound.
- Role resolution: resolveRole(repo, name) in src/role.js falls back repo (.hive/
  roles.yaml) -> built-in (adapter dsh, model null, .hive/roles/<name>.md prompt) ->
  synthetic generic contract carrying the name and stage key. It never throws and
  returns a stable shape ({ name, source, adapter, model, prompt, args, stage }).
  show prints the resolved source (repo|default|synthetic); show --json adds
  roleResolved/roleSource; claim is never refused because a role is unconfigured.

### Changed

- list/ready/show JSON always carries stages, stage and stageState. A card created
  without stages reads as stages: [], stage: null, stageState: null; its stored blob and
  every legacy transition are unchanged.
- ready/list role filtering follows the current stage role for staged cards, and ready
  JSON adds readyRole (the role that should pick the card up).

### Tests

- 34 node:test scenarios: the original 24 unchanged, plus test/stages.test.mjs covering
  chain advance, cross-role routing, onFail rewind, reopen --stage, claim gating, legacy
  cards, the three-tier resolveRole fallback, show role source and per-stage acceptance.

### Published

- npm: `hive-tasks@1.4.0` on 2026-12-04.

## [1.3.0] - 2026-12-04

### Added

- reopen <id> [--reason R] [--agent A]: every stored state (pending, claimed, done,
  failed, blocked) can go back to pending. The command clears owner, claimedUntil,
  resultCommit and verdict, keeps attempt and increments it, records reason (default
  "reopened") and appends a reopen event. Reopening a claimed card releases its hive
  leases; reopening a pending card is a no-op, so the command is idempotent.
- Review cards: add --review-of <cardId> stores reviewOf and adds the upstream id to
  after, so the review is ready only when the upstream is done. When a review card
  fails and its upstream is done, the upstream is reopened in the same tree write
  (attempt + 1, reason "test failed: <reason summary>") and the events record reopen
  (via review_failed) and review_failed. A passed review does not touch the upstream.
- list --json keeps reviewOf; show prints review-of.

### Changed

- No stored state is a one-way door any more: done and claimed gain reopen instead of
  relying on the block/unblock detour.

### Tests

- 24 node:test scenarios. test/reopen.test.mjs covers reopening every state, lease
  release, attempt counting, idempotence, missing ids, review reflow and no-reflow.

## [1.2.1] - 2026-12-04

### Fixed

- --help and --version work outside a git repository.

## [1.2.0] - 2026-12-04

### Added

- hive-tasks stats [--json]: counts by state and role, plus the oldest pending card.
- Resource keys: scope entries may be any stable string (resource:port:3000,
  resource:db:dev), so non-file shared resources are leased exactly like files.

## [1.1.0] - 2026-12-03

### Added

- Claim expiry: every claim records claimedUntil. A claimed card past that time is
  reclaimable, so a crashed or starved agent is recovered without an operator.
- renew <id> [--ttl]: extend a claim without releasing it.
- done --verify: run the card acceptance command before finishing; the default stays
  off, because a card is repository content and executing it is a code-execution path.
- resultCommit: done records the commit the work landed on (--sha or HEAD).
- tags, plus freeze semantics: while hive mode is freeze, ready returns only fix-tagged
  cards, so the hotfix can run while the rest waits.
- plan --file: create a whole dependency tree in one tree write (one transaction).

### Changed

- claim now sets claimedUntil alongside owner and attempt.

### Tests

- 14 node:test scenarios: freeze filtering, claim expiry and reclaim, renew, acceptance
  pass/fail, plan DAG creation, plus the earlier claim race and state machine cases.

## [1.0.0] - 2026-12-03

### Added

- Task cards in one git tree behind one ref (refs/hive/v1/tasks), updated with
  compare-and-swap, so a claim has exactly one winner.
- State machine: pending, claimed, done, failed, blocked. ready is derived, never stored.
- Dependencies: after takes task ids; a card is ready only when all of them are done.
- Queue order: priority, then creation time. next returns the single best candidate.
- claim couples the card CAS with hive-consensus leases on the scope paths, with a
  revert when a lease is refused.
- done releases the leases and can record a hive verdict note; fail keeps the attempt
  counter; retry, block and unblock.
- Presence: claims update refs/hive/v1/board/<agent>, so hive board shows the work.
- Events in .hive/events.jsonl.
- SPEC.md and RFC-0001 (why one tree, why the queue is derived).
- 9 node:test scenarios, including two concurrent claims.

[1.5.0]: https://github.com/d86e/hive-tasks/releases/tag/v1.5.0
[1.4.0]: https://github.com/d86e/hive-tasks/releases/tag/v1.4.0
[1.3.0]: https://github.com/d86e/hive-tasks/releases/tag/v1.3.0
[1.1.0]: https://github.com/d86e/hive-tasks/releases/tag/v1.1.0
[1.0.0]: https://github.com/d86e/hive-tasks/releases/tag/v1.0.0