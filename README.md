# Sansheng-Coding

Sansheng-Coding 是一个面向 Codex 的人类在环代码交付插件。它把一次代码交付拆成三省职责：**中书省**提设计决策并搭出可执行骨架，**门下省**同时审决策和代码并列出问题，**人**逐条决定哪些意见要处理，**尚书省**再补全实现和验证证据。只有人最终验收通过后，宿主才把文件交付到项目目录。

当前发布的是 **Codex 绿地版 0.5.0**：已能从空目录创建一个项目并完成真实交付。修改已有仓库和与 Git 历史持续对照属于后续两步，尚未实现。

> 设计原则：模型可以起草、审阅和实现，但不能替人推进门禁、批准验收或决定哪些风险由人承担。

## 三省怎么分工

| 角色 | 负责 | 产物 |
|---|---|---|
| 中书省 | 读需求，确定设计决策，给出目录、接口和最小入口；只要求骨架，不要求写完业务 | `02-arch.md`、`05-impl/` 骨架 |
| 门下省 | 同时检查决策和骨架，运行轻量验证，提出带证据和验收命令的问题；不补全实现 | `03-redteam.md`、`04-todo.json` |
| 人 | 先批中书；再逐条决定照改、驳回、接受风险或质询；最后验收实现 | WAL 中的人工事件、`DECISIONS.md` |
| 尚书省 | 只处理批准清单，完成代码、测试、README 和验证证据 | 最终 `05-impl/`、`evidence/` |
| 宿主控制器 | 校验状态和 SHA，等待真人表单，最终验收通过后复制交付物 | `.sansheng/` 卷宗和交付回执 |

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

安装器会先自动查找可运行的 Codex CLI，复制运行文件到 `$CODEX_HOME\sansheng-court-codex`，再直接安全更新 `$CODEX_HOME\config.toml` 挂载名为 `sansheng_court` 的 MCP server，并把找到的 Codex 绝对路径传给 worker。最后它会启动**安装后的副本**做握手和工具清单自检。

```powershell
codex mcp get sansheng_court
```

输出应指向安装目录中的 `codex/server.mjs`，并显示 `tool_timeout_sec: 1800`。安装器会在自检回执中列出两个工具；修改源码后需要再次运行安装器，直接编辑安装目录不会回写仓库。

如果 Codex 安装在非标准位置且自动查找失败，可显式指定：

```powershell
$env:SANSHENG_CODEX_BIN='D:\path\to\codex.exe'
node sansheng-court/install.mjs
```

### 2. 在新开的 Codex 会话里调用

注册后要新开一个 Codex 会话，工具清单才会刷新。首次调用 MCP 时 Codex 会询问是否允许运行该工具；授权后才会进入业务表单。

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

`project_dir` 必须是尚不存在或为空的目录。控制器拒绝覆盖已有项目，这是当前第一步的边界。

### 3. 你会经历哪些卡片

一次绿地流程会按顺序完成：

1. Codex 调用 `court_draft_greenfield`，中书生成决策与骨架后先返回给总 agent；
2. **总 agent 把完整 `draft_message` 发到对话区**，不把长草稿塞进询问卡片；
3. 总 agent 再调用 `court_review_zhongshu`，出现短批红卡。同意与拒绝是两个可独立选择的布尔项：可只选同意、只选拒绝，或同时选择；同时选择按拒绝处理。拒绝必须写理由，理由为空或两项都未选不会提交状态；
4. 人批准后才启动门下；若拒绝，中书按理由重出草稿，总 agent 再把修订稿发到对话区，再次打开短卡；
5. `court_review_zhongshu` 只处理人工决定并**立即返回**：批准落账为 `zhongshu_approved`，不会在该工具里继续跑门下、尚书。总 agent 再调用长任务 `court_run_menxia`；
6. `court_run_menxia` 跑门下 worker，并保持原逐条短裁决卡，全部决完后立即返回 `menxia_approved`，不在同一调用中启动尚书；
7. 总 agent 调用 `court_run_shangshu`，尚书按批准清单实现并运行测试后停在 `shangshu_gate`，返回实现摘要、文件清单和完整验证证据 `acceptance_message`；总 agent 先把报告发到对话区；
8. 总 agent 调用 `court_review_shangshu`，短验收卡规则与中书相同并立即返回：批准直接交付；拒绝只落账退回，不在验收工具里继续重做。若拒绝，总 agent 带修改指令调用 `court_run_shangshu` 重做并再次展示候选报告。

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
| 尚书短卡复用同意/拒绝多选与拒绝带修改指令 | 支持；同一分类器 7 条语义测试通过 |
| 从空目录启动并交付绿地项目 | 支持；已实跑 |
| 中书只交决策和可编译/可解析骨架 | 支持；当前成本边界 |
| 门下审决策与代码、人三路逐条裁决 | 支持；照改、驳回、接受风险已实跑 |
| 尚书补全实现、测试和 `EXIT_CODE=0` 证据 | 支持；已实跑 |
| 最终批准后由宿主确定性复制文件并输出哈希回执 | 支持；已实跑 |
| 状态机、WAL、回放、SHA 守卫 | 支持；核心 72 条断言通过 |
| 质询后门下重评 | 控制器与核心状态机已实现；真实 Codex 表单回归待补 |
| 修改已有项目并安全落地差异 | **未实现**，属于第二步 |
| 持续维护并与 Git 提交历史对照 | **未实现**，属于第三步 |
| 取消、崩溃、重载后继续未完成绿地 run | 尚未完整支持 |
| 机器工时、token 预算与自动熔断 | 核心口径保留；Codex 运行时尚未接入计量 |
| 多 Codex 客户端并发写同一 run | 尚未实现跨进程单写锁 |

### 当前限制

- 只允许绿地。已有非空目录或已有 `.sansheng` 记录会拒绝启动。
- 阶段 worker 在外层 MCP 进程中运行，当前无法再获得 Windows 嵌套沙箱。系统用独立工作目录和登记产物白名单限制进入 Court 的内容，最终还要人工验收；这不等于 OS 级写隔离。
- 阶段 worker 默认不联网、不安装第三方依赖。项目需要的工具链应预先存在于环境；是否支持应由规格和测试证据明确。
- 插件不自动 `git init`、commit、推送或部署。交付后是否纳入 Git 由人决定。
- Codex 界面展示的模型过程不是稳定审计接口。长期追溯依据是公开决策、代码、测试证据、人工决定与交付哈希，而不是原始内部思维链。

## 验证

```powershell
# 原状态机 / WAL / 工作副本 / 验收门
node sansheng-court/test/all.mjs

# 重新安装并自检挂载副本
node sansheng-court/install.mjs

# 已交付绿地样例（在仓库根目录）
$repo = (Get-Location).Path
$env:PYTHONPATH = "$repo\greenfield-delivery\linestats\src"
python -B -m unittest discover -s "$repo\greenfield-delivery\linestats\tests" -v
```

核心测试期望结果：72/72。真实绿地样例独立测试期望结果：29/29；交付回执中的 15 个文件 SHA-256 与项目文件一致。

## 文档与源码索引

- [develop_log.md](develop_log.md)：现行权威规格、当前待办、关键决策、真实实施记录与历史归档索引。
- [sansheng-court/README.codex.md](sansheng-court/README.codex.md)：Codex 0.5.0 运行细节和文件布局。
- [sansheng-court/codex/server.mjs](sansheng-court/codex/server.mjs)：MCP 工具入口。
- [sansheng-court/codex/controller.mjs](sansheng-court/codex/controller.mjs)：绿地三省控制器。
- [sansheng-court/install.mjs](sansheng-court/install.mjs)：安装、挂载与自检程序。
- [greenfield-delivery/linestats/.sansheng](greenfield-delivery/linestats/.sansheng)：真实交付的 WAL、决策、证据与回执。
- [codex-poc/REPORT.md](codex-poc/REPORT.md)：早期 MCP 表单与推理可见性验证报告。
- [docs/archive/README-eac-v0.1.md](docs/archive/README-eac-v0.1.md)：迁移前 EAC 版 README 原文；历史资料，不是当前安装指南。

## 后续路线

1. **已有项目修改**：基于真实仓库快照让三省工作；尚书交相对基线的差异，人批准后宿主备份并确定性落地，目标变化则批准过期。
2. **持续维护与 Git 对照**：每次 Court 交付回指目标提交，能列出未提交、绕过 Court 或落盘后被人工改动的变化；保留人工决定与提交历史的区别。

更完整的规则、实现状态和未完成项见 [develop_log.md](develop_log.md)。
