import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { withProjectSandbox } from "../helpers/sandbox.mjs";
import { offlineCatalog, project } from "../helpers/fixtures.mjs";
import { within } from "../helpers/process.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { runZCodeTurn } from "../../core/engines/zcode-driver.mjs";
import { loadProviderCatalogs, resolveRoleTarget, ROUTER_DEFAULT_MODEL } from "../../core/catalog.mjs";
import { normalizeRuntimeRequest, applyProviderSnapshot } from "../../sidecars/studio/ui/normalize.js";
import { renderRuntimeRequestCard } from "../../sidecars/studio/ui/widgets.js";
import { renderGlobalRequestsBanner } from "../../sidecars/studio/ui/composer.js";
import { state } from "../../sidecars/studio/ui/state.js";

const engine = String.raw`
const readline = require("node:readline");
const sessionId = "s";
const send = frame => console.log(JSON.stringify(frame));
const reverse = (id, method, params) => send({ id, method: "interaction/" + method, params: { sessionId, ...params } });
const event = (type, payload) => send({ method: "session/event", params: { sessionId, type, payload } });
const options = ["allow_once", "allow_always", "deny_once"].map(kind => ({ kind, response:
  kind === "allow_always" ? { decision: "allow", permissionUpdates: ["persist"] } : { decision: kind === "deny_once" ? "deny" : "allow" } }));
const permission = (id, key, toolName) => reverse(id, "requestPermission", {
  requestId: key, toolCallId: "call-" + key, toolName, input: { command: "echo ok", apiKey: "private-value" }, options,
});
let count = 0;
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) {
    require("node:fs").appendFileSync("responses.jsonl", line + "\n");
    if (++count === 12) permission(120, "again", "Read");
    if (id === 120) reverse(121, "requestUserInput", { message: "Comment", requestedSchema: { properties: { comment: { type: "string" } } } });
    if (id === 121) {
      permission(122, "unused", "Write");
      event("turn.completed", { response: "final text" });
    }
    return;
  }
  send({ id, result: { sessionId, session: { mode: params.mode } } });
  if (method === "session/send") {
    for (let i = 0; i < 6; i++) {
      permission(100 + i, "read", "Read");
      reverse(110 + i, "requestUserInput", { requestId: "ask", toolCallId: "question", questions: [
        { id: "color", question: "Color?", options: ["blue"] }, { id: "ready", question: "Ready?" }],
        requestedSchema: { properties: { color: { enum: ["blue"] }, ready: { type: "boolean" } } } });
    }
    event("tool.updated", { toolCallId: "call-read", kind: "result", output: "persisted tool output" });
    event("tool.updated", { toolCallId: "call-json", kind: "result", output: [{ text: "structured output" }] });
  }
});
`;

test("ZCode retries → SQLite → Studio → one reply per card → every RPC, cleanup and cold read", () =>
  withProjectSandbox("runtime-roundtrip", async dir => {
    const cwd = project(dir, "repo");
    const file = path.join(dir, "fixture.cjs");
    fs.writeFileSync(file, engine);
    const config = { dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog };
    const tower = createOrchestrator(config);
    const ended = Promise.withResolvers(), ready = Promise.withResolvers(), free = Promise.withResolvers(), events = [];
    let threadId, runId, handle;
    tower.subscribe(event => {
      events.push(event);
      if (event.type === "run_completed") ended.resolve();
      if (event.type === "tool_call") ready.resolve();
      if (event.request?.title === "Comment") free.resolve(event.request.id);
    });
    try {
      tower.db.saveSettings({ defaultOrchestrationMode: "complex" });
      tower.engineManager.runTurn = opts => handle = runZCodeTurn({ ...opts, provider: "zcode", providerConfig: { command: file },
        permissionMode: "auto", model: "inherit", effort: "inherit", asyncTeardown: false });
      const started = await tower.delegateTask({ cwd, conversationId: "runtime-root", presetKey: "executor_codex", task: "test", wait: false });
      await within(ready.promise, 6000, "all frames");
      const cards = events.filter(e => e.type === "runtime_request").map(e => normalizeRuntimeRequest(e.request));
      assert.equal(cards.length, 2);
      const [approval, question] = cards;
      ({ threadId, runId } = approval);
      assert.equal(tower.db.listPendingRequests({ threadId }).length, 2);
      assert.equal(approval.toolCallId, "call-read");
      assert.equal(approval.logicalKey, "read");
      assert.equal(approval.options.length, 3);
      assert.match(approval.preview, /echo ok/);
      assert.doesNotMatch(approval.preview, /private-value/);
      assert.match(renderRuntimeRequestCard(approval), /approve_session/);
      assert.match(renderRuntimeRequestCard(question), /Color\?[\s\S]*Ready\?/);
      assert.equal(question.schema.properties.ready.type, "boolean");
      await tower.respondRuntimeRequest({ requestId: question.id, answers: { color: ["blue"], ready: ["true"] } });
      assert.equal(tower.db.getRun(runId).status, "waiting_approval");
      assert.equal(tower.db.getThread(threadId).status, "waiting_approval");
      await tower.respondRuntimeRequest({ requestId: approval.id, decision: "approve_session" });
      await assert.rejects(tower.respondRuntimeRequest({ requestId: approval.id }), { code: "STALE_RUNTIME_REQUEST" });
      await tower.respondRuntimeRequest({ requestId: await within(free.promise, 4000, "free input"), answers: [], text: "custom text" });
      await tower.getTaskStatus({ taskId: started.taskId, waitSeconds: 5 });
      assert.equal((await handle.result).assistantText, "final text");
      await within(ended.promise, 3000, "run completion");
      const responses = fs.readFileSync(path.join(cwd, "responses.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
      for (const id of [100, 101, 102, 103, 104, 105, 120]) assert.deepEqual(responses.find(r => r.id === id)?.result, { decision: "allow" });
      for (let id = 110; id < 116; id++) assert.deepEqual(responses.find(r => r.id === id)?.result.content, { color: "blue", ready: true });
      assert.deepEqual(responses.find(r => r.id === 121).result.content, { comment: "custom text" });
      assert.ok(events.some(e => e.type === "runtime_request_resolved" && e.status === "cancelled" && e.decision === "run_ended"));
      assert.equal(tower.db.listPendingRequests({ threadId }).length, 0);
    } finally {
      if (tower.hasActiveRuns()) await handle?.forceKill();
      await handle?.closed;
      await tower.shutdown();
    }
    const reopened = createOrchestrator(config);
    try {
      const items = reopened.db.listTurnItems({ threadId, runId, view: "activity" });
      assert.equal(items.find(i => i.id.endsWith("call-read"))?.output, "persisted tool output");
      assert.deepEqual(JSON.parse(items.find(i => i.id.endsWith("call-json")).output), [{ text: "structured output" }]);
    } finally { await reopened.shutdown(); }
  }));

test("ZCode pending retries settle on cancel and exit, and approvals stay in one run", () =>
  withProjectSandbox("runtime-zcode-stop", async cwd => {
    const file = path.join(cwd, "stop.cjs");
    fs.writeFileSync(file, String.raw`
const send = frame => console.log(JSON.stringify(frame));
const event = (type, payload) => send({ method: "session/event", params: { sessionId: "s", type, payload } });
const ask = id => send({ id, method: "interaction/requestPermission", params: { sessionId: "s", requestId: "key",
  toolName: "Read", options: [{ kind: "allow_once", response: { decision: "allow", scope: "allow_always" } }, { kind: "allow_always" }] } });
let replies = 0;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) {
    require("node:fs").appendFileSync("answers", JSON.stringify(result) + "\n");
    if (++replies === 2) event("turn.completed", { text: "finished" });
    return;
  }
  send({ id, result: { sessionId: "s", session: { mode: params.mode } } });
  if (method !== "session/send") return;
  ask(1); ask(2);
  if (params.content === "exit") setTimeout(() => process.exit(1), 25);
  if (params.content === "terminal") setTimeout(() => event("turn.cancelled", { text: "interrupted" }), 25);
});`);
    const log = path.join(cwd, "answers");
    for (const prompt of ["approve", "cancel", "exit", "terminal"]) {
      fs.writeFileSync(log, "");
      const pending = Promise.withResolvers();
      let cards = 0;
      const handle = runZCodeTurn({ cwd, providerConfig: { command: file }, prompt, nativeSessionId: "s",
        async onPermissionRequest(req) { cards++; pending.resolve(req.requestId); } });
      try {
        const id = await within(pending.promise, 3000, "pending " + prompt);
        assert.equal(await handle.respondQuestion(id, {}), false);
        if (prompt === "approve") assert.equal(await handle.respondPermission(id, "approve_session"), true);
        if (prompt === "cancel") await handle.cancel();
        const result = await within(handle.result, 5000, prompt);
        await handle.closed;
        assert.equal(cards, 1);
        assert.equal(result.status, prompt === "approve" ? "completed" : prompt === "exit" ? "failed" : "interrupted");
        assert.equal(await handle.respondPermission(id, "approve_once"), false);
        if (prompt === "approve" || prompt === "cancel") {
          const replies = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
          assert.deepEqual(replies, Array(2).fill({ decision: prompt === "approve" ? "allow" : "deny" }));
        }
      } finally { await handle.forceKill(); await handle.closed; }
    }
  }));

test("non-boolean and stale replies leave deduplicated pending cards unresolved", () =>
  withProjectSandbox("runtime-stale", async dir => {
    const cwd = project(dir, "repo"), done = Promise.withResolvers(), asked = Promise.withResolvers();
    const tower = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog });
    tower.db.saveSettings({ defaultOrchestrationMode: "complex" });
    let answer;
    tower.engineManager.runTurn = opts => {
      for (const requestId of ["first", "retry"]) opts.onPermissionRequest({ requestId, toolCallId: "same" });
      asked.resolve();
      return { result: done.promise, respondPermission: async () => answer };
    };
    try {
      const task = await tower.delegateTask({ cwd, conversationId: "root", presetKey: "executor_codex", task: "test", wait: false });
      await within(asked.promise, 3000, "permission request emission");
      assert.equal(tower.db.listPendingRequests({}).length, 1);
      for (answer of [false, undefined]) await assert.rejects(tower.respondRuntimeRequest({ requestId: "first" }), { code: "STALE_RUNTIME_REQUEST" });
      answer = true;
      await tower.respondRuntimeRequest({ requestId: "first" });
      done.resolve({ status: "completed" });
      await tower.getTaskStatus({ taskId: task.taskId, waitSeconds: 2 });
    } finally { done.resolve({ status: "interrupted" }); await tower.shutdown(); }
  }));

test("repeated Studio refreshes keep the question controls and escape schema values", () => {
  const oldDocument = globalThis.document, previous = state.pendingRequests;
  const req = normalizeRuntimeRequest({ id: 'q"><img>', kind: "user-input",
    schema: { properties: { 'field"><script>': { title: "<script>", enum: ['"><img>'] } } } });
  let html, writes = 0;
  const banner = { set innerHTML(value) { html = value; writes++; } };
  try {
    globalThis.document = { getElementById: () => banner };
    state.pendingRequests = new Map([[req.id, req]]);
    renderGlobalRequestsBanner();
    renderGlobalRequestsBanner();
    assert.equal(writes, 1);
    assert.doesNotMatch(html, /<script>|<img>/);
    assert.match(html, /&quot;&gt;&lt;img&gt;/);
    assert.notEqual(html.match(/name="([^"]+)"/)[1], renderRuntimeRequestCard(req).match(/name="([^"]+)"/)[1]);
  } finally { globalThis.document = oldDocument; state.pendingRequests = previous; }
});

test("catalog epochs reject late snapshots and preserve a saved empty model list", () =>
  withProjectSandbox("catalog-epoch", async dir => {
    const cwd = project(dir, "repo");
    const tower = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog });
    const events = [];
    tower.subscribe(e => events.push(e));
    try {
      const saved = await tower.saveExtensionProvider({ id: "aider", command: process.execPath, protocol: "cli", models: [], defaultModel: "deleted" });
      assert.equal(saved.provider.defaultModel, "");
      assert.equal(resolveRoleTarget({ target: { provider: "aider" }, customProviders: saved.customProviders }).model, ROUTER_DEFAULT_MODEL);
      const fresh = await tower.getCapabilities({ refresh: true });
      assert.ok(fresh.catalogEpoch > saved.catalogEpoch);
      assert.ok(events.some(e => e.type === "providers_updated" && e.catalogEpoch === fresh.catalogEpoch));
      assert.ok(events.some(e => e.type === "settings_updated" && e.catalogEpoch === saved.catalogEpoch));
      applyProviderSnapshot(fresh);
      const current = state.providers;
      applyProviderSnapshot(saved);
      assert.equal(state.providers, current);
      const absent = () => ({ available: false });
      const catalog = await loadProviderCatalogs({ cwd, customProviders: [{ id: "aider", enabled: true, models: [] },
        { id: "opencode", enabled: true }], codexResolveBinary: absent, kimiResolveBinary: absent, agyResolveBinary: absent });
      assert.deepEqual(catalog.providers.find(p => p.id === "aider").models, []);
      assert.ok(catalog.providers.find(p => p.id === "opencode").models.length);
    } finally { await tower.shutdown(); }
  }));
