import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openOrchestratorDb } from "../../core/db.mjs";
import { classifyEngineError, forceKillProcessTree, spawnNoWindow } from "../../core/engines/proc-utils.mjs";
import { runClaudeTurn } from "../../core/engines/claude-code.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { createDispatchModule } from "../../core/orchestrator/dispatch.mjs";
import { createWorktreesModule } from "../../core/orchestrator/worktrees.mjs";
import { createWatchdog } from "../../core/watchdog.mjs";
import { getWorktreeDiff } from "../../core/worktree.mjs";
import { git, offlineCatalog, project as initProject } from "../helpers/fixtures.mjs";
import { within } from "../helpers/process.mjs";
import { runsRoot, withProjectSandbox } from "../helpers/sandbox.mjs";

const MIN = 60_000;
let template;
test.before(() => { template = initProject(runsRoot(), `liveness-template-${process.pid}`); });
test.after(() => { fs.rmSync(template, { recursive: true, force: true, maxRetries: 4 }); });
function project(base, name) {
  fs.mkdirSync(base, { recursive: true });
  const target = path.join(base, name);
  fs.cpSync(template, target, { recursive: true });
  return target;
}
const write = (root, rel, text) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
function clockWatchdog(options = {}) {
  const clock = { now: 0 }, signals = [];
  const watchdog = createWatchdog({ now: () => clock.now, pollIntervalMs: 1, ...options,
    onSignal: (state, signal) => signals.push([state.runId, signal.kind]) });
  return { clock, signals, watchdog };
}
const tick = () => delay(2);
async function waitFor(read, label, attempts = 200) {
  for (let i = 0; i < attempts; i++) {
    const value = read();
    if (value) return value;
    await delay(2);
  }
  assert.fail(label);
}
async function openTower(dir, watchdogOptions) {
  const cwd = project(dir, "repo");
  const o = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd,
    catalogLoader: offlineCatalog, recoverStaleState: false, watchdogOptions, hostWakeSender: async () => ({ ok: true }) });
  o.db.saveSettings({ defaultOrchestrationMode: "complex", defaultProjectEnabled: true });
  return { o, cwd };
}
function driverFixture(o, steerSupported = false) {
  const turns = [];
  o.engineManager.runTurn = config => {
    const { promise: result, resolve } = Promise.withResolvers();
    const turn = { config, result, resolve, steered: [], cancels: 0, kills: 0,
      async steer(text) { this.steered.push(text); return { supported: steerSupported }; },
      async cancel() { this.cancels++; resolve({ status: "interrupted" }); },
      async forceKill() { this.kills++; resolve({ status: "interrupted" }); } };
    turns.push(turn);
    return turn;
  };
  return turns;
}

test("错误分类、统一三时钟与实质进度边界", async () => {
  assert.deepEqual(classifyEngineError("HTTP 429; Retry-After: 2"), { category: "rate_limit_transient", isRetryable: true, retryAfterMs: 2000 });
  assert.deepEqual(classifyEngineError("HTTP 429 insufficient_quota"), { category: "quota_exhausted", isRetryable: false });
  assert.equal(classifyEngineError({ code: "ECONNRESET" }).isRetryable, true);
  const { clock, signals, watchdog } = clockWatchdog({ softStallMs: 10, hardStallMs: 50, maxDurationMs: 100, hardCeilingMs: 1000, activeProgressGraceMs: 20 });
  try {
    for (const provider of ["kimi-code", "claude-code", "codex", "opencode"]) {
      watchdog.start({ runId: provider, provider, startedAt: 0 });
      assert.equal(watchdog.inspect(provider).hardCeilingMs, 1000);
    }
    watchdog.start({ runId: "max", provider: "kimi-code", effort: "max", startedAt: 0 });
    assert.equal(watchdog.inspect("max").limits.hard, 80);
    watchdog.observe("codex", { type: "tool_call", toolCallId: "build", status: "in_progress" });
    assert.equal(watchdog.inspect("codex").limits.tools, true);
    const state = watchdog.start({ runId: "transport", startedAt: 0 });
    clock.now = 10;
    await tick();
    assert.deepEqual(signals.at(-1), ["transport", "suspected_stall"]);
    for (const event of [{ type: "heartbeat", transportOnly: true }, { type: "heartbeat", subtype: "keep_alive" }, { type: "error" }]) {
      clock.now += 5;
      watchdog.observe("transport", event);
      assert.equal(state.lastProgressAt, 0);
      assert.equal(watchdog.inspect("transport").lastTransportAt, clock.now);
    }
    watchdog.observe("transport", { type: "heartbeat", subtype: "system" });
    assert.equal(state.warned, false);
    assert.equal(state.lastProgressAt, clock.now);
    clock.now = 81;
    watchdog.observe("max", { type: "file_change" });
    clock.now = 100;
    await tick();
    assert.ok(signals.some(([id, kind]) => id === "max" && kind === "budget_warning"));
    watchdog.phase("max", "waiting_approval", true);
    assert.equal(watchdog.inspect("max").autoStopInSeconds, null);
    watchdog.phase("max", "running");
    clock.now = 120;
    await tick();
    assert.ok(signals.some(([id, kind]) => id === "max" && kind === "stall_terminated"));
  } finally { watchdog.close(); }
  const explicit = createWatchdog({ now: () => 0, softStallMs: 30, hardStallMs: 100, pollIntervalMs: 60_000 });
  try {
    explicit.start({ runId: "advisor", role: "advisor" });
    assert.deepEqual(explicit.inspect("advisor").limits, { soft: 30, hard: 100, tools: false });
    explicit.start({ runId: "small-max", effort: "max" });
    assert.equal(explicit.inspect("small-max").limits.hard, 160);
  } finally { explicit.close(); }
});

test("工具失败指纹去重、预算扩展和被动宿主不误杀", async () => {
  const { clock, signals, watchdog } = clockWatchdog({ softStallMs: MIN, hardStallMs: 3 * MIN, maxDurationMs: 90 * MIN });
  try {
    for (const runId of ["loop", "different", "whitespace"]) {
      watchdog.start({ runId });
      for (let i = 0; i < 6; i++) {
        const input = { file: runId === "different" ? i : "ab"[i % 2] + (runId === "whitespace" ? " ".repeat(i + 1) + "x" : "") };
        const event = { type: "tool_call", id: String(i), name: "read", input };
        watchdog.observe(runId, event);
        const completion = { type: "tool_result", id: event.id, ...(runId === "loop" && i % 2 ? { status: "failed", error: "missing\n" + i } : {}) };
        watchdog.observe(runId, completion);
        watchdog.observe(runId, completion);
      }
      assert.equal(watchdog.inspect(runId).terminated, runId === "loop");
    }
    assert.deepEqual(signals.filter(([, kind]) => kind === "doom_loop"), [["loop", "doom_loop"]]);
    watchdog.start({ runId: "extend" });
    clock.now = MIN;
    await tick();
    assert.equal(watchdog.inspect("extend").warned, true);
    assert.deepEqual(watchdog.extendBudget("extend"), { ok: true, budgetMs: 105 * MIN, hardCeilingMs: 180 * MIN, extendedCount: 1, clearedStall: true });
    assert.equal(watchdog.extendBudget("extend", Infinity).reason, "invalid_extension");
    watchdog.start({ runId: "passive", managed: false });
    clock.now += 10 * MIN;
    await tick();
    assert.equal(watchdog.inspect("passive").terminated, false);
  } finally { watchdog.close(); }
});

test("runPulse 区分重试、工具、后台、审批与重启后的 DB 回退", () => {
  const now = Date.now(), activeRuns = new Map(), inspect = new Map();
  let latest;
  const dispatch = createDispatchModule({ activeRuns, watchdog: { inspect: id => inspect.get(id) }, db: { getRunLatestActivity: () => latest, listTurnItems: () => [] } });
  activeRuns.set("retry", { startedAt: now - 600_000, lastEventAt: now - 5000, phase: "reasoning", retryPending: true });
  assert.equal(dispatch.runPulse({ id: "retry", status: "starting" }).phase, "retry_backoff");
  activeRuns.set("run", { startedAt: now - 900_000, lastEventAt: now - 300_000, phase: "reasoning", stepCount: 0, outputChars: 0 });
  inspect.set("run", { warned: true, terminated: false, phase: "running", inFlightTools: [], backgroundWorkCount: 0, lastEventAt: now - 300_000, autoStopInSeconds: 600 });
  assert.equal(dispatch.runPulse({ id: "run", status: "running" }).watchdogState, "suspected_stall");
  assert.equal(dispatch.isRunAlive(dispatch.runPulse({ id: "run", status: "running" })), false);
  inspect.get("run").inFlightTools = ["build"];
  assert.equal(dispatch.runPulse({ id: "run", status: "running" }).phase, "tool");
  inspect.get("run").inFlightTools = [];
  inspect.get("run").backgroundWorkCount = 2;
  assert.equal(dispatch.runPulse({ id: "run", status: "running" }).phase, "background");
  inspect.get("run").waitingOnWakeup = true;
  assert.match(dispatch.runPulse({ id: "run", status: "running" }).waitingOn, /定时唤醒/);
  activeRuns.set("approval", { startedAt: now, lastEventAt: now, phase: "waiting_approval" });
  inspect.set("approval", { phase: "waiting_approval", inFlightTools: [], backgroundWorkCount: 0, autoStopInSeconds: null });
  assert.equal(dispatch.isRunAlive(dispatch.runPulse({ id: "approval", status: "waiting_approval" })), false);
  latest = { type: "tool_call", title: "pytest", updatedAt: now - 30_000, textChars: 0, itemCount: 7 };
  const fallback = dispatch.runPulse({ id: "gone", status: "running", startedAt: now - 120_000 });
  assert.deepEqual([fallback.phase, fallback.lastTool, fallback.stepCount, fallback.watchdogState], ["tool", "pytest", 7, "unmonitored"]);
  assert.equal(dispatch.runPulse({ id: "done", status: "completed" }), null);
});

test("SQLite 轻量增量与 tail 正序保留最新活动", () => withProjectSandbox("pulse-db", dir => {
  const db = openOrchestratorDb(path.join(dir, "tower.sqlite"));
  try {
    db.upsertThread({ id: "thr", workspace: dir });
    db.upsertRun({ id: "run", threadId: "thr", status: "running", prompt: "go" });
    assert.equal(db.getRunLatestActivity("run"), null);
    db.appendTurnItemDelta("item", { threadId: "thr", runId: "run", type: "reasoning", textDelta: "ab" });
    const appended = db.appendTurnItemDelta("item", { threadId: "thr", runId: "run", type: "reasoning", textDelta: "cd" });
    assert.deepEqual(Object.keys(appended).sort(), ["id", "runId", "threadId", "type", "updatedAt"]);
    assert.equal(db.getTurnItem("item").text, "abcd");
    db.upsertTurnItem({ id: "tool", threadId: "thr", runId: "run", type: "tool_call", title: "npm test", status: "in_progress" });
    assert.deepEqual([db.getRunLatestActivity("run").title, db.getRunLatestActivity("run").itemCount], ["npm test", 2]);
    for (let i = 0; i < 5; i++) db.upsertTurnItem({ id: `i${i}`, threadId: "thr", type: "user_message", text: String(i) });
    assert.deepEqual(db.listTurnItems({ threadId: "thr", limit: 2, tail: true }).map(item => item.id), ["i3", "i4"]);
    assert.equal(db.appendTurnItemDelta("missing", { textDelta: "x" }), null);
  } finally { db.close(); }
}));

test("429 原地退避、硬额度不重放且副作用后只唤醒", () => withProjectSandbox("retry-policy", async dir => {
  const { o, cwd } = await openTower(dir, { baseRetryDelayMs: 5 });
  const ctx = { cwd, conversationId: "root", presetKey: "executor_codex" };
  let calls = 0;
  o.engineManager.runTurn = ({ onEvent }) => {
    calls++;
    if (calls === 1) return { result: Promise.resolve({ status: "failed", error: "HTTP 429 Too Many Requests", retryAfterMs: 1 }) };
    return { result: Promise.resolve({ status: "completed", assistantText: "完成" }) };
  };
  try {
    const retried = await o.delegateTask({ ...ctx, task: "retry", mode: "wait" });
    assert.equal(retried.status, "completed");
    assert.equal(calls, 2);
    assert.equal(o.db.getThread(retried.threadId).meta.health.state, "healthy");
    await waitFor(() => !o.db.getThread(retried.threadId).activeRunId, "retry settled");
    o.engineManager.runTurn = () => { calls++; return { result: Promise.resolve({ status: "failed", error: "HTTP 429 insufficient_quota" }) }; };
    const beforeQuota = calls;
    const quota = await o.retryRun({ threadId: retried.threadId, runId: retried.runId, wait: true });
    assert.equal(quota.status, "failed");
    assert.equal(calls, beforeQuota + 1, `hard quota must not replay: ${JSON.stringify(quota)}`);
    assert.equal((await o.listHealthIncidents(ctx)).incidents[0].kind, "quota_exhausted");
    o.engineManager.runTurn = ({ onEvent }) => {
      calls++;
      onEvent({ type: "file_change", itemId: "write", status: "completed" });
      onEvent({ type: "error", error: "429 overloaded" });
      return { result: Promise.resolve({ status: "failed", error: "429 overloaded" }) };
    };
    const beforeWrite = calls;
    await o.retryRun({ threadId: retried.threadId, wait: true });
    assert.equal(calls, beforeWrite + 1, "a write side effect must not replay");
    assert.equal((await o.listHealthIncidents(ctx)).incidents[0].kind, "fatal_error");
  } finally { await o.shutdown(); }
}));

test("Steer、队列滚动与 expectedRunId 取消息保护", () => withProjectSandbox("steer-cancel", async dir => {
  const { o, cwd } = await openTower(dir);
  const turns = driverFixture(o, true);
  const params = { cwd, conversationId: "root", presetKey: "executor_codex", isolation: "shared" };
  try {
    const first = await o.delegateTask({ ...params, task: "first" });
    await waitFor(() => turns[0], "first turn");
    o.db.upsertThread({ id: first.threadId, permissionMode: "auto", interactionMode: "plan" });
    o.db.upsertRun({ id: first.runId, threadId: first.threadId, permissionMode: "default", interactionMode: "" });
    assert.equal((await o.sendToThread({ threadId: first.threadId, message: "inherit", mode: "steer", permissionMode: null })).action, "steered_live");
    const queued = await o.sendToThread({ threadId: first.threadId, message: "queued", mode: "queue" });
    turns[0].resolve({ status: "completed" });
    await waitFor(() => turns[1], "queued rollover");
    assert.equal(o.db.getThread(first.threadId).activeRunId, queued.queuedRunId);
    const stale = await o.cancelTask({ threadId: first.threadId, expectedRunId: first.runId, force: true });
    assert.equal(stale.cancelState, "stale_run");
    assert.equal(turns[1].kills, 0);
    const stopped = await o.cancelTask({ threadId: first.threadId, expectedRunId: first.runId });
    assert.equal(stopped.runId, queued.queuedRunId);
    assert.equal(turns[1].cancels, 1);
    const retry = await o.retryRun({ threadId: first.threadId });
    await waitFor(() => turns[2], "retry turn");
    assert.equal(o.db.getRun(retry.runId).meta.taskId, first.taskId);
    turns[2].resolve({ status: "completed", assistantText: "retry report", stopReason: "end_turn" });
    const settled = await o.getTaskStatus({ taskId: first.taskId, wait: true, timeoutMs: 3000 });
    assert.equal(settled.finalReport, "retry report");
    assert.equal((await o.readThread({ threadId: first.threadId })).thread.orderCount, 2, "retry must not add a third work order");
  } finally { await o.shutdown(); }
}));

test("MCP 健康回合拒绝取消，用户显式停止与原生 nudge 留审计", () => withProjectSandbox("alive-guard", async dir => {
  const { o, cwd } = await openTower(dir);
  const turns = driverFixture(o, true);
  try {
    const task = await o.delegateTask({ cwd, conversationId: "root", presetKey: "executor_codex", task: "work" });
    await waitFor(() => turns[0], "turn");
    turns[0].config.onEvent({ type: "message_delta", delta: "report" });
    const running = await o.getTaskStatus({ taskId: task.taskId });
    assert.equal(running.pulse.phase, "reporting");
    const refused = await o.cancelTask({ taskId: task.taskId, _agentTowerSurface: "mcp" });
    assert.equal(refused.cancelState, "refused_alive");
    assert.equal(o.db.getRun(task.runId).status, "running");
    const sent = await o.sendToThread({ threadId: task.threadId, mode: "nudge", message: "check progress" });
    assert.equal(sent.action, "steered_live");
    assert.deepEqual(turns[0].steered, ["check progress"]);
    const allowed = await o.cancelTask({ taskId: task.taskId, _agentTowerSurface: "mcp", userRequested: true, reason: "用户要求停止" });
    assert.equal(allowed.cancelled, true);
    await waitFor(() => o.db.getRun(task.runId).status === "interrupted", "interrupted");
    assert.deepEqual([o.db.getRun(task.runId).meta.cancel.surface, o.db.getRun(task.runId).meta.cancel.userRequested], ["mcp", true]);
    assert.equal((await o.getTaskStatus({ taskId: task.taskId })).pulse, undefined);
  } finally { await o.shutdown(); }
}));

test("后台子代理持有长工具窗口，短屏障内结算并收割残留 CLI", () => withProjectSandbox("claude-background", async dir => {
  const script = write(dir, "claude.mjs", String.raw`
    import readline from "node:readline";
    const send = value => console.log(JSON.stringify({ session_id: "bg", ...value }));
    setInterval(() => {}, 60000);
    readline.createInterface({ input: process.stdin }).once("line", () => {
      send({ type: "system", subtype: "init", model: "claude-test" });
      send({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "agent", name: "Agent", input: { run_in_background: true } }] } });
      send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "agent", content: "Async agent launched" }] } });
      send({ type: "result", subtype: "success", stop_reason: "end_turn", result: "interim" });
      setTimeout(() => {
        send({ type: "user", message: { content: [{ type: "text", text: "<task-notification><tool-use-id>agent</tool-use-id><status>completed</status></task-notification>" }] } });
        send({ type: "assistant", message: { id: "m2", content: [{ type: "text", text: "final report" }] } });
        send({ type: "result", subtype: "success", stop_reason: "end_turn", result: "final report" });
      }, 20);
    });
  `);
  const events = [];
  const handle = runClaudeTurn({ cwd: dir, prompt: "go", permissionMode: "auto", settledExitGraceMs: 20,
    resolveBinary: () => ({ command: process.execPath, prefixArgs: [script], resolvedPath: script }),
    strictMcpSupport: () => false, onEvent: event => events.push(event) });
  const result = await within(handle.result, 3000, "background result");
  assert.equal(result.status, "completed", result.error);
  assert.match(result.assistantText, /final report/);
  assert.deepEqual(events.filter(event => event.type === "background_work").map(event => [event.activeCount, event.waitingOnWakeup]), [[1, false], [0, false]]);
  const wd = createWatchdog({ now: () => 0, softStallMs: 100, hardStallMs: 200, toolSoftStallMs: 1000, toolHardStallMs: 5000, pollIntervalMs: 60_000 });
  try {
    wd.start({ runId: "r" });
    wd.observe("r", { type: "background_work", activeCount: 1 });
    assert.deepEqual(wd.inspect("r").limits, { soft: 1000, hard: 5000, tools: true });
    wd.observe("r", { type: "background_work", activeCount: -3 });
    assert.equal(wd.inspect("r").backgroundWorkCount, 0);
  } finally { wd.close(); }
}));

test("工区变更统计、重命名两端与单文件字面路径", () => withProjectSandbox("worktree-diff", async dir => {
  const cwd = project(dir, "repo");
  write(cwd, "tracked.txt", "keep\nremove\n");
  write(cwd, "[id].js", "base\n");
  git(cwd, "add", ".");
  git(cwd, "-c", "user.name=T", "-c", "user.email=t@invalid.local", "commit", "-m", "base");
  const wt = path.join(dir, "wt");
  git(cwd, "worktree", "add", "-b", "feature", wt);
  write(wt, "tracked.txt", "keep\n");
  write(wt, "新文件.txt", "new\n");
  git(wt, "mv", "[id].js", "renamed.js");
  const diff = await getWorktreeDiff({ cwd: wt, includePatch: false });
  const paths = diff.files.map(file => file.path);
  assert.ok(paths.includes("tracked.txt") && paths.includes("新文件.txt"));
  assert.equal(diff.files.find(file => file.path === "renamed.js")?.status, "renamed");
  assert.equal(diff.files.find(file => file.path === "tracked.txt")?.deletions, 1);
  assert.equal(diff.files.find(file => file.path === "新文件.txt")?.additions, 1);
  write(cwd, "[id].js", "changed\n");
  const single = await getWorktreeDiff({ cwd, filePath: "[id].js", includePatch: false });
  assert.deepEqual(single.files.map(file => file.path), ["[id].js"]);
  assert.equal(fs.existsSync(path.join(cwd, ".agent-tower")), false);
}));

test("父进程退出后仍按进程树收割真实子孙", () => withProjectSandbox("process-tree", async dir => {
  const middleCode = `const {spawn}=require("node:child_process");const child=spawn(process.execPath,["-e","setTimeout(()=>{},5000)"],{stdio:["ignore","inherit","inherit"],windowsHide:true});child.once("spawn",()=>{console.log(process.pid+" "+child.pid);process.send("ready")});setTimeout(()=>{},5000);`;
  const parent = spawnNoWindow(process.execPath, ["-e", `const {spawn}=require("node:child_process");const child=spawn(process.execPath,["-e",process.argv[1]],{stdio:["ignore","inherit","inherit","ipc"],windowsHide:true});child.once("message",()=>process.exit(0));`, middleCode],
    { cwd: dir, detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(parent, "exit"), closed = once(parent, "close"), pids = [];
  try {
    const [chunk] = await within(once(parent.stdout, "data"), 3000, "descendant PIDs");
    pids.push(...String(chunk).trim().split(" ").map(Number));
    assert.equal(pids.length, 2);
    assert.deepEqual(await within(exited, 3000, "parent exit"), [0, null]);
    await forceKillProcessTree(parent, { processGroup: true });
    await within(closed, 3000, "descendant pipes closed");
    if (process.platform === "win32") for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } finally {
    for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch {}
    await forceKillProcessTree(parent, { processGroup: true });
  }
}));

test("未映射会话在 DB/Git 前返回空工区列表", async () => {
  const module = createWorktreesModule({ scopePolicy: { explicitExecutionRoot() {}, resolveEffectiveRootConversationId: () => "" } });
  assert.deepEqual(await module.listWorktrees({ conversationId: "unmapped", includeHistory: true }), { worktrees: [], history: [] });
});
