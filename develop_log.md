# Sansheng-Coding 开发日志（整理稿）

> 整理日期：2026-12-26  
> 整理来源：迁移前的 `README.md`、`readme_body.md`、`agent_development.md`、`sansheng-court/README.codex.md`、当前源码与实跑回执  
> 当前版本：Codex `0.6.1`（本日志保留 `0.5.1` 整理时的历史状态，最新变更见文末 `0.6.0` / `0.6.1` 更新）
> 当前分支状态：`dev/author`，已提交基线为 `488c37f`；Codex 迁移、安装器和绿地交付实跑仍是工作区改动，尚未提交  
> 排序规则：现行规格与当前待办不按日期排序；关键决策、实施记录、历史归档索引按新→旧排列  
> 状态口径：区分「当前实现」「保留设计」「待实施」；旧 EAC 文档中的承诺不会自动算作 Codex 版已实现能力  
> 本整理稿只归纳已有内容并标注现状，不新增产品需求

---

## 0. 当前权威规格摘要

| 项目 | 当前有效规格 | 状态 |
|---|---|---|
| 产品定位 | 人类在环的三省代码交付流程：中书起草、门下审阅、人负责裁决、尚书完成实现、宿主负责最终交付 | 现行 |
| 第一步范围 | 在 Codex 中从零创建并交付一个绿地项目 | 已实施并实跑 |
| 后续路线 | 第一步绿地交付 → 第二步安全修改已有项目 → 第三步持续维护并与 Git 历史对照 | 第二、三步待实施 |
| 中书省 | 输出 `02-arch.md` 设计决策和 `05-impl/` 可解析/可编译骨架；骨架允许薄函数体，不要求完成业务实现 | 现行（2026-12-26 拍板） |
| 门下省 | 同时审决策和代码骨架，可运行轻量检查取得证据，输出 `03-redteam.md` 与 `04-todo.json`，不补全实现 | 现行 |
| 人工批红 | 中书决策与骨架必须先经原生 Codex 表单批准，才进入门下省 | 已实施 |
| 逐条裁决 | 一门一条 task 一张卡；四态为 `approve` / `repudiate` / `accept_risk` / `question`，用 verdict 区分语义 | 三态实跑；质询待真 UI 回归 |
| 驳回与接受风险 | 两者都必须带理由；`repudiated` 不进入尚书输入，`accepted_risk` 进入并标为残余风险 | 已实施并实跑 |
| 尚书省 | 只按过滤后的批准清单补全实现、测试、README 和验证证据；不得重新发明架构 | 已实施并实跑 |
| 最终交付 | 只有尚书验收卡由人提交批准后，宿主才把 `05-impl/` 内容复制到绿地项目根目录 | 已实施并实跑 |
| 最终编译证据 | 尚书交 `evidence/shangshu_impl-compile.txt`，必须包含来自成功命令的独立 `EXIT_CODE=0` | 现行 |
| Codex 入口 | `sansheng-court/package.json` 的 `main` 为 `codex/server.mjs`；旧 `src/index.ts` 仅为 EAC 历史实现 | 已实施 |
| MCP 工具 | `court_draft_greenfield`、`court_review_zhongshu`、`court_run_menxia`、`court_run_shangshu`、`court_review_shangshu`、`court_status` | 0.5.1 已实施并安装自检 |
| 人工决定边界 | 中书/尚书 review 工具只处理人的决定并立即返回；门下/尚书长施工由独立 worker 工具调用推进 | 0.5.0 已实施；中书批准即时返回 8 ms 复验 |
| 前端进度 | 长工具调用发送标准 MCP `notifications/progress`；worker 模型进度 + 15 秒心跳同时写 stderr/日志 | 0.4.1 起协议层实发；0.5.0 继续保留 |
| 安装方式 | `node sansheng-court/install.mjs`；自动查找 Codex CLI，复制到 `$CODEX_HOME/sansheng-court-codex`，直接写 Codex 配置挂载并传递 CLI 绝对路径 | 0.5.1 已实施并验证 |
| 门下风险枚举 | 按 P0～P2 全面列举有证据的风险点，不设数量上限；P0→blocker、P1→major、P2→minor | 0.5.1 提示词现行 |
| 工具超时 | 安装器为 `mcp_servers.sansheng_court` 写 `tool_timeout_sec = 1800` | 已实施 |
| 绿地守卫 | 目标目录必须不存在或为空（忽略 `.sansheng`）；已有 Court 记录或普通文件时拒绝覆盖 | 已实施 |
| 状态权威 | 沿用 `machine.ts` 纯函数状态机；状态变化由宿主控制器校验并写 WAL | 现行 |
| 持久化 | `.sansheng/journal.jsonl` append-only 为唯一真相，`state.json` 是可回放物化视图 | 已实施 |
| 版本守卫 | 人工决定于完整 64 位 SHA-256 绑定；过期卡片由状态机以 `SHA_STALE` 拒绝 | 核心已复现，Codex 真卡覆盖当前版本 |
| 取消语义 | 卡片取消映射为 `gate_cancelled`，不推进、不扣轮次并保留 pending | 控制器已实现；真 UI 取消回归待补 |
| 产物回收 | 复用 `workspace.ts` 的登记输入/输出；不在 `STAGE_IO.outputs` 内的写入不会进入 Court 或交付 | 现行 |
| Worker 隔离 | MCP 外层的嵌套 `codex exec` 无法再次申请 Windows 沙箱，当前用独立工作目录 + 产物白名单 + 人工验收，非 OS 写沙箱 | 已知限制 |
| 机器工时 | 原设计按机器 active time 而非等待人的挂钟时间计时；Codex 控制器目前 `active_ms` 仍为 0 | 计费口径保留，Codex 计量待实施 |
| 原始思维链 | 不进入状态机、授权依据或长期审计凭证；界面过程可用于观察，审计依赖公开决策、代码、证据与人工决定 | 现行原则 |
| 旧 EAC 文档 | 迁移前 README 原文已保存至 `docs/archive/README-eac-v0.1.md`；不再作为当前启动说明 | 已归档 |

---

## 1. 现行规格

### 1.1 三省职责与成本边界

三省不是“中书出方案、尚书从零实现”的普通流水线，而是让门下在实现前就能同时审查设计决策和代码候选。

1. **中书省**读 `01-spec.md`，交：
   - `02-arch.md`：一个方案、模块边界、接口/CLI 契约、输入输出、错误行为、测试策略、优点与缺点/代价；
   - `05-impl/`：目录、源文件、模块、函数或类签名、最小入口；函数体可为 `pass` / `raise NotImplementedError` / 极薄实现。
2. **门下省**读需求、决策、骨架和已有证据。它检查决策与代码之间的缺口，只写评审和结构化待办，不补全实现。
3. **人**先批准中书，再逐条裁决门下意见。照改进入尚书；驳回不进入；接受风险进入并带 `residual_risk: true`；质询触发该条重评。
4. **尚书省**读决策、过滤后的批准清单和原骨架，补全业务实现、入口、README、测试，并提交成功命令生成的编译/测试证据。
5. **人**验收最终实现。**宿主控制器**在批准事件落账后复制最终文件；阶段 agent 不直接写绿地项目根目录。

成本纪律：中书省只负责把决策落实到可执行架构骨架；不得为追求“先做出完整成品”消耗尚书省才应承担的实现成本。骨架仍须可解析或可编译，不能只是一段自然语言建议。

### 1.2 三步走战略与实施边界

| 阶段 | 目标 | 核心证明 | 当前状态 |
|---|---|---|---|
| 第一步：绿地创建 | Codex 从空目录完成真实三省链和单次交付 | 骨架足够、门下同时审决策与代码、人负责裁决、宿主只在最终批准后落盘 | 已实施并实跑 |
| 第二步：已有项目修改 | 同一套三省基于真实仓库快照产出并交付差异 | 基线指纹、变更副本、过期批准、备份、删除/重命名、最终差异确定性落地 | 待实施 |
| 第三步：持续维护 | 多次交付在演化仓库中持续可追溯 | Court 回执与人工 Git 提交对照、未提交/绕过/落盘后改动可查询 | 待实施 |

第二步只扩大输入形态，不改变三省职责。第三步从第一步起保留 `run_id`、产物 SHA、人工决定和交付文件哈希，为后续 Git 基线与提交关联留键。

### 1.3 状态机

核心状态：`idle`、`zhongshu_draft`、`zhongshu_gate`、`menxia_review`、`menxia_per_task`、`menxia_query`、`shangshu_impl`、`shangshu_gate`、`halted`。

当前 Codex 绿地主路径：

```text
idle
  → zhongshu_draft --stage_done--> zhongshu_gate
  → 人工 approve --> menxia_review
  → menxia_tasked --> menxia_per_task
  → 逐条 per_task --> 全部决完 submit --> shangshu_impl
  → stage_done --> shangshu_gate
  → 人工 approve --> idle + 宿主绿地交付
```

保留在原纯函数状态机里的其他边：

- 中书被否决且理由非空 → 带反馈重做；轮次超限进入 `halted`；
- `question` → `menxia_query`，重评后回 `menxia_per_task`，质询次数不设人为上限；
- 尚书验收否决 → 带修改指令回 `shangshu_impl`；
- 尚书 `escalate` → 回中书起草；
- `halted` 只能经带原因的 `reset` 回 `idle`；
- `gate_cancelled` 原地保留 pending；`gate_broken` 才进入环境故障停机。

实现权威为 `sansheng-court/src/machine.ts`。Codex 控制器当前真实覆盖的交互为：中书同意、逐条照改/驳回/接受风险、尚书最终验收；重做、迭代、质询与其他停机出口由核心测试覆盖，Codex 全链真 UI 回归仍见待办。

### 1.4 人工门禁

- Codex 版由 MCP server 向原生客户端发 `elicitation/create`；表单选择与理由由人填写，Codex 将 `{action:"accept", content:{...}}` 返回控制器。
- 模型调用 `court_ask` 的替代入口只能发起/等待表单，不能构造人工答案推进状态。
- 批准、否决、驳回、接受风险必须绑定当前 artifact 的完整 SHA；问题正文同时展示短 SHA 便于识别版本。
- 一卡只问一事：中书卡批准决策与骨架；门下每条 task 各一张卡；尚书卡批准最终交付。
- 超时或取消不等于同意；失败不能降级成自动批准。
- MCP 表单必须挂在一次模型工具调用内。0.3.0 把中书拆成 `court_draft_greenfield` 与 `court_review_zhongshu` 两次工具调用：前者只生成并把完整草稿返回总 agent，由总 agent 先发到对话区；后者才打开不夹带草稿正文的短批红卡。
- 中书短卡以两个独立布尔字段表示多选：`同意=True`、`拒绝=True`。同时为 True 时拒绝优先；拒绝理由为空或两个都未选时服务端不推进并在卡内重问。当前 TUI 显示 True/False，而不是图形复选框。
- 尚书施工结束后同样先返回 `acceptance_message`（实现摘要、文件清单、完整证据）给总 agent；总 agent 先发到对话区，再调用 `court_review_shangshu` 打开结构相同但不夹带证据正文的短验收卡。拒绝必须带修改指令，尚书重做后重新展示候选报告；批准后才交付。
- 新 server 首次调用还要经过 Codex 自身 MCP 工具授权；业务表单是在工具授权之后出现的第二层确认。

### 1.5 阶段输入、输出与隔离

`workspace.ts` 的 `STAGE_IO`：

| 阶段 | 登记输入 | 登记输出 |
|---|---|---|
| `zhongshu_draft` | `01-spec.md` | `02-arch.md`、`05-impl/` |
| `menxia_review` | `01-spec.md`、`02-arch.md`、`05-impl/`、`evidence/` | `03-redteam.md`、`04-todo.json`、`evidence/` |
| `menxia_query` | `01-spec.md`、`02-arch.md`、`04-todo.json` | `03-redteam.md`、`04-todo.json` |
| `shangshu_impl` | `02-arch.md`、`04-todo.json`、`05-impl/` | `05-impl/`、`evidence/` |

阶段在 `.sansheng/.runs/<run-id>/<stage>/` 独立工作目录运行，控制器只调用 `collectOutputs` 收回登记路径。即便 worker 改了其他文件，它们也不会进入 Court 或最终交付。

**当前隔离限制**：MCP server 自身由外层 Codex 启动；其再启动的嵌套 `codex exec` 在当前 Windows 环境无法第二次申请 unified-exec 沙箱。`workers.mjs` 因此让子 worker 使用无内层沙箱模式。现阶段依靠独立目录、登记产物、Court 快照和人工验收控制责任，不宣称具备 OS 级写隔离。尚书可以在副本中改自己看到的 `02-arch.md`，但该文件不在尚书输出白名单，不会覆盖 Court 权威决策。

### 1.6 Court 目录与交付物

绿地版 Court 根为 `<project>/.sansheng/`：

```text
.sansheng/
├── 01-spec.md
├── 02-arch.md
├── 03-redteam.md
├── 04-todo.json
├── 05-impl/                  # 最终实现快照
├── evidence/
│   ├── shangshu_impl-compile.txt
│   └── delivery.json         # 验收后交付路径及 SHA-256
├── logs/                     # 外层进度与 worker 日志（最终安装版布局）
├── snapshots/<64位sha>
├── journal.jsonl
├── state.json
├── DECISIONS.md
├── DELIVERY-<run-id>.md
└── .runs/<run-id>/<stage>/
```

项目根目录只放最终 `05-impl/` 内容；`.sansheng/` 是 Court 审计与运行数据。2026-12-26 首次真实绿地运行发生在日志归类微调之前，该次外层进度/worker 日志位于其 `evidence/`；最终安装版源码已改为 `logs/`，核心流程未变。

### 1.7 数据契约

#### `04-todo.json`

```json
{"schema_version":1,"tasks":[{"id":"RT-01","severity":"blocker|major|minor","title":"...","claim":"...","evidence":"...","accept":"..."}]}
```

`id/severity/claim/evidence/accept` 必须非空；id 不得重复；tasks 不得为空。人裁决后回写 `status`：`approved` / `accepted_risk`；被驳回项被移除，接受风险项保留 `residual_risk: true`。

#### `state.json`

机器指针：`schema_version/run_id/stage/round/artifact/counters/active_ms/tasks/asks_per_task/querying/pending_questions/halt_reason`。它不是第二真相；删掉或损坏后由 journal 重放恢复。

#### `journal.jsonl`

每行至少 `v/seq/ts/actor/op/stage`；状态事件带 `event`，文书写入带 `path/sha/bytes/cause` 及 `blob` 或小件 `content`。seq 单调连续；有 `event` 的行才参与状态回放。完整 64 位 SHA 是版本标识，7 位只用于展示。

#### `DECISIONS.md` 与 `delivery.json`

`DECISIONS.md` 由宿主追加大块人工决策；逐条终态同时落在 state、todo 与 WAL。真实绿地运行最终 `delivery.json` 记录 15 个交付文件及完整 SHA，落盘后逐文件对照通过。

### 1.8 恢复、预算与计时口径

以下是原设计继续保留的规则；必须区分其实现状态：

- **WAL 优先**：状态事件先 append+fsync，再提交内存和物化视图；不能用先改内存后补日志。
- **回放**：撕裂末行只允许截断到最后一个完整行并记录；中间行损坏、断号或重放被拒必须只读停手，不能在坏账上继续写。
- **版本幂等**：依赖单写者、SHA 守卫与 WAL 顺序，不引入 `event_id` 去重。Codex 多客户端可能启动多个 server 进程；当前 POC 未实现跨进程单写锁。
- **机器工时**：阶段运行计，等人与阅卷不计；`max_active_minutes` 只熔断机器空转，不惩罚人思考。
- **熔断自解释**：累计、上限、最后区间、stage/round/iter/retries 必须能说明停机原因；不得伪装预算超限掩盖环境病。
- **取消与故障分离**：`ASK_CANCELLED` 是正常取消；`NO_PROVIDER` / 调用者非 live / 重连丢 pending 是通道故障。
- **挂起提醒不是熔断**：提醒只提示，不改状态、不超时同意。

Codex 0.2.0 已复用回放与原子 state 写；`active_ms`、完整重试/熔断恢复、MCP 断开后的 pending 重开、多进程单写锁仍未接入，列入待办。

### 1.9 Git 与审计边界

- 第一阶段不调用 git，不自动 commit。交付目录由普通文件组成，是否初始化为 Git 仓库由人决定。
- Git 最终记录“被接受的仓库版本”；Court 记录“谁基于哪版、看了哪些决策和证据、批准了哪个差异”。
- 中书骨架、门下草稿和尚书中间副本保留在 `.sansheng` 快照，不要求进入 Git 历史。
- 第二步要增加基线/结果差异指纹；第三步先按“一次最终验收对应一个人工提交”起步，再支持合并、拆分、rebase、amend、cherry-pick 的多对多关联。
- 模型过程展示不是审计凭证。公开决策理由、代码差异、测试证据、人工裁决和交付哈希才是长期责任链。

### 1.10 当前支持范围与限制

- 支持：Codex 原生 MCP 与 elicitation 的新会话；Windows 已验证；绿地空目录；Python 3 标准库示例已实跑；其他语言只由骨架/产物白名单通用规则覆盖，未真实验收。
- 不支持：第二步已有项目修改、第三步 Git 对照、多仓库并发、自动提交、自动部署、任意第三方依赖安装、网络访问。
- 恢复限制：取消、客户端退出或 MCP 进程中断后的绿地续跑尚未实现；已有非空 `.sansheng` 目录会被拒绝重新开卷。
- 原始模型思维链不是稳定 MCP/JSONL 接口，系统只保证保留明确写出的决策、证据与工具产物。

---

## 2. 当前待办

> 最后复核日期：2026-12-26。未明确完成、取消或被取代的待办不删除。

| ID | 事项 | 状态 | 优先级 | 来源 | 备注 |
|---|---|---|---|---|---|
| T-001 | 在绿地版契约上实现已有项目修改与确定性差异交付 | 待实施 | 高 | 三步走第二步 | 基线/结果指纹、删除重命名、备份、过期批准、原子落地 |
| T-002 | 建立 Court 交付与人工 Git 提交的对照 | 待实施 | 高 | 三步走第三步 | 先一对一规则，再支持 rebase/拆分/合并和未关联改动查询 |
| T-003 | 给 Codex MCP 控制面增加跨进程单写者或守护进程锁 | 待实施 | 高 | Codex 恢复评审 | 当前顺序调用未覆盖多客户端并发写同一 journal |
| T-004 | 实现 Codex 阶段 active time/token 计量与熔断落账 | 待实施 | 高 | 原预算口径 | 当前 `active_ms=0`；应消费 Codex turn/item 生命周期 |
| T-005 | 实现取消、客户端退出、MCP 重载后的 pending 重建与继续跑 | 待实施 | 高 | 原崩溃恢复 | 不能用同意或拒绝代替未知状态 |
| T-006 | 为嵌套 stage worker 提供真正 OS 级写隔离 | 待实施 | 高 | 实跑沙箱限制 | 当前无内层沙箱；可评估外层 worker 服务、容器/VM 或受控工具代理 |
| T-007 | 对 Codex 全链补齐重做、迭代、escalate、halt/reset 与质询回归 | 待实施 | 中 | 当前实现核对 | 核心 72 断言已过；真实 MCP UI 只覆盖主干与三态逐条裁决 |
| T-008 | 为首步产物增加跨语言验收矩阵 | 待实施 | 中 | 绿色版支持范围 | 当前 Python 标准库项目真实交付；其他运行时只静态通用规则 |
| T-009 | 将真实绿地运行的外层日志布局与最终安装版统一归档 | 待实施 | 低 | 2026-12-26 实施记录 | 首次运行日志在 `evidence/`；最终安装版新运行写 `logs/`，不改历史回执 |
| T-010 | 决定旧 EAC 适配器与 `readme_body.md` 的长期去留 | 待确认 | 低 | 文档整理 | 当前只归档旧 README；旧代码保留用于对照和核心测试 |

---

## 3. 关键决策

> 日期无法从旧 README 确认的统一标「未标注」；本次整理只补记录号和状态，不改写历史决议内容。

| 编号 | 日期 | 版本 / 载体 | 决策 | 状态 | 取代/影响 |
|---|---|---|---|---|---|
| D-026-07 | 2026-12-26 | Codex 0.2.0 | 三步走：先真实绿地交付，再改已有项目，最后持续维护并与 Git 对照 | 第一步完成，后两步待实施 | 方向性决策 |
| D-026-08 | 2026-12-26 | Codex 0.2.1 / `install.mjs` | 安装器不再依赖 VSCode 终端的 `codex` PATH 或既有注册：自动发现 Codex CLI，直接写配置、备份旧配置、清理同名旧段、向 worker 传绝对路径并回读验证 | 已实施并验证 | 细化 D-026-05；模拟全新 CODEX_HOME + 极简 PATH 通过 |
| D-026-09 | 2026-12-26 | Codex 0.2.2 / `install.mjs` | 普通终端无法枚举/执行 WindowsApps 版本化路径时，补充旧配置 `CODEX_BIN`、Appx 注册位置、运行中 Codex 进程反查；失败时逐候选报告原因 | 已实施并验证 | 修正 0.2.1 在标准用户 VS Code 终端仍可能查找失败的假设 |
| D-026-10 | 2026-12-26 | Codex 0.3.0 | 中书草稿不塞进询问卡：`court_draft_greenfield` 把完整草稿返回总 agent，由总 agent 发到对话区；`court_review_zhongshu` 再开短多选卡。同意/拒绝独立布尔，同时选自动拒绝，拒绝必须带理由；门下与尚书流程不改 | 已实施并原生烟测 | 解决中书询问卡过长与批红选项不足；完整流程仍由后续验收补齐 |
| D-026-11 | 2026-12-26 | Codex 0.4.0 | 尚书验收卡同样瘦身：尚书施工完成先返回完整 `acceptance_message`，总 agent 发到对话区后再开短多选验收卡；拒绝带修改指令并退回重做，批准才交付。门下逐条审与尚书 worker/证据规则不改 | 已实施并安装自检 | 解决尚书验收卡被文件清单和证据撑满；复用中书分类规则 |
| D-026-12 | 2026-12-26 | Codex 0.4.1 | 长 MCP 调用不再只写 stderr/日志：读取 `_meta.progressToken` 并发送标准 `notifications/progress`，转发阶段状态、worker commentary/模型回合，无输出时每 15 秒心跳 | 已实施；协议实发通过，Desktop 展示待复验 | 解决后台长时间施工而前端无反馈；不改审批与阶段逻辑 |
| D-026-13 | 2026-12-26 | Codex 0.5.0 | 人工 review 调用必须短返回：中书/尚书批准即时落账返回；门下/尚书 worker 拆成 `court_run_menxia`、`court_run_shangshu` 独立调用；尚书拒绝只落账返回修改指令，不在 review 内继续长施工 | 已实施并安装自检 | 修正“已点同意但总 agent 等整段下游施工才收到工具返回”的假空转与对话被杀 |
| D-026-14 | 2026-12-26 | Codex 0.5.1 | 门下提示词取消数量上限，改为从 P0～P2 全面枚举有依据的风险点；P0/P1/P2 映射 blocker/major/minor，每条仍需证据与验收条件 | 已实施并重装 | 旧 1～3 条只是软提示；现在要求完整覆盖并禁止无依据凑数 |
| D-026-06 | 2026-12-26 | Codex 0.2.0 | 外层 MCP 中嵌套 worker 无法申请 Windows 沙箱时，先以独立目录 + 登记产物 + 人工验收推进，并公开限制 | 现行临时方案 | T-006 继续解决 |
| D-026-05 | 2026-12-26 | `install.mjs` | 安装器是唯一挂载入口；复制生产文件到 `$CODEX_HOME`，注册安装副本、设置长超时并自检 | 已实施，挂载细节由 D-026-08 细化 | 取代 POC 源码直接注册 |
| D-026-04 | 2026-12-26 | MCP elicitation | Codex 门禁改用原生 MCP form；只有人的表单内容能推进，模型只能发起工具调用 | 已实施 | 替代 EAC `ctx.userQuestions.ask` + 话筒 agent，保留人工信任边界 |
| D-026-03 | 2026-12-26 | 绿地控制器 | 中书只要决策和可编译/可解析骨架即可，业务实现与最终编译证据归尚书 | 现行 | 降低中书成本；不把“骨架薄”本身判成缺陷 |
| D-026-02 | 2026-12-26 | `STAGE_IO` / 控制器 | 门下同时审决策和代码骨架；人逐条决定后，尚书只处理过滤清单 | 已实施 | 纠正“方案→评审→从零实现”的误解 |
| D-026-01 | 2026-12-26 | v0.2.0 | 建立 Codex 原生绿地版，入口切至 MCP；复用纯 machine/journal/workspace/verify，EAC 适配文件退出运行时 | 已实施 | 旧 README 归档 |
| D-025-01 | 未标注 | 原 README | `per_task` 必须拆开 `repudiate`（意见不成立，不进尚书）与 `accept_risk`（成立但人承担，进尚书且交付时再次提示） | 现行 | 已由绿地实跑验证 |
| D-025-02 | 未标注 | 原 README | 人工决定于 artifact SHA 绑定；过期版本 `SHA_STALE`，重复/旧卡不能二次推进 | 现行 | 核心测试与实跑当前版本 |
| D-025-03 | 未标注 | 原 README | 取消不等于否决或故障；`gate_cancelled` 原地保留 pending，`/court gate` 风格可重开 | 保留设计 | MCP 控制器已有分支，恢复待 T-005 |
| D-025-04 | 未标注 | 原 README | 一卡一事；否决必须带理由，超时不等于同意；门禁故障不能静默降级 | 现行 | Codex MCP 表单同样遵守 |
| D-025-05 | 未标注 | 原 README | 无 `ctx.storage` 第二套持久化；journal 是唯一真相，state 重建，大对象 64 位 SHA 快照 | 现行 | Codex 首步直接复用 |
| D-025-06 | 未标注 | 原 README | 机器工时而非挂钟时间；等人不计时；预算停机必须自解释；挂起提醒只提醒 | 保留设计 | Codex 计量 T-004 |
| D-025-07 | 未标注 | 原 README | 阶段用授权工作副本和产物白名单；不承诺读隔离；bash 是白名单逃逸，不能称完整沙箱 | 保留设计 | Codex 写隔离限制见 D-026-06 |
| D-025-08 | 未标注 | 原 README | 中书只给一个方案但必须列优缺点；质询不设人为次数上限 | 现行 | 成本与人工责任取向 |
| D-025-09 | 未标注 | 原 README | Git 提交完全由人决定；Court 不 auto-commit，交付记录与 Git 历史分开 | 现行 | 第一、二步不碰 git；第三步做对照 |
| D-025-10 | 未标注 | 原 README | 恢复必须区分撕裂末行、中间损坏、断号；真损坏只读停手，不在坏账继续写 | 保留设计 | journal 核心已测 |
| D-024-01 | 未标注 | 原 README | EAC 门禁话筒曾由独立 root agent 持有，后调整为优先人的当前会话；Codex 改 MCP 后不再存在该 agent | 已被取代 | 由 D-026-04 替代，仅存历史 |

---

## 4. 部署 / 实施记录

### 4.1 Git 提交记录

| 提交 | 分支 | 内容 | 状态 |
|---|---|---|---|
| 未提交工作区 | `dev/author` | Codex 0.5.1、短人工决定调用、独立施工调用、P0～P2 风险枚举、MCP 进度、安装器与文档 | 当前 |
| `488c37f` | `dev/author` / `origin/dev/author` | EAC v1.0 发布基线 | 已提交 |
| `88647b7` | `main` / `origin/main` | 第一次提交 | 已提交 |

### 4.2 旧 EAC 版本状态（历史）

- 设计为 DeepSeek Harness/EAC 0.1.1 Cordis Host 插件，依赖 `ctx.agents`、preset、`tools.restrict`、`userQuestions`、`commands` 等 API。
- `court-run` 的最后真实记录停在 `halted`：`gate_broken / MIC_CREATE_FAILED`，原因是门禁 session 已存在，随后未完成一次新闭环。该记录属于 EAC，不属于 Codex 绿地交付。
- 旧 README 的快速开始假设 EAC、三个 preset 和 Cordis profile；这些不再是当前安装入口。
- EAC 阶段/门禁/计时适配器仍可作为历史实现和设计参考，但不应当作当前 Codex 运行说明。

### 4.3 Codex 0.2.0 已完成的实现

- `machine.ts` 纯 reducer 35 条、`journal.ts` 8 条、`workspace.ts` 10 条、`verify.ts` 19 条，共 72/72 通过。
- 新 `codex/controller.mjs` 绑定绿地四阶段、MCP 人工表单、逐条裁决回写、尚书证据门和验收后宿主落盘。
- 新 `codex/workers.mjs` 启动非交互 Codex stage worker，保留 JSONL/错误日志；子进程禁用 `sansheng_court` MCP，防递归调用 Court。
- 新 `codex/server.mjs` 提供 MCP 工具并顺序处理多张 elicitation；`court_status` 从 WAL 回放。
- 新 `install.mjs` 完成复制、注册、1800 秒超时、安装副本自检与清单。
- 实跑后修正外层日志目录为 `.sansheng/logs/`，并让逐条人工终态也追加到 `DECISIONS.md`；随后重新运行安装器，最终安装副本通过自检。

### 4.4 首次真实绿地交付记录（2026-12-26）

**环境**：Codex `0.180.0-alpha.5.1` 原生 TUI，DeepSeek-Flash high；工具来自安装器注册的 `sansheng_court`。

**输入**：`project_dir = D:\Sansheng-Coding\greenfield-delivery\linestats`；规格是用 Python 3 标准库创建 `linestats` 包与 CLI，对 UTF-8 文件/stdin 统计 `lines/nonempty/longest` 并输出 JSON，处理非法 UTF-8 与文件错误，附 packaging、README、unittest。

**运行结果**：

- `run_id = greenfield-2026-12-26T08-55-00-069Z`；界面总耗时约 13 分 02 秒。
- 中书写 `02-arch.md` 和七个 Python 核心模块骨架；业务函数保留 `NotImplementedError`，骨架自身语法编译及结构测试通过。
- 人工批准中书版本短 SHA `bb6ee68`。
- 门下产出 3 条：`RT-01 major`、`RT-02 major`、`RT-03 minor`。
- 人工裁决：`RT-01 approved`；`RT-02 rejected`（理由是环境缺 setuptools 不应扩大成离线构建后端项目）；`RT-03 accepted_risk`（含控制字符的路径转义留作第一步残余风险）。
- 尚书只收到 `RT-01 approved` 与 `RT-03 accepted_risk/residual_risk`，补全实现和 5 个测试文件，证据含 `EXIT_CODE=0`。
- 人工批准尚书最终版本短 SHA `3924612` 后，宿主交付 15 个文件到项目根目录；最终 `state.stage = idle`。

**WAL 人工事件序**：

| seq | actor | event | 说明 |
|---:|---|---|---|
| 1 | human | run | 绿地需求入卷 |
| 16 | human | approve | 中书批红，`zhongshu_gate → menxia_review` |
| 24 | human | per_task | RT-01 approve |
| 25 | human | per_task | RT-02 repudiate + reason |
| 26 | human | per_task | RT-03 accept_risk + reason |
| 27 | human | submit | 过滤清单后进入尚书 |
| 46 | human | approve | 尚书验收，`shangshu_gate → idle`，授权宿主落盘 |

**交付后独立验证**：

- `python -B -m unittest discover -s tests -v`：29/29 通过。
- 空输入输出 `{lines:0,nonempty:0,longest:0}`；两行 ASCII 输出 `2/2/5`；含空行 Unicode 输出 `3/2/5`；非法字节 `ff` 退出 1，stdout 空，stderr 单行指出来源、字节偏移且无 traceback。
- `court_status` 与 `loadState` 从 journal 回放得到 `idle` 和三项终态。
- `evidence/delivery.json` 的 15 个交付路径逐文件 SHA-256 与项目根目录一致。
- 本次真实运行证明职责链、原生人工表单和最终确定性落盘；不证明第二步已有仓库差异或第三步 Git 对照。

### 4.5 安装与挂载记录

- 最终安装目录：`C:\Users\HAIMI\.codex\sansheng-court-codex`。
- 注册名：`sansheng_court`；命令为系统 Node 启动安装目录 `codex/server.mjs`。
- `codex mcp get sansheng_court` 核对：`tool_timeout_sec: 1800`。
- 0.2.x 安装器自检工具名为 `court_build_greenfield`、`court_status`；0.3.0 改为 `court_draft_greenfield`、`court_review_zhongshu`、`court_status`；0.4.0 再增加 `court_review_shangshu`。
- 实跑先由安装器挂载的初始 0.2.0 副本完成；随后修正日志归类并重跑安装器。最终安装副本与源码 manifest 一致并通过握手自检。

### 4.6 文档整理记录（2026-12-26）

- 原根 README 是 EAC 版全文设计与交付说明，混合现行规则、实测差异、风险和历史待办，不适合作为首次使用者入口。
- 将原文完整归档到 `docs/archive/README-eac-v0.1.md`。
- 本文提取其架构约束、状态机语义、门禁原则、数据契约、恢复/预算口径和风险，并补入 Codex 0.2.0 实际状态。
- 根 README 改为项目简介、安装启动、使用方式、支持范围、验证入口与文档索引。

### 4.7 安装器全新环境适配（2026-12-26，0.2.1）

- 现场：VS Code 终端运行 0.2.0 安装器时复制成功，但 `spawnSync('codex')` 返回 `ENOENT`；根因是终端 PATH 不可见，不是 JavaScript 语法错误。
- 0.2.1 安装器不再调用 `codex mcp add/remove` 作为挂载前提。它直接规范化写入 `$CODEX_HOME/config.toml`，首次修改前保存 `config.toml.before-sansheng`，并删除旧版可能残留的 `[mcp_servers.sansheng_court]` 与 `.env` 段后再写入单一新段。
- Codex CLI 发现顺序：`SANSHENG_CODEX_BIN` 显式覆盖 → `CODEX_BIN` / Codex 运行时环境变量 → PATH → WindowsApps、npm、用户常见安装目录 → `Program Files\WindowsApps\OpenAI.Codex_*\app\resources\codex.exe`。候选必须通过 `--version` 可执行探针。
- 找到的 CLI 绝对路径写入 MCP env 的 `CODEX_BIN`，worker 不再依赖被执行环境再次搜索 PATH；`codex.cmd`/`.bat` 使用 Windows shell 兼容启动。
- 安装器写完配置后调用发现的 Codex CLI 执行 `mcp get sansheng_court` 回读，再跑安装副本的 MCP 握手自检。
- 验证：临时干净 `CODEX_HOME`、仅 Node 在 PATH、移除 Codex 运行时环境变量的模拟环境安装成功；真实用户配置也升级挂载为 0.2.1。

### 4.8 普通 VS Code 终端查找加固（2026-12-26，0.2.2）

- 追加现场：标准用户 VS Code 终端访问 `%LOCALAPPDATA%\Microsoft\WindowsApps` 得到 access denied，且不一定继承 `CODEX_APP_RUNTIME_CLI_PATH`；0.2.1 对 `Program Files\WindowsApps` 的目录枚举也依赖额外权限，因此仍可能报查找失败。
- 0.2.2 在扫描前优先读取已有 `$CODEX_HOME\config.toml` 中保存的 `CODEX_BIN`；新机无旧配置时，通过 Windows PowerShell `Get-AppxPackage -Name OpenAI.Codex` 查询安装位置，并从运行中的 Codex 进程读取可执行路径，不要求枚举受保护目录。
- 每个候选都必须实际执行 `--version`；全部失败时错误输出最近候选及“不存在/无权限/退出码”等原因，不再只给笼统查找失败。
- 验证：模拟新机（临时干净 CODEX_HOME、PATH 仅 Node、移除 Codex 环境变量、无旧配置）可通过 Appx 注册发现并安装 0.2.2；真实用户配置也重新回读挂载成功。

### 4.9 中书草稿与短多选批红卡（2026-12-26，0.3.0）

- 问题反馈：中书询问卡携带约 2200 字草稿正文与骨架清单，在 TUI 下过长难读；原单选“同意/否决”也不符合“拒绝应附理由、可多选”的要求。
- 流程调整只限中书：`court_draft_greenfield` 运行中书后返回 `draft_message` 与 `next_action`，不弹卡；总 agent 必须先把完整草稿发到正常对话区，再调用 `court_review_zhongshu`。若拒绝，中书按理由修订并把新草稿返回，仍先展示再批红。批准后直接调用原门下/尚书实现，后者未改。
- 新短卡只含标题、版本短 SHA、两句操作说明及三个字段：`同意`、`拒绝理由`、`拒绝`。前两项选择用独立布尔模拟多选，因为当前 Codex TUI 把数组型 multi-select 降级/无法渲染。
- 决策规则由 `classifyZhongshuReview` 单测覆盖：只同意→approve；只拒绝+理由→reject；只拒绝无理由→invalid；同意+拒绝+理由→reject 且 bothSelected=true；双选无理由→invalid；都不选→invalid。7/7 通过。
- 原生 TUI 烟测 `greenfield-delivery/zhongshu-flow-smoke`：中书产出 `02-arch.md` 与 7 个骨架路径；总 agent 在工具返回后把 `draft_message` 完整写入对话区才调用批红工具；界面只显示短卡和字段，没有长草稿。双选且无理由被服务端退回、同一版本重新询问，状态未推进；Esc 取消返回 `zhongshu_review_cancelled` 且保持 `zhongshu_gate`。
- 该烟测刻意停在待批状态，没有跑门下/尚书，也未产生最终绿地交付；完整下游沿用 0.2.0 真实交付已验证代码。

### 4.10 尚书候选报告与短验收卡（2026-12-26，0.4.0）

- 问题反馈：尚书验收卡把最终文件清单和验证证据节选直接塞入 form message，证据较多时再次顶满 TUI。
- `finishAfterZhongshuApproval` 的门下逐条审完全保持；尚书 worker、批准清单、证据门不变。变化只在 `shangshu_gate` 前后：施工完成后不再调用长 `askDecision` 卡，而是返回 `phase=shangshu_acceptance_ready` 与 `acceptance_message`。
- `acceptance_message` 是正常对话区 Markdown：包含尚书 worker 的实现/验证摘要、最终文件清单和完整 `shangshu_impl-compile.txt`，不再截成 1600 字，也不放进 MCP form message。工具结果 `next_action` 要求总 agent 发完报告再调用 `court_review_shangshu`。
- `court_review_shangshu` 短卡只显示标题、短 SHA、操作提示和 `同意/拒绝理由/拒绝` 字段，复用 `classifyGateReview`。批准才调用原 `deliverGreenfield`；拒绝带理由会走原尚书 `reject → shangshu_impl` 迭代，完成后返回修订候选报告供总 agent 再展示。取消保持 `shangshu_gate`，不交付。
- 安装器注册与自检已升级 0.4.0，工具清单四个；中书 7 条布尔审批组合单测同时覆盖尚书，因为两者使用同一分类器。未重跑一次完整 13 分钟绿地模型链，尚书施工与交付核心沿用首次真实运行验证。

### 4.11 长 MCP 调用前端进度（2026-12-26，0.4.1）

- 现场：Desktop 中 MCP 在后台运行尚书/门下 worker，前端仍显示工具调用前的旧旁白，外观接近空闲。核对 `.sansheng/state.json` 为 `shangshu_impl`、进度日志已启动尚书 worker，证明不是结束而是长 MCP 调用等待子进程。
- 根因之一：server 的 stage/worker 进度只写 stderr 和本地日志，没有使用 MCP 协议向前端发任何通知。
- 修复：`tools/call` 读取 `_meta.progressToken`，server 发 `notifications/progress`（递增 progress + 可读 message）。阶段启动/产物入账/状态切换映射为中文阶段提示。
- worker 侧解析 `codex exec --json`：模型回合开始/完成、agent_message commentary 转成简短进度；没有事件时每 15 秒发“worker 正在运行，已持续 N 秒”心跳。stderr/日志保留作为兜底。
- 验证：手工 MCP 客户端带 progress token 调用工具，stdout 实际收到 `notifications/progress`，随后正常收到工具结果；未进行 Desktop 长任务目视复验，需下一次真实运行确认前端具体呈现样式。

### 4.12 人工决定快速返回（2026-12-26，0.5.0）

- 新现场证据：用户点同意后 `.sansheng/journal.jsonl` 已有 human approve seq16，state 已到 `menxia_review`，门下 worker 也已启动；说明同意没有丢失。但总 agent 未收到工具返回，因为旧 `court_review_zhongshu` 在同一调用内继续同步跑门下/尚书；数分钟后前端像空转，对话被终止时嵌套 codex 子进程甚至仍存活。
- 结论：0.4.1 progress 心跳只能改善可见性，不能消除单次调用过长；人工 review 调用不能夹带下游长施工。
- 0.5.0 调用链：`court_draft_greenfield`（中书施工）→ `court_review_zhongshu`（短决定，立即返回 `zhongshu_approved`）→ `court_run_menxia`（门下 worker + 原逐条短卡，返回 `menxia_approved`）→ `court_run_shangshu`（尚书施工，返回 `shangshu_acceptance_ready`）→ `court_review_shangshu`（短决定）。批准即时交付/返回；拒绝仅落账并返回 `shangshu_revision_requested`，由总 agent 带 feedback 调 `court_run_shangshu` 重做。
- 门下逐条审 worker/prompt/verdict 未改，尚书 worker/证据/交付规则未改；只拆调用边界。
- 验证：用停在 `zhongshu_gate` 的真实烟测项目以 `{agree:true,reject:false}` 调 `reviewZhongshu`，8 ms 返回 `phase=zhongshu_approved`、下一工具 `court_run_menxia`，没有启动任何下游 worker；安装器 0.5.0 自检列出六个工具。旧长调用若已在后台残留，需结束旧进程后开新 Codex 会话加载新版。

### 4.13 门下按 P0～P2 全面枚举风险（2026-12-26，0.5.1）

- 旧提示词软要求至少 1 条、最多 3 条，容易诱导模型恰好报 3 条或压掉后续风险；schema 本来只强制非空，并未写死 3。
- 新提示词取消数量上限，要求按 P0～P2 全面列举所有有依据的风险点；P0→blocker、P1→major、P2→minor。title 或 claim 应能看出 P 等级。
- 反灌水约束保留：每条必须有 claim/evidence/accept，不得臆造等级、不得为凑数写无依据问题；仍不把中书故意留薄的函数体本身误报为缺陷，除非破坏接口或可编译性。
- 仅调整 `promptFor('menxia_review')`；逐条卡、四态裁决、尚书和校验 schema 不变。版本升至 0.5.1 并重装。

---

## 5. 历史归档

### 5.1 归档索引（新 → 旧）

| 文件 | 内容 | 当前用途 |
|---|---|---|
| `develop_log.md` | 本整理稿：现行规格、待办、决策、实施记录 | 当前开发事实入口 |
| `sansheng-court/README.codex.md` | Codex 0.4.0 安装、职责、产物、批红/验收字段与边界 | 运行说明 |
| `greenfield-delivery/linestats/.sansheng/` | 首次真实绿地交付的完整 Court 证据 | 验收样例 |
| `codex-poc/REPORT.md` | 早期 MCP elicitation 与推理可见性 POC | 技术验证史料，不是当前安装入口 |
| `docs/archive/README-eac-v0.1.md` | 迁移前 README 原文 59 KB | 旧 EAC 架构与规则存档 |
| `readme_body.md` | 更早的架构正文 | EAC 设计史料 |
| `agent_development.md` | EAC 施工单与长设计稿 | 历史开发依据；其“执行清单”不再约束 Codex 版 |

### 5.2 旧 EAC 设计为何被适配替换

旧版把状态机、WAL、工作副本、门禁、预算的长期原则与 EAC 特定 API 写在同一份说明中。Codex 迁移后：

- **保留**：`machine.ts`、`journal.ts`、`workspace.ts`、`verify.ts` 的纯逻辑与核心断言；只信人、版本绑定、一卡一事、残余风险路由、机器工时口径和公开审计边界。
- **替换**：Cordis 插件入口、`ctx.agents` 阶段执行、preset/工具限制、`ctx.userQuestions` 话筒和 `agent/status` 计时由 Codex MCP、`codex exec` worker、elicitation 与安装器取代。
- **尚未恢复**：旧文档中的完整恢复、预算熔断、多进程单写和全路径 UI 回归，不因架构迁移完成而自动成立。

原始设计全文以归档文件为准；本日志只保存现行结论、决策关系与可核对状态。

> 0.6.0 更新：上述“仅绿地、已有项目待实施、插件不 commit”的描述是 0.5.1 历史状态。现行实现已增加 `court_draft_existing`、白名单 Git 快照、已有项目候选副本、`court_review_shangshu` 确定落盘、`court_confirm_acceptance` 最终验收，以及成功后本地 commit 与 `.sansheng/<commit前7位>/` 改动留档；不执行 push。现行细节以 `sansheng-court/README.codex.md` 和 `agent_development.md` 为准。

> 0.6.1 更新：尚书施工改为 MCP 后台作业。`court_run_shangshu` 只启动并立即返回 `phase=shangshu_running` / `job_id`；`court_poll_shangshu` 轮询进度并在完成后返回 `acceptance_message`。worker 默认不再有 10 分钟硬截止，同一项目运行中重复启动会复用作业，失败落账为 `shangshu_failed`。

> 0.6.1 留档收敛：最终验收只把 sansheng-coding 运行时独有记录移入 `.sansheng/<commit前7位>/`（manifest、卷宗、WAL、决策、证据、日志与内容寻址快照）；仓库文件由 Git 追踪，不再复制完整工作区或 `before/`、`after/`。留档成功后删除 `.sansheng` 中已归档记录与派生工作副本，仅保留留档目录；留档失败时记录留在原位，重试只补留档与清理。
