---
name: agent-tower-council
description: >-
  召集多模型军师团执行同题原话盲评、混编并发派发、完赛点名与四段式裁决并归档至 .agent-tower/councils/。仅在当前 <agent_tower_mode> 为 complex 且启用军师时，应邀讨论或遇分歧按需会审。未接管、passthrough 或 direct 免读。
---

# AgentTower · 军师团盲评与四段式裁决 SOP

## 1. 门禁与阵容

- 遇 `passthrough / direct` 模式、`project_disabled / host_passthrough / host_direct_only` 或 `PreToolUse` 拦截时主会话独立分析，禁重试或绕道委派。
- 按本项目 `modeProfiles.complex.advisor.enabledKeys` 齐发全部已启用军师（全成员平权，不硬编码键名）；仅用户点名未勾成员时传 `allowDisabledPreset: true`。

## 2. 第一铁律：同题原话盲评（只读零诱导）

- 全体参评军师收到逐字一致的核心议题（保留用户原话或客观问题），严禁透露主会话倾向、预设结论或拆分视角。
- 仅经 `readPaths` 传客观代码路径与边界（**严禁传 `.agent-tower/councils/**`**）。
- 强制只读：禁改业务文件（Codex 用 `read-only` / `readOnly: true`，其他外部引擎用 `plan`，原生 `swarm` 在 `brief` 声明只读盲评）。

## 3. 混编并发与完赛点名

- 调一次 `delegate_parallel_batch`，顶层 `sharedTask` 放同题原话，每项只指定军师 `presetKey` 与客观 `readPaths`。
- 同轮并行执行返回的 `hostActions`：锁模用 `swarm`，待命用 `post_message`，单次粗档用 `invoke_subagent`。禁 `agentapi new-conversation` 与官方 Swarm 链接，仅附 `[AgentTower](sidecar://agent-tower/studio/)`。
- 用 `task_status({ wait: true, timeoutMs: 140000 })` 收 `finalReport`（截断用 `itemId + nextTextOffset` 续读）。
- **完赛点名红线**：清点实到有效报告，超时/报错缺席者必须点名标注，严禁计入共识分母（如 `4/4 完赛共识（1 缺席）`）。

## 4. 四段式自然融合白话裁决

裁决报告固定四段（自然融合白话，附 `file://` 链接，禁段末白话块与口头禅）：

`共同决断 / 分歧点 + 主会话看法 / 各军师独特看法 + 主会话评价 / 拍板与待确认`

1. **共同决断**：完赛军师一致认定的结论、高危漏洞或必改项。
2. **分歧点 + 主会话看法**：结合真实源码给出明确取舍，不做和事佬。
3. **各军师独特看法 + 主会话评价**：提炼独有盲区并给出「采纳 / 延后 / 驳回」评价。
4. **拍板与待确认**：给出可落地路线，仅对产品语义或体验分叉列选项请用户拍板。

## 5. 归档隔离与按需 ADR

- 落盘 `<projectRoot>/.agent-tower/councils/YYYY-MM-DD-<topic>.md`（元信息头、四段式裁决、衔接说明）并更新同目录 `INDEX.md`。`.agent-tower/councils/` 默认忽略且缓存清理保留，**严禁投递子 Agent**。
- 需记重大否决决策时写 `.agent-tower/docs/evolution/<slug>.md`（`## 1. 背景与痛点 (Why)` + `## 2. 核心决策与否决方案 (Trade-offs & Rejected)`）并登记 `INDEX.md`；路线图写 `.agent-tower/docs/ROADMAP.md`。
