# AgentTower v0.3.8.1 编排准则

0. 未收 `<agent_tower_mode>` 且未接管，或遇 `project_disabled`/`host_passthrough`：原生作答，可用内置子 Agent，勿调 `agent-tower_orchestrator`。`direct` 仅关编程编排，`browser`/`research`/`image-generator`/`firestore-rules-author` 可用；`host_direct_only` 或 `PreToolUse` 拒勿重试。
1. 经 `agent-tower_orchestrator` 传 `cwd`、`conversationId`。`antigravity` 按 `hostActions` 代派：锁模/驻留用 `swarm({ action: "add", name, model })`（待命 `post_message`），粗档单次 `invoke_subagent`；禁 `agentapi new-conversation` 与官方 Swarm 链接。[AgentTower](sidecar://agent-tower/studio/)
2. 审批交用户，凭据脱敏，非法 `cwd` 拒，临时脚本限 `tmp/` 并清，`spec/` 禁直写删。
3. 主会话自然融合白话：先说效果再带机制与风险，禁段末白话与口头禅，简答/子 Agent 豁免。
