# court-* preset（agent-plane 组合）

三个阶段的 agent 各自挂一个 preset。**preset 是一个目录**（§6.1）：
`preset.yml` 给人读（name/description/order），`agent.cordis.yml` 是机读的插件行列表。

## 安装

harness 在 `$DSH_HOME/.agent-presets/<id>/` 发现用户 preset（`includeUserRoot` 默认 true）。
本机 `DSH_HOME` 未设置 → `~/.dsh`：

```bash
cp -r presets/court-zhongshu presets/court-menxia presets/court-shangshu ~/.dsh/.agent-presets/
```

装完用 `ctx.agentPresets.list()` 应能看到 3 个 id，且 `broken` 为空。

## 每个 preset 里有什么

| preset | 挂的工具行 | 对应 `Config.allow`（§5.4 / §6.2） |
|---|---|---|
| `court-zhongshu` | persona · tool-fs · tool-str-replace-editor · tool-fs-search | read · write · edit · str_replace_editor · glob |
| `court-menxia` | persona · tool-fs · tool-fs-search · shell | read · glob · bash |
| `court-shangshu` | persona · tool-fs · tool-str-replace-editor · tool-fs-search · shell | read · write · edit · str_replace_editor · glob · bash |

工具行只是"把工具注册进本 agent 的层"，**能不能用由 `Config.allow` 经 `restrict({allow})` 决定**
（白名单是精确集合：`tool-fs-search` 顺带注册的 `grep` 会被白名单剥掉）。

## 两个平台事实（实测）

1. **shell 行按平台二选一，注册的都是同一个名字 `bash`**：
   * linux/darwin → `@deepseek-ai/dsh-tool-bash`（走 bash-sandbox）
   * win32 → `./custom-bash.mjs`（走 `ctx.subprocess.spawn` 调 Git Bash；官方 bash 依赖
     linux-only 的 PTY/沙箱后端，在 Windows 上不可用）
   这样 §5.4 的自由名单在两个平台都成立，不需要改 `Config.allow`。
2. **`custom-bash.mjs` 是从部署自带 preset 里原样拷来的**（`anchored-standard/`），
   没有改动。preset 是自包含目录（官方 authoring 文档：复制 preset 会"carry everything
   the source directory holds"），所以拷进来是正规做法。

## 不许做的事

* **不放门禁提问工具**（dsh 的 ask-user 那一行）：阶段 agent 无权发起门禁（§6.1 / §0-4）。
* 不放 `tool-subagent*`：阶段 agent 一律不用 subagent（§0-3）。
