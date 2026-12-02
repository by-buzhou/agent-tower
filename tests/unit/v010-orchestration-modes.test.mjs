import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { inferCallingHostConversation, readTranscriptCompactionWatermark } from "../../core/engines/agy-native.mjs";
import { ORCHESTRATION_MODES, buildModePlaybook, dispatchEnabledForMode } from "../../core/catalog.mjs";
import { openOrchestratorDb } from "../../core/db.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { createDispatchModule } from "../../core/orchestrator/dispatch.mjs";
import { ROLE_SYSTEM_PREFIXES } from "../../core/spec-context.mjs";
import { slimMcpPayload } from "../../sidecars/studio/mcp-entry.mjs";
import { withProjectSandbox } from "../helpers/sandbox.mjs";
import { offlineCatalog, project } from "../helpers/fixtures.mjs";

function engineFixture(o, calls, assistantText = "fixture result") {
  o.engineManager.runTurn = options => {
    calls.push(options);
    return {
      result: Promise.resolve({ status: "completed", assistantText, nativeSessionId: "fixture-session" }),
      async cancel() {},
      async forceKill() {},
      async steer() { return { supported: false }; },
      async respondPermission() {},
      async respondQuestion() {},
    };
  };
}

async function open(dir, name, mode = "complex") {
  const cwd = project(dir, name);
  const o = createOrchestrator({ dataDir: path.join(dir, `${name}-control`), defaultStudioRoot: cwd, catalogLoader: offlineCatalog });
  await o.saveSettings({ defaultOrchestrationMode: mode });
  return { o, cwd };
}

test("relay 仅在至少两名执行官可用时给出 Worktree 派工指引", () => {
  for (const enabledKeys of [[], ["executor_codex"], ["executor_codex", "executor_claude"]]) {
    const modeProfiles = {
      relay: { executor: { enabledKeys } },
      complex: { executor: { enabledKeys } },
    };
    const relay = buildModePlaybook({ orchestrationMode: "relay", modeProfiles, specEnabled: true });
    const complex = buildModePlaybook({ orchestrationMode: "complex", modeProfiles });
    assert.equal(relay.includes("agent-tower-plan"), enabledKeys.length >= 2);
    assert.equal(relay.includes("worktree_diff"), enabledKeys.length >= 2);
    assert.match(relay, /可用上限池.*点名→★/);
    assert.match(relay, /spec_curation/);
    assert.match(complex, /agent-tower-plan.*worktree_diff/);
  }
});

test("direct 是新会话默认总闸，显式点名也零副作用，并返回 activeMode", () => withProjectSandbox("v010-direct-gate", async dir => {
  const { o, cwd } = await open(dir, "repo", "direct");
  try {
    const untouched = await o.delegateTask({ conversationId: "direct-conversation", cwd, presetKey: "executor_codex", task: "must be bypassed when disabled" });
    assert.equal(untouched.code, "project_disabled");
    assert.equal(untouched.sideEffects, false);
    assert.equal(untouched.activeMode.orchestrationMode, "direct");
    const calls = [];
    engineFixture(o, calls);
    await o.saveSettings({ defaultOrchestrationMode: "complex" });
    const disabled = await o.delegateTask({ _agentTowerSurface: "mcp", conversationId: "mcp-default", cwd,
      presetKey: "executor_codex", task: "project takeover is off", mode: "wait" });
    assert.equal(disabled.code, "project_disabled");
    assert.equal(calls.length, 0);
    await o.saveSettings({ defaultOrchestrationMode: "direct" });

    await o.saveSettings({ scope: "project", workspace: cwd, projectEnabled: true });
    const result = await o.delegateTask({ conversationId: "direct-conversation", cwd, presetKey: "executor_codex", task: "must be blocked" });
    assert.equal(result.code, "host_direct_only");
    assert.equal(result.sideEffects, false);
    assert.equal(result.activeMode.orchestrationMode, "direct");
    assert.equal(o.db.listThreads().filter(thread => thread.meta?.rootConversationId === "direct-conversation").length, 0);
    assert.equal(o.getConversationPolicy({ conversationId: "direct-conversation", workspace: cwd }).dispatchEnabled, false);
  } finally {
    await o.shutdown();
  }
}));

test("四档策略重开 SQLite 后保持双列一致，兼容旧派发开关并拒绝冲突", () => withProjectSandbox("v010-four-modes", async dir => {
  assert.deepEqual(ORCHESTRATION_MODES, ["passthrough", "direct", "relay", "complex"]);
  assert.deepEqual(ORCHESTRATION_MODES.map(dispatchEnabledForMode), [false, false, true, true]);
  const file = path.join(dir, "policies.sqlite");
  let db = openOrchestratorDb(file);
  try {
    for (const mode of ORCHESTRATION_MODES) {
      db.setConversationPolicyRecord({ conversationId: mode, orchestrationMode: mode, dispatchEnabled: dispatchEnabledForMode(mode) });
    }
  } finally {
    db.close();
  }
  db = openOrchestratorDb(file);
  try {
    for (const mode of ORCHESTRATION_MODES) {
      const row = db.getConversationPolicyRecord(mode);
      assert.deepEqual([row.orchestrationMode, row.dispatchEnabled, row.policyRevision], [mode, dispatchEnabledForMode(mode), 1]);
    }
    assert.throws(() => db.setConversationPolicyRecord({ conversationId: "passthrough", orchestrationMode: "passthrough", dispatchEnabled: true }),
      { code: "ORCHESTRATION_POLICY_CONFLICT" });
    assert.equal(db.getConversationPolicyRecord("passthrough").policyRevision, 1);
    assert.equal(db.setConversationPolicyRecord({ conversationId: "passthrough", dispatchEnabled: true }).orchestrationMode, "relay");
    assert.equal(db.setConversationPolicyRecord({ conversationId: "complex", dispatchEnabled: true }).orchestrationMode, "complex");
    assert.equal(db.setConversationPolicyRecord({ conversationId: "complex", dispatchEnabled: false }).orchestrationMode, "direct");
    db.setConversationPolicyRecord({ conversationId: "complex", orchestrationMode: "passthrough" });
    db.close();
    db = openOrchestratorDb(file);
    assert.equal(db.setConversationPolicyRecord({ conversationId: "complex", dispatchEnabled: true }).orchestrationMode, "complex");
  } finally {
    db.close();
  }

  const cwd = project(dir, "repo");
  const options = { dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog };
  const first = createOrchestrator(options);
  try {
    assert.equal(first.db.getSettings().defaultOrchestrationMode, "direct");
    await first.setConversationPolicy({ defaultOrchestrationMode: "passthrough", defaultDispatchEnabled: false });
  } finally {
    await first.shutdown();
  }
  const o = createOrchestrator(options);
  const args = { conversationId: "policy-rpc", workspace: cwd };
  try {
    const { settings } = await o.getBootstrap({ workspace: cwd });
    assert.deepEqual([settings.defaultOrchestrationMode, settings.defaultDispatchEnabled], ["passthrough", false]);
    await assert.rejects(o.setConversationPolicy({ ...args, orchestrationMode: "passthrough", dispatchEnabled: true }),
      { code: "ORCHESTRATION_POLICY_CONFLICT" });
    assert.equal(o.db.getConversationPolicyRecord(args.conversationId), null);
    await o.setConversationPolicy({ ...args, orchestrationMode: "passthrough", projectEnabled: true });
    await assert.rejects(o.setConversationPolicy({ ...args, orchestrationMode: "direct", expectedPolicyRevision: 0 }),
      { code: "POLICY_REVISION_CONFLICT" });
    assert.equal((await o.setConversationPolicy({ ...args, dispatchEnabled: true })).conversationPolicy.orchestrationMode, "relay");
    await o.setConversationPolicy({ ...args, orchestrationMode: "complex" });
    assert.equal((await o.setConversationPolicy({ ...args, dispatchEnabled: true })).conversationPolicy.orchestrationMode, "complex");
    assert.equal((await o.setConversationPolicy({ ...args, dispatchEnabled: false })).conversationPolicy.orchestrationMode, "direct");
    await o.setConversationPolicy({ ...args, orchestrationMode: "passthrough" });
    assert.equal((await o.setConversationPolicy({ ...args, dispatchEnabled: true })).conversationPolicy.orchestrationMode, "complex");
  } finally {
    await o.shutdown();
  }
}));

test("已投递的 direct、relay、complex 切回透传时仅撤销一次，确认前可重试", () => withProjectSandbox("v010-passthrough-revocation", async dir => {
  const { o, cwd } = await open(dir, "repo", "direct");
  try {
    const spec = path.join(cwd, ".agent-tower", "spec", "01-business", "rule.md");
    fs.mkdirSync(path.dirname(spec), { recursive: true });
    fs.writeFileSync(spec, "---\nid: rule\n---\n规范正文");
    for (const mode of ["direct", "relay", "complex"]) {
      const params = { conversationId: `revoke-${mode}`, workspace: cwd };
      await o.setConversationPolicy({ ...params, orchestrationMode: mode });
      const sync = extra => o.getConversationPolicy({ ...params, syncHostPlaybook: true, ...extra });
      const delayed = await sync({ initialNumSteps: 10, deferPlaybookCommit: true });
      assert.match(delayed.playbookInject, /<agent_tower_project_context\b/);
      const delivered = await sync({ initialNumSteps: 10, deferPlaybookCommit: true });
      assert.equal((await sync({ confirmPlaybookToken: delivered.playbookCommitToken })).playbookCommitConfirmed, true);
      await o.setConversationPolicy({ ...params, orchestrationMode: "passthrough" });
      const pending = await sync({ initialNumSteps: 11, deferPlaybookCommit: true });
      const retry = await sync({ initialNumSteps: 11, deferPlaybookCommit: true });
      assert.equal(pending.playbookInject, buildModePlaybook({ orchestrationMode: "passthrough" }));
      assert.equal(retry.playbookInject, pending.playbookInject);
      assert.ok(retry.playbookCommitToken);
      const confirmed = await sync({ confirmPlaybookToken: retry.playbookCommitToken });
      assert.equal(confirmed.playbookCommitConfirmed, true);
      assert.equal(confirmed.playbookInject, null);
      await sync({ confirmPlaybookToken: delayed.playbookCommitToken });
      assert.equal((await sync({ initialNumSteps: 12 })).playbookInject, null);
      assert.equal((await sync({ initialNumSteps: 2 })).playbookInject, null);
    }
  } finally {
    await o.shutdown();
  }
}));

test("relay 默认写权限，显式 read 才只读，续聊 restart 保留 freshContext", () => withProjectSandbox("v010-relay-intent", async dir => {
  const { o, cwd } = await open(dir, "repo", "relay");
  o.db.saveSettings({ defaultExternalSessionVisible: true });
  const calls = [];
  engineFixture(o, calls);
  try {
    const write = await o.delegateTask({ conversationId: "relay-conversation", cwd, task: "fix the diff", mode: "wait" });
    const writeRun = o.db.getRun(write.runId);
    assert.equal(writeRun.meta.executionIntent, undefined);
    assert.notEqual(writeRun.permissionMode, "read-only");
    assert.equal(calls[0].prompt.includes("agent_tower_intent mode=\"relay\" intent=\"read\""), false);

    const read = await o.delegateTask({ conversationId: "relay-conversation", cwd, task: "inspect the diff", executionIntent: "read", mode: "wait" });
    const readRun = o.db.getRun(read.runId);
    assert.equal(readRun.meta.executionIntent, "read");
    assert.equal(readRun.permissionMode, "plan");
    assert.match(calls[1].prompt, /agent_tower_intent mode="relay" intent="read"/);

    const threadId = "restart-thread";
    o.db.upsertThread({ id: threadId, conversationId: "relay-conversation", workspace: cwd, cwd, role: "executor", presetKey: "executor_codex", provider: "codex", model: "gpt-6.2-sol", effort: "high", permissionMode: "full-access", interactionMode: "default", status: "completed", nativeSessionId: "old-session", meta: { rootConversationId: "relay-conversation" } });
    await o.sendToThread({ threadId, conversationId: "relay-conversation", message: "fresh restart", mode: "restart", freshContext: true, executionIntent: "write" });
    assert.equal(calls.at(-1).nativeSessionId, undefined);
    assert.equal(o.db.getThread(threadId).nativeSessionId, "fixture-session");
  } finally {
    await o.shutdown();
  }
}));

test("成员池停用门控与评审池降级自审契约", () => withProjectSandbox("v010-member-gates", async dir => {
  const { o, cwd } = await open(dir, "repo", "complex");
  const calls = [];
  engineFixture(o, calls);
  try {
    await o.saveSettings({
      memberPool: {
        executor: { strategy: "host_select_enabled" },
        reviewer: { strategy: "host_select_enabled" },
      },
      presets: {
        executor_codex: { enabled: false },
        reviewer: { enabled: false },
      },
      modeProfiles: {
        complex: {
          executor: { enabledKeys: ["executor_claude"], preferredKey: "executor_claude" },
          reviewer: { stageEnabled: true, enabledKeys: [], preferredKey: null },
        },
      },
    });
    await assert.rejects(
      o.delegateTask({ conversationId: "pool-conversation", cwd, presetKey: "executor_codex", task: "disabled" }),
      { code: "PRESET_NOT_IN_MODE" },
    );
    await assert.rejects(
      o.delegateTask({ conversationId: "pool-conversation", cwd, provider: "codex", model: "gpt-6.2-sol", allowDisabledPreset: true, task: "unnamed" }),
      { code: "PRESET_NOT_IN_MODE" },
    );
    await assert.rejects(o.runCodeReview({ conversationId: "pool-conversation", cwd, wait: true }), { code: "REVIEW_POOL_EMPTY" });
    const degraded = await o.runCodeReview({ conversationId: "pool-conversation", cwd, degradeToHostSelfReview: true });
    assert.equal(degraded.status, "degraded_self_review");
    assert.equal(degraded.degradedReview, true);
    assert.equal(degraded.activeMode.groups.reviewer.enabledKeys.length, 0);
    assert.equal(calls.length, 0);
  } finally {
    await o.shutdown();
  }
}));

test("批量任务继承共享题面，拼接后缀并在任何派发前拒绝空任务", () => withProjectSandbox("v010-shared-task", async dir => {
  const { o, cwd } = await open(dir, "repo");
  const calls = [];
  engineFixture(o, calls);
  const ctx = { conversationId: "batch-shared", cwd, mode: "wait_all" };
  const item = { presetKey: "executor_codex", isolation: "shared" };
  try {
    await assert.rejects(o.delegateParallelBatch({ ...ctx, sharedTask: "common" }), /tasks 数组/);
    await assert.rejects(o.delegateParallelBatch({ ...ctx, tasks: [{ ...item, task: "valid" }, { ...item, taskSuffix: "  " }] }),
      /第 2 项.*task.*sharedTask/);
    await assert.rejects(o.delegateParallelBatch({ ...ctx, sharedTask: "ignored", tasks: [{ ...item, task: " " }] }),
      /第 1 项.*task.*sharedTask/);
    for (const invalid of [null, "executor_codex", []]) {
      await assert.rejects(o.delegateParallelBatch({ ...ctx, sharedTask: "common", tasks: [item, invalid] }), /第 2 项.*对象/);
    }
    assert.equal(calls.length, 0);

    const batch = await o.delegateParallelBatch({ ...ctx, sharedTask: "  common  ", tasks: [
      { ...item, targetPaths: ["core/"] },
      { ...item, task: null, taskSuffix: "  investigate  " },
      { ...item, task: "  override  ", taskSuffix: "  verify  " },
      { ...item, task: " ", taskSuffix: "  suffix only  " },
    ] });
    assert.deepEqual(batch.tasks.map(result => o.db.getRun(result.runId).prompt),
      ["common", "common\n\ninvestigate", "override\n\nverify", "suffix only"]);
    assert.deepEqual(o.db.getThread(batch.tasks[0].threadId).meta.targetPaths, ["core/"]);
    assert.equal(batch.allCompleted, true);
  } finally {
    await o.shutdown();
  }
}));

test("等候结果按角色和批次截断，仍可从原报告续读", () => withProjectSandbox("v010-report-limits", async dir => {
  const { o, cwd } = await open(dir, "repo");
  const fullReport = `${"a".repeat(4000)}${"b".repeat(2000)}${"c".repeat(1000)}`;
  engineFixture(o, [], fullReport);
  const ctx = { conversationId: "batch-reports", cwd };
  const executor = { presetKey: "executor_codex", isolation: "shared", task: "execute" };
  const advisor = { presetKey: "advisor_codex", isolation: "shared", task: "advise" };
  try {
    const single = await o.delegateTask({ ...ctx, ...executor, mode: "wait" });
    assert.equal(single.nextTextOffset, 4000);
    assert.equal((await o.getTaskStatus({ taskId: single.taskId })).finalReport.length, 4000);
    const pair = await o.delegateParallelBatch({ ...ctx, mode: "wait_all", tasks: [advisor, executor] });
    assert.deepEqual(pair.tasks.map(result => result.nextTextOffset), [6000, 4000]);
    const batch = await o.delegateParallelBatch({ ...ctx, mode: "wait_all", tasks: [advisor, executor, advisor, executor] });
    assert.equal(batch.tasks.reduce((sum, result) => sum + result.finalReport.length, 0), 12000);
    for (const result of batch.tasks) {
      assert.equal(result.finalReportTruncated, true);
      assert.equal(result.nextTextOffset, 3000);
      assert.equal(result.finalReportTotalLength, fullReport.length);
      assert.ok(result.itemId);
      const rest = await o.readThread({ threadId: result.threadId, itemId: result.itemId, textOffset: result.nextTextOffset });
      assert.equal(result.finalReport + rest.item.text, fullReport);
    }
  } finally {
    await o.shutdown();
  }
}));

test("结案报告按实际运行角色分档，显式上限优先，前缀约束输出篇幅", () => {
  const assistantText = "r".repeat(6000);
  const dispatch = createDispatchModule({ db: { listTurnItems: () => [], getThread: () => ({ role: "advisor" }) } });
  for (const role of ["advisor", "design", "research", "curator"]) {
    const report = dispatch.finalReportFields({ run: { id: "run", role, assistantText } });
    assert.equal(report.finalReport, assistantText);
    assert.equal(report.finalReportTruncated, undefined);
  }
  assert.equal(dispatch.finalReportFields({ threadId: "thread", run: { assistantText } }).finalReport.length, 6000);
  assert.equal(dispatch.finalReportFields({ threadId: "thread", run: { role: "executor", assistantText } }).finalReport.length, 4000);
  assert.equal(dispatch.finalReportFields({ run: { role: "advisor", assistantText } }, 17).nextTextOffset, 17);
  assert.match(ROLE_SYSTEM_PREFIXES.advisor, /1500 characters.*root causes, trade-offs, and relevant file paths/);
  assert.match(ROLE_SYSTEM_PREFIXES.executor, /800 characters.*changed files, fast check and unit test results, and remaining risks.*Do not paste large blocks of source code/);
  assert.doesNotMatch(`${ROLE_SYSTEM_PREFIXES.advisor}\n${ROLE_SYSTEM_PREFIXES.executor}`, /test:fast|通俗点讲|白话解读|自然融合/);
});

test("追加式 CHECKPOINT 压缩、截断轮转、快速切回同模式及 capabilities 会话感知均准确生效", () => withProjectSandbox("v010-checkpoint-and-caps", async dir => {
  const { o, cwd } = await open(dir, "repo", "direct");
  const otherCwd = project(dir, "other-repo");
  const appDataDir = path.join(dir, "appdata");
  o.updateHostContext({ appDataDir });
  o.db.setProjectSpecEnabled(cwd, true);
  const spec = path.join(cwd, ".agent-tower", "spec", "01-business", "rule.md");
  fs.mkdirSync(path.dirname(spec), { recursive: true });
  fs.writeFileSync(spec, "---\nid: rule\nscopes: [\"src/**\"]\n---\n业务规范正文\n");
  const trFile = convId => path.join(appDataDir, "brain", convId, ".system_generated", "logs", "transcript.jsonl");
  const appendStep = (convId, step) => {
    const file = trFile(convId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(step)}\n`, "utf8");
  };

  try {
    // 1) 首轮转录尚未建盘 -> 次轮普通落盘不误判压缩；追加 GENERIC 含 CHECKPOINT 字样不误触发；真实 CHECKPOINT（步数递增）单次重注
    const conv = "5458b1f0-8db2-424b-a1c6-3b1059ae15a7";
    await o.setConversationPolicy({ conversationId: conv, workspace: cwd, orchestrationMode: "complex" });
    const sync = (extra = {}) => o.getConversationPolicy({ conversationId: conv, workspace: cwd, appDataDir, syncHostPlaybook: true, ...extra });

    const first = await sync({ initialNumSteps: 10, deferPlaybookCommit: true });
    assert.match(first.playbookInject, /<agent_tower_mode mode="complex"/);
    assert.match(first.playbookInject, /<agent_tower_project_context\b/);
    await sync({ confirmPlaybookToken: first.playbookCommitToken });

    appendStep(conv, { step_index: 10, source: "USER_EXPLICIT", type: "USER_INPUT", content: "hello" });
    appendStep(conv, { step_index: 11, source: "MODEL", type: "GENERIC", content: "grep hit: {\"type\":\"CHECKPOINT\"}" });
    assert.equal((await sync({ initialNumSteps: 12 })).playbookInject, null, "普通步骤与工具输出字面量不得误判压缩");

    // 模拟主动 /compact 或自动压缩：追加 CHECKPOINT 且 initialNumSteps 继续递增（不回退）
    appendStep(conv, { step_index: 13, source: "SYSTEM", type: "CHECKPOINT", content: "# Resuming from a compaction" });
    const afterCompact = await sync({ initialNumSteps: 14, deferPlaybookCommit: true });
    assert.match(afterCompact.playbookInject, /<agent_tower_mode mode="complex"/, "CHECKPOINT 后即使步数递增也必须重注模式");
    assert.match(afterCompact.playbookInject, /<agent_tower_project_context\b/, "CHECKPOINT 后必须同步重注项目上下文");
    const retryBeforeConfirm = await sync({ initialNumSteps: 14, deferPlaybookCommit: true });
    assert.equal(retryBeforeConfirm.playbookInject, afterCompact.playbookInject, "确认投递前重试保持幂等重发");
    await sync({ confirmPlaybookToken: retryBeforeConfirm.playbookCommitToken });
    assert.equal((await sync({ initialNumSteps: 15 })).playbookInject, null, "压缩重注确认后后续回合恢复去重");

    // 2) 转录头部截断轮转（如大文件裁剪从高 step_index 起步）同样触发单次重注
    fs.writeFileSync(trFile(conv), `${JSON.stringify({ step_index: 500, source: "USER_EXPLICIT", type: "USER_INPUT", content: "rolled" })}\n`, "utf8");
    const afterRoll = await sync({ initialNumSteps: 501 });
    assert.match(afterRoll.playbookInject, /<agent_tower_mode mode="complex"/, "转录头部轮转重写后必须重注");
    assert.equal((await sync({ initialNumSteps: 502 })).playbookInject, null);

    // 3) 首轮无转录、首轮回合内即发生自动压缩 CHECKPOINT -> 次轮准确补注
    const midConv = "11111111-2222-4333-8444-555555555555";
    await o.setConversationPolicy({ conversationId: midConv, workspace: cwd, orchestrationMode: "relay" });
    assert.match((await o.getConversationPolicy({ conversationId: midConv, workspace: cwd, appDataDir, syncHostPlaybook: true, initialNumSteps: 1 })).playbookInject,
      /<agent_tower_mode mode="relay"/);
    appendStep(midConv, { step_index: 8, source: "SYSTEM", type: "CHECKPOINT", content: "# Resuming from a compaction" });
    assert.match((await o.getConversationPolicy({ conversationId: midConv, workspace: cwd, appDataDir, syncHostPlaybook: true, initialNumSteps: 9 })).playbookInject,
      /<agent_tower_mode mode="relay"/, "首轮回合内发生自动压缩时次轮必须补注");

    // 4) Studio 在两轮之间快速切出再切回原模式（complex -> relay -> complex，policyRevision 递增）必须重注
    await o.setConversationPolicy({ conversationId: conv, workspace: cwd, orchestrationMode: "relay" });
    await o.setConversationPolicy({ conversationId: conv, workspace: cwd, orchestrationMode: "complex" });
    const afterRapidToggle = await sync({ initialNumSteps: 503 });
    assert.match(afterRapidToggle.playbookInject, /<agent_tower_mode mode="complex"/, "快速切出再切回同派发模式应刷新注入");
    assert.equal((await sync({ initialNumSteps: 504 })).playbookInject, null);

    // 5) passthrough 会话即使追加 CHECKPOINT 也严守零注入
    const passConv = "22222222-3333-4444-8555-666666666666";
    await o.setConversationPolicy({ conversationId: passConv, workspace: cwd, orchestrationMode: "passthrough" });
    appendStep(passConv, { step_index: 1, source: "USER_EXPLICIT", type: "USER_INPUT", content: "hi" });
    assert.equal((await o.getConversationPolicy({ conversationId: passConv, workspace: cwd, appDataDir, syncHostPlaybook: true, initialNumSteps: 2 })).playbookInject, null);
    appendStep(passConv, { step_index: 3, source: "SYSTEM", type: "CHECKPOINT", content: "# Resuming from a compaction" });
    assert.equal((await o.getConversationPolicy({ conversationId: passConv, workspace: cwd, appDataDir, syncHostPlaybook: true, initialNumSteps: 4 })).playbookInject, null);

    // 6) 原生 Swarm 子成员追加 CHECKPOINT 后同样恢复角色与规范注入
    const workerConv = "33333333-4444-4555-8666-777777777777";
    const swarmDir = path.join(appDataDir, "brain", conv, ".system_generated", "swarm");
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(path.join(swarmDir, "members.json"), JSON.stringify({
      title: "test",
      members: { advisor_member_1: { conversation_id: workerConv, role: "worker", model: "gemini-4-carbon-high" } },
    }));
    await o.saveSettings({
      scope: "project",
      workspace: cwd,
      presets: {
        ...o.db.getProjectRoster(cwd).presets,
        advisor_member_1: { label: "碳基米", group: "advisor", role: "design", provider: "antigravity", model: "gemini-4-carbon", effort: "high" },
      },
    });
    appendStep(workerConv, { step_index: 1, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "start" });
    const childFirst = await o.getConversationPolicy({ conversationId: workerConv, workspace: cwd, appDataDir, syncHostPlaybook: true, initialNumSteps: 2 });
    assert.match(childFirst.playbookInject, /\[ROLE: ADVISOR \/ PLANNER\]/);
    assert.equal((await o.getConversationPolicy({ conversationId: workerConv, workspace: cwd, appDataDir, syncHostPlaybook: true, initialNumSteps: 3 })).playbookInject, null);
    appendStep(workerConv, { step_index: 4, source: "SYSTEM", type: "CHECKPOINT", content: "# Resuming from a compaction" });
    const childAfterCompact = await o.getConversationPolicy({ conversationId: workerConv, workspace: cwd, appDataDir, syncHostPlaybook: true, initialNumSteps: 5 });
    assert.match(childAfterCompact.playbookInject, /\[ROLE: ADVISOR \/ PLANNER\]/, "原生 Swarm 子成员压缩后必须重注角色规范");

    // 7) orchestrator_capabilities：传 conversationId 或 MCP 同项目省略 conversationId 均返回真实 complex 阵容，不误回全局 direct 空表，且不跨项目串台
    await sync({ initialNumSteps: 505 });
    const explicitCaps = slimMcpPayload("orchestrator_capabilities", await o.getCapabilities({ cwd, conversationId: conv }), { scope: "roster" });
    assert.equal(explicitCaps.activeMode.orchestrationMode, "complex");
    assert.equal(explicitCaps.activeMode.dispatchEnabled, true);
    assert.ok(Object.keys(explicitCaps.presets).length > 0, "显式传 conversationId 应返回启用阵容");

    const inferredMcpCaps = slimMcpPayload("orchestrator_capabilities", await o.getCapabilities({ cwd, _agentTowerSurface: "mcp" }), { scope: "roster" });
    assert.equal(inferredMcpCaps.activeMode.orchestrationMode, "complex", "MCP 省略 conversationId 时应命中同项目活跃会话模式");
    assert.ok(Object.keys(inferredMcpCaps.presets).length > 0);

    const otherMcpCaps = slimMcpPayload("orchestrator_capabilities", await o.getCapabilities({ cwd: otherCwd, _agentTowerSurface: "mcp" }), { scope: "roster" });
    assert.equal(otherMcpCaps.activeMode.orchestrationMode, "direct", "不同项目目录不得跨仓串用上一个活跃会话");
    assert.deepEqual(otherMcpCaps.presets, {});

    const rawUnboundUiCaps = await o.getCapabilities({ workspace: cwd });
    assert.equal(rawUnboundUiCaps.activeMode.orchestrationMode, "direct", "非 MCP 面板未绑定查询保持全局默认");
  } finally {
    await o.shutdown();
  }
}));

test("MCP 查询与派单都使用目标项目和当前调用窗口", () => withProjectSandbox("v010-mcp-project", async dir => {
  const { o, cwd } = await open(dir, "repo", "direct");
  const nested = project(cwd, "independent");
  const appDataDir = path.join(dir, "host");
  fs.mkdirSync(appDataDir);
  const mcp = { cwd, appDataDir, _agentTowerSurface: "mcp" };
  const mode = async params => (await o.getCapabilities({ ...mcp, ...params })).activeMode.orchestrationMode;
  const direct = "direct-window", complex = "complex-window";
  try {
    await o.setConversationPolicy({ conversationId: complex, workspace: cwd, orchestrationMode: "complex" });
    const sync = conversationId => o.getConversationPolicy({ cwd, conversationId, appDataDir, syncHostPlaybook: true });
    await sync(complex);
    assert.equal(await mode({ cwd: nested }), "direct", "嵌套 Git 仓库有独立的模式");
    assert.equal(await mode({ cwd: nested, conversationId: complex }), "direct", "显式 ID 也不能混用另一个项目的模式和阵容");
    assert.equal(await mode({ cwd: undefined }), "direct", "没有项目和会话线索的查询保持未绑定");
    assert.equal(await mode({ cwd: path.join(dir, "missing") }), "direct", "无效 cwd 不能绑定全局最近窗口");
    const sub = path.join(cwd, "src");
    fs.mkdirSync(sub);
    assert.equal(await mode({ cwd: sub }), "complex", "普通子目录仍属于同一仓库");
    await o.getConversationPolicy({ cwd: nested, appDataDir, conversationId: "nested-window", syncHostPlaybook: true });
    assert.equal(await mode({}), "complex", "另一个项目的 Hook 不能覆盖本项目最近活跃会话");
    const calls = [];
    engineFixture(o, calls);
    const result = await o.delegateTask({ ...mcp, task: "read source", presetKey: "executor_codex", isolation: "shared", mode: "wait" });
    assert.equal(result.status, "completed", "压缩后首个 MCP 调用尚未写入转录时仍可按查询到的模式派单");
    assert.equal(calls.length, 1);
    await sync(direct);
    const logs = path.join(appDataDir, "brain", complex, ".system_generated", "logs");
    fs.mkdirSync(logs, { recursive: true });
    const transcript = path.join(logs, "transcript.jsonl");
    fs.writeFileSync(transcript, JSON.stringify({
      type: "PLANNER_RESPONSE", tool_calls: [{ name: "orchestrator_capabilities", args: { cwd } }],
    }) + "\n");
    await sync(direct);
    assert.equal(await mode({}), "complex", "同项目另一窗口的最近 Hook 不得覆盖本次调用证据");
    fs.appendFileSync(transcript, JSON.stringify({ type: "GENERIC", content: "returned" }) + "\n");
    assert.equal(await mode({}), "direct", "已返回的旧调用不能抢占另一个窗口");
    const unscopedCall = JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "orchestrator_capabilities", args: {} }] }) + "\n";
    fs.appendFileSync(transcript, unscopedCall);
    const noArgs = await o.getCapabilities({ ...mcp, cwd: undefined });
    assert.equal(noArgs.activeMode.orchestrationMode, "direct");
    assert.equal(noArgs.projectConfig.workspace, null, "另一个窗口有无参调用在途时也不能为未绑定请求猜测项目");
  } finally {
    await o.shutdown();
  }
}));

test("转录匹配区分同前缀项目和工具正文", () => withProjectSandbox("v010-caller-path", dir => {
  const cwd = path.join(dir, "repo");
  const write = (id, step, age) => {
    const logs = path.join(dir, "brain", id, ".system_generated", "logs");
    fs.mkdirSync(logs, { recursive: true });
    const file = path.join(logs, "transcript.jsonl");
    fs.writeFileSync(file, JSON.stringify(step) + "\n");
    const time = new Date(Date.now() - age);
    fs.utimesSync(file, time, time);
  };
  const call = cwd => ({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "delegate_task", args: { cwd } }] });
  write("caller", call(cwd), 3000);
  write("sibling", call(cwd + "-other"), 2000);
  write("output", { type: "GENERIC", content: JSON.stringify(call(cwd)) }, 1000);
  assert.equal(inferCallingHostConversation({ appDataDir: dir, cwd }), "caller");
}));

test("水位在打开失败时可重试，识别保留两端锚点的原子轮转", t => withProjectSandbox("v010-roll-race", dir => {
  const id = "rotating", logs = path.join(dir, "brain", id, ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  const file = path.join(logs, "transcript.jsonl");
  const watermark = () => readTranscriptCompactionWatermark(id, dir);
  const edge = JSON.stringify({ type: "GENERIC", content: "a".repeat(640) }) + "\n";
  fs.writeFileSync(file, edge + edge);
  assert.equal(watermark(), "0:0:-1");
  fs.appendFileSync(file, JSON.stringify({ type: "CHECKPOINT", step_index: 3 }) + "\n");
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (...args) => {
    if (args[0] === file) throw Object.assign(new Error("rotation"), { code: "ENOENT" });
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(watermark(), "0:0:-1");
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(watermark(), "0:1:3");
  const ordinary = JSON.stringify({ type: "GENERIC" }).padEnd(128) + "\n";
  const checkpoint = JSON.stringify({ type: "CHECKPOINT", step_index: 8 }).padEnd(128) + "\n";
  fs.writeFileSync(file, edge + ordinary + edge);
  const before = watermark();
  fs.renameSync(file, file + ".old");
  fs.writeFileSync(file, edge + checkpoint + edge);
  assert.notEqual(watermark(), before);
  assert.match(watermark(), /:1:8$/);
}));
