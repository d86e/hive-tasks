# RFC-0001: task cards

Status: draft, for discussion.
Date: 2026-12-03.

## Context

merge-on-commit protects content; hive-consensus coordinates presence and leases.
Neither answers "what is left to do, in what order, and who should pick it up".
Today that answer lives in a chat prompt: the queen writes a list, agents read it, and
after a crash or a restart nobody knows which item was actually done.

A task card fixes that by making each unit of work a ref with a state machine, so the
answer is a query, not a memory.

## Decision 1: separate package or a hive subcommand

Options:

- **A. Separate package (hive-tasks), depending on hive-consensus as a library.**
  hive stays a small set of primitives; tasks evolve on their own schedule; a team that
  only wants leases does not install the workflow layer.
- **B. Fold into hive-consensus as "hive task".** One install, one namespace, no version
  skew. Cost: hive grows a workflow opinion, and a task-semantics change forces a hive
  release.

Recommendation: **A**, with one prerequisite: hive-consensus exports a small
programmatic entry (open a repo, read/write refs, lease, mode, verdict) so hive-tasks
does not shell out to the CLI. That export is additive and does not change hive behavior.

The namespace stays refs/hive/v1/task/** either way: it is one protocol family, and a
task must be claimable with the same lease primitive.

## Decision 2: what a task is

A card carries intent (title, goal), entitlement (role), touch surface (scope), ordering
(after) and lifecycle (state). It deliberately does NOT carry:

- the diff or the patch: that is git's;
- the worktree or agent configuration: that is the dispatcher's;
- checklists or sub-tasks: a model splits work, not a data structure.

Rationale: every field added here is a field the dispatcher must keep in sync. The card
is a contract, not a plan.

## Decision 3: one tree, one ref (not one ref per task)

Options considered:

- **A. One ref per task** (refs/hive/v1/task/<id>/__key__). Independent atomicity and a
  natural listing, but the ref count grows with the backlog, every claim needs two
  compare-and-swaps (task + lease), and a crash between them leaves an inconsistency.
- **B. One tree behind one ref** (refs/hive/v1/tasks). A mutation is read-tree, replace
  one entry, write-tree, update-ref. One CAS, atomic across any number of tasks, one
  object to push. Claiming serializes on the ref, which is what a queue does.
- **C. Append-only event files** (.hive/tasks/<id>-<ts>.json). Perfect history, but two
  agents can both append a claim; there is no atomic winner without a lock. Rejected.
- **D. SQLite or JSON in the repo.** Merge conflicts, binary blobs, not shareable.
  Rejected.

Decision: **B**. It is the lightest thing that is still atomic, and it makes
"claim this card and mark the previous one blocked" a single operation.

Claim order follows from this: CAS the task first (the card is the authority and the CAS
picks one winner), then claim the hive leases. If a lease is refused, revert the card to
pending with a reason. Reverting is another CAS we own, so nothing leaks - unlike
lease-first, where a lost race strands held leases.

Trade-offs accepted:

- every mutation rewrites the whole tree; at a few hundred tasks this is microseconds,
  and archiving done tasks keeps it there;
- there is no per-task history. History comes from .hive/events.jsonl, or from turning on
  reflog for this one ref (git config core.logAllRefUpdates always).

## Decision 4: readiness is computed, not stored

Storing the queue (or a head pointer) invites drift: a dependency finishes and nobody
updates the dependent; a card is claimed and the queue still lists it.

So the queue is the task tree filtered and sorted - priority, then createdAt - and
nothing else is stored. Claiming is still a CAS on the card, so the ordering is an
optimization for who looks first, never a lock.
Computing it makes ready a query over after + state, and the state machine only needs
pending / claimed / done / failed / blocked.

## Decision 5: claim = card CAS then leases, with revert

Two resources move when a task is claimed: the paths (hive leases) and the card (task
ref). The order is:

1. claim the leases (all of them, atomically);
2. CAS the task from pending to claimed;
3. if step 2 fails, release the leases.

The reverse order would mark a task claimed while another agent holds the path, which is
worse than a few wasted milliseconds of lease.

## Decision 6: failure is data

A failed run keeps its attempt counter and its reason. retry moves failed -> pending,
never silently back to ready, so a dispatcher can apply its own policy (max attempts,
re-slice after N failures).

## Open questions

1. **Who may add tasks?** Any agent, or only the queen? (a) anyone, createdBy recorded;
   (b) queen only, enforced by role check; (c) anyone, but non-queen tasks start blocked.
2. **Where does the id come from?** slug + random suffix (proposed) or uuid? Slug ids are
   readable in ref names and in the dashboard; uuid never collides.
3. **Retry policy**: automatic retry after N minutes, or manual only? The card stores
   attempt; the policy belongs to the dispatcher.
4. **Multiple owners**: should a task support pairing (two agents on one card)? v1 says
   no; pairing needs owner to be a list and the claim to be atomic over two agents.
5. **Cross-task path sharing**: two tasks may legitimately touch the same file in
   different worktrees. v1 treats that as a lease conflict and leaves the second task
   pending; confirm that is acceptable rather than scheduling by file.
6. **Deletion**: should a done task be deletable, or only archived? Refs accumulate.

## Milestones

| Version | Scope | Estimate |
| --- | --- | --- |
| 0.1.0 | add / list / show / ready, JSON output, tests | 1 day |
| 0.2.0 | claim / done / fail + hive lease coupling + events | 1 day |
| 0.3.0 | retry / block / unblock, attempt policy hooks | 0.5 day |
| 1.0.0 | SPEC frozen, docs, CI, trusted publishing | 0.5 day |

Prerequisite: hive-consensus 1.2.0 exports its library entry.

## Risks

- **Two sources of truth.** Task state and lease state can disagree after a crash (task
  claimed, lease expired). Mitigation: leases are short; a dispatcher reconciles
  claimed-but-expired leases on start and marks those tasks failed with a reason.
- **Ref growth.** Every task is a ref forever. Mitigation: an archive convention plus a
  prune command, decided in open question 6.
- **Version skew.** hive-tasks requires a minimum hive version; a newer hive must not
  break older tasks. Mitigation: the v field in the blob and a compatibility test.
