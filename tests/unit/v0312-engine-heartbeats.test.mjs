import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { runAgyTurn } from "../../core/engines/agy-acp.mjs";
import { runClaudeTurn } from "../../core/engines/claude-code.mjs";
import { runCodexReview, runCodexTurn } from "../../core/engines/codex-driver.mjs";
import { runGenericAcpTurn } from "../../core/engines/generic-acp.mjs";
import { runGenericCliTurn } from "../../core/engines/generic-cli.mjs";
import { runKimiTurn } from "../../core/engines/kimi-acp.mjs";
import { runZCodeTurn } from "../../core/engines/zcode-driver.mjs";
import { createWatchdog } from "../../core/watchdog.mjs";
import { within } from "../helpers/process.mjs";
import { withProjectSandbox } from "../helpers/sandbox.mjs";

const rpcFixture = String.raw`
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const scenario = process.argv[2];
const send = value => console.log(JSON.stringify(value));
const notify = (method, params) => send({ jsonrpc: "2.0", method, params });
const acp = (sessionId, sessionUpdate, fields) =>
  notify("session/update", { sessionId, update: { sessionUpdate, ...fields } });
const zcode = (sessionId, turnId, type, payload = {}) =>
  notify("session/event", { sessionId, turnId, type, payload });
const main = "main-session";
const child = "child-session";
const collab = { id: "collab", type: "collabAgentToolCall", tool: "wait" };
const compact = { id: "compact", type: "contextCompaction" };
const subagent = { id: "subagent", type: "subagentTask" };

for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  const reply = result => send({ jsonrpc: "2.0", id, result });
  if (id == null) continue;
  switch (method) {
    case "initialize":
      reply({ protocolVersion: 1 });
      break;
    case "thread/start":
      reply({ thread: { id: main } });
      break;
    case "turn/start":
      if (scenario === "codex-start-race") {
        notify("turn/started", { threadId: main, turn: { id: "old" } });
        notify("turn/completed", { threadId: main, turn: { id: "old", status: "failed" } });
        notify("turn/started", { threadId: main, turn: { id: "current" } });
        notify("item/agentMessage/delta", { threadId: main, turnId: "current", delta: "early" });
        notify("thread/compacted", { threadId: child });
        reply({ turn: { id: "current" } });
        notify("turn/completed", { threadId: main, turn: { id: "current", status: "completed" } });
        break;
      }
      reply({ turn: { id: "current" } });
      if (scenario === "codex-child") {
        const current = { threadId: main, turnId: "current" };
        const foreign = { threadId: child, turnId: "child-turn" };
        notify("turn/started", { threadId: main, turn: { id: "current" } });
        notify("item/started", { ...current, item: collab });
        notify("thread/started", { thread: { id: child } });
        notify("turn/started", { threadId: child, turn: { id: "child-turn" } });
        notify("thread/name/updated", { ...foreign, name: "foreign title" });
        notify("thread/tokenUsage/updated", { ...foreign, tokenUsage: { total: { totalTokens: 999 } } });
        notify("item/reasoning/textDelta", { ...foreign, delta: "foreign reasoning" });
        notify("item/agentMessage/delta", { ...foreign, delta: "foreign message" });
        notify("item/commandExecution/outputDelta", { ...foreign, itemId: "foreign", delta: "foreign output" });
        notify("item/fileChange/patchUpdated", { ...foreign, itemId: "foreign", changes: [{ diff: "foreign diff" }] });
        notify("turn/plan/updated", { ...foreign, plan: [{ step: "foreign plan" }] });
        notify("item/started", { ...foreign, item: subagent });
        notify("item/completed", { ...foreign, item: { ...subagent, status: "failed" } });
        notify("error", { ...foreign, message: "foreign error" });
        notify("turn/completed", { threadId: child, turn: { id: "child-turn", status: "failed" } });
        notify("turn/started", { threadId: main, turn: { id: "old-turn" } });
        notify("turn/started", { turnId: "old-turn" });
        notify("thread/name/updated", { threadId: main, turnId: "old-turn", name: "old title" });
        notify("thread/tokenUsage/updated", { threadId: main, turnId: "old-turn", tokenUsage: { total: { totalTokens: 999 } } });
        notify("turn/completed", { threadId: main, turn: { id: "old-turn", status: "failed" } });
        notify("account/updated", {});
        await delay(30);
        notify("error", { ...current, willRetry: true });
        notify("thread/name/updated", { threadId: main, threadName: "main title" });
        notify("thread/tokenUsage/updated", { ...current, tokenUsage: { total: { totalTokens: 7 } } });
        notify("engine/internalProgress", current);
        notify("item/completed", { ...current, item: collab });
        notify("item/agentMessage/delta", { ...current, delta: "main message" });
        notify("turn/completed", { threadId: main, turn: { id: "current", status: "completed" } });
        break;
      }
      notify("engine/internalProgress", {});
      notify("engine/anotherUnknown", {});
      notify("item/reasoning/started", {});
      notify("item/started", { item: collab });
      notify("item/started", { item: compact });
      notify("thread/compacted", { threadId: child });
      notify("item/completed", { item: { id: collab.id, type: collab.type, status: "completed" } });
      notify("thread/compacted", {});
      notify("item/completed", { item: compact });
      notify("compaction/started", {});
      notify("compaction/completed", {});
      notify("subagent/started", { agentId: "agent" });
      notify("subagent/completed", { agentId: "agent" });
      notify("item/started", { item: subagent });
      if (scenario === "codex-exit") {
        process.exitCode = 1;
        process.stdin.destroy();
        break;
      }
      notify("item/completed", { item: { ...subagent, status: "failed" } });
      notify("turn/completed", { turn: { id: "current", status: "completed" } });
      break;
    case "session/new":
      reply({ sessionId: main, configOptions: [] });
      break;
    case "session/prompt":
      acp(child, "agent_thought_chunk", { content: { text: "foreign reasoning" } });
      acp(child, "agent_message_chunk", { content: { text: "foreign message" } });
      acp(child, "tool_call", { toolCallId: "foreign-tool", title: "Foreign tool" });
      if (scenario === "agy") {
        // The run exceeds the idle limit while all keepalives after the first are throttled.
        for (let step = 0; step < 6; step++) {
          await delay(50);
          acp(child, "agent_thought_chunk", {});
        }
      }
      notify("engine/unknown", {});
      acp(main, "agent_message_chunk", { content: { text: "main message" } });
      reply({ stopReason: "end_turn" });
      break;
    case "session/create":
      reply({ session: { sessionId: main } });
      break;
    case "session/subscribe":
      notify("engine/beforeSend", {});
      reply({});
      break;
    case "session/send":
      reply({ accepted: true });
      notify("engine/unknown", {});
      zcode(child, "foreign", "model.streaming", { kind: "text_delta", delta: "foreign message" });
      zcode(main, "wrong-input-turn", "turn.started", { inputId: "another-input" });
      zcode(undefined, "current", "model.streaming", { kind: "text_delta", delta: "missing session" });
      zcode(main, "current", "turn.started");
      zcode(main, "old", "tool.updated", { toolCallId: "foreign-tool", toolName: "Foreign tool" });
      zcode(main, "old", "turn.completed");
      zcode(main, "current", "model.streaming", { kind: "text_delta", delta: "main message" });
      zcode(main, "current", "turn.completed");
      break;
    case "session/close":
      notify("engine/afterSettled", {});
      reply({});
      break;
    default:
      reply({});
  }
}
`;

function fixture(dir, source, name = "engine") {
  const file = path.join(dir, name + ".mjs");
  fs.writeFileSync(file, source);
  return file;
}

const binary = (script, scenario) => () => ({ command: process.execPath, prefixArgs: [script, scenario] });
const subtypes = events => events.filter(event => event.type === "heartbeat").map(event => event.subtype);

async function complete(handle) {
  try {
    await within(handle.closed, 8000, "engine cleanup");
    return await handle.result;
  } catch (error) {
    await handle.forceKill?.();
    throw error;
  }
}

function observeWatchdog(t) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let now = 0;
  const watchdog = createWatchdog({ now: () => now, softStallMs: 30, hardStallMs: 100, pollIntervalMs: 1 });
  watchdog.start({ runId: "silent", provider: "codex" });
  watchdog.start({ runId: "active", provider: "codex" });
  const snapshots = [];
  return {
    snapshots,
    onEvent(event) {
      watchdog.observe("active", event);
      if (event.type === "heartbeat") {
        now += 25;
        t.mock.timers.tick(1);
      }
      snapshots.push(watchdog.inspect("active"));
    },
    verify() {
      assert.equal(watchdog.inspect("silent").terminated, true);
      assert.equal(watchdog.inspect("active").terminated, false);
      assert.equal(watchdog.inspect("active").warned, false);
    },
    close: () => watchdog.close(),
  };
}

test("Codex forwards otherwise silent notifications and closes tracked work", t => withProjectSandbox("codex-heartbeat", async dir => {
  const script = fixture(dir, rpcFixture);
  const events = [];
  const watchdog = observeWatchdog(t);
  try {
    const result = await complete(runCodexTurn({
      cwd: dir, prompt: "test", heartbeatIntervalMs: 0, resolveBinary: binary(script, "codex"),
      onEvent(event) { events.push(event); watchdog.onEvent(event); },
    }));
    assert.equal(result.status, "completed", result.error);
    assert.equal(result.assistantText, "");
    assert.equal(result.reasoningText, "");
    assert.deepEqual(subtypes(events).slice(0, 3), ["engine/internalProgress", "engine/anotherUnknown", "item/reasoning/started"]);
    assert.deepEqual(events.filter(event => event.type === "tool_call").map(event => [event.id, event.toolName, event.status]), [
      ["collab", "wait", "in_progress"], ["collab", "wait", "completed"],
      ["subagent", "subagent", "in_progress"], ["subagent", "subagent", "failed"],
    ]);
    assert.deepEqual(events.filter(event => event.type === "background_work").map(event => event.activeCount), [1, 0, 0, 1, 0, 1, 0]);
    assert.ok(watchdog.snapshots.some(state => state.inFlightTools.includes("collab") && state.limits.tools));
    assert.ok(watchdog.snapshots.some(state => state.backgroundWorkCount === 1 && state.limits.tools));
    assert.equal(watchdog.snapshots.at(-1).limits.tools, false);
    watchdog.verify();
  } finally {
    watchdog.close();
  }
}));

test("Codex throttles bursts and clears unfinished tools when the engine exits", t => withProjectSandbox("codex-heartbeat-exit", async dir => {
  let now = 1;
  let compactionEvents = 0;
  t.mock.method(Date, "now", () => now);
  const events = [];
  const result = await complete(runCodexTurn({
    cwd: dir, prompt: "test", resolveBinary: binary(fixture(dir, rpcFixture), "codex-exit"),
    onEvent(event) {
      events.push(event);
      if (event.type === "background_work" && compactionEvents < 2) now = 5000 + compactionEvents++;
    },
  }));
  assert.equal(result.status, "failed");
  assert.deepEqual(subtypes(events), ["engine/internalProgress", "thread/compacted", "item/completed"]);
  assert.deepEqual(events.filter(event => event.toolCallId === "subagent").map(event => event.status), ["in_progress", "cancelled"]);
}));

test("Codex isolates collab child events and stale same-thread completion", () => withProjectSandbox("codex-child-turn", async dir => {
  const events = [];
  const result = await complete(runCodexTurn({
    cwd: dir, prompt: "test", heartbeatIntervalMs: 0, resolveBinary: binary(fixture(dir, rpcFixture), "codex-child"),
    onEvent: event => events.push(event),
  }));
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.assistantText, "main message");
  assert.equal(result.reasoningText, "");
  assert.equal(result.usage.totalTokens, 7);
  assert.deepEqual(events.filter(event => event.type === "tool_call").map(event => [event.id, event.status]),
    [["collab", "in_progress"], ["collab", "completed"]]);
  assert.ok(!events.some(event => ["error", "todo_list"].includes(event.type)));
  assert.deepEqual(events.filter(event => event.type === "title_updated").map(event => event.title), ["main title"]);
  assert.deepEqual(events.filter(event => event.type === "usage_updated").map(event => event.usage.totalTokens), [7]);
  const heartbeats = events.filter(event => event.type === "heartbeat");
  assert.deepEqual(heartbeats.filter(event => event.transportOnly === true).map(event => event.subtype), [
    "thread/started", "turn/started", "thread/name/updated", "thread/tokenUsage/updated", "item/reasoning/textDelta", "item/agentMessage/delta",
    "item/commandExecution/outputDelta", "item/fileChange/patchUpdated", "turn/plan/updated", "item/started",
    "item/completed", "error", "turn/completed", "turn/started", "turn/started", "thread/name/updated", "thread/tokenUsage/updated",
    "turn/completed", "error", "thread/name/updated", "thread/tokenUsage/updated",
  ]);
  assert.deepEqual(heartbeats.filter(event => event.transportOnly === undefined).map(event => event.subtype), [
    "turn/started", "item/started", "engine/internalProgress",
    "item/completed", "item/agentMessage/delta", "turn/completed",
  ]);
}));

test("Codex uses the turn/start response to correlate notifications delivered during startup", () => withProjectSandbox("codex-start-race", async dir => {
  const events = [];
  const result = await complete(runCodexTurn({ cwd: dir, prompt: "test", heartbeatIntervalMs: 0,
    resolveBinary: binary(fixture(dir, rpcFixture), "codex-start-race"),
    onEvent: event => events.push(event) }));
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.assistantText, "early");
  const heartbeats = events.filter(event => event.type === "heartbeat").map(event => [event.subtype, event.transportOnly]);
  assert.deepEqual(heartbeats, [
    ["turn/started", true], ["turn/completed", true], ["turn/started", undefined],
    ["item/agentMessage/delta", undefined], ["thread/compacted", true], ["turn/completed", undefined],
  ]);
}));

test("Claude keep_alive and control_response are transport-only heartbeats", t => withProjectSandbox("claude-heartbeat", async dir => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const script = fixture(dir, String.raw`
for (const type of ["keep_alive", "system", "control_response", "system", "result"]) {
  console.log(JSON.stringify({ type, result: "done" }));
}
`);
  const events = [];
  const handle = runClaudeTurn({
    cwd: dir, prompt: "test", resolveBinary: binary(script, "claude"), strictMcpSupport: () => true,
    onEvent(event) {
      events.push(event);
      if (event.subtype === "system") now += 5000;
    },
  });
  now += 5000;
  const result = await complete(handle);
  assert.equal(result.status, "completed", result.error);
  assert.deepEqual(events.filter(event => event.type === "heartbeat").map(event => [event.subtype, event.transportOnly]), [
    ["keep_alive", true], ["system", undefined], ["control_response", true], ["system", undefined], ["result", undefined],
  ]);
}));

test("Codex review stays alive through JSONL with no output deltas", t => withProjectSandbox("codex-review-heartbeat", async dir => {
  const script = fixture(dir, String.raw`
console.log("not JSON");
for (let i = 0; i < 5; i++) console.log(JSON.stringify({ type: "review.progress" }));
console.log(JSON.stringify({ type: "turn.completed" }));
`);
  const events = [];
  const watchdog = observeWatchdog(t);
  try {
    const result = await complete(runCodexReview({
      cwd: dir, resolveBinary: binary(script, "review"), heartbeatIntervalMs: 0,
      onEvent(event) { events.push(event); watchdog.onEvent(event); },
    }));
    assert.equal(result.status, "completed", result.error);
    assert.equal(result.reviewText, "");
    assert.deepEqual(subtypes(events), [...Array(5).fill("review.progress"), "turn.completed"]);
    watchdog.verify();
  } finally {
    watchdog.close();
  }
}));

for (const force of [false, true]) {
  test("C03 Codex review " + (force ? "forceKill skips grace" : "cancel tries graceful shutdown before escalation"), () =>
    withProjectSandbox("codex-review-cancel", async dir => {
      const marker = path.join(dir, "interrupted");
      const script = fixture(dir, String.raw`
import { writeFileSync } from "node:fs";
process.on("SIGINT", () => {
  writeFileSync("interrupted", "SIGINT");
  // Stay alive so the parent has to escalate after its grace period.
});
console.log(JSON.stringify({ type: "review.ready" }));
setInterval(() => {}, 100);
`);
      const ready = Promise.withResolvers();
      const handle = runCodexReview({ cwd: dir, resolveBinary: binary(script, "review"),
        onEvent: event => { if (event.subtype === "review.ready") ready.resolve(); } });
      try {
        await within(ready.promise, 5000, "review startup");
        const start = performance.now();
        await handle[force ? "forceKill" : "cancel"]();
        if (!force) assert.ok(performance.now() - start >= 1900, "must wait before forcing a review process without a window");
        if (process.platform !== "win32" || force) assert.equal(fs.existsSync(marker), !force);
        assert.equal((await complete(handle)).status, "interrupted");
      } finally { await handle.forceKill(); }
    }));
}

test("C03 AGY arms the expanded prompt timeouts and respects explicit overrides", t =>
  withProjectSandbox("agy-prompt-deadlines", async dir => {
    const schedule = globalThis.setTimeout;
    const observed = [];
    t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
      observed.push(ms);
      return schedule(callback, ms, ...args);
    });
    const script = fixture(dir, rpcFixture);
    const run = options => complete(runAgyTurn({ cwd: dir, prompt: "test", resolveBinary: binary(script, "agy"), ...options }));
    assert.equal((await run({})).status, "completed");
    assert.ok(observed.filter(ms => ms === 10_801_000).length >= 2);
    observed.length = 0;
    const result = await run({ promptIdleTimeoutMs: 123, promptResponseTimeoutMs: 90 });
    assert.equal(result.status, "failed");
    assert.match(result.error, /session\/prompt response timeout/);
    assert.ok(observed.includes(123));
    assert.ok(!observed.includes(10_801_000));
  }));

const acpDrivers = {
  kimi: (script, opts) => runKimiTurn({ ...opts, resolveBinary: binary(script, "kimi") }),
  generic: (script, opts) => runGenericAcpTurn({ ...opts, providerConfig: { command: script, args: ["generic"] } }),
  agy: (script, opts) => runAgyTurn({ ...opts, resolveBinary: binary(script, "agy"), promptIdleTimeoutMs: 220, heartbeatIntervalMs: 5000 }),
};

for (const engine of ["agy", "kimi", "generic"]) {
  test(engine + " ACP title and usage metadata produce transport-only heartbeats", () =>
    withProjectSandbox(engine + "-metadata", async dir => {
      const script = fixture(dir, rpcFixture.replace('acp(child, "agent_thought_chunk", { content:',
        'acp(main, "session_info_update", { title: "name" }); acp(main, "usage_update", { used: 7 }); acp(child, "agent_thought_chunk", { content:'));
      const events = [];
      const opts = { cwd: dir, prompt: "test", heartbeatIntervalMs: 0, onEvent: evt => events.push(evt) };
      const handle = engine === "agy" ? runAgyTurn({ ...opts, resolveBinary: binary(script, "metadata") }) : acpDrivers[engine](script, opts);
      assert.equal((await complete(handle)).status, "completed");
      assert.deepEqual(events.filter(evt => evt.type === "heartbeat" && ["session_info_update", "usage_update"].includes(evt.subtype))
        .map(evt => evt.transportOnly), [true, true]);
    }));
}

for (const [engine, run] of Object.entries(acpDrivers)) {
  test(engine + " ACP treats foreign session traffic as liveness only", () => withProjectSandbox(engine + "-heartbeat", async dir => {
    const events = [];
    const result = await complete(run(fixture(dir, rpcFixture), {
      cwd: dir, prompt: "test", heartbeatIntervalMs: 0, onEvent: event => events.push(event),
    }));
    assert.equal(result.status, "completed", result.error);
    assert.equal(result.assistantText, "main message");
    assert.equal(result.reasoningText, "");
    assert.ok(!events.some(event => event.type === "tool_call" || event.type === "reasoning_delta"));
    assert.deepEqual(subtypes(events), engine === "agy" ? ["agent_thought_chunk", "engine/unknown"]
      : ["agent_thought_chunk", "agent_message_chunk", "tool_call", "engine/unknown", "agent_message_chunk"]);
    assert.deepEqual(events.filter(event => event.type === "heartbeat").map(event => event.transportOnly),
      engine === "agy" ? [true, undefined] : [true, true, true, undefined, undefined]);
  }));
}

test("Generic CLI emits heartbeats for status JSON and plain stdout", () => withProjectSandbox("cli-heartbeat", async dir => {
  const script = fixture(dir, String.raw`
console.log("");
console.log(JSON.stringify({ type: "status", state: "busy" }));
console.log(JSON.stringify({ state: "still busy" }));
console.log("plain output");
`);
  const events = [];
  const result = await complete(runGenericCliTurn({
    cwd: dir, providerConfig: { command: script, args: [] }, heartbeatIntervalMs: 0,
    onEvent: event => events.push(event),
  }));
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.assistantText, "plain output");
  assert.equal(result.reasoningText, "");
  assert.deepEqual(subtypes(events), ["status", "jsonl", "stdout"]);
}));

test("Generic CLI forwards status after a keep_alive in the same throttle interval", t => withProjectSandbox("cli-heartbeat-burst", async dir => {
  t.mock.method(Date, "now", () => 1000);
  const script = fixture(dir, 'for (const type of ["keep_alive", "status", "status"]) console.log(JSON.stringify({ type }));');
  const events = [];
  const result = await complete(runGenericCliTurn({
    cwd: dir, providerConfig: { command: script, args: [] }, onEvent: event => events.push(event),
  }));
  assert.equal(result.status, "completed");
  assert.deepEqual(events.filter(event => event.type === "heartbeat").map(event => [event.subtype, event.transportOnly]),
    [["keep_alive", true], ["status", undefined]]);
}));

test("ZCode observes unrelated notifications while preserving session and turn filters", () => withProjectSandbox("zcode-heartbeat", async dir => {
  const events = [];
  const result = await complete(runZCodeTurn({
    cwd: dir, providerConfig: { command: fixture(dir, rpcFixture), args: ["zcode"] }, heartbeatIntervalMs: 0,
    onEvent: event => events.push(event),
  }));
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.assistantText, "main message");
  assert.ok(!events.some(event => event.type === "tool_call"));
  assert.deepEqual(subtypes(events), [
    "engine/unknown", "model.streaming", "turn.started", "model.streaming", "turn.started", "tool.updated",
    "turn.completed", "model.streaming", "turn.completed",
  ]);
  assert.deepEqual(events.filter(event => event.type === "heartbeat").map(event => event.transportOnly),
    [true, true, true, true, undefined, true, true, undefined, undefined]);
}));

for (const engine of ["generic", "kimi", "zcode"]) {
  test(engine + " forwards progress in the same throttle interval as foreign traffic", t => withProjectSandbox(engine + "-burst", async dir => {
    t.mock.method(Date, "now", () => 1000);
    const script = fixture(dir, rpcFixture);
    const events = [];
    const opts = { cwd: dir, prompt: "test", onEvent: event => events.push(event) };
    const handle = engine === "zcode" ? runZCodeTurn({ ...opts, providerConfig: { command: script, args: [engine] } })
      : acpDrivers[engine](script, opts);
    const result = await complete(handle);
    assert.equal(result.assistantText, "main message");
    assert.deepEqual(events.filter(event => event.type === "heartbeat").map(event => [event.subtype, event.transportOnly]),
      engine === "zcode" ? [["engine/unknown", true], ["turn.started", undefined]]
        : [["agent_thought_chunk", true], ["engine/unknown", undefined]]);
  }));
}
