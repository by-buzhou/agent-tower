import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repoRoot } from "../helpers/sandbox.mjs";

const ROOT = "12345678-1234-4123-8123-123456789abc";
const uiDir = path.join(repoRoot, "sidecars", "studio", "ui");
const rpcLog = [];
const toasts = [];
let rpcHandler = () => ({ result: {} });

function makeEl(id = "") {
  const classes = new Set();
  const el = {
    id, _innerHTML: "", textContent: "", hidden: false, disabled: false, title: "", attrs: {}, dataset: {}, children: [],
    value: "", placeholder: "", checked: false, className: "", style: {}, parentNode: null, scrollTop: 0, listeners: {},
    get innerHTML() { return this._innerHTML; },
    set innerHTML(value) { this._innerHTML = String(value); this.children = []; },
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name) || el.className.split(/\s+/).includes(name),
      toggle: (name, on = !classes.has(name)) => (on ? classes.add(name) : classes.delete(name), on),
    },
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return this.attrs[name] ?? null; },
    removeAttribute(name) { delete this.attrs[name]; },
    insertBefore(child, ref = null) {
      child.remove();
      const index = ref ? this.children.indexOf(ref) : -1;
      if (index < 0) this.children.push(child);
      else this.children.splice(index, 0, child);
      child.parentNode = this;
      return child;
    },
    appendChild(child) {
      if (this.id === "toast-container") toasts.push({ message: child.textContent, kind: child.className.split(/\s+/).at(-1) });
      return this.insertBefore(child);
    },
    remove() {
      if (!this.parentNode) return;
      const index = this.parentNode.children.indexOf(this);
      if (index >= 0) this.parentNode.children.splice(index, 1);
      this.parentNode = null;
    },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    querySelector: () => null,
    querySelectorAll: () => [],
    contains: () => false,
    focus() {},
    select() {},
  };
  return el;
}

const els = new Map();
const byId = (id) => {
  if (!els.has(id)) els.set(id, makeEl(id));
  return els.get(id);
};
const storage = new Map();
globalThis.location = { pathname: "/v0312", search: "" };
globalThis.sessionStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: (key) => storage.delete(key) };
globalThis.localStorage = { getItem: (key) => storage.get(`ls:${key}`) ?? null, setItem: (key, value) => storage.set(`ls:${key}`, String(value)) };
globalThis.requestAnimationFrame = () => 0;
globalThis.CSS ??= { escape: (value) => String(value) };
globalThis.document = {
  addEventListener() {}, activeElement: null, documentElement: { dataset: {}, clientWidth: 380 },
  getElementById: byId, querySelector: () => null, querySelectorAll: () => [], createElement: () => makeEl(),
};
globalThis.window = {
  addEventListener() {}, location: globalThis.location,
  sidecar: {
    conversationId: ROOT,
    fetch: async (_url, init) => {
      const { method, params } = JSON.parse(init.body);
      rpcLog.push({ method, params });
      const data = await rpcHandler(method, params);
      return { ok: data?.ok !== false, status: data?.ok === false ? 409 : 200, json: async () => data };
    },
  },
};

const mod = (file) => import(pathToFileURL(path.join(uiDir, file)).href);
const { state } = await mod("state.js");
const N = await mod("normalize.js");
const stream = await mod("stream.js");
const widgets = await mod("widgets.js");
const composer = await mod("composer.js");
const members = await mod("members-view.js");
const events = await mod("events.js");
events.bindGlobalEvents();

function seedThread(patch = {}) {
  const thread = N.normalizeThread({
    id: "t1", rootConversationId: ROOT, workspace: "F:/repo", cwd: "F:/repo", projectRoot: "F:/repo",
    title: "执行甲", memberName: "执行甲", provider: "codex", model: "gpt-6.2-sol", status: "running",
    activeRunId: "r1", startedAt: 100, createdAt: 100, items: [], queue: [],
    livePulse: { idleSeconds: 12, transportIdleSeconds: 2, phase: "tool", supportsNativeSteer: true },
    currentRun: { id: "r1", status: "running", usage: {} },
    recentRuns: [{ id: "r1", status: "running", inputIntent: "delegate", createdAt: 100 }],
    ...patch,
  });
  state.threadsMap.set(thread.id, thread);
  return thread;
}

function resetFixture() {
  for (const id of state.interruptTracker.keys()) stream.clearInterruptTracker(id);
  state.activeConversationId = ROOT;
  state.rootConversationId = ROOT;
  state.workspace = "F:/repo";
  state.conversationUnbound = false;
  state.threadsMap.clear();
  state.pendingRequests.clear();
  state.archivedThreadIds.clear();
  state.pendingConfirms.clear();
  state.cancelInFlight.clear();
  state.hydratingThreadIds.clear();
  state.expandedTraces.clear();
  state.expandedPrompts.clear();
  state.healthIncidents = [];
  state.dismissedIncidentIds.clear();
  state.boardMessages = [];
  state.worktrees = [];
  state.detailDrawerThreadId = "";
  state.drawerLastThreadId = "";
  state.renderScheduled = false;
  rpcLog.length = 0;
  toasts.length = 0;
  rpcHandler = () => ({ result: {} });
  byId("watchdog-incidents-banner").innerHTML = "";
  byId("md-timeline-body").innerHTML = "";
  byId("toast-container").innerHTML = "";
}

function incidentCard(id) {
  const html = byId("watchdog-incidents-banner").innerHTML;
  const start = html.indexOf(`data-incident-id="${id}"`);
  if (start < 0) return "";
  const next = html.indexOf('<div class="watchdog-incident-card', start + 1);
  return html.slice(start, next < 0 ? html.length : next);
}

function clickIncident(action, data = {}) {
  const btn = { dataset: { incAction: action, ...data } };
  byId("watchdog-incidents-banner").listeners.click({ target: { closest: () => btn } });
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("normalizeThread 与 threadDigest 维护 livePulse，并保留 currentRun.checkpoint", () => {
  resetFixture();
  const direct = { stopReason: "direct", pendingTools: [] };
  const fallback = { stopReason: "fallback" };
  const pulse = { idleSeconds: 4, phase: "reasoning" };
  const thread = N.normalizeThread({
    id: "t1", status: "running", livePulse: pulse,
    currentRun: { id: "r1", status: "running", checkpoint: direct, meta: { checkpoint: fallback } },
  });
  assert.equal(thread.livePulse, pulse);
  assert.equal(thread.currentRun.checkpoint, direct);
  assert.equal(N.normalizeThread({ id: "t2", status: "failed", currentRun: { id: "r2", status: "failed", meta: { checkpoint: fallback } } }).currentRun.checkpoint, fallback);

  state.threadsMap.set(thread.id, thread);
  const nextPulse = { idleSeconds: 1, phase: "tool" };
  stream.reconcileThreadDigest([{ id: "t1", status: "running", livePulse: nextPulse }]);
  assert.equal(thread.livePulse, nextPulse);
  stream.reconcileThreadDigest([{ id: "t1", status: "interrupted" }]);
  assert.equal(thread.livePulse, null);
  assert.equal(N.normalizeThread({ id: "t1", status: "completed" }, thread).currentRun.checkpoint, direct);
});

test("健康徽标、双时钟脉搏与断点卡片完整渲染并转义动态文本", () => {
  resetFixture();
  const thread = seedThread({
    livePulse: {
      idleSeconds: 12, transportIdleSeconds: 2, phase: "tool", waitingOn: "工具执行: npm test",
      budgetWarned: true, stopRule: "budget_grace", autoStopInSeconds: 288,
    },
  });
  const html = widgets.renderLivePulseStripHtml(thread);
  assert.match(html, /md-live-pulse-strip is-warning/);
  assert.match(html, /最近有效进展 12 秒前/);
  assert.match(html, /最近连接 2 秒前/);
  assert.match(html, /工具执行: npm test/);
  assert.match(html, /预算宽限 · 288 秒后自动停止/);
  const alert = { id: "budget", threadId: thread.id, runId: "r1", kind: "budget_warning", status: "open" };
  state.healthIncidents = [alert];
  assert.match(widgets.renderThreadHealthBadgeHtml(thread), /⏱ 已超预算/);
  state.dismissedIncidentIds.add(alert.id);
  assert.equal(widgets.renderThreadHealthBadgeHtml(thread), "");
  state.healthIncidents.push({ ...alert, id: "ceiling", kind: "ceiling_warning" });
  thread.livePulse = { ...thread.livePulse, budgetWarned: false, ceilingWarned: true };
  assert.match(widgets.renderThreadHealthBadgeHtml(thread), /⏱ 临近上限/);

  thread.livePulse = { idleSeconds: 8, transportIdleSeconds: 20, phase: "waiting_approval", waitingOn: "<审批>", autoStopInSeconds: 20 };
  const waiting = widgets.renderLivePulseStripHtml(thread);
  assert.match(waiting, /等待中·已暂停计时/);
  assert.doesNotMatch(waiting, /最近连接|秒后自动停止/);
  assert.match(waiting, /&lt;审批&gt;/);
  assert.doesNotMatch(waiting, /<审批>/);
  thread.livePulse = { idleSeconds: null, transportIdleSeconds: null, phase: "tool", autoStopInSeconds: null };
  const missingClocks = widgets.renderLivePulseStripHtml(thread);
  assert.match(missingClocks, /最近有效进展 —/);
  assert.doesNotMatch(missingClocks, /最近连接|0 秒后自动停止/);

  const checkpoint = widgets.renderCheckpointCardHtml({
    status: "interrupted",
    checkpoint: {
      lastCompletedTool: { name: "Edit" }, pendingTools: ["Write", { command: "npm test" }],
      branch: "tower/t1", worktreePath: "F:/repo/<wt>", hasSideEffects: true,
    },
  });
  assert.match(checkpoint, /md-checkpoint-card has-side-effects/);
  assert.match(checkpoint, /Edit|Write|npm test/);
  assert.match(checkpoint, /tower\/t1 · F:\/repo\/&lt;wt&gt;/);
  assert.match(checkpoint, /工具可能已产生改动，续跑前请核对现场/);
  assert.equal(widgets.renderCheckpointCardHtml({ status: "completed", checkpoint: {} }), "");
});

test("告警横幅按类型、终态、宿主与原生 steer 能力控制操作按钮", () => {
  resetFixture();
  seedThread();
  seedThread({ id: "t2", activeRunId: "r2", livePulse: { supportsNativeSteer: false } });
  seedThread({ id: "host", isNativeHost: true, livePulse: { supportsNativeSteer: true } });
  seedThread({ id: "idle", status: "completed", activeRunId: "", livePulse: { supportsNativeSteer: true } });
  state.healthIncidents = [
    { id: "stall", type: "suspected_stall", threadId: "t1", runId: "r1", status: "open" },
    { id: "budget", type: "budget_warning", threadId: "t2", status: "open" },
    { id: "ceiling", type: "ceiling_warning", threadId: "t1", status: "open" },
  ];
  composer.renderWatchdogIncidentsBanner();
  assert.match(incidentCard("stall"), /data-inc-action="extend"/);
  assert.match(incidentCard("stall"), /data-inc-action="nudge"/);
  assert.match(incidentCard("stall"), /data-inc-action="stop"/);
  assert.match(incidentCard("stall"), /data-inc-action="locate"/);
  assert.match(incidentCard("stall"), /data-inc-action="dismiss"/);
  assert.match(incidentCard("budget"), /data-inc-action="extend"/);
  assert.doesNotMatch(incidentCard("budget"), /data-inc-action="nudge"/);
  assert.doesNotMatch(incidentCard("ceiling"), /data-inc-action="extend"/);

  state.healthIncidents = [{ id: "host-inc", type: "budget_warning", threadId: "host", status: "open" }];
  composer.renderWatchdogIncidentsBanner();
  assert.doesNotMatch(incidentCard("host-inc"), /data-inc-action="(?:extend|nudge|stop)"/);
  state.healthIncidents = [{ id: "idle-inc", type: "budget_warning", threadId: "idle", status: "open" }];
  composer.renderWatchdogIncidentsBanner();
  assert.doesNotMatch(incidentCard("idle-inc"), /data-inc-action="(?:extend|nudge|stop)"/);

  state.threadsMap.get("t1").livePulse.atHardCeiling = true;
  state.healthIncidents = [{ id: "hard", type: "budget_warning", threadId: "t1", status: "open" }];
  composer.renderWatchdogIncidentsBanner();
  assert.doesNotMatch(incidentCard("hard"), /data-inc-action="extend"/);
});

test("事件委托发出续期、原生轻推与优雅停止的既定 RPC 契约", async () => {
  resetFixture();
  seedThread();
  state.healthIncidents = [{ id: "inc", type: "suspected_stall", threadId: "t1", runId: "r1", status: "open" }];
  rpcHandler = (method) => {
    if (method === "dismissHealthIncident") return { result: { ok: true, extended: true, budgetMs: 6300000, incidents: [{ id: "next", status: "open" }] } };
    if (method === "sendToThread") return { result: { ok: true, action: "steered_live" } };
    if (method === "cancelTask") return { result: { cancelled: true, runId: "r1" } };
    return { result: {} };
  };
  clickIncident("extend", { incId: "inc", incThread: "t1", incRun: "r1" });
  await flush();
  const extend = rpcLog.find((entry) => entry.method === "dismissHealthIncident").params;
  assert.equal(extend.action, "extend_budget");
  assert.equal(extend.incidentId, "inc");
  assert.equal(extend.threadId, "t1");
  assert.equal(extend.runId, "r1");
  assert.equal(extend.extendMs, 900000);
  assert.equal(extend.conversationId, ROOT);
  assert.deepEqual(state.healthIncidents.map((incident) => incident.id), ["next"]);

  clickIncident("nudge", { incThread: "t1" });
  await flush();
  const nudge = rpcLog.find((entry) => entry.method === "sendToThread").params;
  assert.equal(nudge.threadId, "t1");
  assert.equal(nudge.mode, "nudge");
  assert.equal(nudge.nativeOnly, true);
  assert.equal(nudge.message, "请简要汇报当前进展或卡点，并继续推进手头任务。");
  assert.equal(rpcLog.some((entry) => entry.method === "cancelTask"), false);

  clickIncident("stop", { incThread: "t1" });
  await flush();
  const stop = rpcLog.find((entry) => entry.method === "cancelTask").params;
  assert.equal(stop.threadId, "t1");
  assert.equal(stop.force, false);
  assert.equal(stop.runId, "r1");
  stream.clearInterruptTracker("t1");
});

test("原生轻推不支持时仅温和提示，绝不取消、重跑或改变回合", async () => {
  resetFixture();
  const thread = seedThread();
  rpcHandler = () => ({ result: { ok: false, supported: false, action: "native_steer_unsupported", error: "unsupported" } });
  const result = await composer.handleNudgeHealthThread(thread.id);
  assert.equal(result, false);
  assert.deepEqual(rpcLog.map((entry) => entry.method), ["sendToThread"]);
  assert.equal(thread.status, "running");
  assert.equal(thread.activeRunId, "r1");
  assert.match(toasts.at(-1).message, /不支持原生轻推，未中断或重跑任务/);
  assert.equal(toasts.at(-1).kind, "info");
});

test("SSE 续期回执同步告警、脉搏与徽标，换回合清除旧脉搏", () => {
  resetFixture();
  const thread = seedThread();
  thread.hydrated = true;
  const inc = { id: "r1-budget", kind: "budget_warning", status: "open", threadId: thread.id, runId: "r1" };
  const livePulse = { budgetWarned: true, phase: "reasoning", autoStopInSeconds: 300 };
  stream.ingestStreamPayload({ type: "health_incident", rootConversationId: ROOT, threadId: thread.id,
    thread: { id: thread.id, livePulse }, incident: inc });
  assert.match(widgets.renderThreadHealthBadgeHtml(state.threadsMap.get(thread.id)), /已超预算/);
  const extended = { ...livePulse, budgetWarned: false, budgetExtendedCount: 1 };
  stream.ingestStreamPayload({ type: "health_incident_resolved", rootConversationId: ROOT, threadId: thread.id, incidentId: inc.id,
    thread: { id: thread.id, livePulse: extended } });
  stream.ingestStreamPayload({ type: "thread_updated", rootConversationId: ROOT, thread: { id: thread.id } });
  const updated = state.threadsMap.get(thread.id);
  assert.deepEqual(state.healthIncidents, []);
  assert.deepEqual(updated.livePulse, extended);
  assert.equal(widgets.renderThreadHealthBadgeHtml(updated), "");
  assert.equal(N.normalizeThread({ id: thread.id, activeRunId: "r2" }, updated).livePulse, null);
});

test("续期触及硬上限时保留告警并反馈原因", async () => {
  resetFixture();
  seedThread();
  const open = { id: "budget", type: "budget_warning", threadId: "t1", status: "open" };
  state.healthIncidents = [open];
  rpcHandler = () => ({ result: { ok: false, extended: false, reason: "hard_ceiling", error: "已到最终硬上限", incidents: [open] } });
  assert.equal(await composer.handleExtendHealthBudget("budget", "t1", "r1"), false);
  assert.deepEqual(state.healthIncidents, [open]);
  assert.match(toasts.at(-1).message, /已到最终硬上限/);
  assert.equal(rpcLog.some((entry) => entry.method === "cancelTask"), false);
});

test("成员抽屉顶部接入实时脉搏，失败或中断后改显示断点现场", async () => {
  resetFixture();
  const thread = seedThread({
    livePulse: { idleSeconds: 3, transportIdleSeconds: 1, phase: "reporting", stopRule: "hard_ceiling", autoStopInSeconds: 9 },
  });
  members.openMemberDrawer(thread.id);
  const body = byId("md-timeline-body");
  assert.equal(body.children[0].getAttribute("data-md-block"), "live-pulse");
  assert.match(body.children[0].innerHTML, /汇报中|最终硬上限 · 9 秒后自动停止/);

  thread.status = "interrupted";
  thread.livePulse = null;
  thread.currentRun.status = "interrupted";
  thread.currentRun.checkpoint = {
    lastCompletedTool: "Read", pendingTools: ["Edit"], branch: "tower/t1", worktreePath: "F:/repo/wt1", hasSideEffects: true,
  };
  members.renderMemberDrawer();
  assert.equal(body.children.some((child) => child.getAttribute("data-md-block") === "live-pulse"), false);
  const checkpoint = body.children.find((child) => child.getAttribute("data-md-block") === "checkpoint:r1");
  assert.match(checkpoint.innerHTML, /断点现场|Read|Edit|存在已写入改动/);
  await flush();
});

test("窄侧栏操作组与新增抽屉块具备换行和双主题安全样式", () => {
  const css = fs.readFileSync(path.join(repoRoot, "sidecars", "studio", "styles.css"), "utf8");
  assert.match(css, /\.watchdog-inc-actions\s*\{[^}]*flex-wrap: wrap;/s);
  assert.match(css, /\.md-live-pulse-strip\s*\{[^}]*flex-wrap: wrap;/s);
  assert.match(css, /\.md-checkpoint-card\s*\{/);
  assert.match(css, /\.md-checkpoint-warning\s*\{[^}]*var\(--sw-warning\)/s);
});
