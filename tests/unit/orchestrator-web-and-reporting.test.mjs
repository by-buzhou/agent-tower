import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_ROLE_PRESETS, INLINE_PLAIN_REPORT_RULE, MODE_PLAYBOOK_REVISION,
  buildModePlaybook, modeRosterSummary,
} from "../../core/catalog.mjs";
import { startCoreDaemon } from "../../core/daemon.mjs";
import {
  readNativeSwarmSnapshot, resolveConversationRoot, resolveTranscriptPath,
} from "../../core/engines/agy-native.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { PLUGIN_VERSION, STUDIO_PROTOCOL_REVISION, daemonGet } from "../../core/daemon-client.mjs";
import { assemblePlanPrompt, assembleSpecPrompt, readProjectSpecs } from "../../core/spec-context.mjs";
import { ensureStorageIgnoreRules } from "../../core/storage-paths.mjs";
import { git, offlineCatalog, project as initProject } from "../helpers/fixtures.mjs";
import { runsRoot, withProjectSandbox } from "../helpers/sandbox.mjs";
import { within } from "../helpers/process.mjs";

const cases = [];
const domainTest = (name, fn) => cases.push({ name, fn, sequential: /^(小规模看板|Studio 启动|plans )/.test(name) });
let template;
test.before(() => { template = initProject(runsRoot(), `web-template-${process.pid}`); });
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
const normalPath = value => value.replaceAll("\\", "/");
const openTower = (dir, cwd) => createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd,
  catalogLoader: offlineCatalog, recoverStaleState: false });
function seedThread(o, id, workspace, rootConversationId, extra = {}) {
  return o.db.upsertThread({ id, title: id, cwd: workspace, workspace, provider: "codex", status: "completed",
    meta: { rootConversationId, projectRoot: workspace }, ...extra });
}
async function withDaemon(name, action) {
  return withProjectSandbox(name, async dir => {
    const home = project(dir, "home");
    const appDataDir = path.join(dir, "host");
    fs.mkdirSync(appDataDir);
    const daemon = await startCoreDaemon({ dataDir: path.join(dir, "control"), defaultStudioRoot: home, catalogLoader: offlineCatalog });
    const baseUrl = `http://127.0.0.1:${daemon.port}/`;
    const auth = { "X-Daemon-Token": daemon.token };
    daemon.orchestrator.updateHostContext({ appDataDir });
    const rpc = (method, params = {}, headers = auth, route = "/rpc") => fetch(new URL(route, baseUrl), {
      method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(5000),
    });
    const rpcResult = async (method, params) => {
      const response = await rpc(method, params);
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    try { await action({ dir, home, appDataDir, daemon, baseUrl, auth, rpc, rpcResult }); }
    finally { await daemon.shutdown(); }
  });
}

domainTest("三档 Playbook 保留意图前置、内联白话与阵容预算", () => {
  assert.equal(MODE_PLAYBOOK_REVISION, 9);
  const presets = { ...DEFAULT_ROLE_PRESETS,
    executor_extra: { group: "executor", provider: "codex", model: "gpt-test", effort: "high", label: "额外执行", description: "负责迁移" },
    advisor_extra: { group: "advisor", provider: "kimi-code", model: "kimi-code/k3.1-pro", effort: "max", label: "额外军师" },
  };
  const group = name => Object.entries(presets).filter(([, preset]) => preset.group === name).map(([key]) => key);
  const modeProfiles = {
    relay: { executor: { enabledKeys: group("executor"), preferredKey: "executor_claude" } },
    complex: { advisor: { enabledKeys: group("advisor") }, executor: { enabledKeys: group("executor") }, reviewer: { enabledKeys: group("reviewer") } },
  };
  for (const mode of ["direct", "relay", "complex"]) {
    const text = buildModePlaybook({ orchestrationMode: mode, presets, modeProfiles, presetRevision: 7, specEnabled: true });
    assert.match(text, new RegExp(`^<agent_tower_mode mode="${mode}" rev="7">`));
    assert.ok(text.includes(INLINE_PLAIN_REPORT_RULE));
    assert.doesNotMatch(text, /再附一段「白话解读」|双层汇报/);
    assert.ok(Buffer.byteLength(text) <= 1400);
  }
  const relay = buildModePlaybook({ orchestrationMode: "relay", presets, modeProfiles });
  const complex = buildModePlaybook({ orchestrationMode: "complex", presets, modeProfiles });
  assert.match(relay, /executionIntent:"read"/);
  assert.match(relay, /禁军师与评审/);
  assert.match(complex, /agent-tower-council盲评/);
  assert.match(complex, /review_code默认审改一体/);
  for (const key of Object.values(modeProfiles.complex).flatMap(group => group.enabledKeys)) assert.ok(complex.includes(key));
  const summary = modeRosterSummary({ enabledKeys: ["executor_kimi", "executor_codex", "executor_hydrogen", "executor_ghost"], preferredKey: "executor_codex" }, {
    executor_kimi: { provider: "kimi-code", model: "kimi-code/k3.1-pro", effort: "high", label: "Kimi", description: "负责[跨文件]｜联动\n开发" },
    executor_codex: { provider: "codex", model: "gpt-test", label: "Codex" },
    executor_hydrogen: { provider: "antigravity", model: "gemini-4-hydrogen", effort: "high", label: "Hydrogen" },
  }, { preferred: true });
  assert.match(summary, /executor_kimi · kimi-code\/k3\.1-pro\(high\)｜负责 跨文件 联动 开发/);
  assert.match(summary, /★Codex\[executor_codex · codex\/gpt-test\(inherit\)\]/);
  assert.match(summary, /swarm:executor_hydrogen\/gemini-4-hydrogen-high/);
  assert.match(summary, /executor_ghost\[executor_ghost\]/);
  assert.doesNotMatch(summary, /kimi-code\/kimi-code|｜\]|\[\]/);
});

domainTest("Studio 启动 URL 单次兑换、过期失效且不落会话密钥", t => withDaemon("studio-launch", async ({ dir, home, baseUrl, daemon, rpc, rpcResult }) => {
  const workspace = project(dir, "project & # + 中文");
  const root = "Root & # + one";
  const child = seedThread(daemon.orchestrator, "member", workspace, root);
  await rpcResult("setConversationPolicy", { conversationId: root, workspace, orchestrationMode: "complex" });
  const launch = await rpcResult("studioStatus", { conversationId: child.id });
  assert.equal(launch.studioUrl, launch.launchUrl);
  const url = new URL(launch.launchUrl);
  assert.equal(url.searchParams.get("conversationId"), root);
  assert.equal(normalPath(url.searchParams.get("workspace")), normalPath(workspace));
  assert.equal(url.searchParams.has("auth"), false);
  assert.equal((await rpc("studioStatus", {}, {})).status, 403);
  url.pathname = "/index.html";
  url.searchParams.set("auth", "obsolete");
  const get = input => fetch(input, { redirect: "manual", signal: AbortSignal.timeout(3000) });
  const redeemed = await get(url);
  assert.equal(redeemed.status, 302);
  const cookie = redeemed.headers.get("set-cookie");
  assert.match(cookie, /^agent_tower_sid=[a-f0-9]+; HttpOnly; SameSite=Strict; Path=\/$/);
  const redirected = new URL(redeemed.headers.get("location"), baseUrl);
  assert.deepEqual([...redirected.searchParams], [["conversationId", root], ["workspace", url.searchParams.get("workspace")]]);
  assert.equal((await get(url)).status, 401);
  assert.equal((await fetch(redirected, { headers: { Cookie: cookie.split(";")[0] } })).status, 200);
  const webChange = await rpc("setConversationPolicy", { conversationId: "browser-only", workspace, orchestrationMode: "relay" },
    { Cookie: cookie.split(";")[0] }, "/api/rpc");
  assert.equal((await webChange.json()).ok, true);
  assert.equal((await rpcResult("getBootstrap")).suggestedConversationId, root);
  assert.equal(fs.readFileSync(path.join(daemon.dataDir, "daemon-lease.json"), "utf8").includes(cookie.split(/[=;]/)[1]), false);
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  try {
    const expiring = await rpcResult("studioStatus", { workspace: home });
    clock.mock.mockImplementation(() => now + 300_000);
    assert.equal((await get(expiring.launchUrl)).status, 401);
  } finally { clock.mock.restore(); }
}));

domainTest("Bootstrap 未绑定视图清空敏感数据，并发策略仅一个 CAS 胜出", () => withDaemon("bootstrap-scope", async ({ dir, home, daemon }) => {
  const other = project(dir, "other");
  write(other, ".agent-tower/spec/02-coding/workspace.md", "# Bound rules\n");
  const o = daemon.orchestrator;
  seedThread(o, "member", home, "root-a");
  o.db.upsertRuntimeRequest({ id: "request", threadId: "member", title: "Bound only" });
  const updates = await Promise.allSettled(["complex", "relay"].map(orchestrationMode =>
    o.setConversationPolicy({ conversationId: "root-b", workspace: other, orchestrationMode, expectedPolicyRevision: 0 })));
  assert.equal(updates.filter(update => update.status === "fulfilled").length, 1);
  assert.equal(updates.find(update => update.status === "rejected").reason.code, "POLICY_REVISION_CONFLICT");
  const unbound = await o.getBootstrap();
  assert.equal(unbound.bindingRequired, true);
  for (const field of ["threads", "boardMessages", "collaborationEdges", "pendingRequests", "worktrees", "activeRuns"]) assert.deepEqual(unbound[field], []);
  assert.equal(unbound.suggestedConversationId, "root-b");
  const bound = await o.getBootstrap({ conversationId: "ROOT-B" });
  assert.equal(bound.bindingRequired, false);
  assert.equal(normalPath(bound.workspace), normalPath(other));
  assert.deepEqual(bound.projectSpecs.map(spec => spec.key), ["coding/workspace"]);
  assert.deepEqual((await o.getBootstrap({ conversationId: "root-a", workspace: home })).pendingRequests.map(request => request.id), ["request"]);
}));

domainTest("SSE 首帧、实时与回放都按会话和项目隔离", () => withDaemon("sse-scope", async ({ home, appDataDir, baseUrl, auth, daemon, rpcResult }) => {
  const o = daemon.orchestrator;
  const first = "root-a", second = "root-b";
  seedThread(o, "member-a", home, first);
  seedThread(o, "member-b", home, second);
  await rpcResult("setConversationPolicy", { conversationId: first, workspace: home, orchestrationMode: "complex" });
  await rpcResult("setConversationPolicy", { conversationId: second, workspace: home, orchestrationMode: "relay" });
  const sinceSeq = o.db.getLatestSeq();
  const openStream = async conversationId => {
    const abort = new AbortController();
    const url = new URL("/api/stream", baseUrl);
    url.search = new URLSearchParams({ conversationId, appDataDir, sinceSeq }).toString();
    const response = await fetch(url, { headers: auth, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) });
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    const frames = [];
    return { frames, close: () => abort.abort(), async until(predicate) {
      while (true) {
        const end = buffer.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = JSON.parse(frame.slice("event: orch\ndata: ".length));
          frames.push(event);
          if (predicate(event)) return event;
        } else {
          const { done, value } = await reader.read();
          assert.equal(done, false);
          buffer += value;
        }
      }
    } };
  };
  const a = await openStream(first), b = await openStream(second);
  try {
    for (const [stream, root] of [[a, first], [b, second]]) {
      const initial = await stream.until(event => Array.isArray(event.events));
      assert.equal(initial.rootConversationId, root);
      assert.equal(initial.latestSeq, sinceSeq);
      assert.deepEqual(initial.events, []);
    }
    await rpcResult("setConversationPolicy", { conversationId: first, orchestrationMode: "relay" });
    await a.until(event => event.type === "conversation_policy_updated");
    await rpcResult("setConversationPolicy", { conversationId: second, orchestrationMode: "direct" });
    await b.until(event => event.type === "conversation_policy_updated");
    assert.ok(!a.frames.some(event => event.rootConversationId === second));
    assert.ok(!b.frames.some(event => event.rootConversationId === first));
    const replay = await openStream(first);
    try {
      const initial = await replay.until(event => Array.isArray(event.events));
      assert.ok(initial.latestSeq > sinceSeq);
      assert.ok(initial.events.every(event => !o.matchesEventConversation(event, second)));
    } finally { replay.close(); }
  } finally { a.close(); b.close(); }
}));

domainTest("plans 仅接受相对规划路径，确认投递后去重且不污染用户原文", () => withProjectSandbox("plans-delivery", async dir => {
  const cwd = project(dir, "repo");
  const rel = ".agent-tower/plans/task.md";
  const plan = write(cwd, rel, "# 定稿\n\n- [ ] 落地 plans 直投\n");
  write(cwd, ".agent-tower/plans/INDEX.md", "# 规划索引\n");
  ensureStorageIgnoreRules(cwd);
  assert.equal(git(cwd, "check-ignore", "--", rel), rel);
  assert.match(assemblePlanPrompt({ cwd, planPath: rel, role: "review" }).prompt, /Checklist/);
  for (const bad of ["../outside.md", ".agent-tower/spec/INDEX.md", plan]) assert.throws(() => assemblePlanPrompt({ cwd, planPath: bad }), { code: "PLAN_PATH_REJECTED" });
  const o = openTower(dir, cwd);
  const prompts = [];
  const firstPrompt = Promise.withResolvers();
  try {
    o.db.saveSettings({ defaultProjectEnabled: true, defaultOrchestrationMode: "complex" });
    await o.setConversationPolicy({ conversationId: "plans-root", workspace: cwd, orchestrationMode: "complex" });
    o.engineManager.runTurn = options => {
      prompts.push(String(options.prompt));
      firstPrompt.resolve();
      options.onEvent({ type: "session_bound", nativeSessionId: "native", resumed: Boolean(options.nativeSessionId) });
      return { result: Promise.resolve({ status: "completed", assistantText: "done", nativeSessionId: "native" }) };
    };
    const delegated = await o.delegateTask({ conversationId: "plans-root", cwd, workspace: cwd, presetKey: "executor_codex", task: "按图施工", planPath: rel, mode: "wait", persistSession: true });
    assert.ok(delegated.runId, JSON.stringify(delegated));
    await firstPrompt.promise;
    assert.match(prompts[0], /<agent_tower_plan path="\.agent-tower\/plans\/task\.md">/);
    assert.equal(o.db.getRun(delegated.runId).prompt, "按图施工");
    assert.equal(o.db.listTurnItems({ threadId: delegated.threadId, runId: delegated.runId }).find(item => item.type === "user_message").text, "按图施工");
    await o.sendToThread({ threadId: delegated.threadId, message: "继续", planPath: rel, wait: true });
    assert.doesNotMatch(prompts[1], /agent_tower_plan/);
    let finishTiming, emitTiming;
    const timingResult = new Promise(resolve => { finishTiming = resolve; });
    o.engineManager.runTurn = options => {
      emitTiming = options.onEvent;
      options.onEvent({ type: "session_bound", nativeSessionId: "live", warmHit: true, initHandshakeMs: 35 });
      return { result: timingResult };
    };
    const started = await o.delegateTask({ conversationId: "plans-root", cwd, workspace: cwd, presetKey: "executor_codex", task: "timing", mode: "async" });
    const mid = o.db.getRun(started.runId).meta.timings;
    assert.deepEqual([mid.warmHit, mid.initHandshakeMs, mid.firstTextMs], [1, 35, null]);
    finishTiming({ status: "completed", assistantText: "done", nativeSessionId: "live" });
    await o.getTaskStatus({ taskId: started.taskId, wait: true, timeoutMs: 3000 });
    assert.equal(o.db.getRun(started.runId).meta.timings.firstTextMs, null);
    emitTiming({ type: "engine_teardown", teardownMs: 321 });
    assert.equal(o.db.getRun(started.runId).meta.timings.teardownMs, 321);
    assert.equal(o.db.getRun(started.runId).meta.timings.initHandshakeMs, 35);
    const bytes = fs.readFileSync(plan);
    await o.cleanRuntimeCache({ workspace: cwd });
    assert.ok(fs.readFileSync(plan).equals(bytes));
  } finally { await o.shutdown(); }
}));

domainTest("小规模看板仍走 GROUP BY 聚合，热轮询不重读终态 turn_items", t => withProjectSandbox("board-aggregate", async dir => {
  const cwd = project(dir, "repo");
  const o = openTower(dir, cwd);
  try {
    await o.setConversationPolicy({ conversationId: "root", workspace: cwd, orchestrationMode: "relay" });
    for (let i = 0; i < 3; i++) {
      const id = `thread-${i}`, runId = `run-${i}`;
      o.db.upsertThread({ id, workspace: cwd, rootConversationId: "root", provider: "codex", status: "completed" });
      o.db.upsertRun({ id: runId, threadId: id, status: "completed", prompt: `任务 ${i}`, assistantText: i ? `回复 ${i}` : "" });
      for (let j = 0; j < 4; j++) o.db.upsertTurnItem({ id: `${id}-${j}`, threadId: id, runId, type: "tool_call", status: j ? "completed" : "failed", output: "x".repeat(128) });
      o.db.upsertTurnItem({ id: `${id}-think`, threadId: id, runId, type: "reasoning", durationMs: 1250 });
      o.db.upsertTurnItem({ id: `${id}-reply`, threadId: id, runId, type: "assistant_message", text: `轨迹 ${i}` });
    }
    const sql = [];
    const prepare = DatabaseSync.prototype.prepare;
    t.mock.method(DatabaseSync.prototype, "prepare", function (query) { sql.push(query); return prepare.call(this, query); });
    const listTurnItems = t.mock.method(o.db, "listTurnItems");
    try {
      const params = { conversationId: "root", workspace: cwd };
      const first = await o.getBootstrap(params);
      assert.equal(first.threads.length, 3);
      const report = first.boardMessages.find(message => message.text === "轨迹 0");
      assert.deepEqual([report.toolCount, report.failedToolCount, report.reasoningSummary], [4, 1, "思考 1.3s"]);
      assert.ok(sql.some(query => /group by run_id/i.test(query)));
      sql.length = 0;
      const again = await o.getBootstrap(params);
      assert.deepEqual(again.boardMessages, first.boardMessages);
      assert.ok(sql.every(query => !/from turn_items/i.test(query)));
      const events = await o.getEvents({ ...params, sinceSeq: again.latestSeq });
      assert.deepEqual(events.boardMessages, first.boardMessages);
      assert.equal(listTurnItems.mock.callCount(), 0);
    } finally { t.mock.restoreAll(); }
  } finally { await o.shutdown(); }
}));

domainTest("256KiB 级转录跨块识别父子关系，损坏父证据严格阻断且查询不串仓", () => withProjectSandbox("transcript-isolation", async dir => {
  const workspace = project(dir, "workspace"), otherWorkspace = project(dir, "other");
  const appDataDir = path.join(dir, "host");
  fs.mkdirSync(appDataDir, { recursive: true });
  const parent = "parent", child = "child", other = "other";
  const file = resolveTranscriptPath(parent, appDataDir);
  const lines = [
    JSON.stringify({ type: "PLANNER_RESPONSE", content: "x".repeat(256 * 1024) }),
    JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent" }] }),
    JSON.stringify({ type: "GENERIC", content: `spawned ${child}` }),
  ];
  write(appDataDir, path.relative(appDataDir, file), lines.join("\n") + "\n");
  write(appDataDir, path.relative(appDataDir, resolveTranscriptPath(other, appDataDir)), JSON.stringify({ type: "USER_INPUT", content: "other" }) + "\n");
  assert.ok(fs.statSync(file).size > 256 * 1024);
  assert.equal(resolveConversationRoot(child, appDataDir), parent);
  assert.equal(resolveConversationRoot(other, appDataDir), other);
  const o = openTower(dir, workspace);
  o.updateHostContext({ appDataDir });
  try {
    await o.setConversationPolicy({ conversationId: other, workspace: otherWorkspace, orchestrationMode: "relay", defaultOrchestrationMode: "relay" });
    await o.setConversationPolicy({ conversationId: "workspace-root", workspace, orchestrationMode: "relay" });
    assert.equal(o.getConversationPolicy({ conversationId: other, workspace: otherWorkspace, appDataDir, hostToolName: "swarm" }).hostToolAllowed, true);
    fs.mkdirSync(resolveTranscriptPath("broken-parent", appDataDir), { recursive: true });
    assert.equal(resolveConversationRoot(child, appDataDir), null);
    assert.equal(resolveConversationRoot(child, appDataDir, { strictIncomplete: false }), parent);
    assert.equal(o.getConversationPolicy({ conversationId: "unknown", workspace, appDataDir, hostToolName: "invoke_subagent" }).hostToolAllowed, false);
    o.db.upsertThread({ id: "old", rootConversationId: "old", workspace, status: "completed" });
    const scoped = await o.getBootstrap({ conversationId: "unknown", workspace, appDataDir });
    assert.deepEqual(scoped.threads, []);
    assert.ok((await o.listThreads()).threads.some(thread => thread.id === "old"));
  } finally { await o.shutdown(); }
}));

domainTest("转录尾块决定待命状态，标题缓存按文件失效", () => withProjectSandbox("transcript-tail", dir => {
  const appDataDir = path.join(dir, "host"), root = "root", worker = "worker";
  fs.mkdirSync(appDataDir, { recursive: true });
  write(appDataDir, `brain/${root}/.system_generated/swarm/members.json`, JSON.stringify({ title: "协作标题", members: { worker: { conversation_id: worker, wake_mode: "mentions" } } }));
  const file = write(appDataDir, `brain/${worker}/.system_generated/logs/transcript.jsonl`, [
    JSON.stringify({ type: "USER_INPUT", content: "头标题" }),
    JSON.stringify({ type: "GENERIC", content: "x".repeat(256 * 1024) }),
    JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "swarm_wait" }] }),
    JSON.stringify({ type: "GENERIC", status: "DONE", content: "y".repeat(4096) }),
  ].join("\n") + "\n");
  assert.equal(readNativeSwarmSnapshot({ conversationId: root, appDataDir }).members[0].state, "waiting");
  fs.appendFileSync(file, JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "read_file" }] }) + "\n");
  assert.equal(readNativeSwarmSnapshot({ conversationId: root, appDataDir }).members[0].state, "working");
}));

domainTest("relay 规范预算保留强命中并仅在 targetPaths 命中时附 120B 演进指针", () => withProjectSandbox("relay-budget", dir => {
  const cwd = project(dir, "repo");
  write(cwd, ".agent-tower/docs/evolution/INDEX.md", "| Version | Keywords | Archive |\n| --- | --- | --- |\n| v1 | engine | [ADR](./v1.md) |");
  write(cwd, ".agent-tower/spec/02-coding/required.md", "---\nid: required\nrequired: true\nroles: [executor]\nscopes: [src/core/**]\ntags: [engine]\n---\nCORE_RULE\n");
  write(cwd, ".agent-tower/spec/02-coding/optional.md", "---\nid: optional\nrequired: false\nroles: [executor]\nscopes: [src/core/**]\ntags: [engine]\nsummary: optional summary\n---\n" + "OPTIONAL_".repeat(600));
  const options = { inventory: readProjectSpecs(cwd), cwd, repoRoot: cwd, role: "executor", rawPrompt: "engine", dynamicPrompt: "engine",
    selection: { targetPaths: ["src/core/engine.mjs"] }, transport: "stdin", orchestrationMode: "relay" };
  const result = assembleSpecPrompt(options).full;
  assert.equal(result.meta.budgetMode, "relay_slim");
  assert.equal(result.meta.items.find(item => item.id === "required").tier, "inline");
  assert.equal(result.meta.items.find(item => item.id === "optional").tier, "summary");
  const pointers = result.prompt.split("\n").filter(line => line.startsWith("|"));
  assert.equal(pointers.length, 1);
  assert.ok(Buffer.byteLength(pointers[0]) + 1 <= 120);
  const readOnly = assembleSpecPrompt({ ...options, selection: { readPaths: ["src/core/engine.mjs"] } }).full;
  assert.doesNotMatch(readOnly.prompt, /\[EVOLUTION MATCHES\]/);
}));

domainTest("getEvents 的 threadDigest.currentRun 瘦身省略大字段且完整快照保留 prompt", () => withProjectSandbox("digest-slim-run", async dir => {
  const cwd = project(dir, "repo");
  const o = openTower(dir, cwd);
  const bigPrompt = "需求正文".repeat(8000);
  try {
    await o.setConversationPolicy({ conversationId: "root", workspace: cwd, orchestrationMode: "relay" });
    o.db.upsertThread({ id: "thr-slim", workspace: cwd, rootConversationId: "root", provider: "codex", status: "running", activeRunId: "run-slim" });
    o.db.upsertRun({
      id: "run-slim", threadId: "thr-slim", status: "running", provider: "codex", prompt: bigPrompt,
      meta: { title: "瘦身标题", taskId: "task-slim", inputIntent: "delegate", timings: { totalMs: 4321 }, usageReported: true, bigBlob: "m".repeat(20_000) },
    });
    o.db.upsertThread({ id: "thr-norun", workspace: cwd, rootConversationId: "root", provider: "codex", status: "completed" });

    const boot = await o.getBootstrap({ conversationId: "root", workspace: cwd });
    assert.equal(boot.threads.find(t => t.id === "thr-slim").currentRun.prompt, bigPrompt);
    const full = await o.readThread({ threadId: "thr-slim" });
    assert.equal(full.thread.currentRun.prompt, bigPrompt);

    const origRollups = o.db.summarizeThreadRunRollups;
    o.db.summarizeThreadRunRollups = (threads) => {
      const map = origRollups(threads);
      for (const r of map.values()) {
        if (r?.currentRun) Object.assign(r.currentRun, {
          assistantText: "A".repeat(30_000), reasoningText: "R".repeat(30_000), meta: { blob: "B".repeat(30_000) },
        });
      }
      return map;
    };
    try {
      const ev = await o.getEvents({ conversationId: "root", workspace: cwd, sinceSeq: 0 });
      const digest = ev.threadDigest.find(d => d.id === "thr-slim");
      assert.ok(digest?.currentRun);
      for (const key of ["prompt", "assistantText", "reasoningText", "meta"]) assert.equal(key in digest.currentRun, false, key);
      assert.deepEqual(Object.keys(digest.currentRun).sort(), [
        "id", "status", "title", "taskId", "inputIntent", "usage", "usageReported",
        "timings", "preparationStage", "checkpoint", "startedAt", "completedAt", "createdAt",
        "updatedAt", "durationMs", "provider", "model", "effort", "error", "stopReason",
      ].sort());
      assert.equal(digest.currentRun.id, "run-slim");
      assert.equal(digest.currentRun.status, "running");
      assert.equal(digest.currentRun.title, "瘦身标题");
      assert.equal(digest.currentRun.taskId, "task-slim");
      assert.equal(digest.currentRun.timings.totalMs, 4321);
      assert.equal(digest.currentRun.provider, "codex");
      assert.ok(digest.currentRun.usage && typeof digest.currentRun.usage === "object");
      assert.equal(ev.threadDigest.find(d => d.id === "thr-norun").currentRun, null);
    } finally { o.db.summarizeThreadRunRollups = origRollups; }
  } finally { await o.shutdown(); }
}));

domainTest("Sidecar 六个延迟 end 的请求各自传递断连，互不取消", async () => {
  // SDK 只传 data 给 handler。先等服务端收到 headers 再写尾包，确保 end 跨越 HTTP 解析回调。
  const fixture = "data:text/javascript," + encodeURIComponent(`
    import http from "node:http";
    export const routes = new Map(), signals = [], started = Promise.withResolvers();
    export const server = http.createServer((req, res) => {
      req.on("end", async () => {
        try { await routes.get(req.url)({}); res.end("ok"); } catch { res.end("closed"); }
      });
      req.resume();
    });
    export class SidecarApp {
      config = {};
      page() {}
      api(path, handler) { routes.set(path, handler); }
      run() { return server; }
    }
    export class Response {}
    export const CLIENT_STARTED_AT = Date.now(), PLUGIN_VERSION = "test";
    export const createSidecarRequestMonitor = () => ({ observe() {} }), resolveHostAppDataDir = () => "";
    export const ensureDaemon = async () => {}, daemonRpc = async () => {}, openDaemonStream = async () => {}, peekDaemonHealth = async () => {};
    export async function daemonGet(path, { signal }) {
      signals.push(signal);
      if (signals.length === 6) started.resolve();
      if (signal) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      return {};
    }`);
  const { server, signals, started } = await import(fixture);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "sidecar_sdk" || specifier === "../../core/daemon-client.mjs") return { url: fixture, shortCircuit: true };
      return next(specifier, context);
    },
  });
  try { await import("../../sidecars/studio/main.mjs"); } finally { hook.deregister(); }
  const clients = [];
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    for (let i = 0; i < 6; i++) {
      const headers = Promise.withResolvers();
      server.once("request", headers.resolve);
      const client = http.request({ host: "127.0.0.1", port: server.address().port, agent: false,
        path: i % 2 ? "/api/bootstrap" : "/api/events", headers: { "Content-Length": 1 } });
      clients.push(client);
      client.on("error", () => {});
      client.flushHeaders();
      await within(headers.promise, 2000, "request headers");
      client.end("x");
    }
    await within(started.promise, 2000, "six daemon reads");
    assert.equal(new Set(signals).size, 6);
    const aborted = signals.map(signal => new Promise(resolve => signal.addEventListener("abort", resolve, { once: true })));
    clients[0].destroy();
    await within(Promise.race(aborted), 2000, "first disconnect");
    assert.equal(signals.filter(s => s.aborted).length, 1);
    for (const client of clients) client.destroy();
    await within(Promise.all(aborted), 2000, "all disconnects");
  } finally {
    for (const client of clients) client.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

domainTest("daemonGet 透传 signal 立即取消不重试，ETIMEDOUT 不重试而断连重试一次", () => withProjectSandbox("daemon-get-cancel", async dir => {
  const dataDir = path.join(dir, "control");
  fs.mkdirSync(dataDir, { recursive: true });
  const startedAt = 1_700_000_000_000;
  const hits = { abort: 0, timeout: 0, flaky: 0 };
  const probing = Promise.withResolvers();
  const healthy = Promise.withResolvers();
  let notifyAbortHit, notifyServerClosed;
  const abortHit = new Promise(r => { notifyAbortHit = r; });
  const serverClosed = new Promise(r => { notifyServerClosed = r; });
  const server = http.createServer((req, res) => {
    const pathname = String(req.url || "").split("?", 1)[0];
    if (pathname === "/healthz") {
      probing.resolve();
      healthy.promise.then(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, version: PLUGIN_VERSION, pid: process.pid, startedAt, studioProtocolRevision: STUDIO_PROTOCOL_REVISION }));
      });
      return;
    }
    if (pathname === "/slow-abort") {
      hits.abort++;
      res.once("close", () => notifyServerClosed());
      notifyAbortHit();
      return;
    }
    if (pathname === "/slow-timeout") {
      hits.timeout++;
      return;
    }
    if (pathname === "/flaky") {
      hits.flaky++;
      if (hits.flaky === 1) { req.socket.destroy(); return; }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: { pong: true } }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  fs.writeFileSync(path.join(dataDir, "daemon-lease.json"), JSON.stringify({
    host: "127.0.0.1", port: server.address().port, pid: process.pid, startedAt, token: "fixture-token",
  }));
  try {
    const cold = new AbortController();
    const cancelled = assert.rejects(daemonGet("/slow-abort", { dataDir, signal: cold.signal }), { name: "AbortError" });
    await within(probing.promise, 3000, "health probe");
    cold.abort();
    try { await within(cancelled, 500, "abort during shared health probe"); }
    finally { healthy.resolve(); await cancelled; }
    assert.equal(hits.abort, 0);
    const ac = new AbortController();
    const aborted = assert.rejects(
      daemonGet("/slow-abort", { dataDir, timeoutMs: 10_000, signal: ac.signal }),
      err => err?.name === "AbortError" || err?.code === "ABORT_ERR",
    );
    await within(abortHit, 3000, "daemon abort request");
    const abortStart = Date.now();
    ac.abort();
    await aborted;
    assert.ok(Date.now() - abortStart < 2000, "signal 中止必须立即拒绝");
    await Promise.race([
      serverClosed,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error("中止后服务端 socket 未及时关闭")), 2000);
        timer.unref?.();
      }),
    ]);
    assert.equal(hits.abort, 1, "中止后不得重试");

    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(daemonGet("/slow-abort", { dataDir, timeoutMs: 2000, signal: preAborted.signal }),
      err => err?.name === "AbortError" || err?.code === "ABORT_ERR");
    assert.equal(hits.abort, 1, "预先中止的 signal 不应发出请求");

    const timeoutStart = Date.now();
    await assert.rejects(daemonGet("/slow-timeout", { dataDir, timeoutMs: 120 }), err => err?.code === "ETIMEDOUT");
    assert.equal(hits.timeout, 1, "ETIMEDOUT 不得二次重试叠成双倍超时");
    assert.ok(Date.now() - timeoutStart < 2500);

    const flaky = await daemonGet("/flaky", { dataDir, timeoutMs: 2000 });
    assert.deepEqual(flaky, { pong: true });
    assert.equal(hits.flaky, 2, "ECONNRESET 断连仍应重试一次并成功");
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}));

test("Web 与汇报领域契约", async t => {
  for (const { name, fn } of cases) await t.test(name, fn);
});
