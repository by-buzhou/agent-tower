import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_MEMBER_POOL, DEFAULT_MODE_PROFILES, DEFAULT_ROLE_PRESETS, ORCHESTRATION_MODES,
  assertPresetTarget, buildInitialRosterFromProbe, buildModePlaybook, dispatchEnabledForMode,
  isDangerousPermissionMode, listPermissionModesForProvider, mergeActivePresets, modeRosterSummary,
  normalizeModeProfiles, normalizeOrchestrationMode, normalizePermissionModeForProvider,
  resolveRoleTarget, swarmMemberName, validateCustomPresetKey,
} from "../../core/catalog.mjs";
import { openOrchestratorDb } from "../../core/db.mjs";
import { globalSettings } from "../../core/global-settings.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { buildEffectivePrompt, buildExternalWaitHint, RELAY_READ_INTENT_TAG } from "../../core/orchestrator/helpers.mjs";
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

test("原生终审只读前置硬拒派且代派正文携带完整审改指令且不重复注入审查文件块", () => withProjectSandbox("native-review-fix", async dir => {
  const { o, cwd } = open(dir, "native-review-repo", "complex");
  const presetKey = "reviewer_native_argon";
  const conversationId = "de500000-1111-4111-8111-111111111111";
  const child = "de600000-1111-4111-8111-111111111111";
  const appDataDir = path.join(dir, "host");
  fs.mkdirSync(appDataDir);
  o.updateHostContext({ appDataDir });
  const args = { conversationId, cwd, presetKey };
  try {
    o.db.saveSettings({
      presets: { [presetKey]: { group: "reviewer", label: "原生评审官", provider: "antigravity", model: "gemini-4-argon", effort: "high" } },
      modeProfiles: { complex: { reviewer: { stageEnabled: true, enabledKeys: [presetKey, "reviewer"], preferredKey: presetKey } } },
    });
    await o.setConversationPolicy({ conversationId, workspace: cwd, orchestrationMode: "complex" });
    o.engineManager.runTurn = () => assert.fail("native review must not start a managed turn");

    await assert.rejects(
      o.runCodeReview({ ...args, readOnly: true }),
      { code: "READ_ONLY_UNSUPPORTED" },
    );
    assert.equal(o.db.listThreads({ includeSubagents: true }).length, 0, "只读不支持的原生评审官被拒前不得生成票据或成员线程");

    fs.writeFileSync(path.join(cwd, "uncommitted-review-fixture.txt"), "dirty change for snapshot\n");
    const result = await o.runCodeReview({ ...args, scope: "uncommitted" });
    assert.equal(result.code, "HOST_DISPATCH_REQUIRED");
    assert.equal(result.hostAction.tool, "swarm");
    const brief = result.hostAction.args.brief;
    assert.match(brief, /Defect-First/);
    assert.match(brief, /运行语法检查与相关自动化测试/);
    assert.ok(!brief.includes("<agent_tower_review_files>"), "原生 brief 不得重复拼入审查文件块");
    assert.ok(String(result.reviewFilesBlock || "").includes("<agent_tower_review_files>"), "审查文件块仍应写入回执供认领时 dynamicPrompt 注入");
    const swarm = path.join(appDataDir, "brain", conversationId, ".system_generated", "swarm");
    fs.mkdirSync(swarm, { recursive: true });
    fs.writeFileSync(path.join(swarm, "members.json"), JSON.stringify({ members: {
      coordinator: { role: "coordinator", conversation_id: conversationId },
      [result.hostAction.args.name]: { role: "worker", conversation_id: child, wake_mode: "mentions" },
    } }));
    const hook = () => o.getConversationPolicy({ conversationId: child, workspace: cwd, appDataDir, syncHostPlaybook: true });
    const injected = (await hook()).playbookInject;
    assert.equal(injected.split("<agent_tower_review_files>").length, 2);
    assert.ok(injected.includes("uncommitted-review-fixture.txt"));
    assert.equal((await hook()).playbookInject, null);
    const branch = await o.runCodeReview({ ...args, reviewMode: "review_and_fix", scope: "branch", baseBranch: "stable", prompt: "检查分支差异" });
    assert.equal(branch.hostAction.tool, "post_message");
    assert.match(branch.hostAction.args.text, /current branch against stable[\s\S]*检查分支差异/);
    const commit = await o.runCodeReview({ ...args, scope: "commit", commitSha: "HEAD", prompt: "检查提交" });
    assert.match(commit.hostAction.args.text, /commit HEAD[\s\S]*检查提交/);

    const calls = engineFixture(o);
    const external = await o.runCodeReview({ ...args, presetKey: "reviewer", prompt: "检查重试", wait: true });
    assert.equal(calls.at(-1).prompt.split("<agent_tower_review_files>").length, 2);
    const retry = await o.retryRun({ threadId: external.threadId, presetKey });
    assert.match(retry.hostAction.args.text, /Defect-First[\s\S]*检查重试/);
    assert.ok(!retry.hostAction.args.text.includes("<agent_tower_review_files>"));
    assert.ok((await hook()).playbookInject.includes("uncommitted-review-fixture.txt"));
    const diagnostic = await o.runCodeReview({ ...args, presetKey: "reviewer", readOnly: true, wait: true });
    await assert.rejects(o.retryRun({ threadId: diagnostic.threadId, presetKey }), { code: "READ_ONLY_UNSUPPORTED" });
    await o.retryRun({ threadId: diagnostic.threadId, presetKey: "reviewer", wait: true });
    assert.equal(calls.at(-1).permissionMode, "read-only");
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

test("backgroundExternalWait 默认关闭、全局作用域门禁与 Playbook 零增量契约", () => withProjectSandbox("bg-wait-settings", dir => {
  const control = path.join(dir, "bg-control");
  const repo = project(dir, "bg-repo");
  const store = globalSettings(control, repo);
  assert.equal(store.read().backgroundExternalWait, false);
  assert.throws(() => store.save({ scope: "project", workspace: repo, backgroundExternalWait: true }), { code: "SETTINGS_SCOPE_CONFLICT" });
  assert.throws(() => store.save({ scope: "project", workspace: repo, projectEnabled: true, backgroundExternalWait: true }), { code: "SETTINGS_SCOPE_CONFLICT" });
  for (const projectPatch of [{ action: "resetProjectToGlobal" }, { projectExternalSessionMode: "hidden" }]) {
    assert.throws(() => store.save({ workspace: repo, ...projectPatch, backgroundExternalWait: true }), { code: "SETTINGS_SCOPE_CONFLICT" });
  }
  assert.equal(store.read().backgroundExternalWait, false);

  store.save({ scope: "global", backgroundExternalWait: true });
  assert.equal(store.read().backgroundExternalWait, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(control, "global-settings.json"), "utf8")).backgroundExternalWait, true);
  assert.equal(globalSettings(control, repo).read().backgroundExternalWait, true);
  store.save({ backgroundExternalWait: "yes" });
  assert.equal(store.read().backgroundExternalWait, false);

  for (const mode of ["relay", "complex"]) {
    const base = buildModePlaybook({ orchestrationMode: mode, presetRevision: 2 });
    assert.equal(buildModePlaybook({ orchestrationMode: mode, presetRevision: 2, backgroundExternalWait: false }), base);
    const on = buildModePlaybook({ orchestrationMode: mode, presetRevision: 2, backgroundExternalWait: true });
    assert.match(on, /外部等待=零耗后台/);
    assert.match(on, /run_command\(WaitMsBeforeAsync:500\)/);
    assert.ok(Buffer.byteLength(on) <= 1400);
  }
  for (const mode of ["direct", "passthrough"]) {
    assert.doesNotMatch(buildModePlaybook({ orchestrationMode: mode, backgroundExternalWait: true }), /零耗后台/);
  }

  assert.deepEqual(buildExternalWaitHint(["task_a"], { enabled: false }), {});
  assert.deepEqual(buildExternalWaitHint(["bad id!"], { enabled: true }), {});
  const hint = buildExternalWaitHint(["task_a", "task_b"], { enabled: true, dataDir: path.join(dir, "other-control") });
  assert.equal(hint.waitMode, "background");
  assert.ok(hint.waitCommand.includes("core/wait-tasks.mjs") && hint.waitCommand.includes("task_a") && hint.waitCommand.includes("task_b"));
  assert.match(hint.next, /run_command/);
}));

test("开启 backgroundExternalWait 后 PreInvocation 同步与异步派发/评审回执附带等待命令", () => withProjectSandbox("bg-wait-dispatch", async dir => {
  const { o, cwd } = open(dir, "bg-dispatch-repo", "complex");
  const events = [];
  const offEvent = o.subscribe(event => events.push(event));
  const deferreds = [];
  o.engineManager.runTurn = options => {
    const d = Promise.withResolvers();
    deferreds.push(d);
    if (options.prompt.includes("complete-immediately")) {
      d.resolve(completed);
    }
    return { result: d.promise, async cancel() { d.resolve({ status: "interrupted", assistantText: "stopped" }); },
      async forceKill() {}, async steer() { return { supported: false }; }, async respondPermission() {}, async respondQuestion() {} };
  };
  try {
    await o.saveSettings({ scope: "project", workspace: cwd, projectEnabled: true });
    o.db.saveSettings({ modeProfiles: { complex: { reviewer: { stageEnabled: true, enabledKeys: ["reviewer"], preferredKey: "reviewer" } } } });
    await assert.rejects(o.saveSettings({ scope: "project", workspace: cwd, backgroundExternalWait: true }), { code: "SETTINGS_SCOPE_CONFLICT" });

    const offCaps = await o.getBootstrap({ conversationId: "bg-boot", workspace: cwd });
    assert.equal(offCaps.settings.backgroundExternalWait, false);

    const piParams = { conversationId: "bg-pi-root", workspace: cwd, syncHostPlaybook: true };
    const pi0 = await o.getConversationPolicy(piParams);
    assert.ok(pi0.playbookInject && !pi0.playbookInject.includes("零耗后台"));
    assert.equal((await o.getConversationPolicy(piParams)).playbookInject, null);

    const savedOn = await o.saveSettings({ scope: "global", backgroundExternalWait: true });
    assert.equal(savedOn.settings.backgroundExternalWait, true);
    assert.ok(events.some(e => e.type === "settings_updated" && e.settings?.backgroundExternalWait === true));
    assert.equal((await o.getBootstrap({ conversationId: "bg-boot", workspace: cwd })).settings.backgroundExternalWait, true);
    const piOn = await o.getConversationPolicy(piParams);
    assert.ok(piOn.playbookInject && piOn.playbookInject.includes("外部等待=零耗后台"));
    assert.equal((await o.getConversationPolicy(piParams)).playbookInject, null);

    await o.saveSettings({ scope: "global", backgroundExternalWait: false });
    const piOff = await o.getConversationPolicy(piParams);
    assert.ok(piOff.playbookInject && !piOff.playbookInject.includes("零耗后台"));

    const asyncOff = await o.delegateTask({ conversationId: "bg-d-off", cwd, presetKey: "executor_codex", task: "async off" });
    assert.ok(!("waitMode" in asyncOff) && !("waitCommand" in asyncOff));
    assert.match(asyncOff.next, /task_status/);
    const batchOff = await o.delegateParallelBatch({ conversationId: "bg-b-off", tasks: [
      { cwd, presetKey: "executor_codex", task: "batch off 1" }, { cwd, presetKey: "executor_codex", task: "batch off 2" },
    ] });
    assert.ok(!("waitMode" in batchOff) && batchOff.tasks.every(r => !("waitMode" in r)));
    const reviewOff = await o.runCodeReview({ conversationId: "bg-r-off", cwd, readOnly: true, wait: false });
    assert.ok(!("waitMode" in reviewOff) && !("waitCommand" in reviewOff));

    await o.saveSettings({ scope: "global", backgroundExternalWait: true });
    const single = await o.delegateTask({ conversationId: "bg-d-on", cwd, presetKey: "executor_codex", task: "async on" });
    assert.equal(single.waitMode, "background");
    assert.ok(single.waitCommand.includes("core/wait-tasks.mjs") && single.waitCommand.includes(single.taskId));
    assert.match(single.next, /run_command/);

    const batch = await o.delegateParallelBatch({ conversationId: "bg-b-on", tasks: [
      { cwd, presetKey: "executor_codex", task: "batch on 1" }, { cwd, presetKey: "executor_codex", task: "batch on 2" },
    ] });
    assert.equal(batch.waitMode, "background");
    assert.ok(batch.waitCommand.includes(batch.tasks[0].taskId) && batch.waitCommand.includes(batch.tasks[1].taskId));
    assert.match(batch.next, /run_command/);
    const nativeKey = "advisor_wait_native";
    o.db.saveSettings({ presets: { [nativeKey]: { group: "advisor", label: "原生军师", provider: "antigravity", model: "gemini-4-argon" } },
      modeProfiles: { complex: { advisor: { stageEnabled: true, enabledKeys: [nativeKey] } } } });
    const mixed = await o.delegateParallelBatch({ conversationId: "bg-mixed", cwd, tasks: [
      { presetKey: nativeKey, task: "native" }, { presetKey: "executor_codex", task: "external" },
    ] });
    assert.equal(mixed.hostActions.length, 1);
    assert.equal(mixed.tasks[0].code, "HOST_DISPATCH_REQUIRED");
    assert.ok(!mixed.tasks[0].waitCommand && !mixed.waitCommand.includes(mixed.tasks[0].handoffId));
    assert.equal(mixed.waitCommand, mixed.tasks[1].waitCommand);

    const review = await o.runCodeReview({ conversationId: "bg-r-on", cwd, readOnly: true, wait: false });
    assert.equal(review.waitMode, "background");
    assert.ok(review.waitCommand.includes(review.taskId));

    const launched = await o.launchThread({ conversationId: "bg-l-on", cwd, role: "executor", presetKey: "executor_codex", message: "launch async" });
    assert.equal(o.db.getThread(launched.threadId).meta.memberLabel, DEFAULT_ROLE_PRESETS.executor_codex.label);
    assert.equal(launched.waitMode, "background");
    assert.ok(launched.waitCommand.includes(launched.threadId));
    const idleLaunch = await o.launchThread({ conversationId: "bg-l-idle", cwd, role: "executor", presetKey: "executor_codex" });
    assert.ok(!("waitMode" in idleLaunch));
    const follow = await o.sendToThread({ conversationId: "bg-s-on", threadId: idleLaunch.threadId, message: "follow async" });
    assert.equal(follow.action, "started");
    assert.equal(follow.waitMode, "background");
    assert.ok(follow.waitCommand.includes(follow.threadId));

    const timedOut = await o.delegateTask({ conversationId: "bg-wt-on", cwd, presetKey: "executor_codex", task: "wait timeout", mode: "wait", timeoutMs: 1000 });
    assert.equal(timedOut.waitTimedOut, true);
    assert.equal(timedOut.waitMode, "background");

    const done = await o.delegateTask({ conversationId: "bg-wd-on", cwd, presetKey: "executor_codex", task: "complete-immediately", mode: "wait", timeoutMs: 2000 });
    assert.equal(done.status, "completed");
    assert.ok(!("waitMode" in done));
    const continued = await o.sendToThread({ threadId: done.threadId, message: "another question", freshContext: true });
    const waitId = continued.waitCommand.split(" ").at(-1);
    const status = await o.getTaskStatus({ taskId: waitId, wait: false });
    assert.equal(status.status, "running", "续聊命令不能读回原工单的旧报告");
    deferreds.at(-1).resolve({ ...completed, assistantText: "follow-up result" });
    const followResult = await o.getTaskStatus({ taskId: waitId, wait: true, timeoutMs: 3000 });
    assert.equal(followResult.finalReport, "follow-up result");
    assert.equal((await o.getTaskStatus({ taskId: done.taskId })).finalReport, completed.assistantText);
    const replayArgs = { conversationId: "bg-replay", cwd, presetKey: "executor_codex", task: "replay", clientRequestId: "bg-once" };
    const first = await o.delegateTask(replayArgs);
    assert.ok(first.waitCommand);
    await o.saveSettings({ scope: "global", backgroundExternalWait: false });
    const replay = await o.delegateTask(replayArgs);
    assert.equal(replay.runId, first.runId);
    assert.ok(!("waitCommand" in replay) && !("waitMode" in replay));
    assert.match(replay.next, /^Call task_status/);
  } finally {
    for (const d of deferreds) d.resolve(completed);
    offEvent();
    await o.shutdown();
  }
}));

test("默认称谓精简、首次探针建议名与存量名称不被覆盖", () => withProjectSandbox("clean-default-labels", dir => {
  const expectedLabels = {
    commander: "主会话", advisor_kimi: "军师 · Kimi", advisor_codex: "军师 · Codex", advisor_claude: "军师 · Claude",
    executor_kimi: "执行 · Kimi", executor_codex: "执行 · Codex", executor_claude: "执行 · Claude", executor_hydrogen: "执行 · Antigravity",
    reviewer: "评审 · Codex", curator_codex: "规范维护 · Codex",
  };
  for (const [key, label] of Object.entries(expectedLabels)) {
    assert.equal(DEFAULT_ROLE_PRESETS[key].label, label);
    assert.equal(DEFAULT_ROLE_PRESETS[key].title, label);
  }
  const probe = buildInitialRosterFromProbe({
    binaries: { codex: { command: "codex", resolvedPath: "/bin/codex" }, "kimi-code": { command: "kimi", resolvedPath: "/bin/kimi" } },
    catalog: { providers: [
      { id: "codex", displayName: "Codex", models: [{ slug: "gpt-test", name: "gpt-test" }] },
      { id: "kimi-code", displayName: "Kimi Code", models: [{ slug: "k3", name: "k3" }] },
    ] },
  });
  assert.equal(probe.presets.executor_codex.label, "执行 · Codex");
  assert.equal(probe.presets.advisor_kimi.label, "军师 · Kimi Code");
  assert.equal(probe.presets.reviewer_codex.label, "评审 · Codex");
  assert.equal(probe.presets.curator_codex.label, "规范维护 · Codex");

  const control = path.join(dir, "ctl");
  const repo = project(dir, "repo");
  const store = globalSettings(control, repo);
  store.save({ scope: "global", presets: { executor_codex: { label: "用户原有自定义名", title: "用户原有自定义名" } } });
  assert.equal(globalSettings(control, repo).read().presets.executor_codex.label, "用户原有自定义名");
  const legacyActive = mergeActivePresets({ executor_codex: { label: "历史落盘旧名" } }, [], { rosterVersion: 2 });
  assert.equal(legacyActive.executor_codex.label, "历史落盘旧名");
}));

test("恢复跟随全局后，旧项目草稿不能覆盖全局刚取消的星标", () => withProjectSandbox("roster-floor", dir => {
  const repo = project(dir, "repo");
  const store = globalSettings(path.join(dir, "control"), repo);
  store.save({ scope: "project", workspace: repo, presets: { executor_codex: { description: "项目备注" } } });
  store.save({ action: "resetProjectToGlobal", workspace: repo });
  const stale = store.read(repo);
  assert.equal(stale.modeProfiles.relay.executor.preferredKey, "executor_claude");
  store.save({ scope: "global", modeProfiles: { relay: { executor: { preferredKey: null } } } });
  assert.throws(() => store.save({ scope: "project", workspace: repo, expectedPresetRevision: stale.presetRevision,
    modeProfiles: stale.modeProfiles }), { code: "PRESET_REVISION_CONFLICT" });
  assert.equal(store.read(repo).modeProfiles.relay.executor.preferredKey, null);
}));

test("显式 preferredKey:null 落盘重读稳定为 null，显式 presetKey 与省略兜底均可派发", () => withProjectSandbox("nullable-preferred", async dir => {
  const control = path.join(dir, "null-ctl");
  const repo = project(dir, "null-repo");
  const store = globalSettings(control, repo);
  const saved = store.save({
    scope: "global",
    modeProfiles: {
      relay: { executor: { enabledKeys: ["executor_codex", "executor_kimi"], preferredKey: null } },
      complex: {
        executor: { enabledKeys: ["executor_codex", "executor_kimi"], preferredKey: "" },
        reviewer: { enabledKeys: ["reviewer"], preferredKey: null },
        curator: { enabledKeys: ["curator_codex"], preferredKey: null },
      },
    },
  });
  assert.equal(saved.modeProfiles.relay.executor.preferredKey, null);
  assert.equal(saved.modeProfiles.complex.executor.preferredKey, null);
  assert.equal(saved.relayTargetPresetKey, null);
  const reloaded = globalSettings(control, repo).read();
  assert.equal(reloaded.modeProfiles.relay.executor.preferredKey, null);
  assert.equal(reloaded.modeProfiles.complex.executor.preferredKey, null);
  assert.equal(reloaded.modeProfiles.complex.reviewer.preferredKey, null);
  assert.equal(reloaded.modeProfiles.complex.curator.preferredKey, null);
  assert.equal(reloaded.relayTargetPresetKey, null);

  const rawFile = JSON.parse(fs.readFileSync(path.join(control, "global-settings.json"), "utf8"));
  rawFile.relayTargetPresetKey = "executor_kimi";
  fs.writeFileSync(path.join(control, "global-settings.json"), JSON.stringify(rawFile));
  assert.equal(globalSettings(control, repo).read().modeProfiles.relay.executor.preferredKey, null, "旧 relayTargetPresetKey 不得复活覆盖显式 null");

  store.save({ scope: "project", workspace: repo, modeProfiles: { relay: { executor: { enabledKeys: ["executor_codex"], preferredKey: null } } } });
  assert.equal(globalSettings(control, repo).read(repo).modeProfiles.relay.executor.preferredKey, null);
  store.save({ action: "syncProjectToGlobal", workspace: repo });
  store.save({ action: "resetProjectToGlobal", workspace: repo });
  const reset = globalSettings(control, repo).read(repo);
  assert.equal(reset.modeProfiles.relay.executor.preferredKey, null);
  assert.equal(reset.modeProfiles.complex.curator.preferredKey, null);
  assert.equal(resolveRoleTarget({ role: "curator", presets: reset.presets, modeProfiles: reset.modeProfiles }).permissionMode, "read-only");

  const legacy = normalizeModeProfiles({ relay: { executor: { enabledKeys: ["executor_codex", "executor_kimi"] } } }, DEFAULT_ROLE_PRESETS, { relayTargetPresetKey: "executor_kimi" });
  assert.equal(legacy.relay.executor.preferredKey, "executor_kimi", "未声明 preferredKey 的老配置仍按 legacy 迁移");

  const { o, cwd } = open(dir, "dispatch-null-star", "relay");
  const calls = engineFixture(o, []);
  try {
    await o.saveSettings({
      scope: "global", defaultOrchestrationMode: "relay",
      presets: { executor_kimi: { label: "自定义 Kimi 执行" } },
      modeProfiles: { relay: { executor: { enabledKeys: ["executor_codex", "executor_kimi"], preferredKey: null } } },
    });
    await o.setConversationPolicy({ conversationId: "ns-conv", workspace: cwd, orchestrationMode: "relay" });
    const named = await o.delegateTask({ conversationId: "ns-conv", cwd, presetKey: "executor_kimi", task: "指定成员任务", mode: "wait" });
    assert.equal(named.status, "completed");
    const namedThread = o.db.getThread(named.threadId);
    assert.equal(namedThread.presetKey, "executor_kimi");
    assert.equal(namedThread.meta.memberName, "executor_kimi");
    assert.equal(namedThread.meta.memberLabel, "自定义 Kimi 执行");

    const fallback = await o.delegateTask({ conversationId: "ns-conv-fallback", cwd, task: "省略成员兜底任务", mode: "wait" });
    assert.equal(fallback.status, "completed");
    const fallbackThread = o.db.getThread(fallback.threadId);
    assert.equal(fallbackThread.presetKey, "executor_codex");
    assert.equal(fallbackThread.meta.memberLabel, DEFAULT_ROLE_PRESETS.executor_codex.label);
    assert.equal(calls.length, 2);
    await o.setConversationPolicy({ conversationId: "ns-review", workspace: cwd, orchestrationMode: "complex" });
    o.db.saveSettings({ scope: "project", workspace: cwd, modeProfiles: { complex: { reviewer: { preferredKey: null } } } });
    const review = await o.runCodeReview({ conversationId: "ns-review", cwd, mode: "wait" });
    assert.equal(o.db.getThread(review.threadId).presetKey, "reviewer");
    assert.equal(o.db.getSettings(cwd).modeProfiles.complex.reviewer.preferredKey, null);
  } finally { await o.shutdown(); }
}));

test("备注清洗持久化、允许清空并进入 modeRosterSummary 与 Playbook 预算降级", () => withProjectSandbox("preset-description", dir => {
  const control = path.join(dir, "desc-ctl");
  const repo = project(dir, "desc-repo");
  const store = globalSettings(control, repo);
  const longDesc = "  擅长后端事务\n\u0007与 安全审计，" + "甲".repeat(240);
  store.save({ scope: "global", presets: { executor_codex: { description: longDesc } } });
  const cleaned = globalSettings(control, repo).read().presets.executor_codex.description;
  assert.ok(cleaned.startsWith("擅长后端事务 与 安全审计"));
  assert.ok(!/[\p{Cc}]/u.test(cleaned));
  assert.equal(Array.from(cleaned).length, 200);

  store.save({ scope: "project", workspace: repo, presets: { executor_codex: { description: "项目专属备注" } } });
  assert.equal(store.read(repo).presets.executor_codex.description, "项目专属备注");
  assert.equal(store.read().presets.executor_codex.description, cleaned);
  store.save({ scope: "project", workspace: repo, presets: { executor_codex: { description: "" } } });
  assert.equal(globalSettings(control, repo).read(repo).presets.executor_codex.description, "");

  const desc = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十12345";
  const summary = modeRosterSummary({ enabledKeys: ["executor_codex"], preferredKey: null }, { executor_codex: { ...DEFAULT_ROLE_PRESETS.executor_codex, description: desc } });
  assert.ok(summary.includes(desc), "40 字内备注完整进入摘要");
  assert.ok(!summary.includes("★"));
  const pb1 = buildModePlaybook({ orchestrationMode: "complex", presetRevision: 3,
    presets: { executor_codex: { ...DEFAULT_ROLE_PRESETS.executor_codex, label: "自定义甲", description: "擅长数据库迁移" } },
    modeProfiles: { complex: { executor: { enabledKeys: ["executor_codex"], preferredKey: null }, reviewer: { stageEnabled: false, enabledKeys: [] } } } });
  const pb2 = buildModePlaybook({ orchestrationMode: "complex", presetRevision: 3,
    presets: { executor_codex: { ...DEFAULT_ROLE_PRESETS.executor_codex, label: "自定义甲", description: "擅长前端交互还原" } },
    modeProfiles: { complex: { executor: { enabledKeys: ["executor_codex"], preferredKey: null }, reviewer: { stageEnabled: false, enabledKeys: [] } } } });
  assert.ok(pb1.includes("擅长数据库迁移") && !pb2.includes("擅长数据库迁移"));
  assert.notEqual(pb1, pb2, "备注变化驱动 Playbook 内容刷新");
  assert.match(pb1, /无★按备注\/专长\/空闲选人/);
  assert.ok(!pb1.includes("★自定义甲"));

  const crowd = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`exec_long_${i}`, {
    ...DEFAULT_ROLE_PRESETS.executor_codex, label: `超长成员显示名称用于触发降级策略的第${i}号成员`,
    description: "这是一段用于压测作战手册字节预算的超长成员备注说明文本，长度控制在四十个字符左右，避免无谓膨胀。",
  }]));
  const keys = Object.keys(crowd);
  const crowdedPb = buildModePlaybook({ orchestrationMode: "relay", presets: crowd, modeProfiles: { relay: { executor: { enabledKeys: keys, preferredKey: keys[0] } } } });
  assert.ok(Buffer.byteLength(crowdedPb) <= 1400, `拥挤阵容 Playbook 必须 <=1400B，实际 ${Buffer.byteLength(crowdedPb)}`);
  for (const key of keys) assert.ok(crowdedPb.includes(key), "降级时仍保留全部成员路由");
}));
