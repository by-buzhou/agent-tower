import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_MEMBER_POOL, DEFAULT_MODE_PROFILES, ORCHESTRATION_MODES,
  assertPresetTarget, buildModePlaybook, dispatchEnabledForMode,
  isDangerousPermissionMode, listPermissionModesForProvider, mergeActivePresets,
  normalizeModeProfiles, normalizeOrchestrationMode, normalizePermissionModeForProvider,
  resolveRoleTarget, swarmMemberName, validateCustomPresetKey,
} from "../../core/catalog.mjs";
import { openOrchestratorDb } from "../../core/db.mjs";
import { globalSettings } from "../../core/global-settings.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { buildEffectivePrompt, RELAY_READ_INTENT_TAG } from "../../core/orchestrator/helpers.mjs";
import { offlineCatalog, project as initProject } from "../helpers/fixtures.mjs";
import { repoRoot, runsRoot, withProjectSandbox } from "../helpers/sandbox.mjs";

const VERSION = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugin.json"), "utf8")).version;
const completed = { status: "completed", assistantText: "done", nativeSessionId: "fixture-session" };
let template;
test.before(() => { template = initProject(runsRoot(), `modes-template-${process.pid}`); });
test.after(() => { fs.rmSync(template, { recursive: true, force: true, maxRetries: 4 }); });
function project(base, name) {
  fs.mkdirSync(base, { recursive: true });
  const target = path.join(base, name);
  fs.cpSync(template, target, { recursive: true });
  return target;
}
function open(dir, name = "repo", mode = "complex", options = {}) {
  const cwd = project(dir, name);
  const o = createOrchestrator({ dataDir: path.join(dir, `${name}-control`), defaultStudioRoot: cwd,
    catalogLoader: offlineCatalog, ...options });
  o.db.saveSettings({ defaultOrchestrationMode: mode });
  return { o, cwd };
}
function engineFixture(o, calls = []) {
  o.engineManager.runTurn = options => {
    calls.push(options);
    return { result: Promise.resolve(completed), async cancel() {}, async forceKill() {},
      async steer() { return { supported: false }; }, async respondPermission() {}, async respondQuestion() {} };
  };
  return calls;
}

test("权限默认拒绝、跨引擎防提权与 relay 显式只读", () => {
  for (const provider of ["claude-code", "codex", "kimi-code", "antigravity", "opencode"]) {
    const ladder = listPermissionModesForProvider(provider);
    assert.ok(ladder.length >= 4);
    assert.equal(ladder.filter(mode => mode.danger).length, 1);
    for (const source of ["bypassPermissions", "full-access", "yolo", "always-proceed", "danger-full-access", "auto"])
      assert.equal(isDangerousPermissionMode(provider, normalizePermissionModeForProvider(provider, source, { crossEngine: true })), false);
    assert.equal(isDangerousPermissionMode(provider, normalizePermissionModeForProvider(provider, "unknown")), false);
  }
  assert.deepEqual(listPermissionModesForProvider("antigravity", { isNativeHost: true }).map(mode => [mode.value, mode.disabled]), [["host-default", true]]);
  assert.equal(normalizePermissionModeForProvider("codex", "bypassPermissions"), "auto");
  assert.equal(normalizePermissionModeForProvider("claude-code", "read-only", { crossEngine: true }), "plan");
  assert.equal(resolveRoleTarget({ presetKey: "advisor_codex" }).permissionMode, "read-only");
  assert.equal(resolveRoleTarget({ role: "test", target: { provider: "claude-code" } }).permissionMode, "auto");
  const custom = { custom_alpha: { group: "executor", provider: "claude-code", model: "claude-opus-5-5", permissionMode: "bypassPermissions" } };
  assert.throws(() => assertPresetTarget("missing", custom), { code: "UNKNOWN_PRESET" });
  assert.throws(() => assertPresetTarget("custom_alpha", custom, ["custom_alpha"]), { code: "PRESET_DELETED" });
  assert.equal(resolveRoleTarget({ presetKey: "custom_alpha", presets: custom, orchestrationMode: "relay", executionIntent: "read" }).permissionMode, "plan");
  assert.equal(resolveRoleTarget({ presetKey: "custom_alpha", presets: custom, orchestrationMode: "relay", executionIntent: "write" }).permissionMode, "bypassPermissions");
  assert.match(buildEffectivePrompt({ prompt: "检查", role: "advisor", orchestrationMode: "relay", executionIntent: "read" }), new RegExp(RELAY_READ_INTENT_TAG.trim()));
  assert.equal(buildEffectivePrompt({ prompt: "改代码", role: "executor", orchestrationMode: "relay", executionIntent: "write" }).includes(RELAY_READ_INTENT_TAG), false);
});

test("成员池、模式手册与配置 CAS 保留删除墓碑和执行组硬门禁", () => withProjectSandbox("roster-settings", dir => {
  assert.deepEqual(ORCHESTRATION_MODES, ["passthrough", "direct", "relay", "complex"]);
  assert.deepEqual(ORCHESTRATION_MODES.map(dispatchEnabledForMode), [false, false, true, true]);
  assert.deepEqual(Object.keys(DEFAULT_MEMBER_POOL), ["advisor", "executor", "reviewer"]);
  const settings = globalSettings(path.join(dir, "control"), project(dir, "repo"));
  assert.equal(settings.read().defaultOrchestrationMode, "direct");
  const key = "custom_alpha";
  assert.equal(validateCustomPresetKey(key), key);
  for (const invalid of ["ABc", "xy", "commander", "coordinator", "all", "__new_member__", "a?b"])
    assert.throws(() => validateCustomPresetKey(invalid), { code: "INVALID_PRESET_KEY" });
  let current = settings.save({ presets: { [key]: { label: "Alpha", group: "executor", provider: "codex", model: "gpt-test" } },
    modeProfiles: { relay: { executor: { enabledKeys: [key], preferredKey: key } } } });
  const revision = current.presetRevision;
  assert.throws(() => settings.save({ expectedPresetRevision: revision - 1, presets: {} }), { code: "PRESET_REVISION_CONFLICT" });
  current = settings.save({ expectedPresetRevision: revision, deletePresets: [key, "executor_codex", "advisor_kimi"] });
  assert.ok(current.deletedPresets.includes(key));
  assert.equal(current.modeProfiles.relay.executor.enabledKeys.includes(key), false);
  assert.throws(() => settings.save({ modeProfiles: { relay: { executor: { enabledKeys: [] } } } }), { code: "EXECUTOR_ROSTER_EMPTY" });
  current = settings.save({ presets: { [key]: { label: "reborn", group: "executor", provider: "codex", model: "gpt-test" } } });
  assert.equal(current.presets[key].label, "reborn");
  assert.equal(current.deletedPresets.includes(key), false);
  const defaults = globalSettings(path.join(dir, "defaults-control"), project(dir, "defaults")).read().modeProfiles;
  assert.deepEqual(defaults.relay.executor, DEFAULT_MODE_PROFILES.relay.executor);
  const active = mergeActivePresets({ executor_codex: { enabled: false } });
  assert.deepEqual(normalizeModeProfiles({ complex: { executor: { enabledKeys: ["executor_codex"], preferredKey: "executor_codex" } } }, active).complex.executor.enabledKeys, ["executor_codex"]);
  for (const mode of ["direct", "relay", "complex"]) {
    const text = buildModePlaybook({ orchestrationMode: mode, presetRevision: 4, presets: active });
    assert.match(text, new RegExp(`mode="${mode}" rev="4"`));
    assert.match(text, /自然融合白话汇报/);
    assert.ok(Buffer.byteLength(text) <= 1400);
  }
  assert.equal(normalizeOrchestrationMode("simple"), "relay");
  assert.equal(normalizeOrchestrationMode("custom:missing"), "complex");
}));

test("旧布尔与 SQLite 双列迁移、自愈和 revision 冲突", () => withProjectSandbox("policy-migration", dir => {
  const legacySettings = globalSettings(path.join(dir, "legacy-control"), project(dir, "legacy"), undefined, { defaultDispatchEnabled: true });
  assert.deepEqual([legacySettings.read().defaultOrchestrationMode, legacySettings.read().defaultDispatchEnabled], ["relay", true]);
  const file = path.join(dir, "legacy.sqlite");
  const legacy = new DatabaseSync(file);
  legacy.exec("CREATE TABLE conversation_policies (conversation_id TEXT PRIMARY KEY, dispatch_enabled INTEGER NOT NULL, policy_revision INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'explicit', updated_at INTEGER NOT NULL); INSERT INTO conversation_policies VALUES ('old',1,2,'legacy',1);");
  legacy.close();
  let db = openOrchestratorDb(file);
  try {
    assert.equal(db.getConversationPolicyRecord("old").orchestrationMode, "relay");
    assert.throws(() => db.setConversationPolicyRecord({ conversationId: "old", expectedPolicyRevision: 1, dispatchEnabled: false }), { code: "POLICY_REVISION_CONFLICT" });
    assert.throws(() => db.setConversationPolicyRecord({ conversationId: "conflict", orchestrationMode: "direct", dispatchEnabled: true }), { code: "ORCHESTRATION_POLICY_CONFLICT" });
    assert.equal(db.setConversationPolicyRecord({ conversationId: "old", expectedPolicyRevision: 2, orchestrationMode: "complex" }).policyRevision, 3);
  } finally { db.close(); }
  db = openOrchestratorDb(file);
  try { assert.equal(db.getConversationPolicyRecord("old").orchestrationMode, "complex"); }
  finally { db.close(); }
}));

const rpcReturns = {
  getBootstrap: { version: VERSION }, getConversationPolicy: { dispatchEnabled: false }, setConversationPolicy: { ok: true },
  listHealthIncidents: { incidents: [] }, dismissHealthIncident: { dismissedCount: 0 }, getCapabilities: { providers: [] },
  saveSettings: { providers: [] }, listThreads: { threads: [] }, listWorktrees: { worktrees: [] },
  listExtensionProviders: { customProviders: [] }, updateHostContext: { ok: true }, getEvents: { hasActiveRuns: false },
  systemUpdate: { state: "idle", currentVersion: VERSION },
};
const rpcRejects = {
  listProjectSpecs: [{ cwd: "relative" }, { code: "CWD_REJECTED" }], initProjectSpecs: [{ cwd: "relative" }, { code: "CWD_REJECTED" }],
  specCuration: [{}, { code: "INVALID_SPEC_CURATION_ACTION" }], delegateTask: [{ conversationId: "contract", task: "" }, /delegateTask/],
  delegateParallelBatch: [{ conversationId: "contract", tasks: [] }, /delegateParallelBatch/], getTaskStatus: [{}, /getTaskStatus/],
  cancelTask: [{ runId: "missing" }, /找不到要中断的任务或会话/], cancelThread: [{ runId: "missing" }, /找不到要中断的任务或会话/],
  launchThread: [{ cwd: "relative" }, { code: "CWD_REJECTED" }], deleteThread: [{}, /deleteThread/], archiveThread: [{}, /deleteThread/],
  readThread: [{}, /readThread/], sendToThread: [{ conversationId: "contract" }, /sendToThread/], manageQueue: [{ conversationId: "contract" }, /manageQueue/],
  configureThread: [{ conversationId: "contract" }, /configureThread/], retryRun: [{ conversationId: "contract" }, /retryRun/],
  respondRuntimeRequest: [{}, /找不到待处理的审批或提问请求/], runCodeReview: [{ conversationId: "contract", worktreePath: "relative" }, /worktreePath/],
  reviewCode: [{ conversationId: "contract", worktreePath: "relative" }, /worktreePath/], getWorktreeDiff: [{ worktreePath: "relative" }, /worktreePath/],
  integrateWorktree: [{ threadId: "missing" }, /拒绝从普通项目目录合并/], cleanupWorktree: [{ threadId: "missing" }, /拒绝清理普通项目目录/],
  getRuntimeCacheStatus: [{ workspace: "relative" }, { code: "CWD_REJECTED" }], cleanRuntimeCache: [{ cwd: "relative" }, { code: "CWD_REJECTED" }],
  probeExtensionProvider: [{}, /probeExtensionProvider/], saveExtensionProvider: [{}, /saveExtensionProvider/], removeExtensionProvider: [{}, /removeExtensionProvider/],
};

test("40 RPC 路由与实例隔离，异常路径不启动引擎", () => withProjectSandbox("orchestrator-contract", async dir => {
  const { o, cwd } = open(dir, "contract");
  try {
    const names = [...Object.keys(rpcReturns), ...Object.keys(rpcRejects)];
    assert.equal(names.length, 40);
    const facade = ["hasActiveRuns", "compactIdleProjects", "setStudioUrl", "getStudioUrl", "resolveConversationRoot", "matchesEventConversation", "subscribe", "handleRpc", "shutdown"];
    assert.deepEqual(Object.keys(o).sort(), [...names, ...facade, "version", "db", "engineManager"].sort());
    assert.equal(o.version, VERSION);
    assert.equal(o.cancelThread, o.cancelTask);
    assert.equal(o.reviewCode, o.runCodeReview);
    for (const [method, expected] of Object.entries(rpcReturns)) {
      const params = { dismissHealthIncident: { dismissAll: true }, listWorktrees: { conversationId: "empty" }, systemUpdate: { action: "status" } }[method];
      const actual = await o.handleRpc(method, params);
      for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, `${method}.${key}`);
    }
    await o.setConversationPolicy({ conversationId: "contract", workspace: cwd, orchestrationMode: "complex" });
    for (const [method, [params, expected]] of Object.entries(rpcRejects)) await assert.rejects(o.handleRpc(method, params), expected, method);
    await assert.rejects(o.handleRpc("notARoute"), { code: "METHOD_NOT_FOUND" });
    await assert.rejects(o.handleRpc("compactIdleProjects"), { code: "METHOD_NOT_FOUND" });
    await assert.rejects(o.handleRpc("systemUpdate"), { code: "INVALID_SYSTEM_UPDATE_ACTION" });
  } finally { await o.shutdown(); }
  const loads = [0, 0];
  const instances = [0, 1].map(index => createOrchestrator({ dataDir: path.join(dir, `control-${index}`), defaultStudioRoot: cwd,
    catalogLoader: async () => { loads[index]++; return offlineCatalog(); }, recoverStaleState: false, studioUrl: `initial-${index}` }));
  const [a, b] = instances;
  const aEvents = [], bEvents = [];
  const offs = [a.subscribe(event => aEvents.push(event.type)), b.subscribe(event => bEvents.push(event.type))];
  try {
    a.setStudioUrl("updated");
    await Promise.all(instances.map(instance => instance.getCapabilities()));
    assert.equal((await a.getBootstrap()).studioUrl, "updated");
    assert.equal((await b.getBootstrap()).studioUrl, "initial-1");
    assert.deepEqual(loads, [1, 1]);
    await a.saveSettings({ defaultDispatchEnabled: false });
    assert.deepEqual(aEvents, ["settings_updated"]);
    assert.deepEqual(bEvents, []);
  } finally { for (const off of offs) off(); await Promise.all(instances.map(instance => instance.shutdown())); }
}));

test("启动恢复保留存活外部与原生审批，只取消陈旧请求", () => withProjectSandbox("startup-recovery", async dir => {
  const workspace = project(dir, "repo");
  const options = { dataDir: path.join(dir, "control"), defaultStudioRoot: workspace, catalogLoader: offlineCatalog };
  const first = createOrchestrator({ ...options, recoverStaleState: false });
  try {
    for (const [id, ownerPid, isNativeHost] of [["foreign", process.ppid, false], ["native", undefined, true], ["stale", undefined, false]]) {
      const runId = `run-${id}`;
      first.db.upsertThread({ id, workspace, cwd: workspace, status: "waiting_approval", activeRunId: runId, meta: { isNativeHost } });
      first.db.upsertRun({ id: runId, threadId: id, status: "waiting_approval", meta: { ownerPid } });
      first.db.upsertRuntimeRequest({ id: `req-${id}`, threadId: id, runId, status: "pending" });
    }
  } finally { await first.shutdown(); }
  const reopened = createOrchestrator(options);
  try {
    for (const id of ["foreign", "native"]) {
      assert.equal(reopened.db.getThread(id).status, "waiting_approval");
      assert.equal(reopened.db.getRuntimeRequest(`req-${id}`).status, "pending");
    }
    assert.equal(reopened.db.getThread("stale").activeRunId, "");
    assert.equal(reopened.db.getRun("run-stale").status, "interrupted");
    assert.equal(reopened.db.getRuntimeRequest("req-stale").status, "cancelled");
  } finally { await reopened.shutdown(); }
}));

test("direct 零副作用、relay 池门控与 complex 评审克制提示", () => withProjectSandbox("mode-gates", async dir => {
  const { o, cwd } = open(dir, "repo", "direct");
  const calls = engineFixture(o);
  try {
    const untouched = await o.delegateTask({ conversationId: "direct", cwd, presetKey: "executor_codex", task: "blocked" });
    assert.deepEqual([untouched.code, untouched.sideEffects, untouched.activeMode.orchestrationMode], ["project_disabled", false, "direct"]);
    await o.saveSettings({ scope: "project", workspace: cwd, projectEnabled: true });
    const direct = await o.delegateTask({ conversationId: "direct", cwd, presetKey: "executor_codex", task: "blocked" });
    assert.equal(direct.code, "host_direct_only");
    assert.equal(calls.length, 0);
    await o.saveSettings({ defaultOrchestrationMode: "relay", modeProfiles: { relay: { executor: { enabledKeys: ["executor_codex", "executor_claude"], preferredKey: "executor_codex" } } } });
    await assert.rejects(o.delegateTask({ conversationId: "relay", cwd, presetKey: "executor_kimi", task: "blocked" }), { code: "PRESET_NOT_IN_MODE" });
    const named = await o.delegateTask({ conversationId: "relay", cwd, presetKey: "executor_kimi", allowDisabledPreset: true, task: "exception", mode: "wait" });
    assert.equal(o.db.getRun(named.runId).meta.temporaryOverride, true);
    const read = await o.delegateTask({ conversationId: "relay", cwd, task: "inspect", executionIntent: "read", mode: "wait" });
    assert.equal(o.db.getRun(read.runId).permissionMode, "read-only");
    await assert.rejects(o.runCodeReview({ conversationId: "relay", cwd }), { code: "MODE_REVIEW_NOT_ALLOWED" });
    await o.saveSettings({ defaultOrchestrationMode: "complex", modeProfiles: { complex: {
      advisor: { stageEnabled: false, enabledKeys: ["advisor_kimi"] }, reviewer: { stageEnabled: false, enabledKeys: ["reviewer"] },
    } } });
    await assert.rejects(o.delegateTask({ conversationId: "complex", cwd, role: "advisor", task: "blocked" }), { code: "STAGE_DISABLED" });
    assert.equal((await o.runCodeReview({ conversationId: "complex", cwd })).code, "review_stage_disabled");
    await o.saveSettings({ modeProfiles: { complex: { reviewer: { stageEnabled: true, enabledKeys: ["reviewer"], preferredKey: "reviewer" } } } });
    await o.runCodeReview({ cwd, conversationId: "complex", readOnly: true, wait: true });
    assert.match(calls.at(-1).prompt, /over-engineered abstractions/i);
    assert.match(calls.at(-1).prompt, /unrequested defensive allowlists/i);
  } finally { await o.shutdown(); }
}));

test("原生宿主派遣先返回票据，不建工区、不启动引擎且成员名稳定", () => withProjectSandbox("native-dispatch", async dir => {
  const { o, cwd } = open(dir, "repo", "complex");
  const presetKey = "advisor_argon_long_discovery_role";
  try {
    o.db.saveSettings({ presets: { [presetKey]: { group: "advisor", label: "军师 Argon", provider: "antigravity", model: "gemini-4-argon", effort: "high", isolation: "worktree" } },
      modeProfiles: { complex: { advisor: { enabledKeys: [presetKey] } } } });
    await o.setConversationPolicy({ conversationId: "root", workspace: cwd, orchestrationMode: "complex" });
    o.engineManager.runTurn = () => assert.fail("native dispatch must not start a managed turn");
    const result = await o.delegateTask({ conversationId: "root", cwd, presetKey, task: "核查边界" });
    assert.deepEqual([result.status, result.code, result.nativeKind], ["waiting_host_dispatch", "HOST_DISPATCH_REQUIRED", "swarm"]);
    assert.match(result.handoffId, /^hnd_/);
    assert.equal(result.hostAction.tool, "swarm");
    assert.equal(result.hostAction.args.name, swarmMemberName(presetKey));
    assert.equal(result.hostAction.args.workspace, "share");
    assert.equal(result.hostAction.args.brief.startsWith("核查边界"), true);
    assert.equal(o.db.listThreads({ includeSubagents: true }).length, 0);
  } finally { await o.shutdown(); }
}));

test("陌生空白项目零注入零写盘，显式接管后才建项目库", () => withProjectSandbox("zero-touch", async dir => {
  const cwd = project(dir, "blank");
  const { o } = open(dir, "default", "direct");
  const conversationId = "blank-root";
  try {
    const direct = await o.getConversationPolicy({ conversationId, workspace: cwd, syncHostPlaybook: true });
    assert.deepEqual([direct.source, direct.orchestrationMode, direct.playbookInject], ["default", "direct", null]);
    const passive = await o.setConversationPolicy({ conversationId, workspace: cwd, orchestrationMode: "passthrough" });
    assert.equal(passive.conversationPolicy.projectEnabled, false);
    assert.equal(o.db.getConversationPolicyRecord(conversationId), null);
    assert.deepEqual((await o.getBootstrap({ conversationId, workspace: cwd })).threads, []);
    assert.equal(fs.existsSync(path.join(cwd, ".agent-tower")), false);
    await o.setConversationPolicy({ conversationId, workspace: cwd, orchestrationMode: "relay" });
    const relay = await o.getBootstrap({ conversationId, workspace: cwd });
    assert.equal(relay.projectConfig.enabled, true);
    assert.equal(fs.existsSync(path.join(cwd, ".agent-tower", "conversations", "tower.sqlite")), true);
  } finally { await o.shutdown(); }
}));

test("项目阵容 CAS、跨项目批次路由与全局模板恢复相互隔离", () => withProjectSandbox("project-roster", async dir => {
  const a = project(dir, "a"), b = project(dir, "b");
  const { o } = open(dir, "default");
  const preset = label => ({ group: "executor", provider: "codex", model: "gpt-base", label });
  try {
    const global = await o.saveSettings({ presets: { executor_test: preset("global") }, defaultOrchestrationMode: "complex" });
    const saved = await Promise.all([[a, "A"], [b, "B"]].map(([workspace, label]) => o.saveSettings({
      workspace, presets: { executor_test: { label, model: "gpt-" + label.toLowerCase() } },
      modeProfiles: { complex: { executor: { enabledKeys: ["executor_test"] } } }, expectedPresetRevision: global.presetRevision,
    })));
    assert.deepEqual(saved.map(result => result.presets.executor_test.label), ["A", "B"]);
    for (const result of saved) {
      assert.equal(result.projectConfig.rosterCustomized, true);
      assert.equal(result.globalTemplate.presets.executor_test.label, "global");
    }
    await assert.rejects(o.saveSettings({ scope: "project", workspace: a, expectedPresetRevision: 0, presets: {} }), { code: "PRESET_REVISION_CONFLICT" });
    engineFixture(o);
    await o.delegateParallelBatch({ conversationId: "mixed", mode: "wait_all", tasks: [
      { cwd: a, presetKey: "executor_test", task: "A" }, { cwd: b, presetKey: "executor_test", task: "B" },
    ] });
    assert.deepEqual(o.db.listThreads({ includeSubagents: true }).filter(thread => thread.presetKey === "executor_test").map(thread => thread.model).sort(), ["gpt-a", "gpt-b"]);
    const reset = await o.saveSettings({ action: "resetProjectToGlobal", workspace: b });
    assert.equal(reset.projectConfig.rosterSource, "global_template");
    assert.equal(reset.presets.executor_test.label, "global");
    await o.saveSettings({ scope: "global", presets: { executor_test: { label: "global-v2" } } });
    assert.equal((await o.getCapabilities({ workspace: b })).presets.executor_test.label, "global-v2");
    assert.equal((await o.getCapabilities({ workspace: a })).presets.executor_test.label, "A");
  } finally { await o.shutdown(); }
}));
