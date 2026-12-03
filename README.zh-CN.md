# hive-tasks

[English](README.md) · **简体中文**

[![CI](https://github.com/d86e/hive-tasks/actions/workflows/ci.yml/badge.svg)](https://github.com/d86e/hive-tasks/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**多个 agent 共用一个仓库时，"还剩什么、什么顺序、谁在做"活在聊天记录里，会话一断就没了。hive-tasks 把它变成一次查询：每个工作单元都是一张卡，存在一棵 git 树、一个 ref 里，带状态机、依赖和角色。**

```
refs/hive/v1/tasks      -> 一棵树
  auth-token-a1b2       -> blob（任务卡）
```

没有服务端、没有数据库、没有队列进程。认领就是对这个 ref 的一次 CAS，所以只有一个 agent 能赢；它要碰的路径同时在 [hive-consensus](https://github.com/d86e/hive-consensus) 里被租下。

> 约 700 行 · 零依赖 · git >= 2.40

**给谁用**：已经在用 hive 协调的 agent 团队；发任务的 queen；需要一个稳定列表而不是一段对话的调度器。

**不给谁用**：单 agent 项目；想要调度器的人（本包从不启动 agent）；没有共享仓库的活。

---

## 问题

agent 跑到一半崩了。第 4 个任务做完了吗？没人知道。另一个 agent 完成了任务，queen 的清单已经过期。两个 agent 都读了同一段话，于是都去做"测试"。

一张卡解决它：有 id、状态、owner、尝试次数和判定。"还剩什么"是一条命令，不是记忆。

## 安装

```bash
npx hive-tasks init
npx hive-tasks add --title "auth 改成对象入参" --role coder --scope src/auth.ts
```

## 60 秒体验

```bash
$ hive-tasks add --title "auth 改成对象入参" --role coder --scope src/auth.ts
auth-takes-an-object-dea2  [pending]  auth 改成对象入参

$ hive-tasks ready
auth-takes-an-object-dea2         pending  coder      auth 改成对象入参

$ hive-tasks claim auth-takes-an-object-dea2 --agent agent-A
auth-takes-an-object-dea2  [claimed]  auth 改成对象入参
  role: coder   owner: agent-A   attempt: 1

$ hive-tasks claim auth-takes-an-object-dea2 --agent agent-B
hive-tasks: task auth-takes-an-object-dea2 is claimed      # 退出码 2

$ hive-tasks add --title "token 测试" --role tester --after auth-takes-an-object-dea2
$ hive-tasks ready
Nothing ready.

$ hive-tasks done auth-takes-an-object-dea2 --verdict pass
$ hive-tasks ready
token-tests-ba66                  pending  tester     token 测试
```

## 命令

| 命令 | 效果 |
| --- | --- |
| add --title T [--role R] [--scope P] [--after ID] [--review-of ID] [--priority N] | 建卡；--review-of 挂到它要评审的卡上 |
| list [--state S] [--role R] [--json] | 所有卡 |
| ready [--limit N] [--role R] [--json] | 依赖已完成的 pending 卡，按优先级、再按时间排序 |
| next [--role R] | 只给最优的那一张 |
| claim <id> --agent A [--ttl 5m] | 先卡片 CAS，再对 scope 拿 hive 租约 |
| renew <id> [--ttl 5m] | 续期认领，长任务不会被抢 |
| done <id> [--sha S] [--verdict pass\|fail] [--verify] | 完成、释放租约、记录 resultCommit；--verify 先跑验收命令 |
| plan --file plan.json | 一次事务创建整棵依赖树 |
| fail <id> --reason R | 失败是数据：attempt 保留 |
| retry <id> | failed 或 blocked 回到 pending |
| block <id> --reason R / unblock <id> | 挂起而不丢卡 |
| reopen <id> [--reason R] [--agent A] | 任何状态回到 pending；清 owner、认领、结果与判定，attempt + 1；释放认领时的租约 |

退出码：0 成功，1 内部错误，2 被拒（已被认领、状态不对、依赖缺失、模式 freeze、路径忙）。

## 资源 key

scope 里通常放路径，但租约层并不关心内容：任何稳定字符串都行。共享资源用前缀表达：

~~~bash
hive-tasks add --title "起 dev server" --scope src/web --scope resource:port:3000
hive-tasks add --title "跑迁移"        --scope resource:db:dev
~~~

两张卡写了同一个资源，就不可能同时被认领——和文件拿到的是同一种保证。不需要额外的东西：没有守护进程去盯端口。

## 统计

~~~bash
hive-tasks stats
hive-tasks stats --json
~~~

按状态和角色计数，外加最老的 pending 卡。

## claim 怎么走

1. 卡片 CAS 把 pending 推到 claimed（唯一赢家）；
2. 对 scope 里的路径拿 hive 租约，要么全拿要么不拿；
3. 租约被拒就把卡 CAS 回 pending 并记原因。

回滚是我们自己持有的另一次 CAS，所以输掉竞争不会泄漏租约。**卡是权威，租约是礼貌**——它只是让两个 agent 不去碰同一个文件。

## agent 中途死掉怎么办

每次认领都带 claimedUntil（--ttl，默认 5 分钟）。时间一过，这张卡就是**可回收的**：下一个来认领的 agent 直接接管，attempt +1，不需要人工介入：

~~~bash
$ hive-tasks claim slow-task-1a2b --agent agent-A --ttl 1s
$ # agent A 在这里崩溃
$ sleep 2
$ hive-tasks claim slow-task-1a2b --agent agent-B     # attempt 2，owner agent-B
~~~

跑得久的健康任务用 renew 续期。

## 验收与冻结

卡片可以带一条验收命令。**默认不执行**——卡片是仓库内容，默认执行等于让别人 push 一段代码就能在你机器上跑：

~~~bash
$ hive-tasks add --title "auth 改成对象入参" --acceptance "npm test -- auth"
$ hive-tasks done auth-takes-an-object-dea2 --verify      # 执行验收，记录 resultCommit
$ hive-tasks done auth-takes-an-object-dea2               # 只记录 resultCommit
~~~

hive 处于 freeze 模式时，ready 只返回带 fix 标签的卡，让热修能跑、其余等待。

## 评审回流（review-of）

评审卡可以指向它要测的卡：

~~~bash
$ hive-tasks add --title "评审 auth" --role reviewer --review-of auth-takes-an-object-dea2
~~~

reviewOf 会存进卡里，同时把上游 id 补进 after——实现 done 之前评审卡不会 ready。评审
失败时上游卡自动重开（attempt + 1，reason "test failed: ..."），评审卡自己变 failed，
可以 retry；评审通过则不动上游。

## 和谁配合

| 项目 | 回答的问题 |
| --- | --- |
| [merge-on-commit](https://github.com/d86e/merge-on-commit) | 没有人的改动被丢掉 |
| [hive-consensus](https://github.com/d86e/hive-consensus) | 谁在干什么、我能不能碰这个 |
| hive-tasks | 还剩什么、什么顺序、做完了没有 |

## 设计

- [SPEC.md](SPEC.md)：ref 布局、卡片结构、状态机、claim 算法、退出码。
- [docs/RFC-0001-task-cards.md](docs/RFC-0001-task-cards.md)：为什么用一棵树而不是每任务一个 ref，为什么队列是推导出来的。

## 限制

- **不是调度器**：它从不启动 agent；调度器读 ready/next 再 spawn。
- **一个 ref 意味着单写者**：认领会串行并重试，这是刻意的。
- **没有逐卡历史**：用 .hive/events.jsonl，或给这一个 ref 打开 reflog。
- **单仓库**：卡片不跨仓库。

## 许可

MIT
