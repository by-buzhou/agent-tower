---
name: agent-tower-council
description: >-
  多模型军师团同题原话盲评、混编并发、完赛点名与四段式裁决，归档至 .agent-tower/councils/。仅 <agent_tower_mode> 为 complex 且启用军师时应邀或遇分歧会审；未接管、passthrough 或 direct 免读。
---

# AgentTower · 军师团会审 SOP

## 1. 门禁与阵容

- 遇 `passthrough / direct`、`project_disabled / host_passthrough / host_direct_only` 或 `PreToolUse` 拦截，主会话自查，禁重试或绕道。
- 按 `modeProfiles.complex.advisor.enabledKeys` 平权齐发。仅用户点名未勾成员传 `allowDisabledPreset: true`。

## 2. 第一铁律：同题原话盲评（只读零诱导）

- 议题逐字一致（用户原话或客观问题），禁倾向、预设结论或拆视角。brief 可附客观提示。
- 仅经 `readPaths` 传客观代码路径（**严禁传 `.agent-tower/councils/**`**）。
- 强制只读（Codex `readOnly: true`，其他外部引擎 `plan`，原生 `swarm` 在 `brief` 声明只读）。

## 3. 混编并发与完赛点名

- 调一次 `delegate_parallel_batch`，顶层 `sharedTask` 放原话，每项仅传 `presetKey` 与 `readPaths`；同轮并行执行 `hostActions`（`swarm` / `post_message` / `invoke_subagent`）。禁 `agentapi new-conversation` 与官方 Swarm 链接，仅附 `[AgentTower](sidecar://agent-tower/studio/)`。
- 用 `task_status({ wait: true, timeoutMs: 140000 })` 收外部 `taskId` 与原生 `handoffId` 的 `finalReport`（截断经 `itemId + nextTextOffset` 续读）。
- 慢思考军师（外部看 `pulse`，原生看 `nativePulse.stepCount / idleSeconds`）仍推进则分窗再等，或挂 `schedule({ DurationSeconds: 180, TimerCondition: "any" })` 结束回合等黑板 `[done]`；未经用户明确指令**严禁** `swarm({ action: "kill" })`。
- 禁 `thread_read` 验活与 `steer` 催促；`task_cancel` 仅限用户明确要求。
- **完赛点名红线**：「缺席」= 失败/中断/用户放弃，点名标注且不计入共识分母（如 `4/4 完赛共识（1 缺席）`）；「未完赛」= 仍在运行，不强杀，标注待补。

## 4. 四段式裁决

裁决四段（自然融合白话，附 `file://` 链接，禁段末白话块与口头禅）：

`共同决断 / 分歧点 + 主会话看法 / 各军师独特看法 + 主会话评价 / 拍板与待确认`

1. **共同决断**：一致结论、高危漏洞或必改项。
2. **分歧点 + 主会话看法**：按源码取舍，忌和稀泥。
3. **各军师独特看法 + 主会话评价**：提炼独有盲区并评「采纳 / 延后 / 驳回」。
4. **拍板与待确认**：给落地路线，仅产品语义或体验分叉请用户定。

## 5. 归档隔离与按需 ADR

- 写 `<projectRoot>/.agent-tower/councils/YYYY-MM-DD-<topic>.md` 并更新 `INDEX.md`。默认忽略、清理保留，**严禁投递子 Agent**。
- 重大否决写 `.agent-tower/docs/evolution/<slug>.md`（`## 1. 背景与痛点 (Why)` + `## 2. 核心决策与否决方案 (Trade-offs & Rejected)`），登记 `INDEX.md`。先写对手最强理由再否决，注明代价、重议条件并互链关联测试及前案。路线图写 `.agent-tower/docs/ROADMAP.md`。
