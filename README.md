# Sansheng-Coding

Sansheng-Coding 是一个面向 Codex 的人类在环代码交付插件。它把一次代码交付拆成三省职责：**中书省**提设计决策或改动方案并搭出程序骨架，**门下省**审查决策与代码并列出问题，**人**逐条决定哪些意见要处理，**尚书省**再补全实现和验证证据。人先确认落盘，再单独确认最终验收；只有最终验收通过后才在当前本地分支创建 commit 并留档。

当前发布的是 **Codex 0.6.0**：支持从空目录创建项目和修改已有 Git 项目。已有项目由显式白名单冻结基线，三省基于同一快照工作；最终验收只做本地 commit 和留档，不执行 push。

> 设计原则：模型可以起草、审阅和实现，但不能替人推进门禁、批准验收或决定哪些风险由人承担。

## 三省怎么分工

| 角色 | 负责 | 产物 |
|---|---|---|
| 中书省 | 绿地时确定设计；已有项目时对着白名单快照写改动方案和拟改部分的程序骨架；不要求写完业务 | `02-arch.md`、`05-impl/` 骨架 |
| 门下省 | 对着同一决策/骨架或项目快照审查，运行轻量验证，提出带证据和验收命令的问题；不补全实现 | `03-redteam.md`、`04-todo.json` |
| 人 | 先批中书；再逐条决定照改、驳回、接受风险或质询；最后验收实现 | WAL 中的人工事件、`DECISIONS.md` |
| 尚书省 | 只处理批准清单；绿地候选在 `05-impl/`，已有项目在独立 `worktree/` 中修改和测试 | 最终 `05-impl/` 或候选副本、`evidence/` |
| 宿主控制器 | 第一次确认只落盘，第二次最终验收才 commit、按哈希保存完整快照留档，绝不 push | `.sansheng/` 卷宗、`delivery.json`、Git 留档 |

门下每条意见必须由人单独裁决。被驳回的意见不进入尚书；人接受的风险会带着残余风险标记进入尚书，并在交付记录中保留。

## 如何开始

### 环境要求

- 已安装并能正常使用 Codex（桌面应用或 CLI）；当前实测版本为 `0.180.0-alpha.5.1`。无需额外把 `codex` 配进 VS Code 终端 PATH。
- Node.js 24（源码直接导入 `.ts` 模块，安装器运行 `.mjs`）。
- Windows PowerShell 已实跑；其他系统尚未验证。
- 让 Codex worker 生成项目时，需要对应语言的运行时；已验收样例使用 Python 3 标准库。

### 1. 安装并挂载

在仓库根目录运行：

```powershell
node sansheng-court/install.mjs
```

安装器会先自动查找可运行的 Codex CLI，复制运行文件到 `$CODEX_HOME\sansheng-court-codex`，再直接安全更新 `$CODEX_HOME\config.toml` 挂载名为 `sansheng_court` 的 MCP server，并把找到的 Codex 绝对路径传给 worker。它同时把发布技能逐字节安装到 `$CODEX_HOME\skills\sansheng-coding\SKILL.md`，并在同目录写入 `.sansheng-managed.json` 所有者标记。最后安装器会启动**安装后的副本**做握手和工具清单自检。

```powershell
codex mcp get sansheng_court
```

输出应指向安装目录中的 `codex/server.mjs`，并显示 `tool_timeout_sec: 1800`。安装回执位于 `$CODEX_HOME\sansheng-court-codex\install-receipt.json`，会列出八个工具，并用 `skill.path`、`skill.marker`、`skill.sha256` 记录技能路径、标记路径和发布文件哈希；`install-manifest.json` 也包含同一技能文件及 SHA-256。修改源码后需要再次运行安装器，直接编辑安装目录不会回写仓库。

安装器只更新带本程序所有者标记的受管技能。若同名目录没有标记，安装器会以非零状态拒绝覆盖同名技能，并在删除旧运行目录、写清单、配置或回执之前停止，用户技能和旧安装保持不变。请自行改名或移走同名技能后重装，不要伪造标记。没有独立卸载命令；只移除技能入口时，手工删除 `$CODEX_HOME\skills\sansheng-coding` 并新开会话确认。重装或升级技能后必须新开 Codex 会话；不重装仍可直接调用原有 MCP 工具。

如果 Codex 安装在非标准位置且自动查找失败，可显式指定：

```powershell
$env:SANSHENG_CODEX_BIN='D:\path\to\codex.exe'
node sansheng-court/install.mjs
```

### 2. 在新开的 Codex 会话里用技能调用

重装或升级后要新开一个 Codex 会话，技能与工具清单才会刷新。首次调用 MCP 时 Codex 会询问是否允许运行该工具；授权后才会进入业务表单。推荐直接显式提及技能：

```text
$sansheng-coding 新建项目：在 D:\work\demo 创建一个读取 UTF-8 文本并统计行数的命令行工具，写清运行方式与测试。
$sansheng-coding 修改当前项目：为现有解析器增加空输入处理，保留现有调用方兼容。
```

技能会按工具返回的结构化 `next_action` 推进，但 MCP 报错、`ok: false`、失败或需人工检查的阶段都会停下报告，不自动执行对象型动作。用户明确指定 `model` 时它作为整次交付偏好沿用，只有工具 schema 接受 `model` 才发送；`court_confirm_acceptance` 与 `court_status` 只接收 `project_dir`。

也可以继续直接点名工具：

可以直接对 Codex 说：

```text
请用 sansheng_court 的绿地流程创建项目：先调用 court_draft_greenfield，
project_dir 用 D:\work\my-new-project，
spec 用：在这里写清目标、语言、运行方式、输入输出、错误行为和测试要求。
拿到草稿后先把 draft_message 完整发到对话区给我看，再调用 court_review_zhongshu。
```

第一步 `court_draft_greenfield` 的参数是：

```json
{
  "project_dir": "D:\\work\\my-new-project",
  "spec": "从零创建一个……"
}
```

`project_dir` 在绿地工具中必须尚不存在，或是普通空目录、仅含 `.git`/`.sansheng` 且没有 journal 的目录。修改已有项目改用 `court_draft_existing`，入口必须是 Git 仓库根：若目标在仓库子目录，助手先请用户确认使用仓库根；非 Git 非空目录要求先准备 Git 仓库根或另选空目录。`whitelist` 必须来自用户明确给出或确认的最小范围；它只冻结白名单内的普通文件，未列入的已追踪文件仍不可见。

发布前要在真实 Codex 宿主中手工烟测：新开 session 只发一句 `$sansheng-coding 新建项目：…`，确认完整草稿先于批红卡展示，最终落盘与最终验收仍是两张卡且不 push；对仓库子目录只发 `$sansheng-coding 修改当前项目：…` 且不给白名单，确认先取得仓库根与白名单确认；在门下逐条卡取消，确认助手收到取消后停下并在再次明确调用后恢复。这些宿主步骤与自动回归都要留下结果。

### 3. 你会经历哪些卡片

一次绿地流程会按顺序完成：

1. Codex 调用 `court_draft_greenfield`，中书生成决策与骨架后先返回给总 agent；
2. **总 agent 把完整 `draft_message` 发到对话区**，不把长草稿塞进询问卡片；
3. 总 agent 再调用 `court_review_zhongshu`，出现短批红卡。同意与拒绝是两个可独立选择的布尔项：可只选同意、只选拒绝，或同时选择；同时选择按拒绝处理。拒绝必须写理由，理由为空或两项都未选不会提交状态；
4. 人批准后才启动门下；若拒绝，中书按理由重出草稿，总 agent 再把修订稿发到对话区，再次打开短卡；
5. `court_review_zhongshu` 只处理人工决定并**立即返回**：批准落账为 `zhongshu_approved`，不会在该工具里继续跑门下、尚书。总 agent 再调用长任务 `court_run_menxia`；
6. `court_run_menxia` 跑门下 worker，并保持原逐条短裁决卡，全部决完后立即返回 `menxia_approved`，不在同一调用中启动尚书；
7. 总 agent 调用 `court_run_shangshu`，尚书按批准清单实现并运行测试后停在 `shangshu_gate`，返回实现摘要、文件清单和完整验证证据 `acceptance_message`；总 agent 先把报告发到对话区；
8. 总 agent 调用 `court_review_shangshu` 打开**确定落盘**卡：同意只把候选写入工作区，不提交；拒绝或取消不改工作区并退回尚书。
9. 总 agent 再调用 `court_confirm_acceptance` 打开**最终验收**卡：同意才在当前本地分支创建只含本次交付改动的 commit，再以完整哈希前七位在 `.sansheng/` 留档。新目录中的 `snapshot/` 保存提交完成时整个项目文件夹（含 `.git/`、忽略项、未跟踪项和未提交改动），只跳过 `.sansheng/` 下已有的哈希命名旧存档与本次暂存目录；`manifest.json` 同时记录本次交付差异和快照内各文件的哈希。拒绝不提交，已落盘文件保留并可返工。整个流程不执行 push。

运行耗时取决于模型与项目大小。工具超时为 1800 秒；它仍可能需要数分钟，期间请等待原生表单出现。

0.4.1 起，MCP server 会向前端发送标准 `notifications/progress`：阶段启动、产物入账、worker 模型进度以及至少每 15 秒一次的运行心跳。若客户端显示 MCP tool progress，长时间施工期间也能看到后台仍在工作；是否以展开形式显示由 Codex Desktop 版本决定。

### 4. 查看交付和审计材料

最终项目文件在 `project_dir` 根目录；过程材料在：

```text
.sansheng/
├── 01-spec.md                 原始需求
├── 02-arch.md                 中书设计决策
├── 03-redteam.md              门下评审全文
├── 04-todo.json               人工过滤后的批准清单
├── 05-impl/                   尚书最终交付快照
├── evidence/                  编译/测试证据、delivery.json
├── logs/                      worker 与进度日志
├── snapshots/                 WAL 内容寻址快照
├── journal.jsonl              唯一账本，可回放状态
├── state.json                 可重建物化视图
├── DECISIONS.md               人工决定与最终交付
└── DELIVERY-<run-id>.md       本次交付清单与 SHA
```

可在 Codex 中调用 `court_status(project_dir)`，或直接用 Node 导入 `journal.ts` 回放。不要手改 `state.json` 来修状态；它应由 journal 重建。

仓库里保留了一次真实交付样例：[greenfield-delivery/linestats](greenfield-delivery/linestats)。该工具读取 UTF-8 文本并输出 `lines`、`nonempty`、`longest` 的 JSON；交付后独立复跑 29 个测试全部通过。

## 支持范围

| 能力 | 状态 |
|---|---|
| 在 Codex 中用原生表单完成人工门禁 | 支持；已实跑 |
| 中书草稿先由总 agent 发到对话区，再用短卡批红 | 支持；0.3.0 已烟测 |
| 中书短卡同意/拒绝多选、同时选按拒绝、拒绝必填理由 | 支持；7 条语义测试通过 |
| 尚书候选报告先由总 agent 发到对话区，再用短卡验收 | 支持；0.4.0 已安装自检 |
| Codex 显式技能入口与受管安装 | 支持；安装器发布 `$sansheng-coding`，同名用户技能不覆盖 |
| 尚书短卡复用同意/拒绝多选与拒绝带修改指令 | 支持；同一分类器 7 条语义测试通过 |
| 从空目录启动并交付绿地项目 | 支持；已实跑 |
| 中书只交决策和可编译/可解析骨架 | 支持；当前成本边界 |
| 门下审决策与代码、人三路逐条裁决 | 支持；照改、驳回、接受风险已实跑 |
| 尚书补全实现、测试和 `EXIT_CODE=0` 证据 | 支持；已实跑 |
| 已有项目按白名单冻结快照，三省共享同一基线 | 支持；集成测试已覆盖 |
| 确定落盘与最终验收分离，最终验收自动本地 commit 和哈希完整快照留档 | 支持；临时 Git 仓库真实提交验证，含连续交付不嵌套旧存档，无 push |
| 状态机、WAL、回放、SHA 守卫 | 支持；核心及流程回归 87 条断言通过 |
| 质询后门下重评 | 控制器与核心状态机已实现；真实 Codex 表单回归待补 |
| 修改已有项目并安全落地差异 | 支持新增、修改、删除；基线与返工冲突会拦下 |
| 每次成功交付与本分支单个 commit、留档目录对照 | 支持；amend/rebase/reset 等人工改写历史后不保证旧锚点仍在当前 log |
| 取消、崩溃、重载后继续未完成绿地 run | 尚未完整支持 |
| 机器工时、token 预算与自动熔断 | 核心口径保留；Codex 运行时尚未接入计量 |
| 多 Codex 客户端并发写同一 run | 尚未实现跨进程单写锁 |

### 当前限制

- 绿地工具仍只允许空目录；已有项目必须已有 Git 仓库并提供白名单。新建绿地项目在最终验收获准时若尚无仓库，会初始化默认 `main` 后提交首个 commit；Git 身份、钩子或签名失败时安全停在未完成阶段。
- 阶段 worker 在外层 MCP 进程中运行，当前无法再获得 Windows 嵌套沙箱。系统用独立工作目录和登记产物白名单限制进入 Court 的内容，最终还要人工验收；这不等于 OS 级写隔离。
- 阶段 worker 默认不联网、不安装第三方依赖。项目需要的工具链应预先存在于环境；是否支持应由规格和测试证据明确。
- 插件只在最终验收获准后本地 commit，不推送或部署。已有项目只提交本次交付路径，不夹带用户其他暂存内容。
- Codex 界面展示的模型过程不是稳定审计接口。长期追溯依据是公开决策、代码、测试证据、人工决定与交付哈希，而不是原始内部思维链。

## 验证

```powershell
# 原状态机 / WAL / 工作副本 / 验收门
node sansheng-court/test/all.mjs

# 重新安装并自检挂载副本
node sansheng-court/install.mjs

# 技能安装、取消返回与发布契约回归
node sansheng-court/test/codex-skill.test.mjs
node sansheng-court/test/codex-menxia-cancel.test.mjs
node sansheng-court/test/codex-skill-contract.test.mjs

# 已交付绿地样例（在仓库根目录）
$repo = (Get-Location).Path
$env:PYTHONPATH = "$repo\greenfield-delivery\linestats\src"
python -B -m unittest discover -s "$repo\greenfield-delivery\linestats\tests" -v
```

核心测试期望结果：87/87；多选卡语义 7/7。集成测试用假 worker 驱动完整控制器并在测试临时仓库中验证真实 Git commit/留档，不提交 Sansheng-Coding 自己的工作区。

## 文档与源码索引

- [develop_log.md](develop_log.md)：历史规格、关键决策、真实实施记录与归档索引；其中 0.5.1 的“仅绿地”描述是历史状态。
- [sansheng-court/README.codex.md](sansheng-court/README.codex.md)：Codex 0.6.0 运行细节和文件布局。
- [sansheng-court/codex/server.mjs](sansheng-court/codex/server.mjs)：MCP 工具入口。
- [sansheng-court/codex/controller.mjs](sansheng-court/codex/controller.mjs)：绿地与已有项目共用的三省控制器。
- [sansheng-court/install.mjs](sansheng-court/install.mjs)：安装、挂载与自检程序。
- [greenfield-delivery/linestats/.sansheng](greenfield-delivery/linestats/.sansheng)：真实交付的 WAL、决策、证据与回执。
- [codex-poc/REPORT.md](codex-poc/REPORT.md)：早期 MCP 表单与推理可见性验证报告。
- [docs/archive/README-eac-v0.1.md](docs/archive/README-eac-v0.1.md)：迁移前 EAC 版 README 原文；历史资料，不是当前安装指南。

## 后续方向

人工 amend、rebase、squash、reset 后不会自动改写既有留档；后续可以增加多对多历史关联和绕过 Court 的维护差异视图。任何后续操作都不应擅自 push。

更完整的规则、实现状态和未完成项见 [develop_log.md](develop_log.md)。
