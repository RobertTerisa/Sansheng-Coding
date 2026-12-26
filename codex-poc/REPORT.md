# Sansheng-Coding 迁移到 Codex：验证报告

日期：2026-12-26。验证对象：本机 Codex `0.180.0-alpha.5.1`。

## 结论

**核心控制面可以迁移，而且已经实跑；原有三阶段执行面不能原样搬过来。**

这里的“可以”有明确边界：

1. **纯状态机、WAL、快照/replay 可以复用。** 证明服务直接 import 了原仓库的
   `sansheng-court/src/machine.ts` 与 `journal.ts`，没有改这两个文件。它用原
   `transition()` 计算状态，用原 `appendLine()`、`loadState()`、
   `writeStateAtomic()` 落盘和回放。
2. **人工门禁能迁到 Codex。** Codex 原生支持 MCP form elicitation。真实 Codex
   客户端弹出了带标题、说明、二选一决定和文本理由字段的表单；人提交“同意”后，
   server 才收到 `accept`，随后原状态机把 `zhongshu_gate` 推到
   `menxia_review`，返回前已写入 WAL 和 `state.json`。
3. **“看模型思考”在原生 TUI 可行，但“稳定拿到完整原始思维链”不可行。**
   Codex TUI 会在 Working 区域实时显示模型的推理/进度文字。本次另外跑了一道
   两步折扣题，界面显示了过程，最终答对 118 元，原生会话记录里出现 1 条
   `response_item/reasoning`，usage 报 81 个 reasoning tokens。与之对照，
   `codex exec --json --reasoning-summary detailed` 两次都只输出最终答案和
   `reasoning_output_tokens` 计数，stdout 没有任何 reasoning 文本事件。
4. **原项目把阶段 agent、门禁、计时绑在 DeepSeek Harness/EAC 的 Cordis API
   上，这部分需要写 Codex 适配层。** `ctx.agents.create()`、
   `agentPresets.mount()`、`tools.restrict()`、`agent.followup()`、
   `whenIdle()`、`ctx.userQuestions.ask()` 都不是 Codex 插件 API。不能把原
   `index.ts/stage.ts/gate.ts/budget.ts` 当 Codex 插件直接加载。

## 仓库原貌与基线

三份文档的关系：`README.md` 是当前交付说明；`readme_body.md` 是较早架构正文；
`agent_development.md` 是施工单和长设计稿。文档中的“执行清单/不要改”等是给原项目
开发 agent 的说明，不是本次用户要求；本次只把它们当设计证据。

原实现确实是 Host 侧 Cordis 插件：

- `machine.ts` 是零依赖纯 reducer，决定谁能推进状态；
- `journal.ts` 以 append+fsync 的 JSONL 为唯一真相，`state.json` 是物化视图；
- `stage.ts` 依赖 `ctx.agents.create` / preset / `tools.restrict` / `followup` /
  `whenIdle`，属于 EAC 执行适配器；
- `gate.ts` 依赖 `ctx.userQuestions.ask` 和专门的 root “话筒 agent”；
- `budget.ts` 依赖 EAC `agent/status` 生命周期；
- `workspace.ts` 用 Node 文件系统保存工作副本、快照和交付差异，较容易携带；
  `verify.ts` 是纯 schema/证据检查，也容易携带。

原仓库已有 `court-run` 的真实记录停在一个旧 EAC 故障现场：最后一次
`gate_broken/MIC_CREATE_FAILED`，原因是门禁 session 已存在，最终 `halted`。
所以文档的 v0.1 理想流程不能当作本次实测结果；也不能把旧记录当成 Codex 结果。

基线测试 `node sansheng-court/test/all.mjs` 在受限 sandbox 下曾因临时目录的
`git init` 锁失败而得到 68/72；在完整权限下重跑得到 **72/72，通过**。这是环境
权限差异，不是本次代码改动。

## 弹窗问答卡：实际链路

证明服务位于 `codex-poc/mcp_court.mjs`，注册名 `sansheng_court`，只暴露三个工具：
`court_begin`、`court_ask`、`court_status`。它使用的是 MCP 标准
`elicitation/create`，由 server 向 Codex client 发请求并等待结构化结果。

真实运行如下：

1. Codex 模型调用 `court_begin`，把模型提案落为 `02-arch.md`，计算完整 64 位
   SHA-256，写 WAL seq 1–3，进入 `zhongshu_gate`。
2. 模型调用 `court_ask`，传入同一个完整 SHA。server 核对当前阶段和 SHA 后，发出
   `elicitation/create`。客户端握手明确声明支持 `elicitation.form`。
3. Codex 原生 question pane 显示“ 三省批红卡 · 中书省方案 @ 13646ca ”、
   `批红决定`、两个选项与可选 `否决理由` 文本字段。
4. 人在第一项选择“同意，进入门下省”，进入第二个可选文本字段并留空提交。
   Codex 将 `{action:"accept", content:{decision:"同意，进入门下省"}}` 返回给 server。
5. server 把这个答案送进原 `transition(state, {kind:'approve', gate:'zhongshu', sha})`。
   原状态机接受后，server 追加 actor=`human`、op=`approve` 的 WAL seq 4，原子写
   `state.json`，最后才向模型返回工具结果。
6. 模型收到回执，并在界面总结 `zhongshu_gate → menxia_review`、日志序号 4。

关键证据：

- `evidence/elicitation-wire.jsonl`：server→client 的表单请求和 client→server 的
  真实 `accept` 响应；
- `court/journal.jsonl`：seq 1–4 连续，最后一条是人工 approve；
- `court/state.json`：`stage = menxia_review`，artifact SHA 与 journal 一致；
- `evidence/gate-receipt.json`：`accepted=true`、`journal_seq=4`、
  `state_persisted_before_return=true`；
- `evidence/ui-observation.md`：原生 question pane 的可见内容记录；
- `evidence/mcp-handshake.jsonl`：Codex 客户端版本与 `elicitation:{form,url}` 能力。

另用独立 mock client 跑了可重复测试 `node codex-poc/test_gate.mjs`：结果为
`MCP gate loop: PASS`，同样得到 `idle → zhongshu_gate → menxia_review`、
WAL seq 1–4、最后事件为 human approve。mock 测试使用临时目录并在结束时清理，
没有污染上面的真实回执。

### 门禁语义能保留多少

- **能保留“人才能推进”**：模型调用 `court_ask` 只能打开问题，不能填答案；
  `accept + content` 由 Codex client 从人机表单返回。模型自己编造工具参数不等于
  表单答案。server 还校验阶段与完整 SHA，过期/错版本会被拒。
- **能保留“取消不推进”**：`decline/cancel` 分支在原代码里映射为
  `gate_cancelled`，原状态机保持阶段与 pending 不变。本次真 UI 只走了 accept；
  取消分支由代码路径覆盖，未宣称做过真 UI 取消回归。
- **不能完整保留原来的宿主主动权**：MCP elicitation 必须挂在一个进行中的工具
  调用里。Codex 没有给这个外部 server 原来 EAC 插件那种“阶段一完成就由宿主
  主动弹卡”的生命周期接口。因此现在是模型按提示调用 `court_ask`。模型可以拖延
  或不调用，导致流程停住；但它仍不能替人同意。
- **原门禁隔离需要重新设计**：EAC 里阶段 agent 没有 `tool-ask-user`，由独立话筒
  持有问题。MCP server 若要生产化，应让干活阶段看不到 `court_ask`，由独立协调
  会话或外部 controller 调它。仅靠提示词要求模型叫工具，不等价于工具隔离。
- **表单能力有限**：本次原生 TUI 能把 enum 画成选择项、把 string 画成文本字段；
  条件必填（否决才要理由）由 server 收到后验，不是原生联动校验。
- **多一层工具授权 UX**：新 MCP server 第一次调用时，Codex TUI 先询问是否允许
  运行该工具；选过 Always allow 后才只见业务表单。Desktop 的外观和授权策略可能
  不同，本次没有把 TUI 的像素级表现冒充 Desktop 截图。

## 模型思考可见性：实际结果与边界

独立小闭环使用 Codex 原生 TUI，DeepSeek-Flash high，提示只有一道两步折扣题。
Working 区域先出现灰色过程文字并逐步更新，随后正常输出“原价 160 → 八折 128 →
满减 118”，最终答案是 **118 元**。原生 rollout 统计到 1 条 reasoning 记录，
退出 usage 报 81 个 reasoning tokens。前一个真实弹窗任务中，同一 UI 也显示了
简短的规划进度，rollout 统计到 4 条 reasoning 记录。

这证明的是：**Codex 原生界面可以让人实时看到模型的推理/进度文字**，这已经是一个
可用的小闭环：提问 → 实时过程 → 最终答案 → 原生会话记录。

但不是所有出口都给了“思维链”：

- 两次 `codex exec --json --reasoning-summary detailed` 只有 `thread.started`、
  `turn.started`、最终 `agent_message`、`turn.completed`；没有 reasoning item。
  usage 仍报告 15/19 个 reasoning tokens，说明内部产生了推理用量，只是该 JSONL
  出口没有把文字暴露出来。
- TUI 显示的是产品/模型愿意呈现的推理进度，不能把它当成稳定、完整、可审计的
  原始思维链 API。原始内部推理不应成为业务状态机的输入、授权依据或审计承诺。
- 若三省流水线需要长期保存“为什么这样决定”，更稳的产品设计是让阶段 agent 输出
  一份**公开决策摘要**（普通应答字段或 artifact，例如选型理由、证据、未决风险），
  再与工具调用、产物 SHA、人工批红一起入账。Codex 原生 Working 区可提供过程感；
  审计应依赖公开理由和可验证产物。

结构化但刻意不含原文的证据在 `evidence/reasoning-evidence.json`。没有把模型内部
推理原文复制进本报告。

## 生产迁移还需要改什么

把本次 POC 看成“概念验证 + 真实门禁闭环”，还不是可用全套三省插件：

1. **保留控制面。** 原 `machine.ts`、`journal.ts` 可继续做权威；`verify.ts` 可做
   交付门。再加进程级单写者/锁或独立 local daemon：Codex 可能为不同客户端各起一个
   MCP 进程，原插件“单进程单队列”不会自动成立。本 POC 的顺序调用没有并发写保护。
2. **重写阶段执行器。** 可让独立 Codex 会话/`codex exec`/app-server 或某种 subagent
   承担中书、门下、尚书；每次只给阶段所需工作副本和工具，产物回收、验 schema、
   哈希、入 WAL。原 `stage.ts` 的 EAC 方法不能直接用。
3. **重写门禁适配器。** `Gate` 的 UI 调用可换成 MCP elicitation；但要让一个独立
   协调者拥有提问时机，阶段 worker 不应拿到 `court_ask`。需要验证每个 worker 的
   Codex 工具/沙箱配置能否做到这种隔离。
4. **重写计时。** 不再监听 EAC `agent/status`；应消费 Codex app-server 的 turn/item
   生命周期或由外层 worker wrapper 计时，再落原 machine 的 `active_ms`。token 可从
   turn completed usage 记账，但本次未实现。
5. **重做崩溃恢复。** WAL replay 已复用；未决 MCP elicitation 的 promise 在 server
   断开时会丢，生产版需要在重启后识别 pending 并允许人重新调用 `court_ask` 开同一
   SHA 的卡。不能把工具进程崩溃当成同意或拒绝。
6. **保留人工兜底。** Codex MCP elicitation 不可用、工具调用被拒或客户端不渲染时，
   仍需原设计那种带版本的显式人工命令入口；不能靠模型猜到答案。

一句话判断：**“只信人、不信模型”的核心可以迁；迁过去后，Codex/MCP 代替的是
Cordis 的宿主与 UI 接缝，原状态机和账本仍是根。完整三省流水线的难点从“EAC 卡片
能否弹出”变成“Codex 多会话如何隔离阶段工具、主动调度和并发单写”。**

## 复现与环境改动

- 可重复协议测试：`node D:\Sansheng-Coding\codex-poc\test_gate.mjs`。
- 真实回执已保存在 `codex-poc/court/` 与 `codex-poc/evidence/`；重跑真实卡需要先
  归档或清空证明 court 才回到 idle。
- 已通过 `codex mcp add sansheng_court ...` 在本机用户 Codex 配置注册该本地 POC；
  新开的 Codex 会话可见它。清除注册用 `codex mcp remove sansheng_court`。
- 原仓库已有未提交改动全部未由本次代改；新增内容仅在 `codex-poc/`。
