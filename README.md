# hive-tasks

**English** · [简体中文](README.zh-CN.md)

> Status: **design phase**. This repository currently holds the specification and the
> design record; there is no implementation yet. See [docs/RFC-0001](docs/RFC-0001-task-cards.md).

A workflow layer for agent teams that already coordinate through
[hive-consensus](https://github.com/d86e/hive-consensus): task cards with a role, a
scope, dependencies and a state machine, so a dispatcher can answer three questions
without guessing.

- **What is left to do?** Tasks that are pending and whose dependencies are done.
- **Who should do it?** The task names a role; the board says who is free.
- **Is it finished?** A terminal state, a verdict, and a commit to point at.

hive gives agents primitives: a lease on a path, a presence board, a freeze mode, a
verdict on a commit. hive-tasks gives them work: a card that survives a crash, a
dependency that keeps order, and a state nobody has to infer from a chat log.

## What it is not

- Not a scheduler. It does not start agents; it tells a dispatcher what may start next.
- Not a planner. It does not split goals or invent subtasks; that stays with the model.
- Not a database. Every task is a git ref, like the rest of hive.

## Relation to the other two pieces

| Project | Question it answers |
| --- | --- |
| [merge-on-commit](https://github.com/d86e/merge-on-commit) | nobody lost their changes |
| [hive-consensus](https://github.com/d86e/hive-consensus) | who is doing what, and may I touch this |
| hive-tasks | what is left, in which order, and is it done |

## Design

- [SPEC.md](SPEC.md) — ref layout, task blob, state machine, CLI surface, events.
- [docs/RFC-0001-task-cards.md](docs/RFC-0001-task-cards.md) — scope decisions, open questions, milestones.

## License

MIT
