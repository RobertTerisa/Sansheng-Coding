# 三省coding维护agent说明

你是Sansheng-Coding的维护agent和开发agent，当用户提出不使用sansheng-coding的skill进行修改时你应该做以下行为：
 1. 阅读README.md明确项目用途
 2. 阅读develop_log.md明确项目的迭代情况。阅读readme_body.md明确项目的架构信息。
 3. 开发用户的需求
 4. 完成开发后运行以下测试。
   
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
node sansheng-court/test/codex-shangshu-job.test.mjs

# 已交付绿地样例（在仓库根目录）
$repo = (Get-Location).Path
$env:PYTHONPATH = "$repo\greenfield-delivery\linestats\src"
python -B -m unittest discover -s "$repo\greenfield-delivery\linestats\tests" -v
```

核心测试期望结果：88/88；多选卡语义 7/7。集成测试用假 worker 驱动完整控制器并在测试临时仓库中验证真实 Git commit、运行时记录留档与 `.sansheng` 清理，不提交 Sansheng-Coding 自己的工作区。

## 文档与源码索引

- [develop_log.md](develop_log.md)：历史规格、关键决策、真实实施记录与归档索引；其中 0.5.1 的“仅绿地”描述是历史状态。
- [sansheng-court/README.codex.md](sansheng-court/README.codex.md)：Codex 0.6.1 运行细节和文件布局。
- [sansheng-court/codex/server.mjs](sansheng-court/codex/server.mjs)：MCP 工具入口。
- [sansheng-court/codex/controller.mjs](sansheng-court/codex/controller.mjs)：绿地与已有项目共用的三省控制器。
- [sansheng-court/install.mjs](sansheng-court/install.mjs)：安装、挂载与自检程序。
- [greenfield-delivery/linestats/.sansheng](greenfield-delivery/linestats/.sansheng)：真实交付的 WAL、决策、证据与回执。
- [codex-poc/REPORT.md](codex-poc/REPORT.md)：早期 MCP 表单与推理可见性验证报告。
- [docs/archive/README-eac-v0.1.md](docs/archive/README-eac-v0.1.md)：迁移前 EAC 版 README 原文；历史资料，不是当前安装指南。

## 后续方向

人工 amend、rebase、squash、reset 后不会自动改写既有留档；后续可以增加多对多历史关联和绕过 Court 的维护差异视图。任何后续操作都不应擅自 push。

更完整的规则、实现状态和未完成项见 [develop_log.md](develop_log.md)。
