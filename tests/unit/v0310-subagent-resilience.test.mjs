import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { swarmMemberName } from "../../core/catalog.mjs";
import { runClaudeTurn } from "../../core/engines/claude-code.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { createDispatchModule } from "../../core/orchestrator/dispatch.mjs";
import { createWatchdog } from "../../core/watchdog.mjs";
import { MCP_TOOLS } from "../../sidecars/studio/mcp-entry.mjs";
import { offlineCatalog, project } from "../helpers/fixtures.mjs";
import { within } from "../helpers/process.mjs";
import { repoRoot, withProjectSandbox } from "../helpers/sandbox.mjs";

// Claude stream-json fixture whose process never exits on its own: a leftover interval keeps it alive after
// stdin EOF (the real-world ScheduleWakeup / residual timer shell). Only our bounded reaping can end it.
const lingeringClaude = String.raw`
import fs from 'node:fs';
import readline from 'node:readline';
if (process.argv.includes('--help')) process.exit(0);
const scenario = process.argv[2];
let phase = 'start';
const send = event => console.log(JSON.stringify({ session_id: 'claude-bg', ...event }));
const text = (id, value) => send({ type: 'assistant', message: { id, model: 'claude-opus-5-5', content: [{ type: 'text', text: value }] } });
const tool = (id, toolId, name, input = {}, parent) => send({ type: 'assistant', ...(parent ? { parent_tool_use_id: parent } : {}),
  message: { id, content: [{ type: 'tool_use', id: toolId, name, input }] } });
const toolResult = (toolId, content, isError) => send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolId, content, ...(isError ? { is_error: true } : {}) }] } });
const notify = value => send({ type: 'user', message: { content: [{ type: 'text', text: '<task-notification>' + value + '</task-notification>' }] } });
const result = extra => send({ type: 'result', subtype: 'success', stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 5 }, ...extra });
setInterval(() => {}, 60000);
const rl = readline.createInterface({ input: process.stdin });
rl.on('close', () => fs.writeFileSync(scenario + '-stdin-closed', phase));
rl.once('line', () => {
  send({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' });
  if (scenario === 'background') {
    text('m1', "I'm waiting for the background auditors.");
    tool('m2', 'bg-1', 'Agent', { run_in_background: true, prompt: 'audit a' });
    tool('m2', 'bg-2', 'Task', { run_in_background: true, prompt: 'audit b' });
    tool('m2', 'fg-1', 'Agent', { prompt: 'foreground helper' });
    toolResult('bg-1', 'Async agent launched');
    toolResult('bg-2', 'Async agent launched');
    toolResult('fg-1', 'done');
    tool('m3', 'wake-1', 'ScheduleWakeup', { delaySeconds: 1200 });
    toolResult('wake-1', 'scheduled');
    phase = 'interim';
    result({ result: 'interim' });
    setTimeout(() => {
      tool('s1', 'hb-1', 'SubagentHandback', {}, 'bg-1');
      notify('<tool-use-id>bg-1</tool-use-id><status>completed</status>');
      phase = 'one-left';
      result({ result: 'still waiting for bg-2' });
      setTimeout(() => {
        notify('<tool-use-id>bg-2</tool-use-id><status>completed</status>');
        text('m4', 'Final audit report: all green.');
        phase = 'final';
        result({ result: 'Final audit report: all green.', usage: { input_tokens: 10, output_tokens: 20 } });
      }, 400);
    }, 400);
  } else if (scenario === 'anonymous') {
    for (const id of ['agent-1', 'agent-2']) tool(id, id, 'Agent', { run_in_background: true });
    tool('bash', 'bash-1', 'Bash', { run_in_background: true });
    tool('wake', 'wake', 'ScheduleWakeup');
    notify('<task-id>b123</task-id><tool-use-id>bash-1</tool-use-id><status>completed</status><summary>agent-2 log</summary>');
    tool('child', 'nested-handback', 'SubagentHandback', { message: 'foreground helper done' }, 'foreground-tool');
    tool('h1', 'h1', 'SubagentHandback', { message: 'first report' });
    tool('h1', 'h1', 'SubagentHandback', { message: 'first report' });
    notify('<tool-use-id>agent-2</tool-use-id><status>completed</status><result>first report</result>');
    phase = 'interim';
    result({ result: 'one agent still running' });
    setTimeout(() => {
      tool('h2', 'h2', 'SubagentHandback', { message: 'second report' });
      text('last', 'Both reports delivered.');
      phase = 'final';
      result({});
    }, 400);
  } else if (scenario === 'late-background') {
    result({ result: 'preliminary' });
    tool('later', 'bg-late', 'Agent', { run_in_background: true });
    setTimeout(() => {
      tool('return', 'h-late', 'SubagentHandback', { message: 'late report' });
      text('last', 'Late report delivered.');
      result({});
    }, 400);
  } else if (scenario === 'cancel-settled') {
    phase = 'final';
    result({});
  } else if (scenario === 'launch-failed') {
    tool('m1', 'bg-x', 'Agent', { run_in_background: true });
    toolResult('bg-x', 'quota exceeded', true);
    text('m2', 'Background launch failed; answered inline.');
    phase = 'final';
    result({ result: 'answered inline' });
  } else if (scenario === 'error-result') {
    tool('m1', 'bg-y', 'Agent', { run_in_background: true });
    toolResult('bg-y', 'Async agent launched');
    phase = 'final';
    result({ subtype: 'error_during_execution', is_error: true, errors: ['boom'] });
  } else if (scenario === 'cancel') {
    tool('m1', 'bg-z', 'Agent', { run_in_background: true });
    toolResult('bg-z', 'Async agent launched');
    phase = 'interim';
    result({ result: 'interim' });
  }
});
`;

function startLingering(dir, scenario, opts = {}) {
  const script = path.join(dir, "claude-lingering.mjs");
  fs.writeFileSync(script, lingeringClaude);
  const events = [];
  const handle = runClaudeTurn({ cwd: dir, prompt: "go", permissionMode: "auto", settledExitGraceMs: 150,
    resolveBinary: () => ({ command: process.execPath, prefixArgs: [script, scenario], resolvedPath: script }),
    strictMcpSupport: () => false, onEvent: e => events.push(e), ...opts });
  const result = within(handle.result, 10000, `Claude ${scenario}`).catch(async error => {
    await within(handle.forceKill(), 5000, "Claude cleanup");
    throw error;
  });
  return { handle, events, result };
}
const backgroundTrail = events => events.filter(e => e.type === "background_work").map(e => [e.activeCount, e.waitingOnWakeup]);
const stdinClosedAt = (dir, scenario) => {
  const file = path.join(dir, `${scenario}-stdin-closed`);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
};

test("C01 ID-less handbacks settle one agent each; Bash, nested handbacks and duplicate frames leave the others alive", () =>
  withProjectSandbox("v0310-anonymous", async dir => {
    const run = startLingering(dir, "anonymous");
    assert.equal((await run.result).assistantText, "Both reports delivered.");
    assert.deepEqual(backgroundTrail(run.events), [[1, false], [2, false], [2, true], [1, false], [0, false]]);
    assert.equal(stdinClosedAt(dir, "anonymous"), "final");
  }));

test("C01 new work cancels an armed exit timer and explicit cancellation during the grace period interrupts", () =>
  withProjectSandbox("v0310-late-result", async dir => {
    const late = await startLingering(dir, "late-background").result;
    assert.equal(late.assistantText, "Late report delivered.");
    assert.equal(late.status, "completed");
    const run = startLingering(dir, "cancel-settled", { settledExitGraceMs: 5000 });
    await waitFor(() => stdinClosedAt(dir, "cancel-settled"), "settled result reached the grace period");
    await run.handle.cancel();
    assert.equal((await run.result).status, "interrupted");
  }));

test("C01 background sub-agents keep the turn alive; a settled result reaps the lingering CLI as completed", () =>
  withProjectSandbox("v0310-claude-bg", async dir => {
    const startedAt = Date.now();
    const run = startLingering(dir, "background");
    const result = await run.result;
    assert.equal(result.status, "completed", result.error);
    assert.equal(result.stopReason, "end_turn");
    assert.ok(Date.now() - startedAt < 8000, "reaped by the settled-exit grace, not the 60s residual timer");
    // Full concatenation contract is unchanged: transition sentence + final report.
    assert.match(result.assistantText, /^I'm waiting for the background auditors\.[\s\S]*Final audit report: all green\.$/);
    assert.equal(result.nativeSessionId, "claude-bg");
    assert.equal(result.effectiveModel, "claude-opus-5-5");
    assert.deepEqual(result.usage, { inputTokens: 10, outputTokens: 20, cachedInputTokens: 0, totalTokens: 30 });
    // Foreground Agent is not counted; handback + notification of bg-1 count once; interim results never settle.
    assert.deepEqual(backgroundTrail(run.events), [[1, false], [2, false], [2, true], [1, false], [0, false]]);
    assert.equal(stdinClosedAt(dir, "background"), "final", "stdin stays open until the last background agent returns");
  }));

test("C01 a failed background launch or an error result settles at once; cancel during background wait is interrupted", () =>
  withProjectSandbox("v0310-claude-bg-edges", async dir => {
    const failedLaunch = startLingering(dir, "launch-failed");
    const launched = await failedLaunch.result;
    assert.equal(launched.status, "completed", launched.error);
    assert.deepEqual(backgroundTrail(failedLaunch.events), [[1, false], [0, false]]);
    assert.equal(stdinClosedAt(dir, "launch-failed"), "final");

    const errored = startLingering(dir, "error-result");
    const failed = await errored.result;
    assert.equal(failed.status, "failed", "a reaped error result stays failed");
    assert.match(failed.error, /boom/);
    assert.equal(stdinClosedAt(dir, "error-result"), "final", "error result settles even with a pending agent");

    // Default grace (no override) is accepted; cancellation while background work is pending is a real interrupt.
    const pending = startLingering(dir, "cancel", { settledExitGraceMs: undefined });
    for (let i = 0; i < 200 && !backgroundTrail(pending.events).length; i++) await delay(10);
    await delay(100);
    assert.equal(stdinClosedAt(dir, "cancel"), null, "interim result keeps stdin open");
    await within(pending.handle.cancel(), 8000, "cancel");
    const cancelled = await pending.result;
    assert.equal(cancelled.status, "interrupted");
    assert.equal(cancelled.stopReason, "cancelled");
  }));

test("C01 watchdog widens to the long tool window while background agents or a wakeup are pending", () => {
  let clock = 0;
  const signals = [];
  const watchdog = createWatchdog({ now: () => clock, softStallMs: 100, hardStallMs: 200, toolSoftStallMs: 1000, toolHardStallMs: 5000,
    reasoningSoftStallMs: 300, reasoningHardStallMs: 600, pollIntervalMs: 60_000, onSignal: (_s, signal) => signals.push(signal.kind) });
  try {
    watchdog.start({ runId: "r", provider: "claude-code" });
    assert.equal(watchdog.inspect("r").limits.tools, false);
    watchdog.observe("r", { type: "background_work", activeCount: 2, waitingOnWakeup: false });
    assert.deepEqual(watchdog.inspect("r").limits, { soft: 1000, hard: 5000, tools: true });
    assert.equal(watchdog.inspect("r").backgroundWorkCount, 2);
    watchdog.observe("r", { type: "background_work", activeCount: 0, waitingOnWakeup: true });
    assert.equal(watchdog.inspect("r").limits.tools, true, "a pending ScheduleWakeup alone also keeps the long window");
    watchdog.observe("r", { type: "background_work", activeCount: -3 });
    assert.equal(watchdog.inspect("r").backgroundWorkCount, 0, "counts never go negative");
    assert.deepEqual(watchdog.inspect("r").limits, { soft: 300, hard: 600, tools: false });
    // background_work is activity: it refreshes the silence clock and clears a soft stall warning.
    watchdog.observe("r", { type: "background_work", activeCount: 1 });
    clock = 4000;
    watchdog.observe("r", { type: "background_work", activeCount: 1 });
    assert.equal(watchdog.inspect("r").phase, "running");
    assert.deepEqual(signals, []);
  } finally { watchdog.close(); }
});

function driverFixture(o) {
  const turns = [];
  o.engineManager.runTurn = config => {
    const { promise: result, resolve } = Promise.withResolvers();
    const turn = { config, result, resolve, async cancel() { resolve({ status: "interrupted" }); }, async forceKill() { resolve({ status: "interrupted" }); } };
    turns.push(turn);
    return turn;
  };
  return turns;
}

async function waitFor(read, label, attempts = 300) {
  for (let i = 0; i < attempts; i++) {
    const value = read();
    if (value) return value;
    await delay(10);
  }
  assert.fail(label);
}

test("C02 card summaries prefer the last non-empty message segment while assistantText stays complete", () =>
  withProjectSandbox("v0310-summary", async dir => {
    const cwd = project(dir, "repo");
    const o = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog });
    o.db.saveSettings({ defaultOrchestrationMode: "complex" });
    const params = { cwd, conversationId: "v0310-summary-root", presetKey: "executor_codex", isolation: "shared" };
    try {
      const turns = driverFixture(o);
      const first = await o.delegateTask({ ...params, task: "audit" });
      await waitFor(() => turns[0], "first turn");
      const emit = turns[0].config.onEvent;
      const transition = "I'm waiting for the three background auditors... ";
      emit({ type: "message_delta", delta: transition });
      emit({ type: "tool_call", toolCallId: "t1", title: "Agent", status: "completed" });
      emit({ type: "message_delta", delta: "Final report: ship it." });
      emit({ type: "tool_call", toolCallId: "t2", title: "noop", status: "completed" });
      emit({ type: "message_delta", delta: "\n\t" });
      turns[0].resolve({ status: "completed", assistantText: `${transition}Final report: ship it.` });
      await waitFor(() => o.db.getRun(first.runId).status === "completed", "segmented run completed");
      assert.equal(o.db.getRun(first.runId).assistantText, `${transition}Final report: ship it.`);
      assert.equal(o.db.getThread(first.threadId).summary, "Final report: ship it.");
      const status = await o.getTaskStatus({ taskId: first.taskId });
      assert.equal(status.summary, "Final report: ship it.");
      assert.equal(status.finalReport, `${transition}Final report: ship it.`, "finalReport keeps the full concatenation");

      // Nothing streamed: summary falls back to result.assistantText.
      const second = await o.sendToThread({ threadId: first.threadId, message: "again" });
      await waitFor(() => turns[1], "second turn");
      turns[1].resolve({ status: "completed", assistantText: "Non-streamed answer." });
      await waitFor(() => o.db.getRun(second.runId).status === "completed", "second completed");
      assert.equal(o.db.getThread(first.threadId).summary, "Non-streamed answer.");
    } finally { await o.shutdown(); }
  }));

const writeFile = (root, rel, contents) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
};
const stepLines = steps => steps.map(step => JSON.stringify({ created_at: new Date().toISOString(), ...step })).join("\n") + "\n";
const boardLine = (seq, agent, text) => JSON.stringify({ seq, agent, time: new Date().toISOString(), text }) + "\n";

test("C03 a stalled host sync stays within the task_status wait deadline", async () => {
  const thread = { id: "thr_native_child", isNativeHost: true, role: "executor", status: "running",
    hostConversationId: "child", rootConversationId: "root", meta: { isSwarmMember: true } };
  const dispatch = createDispatchModule({
    db: { getTaskRun: () => null, getThread: () => thread, listTurnItems: () => [] },
    hostSync: { nativeTranscriptAvailable: () => true, syncNativeHostConversation: () => new Promise(() => {}) },
    scopePolicy: { getActiveModeSummary: () => ({}) },
    latestSwarmSnapshots: new Map([["root", { members: [{ conversation_id: "child", state: "working" }] }]]),
  });
  const status = await within(dispatch.getTaskStatus({ taskId: thread.id, wait: true, timeoutMs: 50 }), 2000, "native wait");
  assert.equal(status.waitTimedOut, true);
  assert.equal(status.workState, "working");
});

test("C03 task_status reads native handoffIds with nativePulse and never mistakes a resident member's old round for the new one", () =>
  withProjectSandbox("v0310-native-pulse", async dir => {
    const cwd = project(dir, "repo");
    const appDataDir = path.join(dir, "appdata");
    fs.mkdirSync(appDataDir);
    const root = "c3100000-1111-4111-8111-111111111111";
    const child = "c3200000-1111-4111-8111-111111111111";
    const presetKey = "advisor_argon";
    const name = swarmMemberName(presetKey);
    const systemDir = `brain/${root}/.system_generated`;
    const childTranscript = `brain/${child}/.system_generated/logs/transcript.jsonl`;
    const boardPath = `${systemDir}/swarm/board.jsonl`;
    const open = () => {
      const tower = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog });
      tower.updateHostContext({ appDataDir });
      return tower;
    };
    writeFile(appDataDir, `${systemDir}/logs/transcript.jsonl`, stepLines([
      { type: "USER_INPUT", step_index: 1, content: "开会审" },
      { type: "PLANNER_RESPONSE", step_index: 2, status: "DONE", content: "已派发" },
    ]));
    let o = open();
    try {
      o.db.saveSettings({
        presets: { [presetKey]: { group: "advisor", label: "Argon 军师", provider: "antigravity", model: "gemini-4-argon", effort: "high" } },
        modeProfiles: { complex: { advisor: { enabledKeys: [presetKey] } } },
      });
      await o.setConversationPolicy({ conversationId: root, workspace: cwd, orchestrationMode: "complex" });
      const status = params => o.getTaskStatus(params);

      // 1. Unclaimed ticket: no more "未找到任务或会话".
      const first = await o.delegateTask({ conversationId: root, cwd, presetKey, task: "盲评一" });
      assert.equal(first.hostAction.tool, "swarm");
      const unclaimed = await status({ taskId: first.handoffId });
      assert.equal(unclaimed.ok, true);
      assert.equal(unclaimed.workState, "waiting_host_dispatch");
      assert.equal(unclaimed.status, "waiting_host_dispatch");
      assert.equal(unclaimed.handoffId, first.handoffId);
      assert.equal(unclaimed.provider, "antigravity");
      assert.equal(unclaimed.nativeKind, "swarm");
      assert.equal(unclaimed.hostAction.handoffId, first.handoffId);
      assert.equal(unclaimed.nativePulse, undefined);

      // 2. Host added the member and it is mid-tool: working with live vitals.
      writeFile(appDataDir, `${systemDir}/swarm/members.json`, JSON.stringify({ members: {
        coordinator: { role: "coordinator", conversation_id: root },
        [name]: { role: "worker", conversation_id: child, wake_mode: "mentions", applied_model: "gemini-4-argon" },
      } }));
      writeFile(appDataDir, childTranscript, stepLines([
        { type: "USER_INPUT", step_index: 1, content: "盲评一" },
        { type: "PLANNER_RESPONSE", step_index: 2, status: "DONE", thinking: "inspect", tool_calls: [{ name: "view_file", args: { Path: "src/a.js" } }] },
      ]));
      // The host has written the roster, but no poll by ticket has materialized the child yet.
      const working = await status({ taskId: child });
      assert.equal(working.workState, "working");
      assert.equal(working.threadId, `thr_native_${child}`);
      assert.equal(working.nativePulse.swarmState, "working");
      assert.equal(working.nativePulse.boardReplied, false);
      assert.equal(working.nativePulse.stepCount, 2, "thinking and a tool in one transcript step");
      assert.equal(working.nativePulse.lastStepType, "tool_call");
      assert.equal(working.nativePulse.lastTool, "view_file: a.js");
      assert.ok(Number.isInteger(working.nativePulse.lastActivityAt) && working.nativePulse.lastActivityAt > 0);
      assert.ok(working.nativePulse.idleSeconds >= 0);
      for (const key of [`thr_native_${child}`, child]) {
        const byThread = await status({ taskId: key });
        assert.equal(byThread.workState, "working", key);
        assert.equal(byThread.handoffId, first.handoffId, key);
      }

      // 3. A live waiter observes the member post [done] and go back to waiting.
      const waiting = status({ taskId: first.handoffId, wait: true, timeoutMs: 5000 });
      await delay(100);
      fs.appendFileSync(path.join(appDataDir, childTranscript), stepLines([
        { type: "GENERIC", step_index: 3, status: "DONE", content: "file body" },
        { type: "PLANNER_RESPONSE", step_index: 4, status: "DONE", content: "盲评一完成" },
      ]));
      writeFile(appDataDir, boardPath, boardLine(1, name, "@coordinator [done] 结论 A：边界安全"));
      const done = await waiting;
      assert.equal(done.workState, "result_available");
      assert.equal(done.waitTimedOut, false);
      assert.equal(done.nativePulse.swarmState, "waiting");
      assert.equal(done.nativePulse.boardReplied, true);
      assert.match(done.finalReport, /结论 A：边界安全/);
      assert.match(done.summary, /结论 A/);

      // 4. Second order to the resident member: the old reply must not count before the host @mentions it.
      // Age the finished round so "stepped since dispatch" is decided by real new steps only.
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(path.join(appDataDir, childTranscript), past, past);
      // The board may advance between the last status poll and ticket creation.
      fs.appendFileSync(path.join(appDataDir, boardPath), boardLine(2, "coordinator", `@${name} 上一轮的补充`));
      const second = await o.delegateTask({ conversationId: root, cwd, presetKey, task: "盲评二" });
      assert.equal(second.hostAction.tool, "post_message");
      const notYet = await status({ taskId: second.handoffId });
      assert.equal(notYet.workState, "waiting_host_dispatch");
      assert.equal(notYet.handoffId, second.handoffId);
      assert.equal(notYet.nativePulse.boardReplied, false);
      assert.doesNotMatch(notYet.summary, /盲评一|结论 A/);
      assert.equal(notYet.finalReport, undefined, "previous round's report is not this round's");
      assert.equal((await status({ taskId: first.handoffId })).workState, "result_available", "the old ticket keeps its own settled round");

      // 5. Host @mentions the member; it has not stepped since: working, and a bounded wait times out.
      await delay(20);
      fs.appendFileSync(path.join(appDataDir, boardPath), boardLine(3, "peer", `@${name} 讨论`) + boardLine(4, name, "@peer 收到"));
      const peer = await status({ taskId: second.handoffId });
      assert.equal(peer.workState, "waiting_host_dispatch");
      assert.equal(peer.nativePulse.boardReplied, false);
      assert.match((await status({ taskId: first.handoffId })).finalReport, /结论 A：边界安全/);
      await o.shutdown();
      o = open();
      assert.equal((await status({ taskId: second.handoffId })).workState, "waiting_host_dispatch", "restart retains the board cursor");
      fs.appendFileSync(path.join(appDataDir, boardPath), boardLine(5, "coordinator", `@${name} 盲评二`));
      // File metadata can move without a single new step.
      fs.utimesSync(path.join(appDataDir, childTranscript), new Date(), new Date(Date.now() + 5000));
      const dispatched = await status({ taskId: second.handoffId, wait: true, timeoutMs: 600 });
      assert.equal(dispatched.workState, "working");
      assert.equal(dispatched.waitTimedOut, true);
      assert.equal(dispatched.nativePulse.settledWithoutBoardPost, false);

      // 6. It worked this round and went back to waiting without a board post: settle instead of waiting forever.
      await delay(20);
      fs.appendFileSync(path.join(appDataDir, childTranscript), stepLines([
        { type: "USER_INPUT", step_index: 5, content: "盲评二" },
        { type: "PLANNER_RESPONSE", step_index: 6, status: "DONE", content: "盲评二结论 B" },
      ]));
      const silent = await status({ taskId: second.handoffId });
      assert.equal(silent.workState, "result_available");
      assert.equal(silent.nativePulse.settledWithoutBoardPost, true);
      assert.equal(silent.nativePulse.boardReplied, false);

      // 7. A board reply after the dispatch is this round's report.
      const boardReport = "@coordinator [done] 结论 B：需补测" + "·".repeat(6250) + "END";
      fs.appendFileSync(path.join(appDataDir, boardPath), boardLine(6, name, boardReport));
      const replied = await status({ taskId: second.handoffId });
      assert.equal(replied.workState, "result_available");
      assert.equal(replied.nativePulse.boardReplied, true);
      assert.equal(replied.nativePulse.settledWithoutBoardPost, false);
      assert.match(replied.finalReport, /结论 B：需补测/);
      assert.doesNotMatch(replied.finalReport, /结论 A/);
      const page = await o.readThread({ threadId: replied.threadId, itemId: replied.itemId, textOffset: replied.nextTextOffset });
      assert.equal(replied.finalReport + page.item.text, boardReport);

      // Unknown handoffs still fail loudly.
      await assert.rejects(status({ taskId: "hnd_missing" }), /未找到任务或会话/);

      // 8. Restart: in-memory tickets are gone; the thread's meta.handoffId still answers.
      await o.shutdown();
      o = open();
      const restarted = await o.getTaskStatus({ taskId: second.handoffId });
      assert.equal(restarted.threadId, `thr_native_${child}`);
      assert.equal(restarted.handoffId, second.handoffId);
      assert.equal(restarted.workState, "result_available");
      assert.match(restarted.finalReport, /结论 B：需补测/);
    } finally { await o.shutdown(); }
  }));

test("C04 byte budgets and council guardrails", () => {
  const totalBytes = Buffer.byteLength(JSON.stringify(MCP_TOOLS));
  assert.ok(totalBytes <= 16500, `MCP_TOOLS use ${totalBytes} B (limit 16500 B)`);
  assert.match(MCP_TOOLS.find(tool => tool.name === "task_status").description, /handoffId[\s\S]*nativePulse/);
  const skill = fs.readFileSync(path.join(repoRoot, "skills/agent-tower-council/SKILL.md"), "utf8");
  assert.ok(Buffer.byteLength(skill) <= 3200, `council SKILL.md ${Buffer.byteLength(skill)} B`);
  assert.match(skill, /task_status\(\{ wait: true, timeoutMs: 140000 \}\)[^\n]*handoffId/);
  assert.match(skill, /nativePulse\.stepCount \/ idleSeconds/);
  assert.match(skill, /schedule\(\{ DurationSeconds: 180, TimerCondition: "any" \}\)[^\n]*\[done\]/);
  assert.match(skill, /未经用户明确指令\*\*严禁\*\* `swarm\(\{ action: "kill" \}\)`/);
});
