# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[1.0.0]: https://github.com/d86e/hive-tasks/releases/tag/v1.0.0
