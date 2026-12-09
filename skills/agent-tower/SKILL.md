---
name: agent-tower
description: 外部 Agent 派发、代码终审与 Worktree 并发。仅在当前 <agent_tower_mode> 为 relay 或 complex 且需补读编排规则时查阅。常驻规则 rules/AGENTS.md 已生效时免读。未接管、passthrough 或 direct 免读。
---

# AgentTower v0.3.13

用 `agent-tower_orchestrator` 调度，面板入口：[AgentTower](sidecar://agent-tower/studio/)

- **透传与直出**：未接管或 `passthrough` 零注入透传（遇 `project_disabled`/`host_passthrough` 原生作答）；`direct` 仅关编程编排，放行 `browser`/`research`/`image-generator`/`firestore-rules-author`，拒勿重试。
- **派发与原生代派**：调 `delegate_task` / `delegate_parallel_batch` 传 `conversationId`、`cwd`、`presetKey`（同题并派用顶层 `sharedTask` 免抄题）。`antigravity` 按 `hostActions` 代派：锁模/驻留用 `swarm({ action: "add", name, model })`（待命 `post_message`），粗档单次用 `invoke_subagent`；禁用 `agentapi new-conversation` 与官方 Swarm 链接。
- **阵容与意图分流**：成员池与 `modeProfiles` 按项目独立平权（按 `enabledKeys` 选人，传 `presetKey` 禁冲突目标；常规 1～4 人、单批上限 6 项）。`relay`（默认可写，`executionIntent:"read"` 只读）/ `complex` 名单为可用上限池：`relay` 核心源码 `<= 4` 个文件明确改动、`complex` 简单文件微调 `<= 2` 个走 0 派直答 / 单领域强耦合改动（及 `complex` 下状态机、跨模块逻辑）单兵同目录跑绿（严禁把源码与单测或强耦合样式劈进隔离 Worktree 盲写） / 多独立低耦合模块读 `agent-tower-plan` 并派（每轨自带本层单测） / 会审先读 `agent-tower-council`。按点名 → ★ 首选（单兵默认选 ★；多路并派主力轨必含 ★，其余并发轨再按专长/空闲复用补位）选人；多路拆单严禁为图外部 `worktree_integrate` 合入省事而绕开已标 ★ 的宿主原生成员（走 `hostActions` + `workspace: "share"` 混编）。
- **隔离与查询**：单路 `shared`，并发开 Worktree（先 `worktree_diff` 核越界与 `touchesSpec`，按需 `includePatch:true`）。新单干净会话，返工 `thread_send`；读 `finalReport`（截断用 `itemId+nextTextOffset`）。`orchestrator_capabilities` 默认 `scope:"roster"`。
- **终审与测试**：`review_code` 默认 `mode: "async"` 立即返回 `taskId` 后台执行 `review_and_fix`（经 `task_status` 查结算；传 `mode: "wait"` 支持同步等待及 `timeoutMs`），无缺陷报 PASS，纯讨论跳过；只读诊断选 Codex 传 `readOnly:true`。临时脚本限 `tmp/` 并清理；中途只跑快检与关联单测，全量留发版前。
- **汇报与规范**：主会话分点用自然融合白话（先说直观效果再带机制、文件与风险，禁段末白话与口头禅，简答与子 Agent 豁免）。`.agent-tower/spec/` 按项目可插拔（默认关），禁直写删，仅启用且用户要求时派 `curator` 或 `spec_curation` 待确认；`.agent-tower/councils/` 禁投子 Agent；`targetPaths` 限写审，`readPaths` 只读导航。
