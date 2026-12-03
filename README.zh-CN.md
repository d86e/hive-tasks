# hive-tasks

[English](README.md) · **简体中文**

> 状态：**设计阶段**。这个仓库目前只有规范和设计记录，还没有实现。见 [docs/RFC-0001](docs/RFC-0001-task-cards.md)。

给已经在用 [hive-consensus](https://github.com/d86e/hive-consensus) 协调的 agent 团队加一层工作流：带角色、范围、依赖和状态机的任务卡，让调度器不用猜就能回答三个问题。

- **还剩什么？** 状态为 pending 且依赖都已完成的任务。
- **谁来做？** 任务写明角色，看板告诉谁空闲。
- **做完了吗？** 有终态、有判定、有一个可指的提交。

hive 给 agent 的是原语：路径租约、在场看板、收敛模式、提交判定。hive-tasks 给它的是活：一张崩溃后还在的卡、一条保证顺序的依赖、一个不用从聊天记录里推断的状态。

## 它不是什么

- 不是调度器：它不启动 agent，只告诉调度器下一步允许启动什么。
- 不是规划器：它不拆目标、不生造子任务，那是模型的事。
- 不是数据库：每个任务都是一个 git ref，和 hive 其余部分一样。

## 与另外两块的关系

| 项目 | 回答的问题 |
| --- | --- |
| [merge-on-commit](https://github.com/d86e/merge-on-commit) | 没有人的改动被丢掉 |
| [hive-consensus](https://github.com/d86e/hive-consensus) | 谁在干什么、我能不能碰这个 |
| hive-tasks | 还剩什么、什么顺序、做完了没有 |

## 设计

- [SPEC.md](SPEC.md)：ref 布局、任务 blob、状态机、CLI 面、事件。
- [docs/RFC-0001-task-cards.md](docs/RFC-0001-task-cards.md)：范围决策、待定问题、里程碑。

## 许可

MIT
