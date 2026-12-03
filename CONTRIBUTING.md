# Contributing

## Ground rules

- Zero dependencies. Node built-ins and the git binary only.
- The task board is one tree behind one ref; every mutation is a compare-and-swap.
- Never write to the working tree or the index.
- ready is computed, never stored; the queue has no head pointer.
- Every state transition needs a test, including the two-claimant race.

## Setup

~~~bash
git clone https://github.com/d86e/hive-tasks
cd hive-tasks
npm test
~~~

Node 22.19 or newer, git 2.40 or newer.

## Protocol changes

The card schema, the state machine and the claim order are protocol: change SPEC.md in
the same pull request and add an RFC under docs/ when behavior changes.

## Releasing

Publishing runs from CI with npm trusted publishing (no token, signed provenance).

1. Bump version in package.json and add a CHANGELOG entry.
2. Commit, tag and push: git tag -a v1.0.1 -m v1.0.1 && git push origin main v1.0.1.
3. Create a GitHub release; .github/workflows/publish.yml verifies the tag, runs tests
   and publishes.
