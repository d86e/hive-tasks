# hive-tasks

[English](README.md) · **简体中文**

[![CI](https://github.com/d86e/hive-tasks/actions/workflows/ci.yml/badge.svg)](https://github.com/d86e/hive-tasks/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**多个智能体（agent）共用一个仓库时，“还剩什么、什么顺序、谁在做”活在聊天记录里，会话一断就没了。hive-tasks 把它变成一次查询：每个工作单元都是一个任务，存在一棵 git 树、一个 ref 里，带状态机、可选阶段链、依赖和角色。**

```
refs/hive/v1/tasks      -> 一棵树
  auth-token-a1b2       -> blob（任务）
```

没有服务端、没有数据库、没有队列进程。认领就是对这个 ref 的一次 CAS，所以一个任务只有一个智能体能赢；它要碰的路径会公告到 [hive-consensus](https://github.com/d86e/hive-consensus) 的看板上，重叠只是可见的信息，不会拒绝任何认领。

> 约 1,600 行 · 零依赖 · Node.js >= 22.19 · git >= 2.40

**给谁用**：已经在用 hive 协调的智能体团队；发任务的女王；需要一个稳定列表而不是一段对话的调度器。

**不给谁用**：单智能体项目；想要调度器的人（本包从不启动智能体）；没有共享仓库的活。

---

## 问题

智能体跑到一半崩了。第 4 个任务做完了吗？没人知道。另一个智能体完成了任务，女王的清单已经过期。两个智能体都读了同一段话，于是都去做“测试”。

一个任务解决它：有 id、状态、owner、尝试次数和判定。“还剩什么”是一条命令，不是记忆。

## 安装

hive-tasks 需要 Node.js >= 22.19 和 git >= 2.40。`init` 创建 `.hive/`，并在
`AGENTS.md` 里加一小节 hive-tasks 说明：

```bash
npx hive-tasks init
npx hive-tasks add --title "auth takes an object" --role coder --scope src/auth.ts --acceptance "npm test -- auth"
```

除了草稿任务，每个任务都必须带 `--acceptance`：任务必须说明它如何被判定。

## 60 秒体验

```bash
$ hive-tasks add --title "auth takes an object" --role coder --scope src/auth.ts --acceptance "npm test -- auth"
auth-takes-an-object-dea2  [pending]  auth takes an object
  role: coder   owner: -   attempt: 0
  scope: src/auth.ts

$ hive-tasks ready
auth-takes-an-object-dea2         pending  coder      auth takes an object

$ hive-tasks claim auth-takes-an-object-dea2 --agent agent-A
auth-takes-an-object-dea2  [claimed]  auth takes an object
  role: coder   owner: agent-A   attempt: 1
  scope: src/auth.ts

$ hive-tasks claim auth-takes-an-object-dea2 --agent agent-B
hive-tasks: task auth-takes-an-object-dea2 is claimed      # 退出码 2

$ hive-tasks add --title "token tests" --role tester --after auth-takes-an-object-dea2 --acceptance "npm test -- token"
$ hive-tasks ready
Nothing ready.

$ hive-tasks done auth-takes-an-object-dea2 --verdict pass
$ hive-tasks ready
token-tests-ba66                  pending  tester     token tests
```

## 命令

| 命令 | 效果 |
| --- | --- |
| init | 创建 .hive/，并在 AGENTS.md 里加 hive-tasks 小节 |
| add --title T (--acceptance CMD \| --draft) [--role R] [--scope P] [--after ID] [--review-of ID] [--tag T] [--priority N] [--goal G] [--effort none\|off\|low\|medium\|high\|max] [--model M] [--stage ROLE[:ACCEPTANCE]] [--stages FILE] | 创建任务；非草稿任务必须带 --acceptance，--draft 创建草稿任务；--review-of 挂到它要评审的任务上；--stage/--stages 建阶段链 |
| edit <id> [--title T] [--scope-add P] [--scope-remove P] [--acceptance CMD] [--priority N] [--after-set ID,ID] [--tag +T/-T] [--role R] [--effort none\|off\|low\|medium\|high\|max] [--model M] [--superseded\|--no-superseded] | 只改传入的字段，且只对 pending/failed 任务生效；空 --acceptance 被拒，草稿可用 --acceptance - 清空；scope 改动会同步任务自己的公告 |
| split <id> --into '<json array>' [--keep] [--reason R] [--json] | 把一个任务拆成更细的多个任务；父任务默认标 superseded 并指向第一个新任务，--keep 保留父任务并让新任务以它为前置 |
| supersede <id> --reason R [--replaced-by ID] | 退休一张任务（不是 done/failed），不再进入 ready、next 和 claim |
| list [--state S] [--role R] [--json] [--limit N] [--cursor C] [--include-superseded] | 所有任务，或一页服务端分页结果（`{ items, total, cursor, hasMore, skipped }`），stateChangedAt 倒序；默认隐藏 superseded 任务，--include-superseded 返回全量 |
| show <id> [--json] | 单个任务、它的阶段链、draft/superseded 标记，以及解析到的角色来源 |
| ready [--limit N] [--role R] [--json] | 依赖已完成的 pending 非草稿、非 superseded 任务，按优先级、再按时间排序 |
| next [--role R] [--json] | 只给最优的那一个 |
| claim <id> --agent A [--ttl 5m] | 先 CAS 任务，再把 scope 路径公告到 hive-consensus 公告看板 |
| claim-many --agent A --ids id,id,... [--ttl 5m] [--json] | 一次写板 CAS 认领多张卡；已被认领、不存在或未就绪的 id 作为 `skipped` 返回，不算错误 |
| renew <id> [--ttl 5m] | 续期认领，长任务不会被中途回收 |
| done <id> [--sha S] [--verdict pass\|fail] [--verify] | 完成、释放认领的公告、记录 resultCommit；带阶段的任务会打开下一阶段；--verify 先跑当前阶段的验收 |
| plan --file plan.json | 一次事务创建整棵依赖树；entry 可带 title、key、acceptance（或 "draft": true）、role、scope、after、priority、tags、goal 和 stages |
| fail <id> --reason R | 失败是数据：attempt 保留；阶段有已 done 的 onFail 目标时改为回退 |
| retry <id> [--stage KEY] | failed 回到 pending（或把链复位到 KEY） |
| reopen <id> [--reason R] [--agent A] [--stage KEY] | 任何状态回到 pending；清 owner、认领、结果与判定，attempt + 1；释放认领时的公告；带阶段的任务复位到 KEY（默认第一阶段） |
| rm <id> [--force] [--json] | 删除 pending/failed/done 的任务；claimed 的任务默认拒绝（退出码 2），加 --force 会先释放公告再删 |
| counts [--json] | 各状态存活计数、`live`、superseded 计数和最老 pending 任务，来自轻量索引 |
| reindex [--json] | 重建并持久化派生任务索引；只读命令永远不写它 |
| gc --archive --before ISO [--keep-events-mb N] [--json]，gc --list [--json] | 把已终结的历史归档到一次性批次 ref、轮转事件日志、清掉归档任务的 run/公告 ref 并打包 refs；有 claimed 任务时拒绝 |
| stats [--json] | 按状态和角色计数，外加最老的 pending 任务；superseded 单独计数（同样走索引） |

退出码：0 成功，1 内部错误（包括有 claimed 任务时 `gc --archive` 的拒绝），2 被拒（已被认领、
状态不对、任务不存在、依赖缺失、模式 freeze、阶段链非法、缺 --acceptance、认领草稿任务、
gc 参数非法）。

## 时间戳

每个任务都存 `stateChangedAt`：它上一次真正换状态或换阶段的 ISO 时间（lane =
任务状态 + 当前阶段 + 阶段状态）。pending 任务被认领、done、fail、retry、reopen 以及
阶段切换，在真正改变 lane 时会移动它，包括保持 pending 的阶段推进。不改变 lane 的
操作——renew、外部改 title/goal、过期认领被接管但任务仍是 claimed、reopen 到本来就在
的状态——都不会移动它。list、ready、next 和 show 的 JSON 都会带这个字段；1.8.1 之前
写入的任务没有该字段，读取方回退到 `updatedAt`。

## 资源 key

scope 里通常放路径，但公告层并不关心内容：任何稳定字符串都行。共享资源用前缀表达：

~~~bash
hive-tasks add --title "起 dev server" --acceptance "curl -sf localhost:3000/health" --scope src/web --scope resource:port:3000
hive-tasks add --title "跑迁移"        --acceptance "npm run migrate:verify" --scope resource:db:dev
~~~

两个任务写了同一个资源，可以同时被认领：后一次认领会公告这个 key，并把人家的存活公告
作为 overlap 返回。不需要额外的东西：没有守护进程去盯端口，也没有认领会因此被拒。

## 推理提示

任务可以带两个可选提示，供执行它的 agent 使用：`effort`（none、off、low、medium、high、max）和
自由字符串 `model`。创建时用 `--effort`/`--model` 设置；pending 或 failed 的任务之后可用
`edit` 修改。空值在 add 表示“不设置”，在 edit 表示“不覆盖”。

~~~bash
$ hive-tasks add --title "重构 auth" --acceptance "npm test -- auth" --effort high --model gpt-5.2-codex
~~~

提示写入 task blob，并由 `list`、`show`、分页 list 和 `ready --json` 输出。它们只是元数据：
dispatch、ready 和 claim 都不读取；1.14.0 之前写入（或没有设置提示）的任务读出来是空字符串。

## 统计
## 统计

~~~bash
hive-tasks stats
hive-tasks stats --json
~~~

按状态和角色计数，外加最老的 pending 任务。superseded 任务保留原 lane，但单独计数：
JSON 里是 `superseded`，文本输出单独一行；它们不计入 byState/byRole，也不参与最老 pending。

## 分页与计数

大看板按页读取。`--limit` 和/或 `--cursor` 会把 `list` 切成服务端分页：

~~~bash
$ hive-tasks list --json --state pending --limit 50 --cursor 0
{ "items": [ ... ], "total": 1234, "cursor": 50, "hasMore": true, "skipped": 0 }
$ hive-tasks list --json --state pending --limit 50 --cursor 50   # 下一页
~~~

- 行按 `stateChangedAt` 倒序，时间相同按 id 升序，保证翻页顺序稳定；
- `cursor` 是上一页返回的数字偏移；`--limit`/`--cursor` 只接受文档范围内的十进制
  整数（`0x10`、`1e1`、`+3`、`2.0`、带空格的 `" 5 "`、`-0` 都会被拒）；
- `total` 是过滤后的存活总数，调用方能算出还剩几页；
- 默认隐藏 superseded 任务，因此分页 total 与 `counts` 对得上；
  `--include-superseded` 返回包含它们的全量视图；
- 只读取当前页的任务 blob；过滤、排序和总数来自轻量索引
  （`refs/hive/v1/tasks-index`）。只读命令永不写该索引：缺失/过期/损坏时只为本次
  命令在内存中重建，`reindex` 才持久化；只读仓库没有可用索引时明确报错，不会全树
  扫描或崩溃。索引行 id 与任务 id 不一致时计入 `skipped`（`show` 会拒绝），不再
  静默丢任务。

写板用的临时 `GIT_INDEX_FILE` 放在系统临时目录，不落在 `.hive/`；成功和失败路径都会
删除。命令启动时还会清理超过 10 分钟且 pid 已死的陈旧临时索引文件，进程被杀也不会在
仓库里堆积二进制索引文件。

不带 `--limit`/`--cursor` 的 `list` 仍返回完整数组。`counts --json` 直接从索引返回
各状态计数，不解析任何任务：

~~~bash
$ hive-tasks counts --json
{ "total": 1234, "live": 1232, "byState": { "pending": 1200, "claimed": 3, "done": 30, "failed": 1 },
  "superseded": 2, "oldestPending": { "id": "auth-token-a1b2", "createdAt": "..." } }
~~~

`show <id> --json` 只读取那一个任务的 blob。`stats` 保持原有输出形状
（byState、byRole、superseded、oldestPending），同样由索引支撑。`ready` 和 `next` 也走
索引：依赖状态、draft/superseded/fix 标记、阶段就绪、认领过期和排队顺序都从索引行
计算，只解析返回给调用方的任务，因此 10 万任务仓库上的调度器不再全树扫描。

## claim 怎么走

1. 任务 CAS 把 pending 推到 claimed（一个任务唯一赢家）。若每次 CAS 重试都被别的写者抢先，
   claim 会以退出码 1 报 contention 并且不写任何公告；事件和 presence ref 只在任务落库后写；
2. scope 里每个路径都公告到 hive-consensus 的公告看板：后来者覆盖公告，别人的存活公告
   作为 overlap 返回；
3. done、fail、reopen 和 rm --force 释放这次认领自己写的公告（retry 只接受 failed 任务，
   它的认领已由 fail 释放）。

`claim-many --agent A --ids a,b,c [--ttl 5m]` 对多张卡执行同样的 CAS：一次内存计算、一棵新树提交，
成功后逐个公告。已被认领、不存在、draft/superseded 或未就绪的 id 作为 `skipped` 返回（命令仍
exit 0）；板 CAS 丢失时整个命令 exit 1 且不改动任何东西。`--json` 返回 `{ results, claimed, skipped }`。

公告永远不拒绝任务：两个智能体可以同时持有 scope 重叠的两个任务，队列本来就该允许这种
情况。真正撞车的改动由 merge-on-commit 在提交时合并；**任务是权威，公告是看板上的可见性**。

## 编辑、拆分与退休任务

`edit` 只改传入的字段，且只对 pending/failed 任务生效（claimed 先 done/fail，done 先 reopen）：

~~~bash
$ hive-tasks edit auth-takes-an-object-dea2 --title "auth 改成 options" --tag +api --priority 5
$ hive-tasks edit auth-takes-an-object-dea2 --scope-add src/token.ts --scope-remove src/legacy.ts
$ hive-tasks edit auth-takes-an-object-dea2 --after-set schema-migration-7c1d
$ hive-tasks edit idea-1a2b --acceptance -              # 只有草稿能清空验收
$ hive-tasks edit old-plan-1a2b --superseded --reason "replaced"   # 或 --no-superseded
~~~

空 `--acceptance` 会被拒绝；`--acceptance -` 仅对草稿任务清空验收。`--priority` 必须是
整数，`--after-set` 会拒绝依赖环；scope 改动会同步任务自己的公告：新增路径以任务的公告者
（没有就用编辑者）身份公告，被移除且由这个任务认领写下的公告会被释放。edit 事件形如
`{ task, fields }`，`fields` 只列变化的字段名，不存字段值；lane 没变，所以 stateChangedAt
不动。

`split` 把一个任务拆成 JSON 数组给出的至少两个更细任务：

~~~bash
$ hive-tasks split auth-takes-an-object-dea2 --into '[
    { "title": "auth schema", "scope": ["src/schema.ts"], "acceptance": "npm test -- schema" },
    { "title": "auth api", "role": "tester" }
  ]'
~~~

每项可带 title（必填）、role、scope、acceptance、after；缺省字段从父任务继承，且每个新任务
都必须有验收命令。父任务被标 superseded（lane 不变）并让 `replacedBy` 指向第一个新任务；
加 `--keep` 时保留父任务，每个新任务的 `after` 都引用它，所以父任务 done 后新任务才 ready。
`--json` 返回 `{ task, cards }`，task_split 事件记录父子 id。claimed 或 done 的任务不能
拆分，已 superseded 的任务也不能再拆。

`supersede <id> --reason R [--replaced-by ID]` 在不改 lane 的前提下退休一张任务：它不再
进入 ready、next、claim，stats 单独计数。superseded 是标记而不是第五种状态。

## 智能体中途死掉怎么办

每次认领都带 claimedUntil（--ttl，默认 5 分钟）。时间一过，这个任务就是**可回收的**：
下一个来认领的智能体直接接管，attempt +1，不需要人工介入：

~~~bash
$ hive-tasks claim slow-task-1a2b --agent agent-A --ttl 1s
$ # agent A 在这里崩溃
$ sleep 2
$ hive-tasks claim slow-task-1a2b --agent agent-B     # attempt 2，owner agent-B
~~~

跑得久的健康任务用 renew 续期。

## 归档旧任务

`gc --archive --before <ISO-8601> [--keep-events-mb N] [--json]` 把已终结的历史移出活跃看板。
任务满足以下条件才可归档：终态（done、failed 或带 superseded 标记）、最后一次 lane 变更早于
`--before`、且没有被任何留在看板上的任务通过 `after` 或 `reviewOf` 引用（依赖保护是可传递的）。

~~~bash
$ hive-tasks gc --archive --before 2026-11-01T00:00:00Z --json
{ "archivedTasks": 42, "archivedEventsBytes": 1048576, "keptTasks": 17,
  "batch": { "ref": "refs/hive/v1/archive/2026-12-07T15-45-50-829Z", ... } }
~~~

- 被选中的任务 blob 组成一个一次性 tree 放在 `refs/hive/v1/archive/<utc-时间戳>`，并从
  `refs/hive/v1/tasks` 移除；
- `refs/hive/v1/archive-index` 记录 id -> `{ ref, path }`，之后可用
  `git cat-file blob <ref>:<id>` 读回归档任务；
- 只要存在 claimed 任务就拒绝（exit 1）：先暂停 runner，释放或 reopen 这些认领再归档；
- `--keep-events-mb N`（默认 4）保留 `.hive/events.jsonl` 最新 N MiB，更旧且完整的行 gzip 压进
  同一批次 `events.jsonl.gz`，活跃日志原子重写，因此不会无限增长；
- `archivedEventsBytes` 是移出的事件日志字节数（未压缩），`keptTasks` 是执行后看板大小；同一
  cutoff 再跑一次不会产生新批次（幂等）；
- 批次写完后还会删除每个归档任务的 `refs/hive/v1/runs/<id>`、其过期 lease 公告和陈旧
  board presence ref，然后执行 `git pack-refs --all --prune`；删除 ref 失败只记入
  `warnings` 并继续，pack-refs 失败只告警，都不会让归档失败；
- `gc --list [--json]` 列出批次。

这一能力在整体日常运维里的位置（经验衰减、跨仓只读订阅）：
[hive docs/OPERATIONS.md](https://github.com/d86e/hive/blob/main/docs/OPERATIONS.md)。

## 删除任务
## 删除任务

不再需要的任务可以删掉：

~~~bash
$ hive-tasks rm stale-task-1a2b
stale-task-1a2b  deleted  [pending]  stale task

$ hive-tasks rm working-task-9f8e
hive-tasks: task working-task-9f8e is claimed by agent-A; release or reopen it first, or use --force   # 退出码 2
$ hive-tasks rm working-task-9f8e --force     # 先释放认领时的公告，再删除
~~~

pending、failed、done 的任务都可以删，草稿任务也可以（draft 是标记而不是状态）。
claimed 的任务是**故意保护**的：要加 --force 才删，并且会先释放这次认领持有的公告，
不会留下孤儿公告。未知 id 退出码为 2；第二次删除会报 "no such task"，不会静默成功。

## 验收与冻结

每个新任务都必须带验收命令，或者以草稿方式创建。验收命令**默认不执行**——任务是仓库内容，
默认执行等于让别人 push 一段代码就能在你机器上跑：

~~~bash
$ hive-tasks add --title "auth takes an object" --acceptance "npm test -- auth"
$ hive-tasks done auth-takes-an-object-dea2 --verify      # 执行验收，记录 resultCommit
$ hive-tasks done auth-takes-an-object-dea2               # 只记录 resultCommit
~~~

这条规则是强制的：两个 flag 都不带时 add 退出码 2，且不写入任何任务；错误信息会提示
可以用 --draft 创建草稿任务。

hive 处于 freeze 模式时，ready 只返回带 fix 标签的任务，claim 也会拒绝其他任务
（退出码 2），除非传 --force，让热修能跑、其余等待。

## 草稿任务

用 --draft 表示“先挂到看板、但还不该被认领”的活。它跳过验收要求，并在 blob 里存
`draft: true`（普通任务完全不写这个 key）：

~~~bash
$ hive-tasks add --title "auth takes an object" --draft
auth-takes-an-object-dea2  [pending]  auth takes an object
  role: worker   owner: -   attempt: 0
  draft: true (never ready, not claimable)
~~~

draft 是**标记而不是状态**：不增加第五种状态，也不改变状态转移；草稿任务会一直停在
pending（claim 会以退出码 2 拒绝它），ready 和 next 也永远不返回它；list 和 show 会暴
露这个标记。没有“取消草稿”命令：要让搁置的任务进入队列，rm 掉再用 --acceptance 重
新创建。

plan --file 对每个 entry 套用同样的规则，也可以改用 "draft": true 豁免；缺 acceptance
会拒绝整份 plan，并指出是哪个 entry：

~~~json
[
  { "key": "impl",  "title": "实现 auth",    "acceptance": "npm test" },
  { "key": "idea",  "title": "搁置重构",     "draft": true }
]
~~~

## 评审任务（review-of）

评审任务可以指向它要测的任务：

~~~bash
$ hive-tasks add --title "评审 auth" --role reviewer --review-of auth-takes-an-object-dea2 --acceptance "npm test -- auth"
~~~

reviewOf 会存进任务里，同时把上游 id 补进 after——实现 done 之前评审任务不会 ready。
评审失败且上游已 done 时，上游任务自动重开（attempt + 1，reason "test failed: ..."），
评审任务自己变 failed，可以 retry；上游缺失或未 done 时评审仍然失败，但不会重开任何任务。
评审通过则不动上游。

## 阶段链

一个任务可以带一条有序的阶段链，每个阶段有自己的角色、可选验收命令和可选 onFail 目标：

~~~bash
$ hive-tasks add --title "ship auth" --acceptance "npm test" --stage coder --stage tester:"npm test" --stage reviewer
$ hive-tasks claim ship-auth-1a2b --agent agent-A     # coder 阶段
$ hive-tasks done ship-auth-1a2b                      # 本阶段完成，下一阶段打开，任务仍是 pending
$ hive-tasks ready --role tester                      # 同一个任务，现在路由给 tester
~~~

done 只把当前阶段标 done 并打开下一阶段：释放认领、不释放整个任务；只有最后一个阶段结束
才把整个任务置 done。claim 只接受当前 pending 阶段（或该阶段上已过期的认领），所以两个
智能体不会同时跑两个阶段。--stages FILE 用一段 JSON 数组一次写出显式 key、每阶段验收和
onFail：

~~~json
[
  { "key": "code", "role": "coder" },
  { "key": "test", "role": "tester", "onFail": "code" }
]
~~~

带 onFail 的阶段失败、且目标阶段已 done 时，链会回退：目标和它之后的阶段重新变 pending，
失败的那个阶段保留为历史，attempt + 1，任务回到更早角色的队列，而不是整个任务失败。
没有可用 onFail 时 fail 仍然让整个任务失败。reopen --stage KEY（默认第一个阶段）可以把
链复位重跑。不带阶段的任务保持原来的「单隐式阶段」行为，也不存任何阶段字段。

## 角色解析

角色是自由字符串，不是枚举，所以解析角色永远不会拒绝一个任务。show 会打出角色来源：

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
角色没配置就拒绝任何任务。

## 和谁配合

| 项目 | 回答的问题 |
| --- | --- |
| [merge-on-commit](https://github.com/d86e/merge-on-commit) | 没有人的改动被丢掉 |
| [hive-consensus](https://github.com/d86e/hive-consensus) | 谁在干什么、我能不能碰这个 |
| hive-tasks | 还剩什么、什么顺序、做完了没有 |

## 看板读取与瘦索引

任务树本身带一个瘦索引 `_index.json`：每张卡一行，字段为 `id`、`state`、`role`、
`priority`、`updatedAt`、`effort`。每次写板都用同一个 `write-tree` 原子重建它，所以 ref 的
CAS 会同时提交任务与索引；CAS 失败时留的是上一棵树和它的索引，绝不会留下未落库任务集的索引。

`list` 和 `ready` 优先读该索引（一次 blob 读取 + 一次 `git cat-file --batch` 取需要的卡片）。
索引缺失、损坏、过期或 id 集合与树不一致时回退读取卡片 blob，且卡片 blob 永远覆盖过期的索引行。
分页 `list`、`counts` 和 `stats` 仍使用更丰富的派生缓存 `refs/hive/v1/tasks-index` 做
stateChangedAt 排序和看板统计；`ready` 在树内索引不可用时回退到该缓存。

## 设计

- [SPEC.md](SPEC.md)：ref 布局、任务结构、状态机、claim 算法、退出码。
- [docs/RFC-0001-task-cards.md](docs/RFC-0001-task-cards.md)：为什么用一棵树而不是每任务一个 ref，为什么队列是推导出来的。

## 限制

- **不是调度器**：它从不启动智能体；调度器读 ready/next 再自行启动。
- **一个 ref 意味着单写者**：认领会串行并重试，这是刻意的。
- **没有逐任务历史**：用 .hive/events.jsonl，或给这一个 ref 打开 reflog。
- **单仓库**：任务不跨仓库。

## 许可

MIT
