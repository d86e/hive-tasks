# Contributing

This repository is in the design phase: the most useful contribution right now is
feedback on RFC-0001 and SPEC.md, not code.

## Ground rules

- One protocol family: tasks live under refs/hive/v1/task/**, next to the primitives
  implemented by hive-consensus.
- Every state transition is a compare-and-swap on a task ref.
- No scheduler, no planner, no database, no daemon in this package.
- A change to the state machine or the blob layout is a SPEC change and needs an RFC.

## Once there is code

- Zero dependencies; node built-ins and the git binary.
- Every transition needs a test, including the two-claimant race.
- npm test must pass on Linux and macOS.
