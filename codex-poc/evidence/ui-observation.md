# Native Codex form observed

客户端：Codex `0.180.0-alpha.5.1`，原生 TUI，DeepSeek-Flash high。

模型先调用 `sansheng_court.court_begin`，落盘 `02-arch.md` 并进入
`zhongshu_gate`。随后模型调用 `sansheng_court.court_ask`，Codex 原生
question pane 显示：

```text
Field 1/2 (1 required unanswered)
Server: sansheng_court

三省批红卡 · 中书省方案 @ 13646ca

请审批：复用原状态机与 WAL，由 MCP elicitation 表单承载人工批红，
只有人的表单答案能推进状态。

裁决只由这张卡上的人输入产生；模型无权点击同意。

批红决定
› 1. 同意，进入门下省
  2. 否决并补充理由
```

选择第 1 项后，界面进入第 2 个可选文本字段“否决理由”。留空提交后，
Codex 将真实 `result.action = accept` 返回给 MCP server。模型收到的回执为：

```json
{
  "accepted": true,
  "action": "accept",
  "human_content": {"decision": "同意，进入门下省"},
  "transitioned": {"from": "zhongshu_gate", "to": "menxia_review"},
  "journal_seq": 4,
  "state_persisted_before_return": true
}
```

这是 Codex 原生 MCP form elicitation，不是网页、终端普通文本提问或由模型
伪造的答案。该次运行首次调用新 MCP server 时还出现了 Codex 自身的工具授权
层；选择 Always allow 后，业务表单正常显示。

本次没有宣称已在当前 Desktop 会话里直接点到弹窗：该会话的工具目录在注册
server 之前已固定，回合中不刷新。原生表单由同一安装的 Codex 新会话验证。
