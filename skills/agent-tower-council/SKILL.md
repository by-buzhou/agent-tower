---
name: agent-tower-council
description: >-
  召集多模型军师团同题原话盲评、混编并发、完赛点名与四段式裁决并归档至 .agent-tower/councils/。仅 <agent_tower_mode> 为 complex 且启用军师时应邀讨论或遇分歧按需会审；未接管、passthrough 或 direct 免读。
---

# AgentTower · 军师团会审 SOP

## 1. 门禁与阵容

- 遇 `passthrough / direct`、`project_disabled / host_passthrough / host_direct_only` 或 `PreToolUse` 拦截则主会话独立分析，禁重试或绕道委派。
- 按 `modeProfiles.complex.advisor.enabledKeys` 齐发已启用军师（平权，不硬编码键名）；用户点名未勾成员才传 `allowDisabledPreset: true`。

## 2. 第一铁律：同题原话盲评（只读零诱导）

- 全体军师议题逐字一致（用户原话或客观问题），严禁透露主会话倾向、预设结论或拆分视角。
- 仅经 `readPaths` 传客观代码路径与边界（**严禁传 `.agent-tower/councils/**`**）。
- 强制只读（Codex 用 `readOnly: true`，其他外部引擎用 `plan`，原生 `swarm` 在 `brief` 声明只读）。

## 3. 混编并发与完赛点名

- 调一次 `delegate_parallel_batch`，顶层 `sharedTask` 放原话，每项仅传 `presetKey` 与 `readPaths`。
- 同轮并行执行 `hostActions`（`swarm` / `post_message` / `invoke_subagent`）。禁 `agentapi new-conversation` 与官方 Swarm 链接，仅附 `[AgentTower](sidecar://agent-tower/studio/)`。
- 用 `task_status({ wait: true, timeoutMs: 140000 })` 收外部 `taskId` 与原生 `handoffId` 的 `finalReport`（140s 为单次窗口；截断用 `itemId + nextTextOffset` 续读）。
- 外部收齐而原生军师仍推进（看 `nativePulse.stepCount / idleSeconds`，收尾数分钟无工具属正常）则挂 `schedule({ DurationSeconds: 180, TimerCondition: "any" })` 结束回合等黑板 `[done]` 唤醒；未经用户明确指令**严禁** `swarm({ action: "kill" })`。
- **完赛点名红线**：清点有效报告，超时/报错缺席者点名标注且不计入共识分母（如 `4/4 完赛共识（1 缺席）`）。

## 4. 四段式裁决

裁决固定四段（自然融合白话，附 `file://` 链接，禁段末白话块与口头禅）：

`共同决断 / 分歧点 + 主会话看法 / 各军师独特看法 + 主会话评价 / 拍板与待确认`

1. **共同决断**：一致认定的结论、高危漏洞或必改项。
2. **分歧点 + 主会话看法**：结合源码明确取舍，不做和事佬。
3. **各军师独特看法 + 主会话评价**：提炼独有盲区并评「采纳 / 延后 / 驳回」。
4. **拍板与待确认**：给可落地路线，仅产品语义或体验分叉请用户拍板。

## 5. 归档隔离与按需 ADR

- 落盘 `<projectRoot>/.agent-tower/councils/YYYY-MM-DD-<topic>.md`（元信息头、裁决、衔接）并更新同目录 `INDEX.md`；该目录默认忽略且清理保留，**严禁投递子 Agent**。
- 重大否决决策写 `.agent-tower/docs/evolution/<slug>.md`（`## 1. 背景与痛点 (Why)` + `## 2. 核心决策与否决方案 (Trade-offs & Rejected)`）并登记 `INDEX.md`；路线图写 `.agent-tower/docs/ROADMAP.md`。
