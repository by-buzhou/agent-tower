---
name: agent-tower
description: 在AgentTower中调度外部Agent、代码终审与隔离工作树并发开发。常驻规则 rules/AGENTS.md 已生效时免读，仅在无常驻规则环境或核对细节时查阅。
---

# AgentTower v0.3.7.1

通过 `agent-tower_orchestrator` 工具组工作，需展示进度时附入口：[AgentTower](sidecar://agent-tower/studio/)

- **接管与直出**：新项目默认纯原生透传（遇 `project_disabled` 原生作答）；已接管默认 `direct`（仅关编程编排，放行 `browser`/`research`/`image-generator`/`firestore-rules-author`），遇 `host_direct_only` 或 `PreToolUse` 拒勿重试。
- **派发与原生代派**：调 `delegate_task` / `delegate_parallel_batch` 传 `conversationId`、`cwd`、`presetKey`（同题并派用顶层 `sharedTask` 免抄题）。`antigravity` 按 `hostActions` 代派：锁模/驻留用 `swarm({ action: "add", name, model })`（待命 `post_message`），粗档单次用 `invoke_subagent`；禁用 `agentapi new-conversation` 与官方 Swarm 链接。
- **阵容与意图分流**：成员池与 `modeProfiles` 按项目独立平权（按 `enabledKeys` 选人，传 `presetKey` 禁冲突目标；常规 1～4 人、单批上限 6 项）。`relay`（默认可写，`executionIntent:"read"` 只读）/ `complex` 名单为可用上限池：核心源码 `<= 4` 个文件明确改动走 0 派直答 / 单领域强耦合改动单兵同目录跑绿（严禁把源码与单测或强耦合样式劈进隔离 Worktree 盲写） / 多独立低耦合模块读 `agent-tower-plan` 并派（每轨自带本层单测） / 会审先读 `agent-tower-council`。按点名 → ★ 首选（单兵默认选 ★；多路并派主力轨必含 ★，其余并发轨再按专长/空闲复用补位）选人；多路拆单严禁为图外部 `worktree_integrate` 合入省事而绕开已标 ★ 的宿主原生成员（走 `hostActions` + `workspace: "share"` 混编）。
- **隔离与查询**：单路 `shared`，并发冲突开 Worktree（合入前调轻量 `worktree_diff` 核越界与 `touchesSpec`，按需 `includePatch: true`）。新单开干净会话，返工 `thread_send`；结算读 `finalReport`（截断凭 `itemId+nextTextOffset` 续读）。`orchestrator_capabilities` 默认 `scope:"roster"` 返回精简阵容。
- **终审与测试**：`review_code` 默认 `mode: "async"` 立即返回 `taskId` 后台执行 `review_and_fix`（经 `task_status` 查结算；传 `mode: "wait"` 支持同步等待及 `timeoutMs`），无缺陷报 PASS，纯讨论跳过；只读诊断选 Codex 传 `readOnly:true`。临时脚本限 `tmp/` 并清理；中途只跑快检与关联单测，全量留发版前。
- **汇报与规范**：主会话分点用自然融合白话（先说直观效果再带机制、文件与风险，禁段末白话与口头禅，简答与子 Agent 豁免）。`.agent-tower/spec/` 按项目可插拔（默认关），禁直写删，仅启用且用户要求时派 `curator` 或 `spec_curation` 待确认；`.agent-tower/councils/` 禁投子 Agent；`targetPaths` 限写审，`readPaths` 只读导航。
