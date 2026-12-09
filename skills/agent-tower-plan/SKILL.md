---
name: agent-tower-plan
description: >-
  低耦合模块并改时写 .agent-tower/plans/ 施工图及 Worktree 互斥矩阵，经 planPath 投递、Checklist 核验。仅 <agent_tower_mode> 派发态拆单启用。未接管、passthrough 或 direct 免读。
---

# AgentTower · 多路拆单与定稿施工图 SOP

## 1. 规模分级（按耦合度拆轨，禁一刀切）

- **0 派直答**：纯问答、配置，或 `relay` 核心源码 `<= 4` 文件明确改动 / `complex` `<= 2` 简单文件微调（顺带改断言的单测不计），主会话自改跑快检快测。
- **单兵执行（`shared`）**：单领域强耦合（及 `complex` 状态机/跨模块逻辑），由 1 名执行官（未点名时默认选 ★ 首选）同目录跑绿，**严禁把源码与单测、HTML/JS 与 CSS 硬劈成隔离 Worktree 盲写**。
- **多路并发 + 施工图**：**仅当任务天然包含 2 个及以上接口边界清晰、彼此低耦合的独立模块**时拆 2～3 路并发，**每轨自带本层单测（严禁把单测单拆成一条隔离轨）**；动工前写 `<projectRoot>/.agent-tower/plans/YYYY-MM-DD-<slug>.md` 并登记 `INDEX.md`（只写边界、契约与 Checklist，禁写冗长实现）。

## 2. 施工图四要素与三禁

1. **边界与不变量**：默认行为、存储、错误码与兼容底线。
2. **互斥矩阵**：列各轨独占 `targetPaths` 与 `readPaths`（**可写集 100% 互斥**），共享入口预落桩或合入接线。
3. **接口契约**：RPC、字段、事件名与 DOM 钩子。
4. **验收 Checklist（`- [ ]`）**：对应行为、边界与定向单测名，供终审核验。

- **三禁**：禁大段伪代码；禁未要求抽象；禁将 `.agent-tower/spec/**` 或 `spec-archive/**` 列入写目标（走 `curator`）。

## 3. 并行派工与 `planPath` 投递

- 调一次 `delegate_parallel_batch` 并发派工（公共背景用顶层 `sharedTask` 免抄题，各轨用 `taskSuffix` 写范围），显式传：
  - `presetKey`：按点名 → `★` 首选（单兵默认选 `★`；多路并派主力轨必含 `★`，其余并发轨再按专长/空闲复用补位）挑选；
  - `isolation: "worktree"`、本轨 `targetPaths`、`readPaths` 与 `planPath: ".agent-tower/plans/YYYY-MM-DD-<slug>.md"`（按哈希去重）。
- **宿主原生混编**：多路拆单时严禁为图外部 `worktree_integrate` 合入省事而绕开已标 `★` 的宿主原生成员（走同轮 `hostActions` + `workspace: "share"` 混编拆轨并明示互斥范围）。

## 4. 轻量核验、合入与终审

- **核 Diff 合入**：先调 `worktree_diff`（默认轻量摘要即查文件清单、`touchesSpec` 与 `outsideTargetPaths` 越界，细看补丁再传 `filePath` 或 `includePatch: true`），无越界后调 `worktree_integrate` 合入并清理。
- **快测与终审**：合入跑快检与关联单测（全量留发版前）。启用 `reviewer` 时用 `review_code` 传同 `planPath` 与 `targetPaths`，默认异步返回 `taskId`，经 `task_status` 查结算。通过后勾选同篇 Checklist 并补实测命令与未覆盖项。在 `plans/INDEX.md` 标终态（已落地/已放弃），自然融合白话汇报。
