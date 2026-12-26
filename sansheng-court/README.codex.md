# Sansheng-Coding for Codex（绿地版 0.5.1）

`package.json` 的入口已改为 `codex/server.mjs`。旧 EAC/Cordis 文件仍留在源码树作迁移对照，但安装器和 Codex 运行时都不加载它们。

## 三省职责

- **中书省**：读需求，输出 `02-arch.md` 决策和 `05-impl/` 可解析骨架；允许薄函数体，不要求完成业务实现。
- **门下省**：同时读决策与骨架，运行轻量检查，输出 `03-redteam.md` 和结构化 `04-todo.json`，不改最终代码。
- **人**：用 Codex 原生表单批准中书，再对门下每条意见选择照改、驳回、接受风险或质询。
- **尚书省**：只接收人工过滤后的清单，完成实现、测试、README 和 `evidence/shangshu_impl-compile.txt`。
- **宿主控制器**：只有最终验收表单返回 `accept` 后，才把 `05-impl/` 内容复制到全新项目根目录。

## 安装与挂载

在仓库根目录运行：

```powershell
node sansheng-court/install.mjs
```

安装器会：

1. 从显式环境变量、旧配置中的 `CODEX_BIN`、PATH、常见目录、Windows Appx 注册信息、运行中 Codex 进程和 Codex Desktop 安装包中查找可运行的 Codex CLI；
2. 将运行时复制到 `$CODEX_HOME\sansheng-court-codex`；
3. 直接写入 `$CODEX_HOME\config.toml` 注册安装副本（先备份旧配置并清理旧版同名段），无需 VS Code 终端 PATH 中存在 `codex`；
4. 将工具超时设为 1800 秒，并把发现的 Codex CLI 绝对路径写入 MCP 的 `CODEX_BIN` 环境变量；
5. 用 Codex CLI 回读配置确认注册成功，再启动安装副本做 MCP `initialize` / `tools/list` 自检，写 `install-receipt.json` 与 `install-manifest.json`。

在**新开的 Codex 会话**里，工具清单应出现 `court_draft_greenfield`、`court_review_zhongshu`、`court_run_menxia`、`court_run_shangshu`、`court_review_shangshu` 和 `court_status`。首次调用 MCP 时 Codex 会先询问工具授权；选 Always allow 后，才进入三省业务表单。

## 使用

```json
{
  "project_dir": "D:\\new-empty-project",
  "spec": "用 Python 标准库从零创建……"
}
```

先调用 `court_draft_greenfield`。目标必须是新目录或空目录；控制器拒绝覆盖已有项目，这是第一步的边界。该工具只跑中书并返回 `draft_message`。总 agent 必须先把 `draft_message` 完整发到当前对话区，再调用 `court_review_zhongshu` 打开短批红卡。

中书批红使用三个原生字段：`同意`、`拒绝`、`拒绝理由`。前两项是两个独立的布尔选择，因此可以同时选；当前 TUI 用 True/False 显示。同时选同意和拒绝按拒绝处理；拒绝时理由为空或两项都未选，服务端会拒绝提交并在短卡内提示，不推进状态。批准只落账并立即返回 `zhongshu_approved`，总 agent 随后单独调用 `court_run_menxia`；拒绝则中书按理由生成修订草稿并再次返回给总 agent 展示。

门下全部裁决后，`court_run_menxia` 返回 `menxia_approved`，总 agent 单独调用 `court_run_shangshu`。尚书候选报告返回后先展示，再用 `court_review_shangshu` 做短验收。批准直接交付；拒绝仅落账并返回 `shangshu_revision_requested`，总 agent 带修改指令调用 `court_run_shangshu` 重做。人工决定调用不再夹带长施工，避免“已经点同意但总 agent 几分钟收不到结果”的假空转。

门下裁决全部结束后，尚书完成实现、测试和 `evidence/shangshu_impl-compile.txt`，状态停在 `shangshu_gate`。控制器返回 `acceptance_message`，其中包含实现摘要、最终交付文件清单和完整验证证据。总 agent 必须先把 `acceptance_message` 发到当前对话区，再调用 `court_review_shangshu` 打开短验收卡。该卡复用同一组同意/拒绝/理由规则；拒绝会带着人的修改指令重新运行尚书，并把修订后的候选报告再次返回展示；只有批准后才执行宿主交付。

### 后台进度反馈

长工具调用接收 Codex 提供的 MCP progress token，并发送标准 `notifications/progress`。外层阶段状态和 worker 的 commentary、回合完成事件会转成简短进度；worker 无输出时每 15 秒发一次持续秒数心跳。进度同时继续写本地 stderr/日志，方便前端未渲染时核对。

交付后项目结构为：

```text
project_dir/
├── pyproject.toml / README.md / src / tests ...   # 仅最终验收后交付
└── .sansheng/
    ├── 01-spec.md  02-arch.md  03-redteam.md  04-todo.json
    ├── 05-impl/     # 尚书最终交付快照
    ├── evidence/    # 编译/测试证据、交付哈希回执
    ├── logs/        # 外层 worker 日志与进度（安装版运行时）
    ├── snapshots/   # WAL 内容寻址快照
    ├── journal.jsonl state.json DECISIONS.md
    └── DELIVERY-<run>.md
```

`court_status(project_dir)` 从 journal 重新回放，不信任内存状态。

门下审阅提示词要求从 P0～P2 全面列举有证据的风险点，不设数量上限；映射为 `P0→blocker`、`P1→major`、`P2→minor`。每条仍必须包含 claim、evidence 和可验收条件，不能无依据凑数。

## 当前边界

- 只实现第一步：从零创建。修改已有项目、Git 历史对照尚未实现。
- 阶段 worker 由外层 MCP 进程启动 `codex exec`。外层 Codex 不能再为嵌套 worker 提供 Windows 沙箱，因此 worker 进程使用无内层沙箱模式；控制器用独立工作目录和登记产物清单限制进入 Court 的内容，最终仍须人工验收。该隔离不等价于 OS 级写沙箱。
- 阶段脚本的产物收集规则仍是最终边界：即使 worker 写了别的文件，不在 `STAGE_IO.outputs` 内的内容不会进入 Court 或交付。
- 质询路径已写入控制器，但本次真实绿地验收覆盖的是照改、驳回带理由、接受风险带理由三条人工路径。
- 这是 MCP 工具发起的长调用；用户取消工具或客户端退出时恢复流程仍需下一步加固。
