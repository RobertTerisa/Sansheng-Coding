# Sansheng-Coding for Codex（0.6.0）

`package.json` 的入口是 `codex/server.mjs`。安装器把 Codex 运行时复制到 `$CODEX_HOME\sansheng-court-codex`；旧 EAC/Cordis 文件只留作迁移对照。

## 三种运行方式

### 绿地项目

`court_draft_greenfield(project_dir, spec)` 仍只接受不存在或只含 `.sansheng` 的目录。中书输出 `02-arch.md` 与 `05-impl/` 骨架；尚书完成后，`05-impl/` 的内容按项目根路径落盘，不额外生成一层 `src/`。项目自己采用 `src/` 布局时保留作者写出的真实路径。

### 已有项目

`court_draft_existing(project_dir, spec, whitelist)` 允许非空 Git 项目，`project_dir` 必须是仓库根目录；不需要原有空目录门禁。流程是：

1. Git 清点工作区文件，白名单决定哪些文件可见；被 Git 追踪不等于自动可见。
2. 白名单命中的当前工作区内容冻结到 `.sansheng/project-snapshots/<id>/repo/`，清单说明收录和跳过原因。
3. 中书对着快照写 `02-arch.md` 改动方案与 `05-impl/` 拟改部分骨架，不重写整个项目。
4. 门下对同一份快照审查方案与骨架，输出风险和可验收清单。
5. 尚书收到同一基线副本 `repo/` 和可写副本 `worktree/`，只处理批准任务并运行测试；候选保存在 `.sansheng/candidates/`，不直接修改用户项目。

白名单是默认拒绝。显式写文件、目录或 `**`/`*`/`?` 通配；流程目录、越界路径和符号链接不进入快照。

## 两次交付确认

尚书完成后先展示 `acceptance_message`。宿主不再在第一次批准时直接提交 Git：

1. `court_review_shangshu` 打开 **确定落盘** 卡。同意只把候选直接覆盖、添加或删除到项目工作区，不暂存、不提交。拒绝或取消不改工作区。
2. `court_confirm_acceptance` 打开 **最终验收** 卡。同意才在当前本地分支创建一次 commit；拒绝不提交，已落盘文件保留，可让尚书继续返工。
3. commit 成功后，宿主读取新 commit 的完整对象 ID，用前 7 位在 `.sansheng/` 下创建 `<七位>/`，保存 `manifest.json`、`before/` 与 `after/`，其中内容是这次 commit 相对父提交的实际改动。
4. 到此结束，**不执行 `git push`**。

已有项目只提交本次交付路径，用户原有的其他暂存内容不会被夹带，其他未暂存改动保留。目标文件开工前已有未提交编辑、或返工时用户改过已落盘文件，会停止并报告冲突。

绿地最终验收时如果目录还不是 Git 仓库，会初始化本地仓库并默认分支为 `main` 后创建首个 commit。Git 用户身份、钩子或签名配置导致失败时，commit 阶段会停在 `commit_failed`，文件保持已落盘状态；修复后重试只做未完成步骤。commit 已成功而留档失败时停在 `archive_pending`，只补留档，不重复提交。

## MCP 工具顺序

```text
court_draft_greenfield 或 court_draft_existing
  → court_review_zhongshu
  → court_run_menxia
  → court_run_shangshu
  → court_review_shangshu       # 确定落盘，不 commit
  → court_confirm_acceptance    # 最终验收，commit + 留档，不 push
```

`court_status(project_dir)` 从 WAL 回放状态，并返回 `mode` 和 `delivery` 当前阶段。每次 MCP 调用都会重建控制器，因此不能在内存里假设上一次卡片的状态；交付状态持久化在 `.sansheng/delivery.json`。

## 运行数据

```text
<project>/
├── .sansheng/
│   ├── 01-spec.md · 02-arch.md · 03-redteam.md · 04-todo.json
│   ├── 05-impl/                  # 绿地最终候选快照
│   ├── evidence/                 # 测试/检查证据
│   ├── project-snapshots/        # 已有项目冻结基线与白名单清单
│   ├── candidates/               # 已有项目尚书候选副本
│   ├── run-config.json           # 模式、快照和最近候选路径
│   ├── delivery.json             # 两次确认与提交/留档进度
│   ├── journal.jsonl · state.json
│   ├── logs/ · snapshots/
│   └── <commit前7位>/             # 成功交付后的 Git 改动留档
└── 用户项目文件...
```

## 边界

- worker 仍由外层 MCP 进程启动 `codex exec`，因为 Windows 嵌套沙箱限制而使用无内层沙箱模式。控制器用独立工作副本和白名单限制进入 Court 的内容，不等价于 OS 级只读沙箱。
- 既有项目快照只支持 Git 可清点的普通文件；符号链接、子模块及超限文件会记录为跳过。
- 留档处理文本和普通二进制 blob，不把子模块、符号链接或 Git LFS 指针当成展开内容。
- 提交前不执行 push、部署或远程操作。提交后用户若 amend、rebase、reset 或删除分支，旧 commit 可能离开当前 `git log`；留档清单保存完整 commit、父提交和交付时分支。

## 验证

```powershell
node sansheng-court/test/all.mjs                 # 核心 + 单据/交付 + 全流程假 worker 回归
node sansheng-court/test/codex-review.test.mjs  # 原生多选卡语义
node sansheng-court/install.mjs                 # 需要重装或更新 Codex 挂载时运行
```
