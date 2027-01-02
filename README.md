# Sansheng-Coding

Sansheng-Coding 是一个基于Codex的，效仿唐朝**三省六部制**的人类在环代码交付插件。当你使用这个插件开发时你将经历以下阶段:
  1. 中书省:在这个阶段Agent将根据你的需求文档提出项目改动架构及其优缺点，你可以权衡让Agent重评或者通过决策进入下一阶段
  2. 门下省:在这个阶段Agent会针对上一轮中书省留下的架构文档进行红队评估(挑刺)，然后通过codex的卡片形式让你逐条决定。通过的条目将会进入下一阶段
  3. 尚书省:负责将前两个阶段形成的决策落地成为代码。最后验收通过会执行git commit 然后归档。**不执行push操作**

## 如何开始

### 环境要求

- Windows10/11
- 已安装并能正常使用 Codex（桌面应用或 CLI）；当前实测版本为 `0.180.0-alpha.5.1`。无需额外把 `codex` 配进 VS Code 终端 PATH。
- Node.js 24（源码直接导入 `.ts` 模块，安装器运行 `.mjs`）。
- 让 Codex worker 生成项目时，需要对应语言的运行时；已验收样例使用 Python 3 标准库。

### 1. 安装并挂载

在仓库根目录运行：

```powershell
node sansheng-court/install.mjs
```
安装器会自动查找codex并安装该MCP

使用以下命令检查是否安装成功

```powershell
codex mcp get sansheng_court
```

输出应指向安装目录中的 `codex/server.mjs`，并显示 `tool_timeout_sec: 1800`。安装回执位于 `$CODEX_HOME\sansheng-court-codex\install-receipt.json`，会列出九个工具，并用 `skill.path`、`skill.marker`、`skill.sha256` 记录技能路径、标记路径和发布文件哈希；`install-manifest.json` 也包含同一技能文件及 SHA-256。修改源码后需要再次运行安装器，直接编辑安装目录不会回写仓库。


如果 Codex 安装在非标准位置且自动查找失败，可显式指定：

```powershell
$env:SANSHENG_CODEX_BIN='D:\path\to\codex.exe'
node sansheng-court/install.mjs
```

### 2.如何使用

直接对 Codex 说：

```text
请用sansheng-coding实现如下的需求:......
```
其中需求可以写入聊天框也可以使用markdown文件表述。



## 三省怎么分工

| 角色 | 负责 | 产物 |
|---|---|---|
| 中书省 | 绿地时确定设计；已有项目时对着白名单快照写改动方案和拟改部分的程序骨架；不要求写完业务 | `02-arch.md`、`05-impl/` 骨架 |
| 门下省 | 对着同一决策/骨架或项目快照审查，运行轻量验证，提出带证据和验收命令的问题；不补全实现 | `03-redteam.md`、`04-todo.json` |
| 人 | 先批中书；再逐条决定照改、驳回、接受风险或质询；最后验收实现 | WAL 中的人工事件、`DECISIONS.md` |
| 尚书省 | 只处理批准清单；绿地候选在 `05-impl/`，已有项目在独立 `worktree/` 中修改和测试 | 最终 `05-impl/` 或候选副本、`evidence/` |
| 宿主控制器 | 第一次确认只落盘，第二次最终验收才 commit、按哈希留档运行时独有记录并清理 `.sansheng`，绝不 push | `.sansheng/` 卷宗、`delivery.json`、Git 留档 |

门下每条意见必须由人单独裁决。被驳回的意见不进入尚书；人接受的风险会带着残余风险标记进入尚书，并在交付记录中保留。



