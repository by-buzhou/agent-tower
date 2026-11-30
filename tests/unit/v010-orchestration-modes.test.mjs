import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { buildModePlaybook } from "../../core/catalog.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { createDispatchModule } from "../../core/orchestrator/dispatch.mjs";
import { ROLE_SYSTEM_PREFIXES } from "../../core/spec-context.mjs";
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
