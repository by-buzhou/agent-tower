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
import { execFile, execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { PLUGIN_VERSION, STUDIO_PROTOCOL_REVISION, daemonGet, openDaemonStream, resolveSharedDataDir } from "../../core/daemon-client.mjs";
import { assemblePlanPrompt, assembleSpecPrompt, readProjectSpecs } from "../../core/spec-context.mjs";
import { ensureStorageIgnoreRules } from "../../core/storage-paths.mjs";
import { BATCH_REPORT_BUDGET, buildWaitCommand, parseWaitArgs, waitForTasks } from "../../core/wait-tasks.mjs";
import { git, offlineCatalog, project as initProject } from "../helpers/fixtures.mjs";
import { repoRoot, runsRoot, withProjectSandbox } from "../helpers/sandbox.mjs";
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
  assert.equal(MODE_PLAYBOOK_REVISION, 11);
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
    const background = buildModePlaybook({ orchestrationMode: mode, presets, modeProfiles, presetRevision: 7, specEnabled: true, backgroundExternalWait: true });
    assert.ok(Buffer.byteLength(background) <= 1400, `${mode}: ${Buffer.byteLength(background)}`);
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
  const openStream = async (conversationId, liveOnly = false) => {
    const abort = new AbortController();
    const url = new URL("/api/stream", baseUrl);
    url.search = new URLSearchParams({ conversationId, appDataDir, sinceSeq }).toString();
    if (liveOnly) url.searchParams.set("liveOnly", "1");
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
    const live = await openStream(first, true);
    try {
      await live.until(event => event.type === "connected");
      const before = o.db.getLatestSeq();
      await rpcResult("setConversationPolicy", { conversationId: first, orchestrationMode: "complex" });
      const event = await live.until(event => event.type === "conversation_policy_updated");
      assert.ok(event.seq > before);
      assert.ok(!live.frames.some(frame => Array.isArray(frame.events)));
    } finally { live.close(); }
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

async function withMockWaitDaemon(dir, handler, run) {
  const dataDir = path.join(dir, "wait-lease-control");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const startedAt = Date.now();
  const token = `mock-lease-token-${process.pid}-${startedAt}`;
  const calls = [];
  const clients = new Set();
  let openedStreams = 0;
  let closedStreams = 0;

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;
    if (req.method === "GET" && pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, pid: process.pid, startedAt, version: PLUGIN_VERSION, studioProtocolRevision: STUDIO_PROTOCOL_REVISION }));
      return;
    }
    if (req.method === "GET" && pathname === "/api/stream") {
      openedStreams++;
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" });
      res.write(`event: orch\ndata: ${JSON.stringify({ type: "connected" })}\n\n`);
      clients.add(res);
      res.on("close", () => { clients.delete(res); closedStreams++; });
      return;
    }
    if (req.method === "POST" && pathname === "/rpc") {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        calls.push({ method: body.method, params: body.params });
        try {
          const result = await handler(body.method, body.params || {});
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, result }));
        } catch (err) {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: err?.code || "RPC_ERROR", error: err?.message || String(err) }));
        }
      } catch {
        try { res.destroy(); } catch {}
      }
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "route not found" }));
  });
  server.on("clientError", (_err, socket) => { try { socket.destroy(); } catch {} });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = server.address().port;
  fs.writeFileSync(path.join(dataDir, "daemon-lease.json"), JSON.stringify({
    port, pid: process.pid, startedAt, token, studioUrl: `http://127.0.0.1:${port}/`,
  }), { mode: 0o600 });

  const pushSse = obj => {
    const frame = `event: orch\ndata: ${JSON.stringify(obj)}\n\n`;
    for (const client of clients) client.write(frame);
  };
  try {
    await run({ dataDir, calls, pushSse, stats: () => ({ openedStreams, closedStreams, clients: clients.size }) });
  } finally {
    for (const client of clients) { try { client.end(); client.destroy(); } catch {} }
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}

async function waitUntil(cond, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise(r => setTimeout(r, 10));
  }
}

function runWaitCli(args, env = {}) {
  return new Promise(resolve => {
    execFile(process.execPath, [path.join(repoRoot, "core", "wait-tasks.mjs"), ...args], {
      timeout: 10000, killSignal: "SIGKILL", windowsHide: true,
      env: { ...process.env, ...env },
    }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

domainTest("wait-tasks 参数解析、跨平台引号转义与非法 ID 过滤", async () => {
  const defaults = parseWaitArgs(["task_1", "task_1"]);
  assert.deepEqual([defaults.taskIds, defaults.timeoutMs, defaults.pollMs, defaults.any, defaults.ignoreWarnings],
    [["task_1"], 3600000, 15000, false, false]);
  const clamped = parseWaitArgs(["--timeout-ms=50", "--poll-ms", "999999", "--any", "--ignore-warnings", "task-a", "task:b.2"]);
  assert.deepEqual(clamped.taskIds, ["task-a", "task:b.2"]);
  assert.equal(clamped.timeoutMs, 200);
  assert.equal(clamped.pollMs, 60000);
  assert.equal(clamped.any, true);
  assert.equal(clamped.ignoreWarnings, true);
  for (const bad of [[], [""], ["   "], ["--timeout-ms"], ["--timeout-ms", "abc", "t1"], ["--bogus", "t1"], ["bad id"],
    ["--data-dir", "--any", "t1"], ["--poll-ms=", "t1"], ["--timeout-ms", " ", "t1"], ["-"]]) {
    assert.throws(() => parseWaitArgs(bad), { code: "INVALID_WAIT_ARGS" });
  }

  const scriptPath = path.join(repoRoot, "my tools", "wait-tasks.mjs");
  const dataDir = path.join(repoRoot, "sandbox dir", "control");
  const cmd = buildWaitCommand(["ok1", "--any", "--ignore-warnings", "bad id", "bad;id", "", null, "ok:2", "ok1"], { scriptPath, dataDir, timeoutMs: 5000 });
  assert.equal(cmd, `node "${normalPath(scriptPath)}" --timeout-ms 5000 --data-dir "${normalPath(dataDir)}" ok1 ok:2`);
  assert.ok(cmd.endsWith(" ok1 ok:2") && !cmd.includes("bad"));
  const sharedDir = resolveSharedDataDir({});
  const onlineCmd = buildWaitCommand(["task_z"], { scriptPath: "/opt/agent tower/core/wait-tasks.mjs", dataDir: sharedDir });
  assert.equal(onlineCmd, 'node "/opt/agent tower/core/wait-tasks.mjs" task_z');
  assert.equal(buildWaitCommand(["bad id!"], { scriptPath }), "");
  const special = process.platform === "win32"
    ? "C:/a b/O'Brien/$(1+1)/`file&name.mjs"
    : "/a b/O'Brien/$(echo x)/`echo y`/a\\b\"&.mjs";
  const probe = buildWaitCommand(["ok:2", "--any"], { scriptPath: special })
    .replace(/^node /, 'node -p "JSON.stringify(process.argv.slice(1))" -- ');
  const [shell, args] = process.platform === "win32" ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command"]] : ["/bin/sh", ["-c"]];
  const output = execFileSync(shell, [...args, probe], { encoding: "utf8", windowsHide: true, timeout: 15000 });
  assert.deepEqual(JSON.parse(output), [special, "ok:2"]);

  for (const args of [[], ["t1", ""], ["--bad", "t1"]]) {
    const r = await runWaitCli(args);
    assert.equal(r.code, 2);
    assert.equal(r.stdout, "");
    assert.equal(JSON.parse(r.stderr).ok, false);
  }
});

domainTest("wait-tasks 取消和截止时间能打断终报读取，关闭流且不并发补查", async () => {
  for (const abort of [true, false]) {
    const ac = new AbortController();
    const report = Promise.withResolvers();
    let calls = 0, closed = 0;
    const result = waitForTasks({ taskIds: ["t"], timeoutMs: 200, pollMs: 60000, signal: ac.signal,
      openStream: async () => ({ close() { closed++; } }),
      rpc: async (_, { includeReport }, { signal }) => {
        calls++;
        if (!includeReport) return { status: "completed" };
        report.resolve(signal);
        return new Promise(() => {});
      } });
    const signal = await report.promise;
    if (abort) ac.abort();
    assert.equal((await within(result, 1200, "终报读取")).reason, abort ? "aborted" : "timeout");
    assert.equal(signal.aborted, true);
    assert.equal(closed, 1);
    assert.equal(calls, 2);
  }
});

domainTest("wait-tasks SSE 句柄返回前断线、连续失败退避、旧连接失效和清理", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const handles = [];
  const ac = new AbortController();
  let polls = 0;
  const pending = waitForTasks({
    taskIds: ["t"], signal: ac.signal, timeoutMs: 60000, pollMs: 60000,
    rpc: async () => { polls++; return { status: "running", threadId: "thr" }; },
    openStream: async options => {
      const handle = { ...options, closes: 0, close() { this.closes++; this.onError(); } };
      handles.push(handle);
      if (handles.length === 1) options.onError();
      return handle;
    },
  });
  try {
    await flush();
    assert.equal(handles[0].closes, 1);
    for (const delay of [1000, 2000, 5000]) {
      const count = handles.length;
      const old = handles.at(-1);
      old.onError();
      t.mock.timers.tick(delay - 1);
      await flush();
      assert.equal(handles.length, count);
      t.mock.timers.tick(1);
      await flush();
      assert.equal(handles.length, count + 1);
      old.onData({ type: "run_completed" });
      assert.equal(old.closes, 1);
    }
    handles.at(-1).onData({ type: "thread_updated", threadId: "other" });
    t.mock.timers.tick(500);
    await flush();
    assert.equal(polls, 1);
    handles.at(-1).onData({ type: "connected" });
    t.mock.timers.tick(500);
    await flush();
    assert.equal(polls, 2);
  } finally {
    ac.abort();
    await pending;
  }
  assert.ok(handles.every(h => h.closes === 1 && h.signal.aborted && h.liveOnly));
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(handles.length, 4);
  assert.equal(polls, 2);
});

domainTest("wait-tasks 单项持续失败不能被同批成功覆盖，RPC 错误不能误报超时或空终报", async () => {
  const base = { taskIds: ["a", "b"], timeoutMs: 500, pollMs: 60000, retryMs: 10, maxDaemonFailures: 2,
    openStream: async () => ({ close() {} }) };
  const down = await waitForTasks({ ...base, rpc: async (_, { taskId }) => {
    if (taskId === "b") throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    return { status: "running" };
  } });
  assert.equal(down.reason, "daemon_unreachable");
  assert.equal(down.ok, false);
  for (const failReport of [false, true]) {
    const failed = await waitForTasks({ ...base, rpc: async (_, { includeReport }) => {
      if (includeReport === failReport) throw Object.assign(new Error("method not found"), { code: "METHOD_NOT_FOUND" });
      return { status: "completed" };
    } });
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, "rpc_error");
    assert.ok(failed.tasks.every(t => !("finalReport" in t)));
  }
});

domainTest("wait-tasks 告警与结算同批出现仍保留待处理 ID，终报二次裁剪可续读", async () => {
  const byId = {
    input: { status: "waiting_input" }, ceiling: { status: "running", pulse: { ceilingWarned: true } },
    done: { status: "completed" }, other: { status: "completed" }, third: { status: "completed" },
  };
  const res = await waitForTasks({ taskIds: Object.keys(byId), any: true, openStream: async () => ({ close() {} }),
    rpc: async (_, { taskId, includeReport }) => ({ ...byId[taskId], ...(includeReport ? {
      finalReport: "x".repeat(6000), finalReportTruncated: true, finalReportTotalLength: 9000, nextTextOffset: 6000, itemId: "report:" + taskId,
    } : {}) }) });
  assert.deepEqual(res.attentionTaskIds, ["input", "ceiling"]);
  assert.deepEqual(res.settledTaskIds, ["done", "other", "third"]);
  const item = res.tasks[2];
  assert.deepEqual([item.finalReport.length, item.nextTextOffset, item.finalReportTotalLength, item.itemId], [4000, 4000, 9000, "report:done"]);
});

domainTest("wait-tasks 初始即结算附裁剪 finalReport，CLI 单行 JSON 退出码 0", () => withProjectSandbox("wait-init-settled", async dir => {
  await withMockWaitDaemon(dir, async (_method, params) => {
    if (params.taskId === "missing_cli_1") throw new Error(`未找到任务或会话: ${params.taskId}`);
    if (params.taskId === "bad_rpc") throw Object.assign(new Error("method not found"), { code: "METHOD_NOT_FOUND" });
    const base = { taskId: params.taskId, threadId: "thr_init_1", status: "completed", workState: "result_available", summary: "完成" };
    if (params.includeReport) return { ...base, finalReport: "x".repeat(20000), itemId: "item-init-1" };
    return base;
  }, async ({ dataDir, calls }) => {
    const res = await waitForTasks({ taskIds: ["task_init_1"], dataDir, timeoutMs: 5000, pollMs: 60000 });
    assert.equal(res.ok, true);
    assert.equal(res.reason, "settled");
    assert.equal(res.tasks.length, 1);
    const entry = res.tasks[0];
    assert.equal(entry.finalReport.length, BATCH_REPORT_BUDGET);
    assert.equal(entry.finalReportTruncated, true);
    assert.equal(entry.finalReportTotalLength, 20000);
    assert.equal(entry.nextTextOffset, BATCH_REPORT_BUDGET);
    assert.equal(entry.itemId, "item-init-1");
    const polls = calls.filter(c => c.params.includeReport === false);
    const reports = calls.filter(c => c.params.includeReport === true);
    assert.equal(polls.length, 1);
    assert.equal(reports.length, 1);
    assert.ok(!JSON.stringify(res).includes("\n"));

    const cliSettled = await runWaitCli(["--data-dir", dataDir, "--timeout-ms", "5000", "task_init_1"], { AGENT_TOWER_DATA_DIR: dataDir });
    assert.equal(cliSettled.code, 0, cliSettled.stderr);
    assert.equal(cliSettled.stdout.trim().split("\n").length, 1);
    assert.equal(JSON.parse(cliSettled.stdout).reason, "settled");

    const cliNotFound = await runWaitCli(["--data-dir", dataDir, "missing_cli_1"], { AGENT_TOWER_DATA_DIR: dataDir });
    assert.equal(cliNotFound.code, 0, cliNotFound.stderr);
    const parsed = JSON.parse(cliNotFound.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, "not_found");
    const rpcFailure = await runWaitCli(["--data-dir", dataDir, "bad_rpc"]);
    assert.equal(rpcFailure.code, 1);
    assert.equal(JSON.parse(rpcFailure.stdout).reason, "rpc_error");
    const ac = new AbortController();
    const stream = await openDaemonStream({ dataDir, liveOnly: true, signal: ac.signal });
    stream.close();
    assert.equal(getEventListeners(ac.signal, "abort").length, 0);
  });
}));

domainTest("wait-tasks SSE 推送结算按预算均分 finalReport 并关闭 SSE 句柄", () => withProjectSandbox("wait-sse-settled", async dir => {
  const states = {
    sse_t1: { taskId: "sse_t1", threadId: "thr_s1", status: "running", workState: "working" },
    sse_t2: { taskId: "sse_t2", threadId: "thr_s2", status: "running", workState: "working" },
  };
  await withMockWaitDaemon(dir, async (_method, params) => {
    const st = states[params.taskId];
    if (params.includeReport && st?.status === "completed") {
      return { ...st, finalReport: (st.taskId === "sse_t1" ? "a" : "b").repeat(10000), itemId: `item_${st.taskId}` };
    }
    return { ...st };
  }, async ({ dataDir, calls, pushSse, stats }) => {
    const p = waitForTasks({ taskIds: ["sse_t1", "sse_t2"], dataDir, timeoutMs: 8000, pollMs: 60000, debounceMs: 60 });
    // Let the connected-frame catch-up complete before testing live event wake-up.
    await waitUntil(() => calls.filter(c => c.params.includeReport === false).length >= 4 && stats().clients >= 1);
    const beforeEvents = calls.length;
    states.sse_t1 = { ...states.sse_t1, status: "completed", workState: "result_available" };
    states.sse_t2 = { ...states.sse_t2, status: "completed", workState: "result_available" };
    for (let i = 0; i < 5; i++) pushSse({ type: "run_completed", threadId: "thr_s1", taskId: "sse_t1", status: "completed" });
    pushSse({ type: "thread_updated", threadId: "thr_s2" });

    const res = await p;
    assert.equal(res.ok, true);
    assert.equal(res.reason, "settled");
    assert.deepEqual(res.settledTaskIds, ["sse_t1", "sse_t2"]);
    assert.deepEqual(res.tasks.map(t => t.finalReport.length), [6000, 6000]);
    assert.deepEqual(res.tasks.map(t => t.nextTextOffset), [6000, 6000]);
    assert.deepEqual(res.tasks.map(t => t.itemId), ["item_sse_t1", "item_sse_t2"]);
    assert.equal(calls.slice(beforeEvents).filter(c => c.params.includeReport === false).length, 2, "高频 SSE 应经去抖合并且不重查已结算任务");
    await waitUntil(() => stats().clients === 0 && stats().closedStreams >= 1);
  });
}));

domainTest("wait-tasks attention_required 覆盖审批、budgetWarned、watchdog 终止与 ignore-warnings", () => withProjectSandbox("wait-attention", async dir => {
  const states = {
    att_a: { taskId: "att_a", status: "running", workState: "working" },
    att_b: { taskId: "att_b", status: "running", workState: "working" },
  };
  await withMockWaitDaemon(dir, async (_method, params) => ({ ...states[params.taskId] }), async ({ dataDir, pushSse, stats }) => {
    const p = waitForTasks({ taskIds: ["att_a", "att_b"], dataDir, timeoutMs: 8000, pollMs: 60000 });
    await waitUntil(() => stats().clients >= 1 && Object.values(states).every(s => s) && states.att_a.status === "running");
    await new Promise(r => setTimeout(r, 100));
    states.att_b = { taskId: "att_b", status: "waiting_approval", workState: "working", pendingRequests: [{ id: "req_1" }] };
    pushSse({ type: "approval_requested", threadId: "thr_b", taskId: "att_b" });
    const res = await p;
    assert.equal(res.ok, true);
    assert.equal(res.reason, "attention_required");
    assert.deepEqual(res.attentionTaskIds, ["att_b"]);
  });

  let warned = { taskId: "att_warn", status: "running", workState: "working", pulse: { budgetWarned: true, watchdogState: "watching" } };
  await withMockWaitDaemon(dir, async () => ({ ...warned }), async ({ dataDir, pushSse, stats }) => {
    const immediate = await waitForTasks({ taskIds: ["att_warn"], dataDir, timeoutMs: 5000, pollMs: 60000 });
    assert.equal(immediate.reason, "attention_required");
    assert.deepEqual(immediate.attentionTaskIds, ["att_warn"]);

    warned = { taskId: "att_warn", status: "running", workState: "working", pulse: { budgetWarned: true, watchdogState: "watching" } };
    const baseStreams = stats().openedStreams;
    const ignored = waitForTasks({ taskIds: ["att_warn"], dataDir, timeoutMs: 5000, pollMs: 500, ignoreWarnings: true });
    await waitUntil(() => stats().openedStreams > baseStreams && stats().clients >= 1);
    await new Promise(r => setTimeout(r, 120));
    warned = { taskId: "att_warn", status: "completed", workState: "result_available" };
    pushSse({ type: "run_completed", taskId: "att_warn" });
    const doneRes = await ignored;
    assert.equal(doneRes.reason, "settled");

    warned = { taskId: "att_warn", status: "running", workState: "working", pulse: { budgetWarned: true, watchdogState: "terminated" } };
    const terminated = await waitForTasks({ taskIds: ["att_warn"], dataDir, timeoutMs: 5000, pollMs: 60000, ignoreWarnings: true });
    assert.equal(terminated.reason, "attention_required");
  });
}));

domainTest("wait-tasks timeout 带 pulse、--any 模式与 not_found / daemon_unreachable 边界", () => withProjectSandbox("wait-edges", async dir => {
  await withMockWaitDaemon(dir, async (_method, params) => {
    if (params.taskId === "nf_a" || params.taskId === "nf_b") throw new Error(`未找到任务或会话: ${params.taskId}`);
    if (params.taskId === "tmo_1") return { taskId: "tmo_1", status: "running", workState: "working", pulse: { phase: "tool", idleSeconds: 3 } };
    return { taskId: params.taskId, status: params.taskId === "any_2" ? "completed" : "running", workState: params.taskId === "any_2" ? "result_available" : "working",
      ...(params.taskId === "any_2" && params.includeReport ? { finalReport: "any-report", itemId: "item_any_2", nextTextOffset: 10 } : {}) };
  }, async ({ dataDir }) => {
    const timedOut = await waitForTasks({ taskIds: ["tmo_1"], dataDir, timeoutMs: 250, pollMs: 60000 });
    assert.equal(timedOut.ok, true);
    assert.equal(timedOut.reason, "timeout");
    assert.equal(timedOut.tasks[0].status, "running");
    assert.equal(timedOut.tasks[0].pulse.phase, "tool");

    const anyRes = await waitForTasks({ taskIds: ["any_1", "any_2"], dataDir, timeoutMs: 5000, any: true });
    assert.equal(anyRes.reason, "settled");
    assert.deepEqual(anyRes.settledTaskIds, ["any_2"]);
    assert.equal(anyRes.tasks.find(t => t.taskId === "any_1").status, "running");
    assert.equal(anyRes.tasks.find(t => t.taskId === "any_2").finalReport, "any-report");

    const notFound = await waitForTasks({ taskIds: ["nf_a", "nf_b"], dataDir, timeoutMs: 5000 });
    assert.equal(notFound.ok, false);
    assert.equal(notFound.reason, "not_found");
    assert.ok(notFound.tasks.every(t => t.status === "not_found"));
    const mixed = await waitForTasks({ taskIds: ["nf_a", "any_2", "any_2"], dataDir, timeoutMs: 5000 });
    assert.equal(mixed.reason, "settled");
    assert.deepEqual(mixed.settledTaskIds, ["any_2"]);
    assert.deepEqual(mixed.tasks.map(task => task.status), ["not_found", "completed"]);
  });

  let rpcCalls = 0;
  const unreachable = await waitForTasks({
    taskIds: ["down_1"],
    rpc: async () => { rpcCalls++; throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }); },
    openStream: async () => ({ close() {} }),
    timeoutMs: 10000, pollMs: 60000, retryMs: 15,
  });
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.reason, "daemon_unreachable");
  assert.equal(rpcCalls, 5);

  const ac = new AbortController();
  const abortedPromise = waitForTasks({
    taskIds: ["abort_1"], signal: ac.signal,
    rpc: async () => new Promise(() => {}),
    openStream: async () => ({ close() {} }),
    timeoutMs: 10000,
  });
  setTimeout(() => ac.abort(), 20);
  const aborted = await abortedPromise;
  assert.equal(aborted.reason, "aborted");
}));

test("Web 与汇报领域契约", async t => {
  for (const { name, fn } of cases) await t.test(name, fn);
});
