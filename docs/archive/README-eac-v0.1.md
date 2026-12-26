# Sansheng-Coding
Sansheng-Coding是一款强调人类在环，效仿三省六部制的deepseek harness编码插件，可以让你在写代码的过程中体验唐太宗上朝的体验的同时依靠人类在环确定代码责任归属和可靠性。

## 目录

- [快速开始](#快速开始)
- [设计前提（四条硬约束）](#0-设计前提四条硬约束)
- [分层](#1-分层)
- [目录布局（卷宗）](#2-目录布局卷宗) · [持久化只有一套](#21-持久化只有一套不使用-ctxstorage)
- [状态机](#3-状态机)（状态 / 转移表 / 图 / 单飞 / 四个 verdict）
- [门禁（Gate）](#4-门禁gate)（三种提问形态 / 铁律 / 失败分类）
- [阶段隔离](#5-阶段隔离工作副本--工具白名单--提示词纪律)（工作副本 / 白名单 / 提示词纪律）
- [阶段 agent 配置](#6-阶段-agent-配置按-eac-011-rc2-实测-api)（preset 目录 / 每阶段差异 / 创建与驱动 / 门禁话筒）
- [数据契约](#7-数据契约)（04-todo.json / DECISIONS.md / state.json / journal.jsonl）
- [崩溃恢复](#8-崩溃恢复) · [预算与熔断](#9-预算与熔断)
- [与 Harness 的接缝](#10-与-harness-的接缝)
- [第一版范围](#11-第一版范围v01) · [已知风险](#12-已知风险)
- [文件清单](#131-文件清单) · [依赖](#132-依赖全部是-peer不打包-harness) · [安装与挂载](#133-安装与挂载)

## 快速开始

> 前提：DeepSeek Harness（EAC 0.1.1-rc.2）已装好，三个 preset 已放进 `$DSH_HOME/.agent-presets/`，
> 插件按 [安装与挂载](#133-安装与挂载) 挂进 profile。

在**任意一个工作区**的对话里敲：

```
/court run 把 src/parser.py 的 parse() 改成返回列表，并补测试
```

之后是一场「上朝」：

| 步骤 | 你会做什么 | 会发生什么 |
|---|---|---|
| 1 | 敲 `/court run <需求>` | 需求落盘为 `court/01-spec.md`，**中书省**开始起草方案 |
| 2 | **批红卡**：同意 / 否决+理由 | 同意 → 进**门下省**；否决 → 打回重做（最多 3 轮） |
| 3 | **逐条审卡片**：照改 / 驳回+理由 / 接受风险+理由 / 质询 | 一条意见一张卡，答完自动进**尚书省** |
| 4 | **验收卡**：验收通过 / 否决+理由 / escalate | 通过 → 改动**落地到你的工作区**，并留备份 |

随时可用：

```
/court status                  # 现在到哪一步了
/court log 02-arch.md          # 某个文书改过几版、谁改的
/court halt 我先想想           # 紧急叫停
/court reset 换需求重来         # 只有 halted 才能用
/court gate                    # 卡片误关了，重发
```

产物都在**当前工作区**的 `court/` 里：`01-spec.md`（需求）· `02-arch.md`（方案）·
`03-redteam.md`（评审）· `04-todo.json`（待办）· `05-impl/`（从零生成时的代码）·
`evidence/`（测试证据）· `DECISIONS.md`（你的每一次批红/否决）· `journal.jsonl`（改动流水账）。

> 改已有项目时，尚书省的改动直接落在你的工作区；验收通过那一刻才写入，
> 覆盖前的原文件会备份进 `court/snapshots/delivery-backup/<runId>/`。

---

> 一句话：**一个不听话的编排器。它只信人，不信模型。**
>
> Host 侧 Cordis 插件 · 单进程 · 无沙箱依赖 · 不 import `agent-loop` 源码

## 0. 设计前提（四条硬约束）

| # | 约束 | 原因 |
|---|---|---|
| 1 | 转移只能由插件代码写 | 模型永远无权推进状态，只能产 artifact |
| 2 | 门禁只能由插件调 `ctx.userQuestions.ask()` 发起，且**必须携带插件自持的「门禁话筒」agent** | 工具侧的 `ask_user_question` 是模型发起的，不合要求；且 EAC 的 Web provider 要求 `request.agent` 必须是 live runtime-root（**不带 agent → `ASK_MISSING_AGENT`**，实测见 §4.4） |
| 3 | 阶段 agent 一律不用 subagent | **存活子 agent 不能发起人机交互**（官方限制，见 `dsh-tool-ask-user`）；插件 `ctx.agents.create()` 出来的是 root，可以 |
| 4 | **门禁话筒 agent 与三个阶段 agent 完全隔离** | 三个阶段 agent 随时可能被重启/`dispose`/超轮次；门禁持有者一旦跟着它们走，任何一次阶段失败都会连带打断等人。话筒 agent 独立、常驻、永不 `followup` |

> **实现现状与本文的差异（实跑后调整，2 处）**
>
> 1. **门禁持有者**：本文 §0-2/§0-4 写的是「插件自持话筒 agent」；实跑发现**卡片只会渲染在人当前打开的会话里**
>    （客户端对未知 sessionId 只塞进缓冲区不绘制），因此改为**优先用人的会话 agent 当持有者**，自持话筒降级为兜底。
> 2. **逐条审**：本文的 B10 方案是「清单 + `/court task`」；现已改为**一条意见一张卡**（仍守「一卡不问多事」这条铁律）。
>
> 其余章节（状态机、账本、门禁三分类、阶段隔离、白名单、预算口径）均与实现一致。

---

## 1. 分层

```
┌─────────────────────────────────────────────────────────┐
│  Sansheng-Coding（Host Cordis 插件，无模型）                    │
│                                                          │
│   StateMachine   ── 唯一推进者                           │
│   Gate           ── 唯一门禁持有者，持「门禁话筒」agent    │
│   StageRunner    ── ctx.agents.create() 起阶段 agent     │
│   Ledger         ── 卷宗读写 + sha256（**不碰 git**）     │
│   Audit          ── 状态事件 → journal + session 日志    │
└───────────┬──────────────────────────┬──────────────────┘
            │                          │
   ctx.agents.create()          ctx.userQuestions.ask()
            │                          │
   ┌────────▼────────┐        ┌────────▼─────────────┐
   │ 三个阶段 agent   │        │ 门禁话筒 agent        │
   │ 各自 preset/session│      │ (独立 root，永不 prompt)│
   └─────────────────┘        └────────┬─────────────┘
            │                          │ ask({ agent: mic })
   ┌────────▼──────────────────────────▼───────┐
   │ court/ 卷宗（普通文件 + git）              │
   │ 人可随时全量阅读；agent 只拿到工作副本     │
   └───────────────────────────────────────────┘
```

**两条互不相交的 agent 通道**：阶段 agent 只负责干活（工具白名单里**没有** `ask_user_question`）；门禁话筒 agent 只负责问人（**永不 `followup`、0 token、永远 idle**）。任何一次阶段失败、重启、超轮次，都不会打断正在等人的门禁。

**关键：插件本身不存内容**。内容都在 `court/` 里，插件只存指针（stage、round、artifact id、hash）。

---

## 2. 目录布局（卷宗）

```
<workspace>/court/
├── state.json                 # 机器状态（指针，可重建）
├── journal.jsonl              # 文书改动流水账（append-only，唯一真相）
├── snapshots/                 # 按内容寻址的副本（sha256，文件名=sha）；见 §7.4 内联策略
├── DECISIONS.md               # 批红记录（人读，append-only）
├── 01-spec.md                 # 输入需求
├── 02-arch.md                 # 中书省产物
├── 03-redteam.md              # 门下省原始评审全文
├── 04-todo.json               # 结构化修正清单（尚书省唯一输入）
├── 05-impl/                   # 尚书省代码
├── evidence/                  # 编译日志、测试输出、lint
│   └── <artifact>-compile.txt
└── .runs/<run-id>/            # 每个阶段的沙箱输入目录（见 §5）
    ├── zhongshu_draft/
    ├── menxia_review/
    └── shangshu_impl/
```

`court/` 可以放进项目仓库，也可以独立成库。**git 只记“决定”，journal 记“改动”**：

- 每次写入文书 → 追加一条 `journal.jsonl`（WAL），**插件不 commit**
- 批红 / 阶段结束 / 交付 → 写一行 `DECISIONS.md` + 一条 `journal` 事件（**B6：git 完全交给人**）

这样 `git log` 读起来就是一部决策史，而不是一堆 `wip`。任何两次提交之间的草稿版本，靠 journal 回放。

### 2.1 持久化只有一套（不使用 `ctx.storage`）

| 角色 | 文件 | 规则 |
|---|---|---|
| **WAL / 唯一真相** | `journal.jsonl` | 只追加。每次写入先落这里，落盘后状态才存在 |
| **物化视图** | `state.json` | 纯粹由 journal 回放得到；**随时可 `rm` 重建**，删了不算数据丢失 |
| **大对象** | `snapshots/<sha>` | 内容寻址，与 journal 的 `blob` 字段对应 |

不引入 `ctx.storage`（EAC 的 `dsh-storage-json`）—— 它解决的是"宿主侧非 session 数据"，而这里的数据本来就该是**人可读的文件**，两套持久化只会多出一个"两处不一致"的事故源。启动时的自我修复：`state.json` 与 `journal` 重放结果不一致 → 以 journal 为准覆盖，并追加一条 `driver` 事件。

---

## 3. 状态机

### 3.1 状态

| 状态 | 含义 | 是否阻塞等人 |
|---|---|---|
| `idle` | 无活动 run | 否 |
| `zhongshu_draft` | 中书省 agent 运行中 | 否 |
| `zhongshu_gate` | 产物就绪，等人批红 | **是** |
| `menxia_review` | 红队 agent 运行中 | 否 |
| `menxia_per_task` | Todo 就绪，等人逐条审 | **是** |
| `menxia_query` | 针对第 N 条单独重评 | 否（下一轮回到逐条） |
| `shangshu_impl` | 尚书省 agent 运行中 | 否 |
| `shangshu_gate` | 实现就绪，等人验收 | **是** |
| `halted` | 终止（预算/轮次/人工叫停/门禁故障）—— 只能经 `reset(reason)` 回到 `idle` | 否 |

### 3.2 转移表

| 当前 | 事件 | 守卫 | 去向 |
|---|---|---|---|
| `idle` | `run(spec)` | spec 可读、无并行 run；**插件单飞**（见 §3.4） | `zhongshu_draft` |
| `zhongshu_draft` | `stage_done` | 产物通过 schema + 可编译 | `zhongshu_gate` |
| `zhongshu_draft` | `stage_failed` | 重试 < 2 | `zhongshu_draft` |
| `zhongshu_draft` | `stage_failed` | 重试 ≥ 2 | `halted` |
| `zhongshu_gate` | `approve` | — | `menxia_review` |
| `zhongshu_gate` | `reject(prompt)` | round < 3 | `zhongshu_draft`（带否决理由） |
| `zhongshu_gate` | `reject(prompt)` | round ≥ 3 | **强制转人工编辑**，`halted` 直到文件被改 |
| `menxia_review` | `stage_done` | tasks 通过 schema | `menxia_per_task` |
| `menxia_per_task` | `per_task(verdict=approve)` | — | 加入 approved 清单 |
| `menxia_per_task` | `per_task(verdict=question)` | 该 task 未决 | `menxia_query`（只针对该 task） |
| `menxia_per_task` | `per_task(verdict=repudiate, reason)` | `reason.trim() !== ''` | 记 `rejected`（**不进尚书省输入**） |
| `menxia_per_task` | `per_task(verdict=accept_risk, reason)` | `reason.trim() !== ''` | 记 `accepted_risk`（**进尚书省输入**） |
| `menxia_per_task` | `submit` | 所有 task 已决 | `shangshu_impl` |
| `menxia_query` | `stage_done` | — | `menxia_per_task`（第 N 条重置为待审） |
| `shangshu_impl` | `stage_done` | 编译通过 | `shangshu_gate` |
| `shangshu_impl` | `stage_failed` | iter < 5 | `shangshu_impl` |
| `shangshu_gate` | `approve` | — | `idle`（交付） |
| `shangshu_gate` | `revise(prompt)` | iter < 5 | `shangshu_impl` |
| `shangshu_gate` | `escalate(reason)` | — | **`zhongshu_draft`（重启，携带缺陷说明）** |
| 任意 | `halt` | — | `halted` |
| `halted` | `reset(reason)` | `reason.trim() !== ''` | **`idle`**（放弃本次 run，之后 `/court run` 可开新卷；P0-3 方案 A） |
| `zhongshu_gate` / `menxia_per_task` / `shangshu_gate` | `gate_cancelled` | — | **原地不动**（回到同一 `*_待批`，**不扣轮次、不计迭代**） |
| 任意 `*_待批` | `gate_broken` | — | `halted`（门禁通道本身坏了，见 §4.4） |

> `escalate` 就是你原稿里缺的那条边。没有它，尚书省要么硬改架构，要么卡死。

> **守卫补充（P0-7 / P0-4）**：
>
> - 表里 `approve` / `reject` / `revise` / `escalate` / `per_task` 的守卫**都额外包含"版本 sha 相等"**：事件带的是人做决定时看到的那 64 位 sha256，与 `state.artifact.sha` 不等 → `SHA_STALE`，卡片作废并重开。这一条不在表里逐行列出，但 `machine.ts` 的 `staleGuard()` 对上述每一个事件都执行（否则"我批的是哪一版"就是一句空话）。
> - `gate_cancelled` 的守卫还有一条：**不清空 `pending_questions`**（P0-4）。清了就等于关掉唯一的重开线索——状态停在 `*_gate` 而没有任何入口能把卡片重新打开。

> `gate_cancelled` / `gate_broken` 必须与 `halt` 分开：用户"先说话不批"（`ASK_CANCELLED`）是**正常操作**，不能算轮次、更不能算失败；而"门禁通道坏了"（`NO_PROVIDER` / `CALLER_NOT_LIVE` / 插件重载丢了 pending）是**环境故障**，必须停机等人，不能静默重试把轮次耗光。EAC 里这两类回答是**不同错误码**，必须在状态机里分开接（见 §4.4）。

### 3.3 图

```mermaid
stateDiagram-v2
    [*] --> zhongshu_draft
    zhongshu_draft --> zhongshu_gate: 产物就绪
    zhongshu_gate --> zhongshu_draft: 否决+prompt(round<3)
    zhongshu_gate --> menxia_review: 同意
    menxia_review --> menxia_per_task: 拆出 tasks
    menxia_per_task --> menxia_query: 第N条质询
    menxia_query --> menxia_per_task: 重评完成
    menxia_per_task --> shangshu_impl: 全部决完
    shangshu_impl --> shangshu_gate: 编译通过
    shangshu_gate --> shangshu_impl: 质询+prompt
    shangshu_gate --> zhongshu_draft: 架构缺陷(escalate)
    shangshu_gate --> [*]: 同意交付

    zhongshu_gate --> halted: 门禁通道故障(gate_broken)
    menxia_per_task --> halted: 门禁通道故障(gate_broken)
    shangshu_gate --> halted: 门禁通道故障(gate_broken)
    halted --> idle: reset(放弃原因)
    note right of halted
        gate_cancelled 不改变状态、不扣轮次
        halted 的唯一出口是 reset(原因)，它一定被记进 DECISIONS.md
    end note
```

### 3.4 单飞（single-flight）

插件是单进程单实例，`run` 必须原子互斥。**实现方式是一台单消费者队列**（`index.ts`）：
```
命令 / effect / 打点 ──► queue ──► drain()（一次只处理一个 job）──► transition → WAL → 内存 → state.json
```

- **互斥的权威判据是状态机**：`run` 只允许从 `idle` 起，其余一律 `BUSY`。内存里没有"`activeRun` 变量"这种第二真相（上一版有，会造成内存与 journal 不一致）。
- **`/court halt` 是抢占入口，而且是真的抢占**（P0-9）：它先 `abort()` 掉正在跑的阶段/门禁、停表、释放话筒，再把 `halt` 事件入队。因为**阶段与门禁都不在队列里**（P0-1/P0-2），队列永远是空的或只有瞬时 job，`halt` 不会被"正在等人的 `ask()`"堵住。
- 单飞的真正理由没变：`journal` 的 `seq` 单调递增隐含**单写者**假设（§7.4）。队列保证任何时刻只有一个 job 在写 WAL；并发 `run` 会直接破坏"断号即丢记录"这个校验。
- **但单飞 ≠ 串行阻塞**：阶段与门禁都在队列之外跑，它们的**完成事件**才回到队列。这是上一版最严重的两个 P0（自锁死 + 门禁堵死 halt）的修法。

### 3.5 `per_task` 的四个 verdict（一个事件，判别字段）

`per_task` **只有一个事件**，靠 `verdict` 判别。状态机负责校验，不靠提示词自觉：

| verdict | 语义 | 守卫 | 写回 `04-todo.json` 的 `status` | 是否进尚书省输入 |
|---|---|---|---|---|
| `approve` | 意见成立，照改 | — | `approved` | ✅ 进（正常修正项） |
| `question` | 先别下结论，重评这一条 | 该 task 处于未决 | 不变（回 `menxia_per_task` 时重置为 `pending`） | ➖ 暂不 |
| `repudiate` | **意见不成立**（红队说错了） | `reason.trim() !== ''` | `rejected` | ❌ **不进**；只进 `DECISIONS.md`，供事后追责 |
| `accept_risk` | **意见成立，但我认这个风险，不修** | `reason.trim() !== ''` | `accepted_risk` | ✅ **进**（标注"已知风险，不要修，但不要踩"）+ 交付物残余风险清单 |

**为什么必须拆开 `repudiate` 与 `accept_risk`**

它们是**相反**的结论：`repudiate` = "你说错了"；`accept_risk` = "你说对了我承担"。两者都要求 `reason` 非空，所以**不能靠"reason 有没有"反推语义**，必须靠 `verdict`。

拆开的唯一实质收益在**下游路由相反**：`repudiate` 的意见不该出现在尚书省的待办里（那是噪声），`accept_risk` 的意见必须出现（不然它就变成了"谁都不知道的坑"）。这正是本项目"责任归属"的落点。

**三条硬规则**

1. 校验放状态机：`verdict ∈ {approve, question, repudiate, accept_risk}`；`repudiate`/`accept_risk` 的 `reason.trim() !== ''`，否则整条 `per_task` 事件被丢回（不写 journal）。
2. **用 `verdict` 推 `status`，不用 `status` 推 `verdict`**——否则 §7.1 的枚举会变成两套真相。
3. `accept_risk` 必须在**交付时**再出现一次：写进 `DECISIONS.md` 的残余风险段，否则人会忘。

---

## 4. 门禁（Gate）

### 4.1 三种提问形态

> **B10 已拍板（方案 1）：只有 `*_gate` 用卡片，逐条审用命令 + 待审清单。**

| 场景 | intent | 形态 |
|---|---|---|
| 批方案 / 验收实现（`zhongshu_gate` / `shangshu_gate`） | `plan-review` | 原生「批准计划」卡片，`detail` 放摘要 + 版本 sha；选项 = 同意 / 否决 / 否决并补充理由（`gate.ts`） |
| **单条 task 裁决（`menxia_per_task`）** | — | **不用卡片**：插件打一张**待审清单**（id + severity + claim + 验收命令），人用 `/court task <id> <verdict> <理由>` 逐条敲（B10 方案 1） |
| 危险动作（可选） | `approval` | allow/deny，仅在你确实需要时用（注意  的 A 条：`'approval'` **不是**合法 intent 值，应走 `ctx.userApproval`） |

**为什么逐条审不做卡片**（这是实测结论，不是口味问题）：在本机 EAC 客户端上用 10 个 question × 4 个 option 实测，**返回只有 `{id, selected}`，一条 `custom` 都没有**（）。而 §3.5 规定 `repudiate` / `accept_risk` **必须带理由**——卡片上收集不到理由，所以"4 选 1 的逐条卡"在这版客户端上**天生无法承载 §3.5 的四态**。硬做只能得到两种结果：① 驳回/认风险静默失效；② 拆成两轮往返（§4.2 铁律 4 明确反对）。

### 4.2 铁律

1. **超时不等于同意**。`ask()` 无应答 → 状态停在 `*_gate`，并发通知，绝不自动推进。
2. **问题里必须带版本**：`02-arch.md @ a3f9c21`。批的是版本，不是"当前对话"。
3. **否决必须带理由**，写进 `DECISIONS.md` 和下一轮 prompt。
4. **一次 `ask()` 只问一件事**：`*_gate` 只发一张单问题卡，**不许为了"少几次往返"把 N 个问题塞进一张卡**（P0-12/B10 实测：多问题卡拿不到理由，且 `selected` 语义会被批量点击污染）。逐条审本来就不走卡片（§4.1）。
5. **逐条审的批量感由清单提供，不靠卡片**：插件一次把全部待审意见渲染成清单（`renderTaskSheet()`），人照着敲命令；`minor` 允许「全部同意 / 全部忽略」，但**仍然要落成 `per_task` 事件**——状态机不认"批量同意"这种口头承诺。

### 4.4 门禁失败分类（必须分开接）

`ask()` 的失败不是一种，状态机必须按错误码分流——否则「人不在」会被当成「环境坏了」停机，或「环境坏了」被当成「人不在」无限重试把轮次耗光：

| 错误码（EAC 0.1.1 实测） | 含义 | 状态机反应 |
|---|---|---|
| （正常返回） | 人选了某个 option | 按 option 语义转移 |
| `ASK_CANCELLED` | 用户主动取消这张卡（"先说话、先不批"） | `gate_cancelled` → **原地不动**，不扣轮次 |
| `ASK_ABORTED` | 本 run 的 `signal` 被中止（`/court halt` 或插件卸载） | `gate_cancelled`（若是 halt 触发则直接 `halt`） |
| `NO_PROVIDER` / `ASK_MISSING_AGENT` | 门禁通道不可用（无 provider、或没带 agent） | `gate_broken` → `halted` + 明确提示是配置问题 |
| `CALLER_NOT_LIVE` | 携带的 agent 已不在 registry（会话被关/被 dispose） | `gate_broken` → `halted`，提示"换一个代问 agent 后 `/court resume`" |
| `DELEGATED_CALLER` | 误把子 agent 当门禁持有者 | **代码 bug**，直接 `halted` 并打错误日志 |
| `EMPTY_QUESTIONS` / `BAD_INTENT` | 插件自己构造的问题不合法 | **代码 bug**，`halted` |

> 关键约束：`gate_broken` 之后**不许自动重试**。门禁通道坏掉是环境问题，重试只会把 `max_*_rounds` 耗光，最后以"预算超限"的名义停机——那会把真实原因掩盖掉，正是本项目最不想要的失败模式。

---

## 5. 阶段隔离：工作副本 + 工具白名单 + 提示词纪律

> **前提已核实（EAC 0.1.1-rc.2）**：harness **没有读隔离**。
> `dsh-fs-sandbox`：「Reads always pass through — every mode permits reading」——只在 `writeText`/`editText` 上做围栏；bash 沙箱同理，只约束 file effects。
> 所以"物理上看不到别人的东西"**不成立，不要再按它做设计**。可用的机制只有三条：**① 写围栏**（`workspace-write` 下只能写 session 的不可变 `header.cwd` + 平台 temp）·**② 工具白名单**（`agentCtx.tools.restrict({allow,deny})`，按工具名，不按路径）·**③ 提示词纪律**。

### 5.1 run 目录是**工作副本**，不是只读视图

```
.runs/<run-id>/zhongshu_draft/  ← spec 副本；= 该阶段 agent 的写围栏根
.runs/<run-id>/menxia/       ← spec + arch + 05-impl 副本 + evidence/（可写）
.runs/<run-id>/shangshu/     ← arch + 04-todo.json + 05-impl 副本（可写）
```

- **阶段开始**：插件把该阶段需要的文书**复制**进工作目录——这就是"给 agent 授权子集"的物理入口。
- **阶段结束**：插件把产物**复制回** `court/`（`05-impl/` 等），并追加一条 `driver` journal 事件。

> 为什么必须"复制回"：写围栏的根就是 session 的 `cwd`，`court/05-impl/` 在 run 目录之外，agent 直接写会被 `FS_SANDBOX_DENIED`。而 `restrict()` 只按工具名、**不能按路径**，所以"只写 `05-impl/`"这种路径级约束在 harness 里根本无法表达。**"agent 写 court/" 这条路是不存在的，写 court/ 只能由插件做**——这恰好和 §0 前提 1 一致。

### 5.1.1 `repo/`：工作区快照（清单来源 = `git ls-files`）

每个阶段还会把**人的工作区**快照进工作目录的 `repo/`，让三个部门看到真实项目，而不只是 `court/` 里那几份文书：

- **Git 工作区**：清单直接问 Git（`git ls-files -z --cached`），**追踪的文件全部带入**。`.gitignore` 里的东西（`node_modules/`、`*.exe`、`__pycache__/`…）天然不进副本，不需要额外维护排除表。
- **非 Git 工作区**：退回目录遍历，按 `WORKSPACE_EXCLUDES` 排除（`node_modules` `dist` `build` `target` `coverage` `venv` …），符号链接不跟（防环）。
- **容错**：单个文件读不了 / 超上限 / 是子模块 / 刚被删 → **只跳过它自己**并记账，遍历继续。（老版本"撞上体积上限就把整棵树停摆"的 bug 已修：那会让快照变成"目录序的前缀"，`g` 之后的源码全丢。）
- **可核对**：`.repo-manifest.json` 记录 `mode / tracked / files / bytes / skipped[]`。`repo/` 里到底有什么，以它为准；阶段提示词要求中书省先读清单、不得假设 `repo/` 是完整的。`describeSnapshot()` 还会把它渲染成一行摘要，**挂在批红卡 / 验收卡 / 逐条审卡的正文最前面**——"这次到底看了多少东西"必须在人对卡片负责之前就可见。
- **白名单（`snapshotInclude`）**：`.gitignore` 里的文件不在 `git ls-files` 里，可设计文档/开发日志恰恰最该给中书省看（本项目就是 `agent_development.md`）。配 `snapshotInclude: ['agent_development.md']` 即**无论 Git 追不追踪都带进 `repo/`**；支持相对文件、相对目录（递归）、简单通配（`*` / `**` / `?`）。白名单命中会单独记账（manifest 的 `included`），卡片摘要里也会写"含白名单带入 N 个"。
- 卷宗目录（`court/`）作为前缀排除，避免把卷宗自己递归搬进副本。

### 5.2 给什么、不给什么（靠副本 + 白名单，不靠读围栏）

| 阶段 | 放进工作目录 | 白名单外的东西 |
|---|---|---|
| 中书省 | `01-spec.md` | 下游一切 |
| 门下省 | `01-spec.md` + `02-arch.md` + `05-impl/` + `evidence/` | 中书省会话语义 |
| 尚书省 | `02-arch.md` + `04-todo.json` + `05-impl/` | **`03-redteam.md` 全文** |

你本人对 `court/` 有全量读权限——朝堂是共享的，臣子的记性不是。

### 5.3 为什么这样够：门下省读中书省方案 ≠ 站队

门下省要读的 `02-arch.md` **本来就是中书省写给它的**。红队的工作就是"先读懂、再批"，读同一份材料不产生立场。所以中央两省之间**不需要**任何读隔离；真正需要的约束是"每条意见必须带证据与可执行的验收标准"（§7.1 的 `accept` 必填，否则不许进 `04-todo.json`）。

真正要挡的只有两件事：
1. **尚书省不见 `03-redteam.md` 全文**——避免被评审文风带偏、把"红队的措辞"当成"要实现的规格"。它只吃结构化的 `04-todo.json`。
2. **任何阶段 agent 都不能写 `court/`**——写只能由插件做，状态机是唯一推进者。

### 5.4 白名单（B5：必须是 harness 的**真实工具名**）

> **B5 的决定**：白名单里的名字**必须逐字等于 harness 注册的工具名**。
> 原稿混用了 `tool:glob` 和 `read` 两种前缀写法——只要有一个名字对不上，`restrict()` 这个"减法"就变成"全禁"：阶段 agent 一个工具都用不了，而症状是"模型什么都不干、直接空转"，**极难定位**（会一路走到 P0-10 的超时或阶段重试耗尽）。

| 阶段 | `allow` | 说明 |
|---|---|---|
| 中书省 | `read` `write` `edit` `str_replace_editor` `glob` | 不给 `bash`：`bash` 会抹平一切白名单（它没有读隔离）。需要"编译验证骨架"时再显式加 `bash`（B9 的 evidence 要求它自己跑编译） |
| 门下省 | `read` `glob` `bash` | 不给 `write`/`edit`/`str_replace_editor`：红队不能改代码，只能产出意见；`bash` 用来跑证据命令并把输出落在 `evidence/` |
| 尚书省 | `read` `write` `edit` `str_replace_editor` `glob` `bash` | 不给 `web_search`（不是它的事） |

**统一命名约定**：一律用**注册名裸名**，不加 `tool:` 前缀。

- 唯一真相是 `Config.allow`（`index.ts` 的 `Config`），§6.2 的表与 `index.ts` 的 `allowFor()` 都从它取；
- 若你的 harness 注册名确实带前缀（例如 `tool:glob`），只改 `Config.allow` 一处即可，不要在两处各改一遍。

**名字对不上时立刻炸，不要静默空转**：`stage.ts` 的 `setup` 里 `restrict()` 之后**必须核对一次该 agent 的可见工具清单**；为空则直接 `stage_failed`，理由写清"白名单名字未命中任何已注册工具（实际可用：…）"。这条是 §11 验收顺序的**第 0 步**（见 §11）。

> **B5 已拍板**：上面这 6 个名字（`read` / `write` / `edit` / `str_replace_editor` / `glob` / `bash`，**不带 `tool:` 前缀**）就是权威注册名，已写进 `Config.allow` 的默认值。
>
> 对应地在 `stage.ts` 的 `setup` 里加了一次**发布前自检**（`stage.ts` `visibleToolNames()`）：`restrict()` 之后核对可见工具清单，**名字没命中就直接让 `agents.create()` 失败**，`stage_failed` 里带上"实际可见：…"。探测不到清单时只告警、不阻塞——"探测失败"和"配错名"是两种故障，不能混。

**三张白名单里都不放 `ask_user_question`**：阶段 agent 无权发起门禁（§0 前提 2 在工具层面的直接落实——它连这个工具都看不到）。

> 白名单是**减法**，不是安全边界：它只保证"模型不会**顺手**越界"。真正的边界是 §5.1 的写围栏 + §0 前提 1 的"状态只能由插件改"。**别把白名单当沙箱宣传。**

## 6. 阶段 agent 配置（按 EAC 0.1.1-rc.2 实测 API）

> 本节全部按**本机 EAC 捆绑的 0.1.1-rc.2** 写。不要把它们换成更新版本的写法：
> 0.1.1/0.1.5 的 preset 是**目录**（`dsh-agent-presets`），0.2.0 才改成内联 YAML（`dsh-agent-preset` + `dsh-agent-preset-registry`）。

### 6.1 preset 是一个**目录**

```
$DSH_HOME/.agent-presets/court-zhongshu/
├── preset.yml          # name / description / order（人读）
└── agent.cordis.yml    # agent-plane 插件行列表（机读）
```

`preset.yml`：

```yaml
name: 中书省
description: 架构起草；给出 1 个方案并罗列优缺点，输出可编译骨架
order: 20
```

`agent.cordis.yml`（节选，行序有意义：`persona` 在最前）：

```yaml
- id: persona
  name: '@deepseek-ai/dsh-persona'
  config:
    # 中书省 system prompt 要点见表 6.2
- id: tool-fs
  name: '@deepseek-ai/dsh-tool-fs'
- id: str-replace-editor
  name: '@deepseek-ai/dsh-tool-str-replace-editor'
- id: tool-fs-search
  name: '@deepseek-ai/dsh-tool-fs-search'
# 注意：这里**不放** tool-ask-user —— 阶段 agent 无权发起门禁
```

三个阶段各一个目录：`court-zhongshu` / `court-menxia` / `court-shangshu`。

### 6.2 每个阶段的差异只有两处：prompt 与白名单

| 阶段 | preset id | prompt 要点 | `restrict({ allow })` 白名单（**唯一真相是 `Config.allow`**，见 §5.4） |
|---|---|---|---|
| 中书省 | `court-zhongshu` | 架构师；输出可编译骨架；**只给 1 个方案，并罗列优缺点**（不再要求 2 个方案 + 推荐） | `read` `write` `edit` `str_replace_editor` `glob` |
| 门下省 | `court-menxia` | 红队；**每条意见必须带证据与可执行验收**，否则丢弃 | `read` `glob` `bash` |
| 尚书省 | `court-shangshu` | 工程师；只按 `04-todo.json` 改，禁止重构架构 | `read` `write` `edit` `str_replace_editor` `glob` `bash` |

### 6.3 创建与驱动（`AgentHandle` 没有 `run()`）

EAC 的 `AgentHandle` 只有 `{ agent, dispose() }`，`AgentOptions` 只有 `{ provider, model, maxTokens }` —— **preset 不在 agentOptions 里**。正确写法：

**约定**：每阶段一个 session、跑完即 `dispose()`。状态机只依赖这个约定，不依赖具体方法名。

### 6.4 门禁话筒 agent（Gate 的专属持有者）

**已定方案**：插件自己持有**一个**专用 root agent 作为全部门禁的提问者，**不复用**任何阶段 agent，也不复用 `/court run` 的 `invocation.agent`。

理由：阶段 agent 会被重启、超轮次、`dispose()`；一旦门禁挂在它们身上，任何一次阶段失败都会连带打断正在等人的门禁。话筒 agent 独立、常驻，三条通道互不干扰（§0 前提 4）。

**硬约束**

| 约束 | 原因 |
|---|---|
| **永不 `followup` / `steer` / `inject`** | 一个从不跑 turn 的 agent 花 0 token；一旦跑起来，它就成了第四个会撒谎的"大臣" |
| sessionId 固定为 `court-gate-<runId>` | 重启后能按同一个 id 幂等重建，人的会话列表不会堆一堆"话筒" |
| 不 mount preset、不给工具 | 它不需要任何能力，只需要存在 |
| `dispose()` 只由插件在 run 结束/`halted` 时调 | 语义清晰：话筒的生命周期 = 一次 run |

**仍有一个未验证点**（v0.1 第一件事实测）：客户端是否会给一个**零 turn 的 session** 渲染 pending 问题卡。EAC 的 apiproxy 是把 `question/requested` 按 `sessionId` 推给所有已连接的 mux（`dsh-host-apiproxy/lib/index.js:3560-3600`），理论上只要客户端认这个 session 就行。
若实测不渲染，**唯一降级**是 §12「客户端会不会为零 turn 的 session 渲染问题卡」那一行记的 out-of-band 门禁（`/court approve <理由>`），不再走"借别人的 agent"那条路——因为那正是本次否掉的方案。

---

## 7. 数据契约

> **本节落实的决议**：B1（`state.json` **以 §7.3 为唯一形状**：snake_case + `counters` 分组，与 `machine.ts` 的 `CourtState` 逐字段一致）、B2（`journal.jsonl` **以 §7.4 为唯一形状**）、P0-8（`04-todo.json` 的 `status` 由插件写回）、P0-7（所有版本号一律 64 位 sha256）、B3（`/court log` 直接由 journal 的 `path/sha/cause` 生成）。

### 7.1 `04-todo.json`

**输入**（门下省产出，插件只读+校验）与**回写**（尚书省拿到的那份）是同一个文件，区别只在 `status` / `reason`：

```jsonc
{
  "schema_version": 1,
  "source": { "arch_sha": "<64位>", "redteam_sha": "<64位>" },
  "tasks": [{
    "id": "T-001",
    "severity": "blocker",        // blocker | major | minor
    "claim": "parse() 未处理空输入，返回 null 导致下游 NPE",
    "evidence": "evidence/parse-empty.log",
    "scope": "src/parse.ts:42",
    "accept": "npm test -- parse.empty",   // 必填，可执行的验收
    "status": "pending",          // pending | approved | rejected | accepted_risk
    "reason": ""                  // status 为 rejected / accepted_risk 时必填（状态机校验非空）
  }]
}
```

**验收门（B9）在进 `menxia_per_task` 之前就拦**：`schema_version === 1`、`tasks` 非空、`id` 不重复、`severity` 在枚举内、`claim` 非空、**`accept` 非空**。任一条不满足 → `stage_failed`（走 §3.2 的重试边），不是"进逐条再发现"。

**`status` 是插件的责任，不是模型的**（P0-8）：

- `per_task` 的裁决只写进 `state.tasks`，**不改文件**；
- `/court submit` 时状态机产出 `write_todo_status` Effect，插件用 `shangshu_inputs()` 重写一次 `04-todo.json`：
  - `rejected`（`repudiate`）的 task **从 `tasks` 数组里移除**——它不该出现在尚书省的待办里（§3.5）；
  - `accepted_risk` 的 task **保留**，`reason` 原样，并加 `"residual_risk": true`；
  - 其余保留 `approved`。
- 因此尚书省工作副本里的 `04-todo.json` **永远不会是"全是 pending"**，也不会含被驳回的噪声项。

| `verdict` | → `status` | 进尚书省输入 |
|---|---|---|
| `approve` | `approved` | ✅ |
| `repudiate` | `rejected` | ❌（从数组移除） |
| `accept_risk` | `accepted_risk` | ✅（`residual_risk: true`） |

### 7.2 `DECISIONS.md` 条目

只由插件的 `write_decision` Effect 追加（append-only），**agent 永远写不到它**。交付时残余风险段由 `residual_risks()` 生成。

```md
## 2026-11-21T09:14 中书省 否决 ❌ a3f9c21
- 版本: 02-arch.md @ a3f9c21
- 决定: 否决
- 指令: 把存储层从 SQLite 换成纯文件，理由：部署环境无编译工具链
- 轮次: 2/3

## 2026-11-21T17:40 交付 ✅ 5d1c0ab
- 残余风险（accept_risk）: T-002 —— 并发写同一 court/ 未加锁，接受
```

一句话就能 grep 出"谁在哪一版上拍了什么板"——这是本项目的责任锚点。

### 7.3 `state.json`

**唯一权威形状**（`machine.ts` 的 `CourtState` 与它逐字段一致；`journal` 回放能完整重建它）：

```jsonc
{
  "schema_version": 1,
  "run_id": "r-20261121-0914",
  "stage": "zhongshu_gate",          // idle | zhongshu_draft | zhongshu_gate | menxia_review
                                     // | menxia_per_task | menxia_query | shangshu_impl
                                     // | shangshu_gate | halted
  "round": 2,
  "artifact": { "path": "02-arch.md", "sha": "<64位 sha256>" },
  "counters": { "zhongshu_reject": 2, "shangshu_iter": 0, "stage_retries": 0 },
  "active_ms": 128400,               // 机器工时（§9），不是挂钟
  "tasks": { "T-001": "approved", "T-002": "accepted_risk" },
  "asks_per_task": { "T-002": 1 },   // 观察值：被质询过几次（**不设上限**）
  "querying": { "task_id": "T-002", "reason": "证据只覆盖空输入，没覆盖 null" }, // 为 null = 不在质询中
  "pending_questions": ["zhongshu-approve"],
  "halt_reason": null
}
```

| 字段 | 说明 |
|---|---|
| `schema_version` | 恒为 `1`；**回放不认旧版本**，升级必须写迁移 |
| `round` | 展示用轮次，**恒等于** `counters.zhongshu_reject`（`invariant()` 断言，防两份真相） |
| `artifact.sha` | 64 位 sha256；`approve`/`reject`/`revise`/`escalate`/`per_task` 都要拿它校验（P0-7） |
| `counters` | 所有计数器分组；`stage_retries` 才对应 §3.2 的"重试 < 2" |
| `active_ms` | 机器工时累计；**只算 agent 在跑的时间**（§9.2） |
| `tasks` | `state.tasks[id]`，`pending/approved/rejected/accepted_risk` |
| `asks_per_task` | 每条被质询过几次。**纯观察值，不设上限**（拍板去掉了 `maxMenxiaAsksPerTask`）：质询次数是人的节奏，不该被预算卡住 |
| `querying` | 当前 `menxia_query` 的**焦点**：`{task_id, reason}`。非 null 说明正在重评这一条；`stage_done` 时清空。**进 state 而不是只放 effect**，否则插件重载后重评会退化成"随便挑一条" |
| `pending_questions` | 非空 = 有卡片挂着；插件重载时据此**重发同一张卡**（P0-4 要求 `gate_cancelled` 不清空它） |
| `halt_reason` | `halted` 时必须非空；`MANUAL_EDIT_REQUIRED` 是 `/court resume` 的唯一入口条件 |

### 7.4 `journal.jsonl`（文书改动流水账）

一行一个事件，只追加不改写。**这是卷宗的唯一真相**，`state.json` 只是它的缓存。

```jsonc
{"v":1,"seq":17,"ts":"2026-11-21T09:12:03.114Z","actor":"zhongshu","stage":"zhongshu_draft","op":"write",
 "path":"02-arch.md","sha":"<64位>","bytes":8192,"cause":"round=2 否决重写",
 "blob":"snapshots/<64位>"}                     // markdown 一律走 blob，不内联
{"v":1,"seq":18,"ts":"2026-11-21T09:14:11.002Z","actor":"human","stage":"zhongshu_gate","op":"approve",
 "path":"02-arch.md","sha":"<64位>","cause":"DESC: 存储层换纯文件"}
{"v":1,"seq":19,"ts":"2026-11-21T09:20:02.771Z","actor":"menxia","stage":"menxia_review","op":"write",
 "path":"04-todo.json","sha":"<64位>","bytes":2048,
 "content":"{\"schema_version\":1,...}"}        // 结构化小件才内联
{"v":1,"seq":20,"ts":"2026-11-21T09:20:02.980Z","actor":"menxia","stage":"menxia_per_task","op":"stage",
 "cause":"拆出 3 条待审意见","event":{"kind":"menxia_tasked","task_ids":["T-001","T-002","T-003"],"todo_sha":"<64位>"}}
```

| 字段 | 说明 |
|---|---|
| `seq` | 单调递增；断号即丢记录（末行撕裂是唯一例外，见 `journal.ts`） |
| `ts` | ISO-8601（`toISOString()`，UTC，毫秒） |
| `actor` | `zhongshu` / `menxia` / `shangshu` / `human` / `driver` |
| `stage` | 该行所属阶段（`run` 事件发生在 `idle`，可为 `null`） |
| `op` | 见下表 |
| `sha` | 内容 sha256 **全量 64 位**（B7/B12；`sha7` 只用于终端展示） |
| `cause` | 谁触发的（哪一轮、哪条否决理由） |
| `content` | **仅结构化小件**内联（`04-todo.json`、`state` 类，阈值 4KiB） |
| `blob` | 其余一律 `snapshots/<完整sha>`；markdown 永远走这里 |
| `event` | **状态机载荷**。有 `event` 的行会被 `replay()` 消费；没有的（如 `write`）只记账 |

**`op` 词表**（前六个是人读的决策，§7.4 原表；后三个是机器内部账目，为了让 journal 能自证"每一次状态变化是谁、因为什么"）：

| `op` | 谁写 | 可回放 | 用途 |
|---|---|---|---|
| `write` | 阶段 agent 的产物回收入口 | ❌ | 文书落盘（带 `path/sha/bytes`） |
| `approve` | `human` | ✅ | 批红 / 验收通过 |
| `reject` | `human` | ✅ | 否决（必带理由，进 `DECISIONS.md`） |
| `revise` | `human` | ✅ | 责令修改（尚书省） |
| `escalate` | `human` | ✅ | 架构缺陷上报（回中书省） |
| `halt` | `human` / `driver` | ✅ | 停机（预算 / 重试 / 人工叫停） |
| `reset` | `human` | ✅ | 放弃本次 run（`halted → idle`，必带放弃原因，进 `DECISIONS.md`） |
| `stage` | `driver` | ✅ | `stage_done` / `stage_failed` / `menxia_tasked` / `manual_edit_done` |
| `gate` | `driver` | ✅ | `gate_cancelled` / `gate_broken` |
| `meter` | `driver` | ✅ | `active_ms` 打点（`delta`，回放可复算累计值） |

**`/court log <file>` 就是这张表的一个查询**（B3/P0-7）：按 `path` 过滤出全部 `write` 行，逐行打印 `seq / ts / actor / sha7 / cause`，再和当前文件的 sha256 对比给出"是否是最新版"。不再需要额外索引。

**内联策略（为什么不用 32KiB 阈值）**

`02-arch.md` 每轮否决都要重写一次，round 3 之后 journal 会迅速到 MB 级；而一条 32KB 的 markdown 塞进一行 JSONL，`grep` 会把整段文档吐到终端，"`grep` 一下就行"这个卖点直接失效。

- **结构化小件**（`04-todo.json`、指针类事件，≤4KiB）→ 内联 `content`：方便 `jq` 直接查
- **文档类**（所有 `.md`、`05-impl/` 下任何文件）→ 只留 `blob`：`snapshots/<sha>` 是纯文件，人可 `cat`、可 `diff`
- 两条合起来仍然满足"不 commit 也能追每一次写入"，只是"把 markdown 存在哪"从 journal 换到了 snapshots

**好处**

- 任何时刻都能回答"这份文书是谁、为什么、什么时候改的"，`grep` 一下就行
- 不需要为了存档去 commit，草稿改动不再污染 git（**B6：插件已经完全不碰 git**）
- `journal` 是 append-only，崩溃后最多丢最后一行，重放即可重建 `state.json`
- 查看改动：`/court log 02-arch.md` 直接列出该文件的历代 sha 和原因

**为什么不全用 git**

git 的粒度是"一次提交"，而文书改动需要"每一次写入"。硬塞进 git 只有两种结果：要么每写一次 commit（历史垃圾），要么丢掉中间版本（没法追为什么变成这样）。两套东西解决两个问题，别合并。**而且本插件不执行任何 git 命令**（B6）：提交与否完全由人决定。

---

## 8. 崩溃恢复

| 情形 | 处理 |
|---|---|
| 插件重载 | 按 §2.1 由 journal 重放得到状态；若停在 `*_待批` 且 `pending_questions` 非空 → `ensureMic()` **重建话筒**（同一 `court-gate-<runId>` id）→ **重发同一张问题卡**（同一 artifact sha）。代码见 `index.ts` 启动段 |
| agent 跑到一半进程死 | 该 session 可从持久化恢复；恢复前先核 `state.stage`，丢弃孤儿 session |
| 人回答了一半 | **EAC 0.1.1 没有 `pending`/`continued` 机制**（`askTimed`/`answer`/`continued` 是 0.2.0 才加的；本版本 `UserQuestionService` 只有 `registerProvider` + `ask`）。分两种情况：<br>① **同一进程内**客户端断线重连 → apiproxy 在 mux 重连时把未决问题卡重播（`dsh-host-apiproxy/lib/index.js:3599`），人可以直接补答；<br>② **插件重载 / 进程重启** → 原 `ask()` 的 promise 已随 provider 作废，必须按上一行「重建话筒 + 重发同一张卡」。<br>**不许**把这种情况当成「已回答」或「已否决」——一律回到 `*_待批` 等人。 |
| 卷宗被手工改过 | 启动时校验 sha；不一致 → 状态置 `halted` 并要求人工确认（不静默接受） |
| `journal` 与磁盘文件不一致 | 以 journal 为准重放；磁盘文件是缓存，不一致就覆盖并记一条 `driver` 事件 |
| `state.json` 丢失或损坏 | 不算事故：按 §2.1 直接由 journal 全量重放重建，并记一条 `driver` 事件 |
| `journal` 末行被撕裂（掉电/崩溃） | `readJournal` 默认抛错；`loadState` 显式带 `repair:true` 时**截断到最后一整条记录**并记一条 `driver/meter` 说明（`journal.ts`）。绝不猜测半行内容 |
| `journal` 中间行损坏 / 断号 / 重放被拒 | **真损坏**：`readOnly = true`，插件**只读**（`index.ts`），打一条明确修复指引。**绝不在坏档上继续写事件**（上一版就是这里把 journal 写成永久不可重放） |
| 卡片被人主动取消（`ASK_CANCELLED`） | `gate_cancelled` → 状态原地不动、不扣轮次、**保留 `pending_questions`** → `/court gate` 重开同一张卡（同一 sha）（P0-4） |

**幂等（B7 修正）**：**不做** `event_id` 去重。幂等性靠三件事保证：

1. **单写者**：所有事件只从 `index.ts` 的队列进状态机，同一时刻只有一个 job 在处理；
2. **sha256 版本守卫**：`approve`/`reject`/`revise`/`escalate`/`per_task` 都带版本 sha，过期卡片被 `SHA_STALE` 拒掉（P0-7）；
3. **WAL 顺序**：先 `appendLine` 成功再提交内存（P0-5）——崩溃时要么事件在 journal 里、要么状态没动，不存在"半应用"。

重复投递同一张卡的批红最多被 `BAD_STAGE`/`SHA_STALE` 拒掉，不会二次推进。

---

## 9. 预算与熔断

```
max_zhongshu_rounds      = 3
max_shangshu_iters       = 5
# 质询**不设上限**（拍板）：可能每一条都要亲眼看，用次数卡人等于用预算挡人。
# 空转的最后一道闸是 max_active_minutes（B8 会把"为什么停机"讲清楚）。
max_active_minutes       = 180        # 机器工时；等人/审阅/挂起 不计
max_total_tokens         = 2_000_000  (可选)
max_wall_minutes         = 0          # 纯运维可观察量；0 = 不限，永不触发 halt
pending_remind_after     = 12h        # 只提醒，不改状态
```

任一 `max_*` 超限 → `halted`，通知人，**不自动降级为"同意"**。

> **B8：熔断必须自解释**。停机不是丢一句"预算超限"就完事——`active_ms` 事件超限时，`halt_reason` 里必须同时给出：**累计值 / 上限 / 最后一次区间增量 / 停机现场（`stage`、`round`、`iter`、`retries`）**，并在日志里打同一口径的一行 `[court][budget] run=… +Xs total=Ys stage=… agents=…`。
> 理由：这一个插件最怕的失败模式就是"以预算超限的名义停机，把真实原因（门禁坏了/白名单全禁/agent 空转）掩盖掉"。让人一眼能看出**是机器空转，还是环境病**。

> **质询不受次数限制**（拍板）：`asks_per_task` 只是观察值。如果某一轮质询真的陷入"改了又不成立"的死循环，拦住它的是 `max_active_minutes` 与 `max_zhongshu_rounds`，**不是**"这条意见问过 4 次了"。这条口径的代价是：一个反复被质询的 task 会持续吃机器工时——所以 B8 的熔断原因必须足够清楚，否则人只会看到"预算超限"而不知道是自己在反复质询同一条。

### 9.1 为什么是「机器工时」而不是「挂钟时间」

EAC 0.1.1 的 `ask()` **没有任何超时参数**（`askTimed` 是 0.2.0 才有的），是无限期阻塞。如果按挂钟计预算：

- 人睡一觉，run 就烧掉一半预算；
- 等人的时长和机器工时**没有可比量纲**，混在一起加，`180` 这个数字就不可解释；
- 更糟的是它会**惩罚"人认真审"**——审得越久越容易被熔断，而"人认真审"正是本项目的立身之本。

所以计时口径只有一条：**算机器，不算人**。

### 9.2 计时口径

| 期间 | 计不计 |
|---|---|
| 阶段 agent `status === 'running'` | ✅ 计 |
| 插件正在同步执行转移 / schema 校验 / 复制产物 | ✅ 计 |
| `*_待批` 等人（`ask()` 挂起中） | ❌ **停表** |
| 人读文书、翻 `/court log`、写否决理由 | ❌ **停表** |
| 插件卸载 / 进程死 | ❌ 停表（下次启动从 journal 重放累计值） |

### 9.3 计量必须落盘

`active_ms` 的累计值**不能只存内存**，否则重启即清零、熔断形同虚设。

- 打点：`ctx.on('agent/status', ...)`——EAC 里 `AgentStatus = 'idle' \| 'running'`，每次转换 emit 一次 `agent/status`（`dsh-agent/lib/types/runtime-types.d.ts:45,180`）；`running → idle` 时累加区间。
- 落盘：每个区间结束追加一条 `driver` 的 `meter` 事件（`{kind:'active_ms', delta}`，§7.4）；恢复时 `replay()` 累加得到 `state.active_ms`，再由 `ActiveClock({restoredMs})` 续算（B8：重载不清零）。
- 依赖：`journal` 是唯一真相（§2.1），所以"当前用了多少机器工时"本身就是可回放的。

### 9.4 挂起提醒 ≠ 熔断

`pending_questions` 挂起超过 `pending_remind_after`（默认 12h）→ **只发通知 / UI 提示**，绝不改状态、绝不推进、绝不放弃。这是**提醒**，不是超时，和 §4.2 铁律 1（超时不等于同意）同源。

`max_wall_minutes` 默认 `0 = 不限`，**永不触发 halt**。它存在的唯一目的是回答"这次 run 到底挂在哪、挂了多久"，是运维可观察量，不是熔断器。

> 结果：`max_active_minutes = 180` 的语义是"这台机器最多为这次 run 干 3 小时活"，与 `max_total_tokens` 量纲一致。人愿意审一整天也不会被熔断；agent 空转 3 小时一定被拦。

---

## 10. 与 Harness 的接缝

| 需要 | 用的东西 | 不用 |
|---|---|---|
| 阶段 agent | `ctx.agents.create()` + `agentPresets.mount()` + `tools.restrict()` | subagent（不能问人） |
| 人工门禁 | `ctx.userQuestions.ask({ agent: 门禁话筒 })`（§6.4） | `ask_user_question` 工具（模型发起）；借用阶段 agent 代问 |
| 状态持久化 | `journal.jsonl`（WAL）+ `state.json`（可重建视图），见 §2.1 | `ctx.storage`、自建文件锁 |
| 活跃计时 | `agent/status` 打点 → journal 的 `driver` 事件（§9.3） | 挂钟计时、内存计数器 |
| 审计 | journal.jsonl + DECISIONS.md + session 事件 | 插件执行任何 git 命令（B6） |
| 触发入口 | 自定义命令 `/court run|status|halt` | 改 agent-loop |

---

## 11. 第一版范围（v0.1）

只做，不多做：

| # | 做什么 | 落在哪 | 代码 |
|---|---|---|---|
| 1 | `journal.jsonl` 写入（单写+fsync）+ 回放重建 `state.json` + 撕裂末行修复 | §2.1 / §7.4 | `src/journal.ts`（`journal.ts`） |
| 2 | 转移表 + 事件队列单飞 + sha 版本守卫 | §3.2 / §3.4 | `src/machine.ts`（`machine.ts`） |
| 3 | **门禁话筒 agent** + `plan-review` 门禁 + 门禁失败三分类 + `/court gate` 重开 | §6.4 / §4.4 | `src/gate.ts`（`gate.ts`） |
| 4 | 阶段工作副本 + 工具白名单 + 阶段超时 | §5 | `src/workspace.ts`（`workspace.ts`）+ `src/stage.ts`（`stage.ts`） |
| 5 | **验收门**（schema + 编译证据） | §3.2 / `verify.ts` | `src/verify.ts`（`verify.ts`） |
| 6 | 崩溃恢复「只读降级 / 重建话筒 / 重发同一张卡」 | §8 | `src/index.ts` 启动段（`index.ts`） |
| 7 | `/court run|status|log|halt|resume|gate|reject|task|submit|escalate` | §10 | `src/index.ts` 命令段（`index.ts`） |

**验收顺序（严格按此，前一项不过不写下一项）**

0. **白名单名字自检**（B5，已内建）：`stage.ts` 的 `setup` 会在 `restrict()` 之后自动核对，名字没命中就让 `agents.create()` 失败并写明「实际可见：…」。这一步要验证的是**探针本身能不能拿到清单**——看到日志里出现「无法核对工具白名单」就说明 `visibleToolNames()` 探测的 API 名要改。名字错 = 后面所有阶段都会空转到超时，且极难定位。
1. 空转冒烟：`ensureMic()` 起一个话筒 agent，调 `ask()` 弹一张卡，人在 UI 里回答 → 答得回来。**这是整个项目的地基**（若客户端不渲染零 turn session 的卡片，见 §12 同一行）
2. 阶段冒烟：`create(zhongshu_draft) → followup → 等 running → 等 idle → 收产物 → 过验收门 → journal`
3. 门禁冒烟：卡片上三条路径各走一次 —— **同意** / **否决+理由** / **取消后 `/court gate` 重开**。第三条是 P0-4 的回归点。
4. 闭环：`/court run → 出架构 → 人点同意 → 落盘 → /court status` 显示 `menxia_review`。
5. 崩溃冒烟：run 起来后杀进程 → 重载 → 确认 `state.json` 能被 journal 重建、只读降级不会误写、门禁卡会重发（§8）。

**暂不做**：多方案对比面板、`max_total_tokens`、`pending_remind` 的定时器（只留字段）、逐条 UI 的卡片化（**B10 已拍板方案 1：不做**，见 §4.1 / ）。

验收标准：跑一次「提需求 → 出架构 → 你点同意 → 落盘」不依赖任何模型自觉。

---

## 12. 已知风险

| 风险 | 缓解 |
|---|---|
| `ask()` 能否在无 agent 的插件里拿到回答 | **已定：不能**（EAC 的 Web provider 对 agentless 请求直接 `ASK_MISSING_AGENT`）。改用插件自持的**门禁话筒 agent**（§6.4），不复用阶段 agent |
| 客户端会不会为零 turn 的 session 渲染问题卡 | **v0.1 第一件事实测**（见 §11 验收顺序 1）。这是话筒方案唯一的未知量；若失败，唯一降级是 out-of-band 门禁（`/court approve <理由>`），**不再走"借别人 agent"那条路** |
| 阶段 agent 的 cwd/工具作用域是否真的隔离 | **已核实：读不隔离，写靠围栏**（`dsh-fs-sandbox` 只在写上有 fence）。所以不承诺隔离，改用 run 工作副本 + 工具白名单 + 提示词纪律，见 §5 |
| `bash` 抹平白名单 | 中书省默认不给 `bash`；给的时候明说"白名单只是减法，不是沙箱"（§5.4） |
| 单条 task 太多，人审到疲劳 | severity 分级 + 批量同意 minor（§4.2） |
| 中书省只给 1 个方案，可能漏掉更优解 | 接受：用"必须罗列优缺点"把权衡摊到纸面上；选不选由人在批红卡上把关（不满意就 reject 重来） |
| 话筒 agent 被误用成"第四个会撒谎的大臣" | 硬约束：永不 `followup`/`steer`/`inject`、不 mount preset、不给工具（§6.4） |
| 正文代码未经 `tsc` 类型检查、未在 harness 内实跑 | 本机离线装不上 `tsc`。`machine/journal/workspace` 已用 node 类型剥离实跑断言；其余四个文件只过语法。**第一次实跑就是 §11 验收顺序 1**，在那之前不要宣称"能跑" |
| `max_active_minutes` 的计时被打点漏算 / 重载清零 | 只用一条打点路径（`agent/status`）+ 落 `meter` 事件，**重放可复算**；重载后 `ActiveClock({restoredMs: state.active_ms})` 续算（B8）。对不上就是 bug（§9.3） |
| 白名单名字与 harness 注册名不一致 | **已定（B5）**：6 个名字按裸名写进 `Config.allow`，并在 `stage.ts` 的 `setup` 里加了**发布前自检**（`visibleToolNames()`）：名字没命中就让 `agents.create()` 失败并带上「实际可见：…」；探测不到清单时只告警。**仍未知的是探针本身能不能拿到清单**，拿不到时会退化成「只告警」 |
| 阶段 agent 的 turn 完成信号只有 `whenIdle` | 已缓解但未实测：`followup` 后先等 `running`（grace 3s）再等 `idle`，并带 `stageTimeoutMinutes` 超时（P0-10）。若 `whenIdle` 语义不同，第一次实跑就会暴露（产物为空 → 验收门拦下） |
| 逐条审（`menxia_per_task`）**没有卡片 UI**，靠 `/court task` + 待审清单 | **已定（B10 方案 1）**：实测 10 问 × 4 选的批量卡拿不到任何理由字段（`custom` 0/10，），无法承载 §3.5 的四态。所以清单 + 命令是**设计选择**，不是未完成的 TODO。代价：人要敲 10 次命令，靠 `renderTaskSheet()` 少查资料 |

---

## 13. 代码落点与依赖

### 13.1 文件清单

```
sansheng-court/
├── package.json          # { "type": "module", "main": "src/index.ts" }
├── index.mjs             # 入口壳（动态 import ./src/index.ts，规避 loader 对 .ts 入口的限制）
├── src/
│   ├── index.ts          # 插件入口：name / inject / Config / apply + /court 命令
│   ├── machine.ts        # 纯函数状态机（零依赖，可单测）
│   ├── verify.ts         # 验收门：schema + 编译证据（B9）
│   ├── journal.ts        # journal=WAL、回放、快照、内联策略
│   ├── workspace.ts      # 阶段工作副本 in/out + 工作区快照与交付落地
│   ├── stage.ts          # StageRunner：create→mount→restrict→followup→whenIdle
│   ├── gate.ts           # Gate + 门禁持有者 + 三分类错误
│   └── budget.ts         # 机器工时计量（agent/status 打点）
├── presets/              # 三个阶段 preset（preset.yml + agent.cordis.yml）
│   ├── court-zhongshu/   # 中书省：只读工具 + 写方案
│   ├── court-menxia/     # 门下省：只读 + bash，红队评审
│   └── court-shangshu/   # 尚书省：写工具 + bash，改代码
└── test/                 # 纯 node 断言套件（无第三方框架），67 条
```

### 13.2 依赖（全部是 peer，不打包 harness）

| 包 | 用途 |
|---|---|
| `@deepseek-ai/cordis` | `Context` 类型（插件上下文） |
| `@deepseek-ai/schemastery` | `Config` 的 schema |
| `@deepseek-ai/dsh-agent` | `Agent` / `AgentHandle` 类型 |
| `@deepseek-ai/dsh-session` | `SessionId`（brand 函数） |
| `@deepseek-ai/dsh-llm` | `createUserMessage` |
| `@deepseek-ai/dsh-user-questions` | `UserQuestionError` + 问题/答案类型 |

> **不 import `@deepseek-ai/dsh-agent-loop`**（§0 开头那句约束的落实）。`ctx.agents.create()` 由 `dsh-agent-loop` 通过 `setFactory` 提供，插件只面向 `dsh-agent` 的接口编程。

### 13.3 安装与挂载

```yaml
# <profile>/cordis.patch.yml —— 与本机 monitor 插件同一种挂法
- insert:
    - id: sansheng-court
      name: './sansheng-court/index.mjs'      # 入口壳：loader 不认 .ts 入口，见下
      config:
        courtDir: court                       # 相对路径 = 人当前所在工作区的 court/
        provider: deepseek-official
        model: deepseek-flash
        maxActiveMinutes: 180
        maxZhongshuRounds: 3
        maxShangshuIters: 5
        maxStageRetries: 2
        stageTimeoutMinutes: 30
        echoToChat: true                      # 命令结果与阶段进度回显到人的会话
```

三个 preset 目录需要放进 harness 的用户 preset 根：

```
$DSH_HOME/.agent-presets/court-zhongshu/
$DSH_HOME/.agent-presets/court-menxia/
$DSH_HOME/.agent-presets/court-shangshu/
```
