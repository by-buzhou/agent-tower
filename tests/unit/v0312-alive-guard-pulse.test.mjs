import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openOrchestratorDb } from "../../core/db.mjs";
import { resolveTranscriptPath } from "../../core/engines/agy-native.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { createDispatchModule } from "../../core/orchestrator/dispatch.mjs";
import { createWatchdog } from "../../core/watchdog.mjs";
import { MCP_TOOLS, slimMcpPayload } from "../../sidecars/studio/mcp-entry.mjs";
import { offlineCatalog, project } from "../helpers/fixtures.mjs";
import { repoRoot, runsRoot, withProjectSandbox } from "../helpers/sandbox.mjs";

process.env.AGENT_TOWER_TEST_ROOT ??= runsRoot();
const MIN = 60_000;
const agyPreset = { group: "executor", label: "原生 Argon", provider: "antigravity", model: "gemini-4-argon", effort: "high" };

function clockWatchdog(options = {}) {
  const clock = { now: 0 };
  const signals = [];
  const watchdog = createWatchdog({ now: () => clock.now, pollIntervalMs: 1, ...options,
    onSignal: (state, s) => signals.push([state.runId, s.kind]) });
  return { clock, signals, watchdog };
}

const tick = () => delay(8);

function driverFixture(o, { steerSupported = false } = {}) {
  const turns = [];
  o.engineManager.runTurn = config => {
    const { promise: result, resolve } = Promise.withResolvers();
    const turn = { config, result, resolve,
      async cancel() { resolve({ status: "interrupted" }); },
      async forceKill() { resolve({ status: "interrupted" }); },
      async steer() { return { supported: steerSupported }; } };
    turns.push(turn);
    return turn;
  };
  return turns;
}

async function waitFor(read, label, attempts = 400) {
  for (let i = 0; i < attempts; i++) {
    const value = read();
    if (value) return value;
    await delay(10);
  }
  assert.fail(label);
}

async function openTower(dir, cwd, watchdogOptions, hostWakeSender) {
  const o = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog,
    recoverStaleState: false, watchdogOptions, hostWakeSender });
  await o.saveSettings({ defaultOrchestrationMode: "complex" });
  // MCP-surface calls are only honoured on taken-over projects.
  await o.saveSettings({ scope: "project", workspace: cwd, projectEnabled: true });
  return o;
}

// ---------------- C02 watchdog ----------------

test("C02 unified defaults: every engine gets 5/15m reasoning and 6/30m tool windows", () => {
  const { watchdog } = clockWatchdog();
  try {
    for (const provider of ["kimi-code", "claude-code", "codex", "opencode"]) {
      watchdog.start({ runId: provider, provider, startedAt: 0 });
      assert.deepEqual(watchdog.inspect(provider).limits, { soft: 300_000, hard: 900_000, tools: false }, provider);
      assert.equal(watchdog.inspect(provider).hardCeilingMs, 3 * 60 * MIN);
    }
    watchdog.observe("codex", { type: "tool_call", toolCallId: "build", status: "in_progress" });
    assert.deepEqual(watchdog.inspect("codex").limits, { soft: 360_000, hard: 1_800_000, tools: true });
  } finally { watchdog.close(); }
});

test("C02 a 20-minute max-effort Kimi think is warned but never killed; it is killed after the 1.6x window", async () => {
  const { clock, signals, watchdog } = clockWatchdog();
  try {
    watchdog.start({ runId: "kimi", provider: "kimi-code", effort: "max", startedAt: 0 });
    assert.equal(watchdog.inspect("kimi").limits.hard, 1_440_000);
    clock.now = 20 * MIN;
    await tick();
    assert.deepEqual(signals, [["kimi", "suspected_stall"]]);
    assert.equal(watchdog.inspect("kimi").autoStopInSeconds, 240);
    clock.now = 24 * MIN;
    await tick();
    assert.deepEqual(signals.at(-1), ["kimi", "stall_terminated"]);
  } finally { watchdog.close(); }
});

test("C02 advisors get a 20m hard floor unless hardStallMs is explicitly shrunk; xhigh multiplies", () => {
  const { watchdog } = clockWatchdog();
  const explicit = createWatchdog({ now: () => 0, softStallMs: 30, hardStallMs: 100, pollIntervalMs: 60_000 });
  try {
    watchdog.start({ runId: "adv", provider: "codex", role: "advisor", startedAt: 0 });
    assert.equal(watchdog.inspect("adv").limits.hard, 1_200_000);
    watchdog.start({ runId: "adv-x", provider: "codex", role: "advisor", effort: "xhigh", startedAt: 0 });
    assert.equal(watchdog.inspect("adv-x").limits.hard, 1_440_000);
    watchdog.start({ runId: "exec-high", provider: "codex", role: "executor", effort: "high", startedAt: 0 });
    assert.equal(watchdog.inspect("exec-high").limits.hard, 900_000);
    explicit.start({ runId: "small", provider: "codex", role: "advisor", startedAt: 0 });
    assert.deepEqual(explicit.inspect("small").limits, { soft: 30, hard: 100, tools: false }, "test-sized windows stay small");
    explicit.start({ runId: "small-max", provider: "codex", effort: "max", startedAt: 0 });
    assert.equal(explicit.inspect("small-max").limits.hard, 160);
  } finally { watchdog.close(); explicit.close(); }
});

test("C02 budget warns once, waits pause elapsed time, and only the final ceiling stops a chatty run", async () => {
  const { clock, signals, watchdog } = clockWatchdog({ maxDurationMs: 10 * MIN, advisorMaxDurationMs: 5 * MIN });
  try {
    watchdog.start({ runId: "exec", provider: "codex", startedAt: 0 });
    watchdog.start({ runId: "adv", provider: "codex", role: "advisor", startedAt: 0 });
    assert.equal(watchdog.inspect("exec").maxDurationMs, 10 * MIN);
    assert.equal(watchdog.inspect("adv").maxDurationMs, 5 * MIN);
    assert.equal(watchdog.inspect("exec").hardCeilingMs, 20 * MIN);
    assert.equal(watchdog.inspect("adv").hardCeilingMs, 10 * MIN);
    clock.now = 1 * MIN;
    const info = watchdog.inspect("exec");
    assert.equal(info.startedAt, 0);
    assert.equal(info.lastEventAt, 0);
    assert.equal(info.autoStopInSeconds, 840, "the upcoming soft budget gets a full 5-minute grace");
    assert.equal(info.stopRule, "budget_grace");
    watchdog.phase("exec", "waiting_approval", true);
    assert.equal(watchdog.inspect("exec").autoStopInSeconds, null);
    clock.now = 5 * MIN;
    watchdog.observe("adv", { type: "heartbeat" });
    await tick();
    clock.now = 8 * MIN;
    watchdog.observe("adv", { type: "heartbeat" });
    await tick();
    watchdog.phase("exec", "running");
    for (const at of [9, 10, 11, 12, 17, 18, 26]) {
      clock.now = at * MIN;
      watchdog.observe("exec", { type: "heartbeat" });
      watchdog.observe("adv", { type: "heartbeat" });
      await tick();
    }
    assert.deepEqual(signals.filter(([id]) => id === "adv"), [["adv", "budget_warning"], ["adv", "ceiling_warning"], ["adv", "stall_terminated"]]);
    assert.deepEqual(signals.filter(([id]) => id === "exec"), [["exec", "budget_warning"], ["exec", "ceiling_warning"]]);
    assert.equal(watchdog.inspect("exec").budgetWarned, true);
    assert.equal(watchdog.inspect("exec").autoStopInSeconds, 60);
    assert.equal(watchdog.inspect("exec").terminated, false);
    clock.now = 27 * MIN;
    watchdog.observe("exec", { type: "heartbeat" });
    await tick();
    assert.deepEqual(signals.filter(([id]) => id === "exec"), [["exec", "budget_warning"], ["exec", "ceiling_warning"], ["exec", "stall_terminated"]]);
  } finally { watchdog.close(); }
});

test("C02 transport-only events leave progress and stall recovery independent", async () => {
  const { clock, signals, watchdog } = clockWatchdog({ softStallMs: 10, hardStallMs: 50 });
  try {
    const state = watchdog.start({ runId: "r" });
    clock.now = 10;
    await tick();
    assert.deepEqual(signals, [["r", "suspected_stall"]]);
    for (const event of [{ type: "heartbeat", transportOnly: true }, { type: "heartbeat", subtype: "keep_alive" }, { type: "error" }]) {
      clock.now += 5;
      watchdog.observe("r", event);
      assert.equal(state.lastProgressAt, 0);
      assert.equal(watchdog.inspect("r").lastEventAt, 0);
      assert.equal(watchdog.inspect("r").lastTransportAt, clock.now);
      assert.equal(watchdog.inspect("r").warned, true);
    }
    clock.now = 30;
    watchdog.observe("r", { type: "heartbeat", subtype: "system" });
    assert.equal(state.lastProgressAt, 30);
    assert.equal(state.lastTransportAt, 30);
    assert.equal(state.warned, false);
    clock.now = 80;
    watchdog.observe("r", { type: "heartbeat", transportOnly: true });
    await tick();
    assert.deepEqual(signals.slice(1), [["r", "suspected_stall"], ["r", "stall_terminated"]]);
  } finally { watchdog.close(); }
});

test("C02 over-budget silence stops at the grace boundary while pending work has its own stall limit", async () => {
  const { clock, signals, watchdog } = clockWatchdog({
    maxDurationMs: 100, hardCeilingMs: 1000, activeProgressGraceMs: 20,
    softStallMs: 110, hardStallMs: 200, toolSoftStallMs: 120, toolHardStallMs: 250,
  });
  try {
    for (const id of ["silent", "tool", "background", "wakeup"]) watchdog.start({ runId: id });
    watchdog.observe("tool", { type: "tool_call", id: "build" });
    watchdog.observe("background", { type: "background_work", activeCount: 1 });
    watchdog.observe("wakeup", { type: "background_work", waitingOnWakeup: true });
    clock.now = 81;
    watchdog.observe("silent", { type: "file_change" });
    clock.now = 100;
    await tick();
    assert.deepEqual(signals, ["silent", "tool", "background", "wakeup"].map(id => [id, "budget_warning"]));
    clock.now = 101;
    watchdog.observe("silent", { type: "heartbeat", transportOnly: true });
    await tick();
    assert.equal(watchdog.inspect("silent").terminated, false);
    assert.equal(watchdog.inspect("silent").stopRule, "budget_grace");
    clock.now = 120;
    await tick();
    assert.deepEqual(signals.filter(([, kind]) => kind === "stall_terminated"), [["silent", "stall_terminated"]]);
    assert.equal(watchdog.inspect("tool").terminated, false);
    assert.equal(watchdog.inspect("tool").stopRule, "tool_hard_stall");
    assert.equal(watchdog.inspect("tool").hardCeilingMs, 1000);
    clock.now = 250;
    await tick();
    assert.deepEqual(signals.filter(([id, kind]) => id !== "silent" && kind === "stall_terminated").map(([id]) => id),
      ["tool", "background", "wakeup"]);
  } finally { watchdog.close(); }
});

test("C02 countdown follows renewed progress grace, pending work and terminal state", async () => {
  const { clock, watchdog } = clockWatchdog({ maxDurationMs: 60_000, hardCeilingMs: 300_000, activeProgressGraceMs: 10_000 });
  try {
    watchdog.start({ runId: "r" });
    const remaining = () => watchdog.inspect("r").autoStopInSeconds;
    clock.now = 59_000;
    assert.equal(remaining(), 11);
    watchdog.observe("r", { type: "message_delta" });
    assert.equal(remaining(), 11);
    clock.now = 60_000;
    await tick();
    watchdog.observe("r", { type: "heartbeat", transportOnly: true });
    assert.equal(remaining(), 10);
    watchdog.observe("r", { type: "tool_call", id: "build" });
    assert.equal(remaining(), 240);
    watchdog.observe("r", { type: "tool_result", id: "build" });
    assert.equal(remaining(), 10);
    clock.now += 10_000;
    await tick();
    assert.equal(watchdog.inspect("r").terminated, true);
    assert.equal(remaining(), 0);
  } finally { watchdog.close(); }
});

test("C02 increasing the soft budget alone cannot extend the three-hour ceiling", async () => {
  const { clock, signals, watchdog } = clockWatchdog({ maxDurationMs: 120 * MIN });
  try {
    watchdog.start({ runId: "r" });
    clock.now = 180 * MIN;
    watchdog.observe("r", { type: "message_delta" });
    await tick();
    assert.deepEqual(signals, [["r", "stall_terminated"]]);
  } finally { watchdog.close(); }
});

test("C01 advisor crosses 60 minutes with five minutes of visible grace and gets the ten-minute ceiling warning", async () => {
  const { clock, signals, watchdog } = clockWatchdog();
  try {
    for (const runId of ["quiet", "chatty"]) watchdog.start({ runId, role: "advisor" });
    clock.now = 58 * MIN;
    for (const runId of ["quiet", "chatty"]) watchdog.observe(runId, { type: "message_delta" });
    clock.now = 60 * MIN;
    await tick();
    assert.deepEqual(signals, [["quiet", "budget_warning"], ["chatty", "budget_warning"]]);
    assert.equal(watchdog.inspect("quiet").autoStopInSeconds, 300);
    assert.equal(watchdog.inspect("quiet").stopRule, "budget_grace");
    clock.now = 65 * MIN - 1;
    watchdog.observe("chatty", { type: "message_delta" });
    await tick();
    assert.equal(watchdog.inspect("quiet").terminated, false);
    clock.now++;
    await tick();
    assert.equal(watchdog.inspect("quiet").terminated, true);
    clock.now = 170 * MIN;
    watchdog.observe("chatty", { type: "message_delta" });
    await tick();
    assert.equal(watchdog.inspect("chatty").ceilingWarned, true);
    assert.equal(signals.filter(([id, kind]) => id === "chatty" && kind === "ceiling_warning").length, 1);
    clock.now = 180 * MIN;
    await tick();
    assert.equal(watchdog.inspect("chatty").stopRule, "hard_ceiling");
  } finally { watchdog.close(); }
});

test("C02 only metadata with a phase transition or growing token counters counts as progress", () => {
  const { clock, watchdog } = clockWatchdog();
  try {
    const state = watchdog.start({ runId: "r" });
    const observe = event => { clock.now++; watchdog.observe("r", event); };
    observe({ type: "title_updated" });
    observe({ type: "status_change", status: "starting" });
    assert.equal(state.lastProgressAt, 0);
    observe({ type: "session_bound" });
    assert.equal(state.phase, "running");
    assert.equal(state.lastProgressAt, 3);
    observe({ type: "session_bound" });
    observe({ type: "status_change", status: "running" });
    assert.equal(state.lastProgressAt, 3);
    observe({ type: "usage_update", usage: { inputTokens: 7, contextLimit: 300 } });
    observe({ type: "usage_updated", usage: { inputTokens: 7, contextLimit: 500 } });
    observe({ type: "usage_updated", usage: { inputTokens: 5 } });
    observe({ type: "usage_updated", usage: { inputTokens: 7 } });
    assert.equal(state.lastProgressAt, 6);
    assert.equal(state.lastTransportAt, 9);
    observe({ type: "usage_updated" });
    assert.equal(state.lastProgressAt, 10);
    observe({ type: "status_change", status: "waiting_input" });
    assert.equal(state.lastProgressAt, 11);
    assert.equal(watchdog.inspect("r").stopRule, null);
  } finally { watchdog.close(); }
});

test("C01 extension leaves healthy silence alone and preserves the ceiling warning at 170m", async () => {
  const { clock, watchdog, signals } = clockWatchdog();
  try {
    watchdog.start({ runId: "r" });
    clock.now = MIN;
    const before = watchdog.inspect("r").autoStopInSeconds;
    watchdog.extendBudget("r", 60 * MIN);
    watchdog.extendBudget("r", 60 * MIN);
    assert.equal(watchdog.inspect("r").autoStopInSeconds, before);
    clock.now = 170 * MIN;
    watchdog.observe("r", { type: "message_delta" });
    await tick();
    assert.deepEqual(signals, [["r", "ceiling_warning"]]);
  } finally { watchdog.close(); }
});

test("C01 tool hard stall honors visible grace, including an approval pause", async () => {
  const { clock, watchdog } = clockWatchdog({ maxDurationMs: MIN, hardCeilingMs: 20 * MIN,
    hardStallMs: MIN + 1000, toolHardStallMs: MIN + 1000, activeProgressGraceMs: 1000, postBudgetGraceMs: 5000 });
  try {
    watchdog.start({ runId: "r" });
    watchdog.observe("r", { type: "tool_call", id: "tool" });
    clock.now = MIN;
    await tick();
    assert.equal(watchdog.inspect("r").budgetWarned, true);
    clock.now += 1000;
    await tick();
    assert.equal(watchdog.inspect("r").terminated, false);
    assert.equal(watchdog.inspect("r").autoStopInSeconds, 4);
    watchdog.phase("r", "waiting_approval", true);
    clock.now += 2 * MIN;
    assert.equal(watchdog.inspect("r").stopRule, null);
    watchdog.phase("r", "running");
    watchdog.observe("r", { type: "tool_result", id: "tool" });
    assert.equal(watchdog.inspect("r").autoStopInSeconds, 4);
  } finally { watchdog.close(); }
});

test("C02 AB cycling fingerprints completed tools once and distinguish different inputs", () => {
  const { signals, watchdog } = clockWatchdog();
  try {
    for (const runId of ["loop", "different", "whitespace", "same"]) {
      watchdog.start({ runId });
      for (let i = 0; i < 6; i++) {
        const input = { file: runId === "loop" ? "ab"[i % 2] : runId === "different" ? i :
          runId === "whitespace" ? "ab"[i % 2] + " ".repeat(i + 1) + "x" : "a" };
        const evt = { type: "tool_call", id: String(i), name: "read", input };
        watchdog.observe(runId, evt);
        const completion = { type: "tool_result", id: evt.id, ...(runId === "loop" && i % 2
          ? { status: "failed", error: "missing\n" + i } : {}) };
        watchdog.observe(runId, completion);
        watchdog.observe(runId, completion);
        assert.equal(watchdog.inspect(runId).terminated, runId === "loop" && i === 5);
      }
    }
    assert.deepEqual(signals, [["loop", "doom_loop"]]);
  } finally { watchdog.close(); }
});

test("C04 budget extension clamps, clears stall and expires its silence credit on progress", async () => {
  const { clock, watchdog } = clockWatchdog({ softStallMs: MIN, hardStallMs: 3 * MIN, maxDurationMs: 90 * MIN });
  try {
    const state = watchdog.start({ runId: "r" });
    clock.now = MIN;
    await tick();
    assert.equal(watchdog.inspect("r").warned, true);
    const extension = watchdog.extendBudget("r");
    assert.deepEqual(extension, { ok: true, budgetMs: 105 * MIN, hardCeilingMs: 180 * MIN, extendedCount: 1, clearedStall: true });
    assert.equal(watchdog.inspect("r").warned, false);
    assert.equal(watchdog.inspect("r").autoStopInSeconds, 17 * 60);
    assert.equal(watchdog.extendBudget("r", Infinity).reason, "invalid_extension");
    assert.equal(watchdog.extendBudget("r", 1).budgetMs, 106 * MIN);
    assert.equal(watchdog.extendBudget("r", 100 * MIN).budgetMs, 166 * MIN);
    assert.equal(watchdog.extendBudget("r").budgetMs, 180 * MIN);
    assert.equal(watchdog.extendBudget("r").reason, "at_hard_ceiling");
    watchdog.observe("r", { type: "message_delta" });
    assert.equal(state.silenceExtensionMs, 0);
    assert.equal(watchdog.inspect("r").autoStopInSeconds, 180);
    assert.equal(watchdog.inspect("r").stopRule, "idle_hard_stall");
    assert.equal(watchdog.extendBudget("gone").reason, "no_active_run");
  } finally { watchdog.close(); }
});

// ---------------- C03 db + pulse ----------------

test("C03 appendTurnItemDelta returns a light row and getRunLatestActivity reads the run tail", () => withProjectSandbox("v0312-db", dir => {
  const db = openOrchestratorDb(path.join(dir, "tower.sqlite"));
  try {
    db.upsertThread({ id: "thr_a", workspace: dir, title: "a" });
    db.upsertRun({ id: "run_a", threadId: "thr_a", status: "running", prompt: "go" });
    assert.equal(db.getRunLatestActivity("run_a"), null);
    const created = db.appendTurnItemDelta("item_1", { threadId: "thr_a", runId: "run_a", type: "reasoning", textDelta: "ab" });
    assert.equal(created.text, "ab");
    const appended = db.appendTurnItemDelta("item_1", { threadId: "thr_a", runId: "run_a", type: "reasoning", textDelta: "cd" });
    assert.deepEqual(Object.keys(appended).sort(), ["id", "runId", "threadId", "type", "updatedAt"]);
    assert.equal(appended.threadId, "thr_a");
    assert.equal(db.getTurnItem("item_1").text, "abcd");
    db.upsertTurnItem({ id: "item_2", threadId: "thr_a", runId: "run_a", type: "tool_call", title: "npm test", status: "in_progress" });
    const latest = db.getRunLatestActivity("run_a");
    assert.equal(latest.type, "tool_call");
    assert.equal(latest.title, "npm test");
    assert.equal(latest.itemCount, 2);
    assert.ok(latest.updatedAt > 0);
    assert.equal(db.appendTurnItemDelta("missing", { textDelta: "x" }), null, "unknown item without thread stays null");
  } finally { db.close(); }
}));

test("C03 runPulse: retry_backoff, stale idle, waiting and DB fallback after restart", () => {
  const now = Date.now();
  const activeRuns = new Map();
  const inspect = new Map();
  let latest;
  const ctx = {
    activeRuns,
    watchdog: { inspect: id => inspect.get(id) },
    db: { getRunLatestActivity: () => latest, listTurnItems: () => [] },
  };
  const dispatch = createDispatchModule(ctx);
  activeRuns.set("r1", { startedAt: now - 600_000, lastEventAt: now - 5_000, phase: "reasoning", stepCount: 2, outputChars: 40, lastTool: "Read", retryPending: true });
  const backoff = dispatch.runPulse({ id: "r1", status: "starting" });
  assert.equal(backoff.phase, "retry_backoff");
  assert.match(backoff.waitingOn, /重试/);
  assert.equal(backoff.elapsedSeconds, 600);

  activeRuns.set("r2", { startedAt: now - 900_000, lastEventAt: now - 300_000, phase: "reasoning", stepCount: 0, outputChars: 0, lastTool: "" });
  inspect.set("r2", { warned: true, terminated: false, phase: "running", inFlightTools: [], backgroundWorkCount: 0, lastEventAt: now - 300_000, autoStopInSeconds: 600 });
  const stale = dispatch.runPulse({ id: "r2", status: "running" });
  assert.equal(stale.idleSeconds, 300);
  assert.equal(stale.watchdogState, "suspected_stall");
  assert.equal(stale.autoStopInSeconds, 600);
  assert.equal(dispatch.isRunAlive(stale), false, "a silent reasoning run may be cancelled");
  inspect.get("r2").inFlightTools = ["build"];
  assert.equal(dispatch.runPulse({ id: "r2", status: "running" }).phase, "tool");
  assert.equal(dispatch.isRunAlive(dispatch.runPulse({ id: "r2", status: "running" })), false, "a stalled tool can be cancelled");
  inspect.get("r2").inFlightTools = [];
  inspect.get("r2").backgroundWorkCount = 2;
  assert.equal(dispatch.runPulse({ id: "r2", status: "running" }).phase, "background");
  assert.match(dispatch.runPulse({ id: "r2", status: "running" }).waitingOn, /后台/);
  inspect.get("r2").waitingOnWakeup = true;
  assert.match(dispatch.runPulse({ id: "r2", status: "running" }).waitingOn, /定时唤醒/);

  activeRuns.set("r3", { startedAt: now, lastEventAt: now, phase: "waiting_approval" });
  inspect.set("r3", { phase: "waiting_approval", inFlightTools: [], backgroundWorkCount: 0, autoStopInSeconds: null });
  const waiting = dispatch.runPulse({ id: "r3", status: "waiting_approval" });
  assert.equal(waiting.phase, "waiting_approval");
  assert.match(waiting.waitingOn, /审批/);
  assert.equal(dispatch.isRunAlive(waiting), false, "waiting on the user is never shielded");

  latest = { type: "tool_call", title: "pytest", updatedAt: now - 30_000, textChars: 0, itemCount: 7 };
  const fallback = dispatch.runPulse({ id: "gone", status: "running", startedAt: now - 120_000 });
  assert.equal(fallback.phase, "tool");
  assert.equal(fallback.lastTool, "pytest");
  assert.equal(fallback.stepCount, 7);
  assert.equal(fallback.watchdogState, "unmonitored");
  assert.equal(fallback.idleSeconds, 30);
  assert.equal(dispatch.runPulse({ id: "done", status: "completed" }), null);
  assert.deepEqual(Object.keys(dispatch.publicPulse(fallback)).sort(),
    ["atHardCeiling", "autoStopInSeconds", "budgetExtendedCount", "budgetWarned", "ceilingWarned", "elapsedSeconds", "idleSeconds",
      "lastTool", "outputChars", "phase", "stepCount", "stopRule", "supportsNativeSteer", "waitingOn", "watchdogState"]);

  const listOnly = createDispatchModule({ activeRuns: new Map(), watchdog: { inspect: () => undefined },
    db: { listTurnItems: () => [{ type: "assistant_message", title: "", updatedAt: now - 1_000 }] } });
  assert.equal(listOnly.runPulse({ id: "x", threadId: "t", status: "running", startedAt: now - 2_000 }).phase, "reporting");
});

// ---------------- C03 + C04 end-to-end external run ----------------

test("C03/C04 external task_status pulse, MCP refused_alive cancel, userRequested / Studio pass with audit", () =>
  withProjectSandbox("v0312-cancel", async dir => {
    const cwd = project(dir, "repo");
    const o = await openTower(dir, cwd);
    const params = { cwd, conversationId: "v0312-cancel-root", presetKey: "executor_codex", isolation: "shared" };
    try {
      const turns = driverFixture(o);
      const task = await o.delegateTask({ ...params, task: "audit" });
      await waitFor(() => turns[0], "first turn");
      const emit = turns[0].config.onEvent;
      emit({ type: "reasoning_delta", delta: "abc" });
      emit({ type: "tool_call", toolCallId: "t1", toolName: "npm test", status: "in_progress" });
      const running = await o.getTaskStatus({ taskId: task.taskId });
      assert.equal(running.pulse.phase, "tool");
      assert.equal(running.pulse.stepCount, 1);
      assert.equal(running.pulse.lastTool, "npm test");
      assert.equal(running.pulse.outputChars, 3);
      assert.equal(running.pulse.watchdogState, "healthy");
      assert.ok(running.pulse.autoStopInSeconds > 1000);
      assert.ok(running.pulse.idleSeconds <= 1);
      assert.ok(running.updatedAt >= o.db.getRun(task.runId).updatedAt);
      emit({ type: "tool_call", toolCallId: "t1", status: "completed" });
      assert.equal((await o.getTaskStatus({ taskId: task.taskId })).pulse.phase, "reasoning");
      emit({ type: "message_delta", delta: "report" });
      const byThread = await o.getTaskStatus({ threadId: task.threadId, taskId: undefined, id: task.threadId });
      assert.equal(byThread.pulse.phase, "reporting");
      assert.equal(byThread.pulse.outputChars, 9);

      const refused = await o.cancelTask({ taskId: task.taskId, _agentTowerSurface: "mcp", clientRequestId: "c1" });
      assert.equal(refused.ok, false);
      assert.equal(refused.cancelState, "refused_alive");
      assert.equal(refused.runId, task.runId);
      assert.equal(refused.pulse.phase, "reporting");
      assert.match(refused.error, /userRequested/);
      assert.equal(o.db.getRun(task.runId).status, "running");
      assert.equal(o.db.getRun(task.runId).meta.cancel, undefined);

      const allowed = await o.cancelTask({ taskId: task.taskId, _agentTowerSurface: "mcp", clientRequestId: "c1", userRequested: true, reason: "用户要求停止" });
      assert.equal(allowed.cancelled, true, "a refusal is not pinned to the clientRequestId");
      await waitFor(() => o.db.getRun(task.runId).status === "interrupted", "interrupted");
      const audit = o.db.getRun(task.runId).meta.cancel;
      assert.equal(audit.surface, "mcp");
      assert.equal(audit.userRequested, true);
      assert.equal(audit.reason, "用户要求停止");
      assert.equal(audit.pulse.phase, "reporting");
      assert.ok(audit.cancelledAt > 0);
      assert.equal((await o.getTaskStatus({ taskId: task.taskId })).pulse, undefined, "settled runs carry no pulse");

      // Studio stop button (no MCP surface) passes even while the run is visibly alive.
      const second = await o.sendToThread({ threadId: task.threadId, message: "again" });
      await waitFor(() => turns[1], "second turn");
      turns[1].config.onEvent({ type: "message_delta", delta: "x" });
      const studio = await o.cancelTask({ threadId: task.threadId, expectedRunId: second.runId });
      assert.equal(studio.cancelled, true);
      await waitFor(() => o.db.getRun(second.runId).status === "interrupted", "studio interrupted");
      assert.equal(o.db.getRun(second.runId).meta.cancel.surface, "studio");

      // A run parked on an approval is not shielded from an MCP cancel.
      const third = await o.sendToThread({ threadId: task.threadId, message: "third" });
      await waitFor(() => turns[2], "third turn");
      turns[2].config.onPermissionRequest({ requestId: "req-1", title: "write?" });
      assert.equal((await o.getTaskStatus({ threadId: task.threadId })).pulse.phase, "waiting_approval");
      const waitingCancel = await o.cancelTask({ threadId: task.threadId, _agentTowerSurface: "mcp" });
      assert.equal(waitingCancel.cancelled, true);
      await waitFor(() => o.db.getRun(third.runId).status === "interrupted", "waiting interrupted");
    } finally { await o.shutdown(); }
  }));

test("C04 MCP steer that degrades to a restart, and explicit restart, are refused while alive", () =>
  withProjectSandbox("v0312-steer", async dir => {
    const cwd = project(dir, "repo");
    const o = await openTower(dir, cwd);
    try {
      const turns = driverFixture(o, { steerSupported: false });
      const task = await o.delegateTask({ cwd, conversationId: "v0312-steer-root", presetKey: "executor_codex", isolation: "shared", task: "work" });
      await waitFor(() => turns[0], "first turn");
      turns[0].config.onEvent({ type: "reasoning_delta", delta: "thinking" });
      for (const mode of ["steer", "restart"]) {
        const res = await o.sendToThread({ threadId: task.threadId, message: "hurry", mode, _agentTowerSurface: "mcp" });
        assert.equal(res.ok, false, mode);
        assert.equal(res.refused, true);
        assert.equal(res.action, "refused_alive");
        assert.equal(res.runId, task.runId);
        assert.equal(res.pulse.phase, "reasoning");
      }
      assert.equal(o.db.getRun(task.runId).status, "running");
      const queued = await o.sendToThread({ threadId: task.threadId, message: "later", mode: "queue", _agentTowerSurface: "mcp" });
      assert.notEqual(queued.action, "refused_alive", "queueing is never refused");
      const forced = await o.sendToThread({ threadId: task.threadId, message: "user says restart", mode: "steer", _agentTowerSurface: "mcp", userRequested: true });
      assert.equal(forced.action, "steering_restart");
      await waitFor(() => turns[1], "restarted turn");
      turns[1].config.onEvent({ type: "message_delta", delta: "x" });
      const studio = await o.sendToThread({ threadId: task.threadId, message: "studio steer", mode: "steer" });
      assert.equal(studio.action, "steering_restart", "Studio steer button is never blocked");
      await waitFor(() => turns[2], "studio restarted turn");
      turns[2].resolve({ status: "completed", assistantText: "ok" });
    } finally { await o.shutdown(); }
  }));

test("C04 MCP cancel and restart can intervene on stalls during tools or reporting", t =>
  withProjectSandbox("v0312-stall-guard", async dir => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const cwd = project(dir, "repo");
    const o = await openTower(dir, cwd, { softStallMs: 1000, toolSoftStallMs: 1000, pollIntervalMs: 5 });
    try {
      const turns = driverFixture(o);
      const task = await o.delegateTask({ cwd, conversationId: "v0312-stall-root", presetKey: "executor_codex", isolation: "shared", task: "work" });
      for (const [index, phase] of ["tool", "reporting", "reporting"].entries()) {
        const turn = await waitFor(() => turns[index], "turn started");
        turn.config.onEvent(phase === "tool"
          ? { type: "tool_call", id: "build", toolName: "Build" }
          : { type: "message_delta", delta: "report" });
        const status = () => o.getTaskStatus({ threadId: task.threadId });
        assert.equal((await status()).pulse.idleSeconds, 0);
        now += 3000;
        for (const event of [{ type: "error" }, { type: "heartbeat", subtype: "keep_alive" }, { type: "heartbeat", transportOnly: true }]) {
          turn.config.onEvent(event);
          const { pulse } = await status();
          assert.equal(pulse.idleSeconds, 3);
          assert.equal(pulse.transportIdleSeconds, 0);
        }
        await waitFor(() => o.db.getThread(task.threadId).meta.health?.state === "suspected_stall", "soft warning");
        const stalled = await status();
        assert.equal(stalled.pulse.idleSeconds, 3);
        assert.equal(stalled.pulse.phase, phase);
        assert.equal(stalled.pulse.watchdogState, "suspected_stall");
        if (index === 1) {
          const restarted = await o.sendToThread({ threadId: task.threadId, message: "retry", mode: "restart", _agentTowerSurface: "mcp" });
          assert.equal(restarted.action, "steering_restart");
        } else {
          const cancelled = await o.cancelTask({ threadId: task.threadId, _agentTowerSurface: "mcp" });
          assert.equal(cancelled.cancelled, true);
          if (index === 0) {
            await waitFor(() => o.db.getRun(task.runId).status === "interrupted", "tool run interrupted");
            await o.sendToThread({ threadId: task.threadId, message: "report" });
          }
        }
      }
    } finally { await o.shutdown(); }
  }));

test("C02 budget warning wakes the host and resolves when the run completes", () =>
  withProjectSandbox("v0312-budget-warning", async dir => {
    const cwd = project(dir, "repo");
    let now = Date.now();
    const wakes = [];
    const o = await openTower(dir, cwd, { now: () => now, maxDurationMs: 1000, pollIntervalMs: 5 },
      async alert => { wakes.push(alert); return { ok: true }; });
    const conversationId = "v0312-budget-root";
    try {
      const turns = driverFixture(o);
      const task = await o.delegateTask({ cwd, conversationId, presetKey: "executor_codex", isolation: "shared", task: "work" });
      const turn = await waitFor(() => turns[0], "turn started");
      now = o.db.getRun(task.runId).startedAt + 1100;
      turn.config.onEvent({ type: "message_delta", delta: "progress" });
      await waitFor(() => wakes.length, "budget notification");
      const [incident] = (await o.listHealthIncidents({ conversationId })).incidents;
      assert.equal(incident.kind, "budget_warning");
      assert.equal(incident.title, "外部子任务已达到单轮预算时长");
      assert.equal(incident.severity, "warning");
      assert.equal(incident.status, "open");
      assert.equal(incident.actionTaken, "warning_only");
      const status = await o.getTaskStatus({ taskId: task.taskId });
      assert.equal(status.pulse.budgetWarned, true);
      assert.equal(status.status, "running");
      turn.resolve({ status: "completed", assistantText: "done" });
      await waitFor(() => o.db.getRun(task.runId).status === "completed", "run completed");
      assert.equal(o.db.getHealthIncident(incident.id).status, "resolved");
      assert.equal(wakes.length, 1);
    } finally { await o.shutdown(); }
  }));

test("C04 scoped extension refreshes Studio pulse, resolves soft warnings, and preserves the ceiling notification", () =>
  withProjectSandbox("v0312-extend-rpc", async dir => {
    const cwd = project(dir, "repo");
    const conversationId = "v0312-extend-root";
    let now = Date.now();
    const wakes = [];
    const o = await openTower(dir, cwd, { now: () => now, maxDurationMs: 2 * MIN, hardCeilingMs: 5 * MIN,
      softStallMs: 10_000, pollIntervalMs: 5 }, async alert => { wakes.push(alert); return { ok: true }; });
    try {
      const turns = driverFixture(o);
      const { runId, threadId } = await o.delegateTask({ cwd, conversationId, isolation: "shared", presetKey: "executor_codex", task: "work" });
      const turn = await waitFor(() => turns[0], "turn started");
      const startedAt = o.db.getRun(runId).startedAt;
      turn.config.onEvent({ type: "message_delta", delta: "working" });
      now = startedAt + 2 * MIN;
      await waitFor(() => o.db.getHealthIncident(`health_${runId}_suspected_stall`), "stall warning");
      const warning = o.db.getHealthIncident(`health_${runId}_budget_warning`);
      assert.equal(warning.status, "open");
      const scope = { conversationId, workspace: cwd };
      const lastEvent = o.db.getLatestSeq();
      const params = { ...scope, action: "extend_budget", incidentId: warning.id, threadId, runId, extendMs: MIN };
      assert.equal((await o.dismissHealthIncident({ ...params, conversationId: "different-root" })).extended, false);
      assert.equal((await o.dismissHealthIncident({ ...params, runId: "stale" })).extended, false);
      assert.equal((await o.dismissHealthIncident({ ...params, extendMs: Infinity })).reason, "invalid_extension");
      const extended = await o.dismissHealthIncident(params);
      assert.equal(extended.extended, true);
      assert.equal(extended.budgetMs, 3 * MIN);
      assert.equal(extended.dismissedCount, 2);
      assert.ok(extended.dismissedIds.includes(warning.id));
      assert.equal(o.db.getHealthIncident(warning.id).actionTaken, "extend_budget");
      const poll = await o.getEvents({ ...scope, sinceSeq: lastEvent });
      for (const thread of [
        (await o.getBootstrap(scope)).threads.find(t => t.id === threadId),
        (await o.listThreads(scope)).threads.find(t => t.id === threadId),
        (await o.readThread({ threadId })).thread,
        poll.threadDigest.find(t => t.id === threadId),
        poll.events.find(e => e.type === "thread_updated" && e.thread?.livePulse?.budgetExtendedCount === 1)?.thread,
      ]) {
        assert.ok(thread?.livePulse);
        assert.equal(thread.livePulse.budgetWarned, false);
        assert.equal(thread.livePulse.budgetExtendedCount, 1);
        assert.equal(thread.livePulse.watchdogState, "healthy");
        assert.equal(thread.livePulse.supportsNativeSteer, true);
      }
      assert.equal(poll.events.filter(e => e.type === "health_incident_resolved").length, 2);
      now = startedAt + 4 * MIN;
      turn.config.onEvent({ type: "message_delta", delta: "still working" });
      await waitFor(() => wakes.length === 3, "second budget warning and ceiling notification");
      const ceilingId = `health_${runId}_ceiling_warning`;
      assert.equal(o.db.getHealthIncident(ceilingId).severity, "warning");
      assert.equal(o.db.getThread(threadId).meta.health.state, "healthy");
      assert.equal((await o.getTaskStatus({ taskId: threadId })).pulse.ceilingWarned, true);
      assert.equal((await o.dismissHealthIncident({ ...scope, action: "extend_budget", runId })).budgetMs, 5 * MIN);
      assert.equal((await o.dismissHealthIncident({ ...scope, action: "extend_budget", runId })).reason, "at_hard_ceiling");
      assert.equal(o.db.getHealthIncident(ceilingId).status, "open");
      turn.resolve({ status: "completed" });
      await waitFor(() => o.db.getRun(runId).status === "completed", "run completed");
      assert.equal(o.db.getHealthIncident(ceilingId).status, "resolved");
      assert.equal((await o.readThread({ threadId })).thread.livePulse, null);
      assert.equal((await o.dismissHealthIncident({ ...scope, action: "extend_budget", threadId })).reason, "no_active_run");
    } finally { await o.shutdown(); }
  }));

test("C04 native nudge writes intent and unsupported nudge leaves the active turn and queue alone", () =>
  withProjectSandbox("v0312-nudge-rpc", async dir => {
    const cwd = project(dir, "repo");
    const o = await openTower(dir, cwd);
    const scope = { cwd, conversationId: "v0312-nudge-root", isolation: "shared" };
    try {
      const turns = driverFixture(o);
      const codex = await o.delegateTask({ ...scope, presetKey: "executor_codex", task: "continue live" });
      const turn = await waitFor(() => turns[0], "Codex turn");
      const inputs = [];
      turn.steer = async text => { inputs.push(text); return { supported: true }; };
      assert.equal((await o.sendToThread({ threadId: codex.threadId, mode: "nudge", message: "old alert", runId: "old" })).action, "stale_run");
      assert.equal((await o.cancelTask({ threadId: codex.threadId, force: false, incidentRunId: "old" })).cancelState, "stale_run");
      const sent = await o.sendToThread({ threadId: codex.threadId, mode: "nudge", message: "check your progress" });
      assert.equal(sent.action, "steered_live");
      assert.equal(sent.runId, codex.runId);
      assert.deepEqual(inputs, ["check your progress"]);
      const items = (await o.readThread({ threadId: codex.threadId })).items;
      assert.deepEqual(items.find(item => item.text === inputs[0])?.meta, { inputIntent: "nudge", live: true });
      turn.steer = async () => ({ supported: false });
      assert.equal((await o.sendToThread({ threadId: codex.threadId, mode: "nudge", message: "unsupported now" })).action,
        "native_steer_unsupported");
      const kimi = await o.delegateTask({ ...scope, presetKey: "executor_kimi", task: "cannot steer" });
      await waitFor(() => turns[1], "Kimi turn");
      for (const params of [{ mode: "nudge" }, { mode: "steer", nativeOnly: true }]) {
        const refused = await o.sendToThread({ threadId: kimi.threadId, message: "try native", ...params });
        assert.deepEqual(refused, { ok: false, supported: false, action: "native_steer_unsupported",
          threadId: kimi.threadId, runId: kimi.runId, error: "当前回合不支持原生轻推" });
      }
      assert.equal(turns.length, 2);
      for (const { threadId, runId } of [codex, kimi]) {
        assert.equal(o.db.getThread(threadId).activeRunId, runId);
        assert.deepEqual(o.db.listQueuedRuns(threadId), []);
      }
    } finally { await o.shutdown(); }
  }));

for (const finalStatus of ["failed", "interrupted"]) {
  test("C04 terminal checkpoint records the last completed tool and pending work for " + finalStatus, () =>
    withProjectSandbox("v0312-checkpoint", async dir => {
      const cwd = project(dir, "repo");
      const o = await openTower(dir, cwd);
      try {
        const turns = driverFixture(o);
        const { threadId, runId } = await o.delegateTask({ cwd, conversationId: "v0312-checkpoint-root", isolation: "shared",
          presetKey: "executor_codex", task: "checkpoint work" });
        const turn = await waitFor(() => turns[0], "turn started");
        const emit = turn.config.onEvent;
        emit({ type: "message_delta", delta: "work" });
        emit({ type: "tool_call", id: "read", toolName: "read", status: "in_progress" });
        emit({ type: "tool_result", id: "read", status: "completed" });
        emit({ type: "tool_call", id: "edit", toolName: "apply_patch", status: "in_progress" });
        const live = (await o.readThread({ threadId })).thread.livePulse;
        assert.equal(live.waitingOn, "工具执行: apply_patch");
        assert.equal(live.stopRule, "tool_hard_stall");
        if (finalStatus === "interrupted") await o.cancelTask({ threadId, force: false });
        else turn.resolve({ status: "failed", error: "unexpected exit" });
        const run = await waitFor(() => {
          const value = o.db.getRun(runId);
          return value.status === finalStatus && value;
        }, "terminal run");
        const { capturedAt, ...checkpoint } = run.meta.checkpoint;
        assert.equal(capturedAt, run.completedAt);
        assert.deepEqual(checkpoint, {
          stopReason: finalStatus === "interrupted" ? "cancelled" : "failed", phase: "tool",
          lastCompletedTool: "read", pendingTools: ["apply_patch"], hasSideEffects: true,
          worktreePath: "", branch: "", outputChars: 4, stepCount: 2,
        });
        const { thread } = await o.readThread({ threadId });
        assert.deepEqual(thread.currentRun.checkpoint, run.meta.checkpoint);
        assert.equal(thread.livePulse, null);
      } finally { await o.shutdown(); }
    }));
}

test("C02 orphan cancellation and daemon recovery resolve persisted budget and ceiling warnings", () =>
  withProjectSandbox("v0312-orphan-budget", async dir => {
    const cwd = project(dir, "repo");
    const o = await openTower(dir, cwd);
    try {
      for (const threadId of ["cancel-orphan", "recover-orphan"]) {
        const runId = "run-" + threadId;
        o.db.upsertThread({ id: threadId, cwd, workspace: cwd, status: "running", activeRunId: runId,
          meta: { projectRoot: cwd, rootConversationId: "root" } });
        o.db.upsertRun({ id: runId, threadId, status: "running" });
        o.db.upsertTurnItem({ id: "tool-" + threadId, threadId, runId, type: "tool_call", title: "Edit", status: "in_progress" });
        o.db.upsertHealthIncident({ id: "budget-" + threadId, rootConversationId: "root", threadId, runId,
          kind: "budget_warning", status: "open", severity: "warning" });
        o.db.upsertHealthIncident({ id: "ceiling-" + threadId, rootConversationId: "root", threadId, runId,
          kind: "ceiling_warning", status: "open", severity: "warning" });
      }
      assert.equal((await o.cancelTask({ threadId: "cancel-orphan" })).reconciledOrphan, true);
      assert.deepEqual(o.db.getRun("run-cancel-orphan").meta.checkpoint.pendingTools, ["Edit"]);
      assert.equal(o.db.getHealthIncident("budget-cancel-orphan").status, "resolved");
      assert.equal(o.db.getHealthIncident("ceiling-cancel-orphan").status, "resolved");
    } finally { await o.shutdown(); }
    const recovered = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog,
      recoverStaleState: true });
    try {
      assert.equal(recovered.db.getRun("run-recover-orphan").status, "interrupted");
      assert.equal(recovered.db.getRun("run-recover-orphan").meta.checkpoint.hasSideEffects, true);
      assert.equal(recovered.db.getHealthIncident("budget-recover-orphan").status, "resolved");
      assert.equal(recovered.db.getHealthIncident("ceiling-recover-orphan").status, "resolved");
    } finally { await recovered.shutdown(); }
  }));

test("C02 shutdown persists an in-progress watchdog termination before closing SQLite", () =>
  withProjectSandbox("v0312-watchdog-shutdown", async dir => {
    const cwd = project(dir, "repo");
    let now = Date.now();
    const o = await openTower(dir, cwd, { now: () => now, hardStallMs: 1000, pollIntervalMs: 5 });
    const stopping = Promise.withResolvers();
    const closed = Promise.withResolvers();
    o.engineManager.runTurn = () => ({
      result: stopping.promise, closed: closed.promise,
      cancel: () => stopping.resolve({ status: "completed" }),
    });
    // Model the manager returning as soon as the last driver releases its resources.
    const shutdownEngines = o.engineManager.shutdownAll.bind(o.engineManager);
    o.engineManager.shutdownAll = async () => { await shutdownEngines(); closed.resolve(); };
    let task;
    try {
      task = await o.delegateTask({ cwd, conversationId: "shutdown-root", presetKey: "executor_codex", isolation: "shared", task: "work" });
      now = o.db.getRun(task.runId).startedAt + 1000;
      await stopping.promise;
    } finally { await o.shutdown(); }
    const reopened = await openTower(dir, cwd);
    try {
      assert.equal(reopened.db.getRun(task.runId).meta.stopReason, "stall_terminated");
      assert.equal(reopened.db.getRun(task.runId).status, "failed");
    } finally { await reopened.shutdown(); }
  }));

for (const scenario of ["graceful", "stuck", "force-only", "cancel-rejected", "concurrent-cancel"]) {
  test(`C02 watchdog termination follows the close fence (${scenario})`, () =>
    withProjectSandbox("v0312-stop-" + scenario, async dir => {
      const cwd = project(dir, "repo");
      let now = Date.now();
      const gracefulCancelMs = scenario === "stuck" ? 30 : 2000;
      const o = await openTower(dir, cwd, { now: () => now, hardStallMs: 1000, pollIntervalMs: 5, gracefulCancelMs, killTimeoutMs: 40 });
      const calls = [];
      const closed = Promise.withResolvers();
      try {
        const turns = driverFixture(o);
        const runTurn = o.engineManager.runTurn;
        o.engineManager.runTurn = config => {
          const turn = runTurn(config);
          if (scenario !== "cancel-rejected") turn.closed = closed.promise;
          turn.cancel = scenario === "force-only" ? undefined : async () => {
            calls.push(["cancel", performance.now()]);
            if (scenario === "stuck" || scenario === "cancel-rejected") throw new Error("cancel RPC failed");
            turn.resolve({ status: "completed", assistantText: "last output" });
          };
          turn.forceKill = async () => {
            calls.push(["forceKill", performance.now()]);
            if (scenario === "force-only") closed.resolve();
          };
          return turn;
        };
        const task = await o.delegateTask({ cwd, conversationId: "v0312-stop-root", presetKey: "executor_codex", isolation: "shared", task: "work" });
        await waitFor(() => turns[0], "turn started");
        now = o.db.getRun(task.runId).startedAt + 1000;
        await waitFor(() => calls.length, "watchdog requested stop");
        if (scenario === "graceful") {
          assert.equal(o.db.getRun(task.runId).status, "running", "driver result arrived before the close fence");
          closed.resolve();
        }
        if (scenario === "concurrent-cancel") {
          const cancelled = o.cancelTask({ threadId: task.threadId, userRequested: true });
          closed.resolve();
          assert.equal((await cancelled).cancelled, true);
        }
        const failed = await waitFor(() => {
          const run = o.db.getRun(task.runId);
          return run.status === "failed" && run;
        }, "watchdog settlement");
        assert.equal(failed.meta.stopReason, "stall_terminated");
        assert.deepEqual(calls.map(([method]) => method), {
          graceful: ["cancel"], stuck: ["cancel", "forceKill"], "force-only": ["forceKill"],
          "cancel-rejected": ["cancel", "forceKill"], "concurrent-cancel": ["cancel"],
        }[scenario]);
        if (scenario === "stuck") assert.ok(calls[1][1] - calls[0][1] >= gracefulCancelMs - 2);
        if (scenario === "cancel-rejected") assert.ok(calls[1][1] - calls[0][1] < gracefulCancelMs / 2);
      } finally {
        closed.resolve();
        await o.shutdown();
      }
    }));
}

test("C03 a transient failure in retry backoff reports pulse.phase retry_backoff", () =>
  withProjectSandbox("v0312-retry", async dir => {
    const cwd = project(dir, "repo");
      let now = Date.now();
      const o = await openTower(dir, cwd, { now: () => now, baseRetryDelayMs: 60_000, hardCeilingMs: 180 * MIN, pollIntervalMs: 5 });
    try {
      const turns = driverFixture(o);
      const task = await o.delegateTask({ cwd, conversationId: "v0312-retry-root", presetKey: "executor_codex", isolation: "shared", task: "work" });
      await waitFor(() => turns[0], "first turn");
      turns[0].resolve({ status: "failed", error: "429 rate limited", category: "rate_limit_transient" });
      await waitFor(() => o.db.getRun(task.runId).status === "starting", "backoff");
      const status = await o.getTaskStatus({ taskId: task.taskId });
      assert.equal(status.pulse.phase, "retry_backoff");
      assert.equal(status.pulse.waitingOn, "等待重试");
      now = o.db.getRun(task.runId).startedAt + 180 * MIN;
      await waitFor(() => o.db.getRun(task.runId).status === "failed", "hard ceiling during backoff");
      assert.equal(o.db.getRun(task.runId).meta.checkpoint.stopReason, "stall_terminated");
      assert.equal(turns.length, 1);
    } finally { await o.shutdown(); }
  }));

// ---------------- C04 thread_read slimming ----------------

test("C04 MCP thread_read keeps 5 run summaries under 8 KB; Studio readThread stays full", () =>
  withProjectSandbox("v0312-read", async dir => {
    const cwd = project(dir, "repo");
    const o = await openTower(dir, cwd);
    try {
      const turns = driverFixture(o);
      const task = await o.delegateTask({ cwd, conversationId: "v0312-read-root", presetKey: "executor_codex", isolation: "shared", task: "first" });
      await waitFor(() => turns[0], "first turn");
      turns[0].resolve({ status: "completed", assistantText: "done" });
      await waitFor(() => o.db.getRun(task.runId).status === "completed", "completed");
      const big = "长".repeat(3000);
      for (let i = 0; i < 9; i++) {
        o.db.upsertRun({ id: `run_extra_${i}`, threadId: task.threadId, status: "completed", prompt: big, assistantText: big,
          reasoningText: big, completedAt: Date.now(), startedAt: Date.now() - 10, meta: { note: big } });
      }
      const mcp = await o.readThread({ threadId: task.threadId, _agentTowerSurface: "mcp", view: "messages", limit: 20, maxCharsPerItem: 8000, tail: true });
      assert.equal(mcp.recentRuns.length, 5);
      assert.deepEqual(Object.keys(mcp.recentRuns[0]).sort(),
        ["completedAt", "createdAt", "durationMs", "id", "inputIntent", "startedAt", "status", "stopReason"]);
      assert.equal(mcp.recentRuns.at(-1).id, "run_extra_8");
      const bytes = Buffer.byteLength(JSON.stringify(slimMcpPayload("thread_read", mcp)));
      assert.ok(bytes < 8192, `MCP thread_read ${bytes} B`);

      const studio = await o.readThread({ threadId: task.threadId });
      assert.ok(studio.recentRuns.length >= 10);
      assert.ok(studio.recentRuns.some(run => run.prompt === big), "Studio keeps prompts for its drawers");
      assert.ok("timings" in studio.recentRuns[0]);
      assert.ok(studio.memberPool !== undefined);

      // Sidecar slimming also guards older daemons that still return full records.
      const slim = slimMcpPayload("thread_read", { ...studio, queue: [{ id: "q1", text: big, queuePosition: 1 }],
        thread: { ...studio.thread, queue: [{ id: "q1", text: big }] } });
      assert.equal(slim.recentRuns.length, 5);
      assert.ok(slim.recentRuns.every(run => !("prompt" in run) && !("meta" in run)));
      assert.equal(slim.queue[0].chars, 3000);
      assert.ok(slim.queue[0].preview.length <= 161);
      assert.equal(slim.thread.queue, undefined);
      assert.equal(slim.thread.queueCount, 1);
      assert.equal(slim.thread.currentRun.prompt, undefined);
      assert.equal(mcp.thread.currentRun.prompt, undefined);
      assert.equal(mcp.thread.currentRun.promptChars, 3000);
      assert.equal(slim.memberPool, undefined);
    } finally { await o.shutdown(); }
  }));

// ---------------- C04 native swarm kill guard ----------------

const writeFile = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

test("C04 swarm kill: active working member refused, idle / stale / unknown / passthrough / offline pass", () =>
  withProjectSandbox("v0312-swarm", async dir => {
    const cwd = project(dir, "repo");
    const appDataDir = path.join(dir, "host");
    const root = "12345678-0312-4000-8000-123456789abc";
    const busy = "23456789-0312-4000-8000-123456789abc";
    const idle = "34567890-0312-4000-8000-123456789abc";
    const stale = "45678901-0312-4000-8000-123456789abc";
    writeFile(path.join(appDataDir, "brain", root, ".system_generated", "swarm", "members.json"), JSON.stringify({ members: {
      coordinator: { role: "coordinator", conversation_id: root },
      busy_one: { role: "worker", conversation_id: busy, applied_model: "gemini-4-argon-high" },
      idle_one: { role: "worker", conversation_id: idle, applied_model: "gemini-4-argon-high" },
      stale_one: { role: "worker", conversation_id: stale, applied_model: "gemini-4-argon-high" },
    } }));
    const working = at => JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, created_at: new Date(at).toISOString(),
      tool_calls: [{ name: "read_file", args: { path: "a" } }] }) + "\n";
    const nowMs = Date.now();
    writeFile(resolveTranscriptPath(busy, appDataDir),
      JSON.stringify({ type: "GENERIC", step_index: 2, status: "DONE", content: "x" }) + "\n" + working(nowMs - 30_000));
    writeFile(resolveTranscriptPath(idle, appDataDir), [
      { type: "PLANNER_RESPONSE", step_index: 1, tool_calls: [{ name: "swarm_wait", args: {} }] },
      { type: "GENERIC", step_index: 2, status: "DONE", content: "waiting" },
    ].map(step => JSON.stringify(step)).join("\n") + "\n");
    const staleFile = resolveTranscriptPath(stale, appDataDir);
    writeFile(staleFile, working(nowMs - 15 * MIN));
    const old = new Date(nowMs - 15 * MIN);
    fs.utimesSync(staleFile, old, old);

    const tower = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog, recoverStaleState: false });
    const kill = name => tower.getConversationPolicy({ conversationId: root, appDataDir, workspace: cwd,
      hostToolName: "swarm", hostToolArgs: { action: "kill", name } });
    try {
      tower.db.saveSettings({ presets: { executor_argon: agyPreset }, modeProfiles: { complex: { executor: { enabledKeys: ["executor_argon"] } } } });
      await tower.setConversationPolicy({ conversationId: root, workspace: cwd, orchestrationMode: "complex" });
      const refused = kill("busy_one");
      assert.equal(refused.hostToolAllowed, false);
      assert.equal(refused.swarmKillRefused, true);
      assert.equal(refused.nativePulse.stepCount, 2);
      assert.ok(refused.nativePulse.idleSeconds < 600);
      assert.match(refused.hostToolReason, /busy_one[\s\S]*拒绝 swarm kill/);
      assert.equal(kill("BUSY_ONE").hostToolAllowed, false, "member names match case-insensitively");
      for (const name of ["idle_one", "stale_one", "nobody"]) assert.equal(kill(name).hostToolAllowed, true, name);
      assert.equal(tower.getConversationPolicy({ conversationId: root, appDataDir, workspace: cwd, hostToolName: "swarm",
        hostToolArgs: { action: "add", name: "busy_one" } }).swarmKillRefused, undefined, "only kill is guarded");

      await tower.setConversationPolicy({ conversationId: root, workspace: cwd, orchestrationMode: "passthrough" });
      assert.equal(kill("busy_one").hostToolAllowed, true, "passthrough sessions are never intercepted");
    } finally { await tower.shutdown(); }

    // Offline daemon: the hook cannot verify liveness and must let the kill through.
    const hook = JSON.parse(execFileSync(process.execPath, [path.join(repoRoot, "core/hooks/pre-tool-gate.mjs")], {
      windowsHide: true, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ conversationId: root, workspacePaths: [cwd], toolCall: { name: "swarm", input: { action: "kill", name: "busy_one" } } }),
      env: { ...process.env, AGENT_TOWER_DATA_DIR: path.join(dir, "offline-control"), ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    }));
    assert.equal(hook.decision, "allow");
  }));

// ---------------- byte budgets ----------------

test("C04 MCP schema exposes userRequested within the byte budget; council skill stays <= 3200 B", () => {
  const totalBytes = Buffer.byteLength(JSON.stringify(MCP_TOOLS));
  assert.ok(totalBytes <= 16500, `MCP_TOOLS use ${totalBytes} B`);
  for (const name of ["task_cancel", "thread_send"]) {
    assert.deepEqual(MCP_TOOLS.find(tool => tool.name === name).inputSchema.properties.userRequested, { type: "boolean" }, name);
  }
  assert.match(MCP_TOOLS.find(tool => tool.name === "task_status").description, /handoffId[\s\S]*nativePulse/);
  const skill = fs.readFileSync(path.join(repoRoot, "skills/agent-tower-council/SKILL.md"), "utf8");
  assert.ok(Buffer.byteLength(skill) <= 3200, `council SKILL.md ${Buffer.byteLength(skill)} B`);
  assert.match(skill, /「缺席」[\s\S]*「未完赛」= 仍在运行，不强杀/);
  assert.match(skill, /禁 `thread_read` 验活与 `steer` 催促；`task_cancel` 仅限用户明确要求/);
  assert.match(skill, /外部看 `pulse`/);
});

test("C05 end-to-end: Track A transport heartbeats flow into orchestrator pulse, waitingOnWakeup and project-store restart fallback", () =>
  withProjectSandbox("v312-c05-e2e", async dir => {
    const { runGenericCliTurn } = await import("../../core/engines/generic-cli.mjs");
    const cwd = project(dir, "repo");
    const dataDir = path.join(dir, "control");
    const script = path.join(dir, "heartbeat-cli.mjs");
    fs.writeFileSync(script, [
      'console.log(JSON.stringify({ type: "status", stage: "thinking" }));',
      'const tick = setInterval(() => console.log(JSON.stringify({ type: "progress", step: "analyzing" })), 40);',
      'setTimeout(() => { clearInterval(tick); console.log(JSON.stringify({ type: "final", text: "all good" })); }, 320);',
    ].join("\n"));
    const tower = createOrchestrator({ dataDir, defaultStudioRoot: cwd, catalogLoader: offlineCatalog });
    try {
      await tower.setConversationPolicy({ conversationId: "conv-c05", workspace: cwd, orchestrationMode: "relay", projectEnabled: true });
      tower.engineManager.runTurn = opts => runGenericCliTurn({
        ...opts,
        provider: "custom-cli",
        providerConfig: { command: process.execPath, args: [script] },
        heartbeatIntervalMs: 30,
      });
      const task = await tower.delegateTask({ cwd, conversationId: "conv-c05", presetKey: "executor_claude", task: "heartbeat e2e" });
      await new Promise(r => setTimeout(r, 120));
      const mid = await tower.getTaskStatus({ taskId: task.taskId, wait: false });
      assert.equal(mid.status, "running");
      assert.ok(mid.pulse && mid.pulse.idleSeconds <= 2, "transport heartbeat keeps external pulse fresh");
      assert.ok(mid.pulse.autoStopInSeconds > 0);
      const refused = await tower.cancelTask({ taskId: task.taskId, _agentTowerSurface: "mcp", reason: "impatient" });
      assert.equal(refused.cancelState, "refused_alive");
      const done = await tower.getTaskStatus({ taskId: task.taskId, wait: true, timeoutMs: 5000 });
      assert.equal(done.status, "completed");
      assert.match(done.finalReport, /all good/);

      // waitingOnWakeup alone protects a background run via watchdog.inspect() -> runPulse / isRunAlive.
      const wd = createWatchdog({ now: () => 500_000, pollIntervalMs: 60_000 });
      try {
        wd.start({ runId: "wake-1", provider: "claude-code", startedAt: 0 });
        wd.observe("wake-1", { type: "background_work", activeCount: 0, waitingOnWakeup: true });
        assert.equal(wd.inspect("wake-1").waitingOnWakeup, true);
      } finally { wd.close(); }

      // project-store forwards getRunLatestActivity with textChars & itemCount intact.
      const act = tower.db.getRunLatestActivity(task.runId, task.threadId);
      assert.ok(act && act.textChars >= 8 && act.itemCount >= 1);
    } finally { await tower.shutdown(); }
  }));
