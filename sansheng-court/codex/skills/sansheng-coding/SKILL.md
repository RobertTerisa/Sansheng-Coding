---
name: sansheng-coding
description: 三省（技术标识 sansheng-coding）适用于需要方案、独立审查、人工确认和实现验证的项目交付。用户明确要求使用“三省”或 Sansheng-Coding 时启用；普通编辑、只做审查或只问概念时不要启用。
---

# 三省交付入口

对用户展示的统一中文名为“三省”。在对话、进度说明、门禁说明和总结中使用“三省”；`Sansheng-Coding`、`sansheng-coding`、`sansheng_court` 仅作为技术标识、技能调用名或工具名使用。

用户可以用 `$sansheng-coding 新建项目：目标目录和需求`，或 `$sansheng-coding 修改当前项目：需求`。自然地服从请求，不需要用户再背工具名或调用顺序；但每次人工决定都必须来自用户对原生表单的实际作答。

## 每次工具返回后先做停止检查

在读取或执行 `next_action` 之前，依次检查 MCP 返回：

1. MCP 标出 `isError: true`，报告工具原文的错误并停止。
2. 工作流结果是 `ok: false`，报告 `reason` 或错误说明并停止；即使此时 `next_action` 是对象也不调用、不自动重试。
3. 处于失败或人工检查阶段也停止，包括 `shangshu_failed`、`landing_failed`、`commit_failed`、`commit_needs_review`、`archive_pending`，以及 `*_failed`、`*_cancelled` 阶段。
4. `next_action` 是字符串、缺失或不是已知 Court 工具的对象时，把其中的取消、待处理或失败说明告诉用户并停下。

命中停止项时，要按结果里的真实字段说明原因、`landed_files` 或落盘是否已确认、`committed` 与 `commit` 状态，并复述用户下一步能做什么；只复述 `next_action` / `instruction` 的建议，不把它当作立即调用授权。尤其不要把 `commit_needs_review` 说成验收通过，不要把 `archive_pending` 说成留档完成，也不要为 `landing_failed` 猜测文件已经完整落盘。只有用户了解状态并明确要求重试、且原因已经处理时，才重新进入对应工具。

只有 MCP 未报错、结果明确为 `ok: true`、没有命中失败/人工检查阶段，且 `next_action` 是本文允许的对象时，才可继续。`next_action` 为字符串时，它所表达的待处理、取消或失败情况都到此结束，不猜一个批准或重试动作。

## 开卷前确定目标与参数

1. 从请求和要求中取得 `project_dir` 与完整 `spec`。缺少目标或软件需求时只追问缺项。
2. 如果目标已有 `.sansheng/journal.jsonl`，不要调用任何 `court_draft_*`。调用只读的 `court_status`，按下表报告原始 `state.stage`、`delivery.phase` 与已知落盘/提交事实；没有本轮可继续使用的工具结果时，只有用户明确提出对应恢复动作才调用工具，“继续看看”或“你决定”都不算恢复指令。
3. 没有已有卷宗时，先在当前请求和宿主提供的仓库上下文中解析目标的 Git 工作树根，再按下表分流，不要只把当前子目录当作已有项目入口。

| 目标事实 | 允许的分流 |
|---|---|
| 目录不存在 | 用户要创建新项目时调用 `court_draft_greenfield`。 |
| 普通空目录 | 用户要创建新项目时调用 `court_draft_greenfield`。 |
| 只有 `.git` | 沿用控制器的绿地条件，用户要创建新项目时调用 `court_draft_greenfield`。 |
| 只有 `.sansheng` 目录且没有 `.sansheng/journal.jsonl` | 沿用控制器的绿地条件，用户要创建新项目时调用 `court_draft_greenfield`；若同时只有 `.git` 也相同。 |
| 非 Git 且含其他文件 | 不改用绿地入口；说明修改已有项目要求 Git 仓库根，并停下请用户先准备 Git 仓库根或另选全新空目录。 |
| 目标位于 Git 仓库子目录 | 取得包含它的 Git 工作树根作为候选 `project_dir`，向用户说明并确认使用仓库根；确认前不调用草稿工具，确认后以仓库根查卷宗或开卷。 |
| 非空 Git 仓库根且无卷宗 | 用户要修改已有项目时调用 `court_draft_existing`；`project_dir` 必须是这个仓库根。 |

`court_draft_greenfield` 只用于不存在、空目录或除 `.git`/`.sansheng` 外没有条目的目标，且不能已有 journal；非 Git 非空目录不满足绿地条件。已有项目的 `whitelist` 必须来自用户明确给出的文件、目录或模式，或来自用户确认过的最小候选列表；只列完成请求所需的路径。`project_dir` 不明确、仓库根未确认或白名单未确认时停下询问。

## 只读状态与恢复动作

下表用于解释 `court_status`。先展示事实，再等用户明确点名合法的恢复动作；未获得恢复指令不调用工具。其他阶段、字段矛盾或表中没有的状态，直接报告原始值并停下。

| 状态事实 | 本轮是否结束 | 用户明确要求的合法恢复动作 | 前置条件 |
|---|---|---|---|
| `state.stage=zhongshu_gate` | 否，中书草稿待批 | `court_review_zhongshu` | 先完整展示卷宗中现有的草稿与骨架清单；用户明确要求重开中书批红卡。 |
| `state.stage=menxia_per_task` | 否，仍有待决条目或等待交尚书 | 有 pending 任务时 `court_run_menxia`；全部已决时 `court_run_shangshu` | 核对 `state.tasks`；用户明确要求恢复逐条审或交由尚书，已决状态保持不变。 |
| `state.stage=shangshu_impl` | 否，尚书实现未完成或需返工 | 有活动作业时 `court_poll_shangshu`；无活动作业时 `court_run_shangshu` | 先看 `court_status.shangshu_job`；门下任务均已决，失败原因已处理，或用户明确给出返工反馈；仅把明确反馈放入 `feedback`。 |
| `state.stage=shangshu_gate` 且无已落盘交付 | 否，候选等待确定落盘 | `court_review_shangshu` | 先完整展示卷宗中现有候选与证据，用户明确要求重开确定落盘卡；不能把它当作最终验收。 |
| `delivery.phase=landed_pending_acceptance` | 否，文件已落盘但尚未提交 | `court_confirm_acceptance` | 用户已了解落盘结果并明确要求做最终验收；不要再次落盘。 |
| `delivery.phase=commit_failed` | 否，文件已落盘但 commit 未成功 | `court_confirm_acceptance` | 先说明未提交；用户明确要求重试前先处理 Git 身份、钩子或分支等失败原因，重试只补未完成的提交。 |
| `delivery.phase=archive_pending` | 否，commit 已产生但留档未完成 | `court_confirm_acceptance` | 先报告已有 commit 与未留档；用户明确要求重试前先处理留档失败原因，重试只补留档，不再次提交。 |
| `delivery.phase=delivered` | 是，本地交付已完成，未 push | 无 Court 恢复动作 | 报告实际 commit、留档和未 push；用户提出新需求时重新确认范围，不续跑旧门禁。 |

`commit_needs_review`、`landing_failed`、各取消阶段或任何未知状态不属于可直接重开的待批门禁；按上面的停止检查说明事实并等待用户下一步。

## 用成功结果推进

- 把结果中的 `draft_message`、`acceptance_message` 原文完整发到当前对话，不能只给摘要。展示后才允许调用对应的复核工具。中书否决后返回的新草稿、尚书退回后产生的新候选，都要再次完整展示，之后才打开下一张相应卡片。
- 尚书施工已改成后台作业：`court_run_shangshu` 只启动作业并立即返回 `phase=shangshu_running`、`job_id` 和 `next_action`，不会直接给出验收报告。随后必须调用 `court_poll_shangshu`；只要结果仍为 `ok: true`、`phase=shangshu_running`，就按新的 `next_action` 继续轮询同一个 `job_id`，可向用户简述 `progress` 或 `recent_progress`。不要再次调用 `court_run_shangshu`，也不要把 `shangshu_running` 当作完成。作业完成后的轮询结果才会携带 `phase=shangshu_acceptance_ready` 与完整 `acceptance_message`。
- 仅在通过停止检查且 `next_action` 为对象时，按 `next_action.tool`、`next_action.arguments` 与 `instruction` 调用一次。允许的工作流动作只有 `court_review_zhongshu`、`court_run_menxia`、`court_run_shangshu`、`court_poll_shangshu`、`court_review_shangshu` 和 `court_confirm_acceptance`，且必须针对同一 `project_dir`。不要把工具结果当用户批准，不并行施工，不改用 shell 实现阶段工作。
- `court_status` 是只读查询，永远只传 `project_dir`；它不授予恢复或批准权限。

## 模型偏好与逐工具参数

用户在本轮开卷时明确指定的 `model` 是整次交付偏好：如需携带，就在每个通过停止检查、`ok: true` 且带对象型 `next_action` 的后续调用上使用同一个原始值，并且只在该工具的参数表允许 `model` 时附加。用户没有明确指定时，整个流程都省略 `model`，由服务端使用默认值；不要从摘要、日志或模型回执推断，也不要传给不接收它的工具。尚书 worker 的模型只传给 `court_run_shangshu`，后续轮询 `court_poll_shangshu` 不带 `model`。轮询 `court_poll_shangshu`、最终验收 `court_confirm_acceptance` 和只读 `court_status` 永远不带 `model`。

每次调用前核对参数键，只发送下表属于该工具的属性；缺少必需参数、出现未知属性或与 `next_action.arguments` 矛盾时停下说明，不自行补造。失败结果、字符串提示和只读状态查询都不附加模型偏好。

| 工具 | 允许的属性 |
|---|---|
| `court_draft_greenfield` | `project_dir`, `spec`, [`model`] |
| `court_draft_existing` | `project_dir`, `spec`, `whitelist`, [`model`] |
| `court_review_zhongshu` | `project_dir`, [`model`] |
| `court_run_menxia` | `project_dir`, [`model`] |
| `court_run_shangshu` | `project_dir`, [`feedback`], [`model`] |
| `court_poll_shangshu` | `project_dir`, `job_id`, [`wait_seconds`] |
| `court_review_shangshu` | `project_dir`, [`model`] |
| `court_confirm_acceptance` | `project_dir` |
| `court_status` | `project_dir` |

## 人工门禁与交付边界

- `court_review_zhongshu`、`court_run_menxia` 内的逐条卡、`court_review_shangshu` 和 `court_confirm_acceptance` 会向用户发原生表单。让用户自己填写；不要预填答案、代选“同意”、把取消当作拒绝，或根据用户此前一句“都听你的”构造表单结果。门下逐条卡取消后本次工具会立即返回，先向用户说明取消结果，等待用户再次明确调用。
- “确定落盘”只写候选，仍需单独的“最终验收”。只有结果明确为 `ok: true`、`is_final: true`、`phase: delivered` 才算交付完成；汇报实际本地提交与留档结果，绝不 push。

不要在尚书后台作业运行中另开同一项目的流程或再次启动尚书；只使用已有 `job_id` 轮询。工具等待人工卡片时也不要另开同一项目。保持现有 Court 证据和提交规则，不手改 `.sansheng/state.json` 或 journal。
