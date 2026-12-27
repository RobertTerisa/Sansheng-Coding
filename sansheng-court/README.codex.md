# Sansheng-Coding for Codex（0.6.0）

`package.json` 的入口是 `codex/server.mjs`。安装器把 Codex 运行时复制到 `$CODEX_HOME\sansheng-court-codex`；旧 EAC/Cordis 文件只留作迁移对照。

## Codex 技能安装与生命周期

首次安装或升级都在仓库根目录运行：

```powershell
node sansheng-court/install.mjs
```

安装器除复制运行时和挂载 MCP 外，还把发布文件 `codex/skills/sansheng-coding/SKILL.md` 逐字节安装到 `$CODEX_HOME\skills\sansheng-coding\SKILL.md`，并在同目录写 `.sansheng-managed.json` 标记。安装回执仍位于 `$CODEX_HOME\sansheng-court-codex\install-receipt.json`，新增的 `skill.path`、`skill.marker`、`skill.sha256` 分别记录技能路径、所有者标记路径和发布内容 SHA-256；`install-manifest.json` 也列出同一技能源文件及哈希。重装后要新开 Codex 会话，技能和 MCP 工具列表才会重新发现。

在会话里使用显式技能入口：

```text
$sansheng-coding 新建项目：在 D:\work\demo 创建一个……
$sansheng-coding 修改当前项目：为现有模块增加……
```

技能会先展示中书草稿，再打开批红卡；已有项目没有明确文件范围时先请用户确认仓库根与最小白名单；门下逐条卡取消会立即返回，等待用户再次明确调用；最终仍要分别确认落盘和最终验收。

安装器只更新带 `managed_by: sansheng-court-codex` 标记的受管技能目录。若 `$CODEX_HOME\skills\sansheng-coding` 已存在但没有标记，安装器会以非零状态拒绝覆盖同名技能，并且在删除旧运行目录、写清单、配置或回执之前就停止；用户自己的技能和旧安装均保持不变。请自行改名或移走该同名技能后重跑安装器，不要伪造所有者标记。没有独立卸载命令；只移除技能入口时，手工删除 `$CODEX_HOME\skills\sansheng-coding` 并在新会话确认它不再出现。

发布前还需在真实 Codex 宿主做一次人工烟测，假 worker 测试不能替代宿主是否加载并遵循技能：

1. 重装后新开会话，只输入 `$sansheng-coding 新建项目：…`，确认不报工具名也能入门；完整草稿先出现在对话区，之后才出现中书批红卡；验收报告先展示，落盘与最终验收是两张卡，最后一卡批准后也不 push。
2. 对一个 Git 仓库的子目录输入 `$sansheng-coding 修改当前项目：…` 且暂不提供白名单，确认助手先请用户确认仓库根与最小白名单，确认前不开卷。
3. 在 `court_run_menxia` 的逐条卡点取消，确认工具返回取消并停下说明；再次明确调用后可继续剩余 pending 条目。
4. 模拟一次 `landing_failed` 或 `commit_failed` 后确认助手只报告失败、已知落盘/提交状态和下一步，不自动执行对象型 `next_action`。

## 三种运行方式

### 绿地项目

`court_draft_greenfield(project_dir, spec)` 仍只接受不存在、普通空目录或除 `.git`/`.sansheng` 外没有条目且没有 `.sansheng/journal.jsonl` 的目录。中书输出 `02-arch.md` 与 `05-impl/` 骨架；尚书完成后，`05-impl/` 的内容按项目根路径落盘，不额外生成一层 `src/`。项目自己采用 `src/` 布局时保留作者写出的真实路径。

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
3. commit 成功后，宿主读取新 commit 的完整对象 ID，用前 7 位在 `.sansheng/` 下创建 `<七位>/`。其中 `snapshot/` 是提交完成时整个项目文件夹的完整副本：已跟踪和未跟踪文件、被忽略文件、用户尚未提交的工作区内容、`.git/` 以及 `.sansheng/` 中除旧存档外的运行文件都按磁盘内容复制；空目录与符号链接也保留，链接不会被解引用。直接位于 `.sansheng/` 下、名字由 7–64 位十六进制哈希组成且为目录的旧存档整体跳过，`.archive-*` 暂存目录同样跳过，因此新快照不会递归包含任何旧存档或自身。
4. `<七位>/manifest.json` 的 `schema_version` 为 `2`：`changes` 仍记录本次 commit 相对父提交的交付差异，`snapshot.files` 记录快照内每个普通文件的相对路径、SHA-256 与字节数，符号链接记录链接目标，另含 `included_count`、`regular_file_count` 与 `included_bytes`。不再生成只含差异文件的 `before/`、`after/`。
5. 到此结束，**不执行 `git push`**。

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
│   └── <commit前7位>/             # 完整工作区留档：manifest.json + snapshot/
└── 用户项目文件...
```

## 边界

- worker 仍由外层 MCP 进程启动 `codex exec`，因为 Windows 嵌套沙箱限制而使用无内层沙箱模式。控制器用独立工作副本和白名单限制进入 Court 的内容，不等价于 OS 级只读沙箱。
- 既有项目快照只支持 Git 可清点的普通文件；符号链接、子模块及超限文件会记录为跳过。
- 留档快照按磁盘内容复制普通文件，符号链接按链接本身保留而不解引用；`.git/`、忽略项和未跟踪项也在快照内。Git LFS 指针与子模块条目按工作区现有文件原样保存，不额外展开或拉取。直接位于卷宗目录下的哈希命名旧存档与 `.archive-*` 暂存目录不进入快照。
- 提交前不执行 push、部署或远程操作。提交后用户若 amend、rebase、reset 或删除分支，旧 commit 可能离开当前 `git log`；留档清单保存完整 commit、父提交和交付时分支。

## 验证

```powershell
node sansheng-court/test/all.mjs                 # 核心 + 单据/交付 + 全流程假 worker 回归
node sansheng-court/test/codex-review.test.mjs  # 原生多选卡语义
node sansheng-court/test/codex-menxia-cancel.test.mjs
node sansheng-court/test/codex-skill.test.mjs
node sansheng-court/test/codex-skill-contract.test.mjs
node sansheng-court/install.mjs                 # 需要重装或更新 Codex 挂载时运行
```
