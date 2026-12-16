import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startCoreDaemon } from "../../core/daemon.mjs";
import { daemonRpc, ensureDaemon, isPidAlive, readDaemonLease } from "../../core/daemon-client.mjs";
import { runGenericAcpTurn } from "../../core/engines/generic-acp.mjs";
import { runKimiTurn } from "../../core/engines/kimi-acp.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { RUNTIME_WHITELIST, createUpdater, installedRuntime, runtimeTreeHash, updatePath,
  writeUpdateRecord } from "../../core/updater.mjs";
import { offlineCatalog } from "../helpers/fixtures.mjs";
import { runTestWorker, within } from "../helpers/process.mjs";
import { repoRoot, withProjectSandbox } from "../helpers/sandbox.mjs";
import { once } from "node:events";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { BUILTIN_EXTENSION_TEMPLATES, assertPresetStrictFields, buildInitialRosterFromProbe,
  getExtensionCandidatePaths, listExtensionTemplates, loadProviderCatalogs,
  normalizeProviderId, resolveRoleTarget, sanitizeExtensionProviderConfig } from "../../core/catalog.mjs";
import { globalSettings } from "../../core/global-settings.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { stage } from "../../scripts/publish-plugin.mjs";
import { MCP_TOOLS, executeMcpToolCall } from "../../sidecars/studio/mcp-entry.mjs";
import { syncBuiltinESMExports } from "node:module";
import { isMainModule, isOsMetadataJunk } from "../../core/storage-paths.mjs";
import { detectCommandOnSystem } from "../../core/engines/proc-utils.mjs";
import { resolveDshBinary, resolveZCodeBinary } from "../../core/engines/index.mjs";
import { resolveNodeBinary, writeFakeRpcScript } from "../helpers/fake-rpc.mjs";

function workspace(dir, name) {
  const cwd = path.join(dir, name);
  fs.mkdirSync(cwd);
  return cwd;
}

function write(root, relative, text) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return file;
}

function openTower(dir, cwd, catalogLoader = offlineCatalog) {
  return createOrchestrator({
    dataDir: path.join(dir, "control"),
    defaultStudioRoot: cwd,
    catalogLoader,
    recoverStaleState: false,
  });
}
const updating = { code: "DAEMON_UPDATING" };
const sha = "a".repeat(64);
const fixture = (name, action) => withProjectSandbox(name, async dir => {
  const cwd = workspace(dir, "repo");
  const dataDir = path.join(dir, "control");
  // These offline fixtures exercise project settings and routing in a non-Git workspace.
  const saved = process.env.PATH;
  process.env.PATH = cwd;
  try { await action({ cwd, dataDir, dir, defaultStudioRoot: cwd, catalogLoader: offlineCatalog }); }
  finally { process.env.PATH = saved; }
});

function registerCatalogTests() {
test("预设跨实例重载，角色合并与严格字段冲突", () => withProjectSandbox("settings", async dir => {
  const [a, b] = [1, 2].map(() => globalSettings(path.join(dir, "control"), dir));
  const advisor = { provider: "claude-code", model: "claude-sonnet-5-5", effort: "high", permissionMode: "auto", interactionMode: "default" };
  a.save({ presets: { advisor_claude: advisor } });
  assert.equal(b.read().presetRevision, 1);
  b.save({ presets: { executor_kimi: { effort: "max", permissionMode: "yolo" } } });
  const { presets, presetRevision } = a.read(), catalog = await offlineCatalog();
  assert.equal(presetRevision, 2);
  const role = resolveRoleTarget({ role: "executor", presets, catalog });
  assert.deepEqual([role.permissionMode, role.effort], ["yolo", "max"]);
  const check = patch => assertPresetStrictFields("advisor_claude", presets, catalog, patch);
  assert.ok(check(advisor));
  for (const patch of [{ effort: "low" }, { model: "wrong" }, { permissionMode: "plan" }, { interactionMode: "plan" }])
    assert.throws(() => check(patch), { code: "PRESET_TARGET_CONFLICT" });
}));

test("overlapping settings writers keep all revisions and both roles", () =>
  withProjectSandbox("settings-race", async dir => {
    const control = path.join(dir, "control");
    const store = globalSettings(control, dir);
    const signal = new SharedArrayBuffer(4);
    const workers = ["advisor_codex", "executor_codex"].map(slot => new Worker(`
      const { workerData, parentPort } = require('node:worker_threads');
      (async () => {
        const { globalSettings } = await import(workerData.url);
        const store = globalSettings(workerData.control, workerData.dir);
        parentPort.postMessage('ready');
        Atomics.wait(new Int32Array(workerData.signal), 0, 0);
        for (let i = 0; i < 3; i++) store.save({ presets: { [workerData.slot]: { model: workerData.slot + i } } });
      })();`, { eval: true, execArgv: [], workerData: { signal, dir, control, slot, url: new URL("../../core/global-settings.mjs", import.meta.url).href } }));
    try {
      const exits = workers.map(worker => once(worker, "exit"));
      await Promise.all(workers.map(worker => once(worker, "message")));
      Atomics.store(new Int32Array(signal), 0, 1);
      Atomics.notify(new Int32Array(signal), 0);
      assert.deepEqual(await Promise.all(exits), [[0], [0]]);
      const settings = store.read();
      assert.equal(settings.presetRevision, 6);
      for (const key of ["advisor_codex", "executor_codex"]) assert.equal(settings.presets[key].model, key + "2");
    } finally { await Promise.all(workers.map(worker => worker.terminate())); }
  }));

}

const binding = () => fixture("binding", async options => {
  const { cwd } = options, o = createOrchestrator(options);
  const ctx = { conversationId: "bound", cwd, mode: "wait", presetKey: "advisor_claude", task: "first" };
  const launches = [], held = Promise.withResolvers(), drained = Promise.withResolvers();
  o.engineManager.runTurn = opts => {
    launches.push(opts);
    if (opts.prompt.includes("queue-followup")) drained.resolve(opts);
    return { result: opts.prompt.includes("hold-current") ? held.promise : Promise.resolve({ status: "completed" }) };
  };
  const save = patch => o.saveSettings({ presets: { advisor_claude: patch } });
  const conflict = { code: "PRESET_TARGET_CONFLICT" };
  try {
    await o.saveSettings({ defaultOrchestrationMode: "complex" });
    const { threadId } = await o.delegateTask(ctx);
    assert.equal(launches[0].permissionMode, "plan");
    await assert.rejects(o.delegateTask({ ...ctx, effort: "low" }), conflict);
    await assert.rejects(o.retryRun({ threadId, presetKey: ctx.presetKey, model: "wrong" }), conflict);
    await assert.rejects(o.delegateParallelBatch({ cwd, tasks: [ctx, { ...ctx, effort: "low" }] }), conflict);
    assert.equal(launches.length, 1);
    await save({ model: "claude-sonnet-5-5", effort: "medium", permissionMode: "auto", interactionMode: "default" });
    const send = () => o.sendToThread({ threadId, message: "next", wait: true });
    const resumed = await send();
    assert.equal(o.db.getRun(resumed.runId).meta.selectionSource, "thread_resume");
    const { model, effort, permissionMode, interactionMode } = launches.at(-1);
    assert.deepEqual([model, effort, permissionMode, interactionMode], ["claude-sonnet-5-5", "medium", "auto", "default"]);
    await save({ effort: "high" });
    await o.retryRun({ threadId, wait: true });
    assert.equal(launches.at(-1).effort, "high");
    const run = await o.delegateTask({ ...ctx, conversationId: "queue", task: "hold-current", mode: "async" });
    const queued = await o.sendToThread({ threadId: run.threadId, mode: "queue", presetKey: "executor_codex", message: "queue-followup" });
    assert.equal(queued.action, "queued");
    await o.saveSettings({ presets: { executor_codex: { model: "gpt-6.2-sol", effort: "xhigh" } } });
    held.resolve({ status: "completed" });
    assert.equal((await within(drained.promise, 3000, "queue")).model, "gpt-6.2-sol");
    assert.equal(o.db.getThread(run.threadId).presetKey, "executor_codex");
    await o.configureThread({ threadId, effort: "low" });
    assert.equal(o.db.getThread(threadId).presetKey, "");
    await save({ effort: "xhigh" });
    await send();
    assert.equal(launches.at(-1).effort, "low");
    await o.configureThread({ threadId, presetKey: ctx.presetKey });
    assert.equal(o.db.getThread(threadId).effort, "xhigh");
    await o.saveSettings({ presets: { reviewer: { model: "gpt-6.2-sol", effort: "medium", permissionMode: "auto" } } });
    const review = readOnly => o.runCodeReview({ cwd, conversationId: ctx.conversationId, readOnly, wait: true });
    await review(false);
    assert.equal(launches.at(-1).permissionMode, "auto");
    const readonly = await review(true);
    await o.retryRun({ threadId: readonly.threadId, wait: true });
    await o.sendToThread({ threadId: readonly.threadId, message: "again", wait: true });
    for (const opts of launches.slice(-3)) assert.deepEqual([opts.model, opts.permissionMode], ["gpt-6.2-sol", "read-only"]);
  } finally { held.resolve({ status: "interrupted" }); await o.shutdown(); }
});

function registerSessionTests() {
test("项目会话可见性跟随全局，覆盖值独立于阵容和其他项目", () => fixture("settings", async options => {
  const { cwd, dir, dataDir } = options;
  const other = workspace(dir, "other");
  const o = createOrchestrator(options);
  const events = [];
  const off = o.subscribe(event => events.push(event));
  const read = workspace => o.getBootstrap({ workspace });
  const saveMode = mode => o.saveSettings({ scope: "project", workspace: cwd, projectExternalSessionMode: mode });
  try {
    const before = await read(cwd);
    assert.equal(before.settings.defaultExternalSessionVisible, false);
    assert.equal(before.settings.autoCheckUpdates, true);
    assert.equal(before.projectConfig.externalSessionMode, "inherit");
    assert.equal(before.projectConfig.externalSessionVisible, false);
    await saveMode("hidden");
    await o.saveSettings({ scope: "global", defaultExternalSessionVisible: true, autoCheckUpdates: false });
    assert.equal((await read(other)).projectConfig.externalSessionVisible, true);
    assert.equal((await read(cwd)).projectConfig.externalSessionVisible, false);
    assert.equal((await read(cwd)).settings.autoCheckUpdates, false);
    assert.equal((await saveMode("visible")).projectConfig.externalSessionVisible, true);
    assert.equal((await saveMode("inherit")).projectConfig.externalSessionCustomized, false);
    assert.equal(o.db.isProjectExternalSessionVisible(cwd), true);
    const polled = await o.getEvents({ workspace: cwd });
    assert.equal(polled.settings.defaultExternalSessionVisible, true);
    assert.equal(polled.projectConfig.externalSessionVisible, true);
    assert.equal((await read(cwd)).projectConfig.rosterRevision, before.projectConfig.rosterRevision);
    const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, "global-settings.json"), "utf8"));
    const profile = persisted.projectProfiles[before.projectConfig.projectKey];
    assert.equal(profile.externalSessions.mode, "inherit");
    assert.ok(profile.externalSessions.updatedAt > 0);
    assert.equal(Object.hasOwn(profile, "roster"), false);
    assert.equal(events.filter(event => event.type === "project_config_updated").length, 3);
    await assert.rejects(saveMode("invalid"), { code: "INVALID_EXTERNAL_SESSION_MODE" });
    await assert.rejects(o.saveSettings({ scope: "project", workspace: cwd, autoCheckUpdates: false }));
  } finally { off(); await o.shutdown(); }
}));

}

const continuation = () => fixture("continuation", async options => {
  const o = createOrchestrator(options);
  const params = { cwd: options.cwd, conversationId: "conversation", presetKey: "executor_codex", isolation: "shared" };
  const seen = [];
  let hold = false;
  const dequeued = Promise.withResolvers();
  o.db.saveSettings({ defaultOrchestrationMode: "complex" });
  o.engineManager.runTurn = config => {
    const { promise, resolve } = Promise.withResolvers();
    const finish = text => resolve({ status: "completed", assistantText: text, nativeSessionId: "native-key" });
    seen.push({ ...config, finish });
    if (String(config.prompt).includes('排队续聊')) dequeued.resolve();
    config.onEvent({ type: "session_bound", nativeSessionId: "native-key" });
    if (!hold) finish("结论".repeat(500));
    return { result: promise, async steer() { return { supported: false }; }, async cancel() { resolve({ status: "interrupted" }); } };
  };
  const dispatch = (task, extras = {}) => o.delegateTask({ ...params, task, mode: "wait", ...extras });
  try {
    const first = await dispatch("第一张工单");
    const { threadId, runId } = await dispatch("本地续聊的上一轮指令");
    assert.equal(first.threadId, threadId);
    assert.equal(o.db.getThread(threadId).meta.externalSessionVisible, false);
    assert.equal(o.db.getThread(threadId).meta.ephemeral, undefined);
    assert.equal(o.db.getThread(threadId).nativeSessionId, "");
    assert.equal(o.db.getRun(runId).meta.injectedSpecs.ledgerState, "not_applicable");
    assert.doesNotMatch(String(seen.at(-1).prompt), /Local Continuation Context/);
    o.db.upsertTurnItem({ id: "file-fixture", threadId, runId, type: "file_change", filePath: "src/example.mjs" });

    await o.saveSettings({ scope: "global", defaultExternalSessionVisible: true });
    await o.sendToThread({ threadId, message: "发给同一成员", wait: true });
    const prompt = String(seen.at(-1).prompt);
    const digest = prompt.slice(prompt.indexOf("[Local Continuation Context]"), prompt.indexOf("\n\n[Current User Instruction]"));
    assert.match(digest, /本地续聊的上一轮指令/);
    assert.match(digest, /Earlier Conclusion/);
    assert.match(digest, /Latest Conclusion/);
    assert.match(digest, /src\/example\.mjs/);
    assert.ok(Buffer.byteLength(digest) <= 2048);
    assert.equal(seen.at(-1).ephemeral, true);
    const continued = await dispatch("继续工单", { continueSession: true });
    assert.equal(continued.threadId, threadId);
    assert.match(String(seen.at(-1).prompt), /Local Continuation Context/);
    assert.equal(o.db.getRun(continued.runId).prompt, "继续工单");
    hold = true;
    await o.sendToThread({ threadId, message: "执行中的工单" });
    const restart = await o.sendToThread({ threadId, message: "立即修订", mode: "steer" });
    assert.equal(restart.action, "steering_restart");
    assert.equal(seen.at(-1).ephemeral, true);
    assert.match(String(seen.at(-1).prompt), /执行中的工单/);
    await o.sendToThread({ threadId, message: "排队续聊", mode: "queue" });
    hold = false;
    seen.at(-1).finish("最新结论");
    await within(dequeued.promise, 4000, "queued turn");
    const deadline = Date.now() + 4000;
    while (o.hasActiveRuns() && Date.now() < deadline) await delay(5);
    assert.equal(o.hasActiveRuns(), false);
    assert.equal(seen.at(-1).ephemeral, true);
    assert.match(String(seen.at(-1).prompt), /最新结论/);
    const visible = await dispatch("新的可见工单");
    assert.equal(visible.threadId, threadId);
    assert.equal(seen.at(-1).ephemeral, false);
    assert.equal(o.db.getThread(threadId).nativeSessionId, "native-key");
    await dispatch("可见的原生续聊", { continueSession: true });
    assert.equal(seen.at(-1).nativeSessionId, "native-key");
    assert.doesNotMatch(String(seen.at(-1).prompt), /Local Continuation Context/);
    const disposable = await dispatch("单次临时卡", { ephemeral: true, persistSession: true });
    assert.notEqual(disposable.threadId, threadId);
    assert.equal(o.db.getThread(disposable.threadId).meta.ephemeral, true);
    assert.equal(seen.at(-1).ephemeral, true);
    await o.saveSettings({ scope: "project", workspace: options.cwd, projectExternalSessionMode: "hidden" });
    await dispatch("本轮主动保留", { persistSession: true });
    assert.equal(seen.at(-1).ephemeral, false);
  } finally { seen.at(-1)?.finish("cleanup"); await o.shutdown(); }
});

// 两条完整续聊链各有独立的 PATH、控制目录和数据库。其余用例串行使用进程环境。
if (isMainThread) {
  describe("扩展目录与更新", { concurrency: true }, () => {
    test("预设跟随续聊、重试和队列启动时的配置，手动解绑与只读评审不提权", () => runTestWorker(import.meta.url, "binding"));
    test("无痕派发复用成员卡，续聊和队列使用本地摘要，干净工单重新锁定可见性", () => runTestWorker(import.meta.url, "continuation"));
    describe("配置、探测与更新", { concurrency: false }, () => {
      registerCatalogTests();
      registerSessionTests();
      registerUpdateTests();
    });
  });
} else {
  await ({ binding, continuation })[workerData]();
}

function registerUpdateTests() {
test("Kimi 和通用 ACP 在成功、早退取消和异常时清理无痕会话", () => withProjectSandbox("acp-cleanup", async cwd => {
  const script = writeFakeRpcScript(cwd, "hidden", String.raw`
    const [trace, scenario] = args;
    fs.appendFileSync(trace, method + "\n");
    if (method === "initialize") return reply({ agentCapabilities: { sessionCapabilities: { delete: scenario !== "close-only" } } });
    if (scenario === "error" && ["session/prompt", "session/delete"].includes(method)) return fail("fixture failure");
  `);
  const cases = [
      ["success", "completed", ["session/delete"]],
      ["cancel", "interrupted", ["session/delete"]],
      ["error", "failed", ["session/delete", "session/close"]],
      ["close-only", "completed", ["session/close"]],
  ];
  await Promise.all([runKimiTurn, runGenericAcpTurn].flatMap(driver =>
    cases.map(async ([scenario, status, expectedCleanup]) => {
      const trace = `${driver.name}-${scenario}.ndjson`;
      const handle = driver({ cwd, prompt: "fixture", nativeSessionId: "previous", ephemeral: true, provider: "custom-acp",
        resolveBinary: resolveNodeBinary(script, trace, scenario),
        providerConfig: { command: script, args: [trace, scenario] },
        onEvent(event) {
          if (scenario === "cancel" && event.type === "session_bound") void handle.cancel();
        },
      });
      try {
        const result = await within(handle.result, 8000, trace);
        assert.equal(result.status, status, JSON.stringify(result));
        assert.equal(result.nativeSessionId, undefined);
        await within(handle.closed, 8000, "ACP teardown");
      } catch (err) { await handle.forceKill?.(); throw err; }
      const calls = fs.readFileSync(path.join(cwd, trace), "utf8").trim().split(/\r?\n/);
      assert.ok(!calls.includes("session/resume") && !calls.includes("session/load"));
      assert.equal(calls.includes("session/prompt"), scenario !== "cancel");
      assert.deepEqual(calls.slice(-expectedCleanup.length), expectedCleanup);
    })));
}));

test("模板别名、凭据隔离与最小环境", () => {
  for (const [alias, id, protocol, args, keys] of [
    ["deepseek-harness", "dsh", "acp", ["--profile", "acp"], ["DEEPSEEK_API_KEY"]],
    ["zai-zcode", "zcode", "zcode", ["app-server", "--stdio"], ["ZAI_API_KEY", "ZHIPU_API_KEY"]],
  ]) {
    assert.equal(normalizeProviderId(alias), id);
    const t = BUILTIN_EXTENSION_TEMPLATES.find(t => t.id === id);
    assert.deepEqual([t.protocol, t.args, t.credentialEnvKeys, t.envPolicy, t.ephemeralSupport], [protocol, args, keys, "minimal", "close-only"]);
    const clean = sanitizeExtensionProviderConfig({ id, protocol, env: { [keys[0]]: "private" } });
    assert.deepEqual(clean.envKeys, [keys[0]]);
    assert.ok(!("env" in clean));
  }
  assert.equal(BUILTIN_EXTENSION_TEMPLATES.find(t => t.id === "opencode").envPolicy, "inherit");
  assert.ok(getExtensionCandidatePaths("zcode").some(p => p.endsWith("zcode.cjs")));
  assert.equal(sanitizeExtensionProviderConfig({ id: "zcode", protocol: "acp" }).driverKind, "generic-acp");
});
function mockEnv(t, vars) {
  for (const [key, value] of Object.entries(vars)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}
test("DSH prefers verified desktops, refuses unsafe wrappers, and refreshes registry roots", t => withProjectSandbox("dsh-desktop", dir => {
  mockEnv(t, { LOCALAPPDATA: dir, ProgramFiles: dir, PATH: dir, APPDATA: dir });
  const npm = write(dir, "node_modules/@deepseek-ai/dsh/lib/bin.js", "");
  const desktop = (platform, name) => {
    const root = path.join(dir, name);
    const resources = path.join(root, platform === "darwin" ? "Resources" : "resources");
    const exe = path.join(root, { linux: "deepseek-harness", darwin: "MacOS/DeepSeek Harness", win32: "DeepSeek Harness.exe" }[platform]);
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(exe, "", { mode: 0o755 });
    const archive = path.join(resources, "app.asar");
    fs.writeFileSync(archive, "fixture");
    return { root, exe, resources, archive };
  };
  const win = desktop("win32", "Drive D/DeepSeek Harness");
  const wrapper = path.join(win.resources, "runtime/cli/bin/dsh.cmd");
  fs.mkdirSync(path.dirname(wrapper), { recursive: true });
  fs.writeFileSync(wrapper, '@echo off\r\n"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\dsh\\v2\\cli.js" %*\r\n');
  let calls = 0, useIcon = false;
  const queryRegistry = (command, args, options) => {
    calls++;
    assert.equal(path.basename(command), "reg.exe");
    assert.ok(options.timeout <= 2500 && !options.shell);
    const field = useIcon ? 'InstallLocation    REG_SZ    \nDisplayIcon    REG_SZ    "' + win.exe + '",0' : "InstallLocation    REG_SZ    " + win.root;
    return { status: 0, stdout: args[1].includes("WOW6432Node") ? "HKEY_LOCAL_MACHINE\\Demo\nDisplayName    REG_SZ    DeepSeek Harness\n" + field : "" };
  };
  const options = { platform: "win32", queryRegistry };
  const first = resolveDshBinary([npm], "", options);
  assert.equal(first.source, "desktop");
  assert.equal(first.command, win.exe);
  assert.equal(first.env.ELECTRON_RUN_AS_NODE, "1");
  assert.deepEqual(first.prefixArgs, ["--expose-internals", path.join(win.archive, "dsh/v2/cli.js")]);
  assert.deepEqual(first.fingerprintPaths, [wrapper, win.exe, win.archive]);
  assert.equal(resolveDshBinary([npm], "", options).command, win.exe);
  assert.equal(calls, 3);
  useIcon = true;
  assert.equal(resolveDshBinary([npm], "", { ...options, refresh: true }).command, win.exe);
  assert.equal(calls, 6);
  assert.equal(resolveDshBinary([win.root], npm, options).source, "custom");
  assert.equal(resolveDshBinary([win.root, npm], path.join(dir, "missing.cmd"), options).available, false);
  assert.equal(resolveDshBinary([], wrapper, options).command, win.exe);
  const direct = resolveDshBinary([], win.exe, options);
  assert.deepEqual(direct.prefixArgs, first.prefixArgs);
  assert.equal(direct.env.ELECTRON_RUN_AS_NODE, "1");
  const queryWithStaleLocation = () => ({ status: 0, stdout: "HKEY_LOCAL_MACHINE\\Demo\nDisplayName    REG_SZ    DeepSeek Harness\n" +
    "InstallLocation    REG_SZ    " + path.join(dir, "uninstalled") + '\nDisplayIcon    REG_SZ    "' + win.exe + '",-1' });
  assert.equal(resolveDshBinary([npm], "", { ...options, queryRegistry: queryWithStaleLocation }).command, win.exe);
  let installed = false, lookups = 0;
  const initialMiss = { ...options, queryRegistry: (...args) => {
    lookups++;
    return installed ? queryRegistry(...args) : { status: 1, stdout: "" };
  } };
  assert.equal(resolveDshBinary([npm], "", initialMiss).source, "npm");
  installed = true;
  assert.equal(resolveDshBinary([npm], "", initialMiss).source, "npm");
  assert.equal(lookups, 3);
  assert.equal(resolveDshBinary([npm], "", { ...initialMiss, refresh: true }).command, win.exe);
  assert.equal(lookups, 6);
  fs.writeFileSync(wrapper, 'cmd.exe /c "evil.exe" --require bad.js %*');
  assert.equal(resolveDshBinary([], wrapper, options).available, false);
  fs.writeFileSync(wrapper, '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\..\\outside.js" %*');
  assert.equal(resolveDshBinary([], wrapper, options).available, false);
  fs.writeFileSync(wrapper, '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\other\\start.js" %*');
  assert.equal(resolveDshBinary([], wrapper, options).available, false);
  for (const platform of ["linux", "darwin"]) {
    const app = desktop(platform, platform + "/DeepSeek Harness");
    const bin = resolveDshBinary([npm, app.root], "", { platform });
    assert.equal(bin.command, app.exe);
    assert.equal(bin.source, "desktop");
    assert.equal(bin.prefixArgs[1], path.join(app.archive, "dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"));
    fs.unlinkSync(app.archive);
    assert.equal(resolveDshBinary([], app.root, { platform }).available, false);
  }
}));

test("binary discovery only touches install paths and leaves credential canaries unread", t => withProjectSandbox("discovery", async dir => {
  mockEnv(t, { PATH: path.join(dir, "bin"), HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, ProgramFiles: dir,
    ZCODE_BINARY_PATH: undefined, ZCODE_BIN: undefined, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: undefined });
  for (const dot of [".dsh", ".zcode", ".opencode"]) {
    fs.mkdirSync(path.join(dir, dot));
    fs.writeFileSync(path.join(dir, dot, "credentials.json"), '{"API_KEY":"canary-fixture"}');
  }
  fs.mkdirSync(path.join(dir, "bin"));
  const dsh = path.join(dir, "bin", "dsh");
  const elf = path.join(dir, "bin", "zcode");
  fs.writeFileSync(dsh, "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(elf, "\u007fELF", { mode: 0o755 });
  const desktop = write(dir, "ZCode/resources/glm/zcode.cjs", "");
  const npm = write(dir, "lib/node_modules/@deepseek-ai/dsh/lib/bin.js", "");
  const bun = path.join(dir, ".bun", "bin", "opencode" + (process.platform === "win32" ? ".exe" : ""));
  fs.mkdirSync(path.dirname(bun), { recursive: true });
  fs.writeFileSync(bun, "", { mode: 0o755 });
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  const nodeVersion = Object.getOwnPropertyDescriptor(process.versions, "node");
  const reads = [];
  const stubs = [...[fs, fs.promises].flatMap(api => ["readFile", "open", "readdir", "stat", "lstat", "realpath", "access"]
    .map(name => [api, api === fs ? name + "Sync" : name])), [fs, "existsSync"]].map(([api, method]) => {
    const original = api[method];
    return t.mock.method(api, method, (file, ...args) => {
      if (/[\\/]\.(?:dsh|zcode|opencode(?![\\/]bin[\\/]))(?:[\\/]|$)/i.test(String(file))) reads.push(String(file));
      return original(file, ...args);
    });
  });
  syncBuiltinESMExports();
  try {
    const installed = write(dir, "Programs/ZCode/resources/glm/zcode.cjs", "");
    const templates = listExtensionTemplates();
    for (const tpl of templates) assert.deepEqual([tpl.directoryDetected, tpl.directoryPath, "homeSubdir" in tpl], [false, null, false]);
    if (process.platform === "win32") assert.match(templates.find(t => t.id === "zcode").binaryPath, /^~[\\/]/);
    const customProviders = ["dsh", "zcode", "opencode"].map(id => ({ id, command: id, enabled: true }));
    const loaded = await loadProviderCatalogs({ cwd: dir, cacheDir: dir, customProviders });
    assert.equal(loaded.providers.find(p => p.id === "dsh").authenticated, false);
    const o = openTower(dir, dir);
    try {
      await o.saveExtensionProvider({ id: "zcode", command: installed, protocol: "zcode" });
      const listed = await o.listExtensionProviders();
      assert.doesNotMatch(JSON.stringify(listed.templates), /credentials\.json|canary-fixture/);
    } finally { await o.shutdown(); }
    assert.equal(detectCommandOnSystem("opencode").binaryPath, bun);
    // Keep the npm-only case isolated from any desktop registered on the host.
    const npmOnly = resolveDshBinary([npm], "", { platform: "win32", queryRegistry: () => ({ status: 0, stdout: "" }) });
    assert.equal(npmOnly.resolvedPath, npm);
    assert.equal(npmOnly.source, "npm");
    assert.equal(resolveZCodeBinary([desktop]).resolvedPath, desktop);
    assert.equal(resolveZCodeBinary([desktop]).env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE, undefined);
    assert.equal(resolveZCodeBinary([], desktop).resolvedPath, desktop);
    const runtime = path.resolve(path.dirname(desktop), process.platform === "win32" ? "../../ZCode.exe"
      : process.platform === "darwin" ? "../../MacOS/ZCode" : "../../zcode");
    fs.mkdirSync(path.dirname(runtime), { recursive: true });
    fs.writeFileSync(runtime, "", { mode: 0o755 });
    Object.defineProperty(process.versions, "node", { ...nodeVersion, value: "20.0.0" });
    const lowNode = resolveZCodeBinary([desktop]);
    assert.equal(lowNode.command, runtime);
    assert.equal(lowNode.env.ELECTRON_RUN_AS_NODE, "1");
    Object.defineProperty(process.versions, "node", nodeVersion);
    // Apply Linux's identity rules to the same fixture paths on all CI hosts.
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    assert.notEqual(resolveDshBinary([dsh]).resolvedPath, dsh);
    assert.equal(resolveDshBinary([], dsh).resolvedPath, dsh);
    assert.notEqual(resolveZCodeBinary([elf]).resolvedPath, elf);
    assert.deepEqual([...new Set(reads)], []);
  } finally {
    Object.defineProperty(process, "platform", platform);
    Object.defineProperty(process.versions, "node", nodeVersion);
    for (const stub of stubs) stub.mock.restore();
    syncBuiltinESMExports();
  }
}));

test("Linux DSH does not launch AppImages as a CLI", () => withProjectSandbox("appimage", dir => {
  const app = path.join(dir, "DeepSeek Harness.AppImage");
  fs.writeFileSync(app, "\u007fELF", { mode: 0o755 });
  assert.equal(resolveDshBinary([], app, { platform: "linux" }).available, false);
}));

test("disabled models survive catalog projection and never seed members", () => withProjectSandbox("disabled", async dir => {
  const config = sanitizeExtensionProviderConfig({ id: "zcode", command: write(dir, "probe.cjs", ""), defaultModel: "old",
    models: [{ slug: "old", enabled: false, defaultEffort: "high" }, { slug: "live", defaultEffort: "low" }] });
  assert.equal(config.models[0].enabled, false);
  const dsh = { id: "dsh", protocol: "acp", command: process.execPath, args: ["--profile", "acp"],
    argsTemplate: "old", updatedAt: 123456, models: ["live"] };
  const catalog = await loadProviderCatalogs({ customProviders: [config, dsh], cacheDir: dir, cwd: dir });
  const projected = catalog.providers.find(p => p.id === "dsh");
  assert.deepEqual([projected.args, projected.argsTemplate, projected.probedAt], [dsh.args, "--profile acp", 123456]);
  assert.equal(projected.binarySource, "custom");
  const ext = catalog.providers.find(p => p.id === "zcode");
  assert.equal(ext.models[0].enabled, false);
  assert.equal(ext.configDefaultModel, "live");
  const seed = () => buildInitialRosterFromProbe({ customProviders: [config], catalog }).presets.executor_zcode;
  assert.equal(seed().model, "live");
  assert.equal(seed().effort, "low");
  ext.models[1].enabled = false;
  assert.equal(seed(), undefined);
}));

test("catalog-settings 探针委托、候选路径透传与二进制指纹缓存", () => withProjectSandbox("probe-cache", async dir => {
  const cwd = workspace(dir, "probe-repo");
  const fakeBin = write(dir, "stub-zcode.cjs", "// stub v1\n");
  const tower = openTower(dir, cwd);
  try {
    const seen = [];
    tower.engineManager.probeExtensionProvider = async (cfg) => {
      seen.push(cfg);
      return {
        ok: true,
        protocol: cfg.protocol,
        binaryPath: fakeBin,
        models: [{ id: "glm-5", name: "GLM-5" }],
        efforts: ["low", "medium", "high"],
      };
    };
    const probeZcode = opts => tower.probeExtensionProvider({ id: "zcode", command: fakeBin, cwd, ...opts });
    assert.equal((await probeZcode()).protocol, "zcode");
    assert.equal(seen[0].envPolicy, "minimal");
    assert.ok(seen[0].extraCandidatePaths.length);
    assert.deepEqual(seen[0].credentialEnvKeys, ["ZAI_API_KEY", "ZHIPU_API_KEY"]);
    assert.equal((await probeZcode()).cached, true);
    await probeZcode({ force: true });
    assert.equal(seen.length, 2);
    const otherCwd = workspace(dir, "other-repo");
    await Promise.all([1, 2].map(() => tower.probeExtensionProvider({ id: "zcode", command: fakeBin, cwd: otherCwd })));
    assert.equal(seen.length, 3, "同项目并发握手合并，不同项目独立探测");
    fs.appendFileSync(fakeBin, "// updated");
    await tower.probeExtensionProvider({ id: "zcode", command: fakeBin, cwd: otherCwd });
    assert.equal(seen.length, 4, "入口文件升级后重新探测");

    const resources = process.platform === "darwin" ? "Resources" : "resources";
    const exe = write(dir, { win32: "DeepSeek Harness.exe", darwin: "MacOS/DeepSeek Harness", linux: "deepseek-harness" }[process.platform], "");
    fs.chmodSync(exe, 0o755);
    const archive = write(dir, resources + "/app.asar", "v1");
    const wrapper = write(dir, resources + "/runtime/cli/bin/" + (process.platform === "win32" ? "dsh.cmd" : "dsh"), "");
    const probe = () => tower.probeExtensionProvider({ id: "dsh", command: wrapper, cwd });
    await probe();
    assert.equal((await probe()).cached, true);
    for (const file of [exe, archive, wrapper]) {
      fs.appendFileSync(file, "v2");
      assert.ok(!(await probe()).cached, file);
    }
    assert.equal(seen.length, 8);
    const zRoot = path.join(dir, "ZCode");
    const zEntry = write(zRoot, resources + "/glm/zcode.cjs", "// v1");
    const zExe = write(zRoot, { win32: "ZCode.exe", darwin: "MacOS/ZCode", linux: "zcode" }[process.platform], "");
    const zArchive = write(zRoot, resources + "/app.asar", "v1");
    const shim = write(zRoot, "zcode.cmd", '@"%~dp0' + resources + '\\glm\\zcode.cjs" %*');
    fs.chmodSync(shim, 0o755);
    const probeZ = () => tower.probeExtensionProvider({ id: "zcode", command: shim, cwd });
    await probeZ();
    assert.equal((await probeZ()).cached, true);
    for (const file of [zEntry, zExe, zArchive, shim]) {
      fs.appendFileSync(file, "\n// v2");
      assert.ok(!(await probeZ()).cached, file);
    }
  } finally {
    await tower.shutdown();
  }
}));

test("成功探针只缓存 60 秒，强刷传到底层，失败和空列表可立即重试", t => withProjectSandbox("probe-ttl", async dir => {
  const cwd = workspace(dir, "repo");
  const tower = openTower(dir, cwd);
  let now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  try {
    const calls = [];
    let result = { ok: true, models: ["live"] };
    tower.engineManager.probeExtensionProvider = async cfg => {
      calls.push(cfg.refresh);
      return result;
    };
    const probe = opts => tower.probeExtensionProvider({ id: "dsh", command: process.execPath, cwd, ...opts });
    assert.equal((await probe()).probedAt, now);
    now += 59_999;
    assert.equal((await probe()).cached, true);
    now++;
    assert.ok(!(await probe()).cached);
    await probe({ force: true });
    await probe({ refresh: true });
    assert.deepEqual(calls, [false, false, true, true]);
    for (result of [{ ok: false, error: "offline" }, { ok: true, models: [] }]) {
      await probe({ force: true });
      assert.ok(!(await probe()).cached);
    }
    assert.equal(calls.length, 8);
  } finally {
    clock.mock.restore();
    await tower.shutdown();
  }
}));

test("无法静态解析的显式包装器返回失败探针，不在读取指纹时抛出", () => withProjectSandbox("bad-shim", async dir => {
  const cwd = workspace(dir, "shim-repo");
  const tower = openTower(dir, cwd);
  try {
    const command = write(dir, "bad.cmd", "@echo off\nexit /b 1");
    fs.chmodSync(command, 0o755);
    for (const id of ["dsh", "zcode"]) {
      const result = await tower.probeExtensionProvider({ id, command, cwd });
      assert.equal(result.ok, false);
      assert.equal(result.reachable, false);
    }
  } finally { await tower.shutdown(); }
}));

test("MCP：manage_providers 支持 zcode/envPolicy 且 AGENT_TOWER_CHILD_PROCESS=1 阻断递归派单", async () => {
  const manage = MCP_TOOLS.find(t => t.name === "manage_providers");
  assert.ok(manage);
  assert.deepEqual(manage.inputSchema.properties.protocol.enum, ["acp", "cli", "zcode"]);
  assert.deepEqual(manage.inputSchema.properties.envPolicy.enum, ["minimal", "inherit"]);
  assert.equal(manage.inputSchema.properties.command.type, "string", "保持 manage_providers 自定义 command 支持");

  const prev = process.env.AGENT_TOWER_CHILD_PROCESS;
  try {
    process.env.AGENT_TOWER_CHILD_PROCESS = "1";
    for (const tool of ["delegate_task", "delegate_parallel_batch", "thread_launch", "thread_send", "review_code"]) {
      const res = await executeMcpToolCall(tool, { task: "recursive attempt" });
      assert.equal(res.isError, true, `${tool} 在子进程内必须被阻断`);
      assert.match(res.content[0].text, /CHILD_RECURSIVE_DISPATCH_FORBIDDEN/);
    }
    for (const action of ["enqueue", "promote_to_steer"]) {
      const res = await executeMcpToolCall("thread_queue", { action });
      assert.match(res.content[0].text, /CHILD_RECURSIVE_DISPATCH_FORBIDDEN/);
    }
  } finally {
    if (prev === undefined) delete process.env.AGENT_TOWER_CHILD_PROCESS;
    else process.env.AGENT_TOWER_CHILD_PROCESS = prev;
  }
});

const customCatalog = async ({ customProviders }) => ({ providers: customProviders, extensionTemplates: [] });

test("扩展重探保留有效默认和禁用项，失败沿用旧快照并返回脱敏告警，配置事件带最新目录", () => withProjectSandbox("refresh-settings", async dir => {
  const cwd = workspace(dir, "repo");
  const tower = openTower(dir, cwd, customCatalog);
  const events = [];
  const unsubscribe = tower.subscribe(event => { if (event.type === "settings_updated") events.push(event); });
  try {
    const id = "custom";
    const saved = await tower.saveExtensionProvider({ id, command: process.execPath, protocol: "acp",
      args: ["old"], defaultModel: "chosen", models: ["chosen", { id: "off", enabled: false }, "gone"] });
    assert.deepEqual(events.at(-1).providers, saved.providers);
    for (const args of [["--profile", "acp"], []]) {
      const changed = await tower.saveExtensionProvider({ id, args });
      assert.equal(changed.provider.argsTemplate, args.join(" "));
      assert.equal(events.at(-1).providers[0].argsTemplate, args.join(" "));
    }
    let reply = { ok: true, models: [{ slug: "new" }, "off", { id: "chosen" }], defaultModel: "new" };
    const seen = [];
    tower.engineManager.probeExtensionProvider = async cfg => {
      seen.push(cfg);
      if (reply instanceof Error) throw reply;
      return reply;
    };
    const refresh = () => tower.getCapabilities({ refresh: true });
    const first = await refresh();
    assert.deepEqual(seen[0].args, []);
    assert.equal(seen[0].refresh, true);
    assert.equal(first.customProviders[0].defaultModel, "chosen");
    assert.deepEqual(first.customProviders[0].models.map(m => [m.id, m.enabled !== false]), [["new", true], ["off", false], ["chosen", true]]);
    reply = { ok: true, models: ["next", { slug: "off" }, "new"], defaultModel: "off" };
    const fallback = await refresh();
    assert.equal(fallback.providers[0].defaultModel, "next");
    assert.equal(fallback.providers[0].models[1].enabled, false);
    const secret = "https://private.example/abc user@private.example /home/alice/test";
    for (reply of [{ ok: false, error: secret }, new Error(secret), { ok: true, models: [] }]) {
      const failed = await refresh();
      assert.deepEqual(failed.customProviders, fallback.customProviders);
      assert.equal(failed.refreshWarnings[0].id, id);
      assert.ok(failed.refreshWarnings[0].error);
      assert.equal(failed.providers[0].probeStale, true);
      assert.equal(failed.providers[0].probeError, failed.refreshWarnings[0].error);
      assert.doesNotMatch(JSON.stringify(failed.refreshWarnings), /private\.example|alice/);
      assert.doesNotMatch(fs.readFileSync(path.join(dir, "control", "global-settings.json"), "utf8"), /probeError|probeStale|refreshWarnings|private\.example/);
    }
    reply = { ok: true, models: ["first", "best"], defaultModel: "best" };
    const recovered = await refresh();
    assert.deepEqual(recovered.refreshWarnings, []);
    assert.equal(recovered.providers[0].probeError, undefined);
    assert.equal(recovered.providers[0].defaultModel, "best");
    const changed = await tower.saveSettings({ scope: "global", customProviders: [{ ...recovered.customProviders[0], models: ["only"] }] });
    assert.deepEqual(events.at(-1).providers, changed.providers);
    assert.equal(events.at(-1).providers[0].models[0].id, "only");
    await tower.saveExtensionProvider({ id, models: ["chosen"], defaultModel: "chosen" });
    const cleared = await tower.saveExtensionProvider({ id, models: [] });
    assert.equal(cleared.provider.defaultModel, "", "手动删空后不能再由旧默认模型生成目录");
    await tower.removeExtensionProvider({ id });
    assert.deepEqual(events.at(-1).providers, []);
  } finally {
    unsubscribe();
    await tower.shutdown();
  }
}));

test("旧目录加载迟到时不得在删除之后重新广播或返回已删平台", () => withProjectSandbox("late-catalog", async dir => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const tower = createOrchestrator({
    dataDir: path.join(dir, "control"), defaultStudioRoot: workspace(dir, "repo"), recoverStaleState: false,
    catalogLoader: async function offlineCatalog({ customProviders }) {
      if (customProviders.length) {
        started.resolve();
        await release.promise;
      }
      return { providers: customProviders, extensionTemplates: [] };
    },
  });
  const events = [];
  const unsubscribe = tower.subscribe(e => { if (e.type === "settings_updated") events.push(e); });
  try {
    const saving = tower.saveExtensionProvider({ id: "late", command: process.execPath, models: ["old"] });
    await started.promise;
    const reading = tower.getCapabilities();
    await tower.removeExtensionProvider({ id: "late" });
    release.resolve();
    const [saved, caps] = await Promise.all([saving, reading]);
    for (const result of [events.at(-1), caps, saved]) {
      assert.deepEqual(result.customProviders.map(p => p.id), []);
      assert.deepEqual(result.providers.map(p => p.id), []);
    }
  } finally { release.resolve(); unsubscribe(); await tower.shutdown(); }
}));

test("重探期间保存其他平台后，下次普通读取仍返回新模型目录", () => withProjectSandbox("refresh-cache", async dir => {
  const cwd = workspace(dir, "repo");
  const tower = openTower(dir, cwd, customCatalog);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  try {
    await tower.saveExtensionProvider({ id: "custom", protocol: "acp", command: process.execPath, models: ["old"] });
    await tower.saveExtensionProvider({ id: "other", protocol: "acp", command: process.execPath });
    const probed = [];
    tower.engineManager.probeExtensionProvider = async ({ id }) => {
      probed.push(id);
      started.resolve();
      await release.promise;
      return { ok: true, models: ["live"] };
    };
    const refresh = tower.getCapabilities({ refresh: true });
    await started.promise;
    const saved = await tower.saveExtensionProvider({ id: "other", enabled: false });
    const broadcasts = [];
    tower.subscribe(event => { if (event.type === "providers_updated") broadcasts.push(event); });
    release.resolve();
    const refreshed = await refresh;
    assert.ok(refreshed.catalogEpoch > saved.catalogEpoch);
    assert.deepEqual(broadcasts.map(event => event.catalogEpoch), [refreshed.catalogEpoch]);
    assert.deepEqual(probed, ["custom"], "等待前一个探针时已停用的平台不应再启动进程");
    const read = await tower.getCapabilities();
    for (const list of [read.customProviders, read.providers]) {
      const provider = list.find(p => p.id === "custom");
      assert.equal(provider.models[0].id, "live");
      assert.equal(provider.defaultModel, "live");
    }
  } finally {
    release.resolve();
    await tower.shutdown();
  }
}));

test("禁网时仅环境变量覆盖 feed 不能触发请求", t => fixture("offline-feed", async ({ dataDir }) => {
  const previous = process.env.AGENT_TOWER_UPDATE_FEED_URL;
  process.env.AGENT_TOWER_UPDATE_FEED_URL = "https://example.invalid/test-feed";
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json([]));
  const updater = createUpdater({ dataDir, currentVersion: "0.3.3" });
  try {
    updater.schedule();
    await updater.check();
    await delay(5);
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    updater.close();
    if (previous === undefined) delete process.env.AGENT_TOWER_UPDATE_FEED_URL;
    else process.env.AGENT_TOWER_UPDATE_FEED_URL = previous;
  }
}));

test("Releases 用 ETag 缓存四段版本，404、限流与空列表平滑降级", () => fixture("update-feed", async options => {
  const { dataDir } = options;
  writeUpdateRecord(dataDir, "install.json", { origin: "zip", version: "0.3.3" });
  const notes = "# Head\n<script>hidden()</script><b>plain</b> [more](https://example.invalid)\n" + "字".repeat(2005);
  const request = [];
  const replies = [
    Response.json([
      { tag_name: "v2.0.0", draft: true }, { tag_name: "v1.0.0", prerelease: true },
      { tag_name: "v0.3.3.01" }, { tag_name: "v0.3.3" },
      { tag_name: "v0.3.3.1", body: notes, html_url: "https://example.invalid/release", assets: [
        { name: "agent-tower-v0.3.3.1.zip", digest: `sha256:${sha}`, browser_download_url: "https://github.com/fixture.zip" },
        { name: "release-manifest.json", digest: `sha256:${"b".repeat(64)}`, browser_download_url: "https://github.com/release-manifest.json" },
      ] },
    ], { headers: { etag: '"fixture"' } }),
    new Response(null, { status: 304 }),
    new Response(null, { status: 404 }),
    new Response(null, { status: 403 }),
    Response.json([]),
    Response.json([{ tag_name: "v0.3.3.0" }]),
  ];
  const config = {
    dataDir, currentVersion: "0.3.3",
    autoCheck: () => false,
    fetchImpl: async (url, init) => { request.push({ url, ...init }); return replies.shift(); },
  };
  writeUpdateRecord(dataDir, "state.json", { latestVersion: "0.3.3.1", etag: '"before-download-urls"' });
  const updater = createUpdater(config);
  try {
    assert.throws(() => createUpdater({ ...config, feedUrl: "https://example.invalid/feed" }), { code: "UPDATE_NOT_AVAILABLE" });
    const first = updater.check();
    assert.equal(updater.status().state, "checking");
    assert.equal(updater.check(), first);
    const found = await first;
    assert.equal(found.state, "available");
    assert.equal(found.latestVersion, "0.3.3.1");
    assert.equal(found.assetSha256, sha);
    assert.equal(found.installOrigin, "zip");
    assert.equal(found.autoUpdateSupported, true);
    assert.equal(found.cancellable, false);
    assert.deepEqual([found.progress.percent, found.rollback.available, found.rollback.rollbackSafe], [null, false, true]);
    assert.equal(found.releaseUrl, "https://example.invalid/release");
    assert.match(found.releaseNotes, /^Head\nplain more/);
    assert.equal(Array.from(found.releaseNotes).length, 2000);
    assert.equal(request[0].headers["User-Agent"], "AgentTower-Updater");
    assert.equal(request[0].headers["If-None-Match"], undefined);
    const cache = JSON.parse(fs.readFileSync(path.join(dataDir, "updates", "state.json"), "utf8"));
    assert.ok(cache.nextCheckAt - cache.lastCheckedAt >= 12 * 60 * 60 * 1000);
    assert.equal(cache.manifestSha256, "b".repeat(64));
    assert.equal(cache.assetUrl, "https://github.com/fixture.zip");
    assert.equal(cache.manifestUrl, "https://github.com/release-manifest.json");
    updater.dismiss("v0.3.3.1");
    const restarted = createUpdater(config);
    try {
      assert.equal(restarted.status().dismissedVersion, found.latestVersion);
      assert.equal((await restarted.check()).state, "available");
      assert.equal(request[1].headers["If-None-Match"], '"fixture"');
      for (let i = 0; i < 3; i++) {
        const unavailable = await restarted.check();
        assert.equal(unavailable.state, "unavailable");
        assert.equal(unavailable.hasUpdate, false);
        assert.equal(unavailable.error, "");
      }
      assert.equal((await restarted.check()).state, "up_to_date");
    } finally { restarted.close(); }
  } finally { updater.close(); }
}));

test("测试模式默认零外网，排空检查覆盖正在进入的写操作和待发队列", () => fixture("quiesce", async options => {
  const o = createOrchestrator(options);
  const update = action => o.systemUpdate({ action });
  const events = [];
  const off = o.subscribe(event => events.push(event));
  try {
    assert.equal((await update("check")).state, "idle");
    assert.equal(fs.existsSync(path.join(options.dataDir, "updates", "state.json")), false);
    const save = o.saveSettings({ scope: "global", defaultExternalSessionVisible: true });
    assert.equal((await update("prepareCutover")).busy.activeWrites, 1);
    await save;
    o.db.upsertThread({ id: "queued", cwd: options.cwd, workspace: options.cwd, status: "idle" });
    o.db.upsertRun({ id: "queued-run", threadId: "queued", status: "queued", prompt: "waiting" });
    assert.equal((await update("prepareCutover")).busy.queuedRuns, 1);
    await o.manageQueue({ threadId: "queued", queueId: "queued-run", action: "cancel" });
    const specWrite = o.specCuration({ action: "setEnabled", workspace: options.cwd, enabled: true });
    assert.equal((await update("prepareCutover")).busy.activeSpecWrites, 1);
    await specWrite;
    assert.equal((await update("prepareCutover")).quiescing, true);
    await assert.rejects(o.delegateTask({ task: "later" }), updating);
    await assert.rejects(o.handleRpc("saveSettings", { scope: "global", autoCheckUpdates: false }), updating);
    await assert.rejects(update("check"), updating);
    await assert.rejects(o.specCuration({ action: "archive", workspace: options.cwd }), updating);
    const hostGate = o.getConversationPolicy({ hostToolName: "invoke_subagent" });
    assert.equal(hostGate.hostToolAllowed, false);
    assert.match(hostGate.hostToolReason, /DAEMON_UPDATING/);
    await assert.rejects(o.cancelTask({ runId: "absent" }), /找不到要中断/);
    await assert.rejects(o.respondRuntimeRequest({}), /找不到待处理/);
    assert.equal((await o.getBootstrap()).systemUpdate.state, "quiescing");
    const replay = await o.getEvents({ conversationId: "other-root" });
    assert.equal(replay.systemUpdate.state, "quiescing");
    assert.ok(replay.events.some(event => event.type === "system_update_changed"));
    assert.equal((await update("cancelCutover")).quiescing, false);
    assert.equal(events.filter(event => event.type === "system_update_changed").length, 2);
    assert.equal((await o.saveSettings({ autoCheckUpdates: false })).ok, true);
  } finally { off(); await o.shutdown(); }
}));

test("试用期启动即拦写，Daemon 内部排空路由和存活 PID 锁生效", () => fixture("probation", async options => {
  const { dataDir, cwd } = options;
  writeUpdateRecord(dataDir, "probation.json", { version: "0.3.3" });
  writeUpdateRecord(dataDir, "apply.lock", { pid: process.pid });
  await assert.rejects(ensureDaemon({ dataDir, timeoutMs: 100 }), updating);
  assert.equal(fs.existsSync(path.join(dataDir, "daemon-lease.json")), false);
  fs.unlinkSync(path.join(dataDir, "updates", "apply.lock"));
  const daemon = await startCoreDaemon(options);
  try {
    const pinnedOwner = readDaemonLease(dataDir);
    const rpc = (method, params) => daemonRpc(method, params, { dataDir, pinnedOwner, timeoutMs: 3000 });
    assert.equal((await rpc("getEvents")).systemUpdate.state, "quiescing");
    await assert.rejects(rpc("configureThread", {}), updating);
    assert.equal((await rpc("systemUpdate", { action: "cancelCutover" })).quiescing, true);
    fs.writeFileSync(path.join(dataDir, "updates", "probation.json"), "");
    await assert.rejects(rpc("configureThread", {}), updating);
    fs.unlinkSync(path.join(dataDir, "updates", "probation.json"));
    writeUpdateRecord(dataDir, "apply.lock", { pid: process.pid, phase: "applying" });
    await assert.rejects(rpc("systemUpdate", { action: "cancelCutover" }), { code: "UPDATE_ALREADY_COMMITTING" });
    fs.unlinkSync(path.join(dataDir, "updates", "apply.lock"));
    await assert.rejects(rpc("__prepareCutover", { _standalone: true }));
    daemon.orchestrator.db.upsertThread({ id: "pending", workspace: cwd, cwd });
    daemon.orchestrator.db.upsertRun({ id: "pending-run", threadId: "pending", status: "queued" });
    await assert.rejects(rpc("__shutdown", { requireCutover: true }), { code: "DAEMON_BUSY" });
    await rpc("manageQueue", { threadId: "pending", action: "clear" });
    assert.equal((await rpc("__prepareCutover")).quiescing, true);
    await assert.rejects(rpc("launchThread", { cwd }), updating);
    assert.equal((await rpc("systemUpdate", { action: "cancelCutover" })).quiescing, false);
  } finally { await daemon.shutdown(); }
}));

test("首选端口已占用时自动申请新的回环端口", () => fixture("preferred-port", async options => {
  const first = await startCoreDaemon(options);
  try {
    const second = await startCoreDaemon({ ...options, dataDir: path.join(options.dir, "second"), preferPort: first.port });
    try {
      assert.notEqual(second.port, first.port);
      assert.equal(second.host, "127.0.0.1");
    } finally { await second.shutdown(); }
  } finally { await first.shutdown(); }
}));

const win = process.platform === "win32";
const linkDirectory = (target, link) => fs.symlinkSync(target, link, win ? "junction" : "dir");
const unlinkDirectory = link => win ? fs.rmdirSync(link) : fs.unlinkSync(link);
test("installed runtime ignores exact OS metadata without accepting unknown dotfiles", () =>
  withProjectSandbox("posix-runtime-junk", dir => {
    const runtime = path.join(dir, "runtime");
    const control = path.join(dir, "control");
    fs.mkdirSync(runtime);
    const version = "1.2.3";
    const inventory = new Map();
    for (const name of RUNTIME_WHITELIST) {
      const contents = name === "plugin.json" ? JSON.stringify({ version }) : name;
      fs.writeFileSync(path.join(runtime, name), contents);
      inventory.set(name, createHash("sha256").update(contents).digest("hex"));
    }
    writeUpdateRecord(control, "install.json", { version, treeHash: runtimeTreeHash(inventory), origin: "zip", targetDir: runtime });
    for (const name of [".DS_Store", "._plugin.json", "Thumbs.db", "desktop.ini"]) {
      assert.equal(isOsMetadataJunk(name), true, name);
      fs.writeFileSync(path.join(runtime, name), "ignored");
    }
    fs.mkdirSync(path.join(runtime, "__MACOSX"));
    assert.equal(isOsMetadataJunk("__MACOSX"), true);
    assert.equal(installedRuntime(control, version).targetDir, runtime);
    for (const name of [".secret", ".DS_Store.bak", "Thumbs.db.bak", "desktop.INI", "nested/.DS_Store"]) {
      assert.equal(isOsMetadataJunk(name), false, name);
    }
    fs.writeFileSync(path.join(runtime, ".secret"), "unknown");
    assert.throws(() => installedRuntime(control, version), { code: "UPDATE_TARGET_MODIFIED" });
  }));

test("main module detection executes the publisher through a linked path", () =>
  withProjectSandbox("posix-main-link", dir => {
    const alias = path.join(dir, "repo alias");
    linkDirectory(repoRoot, alias);
    try {
      const entry = path.join(alias, "scripts", "publish-plugin.mjs");
      assert.equal(isMainModule(new URL("../../scripts/publish-plugin.mjs", import.meta.url), entry), true);
      assert.equal(isMainModule(import.meta.url, entry), false);
      const result = spawnSync(process.execPath, [entry, "--invalid"], { encoding: "utf8", timeout: 15_000 });
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Invalid publish options/);
    } finally { unlinkDirectory(alias); }
  }));

test("publisher reclaims dead publishing locks and copies to a same-volume temporary file on EXDEV", t =>
  withProjectSandbox("posix-publish-lock", dir => {
    const control = path.join(dir, "plugin_data", "agent-tower");
    const target = path.join(dir, "plugins", "agent-tower");
    const source = path.join(dir, "source");
    fs.mkdirSync(source);
    for (const name of RUNTIME_WHITELIST) {
      fs.cpSync(path.join(repoRoot, name), path.join(source, name), { recursive: true });
    }
    const options = { source, project: dir, target, control };
    const owner = spawnSync(process.execPath, ["-e", ""], { timeout: 15_000 });
    assert.equal(owner.status, 0);
    assert.equal(isPidAlive(owner.pid), false);
    writeUpdateRecord(control, "apply.lock", { id: "old", phase: "publishing", pid: owner.pid });
    writeUpdateRecord(control, "apply.lock.reclaim", { id: "old-guard", pid: owner.pid });
    const lockFile = updatePath(control, "apply.lock");
    const dest = path.join(target, "README.md");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(dest, "previous bytes");
    fs.writeFileSync(path.join(target, ".DS_Store"), "ignored");
    const rename = fs.renameSync;
    let movedFromTarget = false;
    const renameMock = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === dest && path.dirname(from) !== target) throw Object.assign(new Error("cross-volume"), { code: "EXDEV" });
      if (to === dest) {
        assert.equal(fs.readFileSync(dest, "utf8"), "previous bytes");
        assert.match(path.basename(from), /\.tmp$/);
        movedFromTarget = true;
      }
      return rename(from, to);
    });
    try { assert.equal(stage(options).status, "STAGED"); }
    finally { renameMock.mock.restore(); }
    assert.equal(movedFromTarget, true);
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(fs.readFileSync(path.join(target, ".DS_Store"), "utf8"), "ignored");
    const unknown = path.join(target, "core", ".secret");
    fs.writeFileSync(unknown, "preserve");
    assert.throws(() => stage(options), /Unsupported runtime file/);
    assert.equal(fs.readFileSync(unknown, "utf8"), "preserve");
    fs.unlinkSync(unknown);
    writeUpdateRecord(control, "apply.lock", { id: "live", phase: "publishing", pid: process.pid });
    assert.throws(() => stage(options), { code: "UPDATE_IN_PROGRESS" });
    assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).id, "live");
  }));
}
