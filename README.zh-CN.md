# hive-tasks

[English](README.md) · **简体中文**

[![CI](https://github.com/d86e/hive-tasks/actions/workflows/ci.yml/badge.svg)](https://github.com/d86e/hive-tasks/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**多个 agent 共用一个仓库时，"还剩什么、什么顺序、谁在做"活在聊天记录里，会话一断就没了。hive-tasks 把它变成一次查询：每个工作单元都是一张卡，存在一棵 git 树、一个 ref 里，带状态机、依赖和角色。**

```
refs/hive/v1/tasks      -> 一棵树
  auth-token-a1b2       -> blob（任务卡）
```

没有服务端、没有数据库、没有队列进程。认领就是对这个 ref 的一次 CAS，所以一张卡只有一个 agent 能赢；它要碰的路径会公告到 [hive-consensus](https://github.com/d86e/hive-consensus) 的看板上，重叠只是可见的信息，不会拒绝任何认领。

> 约 1,400 行 · 零依赖 · git >= 2.40

**给谁用**：已经在用 hive 协调的 agent 团队；发任务的 queen；需要一个稳定列表而不是一段对话的调度器。

**不给谁用**：单 agent 项目；想要调度器的人（本包从不启动 agent）；没有共享仓库的活。

---

## 问题

agent 跑到一半崩了。第 4 个任务做完了吗？没人知道。另一个 agent 完成了任务，queen 的清单已经过期。两个 agent 都读了同一段话，于是都去做"测试"。

一张卡解决它：有 id、状态、owner、尝试次数和判定。"还剩什么"是一条命令，不是记忆。

## 安装

```bash
npx hive-tasks init
npx hive-tasks add --title "auth 改成对象入参" --role coder --scope src/auth.ts --acceptance "npm test -- auth"
```

除了草稿卡，每张卡都必须带 `--acceptance`：卡片必须说明它如何被判定。

## 60 秒体验

```bash
$ hive-tasks add --title "auth 改成对象入参" --role coder --scope src/auth.ts --acceptance "npm test -- auth"
auth-takes-an-object-dea2  [pending]  auth 改成对象入参

$ hive-tasks ready
auth-takes-an-object-dea2         pending  coder      auth 改成对象入参

$ hive-tasks claim auth-takes-an-object-dea2 --agent agent-A
auth-takes-an-object-dea2  [claimed]  auth 改成对象入参
  role: coder   owner: agent-A   attempt: 1

$ hive-tasks claim auth-takes-an-object-dea2 --agent agent-B
hive-tasks: task auth-takes-an-object-dea2 is claimed      # 退出码 2

$ hive-tasks add --title "token 测试" --role tester --after auth-takes-an-object-dea2 --acceptance "npm test -- token"
$ hive-tasks ready
Nothing ready.

$ hive-tasks done auth-takes-an-object-dea2 --verdict pass
$ hive-tasks ready
token-tests-ba66                  pending  tester     token 测试
```

## 命令

| 命令 | 效果 |
| --- | --- |
| add --title T (--acceptance CMD \| --draft) [--role R] [--scope P] [--after ID] [--review-of ID] [--priority N] [--stage ROLE[:ACCEPTANCE]] [--stages FILE] | 建卡；非草稿卡必须带 --acceptance，--draft 建草稿卡；--review-of 挂到它要评审的卡上；--stage/--stages 建阶段链 |
| list [--state S] [--role R] [--json] | 所有卡，含草稿 |
| show <id> [--json] | 单张卡、它的阶段链、draft 标记，以及解析到的角色来源 |
| ready [--limit N] [--role R] [--json] | 依赖已完成的 pending 非草稿卡，按优先级、再按时间排序 |
| next [--role R] | 只给最优的那一张 |
| claim <id> --agent A [--ttl 5m] | 先卡片 CAS，再把 scope 路径公告到 hive-consensus 看板 |
| renew <id> [--ttl 5m] | 续期认领，长任务不会被抢 |
| done <id> [--sha S] [--verdict pass\|fail] [--verify] | 完成、释放认领的公告、记录 resultCommit；带阶段的卡会打开下一阶段；--verify 先跑当前阶段的验收 |
| plan --file plan.json | 一次事务创建整棵依赖树；每个 entry 需要 --acceptance，除非设置 "draft": true |
| fail <id> --reason R | 失败是数据：attempt 保留；阶段有已 done 的 onFail 目标时改为回退 |
| retry <id> [--stage KEY] | failed 回到 pending（或把链复位到 KEY） |
| reopen <id> [--reason R] [--agent A] [--stage KEY] | 任何状态回到 pending；清 owner、认领、结果与判定，attempt + 1；释放认领时的公告；带阶段的卡复位到 KEY（默认第一阶段） |
| rm <id> [--force] [--json] | 删除 pending/failed/done 的卡；claimed 的卡默认拒绝（退出码 2），加 --force 会先释放公告再删 |

退出码：0 成功，1 内部错误，2 被拒（已被认领、状态不对、依赖缺失、模式 freeze、缺 --acceptance、认领草稿卡）。

## 资源 key

scope 里通常放路径，但租约层并不关心内容：任何稳定字符串都行。共享资源用前缀表达：

~~~bash
hive-tasks add --title "起 dev server" --acceptance "curl -sf localhost:3000/health" --scope src/web --scope resource:port:3000
hive-tasks add --title "跑迁移"        --acceptance "npm run migrate:verify" --scope resource:db:dev
~~~

两张卡写了同一个资源，可以同时被认领：后一次认领会公告这个 key，并把人家的存活公告作为 overlap 返回。不需要额外的东西：没有守护进程去盯端口，也没有认领会因此被拒。

## 统计

~~~bash
hive-tasks stats
hive-tasks stats --json
~~~

按状态和角色计数，外加最老的 pending 卡。

## claim 怎么走

1. 卡片 CAS 把 pending 推到 claimed（一张卡唯一赢家）；
2. scope 里每个路径都公告到 hive-consensus 的租约看板：后来者覆盖公告，别人的存活公告作为 overlap 返回；
3. done、fail、retry、reopen 和 rm --force 释放这次认领自己写的公告。

公告永远不拒绝认领：两个 agent 可以同时持有 scope 重叠的两张卡，队列本来就该允许这种情况。真正撞车的改动由 merge-on-commit 在提交时合并；**卡是权威，公告是看板上的可见性**。

## agent 中途死掉怎么办

每次认领都带 claimedUntil（--ttl，默认 5 分钟）。时间一过，这张卡就是**可回收的**：下一个来认领的 agent 直接接管，attempt +1，不需要人工介入：

~~~bash
$ hive-tasks claim slow-task-1a2b --agent agent-A --ttl 1s
$ # agent A 在这里崩溃
$ sleep 2
$ hive-tasks claim slow-task-1a2b --agent agent-B     # attempt 2，owner agent-B
~~~

跑得久的健康任务用 renew 续期。

## 删除卡片

不再需要的卡可以删掉：

~~~bash
$ hive-tasks rm stale-card-1a2b
stale-card-1a2b  deleted  [pending]  stale card

$ hive-tasks rm working-card-9f8e
hive-tasks: task working-card-9f8e is claimed by agent-A; release or reopen it first, or use --force   # 退出码 2
$ hive-tasks rm working-card-9f8e --force     # 先释放认领时的租约，再删除
~~~

pending、failed、done 的卡都可以删，草稿卡也可以（draft 是标记而不是状态）。
claimed 的卡是**故意保护**的：要加
--force 才删，并且会先释放这次认领持有的 hive 租约，不会留下孤儿租约。未知 id 退出码
为 2；第二次删除会报 "no such task"，不会静默成功。

## 验收与冻结

每张新卡都必须带验收命令，或者以草稿方式创建。验收命令**默认不执行**——卡片是仓库内容，默认执行等于让别人 push 一段代码就能在你机器上跑：

~~~bash
$ hive-tasks add --title "auth 改成对象入参" --acceptance "npm test -- auth"
$ hive-tasks done auth-takes-an-object-dea2 --verify      # 执行验收，记录 resultCommit
$ hive-tasks done auth-takes-an-object-dea2               # 只记录 resultCommit
~~~

这条规则是强制的：两个 flag 都不带时 add 退出码 2，且不写入任何卡。

~~~bash
$ hive-tasks add --title "auth 改成对象入参"
hive-tasks: add: --acceptance is required (or pass --draft for a draft card)   # 退出码 2
~~~

hive 处于 freeze 模式时，ready 只返回带 fix 标签的卡，让热修能跑、其余等待。

## 草稿卡

用 --draft 表示"先挂到看板、但还不该被认领"的活。它跳过验收要求，并在 blob 里存 `draft: true`（普通卡完全不写这个 key）：

~~~bash
$ hive-tasks add --title "auth 改成对象入参（先写 spec）" --draft
auth-takes-an-object-dea2  [pending]  auth 改成对象入参（先写 spec）
  role: worker   owner: -   attempt: 0
  draft: true (never ready, not claimable)
~~~

draft 是**标记而不是状态**：卡片仍然走 pending/claimed/done/failed 四态，但 ready 和 next 永远不返回它，claim 会以退出码 2 拒绝它；list 和 show 会暴露这个标记。没有"取消草稿"命令：要让搁置的卡进入队列，rm 掉再用 --acceptance 重新建卡。

plan --file 对每个 entry 套用同样的规则，也可以改用 "draft": true 豁免；缺 acceptance 会拒绝整份 plan，并指出是哪个 entry：

~~~json
[
  { "key": "impl",  "title": "实现 auth",    "acceptance": "npm test" },
  { "key": "idea",  "title": "搁置重构",     "draft": true }
]
~~~

## 评审回流（review-of）

评审卡可以指向它要测的卡：

~~~bash
$ hive-tasks add --title "评审 auth" --role reviewer --review-of auth-takes-an-object-dea2 --acceptance "npm test -- auth"
~~~

reviewOf 会存进卡里，同时把上游 id 补进 after——实现 done 之前评审卡不会 ready。评审
失败时上游卡自动重开（attempt + 1，reason "test failed: ..."），评审卡自己变 failed，
可以 retry；评审通过则不动上游。

## 阶段链

一张卡可以带一条有序的阶段链，每个阶段有自己的角色、可选验收命令和可选 onFail 目标：

~~~bash
$ hive-tasks add --title "上线 auth" --acceptance "npm test" --stage coder --stage tester:"npm test" --stage reviewer
$ hive-tasks claim ship-auth-1a2b --agent agent-A     # coder 阶段
$ hive-tasks done ship-auth-1a2b                      # 本阶段完成，下一阶段打开，卡仍是 pending
$ hive-tasks ready --role tester                      # 同一张卡，现在路由给 tester
~~~

done 只把当前阶段标 done 并打开下一阶段：释放认领、不释放整卡；只有最后一个阶段结束才
把整卡置 done。claim 只接受当前 pending 阶段，所以两个 agent 不会同时跑两个阶段。
--stages FILE 用一段 JSON 数组一次写出显式 key、每阶段验收和 onFail：

~~~json
[
  { "key": "code", "role": "coder" },
  { "key": "test", "role": "tester", "onFail": "code" }
]
~~~

带 onFail 的阶段失败、且目标阶段已 done 时，链会回退：目标及其后的阶段重新变 pending，
attempt + 1，卡片回到更早角色的队列，而不是整卡失败。没有可用 onFail 时 fail 仍然让
整卡失败。reopen --stage KEY（默认第一个阶段）可以把链复位重跑。不带阶段的卡保持原来的
「单隐式阶段」行为，连存下来的 blob 都不变。

## 角色解析

角色是自由字符串，不是枚举，所以解析角色永远不会阻塞一张卡。show 会打出角色来源：

~~~bash
$ hive-tasks show ship-auth-1a2b
  role-source: default (adapter dsh, model -)
~~~

resolveRole(repo, name) 依次尝试三级回退，且永不抛错：

1. repo：.hive/roles.yaml（runner 读的同一个文件）里有该角色，取它的 adapter、model
   和 prompt 文件；
2. default：内置角色（coder、tester、reviewer、researcher、planner、worker、queen）
   用 adapter dsh、model null，prompt 取 .hive/roles/<name>.md（若存在）；
3. synthetic：其他任何名字生成一个通用契约，带上名字和当前阶段 key。

show --json 会把完整解析结果放在 roleResolved（{ name, source, adapter, model, prompt,
args, stage }）里，并附带 roleSource，runner / supervisor 可以直接消费；claim 不会因为
角色没配置就拒绝任何卡。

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
