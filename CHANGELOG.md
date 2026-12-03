# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[1.1.0]: https://github.com/d86e/hive-tasks/releases/tag/v1.1.0
[1.0.0]: https://github.com/d86e/hive-tasks/releases/tag/v1.0.0
