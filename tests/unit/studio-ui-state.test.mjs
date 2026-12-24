import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { Script } from "node:vm";
import { pathToFileURL } from "node:url";
import { frontendAssetHash, listStudioAssetPaths, readStudioAsset, resolveStudioAsset, studioRequestPath } from "../../core/frontend-assets.mjs";
import { repoRoot, withProjectSandbox } from "../helpers/sandbox.mjs";
import { PROVIDER_PERMISSION_MODES, normalizePermissionModeForProvider } from "../../core/catalog.mjs";
import * as permissions from "../../sidecars/studio/ui/permissions.js";
import * as S from "../../sidecars/studio/ui/state.js";
import * as N from "../../sidecars/studio/ui/normalize.js";
import * as C from "../../sidecars/studio/ui/config-view.js";
import * as P from "../../sidecars/studio/ui/presets.js";
import * as stream from "../../sidecars/studio/ui/stream.js";
import * as composer from "../../sidecars/studio/ui/composer.js";
import * as members from "../../sidecars/studio/ui/members-view.js";
import * as actions from "../../sidecars/studio/ui/actions.js";
import * as widgets from "../../sidecars/studio/ui/widgets.js";
import * as modals from "../../sidecars/studio/ui/modals.js";
import { bindGlobalEvents } from "../../sidecars/studio/ui/events.js";
import { httpGetJson, rpcCall } from "../../sidecars/studio/ui/net.js";
import { presetOptions, reconcileModelSelection } from "../../sidecars/studio/ui/options.js";

const studioDir = path.join(repoRoot, "sidecars", "studio");
const uiDir = path.join(studioDir, "ui");
const JS_TYPE = "application/javascript; charset=utf-8";
const uiFiles = fs.readdirSync(uiDir).filter((f) => f.endsWith(".js")).sort();
test("统一白名单静态解析器：ui/*.js 全部可读且 MIME 严格为 JavaScript", () => {
  assert.doesNotThrow(() => new Script(readStudioAsset("app.js").toString()));
  const paths = listStudioAssetPaths();
  assert.deepEqual(paths.slice(0, 4), ["/", "/index.html", "/styles.css", "/app.js"]);
  assert.deepEqual(paths.slice(4), uiFiles.map((f) => `/ui/${f}`));
  for (const f of uiFiles) {
    const asset = resolveStudioAsset(`/ui/${f}`);
    assert.ok(asset, `/ui/${f} 未被白名单解析`);
    assert.equal(asset.contentType, JS_TYPE);
    assert.ok(asset.content.equals(fs.readFileSync(path.join(uiDir, f))), `/ui/${f} 内容不一致`);
    assert.ok(readStudioAsset(`ui/${f}`).equals(asset.content));
  }
  assert.equal(resolveStudioAsset("/app.js").contentType, JS_TYPE);
  assert.equal(resolveStudioAsset("/styles.css").contentType, "text/css; charset=utf-8");
  const index = resolveStudioAsset("/");
  assert.equal(index.contentType, "text/html; charset=utf-8");
  assert.equal(index.name, "index.html");
  assert.ok(index.content.toString("utf8").includes(`content="${frontendAssetHash()}"`), "index.html 需注入当前资产哈希");
  for (const bad of ["/ui/../app.js", "/ui/..%2fapp.js", "/ui/%2e%2e/app.js", "/ui\\state.js", "/ui/State.js", "/ui/state.mjs",
    "/ui/", "/ui/missing-module.js", "/ui/nested/state.js", "//ui/state.js", "/preload.js", "/main.mjs", "/mcp-entry.mjs",
    "/api/rpc", "/api/bootstrap", "ui/state.js", "/package.json", "/sidecar.json", ""]) {
    assert.equal(resolveStudioAsset(bad), null, `应拒绝 ${JSON.stringify(bad)}`);
  }
  assert.throws(() => readStudioAsset("../package.json"), /Unknown Studio asset/);
  assert.throws(() => readStudioAsset("main.mjs"), /Unknown Studio asset/);
});

test("增删改模块使资产指纹和执行结果同步变化，越界链接不能读取缓存", () => withProjectSandbox("assets", async dir => {
  const studio = path.join(dir, "sidecars", "studio"), ui = path.join(studio, "ui");
  const entry = path.join(dir, "core", "frontend-assets.mjs");
  fs.mkdirSync(path.dirname(entry));
  fs.mkdirSync(ui, { recursive: true });
  fs.copyFileSync(path.join(repoRoot, "core", "frontend-assets.mjs"), entry);
  const api = await import(pathToFileURL(entry).href);
  const app = path.join(studio, "app.js"), probe = path.join(ui, "probe.js");
  const empty = "export const entry = true;";
  fs.writeFileSync(path.join(studio, "index.html"), "__AGENT_TOWER_ASSET_HASH__");
  fs.writeFileSync(path.join(studio, "styles.css"), "");
  fs.writeFileSync(app, empty);
  const original = api.frontendAssetHash();
  fs.writeFileSync(probe, "export const probe = 1;");
  assert.notEqual(api.frontendAssetHash(), original);
  fs.writeFileSync(app, 'import { probe } from "./ui/probe.js";\nglobalThis.value = probe;\n');
  const run = () => {
    const context = {};
    new Script(api.readStudioAsset("app.js").toString()).runInNewContext(context);
    return context.value;
  };
  const imported = api.frontendAssetHash();
  assert.equal(run(), 1);
  fs.writeFileSync(probe, "export const probe = 22;");
  assert.notEqual(api.frontendAssetHash(), imported);
  assert.equal(run(), 22);
  api.readStudioAsset("ui/probe.js").fill(0);
  assert.equal(api.readStudioAsset("ui/probe.js").toString(), "export const probe = 22;");
  fs.writeFileSync(app, empty);
  fs.unlinkSync(probe);
  assert.equal(api.frontendAssetHash(), original);
  assert.equal(api.resolveStudioAsset("/ui/probe.js"), null);
  const outside = path.join(dir, "outside"), external = path.join(outside, "probe.js");
  fs.mkdirSync(outside);
  fs.writeFileSync(external, "export const outside = true;");
  try {
    fs.symlinkSync(external, probe, "file");
  } catch (error) {
    if (process.platform !== "win32" || !["EACCES", "EPERM"].includes(error.code)) throw error;
  }
  if (fs.existsSync(probe)) {
    assert.equal(api.resolveStudioAsset("/ui/probe.js"), null);
    fs.unlinkSync(probe);
    fs.unlinkSync(app);
    fs.symlinkSync(external, app, "file");
    assert.equal(api.resolveStudioAsset("/app.js"), null);
    assert.throws(() => api.readStudioAsset("app.js"), /Unknown Studio asset/);
    assert.ok(!api.listStudioAssetPaths().includes("/app.js") && api.resolveStudioAsset("/styles.css"));
    fs.unlinkSync(app);
    fs.writeFileSync(app, empty);
  }
  fs.writeFileSync(probe, "export const inside = true;");
  assert.ok(api.resolveStudioAsset("/ui/probe.js"));
  fs.renameSync(ui, path.join(dir, "old-ui"));
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(outside, ui, linkType);
  assert.equal(api.resolveStudioAsset("/ui/probe.js"), null);
  assert.equal(api.frontendAssetHash(), original);
  fs.renameSync(studio, path.join(dir, "old-studio"));
  fs.symlinkSync(outside, studio, linkType);
  assert.deepEqual(api.listStudioAssetPaths(), []);
  assert.equal(api.resolveStudioAsset("/"), null);
}));
test("原始请求路径先校验；查询参数保持可转义", () => {
  assert.equal(studioRequestPath("/api/bootstrap?workspace=some%20project"), "/api/bootstrap");
  assert.equal(studioRequestPath("/ui/state.js?v=1"), "/ui/state.js");
  for (const invalid of ["/ui/../app.js", "/ui/%2e%2e/app.js", "/ui\\state.js", "/ui/./state.js", "//app.js"]) {
    assert.equal(studioRequestPath(invalid), null, invalid);
  }
});
const ENGINES = ["claude-code", "codex", "kimi-code", "antigravity", "opencode"];
const LEGACY_VALUES = ["approval-required", "auto-accept-edits", "accept-edits", "auto", "full-access", "yolo", "danger-full-access",
  "plan", "read-only", "default", "on-request", "workspace-write", "bypassPermissions", "acceptEdits", "always-proceed", "host-default",
  "dontAsk", "totally-unknown", ""];
test("权限阶梯与后端一致，跨引擎切换和历史别名均不提权", () => {
  const m = permissions;
  assert.ok(m.HOST_DEFAULT_PERMISSION.disabled);
  for (const target of ENGINES) {
    const ladder = m.permissionLadderOf(target);
    const profile = m.permissionProfileOf(target);
    const fields = ({ value, tier, danger }) => [value, tier, danger];
    assert.deepEqual(ladder.map(fields), PROVIDER_PERMISSION_MODES[profile].map(fields));
    assert.deepEqual(ladder.filter(x => x.danger).map(x => x.tier), ["full"]);
    const values = new Set([...LEGACY_VALUES, ...ENGINES.flatMap(id => m.permissionLadderOf(id).map(x => x.value))]);
    for (const value of values) for (const crossEngine of [true, false]) {
      const mode = m.normalizePermissionForProvider(target, value, { crossEngine });
      assert.ok(ladder.some(x => x.value === mode));
      if (crossEngine) assert.equal(m.isDangerPermissionFor(target, mode), false, target + " " + value);
      if (value && !(profile === "claude-code" && value === "dontAsk")) {
        assert.equal(mode, normalizePermissionModeForProvider(target, value, { crossEngine, strictReadOnly: false }));
      }
    }
  }
});
const { state } = S;
const initial = structuredClone(state);
const A = "F:/proj-a";
const B = "F:/proj-b";
const cfgOf = (workspace, extra = {}) => ({ workspace, projectKey: workspace.toLowerCase(), rosterSource: "project", rosterCustomized: true, rosterRevision: 1, specEnabled: true, ...extra });
const ROOT = "12345678-1234-4123-8123-123456789abc";
const toasts = [];
const rpcLog = [];
let rpcHandler, getHandler;
const nativeSetTimeout = globalThis.setTimeout;
// Toast 与二次确认的过期定时器无需延长测试进程寿命。
globalThis.setTimeout = (...args) => nativeSetTimeout(...args).unref();
test.after(() => { globalThis.setTimeout = nativeSetTimeout; });

// 只构造成员行协调需要的子节点，替换 actions 的内容会使旧按钮引用失效。
function makeEl(id = "") {
  const classes = new Set();
  const el = {
    id, children: [], dataset: {}, attrs: {}, style: {}, listeners: {}, className: "", value: "", textContent: "",
    get innerHTML() { return this.html || ""; },
    set innerHTML(value) {
      this.html = String(value);
      this.children = [];
      if (this.classList.contains("member-row")) {
        for (const name of ["member-preview-line", "member-row-actions"]) {
          const child = makeEl();
          child.className = name;
          const marker = 'class="' + name + '">';
          const start = this.html.indexOf(marker);
          if (start < 0) continue;
          child.innerHTML = this.html.slice(start + marker.length, this.html.indexOf("</div>", start));
          this.children.push(child);
        }
      }
      if (this.className === "member-row-actions") {
        for (const key of ["data-focus-composer", "data-quick-stop"]) {
          if (this.html.includes(key)) this.children.push(makeEl("[" + key + "]"));
        }
      }
    },
    querySelector(selector) { return this.children.find(c => c.id === selector || "." + c.className === selector)
      ?? this.children.map(c => c.querySelector(selector)).find(Boolean) ?? null; },
    querySelectorAll: () => [], closest: () => null, contains: () => false, focus() {}, select() {}, scrollIntoView() {},
    classList: {
      contains: k => classes.has(k) || el.className.split(/\s+/).includes(k),
      add: k => classes.add(k), remove: k => classes.delete(k),
      toggle: (k, enabled = !classes.has(k)) => (enabled ? classes.add(k) : classes.delete(k), enabled),
    },
    setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; },
    removeAttribute(k) { delete this.attrs[k]; }, addEventListener(k, fn) { this.listeners[k] = fn; },
    insertBefore(child, ref) {
      child.remove();
      this.children.splice(ref ? this.children.indexOf(ref) : this.children.length, 0, child);
      child.remove = () => { this.children = this.children.filter(c => c !== child); };
    },
    appendChild(child) { if (id === "toast-container") toasts.push({ kind: child.className.split(/\s+/).at(-1) }); },
    remove() {},
  };
  return el;
}
const els = new Map();
const byId = (id) => {
  if (!els.has(id)) els.set(id, makeEl(id));
  return els.get(id);
};
const store = new Map();
globalThis.location = { pathname: "/", search: "" };
globalThis.sessionStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.localStorage = { getItem: (k) => store.get(`ls:${k}`) ?? null, setItem: (k, v) => store.set(`ls:${k}`, String(v)) };
globalThis.requestAnimationFrame = () => 0;
globalThis.CSS ??= { escape: (s) => String(s) };
globalThis.document = { addEventListener() {}, activeElement: null, documentElement: { dataset: {} },
  getElementById: byId, querySelector: () => null, querySelectorAll: () => [], createElement: () => makeEl() };
globalThis.window = { addEventListener() {}, location, sidecar: { conversationId: ROOT, async fetch(url, init) {
  if (init.method === "GET") {
    const data = await getHandler(url);
    return { ok: true, json: async () => data };
  }
  const { method, params } = JSON.parse(init.body);
  rpcLog.push({ method, params });
  const result = await rpcHandler(method, params);
  const ok = !result?.error?.code;
  return { ok, status: ok ? 200 : 409, json: async () => ok ? { ok, result } : { ok, error: result.error } };
} } };
bindGlobalEvents();
const flush = () => new Promise(setImmediate);
const seedPresets = (label = "") => Object.fromEntries(S.ROLE_SLOT_META.filter((s) => s.key !== "commander").map((s) => [s.key, { ...S.seedPreset(s.key), ...(label ? { label: `${label}-${s.key}` } : {}) }]));
const curation = extra => ({ ...S.emptySpecCuration(A), specEnabled: true, ...extra });
const saves = () => rpcLog.filter((r) => r.method === "saveSettings").map((r) => r.params);
const lastRpc = (method) => rpcLog.filter((entry) => entry.method === method).at(-1)?.params;
function resetAll(workspace = A) {
  clearTimeout(state.presetTimer);
  clearTimeout(state.globalPresetTimer);
  Object.assign(state, structuredClone(initial), {
    activeConversationId: ROOT, rootConversationId: ROOT, workspace, conversationUnbound: false,
    bootstrapLoaded: true, connMode: "poll", presets: seedPresets(), providers: N.normalizeProvidersCatalog(S.FALLBACK_PROVIDERS, false, []),
    activeView: "board", selectedThreadId: "t1", manualTarget: true, membersStatusFilter: "all",
    defaultExternalSessionVisible: false, autoCheckUpdates: true,
  });
  Object.assign(state.composer, { presetKey: "", provider: "codex", model: "gpt-6.2-sol", effort: "high",
    permissionMode: "on-request", interactionMode: "default", isolation: "shared" });
  stream.applyConversationPolicyPayload({ rootConversationId: ROOT, orchestrationMode: "relay", source: "explicit", policyRevision: 1 });
  S.applySpecCurationPayload(curation({ workspace }));
  byId("comp-prompt-input").value = "继续修正边界条件";
  byId("comp-ephemeral-chk").checked = byId("chk-fresh-context").checked = false;
  byId("members-roster-list").innerHTML = "";
  store.clear();
  rpcLog.length = toasts.length = 0;
  rpcHandler = getHandler = () => ({});
}
test.beforeEach(() => resetAll());

function seedThread(patch = {}) {
  const thread = N.normalizeThread({
    id: "t1", rootConversationId: ROOT, workspace: "F:/repo", cwd: "F:/repo", projectRoot: "F:/repo",
    title: "执行甲", memberName: "执行甲", provider: "codex", model: "gpt-6.2-sol", effort: "high",
    permissionMode: "on-request", interactionMode: "default", status: "running", activeRunId: "run-1",
    startedAt: 111, createdAt: 100, updatedAt: 200,
    items: [{ id: "initial", type: "assistant_message", text: "首段输出", createdAt: 110 }],
    queue: [{ id: "q0", text: "既有排队", createdAt: 120 }],
    ...patch,
  });
  state.threadsMap.set(thread.id, thread);
  return thread;
}
const lastSend = () => lastRpc("sendToThread");
function roster(workspace, revision, label, extra = {}) {
  return { projectConfig: cfgOf(workspace, { rosterRevision: revision, ...extra }), presets: seedPresets(label),
    modeProfiles: structuredClone(S.DEFAULT_MODE_PROFILES), presetRevision: revision };
}
function switchProject(workspace, revision, label) {
  state.workspace = workspace;
  P.mergeRemotePresets(roster(workspace, revision, label));
}

test("rpcCall 默认绑定当前工作区，显式目标优先，未绑定草稿只能全局保存", async () => {
  await rpcCall("listThreads");
  await rpcCall("listThreads", { workspace: B });
  assert.deepEqual(rpcLog.map(r => r.params.workspace), [A, B]);
  rpcHandler = () => ({ error: { code: "CONFLICT", details: { revision: 4 } } });
  await assert.rejects(rpcCall("saveSettings"), { code: "CONFLICT", details: { revision: 4 } });
  switchProject(A, 5, "A");
  C.setMemberLabel("reviewer", "A-1");
  assert.ok(store.has("at-preset-field-drafts:/|f:/proj-a"));
  state.workspace = A + "/sub";
  rpcHandler = () => roster(A, 6, "saved");
  await P.saveAllRolePresets();
  assert.deepEqual([lastRpc("saveSettings").workspace, state.serverPresetRevision, P.hasPendingPresetChanges()], [A, 6, false]);

  resetAll("");
  P.mergeRemotePresets({ presets: seedPresets(), modeProfiles: structuredClone(S.DEFAULT_MODE_PROFILES), presetRevision: 2 });
  state.modeProfiles.complex.reviewer.stageEnabled = false;
  P.markModeProfileDirty("complex", "reviewer");
  assert.ok(store.has("at-preset-field-drafts:/"));

  state.workspace = A;
  rpcHandler = () => ({ ok: true, presetRevision: 3 });
  await P.saveAllRolePresets();
  const globalSave = saves().at(-1);
  assert.deepEqual([globalSave.scope, globalSave.workspace, globalSave.cwd, globalSave.expectedPresetRevision], ["global", undefined, undefined, 2]);
});

test("切项目时按原工作区补交，迟到回执不覆盖当前阵容，重试沿用修订号", async () => {
  switchProject(A, 9, "A");
  C.setMemberLabel("executor_codex", "A 改名");
  switchProject(B, 2, "B");
  await flush();
  const detached = saves().at(-1);
  assert.deepEqual([detached.scope, detached.workspace, detached.presets.executor_codex.label, detached.expectedPresetRevision],
    ["project", A, "A 改名", 9]);
  assert.deepEqual([state.serverPresetRevision, state.presets.executor_codex.label], [2, "B-executor_codex"]);
  assert.ok(!store.has("at-preset-field-drafts:/|f:/proj-a"));
  const hold = Promise.withResolvers();
  rpcHandler = () => saves().length === 2 ? hold.promise : { error: { code: "PRESET_REVISION_CONFLICT" } };
  C.setMemberLabel("reviewer", "B 改名");
  const pending = P.saveAllRolePresets();
  await flush();
  assert.equal(saves().length, 2);
  switchProject(A, 10, "A2");
  hold.resolve(roster(B, 3, "B-late"));
  await pending;
  await flush();
  assert.ok(toasts.length);
  assert.deepEqual(saves().map(s => [s.workspace, s.expectedPresetRevision]), [[A, 9], [B, 2], [B, 3]]);
  assert.deepEqual([state.serverPresetRevision, state.presets.reviewer.label], [10, "A2-reviewer"]);
});

test("实时流隔离其他项目、会话和迟到快照，只向继承项目同步全局阵容", () => {
  switchProject(A, 4, "A");
  const push = stream.ingestStreamPayload;
  push({ type: "project_config_updated", workspace: B, ...roster(B, 8, "B") });
  assert.equal(state.serverPresetRevision, 4);
  push({ type: "project_config_updated", workspace: "f:\\proj-a", presets: seedPresets("remote"), presetRevision: 5 });
  const inherited = { rosterSource: "global_template", rosterCustomized: false };
  push({ type: "project_config_updated", workspace: A, ...roster(A, 3, "stale", inherited) });
  push({ snapshot: { rootConversationId: "other", ...roster(B, 99, "foreign"), globalTemplate: { presetRevision: 31 } } });
  assert.deepEqual([state.projectConfig.workspace, state.globalTemplate.presetRevision, state.projectConfig.rosterCustomized], [A, 31, true]);
  const settings = { defaultSpecEnabled: true, presets: seedPresets("G"), presetRevision: 50 };
  const sync = () => push({ type: "settings_updated", scope: "global", settings, globalTemplate: settings });
  sync();
  assert.deepEqual([state.presets.reviewer.label, state.serverPresetRevision, state.defaultSpecEnabled], ["remote-reviewer", 5, true]);
  for (const specCustomized of [true, false]) {
    resetAll();
    P.mergeRemotePresets(roster(A, 51, "T", { ...inherited, specEnabled: false, specCustomized }));
    sync();
    assert.deepEqual([state.presets.reviewer.label, state.serverPresetRevision, S.isProjectSpecEnabled()], ["G-reviewer", 51, !specCustomized]);
  }
});
test("全局模板多窗口保存：迟到回执采用较新快照，CAS 按编辑基线重试未冲突字段", async () => {
  const template = (rev, label) => ({ presetRevision: rev, presets: seedPresets(label), modeProfiles: structuredClone(S.DEFAULT_MODE_PROFILES) });
  P.mergeRemotePresets({ projectConfig: cfgOf(A), presets: seedPresets("A"), presetRevision: 1, globalTemplate: template(7, "base") });
  C.setGlobalMemberLabel("executor_codex", "本地");
  rpcHandler = () => {
    P.mergeRemoteGlobalTemplate(template(9, "newer"));
    return { globalTemplate: template(8, "ack") };
  };
  await P.saveAllGlobalRolePresets();
  assert.deepEqual([state.globalServerRevision, state.globalPresets.executor_codex.label], [9, "newer-executor_codex"]);
  C.setGlobalMemberLabel("executor_codex", "新草稿");
  C.editGlobalRolePreset("executor_codex", "isolation", "worktree");
  const remote = template(10, "other");
  remote.presets.executor_codex.isolation = "shared";
  P.mergeRemoteGlobalTemplate(remote);
  rpcHandler = (_method, params) => {
    if (params.expectedPresetRevision === 9) return { error: { code: "PRESET_REVISION_CONFLICT", details: { currentRevision: 10, settings: remote } } };
    return { globalTemplate: { ...remote, presetRevision: 11, presets: { ...remote.presets,
      executor_codex: { ...remote.presets.executor_codex, ...params.presets.executor_codex } } } };
  };
  await P.saveAllGlobalRolePresets();
  assert.deepEqual(saves().slice(1).map(s => s.expectedPresetRevision), [9, 10]);
  assert.deepEqual(saves().at(-1).presets.executor_codex, { isolation: "worktree" });
  assert.equal(state.globalPresets.executor_codex.label, "other-executor_codex");
  assert.equal(state.presets.executor_codex.label, "A-executor_codex");
});

test("继承模板的项目在派单前冲刷全局修改，并吸收同字段 CAS 冲突的权威值", async () => {
  const presets = seedPresets("base");
  P.mergeRemotePresets({ projectConfig: cfgOf(A, { rosterSource: "global_template", rosterCustomized: false, rosterRevision: 9 }),
    presetRevision: 9, presets, globalTemplate: { presetRevision: 4, presets } });
  C.setGlobalMemberLabel("executor_codex", "本地");
  rpcHandler = () => ({ error: { code: "PRESET_REVISION_CONFLICT", details: { currentRevision: 5, settings: {
    presetRevision: 5, presets: seedPresets("server"), modeProfiles: structuredClone(S.DEFAULT_MODE_PROFILES),
  } } } });
  assert.equal(await P.ensurePresetsSaved(), true);
  assert.deepEqual([state.globalPresets.executor_codex.label, state.presets.executor_codex.label, state.serverPresetRevision],
    ["server-executor_codex", "server-executor_codex", 9]);
  assert.deepEqual(saves().map(s => [s.scope, s.expectedPresetRevision]), [["global", 4]]);
  assert.equal(byId("global-preset-save-status").dataset.state, "saved");
});

test("同项目双会话的透传状态与接管开关独立", () => {
  state.projectConfig = S.normalizeProjectConfig(cfgOf(A, { enabled: true, enabledCustomized: true }));
  const policy = { rootConversationId: "other", orchestrationMode: "passthrough", nativePassthrough: true, policyRevision: 4 };
  const push = () => stream.ingestStreamPayload({ type: "conversation_policy_updated", rootConversationId: "other", conversationPolicy: policy });
  push();
  assert.deepEqual([S.currentOrchestrationMode(), S.isPassthroughUi(), S.isProjectEnabled()], ["relay", false, true]);
  state.rootConversationId = "other";
  push();
  assert.deepEqual([S.currentOrchestrationMode(), stream.isConversationDispatchEnabled(), S.isProjectEnabled()], ["passthrough", false, true]);
});
test("模式切换采用乐观更新，冲突回滚并保持当前修订号", async () => {
  assert.deepEqual(["simple", "custom:a1", "unknown"].map(id => S.normalizeModeId(id)), ["relay", "complex", "direct"]);
  rpcHandler = (_, params) => {
    assert.equal(S.currentOrchestrationMode(), "complex");
    return { conversationPolicy: { rootConversationId: ROOT, orchestrationMode: params.orchestrationMode, policyRevision: 2 } };
  };
  assert.ok(await composer.handleSetOrchestrationMode("complex"));
  assert.equal(lastRpc("setConversationPolicy").expectedPolicyRevision, 1);
  rpcHandler = () => ({ error: { code: "POLICY_REVISION_CONFLICT" } });
  assert.equal(await composer.handleSetOrchestrationMode("relay"), false);
  assert.deepEqual([S.currentOrchestrationMode(), state.conversationPolicy.policyRevision, state.modeSwitching], ["complex", 2, null]);
});
test("维护官只读，剔除伪宿主和跨组成员，不进入常规派发池", () => {
  const seed = S.seedPreset("curator_codex");
  assert.deepEqual([seed.group, seed.permissionMode, seed.isolation], ["curator", "read-only", "shared"]);
  const presets = { ...state.presets, native: { group: "curator", provider: "antigravity" }, bad: { group: "curator", provider: "host" } };
  const curator = { enabledKeys: ["bad", "native", "curator_codex", "executor_codex", "ghost"], preferredKey: "native" };
  assert.deepEqual(S.normalizeClientModeProfiles({ complex: { curator } }, presets).complex.curator,
    { enabledKeys: ["native", "curator_codex"], preferredKey: "native" });
  assert.ok(!S.listDispatchablePresets("complex").some(p => p.group === "curator"));
  assert.equal(S.preferredCuratorMember().key, "curator_codex");
});
const proposal = (extra = {}) => ({
  id: "sprop_1", status: "pending", preflightOk: true, summary: "<script>x</script>",
  changes: [{ action: "update", path: ".agent-tower/spec/01-business/modes.md", content: "new", preflightOk: true }], ...extra,
});
test("维护提案按项目隔离，预检失败和过期卡不能确认，打回须有反馈，放弃须二次确认", async () => {
  const show = extra => S.applySpecCurationPayload(curation({ pendingProposal: proposal(extra) }));
  for (const status of ["invalid", "conflict"]) {
    const recent = proposal({ status, updatedAt: 10 });
    S.applySpecCurationPayload(curation({ recentProposals: [recent] }));
    assert.equal(S.actionableSpecProposal().status, status);
    assert.equal(await C.confirmSpecProposal(recent.id), false);
    assert.equal(S.applySpecCurationPayload(curation({ workspace: B })), false);
  }
  for (const change of [{ preflightOk: false }, { changes: [] }, { parseError: "invalid" }]) {
    show(change);
    assert.equal(await C.confirmSpecProposal("sprop_1"), false);
  }
  show();
  assert.equal(await C.submitSpecProposalRevise("sprop_1"), false);
  assert.equal(rpcLog.length, 0);
  rpcHandler = () => ({ ok: true, curation: curation(), workspace: A, specs: [] });
  C.updateSpecCurationDraft("feedback", "合并");
  assert.ok(await C.submitSpecProposalRevise("sprop_1"));
  assert.deepEqual(lastRpc("specCuration"), { conversationId: ROOT, workspace: A, cwd: A, action: "revise", proposalId: "sprop_1", feedback: "合并" });
  assert.equal(state.specCurationUi.feedback, "");
  show({ id: "next" });
  assert.equal(await C.dismissSpecProposal("next"), false);
  assert.equal(rpcLog.length, 1);
  assert.ok(await C.dismissSpecProposal("next"));
  assert.equal(lastRpc("specCuration").action, "dismiss");
  show({ id: "final" });
  assert.ok(await C.confirmSpecProposal("final"));
  assert.deepEqual(rpcLog.slice(-2).map(r => r.method), ["specCuration", "listProjectSpecs"]);
  assert.equal(lastRpc("specCuration").action, "confirm");
  show({ id: "conflict" });
  rpcHandler = (_, p) => p.action === "confirm" ? { error: { code: "SPEC_PROPOSAL_CONFLICT" } } : { curation: curation() };
  assert.equal(await C.confirmSpecProposal("conflict"), false);
  rpcLog.length = 0;
  assert.equal(await C.confirmSpecProposal("old"), false);
  assert.equal(rpcLog.length, 0);
});
test("双时钟独立刷新，续期清告警，换回合清脉搏但保留断点", () => {
  const pulse = { idleSeconds: 12, transportIdleSeconds: 2, phase: "tool", waitingOn: "<script>" };
  const thread = seedThread({ livePulse: pulse, activeRunId: "r1", currentRun: { id: "r1", meta: { checkpoint: { stopReason: "lost" } } } });
  const render = livePulse => widgets.renderLivePulseStripHtml({ ...thread, livePulse });
  assert.ok(!render(pulse).includes("<script>"));
  for (const key of ["idleSeconds", "transportIdleSeconds"]) assert.notEqual(render(pulse), render({ ...pulse, [key]: 6 }));
  assert.equal(thread.currentRun.checkpoint.stopReason, "lost");
  const timing = widgets.renderRunTimingsBarHtml({ meta: { timings: { worktreeMs: 380, sessionBoundMs: 1400 } } });
  assert.ok(timing.includes("380ms") && timing.includes("1.4s"));
  thread.hydrated = true;
  const inc = { id: "r1-budget", kind: "budget_warning", status: "open", threadId: thread.id, runId: "r1" };
  const livePulse = { budgetWarned: true, phase: "reasoning", autoStopInSeconds: 300 };
  stream.ingestStreamPayload({ type: "health_incident", rootConversationId: ROOT, threadId: thread.id,
    thread: { id: thread.id, livePulse }, incident: inc });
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

test("告警横幅续期、只走原生轻推、优雅停止均绑定正确回合", async () => {
  const thread = seedThread({ activeRunId: "r1", livePulse: { supportsNativeSteer: true } });
  const incident = { id: "inc", threadId: "t1", runId: "r1", type: "budget_warning", status: "open" };
  state.healthIncidents = [incident];
  composer.renderWatchdogIncidentsBanner();
  rpcHandler = method => ({ dismissHealthIncident: { extended: true, budgetMs: 6300000, incidents: [] },
    sendToThread: { action: "steered_live" }, cancelTask: { cancelled: true, runId: "r1" } })[method];
  for (const incAction of ["extend", "nudge", "stop"]) {
    const dataset = { incAction, incId: "inc", incThread: thread.id, incRun: "r1" };
    byId("watchdog-incidents-banner").listeners.click({ target: { closest: () => ({ dataset }) } });
    await flush();
  }
  assert.deepEqual(rpcLog.map(r => r.method), ["dismissHealthIncident", "sendToThread", "cancelTask"]);
  const [extend, nudge, stop] = rpcLog.map(r => r.params);
  assert.deepEqual([extend.action, extend.incidentId, extend.threadId, extend.runId, extend.extendMs, extend.conversationId],
    ["extend_budget", "inc", "t1", "r1", 900000, ROOT]);
  assert.deepEqual(state.healthIncidents, []);
  assert.deepEqual([nudge.threadId, nudge.mode, nudge.nativeOnly, stop.threadId, stop.runId, stop.force], ["t1", "nudge", true, "t1", "r1", false]);
  stream.clearInterruptTracker(thread.id);
});
test("轻推不支持或续期触顶均保留当前回合与告警，不自动取消", async () => {
  const thread = seedThread({ activeRunId: "r1", livePulse: { supportsNativeSteer: true } });
  const open = { id: "budget", type: "budget_warning", threadId: "t1", status: "open" };
  state.healthIncidents = [open];
  rpcHandler = method => method === "sendToThread" ? { ok: false, supported: false, action: "native_steer_unsupported" }
    : { ok: false, extended: false, reason: "hard_ceiling", incidents: [open] };
  assert.equal(await composer.handleNudgeHealthThread(thread.id), false);
  assert.equal(await composer.handleExtendHealthBudget(open.id, thread.id, "r1"), false);
  assert.deepEqual([thread.status, thread.activeRunId, toasts.at(-1).kind], ["running", "r1", "info"]);
  assert.deepEqual(state.healthIncidents, [open]);
  assert.deepEqual(rpcLog.map(r => r.method), ["sendToThread", "dismissHealthIncident"]);
});
test("Composer 按真实 Steer 回执提示，未改权限时省略冗余字段，改权限时显式下发", async () => {
  seedThread();
  rpcHandler = () => ({ action: "steered_live" });
  await composer.handleComposerSubmit("steer");
  assert.equal(toasts.at(-1).kind, "success");
  for (const key of ["permissionMode", "runtimeMode", "interactionMode"]) assert.equal(Object.hasOwn(lastSend(), key), false, key);

  byId("comp-prompt-input").value = "切换权限后重启";
  state.composer.permissionMode = "auto";
  rpcHandler = () => ({ action: "steering_restart" });
  await composer.handleComposerSubmit("steer");
  const { permissionMode, runtimeMode, interactionMode } = lastSend();
  assert.deepEqual([permissionMode, runtimeMode, interactionMode], ["auto", "auto", "default"]);
});

test("Composer 实际 queued 时撤销乐观消息、保留流式新增内容、恢复状态并本地归队", async () => {
  const thread = seedThread();
  rpcHandler = () => {
    thread.items.push(N.normalizeTurnItem({ id: "stream-new", type: "assistant_message", text: "请求期间新增输出" }));
    return { action: "queued" };
  };
  await composer.handleComposerSubmit("steer");
  assert.deepEqual(thread.items.map((i) => i.id), ["initial", "stream-new"]);
  assert.equal(thread.status, "running");
  assert.equal(thread.startedAt, 111);
  assert.deepEqual(thread.queue.map((q) => q.text), ["既有排队", "继续修正边界条件"]);
  assert.equal(toasts.at(-1).kind, "info");

  byId("comp-prompt-input").value = "以后端队列为准";
  rpcHandler = () => ({ action: "queued", queue: [{ id: "server-q", message: "服务端队列" }] });
  await composer.handleComposerSubmit("auto");
  assert.deepEqual(thread.queue.map((q) => [q.id, q.text]), [["server-q", "服务端队列"]]);
  assert.equal(thread.items.some((i) => i.text === "以后端队列为准"), false);
});

test("流式预览保留成员行、Steer 与停止按钮的 DOM 引用", () => {
  const thread = seedThread();
  const nodes = () => {
    members.renderMembersView();
    const row = byId("members-roster-list").children[0];
    return [row, ...[".member-row-actions", "[data-focus-composer]", "[data-quick-stop]"].map(s => row.querySelector(s))];
  };
  const before = nodes();
  assert.ok(before.every(Boolean));
  thread.items.push(N.normalizeTurnItem({ id: "stream-1", type: "assistant_message", text: "新内容" }));
  nodes().forEach((node, i) => assert.equal(node, before[i]));
  assert.equal(before[0].querySelector(".member-preview-line").innerHTML, "新内容");
});
test("语义分单合并 Steer、排除排队、归属无 runId 的结论，原生共享 run 按提示分单", () => {
  const message = (id, runId, type, inputIntent) => ({ id, runId, type, inputIntent, text: id });
  const items = [
    message("first", "a", "user_message", "delegate"), message("steer", "b", "user_message", "steer"),
    message("next", "c", "user_message", "delegate"), message("note", "c", "assistant_message"),
    message("tool", "c", "tool_call"), message("final", undefined, "assistant_message"),
  ];
  const recentRuns = ["a", "b", "q", "c"].map((id, ordinal) => ({ id, ordinal: ordinal + 1,
    status: id === "q" ? "queued" : id === "c" ? "running" : "completed", inputIntent: id === "b" ? "steering_restart" : "delegate" }));
  const orders = N.groupThreadWorkOrders(seedThread({ activeRunId: "c", items, recentRuns }));
  assert.deepEqual(orders.map(o => o.runIds), [["a", "b"], ["c"]]);
  assert.deepEqual([orders[0].steerItems[0].id, orders[1].intermediateNotes[0].id, orders[1].conclusionItems[0].id], ["steer", "note", "final"]);
  const native = seedThread({ isSwarmMember: true, activeRunId: "a", recentRuns: [{ id: "a", status: "running" }],
    items: [items[0], message("again", "a", "user_message"), items.at(-1)] });
  const split = N.groupThreadWorkOrders(native);
  assert.deepEqual(split.map(order => order.promptItem.id), ["first", "again"]);
  assert.equal(split[1].conclusionItems[0].id, "final");
});
test("重试沿用原工单，完成后以结论取代清理工具，过滤历史错误", () => {
  const thread = seedThread({ status: "failed", activeRunId: "r1", recentRuns: [{ id: "r1", status: "failed", inputIntent: "delegate" }],
    items: [{ id: "original", type: "user_message", runId: "r1", inputIntent: "delegate", text: "审查" },
      { id: "old", type: "error", runId: "r1", error: "529" }] });
  const push = (type, extra) => stream.ingestStreamPayload({ type, threadId: thread.id, runId: "r2", ...extra });
  push("run_started", { inputIntent: "retry", userMessage: "重试" });
  const append = item => thread.items.push(N.normalizeTurnItem({ ...item, runId: "r2" }));
  append({ id: "reply", type: "assistant_message", text: "新结论" });
  append({ id: "tool", type: "tool_call", title: "cleanup", status: "completed" });
  const preview = () => {
    members.renderMembersView();
    return byId("members-roster-list").querySelector(".member-preview-line").innerHTML;
  };
  assert.ok(preview().includes("cleanup"));
  push("run_completed", { status: "completed" });
  const orders = N.groupThreadWorkOrders(thread);
  assert.deepEqual(orders.map(o => [o.promptItem.id, o.runIds, o.errorItems]), [["original", ["r1", "r2"], []]]);
  const final = preview();
  assert.ok(final.includes("新结论") && !final.includes("cleanup") && !final.includes("529"));
  append({ id: "new", type: "error", error: "本轮错误" });
  const errors = () => N.groupThreadWorkOrders(thread)[0].errorItems.map(i => i.id);
  assert.deepEqual(errors(), ["new"]);
  thread.status = "failed";
  assert.deepEqual(errors(), ["old", "new"]);
});
test("原生黑板快照保留外部帖，SSE 在途拉取后补拉最新完结结果", async () => {
  const thread = seedThread();
  const native = seedThread({ id: "native", isNativeHost: true, isSwarmMember: true });
  const externalPost = N.normalizeBoardMessage({ source: "orchestrator-result", threadId: thread.id, text: "已有结论" });
  state.boardMessages = [N.normalizeBoardMessage({ text: "原生旧帖" }), externalPost];
  state.boardSig = "旧签名";
  const snapshot = (messages) => stream.ingestStreamPayload({ type: "swarm_snapshot", swarm: { rootConversationId: ROOT, messages } });
  snapshot([{ text: "原生新帖" }]);
  assert.deepEqual(state.boardMessages.map((post) => post.text), ["原生新帖", "已有结论"]);
  assert.equal(state.boardSig, "");
  snapshot([]);
  assert.deepEqual(state.boardMessages, [externalPost]);

  const requests = [], first = Promise.withResolvers();
  getHandler = url => requests.push(url) === 1 ? first.promise : { boardMessages: [{ ...externalPost, text: "新结论" }], boardSig: "new" };
  state.connMode = "sse";
  const push = (type, t) => stream.ingestStreamPayload({ type, threadId: t.id, runId: "run", status: type === "run_completed" ? "completed" : "running" });
  push("run_started", native);
  assert.equal(requests.length, 0);
  push("run_started", thread);
  push("run_completed", thread);
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0], "https://example.org").searchParams.get("conversationId"), ROOT);
  first.resolve({ boardMessages: [{ ...externalPost, text: "过期" }] });
  await flush();
  assert.deepEqual([requests.length, state.boardMessages[0].text, state.boardSig], [2, "新结论", "new"]);
});
function resetSession() {
  resetAll();
  state.projectConfig = S.normalizeProjectConfig(cfgRaw());
  Object.assign(state, { systemUpdateBusy: "", projectExternalSessionSaving: "", selectedThreadId: "", manualTarget: false });
  Object.assign(state.dispatchSelection, { provider: "codex", model: "gpt-6.2-sol", effort: "high", permissionMode: "full-access" });
  const fields = { prompt: "指令", title: "任务", role: "implementation", perm: "full-access", isolation: "shared", cwd: A };
  for (const [key, value] of Object.entries(fields)) byId("disp-" + key).value = value;
}
const cfgRaw = (workspace = A, extra = {}) => cfgOf(workspace, {
  rosterRevision: 7, externalSessionMode: "inherit", externalSessionVisible: false, externalSessionCustomized: false, ...extra,
});
test("外部会话开关按作用域保存，失败回滚，拒绝无效或未绑定项目设置", async () => {
  resetSession();
  rpcHandler = (_, p) => p.scope === "global"
    ? { settings: { defaultExternalSessionVisible: true, autoCheckUpdates: p.autoCheckUpdates ?? true } }
    : { projectConfig: cfgRaw(A, { externalSessionMode: p.projectExternalSessionMode, externalSessionCustomized: true }) };
  assert.ok(await actions.toggleDefaultExternalSessionVisible());
  assert.ok(lastRpc("saveSettings").defaultExternalSessionVisible && state.defaultExternalSessionVisible);
  assert.ok(await actions.toggleAutoCheckUpdates());
  assert.equal(state.autoCheckUpdates, false);
  assert.ok(await actions.setProjectExternalSessionMode("visible"));
  const save = lastRpc("saveSettings");
  assert.deepEqual([save.scope, save.workspace, save.projectExternalSessionMode, save.rosterRevision], ["project", A, "visible", undefined]);
  assert.equal(state.projectConfig.rosterRevision, 7);
  assert.equal(state.projectConfig.externalSessionCustomized, true);

  resetSession();
  rpcHandler = () => ({ error: { code: "X", message: "保存失败" } });
  assert.equal(await actions.toggleDefaultExternalSessionVisible(), false);
  assert.equal(state.defaultExternalSessionVisible, false);

  assert.equal(await actions.setProjectExternalSessionMode("visible"), false);
  assert.equal(state.projectConfig.externalSessionMode, "inherit");
  const count = rpcLog.length;
  assert.equal(await actions.setProjectExternalSessionMode("bogus"), false);
  state.conversationUnbound = true;
  assert.equal(await actions.setProjectExternalSessionMode("hidden"), false);
  assert.equal(rpcLog.length, count);
});

test("新建、续聊、单人及并行派单省略未选中的 ephemeral，选中则显式传 true", async () => {
  for (const mode of ["new", "continue", "single", "thread", "batch"]) for (const checked of [false, true]) {
    resetSession();
    byId("comp-ephemeral-chk").checked = byId("disp-ephemeral-chk").checked = checked;
    rpcHandler = () => ({ bypassed: true, action: "steered_live" });
    let method = "launchThread";
    if (mode === "new" || mode === "continue") {
      if (mode === "continue") {
        state.selectedThreadId = seedThread().id;
        state.manualTarget = true;
        if (!checked) method = "sendToThread";
      }
      await composer.handleComposerSubmit(mode === "new" ? "auto" : "steer");
      if (checked) assert.equal(lastSend(), undefined);
    } else {
      state.dispatchMode = mode;
      method = { single: "delegateTask", thread: "launchThread", batch: "delegateParallelBatch" }[mode];
      state.batchDrafts = [{ ...state.dispatchSelection, title: "任务", prompt: "指令", role: "implementation", isolation: "shared" }];
      await modals.submitDispatchDrawer();
    }
    const params = lastRpc(method);
    for (const item of [params, ...(mode === "batch" ? params.tasks : [])]) {
      assert.equal(Object.hasOwn(item, "ephemeral"), checked);
      if (checked) assert.equal(item.ephemeral, true);
    }
  }
});
const available = { state: "available", currentVersion: "0.3.3", latestVersion: "0.3.3.1",
  hasUpdate: true, installOrigin: "zip", autoUpdateSupported: true };
test("更新与回滚需要二次确认，取消只允许一次，校验失败不进入切换", async () => {
  const unsafe = N.normalizeSystemUpdate({ releaseUrl: "javascript:alert(1)", hasUpdate: 1, lastCheckedAt: -1 });
  assert.deepEqual([unsafe.releaseUrl, unsafe.hasUpdate, unsafe.lastCheckedAt], ["", false, 0]);
  resetSession();
  state.systemUpdate = N.normalizeSystemUpdate(available);
  rpcHandler = (_, p) => ({ apply: { ...available, state: "quiescing", cancellable: true },
    cancelCutover: { ...available, cancellable: false }, rollback: { state: "rolling_back" } })[p.action];
  assert.equal(await actions.applySystemUpdate(), false);
  assert.equal(rpcLog.length, 0);
  assert.ok(await actions.applySystemUpdate());
  assert.deepEqual([lastRpc("systemUpdate").version, state.systemUpdate.state], [available.latestVersion, "quiescing"]);
  assert.ok(await actions.cancelSystemUpdate());
  assert.equal(await actions.cancelSystemUpdate(), false);
  state.systemUpdate = N.normalizeSystemUpdate({ state: "up_to_date", currentVersion: available.latestVersion,
    rollback: { available: true, version: available.currentVersion, rollbackSafe: true } });
  assert.equal(await actions.rollbackSystemUpdate(), false);
  assert.deepEqual(rpcLog.map(r => r.params.action), ["apply", "cancelCutover"]);
  assert.ok(await actions.rollbackSystemUpdate());
  assert.deepEqual([lastRpc("systemUpdate").action, state.systemUpdate.state], ["rollback", "rolling_back"]);
  state.systemUpdate = N.normalizeSystemUpdate(available);
  rpcHandler = () => ({ error: { code: "UPDATE_CHECKSUM_MISMATCH" } });
  assert.equal(await actions.applySystemUpdate(), false);
  assert.equal(await actions.applySystemUpdate(), false);
  assert.equal(toasts.at(-1).kind, "error");
});
test("下载先返回、取消回执后到，面板仍可立即再次检测", async () => {
  resetSession();
  state.systemUpdate = N.normalizeSystemUpdate(available);
  const apply = Promise.withResolvers(), cancel = Promise.withResolvers();
  rpcHandler = (_method, { action }) => ({ apply: apply.promise, cancelCutover: cancel.promise })[action] ?? available;
  await actions.applySystemUpdate();
  const applying = actions.applySystemUpdate();
  state.systemUpdate = N.normalizeSystemUpdate({ ...available, state: "downloading", cancellable: true });
  const cancelling = actions.cancelSystemUpdate();
  apply.resolve(available);
  await applying;
  cancel.resolve({ ...available, state: "downloading", cancellable: false });
  await cancelling;
  assert.equal(state.systemUpdate.state, "available");
  assert.equal(await actions.checkSystemUpdates(), true);
});
test("扩展模型禁用、探测结果、参数往返与模板", () => {
  for (const id of ["qwen-code", "gemini-cli"]) assert.deepEqual(S.BUILTIN_EXTENSION_TEMPLATES_UI.find(t => t.id === id).args, ["--acp"]);
  const { normalizeProvidersCatalog, extensionArgsText } = N;
  const { parseArgsInput, renderExtRowHtml } = C;
  for (const protocol of ["acp", "zcode"]) {
    const args = ["--config", "D:/Program Files/Agent/config.json", "--profile", "acp"];
    assert.deepEqual(parseArgsInput(extensionArgsText({ protocol, args, argsTemplate: "old" })), args);
  }
  for (const argsTemplate of ['', '--model {{model}} --ask "prefix {{prompt}}"']) {
    assert.equal(extensionArgsText({ protocol: "cli", args: ["stale"], argsTemplate }), argsTemplate);
  }
  const html = renderExtRowHtml({ id: "dsh", command: '"><img src=x>', args: ['<script>'], binaryPath: '" onfocus="x' });
  assert.doesNotMatch(html, /<img|<script>|" onfocus="/);

  const saved = [{ id: "dsh", models: [{ id: "old" }, { id: "off" }] }];
  const raw = { id: "dsh", protocol: "acp", binarySource: "desktop", binaryPath: "masked",
    args: ["--profile", "acp"], argsTemplate: "old", probedAt: 1234, probeError: "offline", probeStale: true };
  for (const models of [[], [{ id: "off", enabled: false }], [{ id: "live" }, { id: "off", enabled: false }]]) {
    const [provider] = normalizeProvidersCatalog([{ ...raw, models }], saved);
    assert.deepEqual(provider.models.map(m => m.id), models.length === 2 ? ["live"] : []);
    for (const key of ["binarySource", "binaryPath", "args", "probedAt", "probeError", "probeStale"]) assert.deepEqual(provider[key], raw[key]);
    assert.equal(provider.argsTemplate, "--profile acp");
  }
  assert.deepEqual(normalizeProvidersCatalog([raw], [{ ...saved[0], enabled: false }]), []);
  assert.deepEqual(normalizeProvidersCatalog([raw], saved)[0].models.map(m => m.id), ["old", "off"]);
});
test("已选禁用模型不得作为手填项回流，仍允许真正的自定义 ID", () => {
  const saved = [{ id: "dsh", models: [{ id: "off", enabled: false }, { id: "live" }] }];
  for (const raw of [[], saved, [{ id: "dsh", models: ["live", "off"] }]]) {
    state.providers = N.normalizeProvidersCatalog(raw, saved);
    const selected = { provider: "dsh", model: "off" };
    assert.ok(!presetOptions(selected, "model").some(o => o.value === "off"));
    reconcileModelSelection(selected);
    assert.equal(selected.model, "live");
    assert.ok(presetOptions({ ...selected, model: "manual" }, "model").some(o => o.value === "manual"));
  }
});
test("扩展加载合并并发请求，失败不循环拉取，手动刷新可恢复", async () => {
  rpcHandler = () => ({ error: { code: "OFFLINE" } });
  const pending = C.ensureExtensionProvidersLoaded({ auto: true });
  assert.equal(C.ensureExtensionProvidersLoaded({ auto: true }), pending);
  assert.equal(await pending, false);
  assert.equal(await C.ensureExtensionProvidersLoaded({ auto: true }), false);
  assert.equal(rpcLog.length, 1);
  rpcHandler = () => ({ templates: [], providers: [] });
  assert.ok(await C.ensureExtensionProvidersLoaded());
  assert.ok(await C.ensureExtensionProvidersLoaded());
  assert.ok(await C.refreshExtensionProviders(false));
  assert.deepEqual(rpcLog.filter(r => r.method === "listExtensionProviders").map(r => !!r.params.refresh), [false, false, true]);
});

test("工具首帧、已水合的工具和结束预览共用同一条完整输出", () => {
  const thread = seedThread({ items: [], hydrated: true });
  const send = fields => stream.ingestStreamPayload({ type: "tool_call", threadId: thread.id,
    runId: "run-1", itemId: "item_tool_run-1_tc", toolCallId: "tc", kind: "execute", ...fields });
  const first = "首".repeat(4096);
  send({ outputDelta: first });
  assert.equal(thread.items[0].output.length, first.length);
  send({ outputDelta: "末尾" });
  send({ status: "completed", output: first, outputTruncated: true });
  assert.equal(thread.items[0].output.slice(-2), "末尾");
  thread.items = [N.normalizeTurnItem({ id: "item_tool_run-1_tc", type: "tool_call", output: "已有", runId: "run-1" })];
  send({ outputDelta: "追加" });
  assert.deepEqual(thread.items.map(i => i.output), ["已有追加"]);
  send({ outputDelta: "追加", outputOffset: 2 });
  assert.equal(thread.items[0].output, "已有追加", "快照已经包含的轮询增量不能重复拼接");
});

test("单帧大工具输出和补丁在展开详情时回读原件", async () => {
  const thread = seedThread({ items: [], hydrated: true });
  const id = "item_tool_run-1_large";
  stream.ingestStreamPayload({ type: "tool_call", threadId: thread.id, runId: "run-1", itemId: id, toolCallId: "large",
    status: "completed", output: "头", outputTruncated: true, diff: "+", diffTruncated: true });
  rpcHandler = (method, params) => ({ item: { id: params.itemId, output: "头尾", diff: "+修改", rawInput: { path: "x" } } });
  await stream.hydrateNativeDetails(thread.id, thread.items);
  assert.equal(thread.items[0].output, "头尾");
  assert.equal(thread.items[0].diff, "+修改");
  assert.equal(lastRpc("readThread").itemId, id);
});

test("同轮瘦摘要保留工单提示词，换轮和清空不沿用", () => {
  const thread = seedThread({ items: [], recentRuns: [], currentRun: { id: "run-1", prompt: "原始任务", status: "running" } });
  const update = currentRun => stream.reconcileThreadDigest([{ id: thread.id, currentRun }]);
  update({ id: "run-1", status: "running", timings: { totalMs: 12 } });
  assert.equal(N.groupThreadWorkOrders(thread).at(-1).promptItem?.text, "原始任务");
  assert.equal(thread.currentRun.timings.totalMs, 12);
  update({ id: "run-2", status: "running" });
  assert.equal(thread.currentRun.prompt, "");
  update(null);
  assert.equal(thread.currentRun, null);
});

test("httpGetJson 在 !res.ok、json 超时与竞速超时时取消响应流，成功不取消", async () => {
  const origFetch = window.sidecar.fetch;
  const keepAlive = nativeSetTimeout(() => {}, 5000);
  let cancels = 0, lateCancels = 0, successCancels = 0;
  try {
    window.sidecar.fetch = async () => ({
      ok: false, status: 503, body: { cancel: () => { cancels++; } }, json: async () => ({}),
    });
    await assert.rejects(httpGetJson("api/events", {}, { timeoutMs: 1000 }), err => err?.status === 503);
    assert.equal(cancels, 1, "!res.ok 必须取消响应体");

    window.sidecar.fetch = async () => ({
      ok: true, status: 200, body: { cancel: () => { cancels++; return Promise.resolve(); } }, json: () => new Promise(() => {}),
    });
    await assert.rejects(httpGetJson("api/events", {}, { timeoutMs: 30 }), err => err?.code === "REQUEST_TIMEOUT");
    assert.equal(cancels, 2, "res.json() 超时必须取消响应体");

    window.sidecar.fetch = async () => ({
      ok: true, body: { cancel: () => new Promise(() => {}) }, json: () => new Promise(() => {}),
    });
    await assert.rejects(Promise.race([
      httpGetJson("api/events", {}, { timeoutMs: 20 }),
      new Promise(resolve => setTimeout(resolve, 300)),
    ]), err => err?.code === "REQUEST_TIMEOUT", "挂起的 cancel 不得阻塞硬超时");

    window.sidecar.fetch = () => new Promise(resolve => {
      nativeSetTimeout(() => resolve({
        ok: true, status: 200, body: { cancel: () => { lateCancels++; return Promise.resolve(); } }, json: async () => ({}),
      }), 60);
    });
    await assert.rejects(httpGetJson("api/events", {}, { timeoutMs: 20 }), err => err?.code === "REQUEST_TIMEOUT");
    await new Promise(r => nativeSetTimeout(r, 100));
    assert.equal(lateCancels, 1, "竞速超时后才到达的响应也必须取消响应体");
    window.sidecar.fetch = (_, { signal }) => new Promise(resolve => {
      signal.addEventListener("abort", () => resolve({
        ok: true, body: { cancel: () => { lateCancels++; } }, json: async () => ({}),
      }), { once: true });
    });
    await assert.rejects(httpGetJson("api/events", {}, { timeoutMs: 20 }), err => err?.code === "REQUEST_TIMEOUT");
    assert.equal(lateCancels, 2, "abort 同步唤醒的迟到响应仍须取消");

    window.sidecar.fetch = async () => ({
      ok: true, status: 200, body: { cancel: () => { successCancels++; } }, json: async () => ({ ok: true }),
    });
    assert.deepEqual(await httpGetJson("api/events", {}, { timeoutMs: 1000 }), { ok: true });
    assert.equal(successCancels, 0, "正常读完的响应不得取消");
  } finally {
    clearTimeout(keepAlive);
    window.sidecar.fetch = origFetch;
  }
});

test("轮询连续失败按 2000→4000→6000 有界退避，成功清零并恢复 250/1200 节奏", async t => {
  const timers = new Map();
  let seq = 0;
  t.mock.method(globalThis, "setTimeout", (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; });
  t.mock.method(globalThis, "clearTimeout", (id) => { timers.delete(id); });
  let failMode = true, hasActive = false;
  getHandler = async (url) => {
    if (String(url).startsWith("api/bootstrap")) {
      return { threads: [], activeRuns: [], pendingRequests: [], worktrees: [], boardMessages: [], rootConversationId: ROOT, workspace: state.workspace };
    }
    if (failMode) throw new Error("simulated poll failure");
    return {
      events: [], latestSeq: state.latestSeq, nextSeq: state.latestSeq, hasActiveRuns: hasActive,
      rootConversationId: ROOT, boardUnchanged: true, boardSig: state.boardSig || "sig", workspace: state.workspace,
    };
  };
  const stepPoll = async () => {
    await flush();
    const entries = [...timers.entries()];
    assert.equal(entries.length, 1, `应只剩一个轮询定时器，实际 ${entries.map(([, v]) => v.ms).join(",")}`);
    const [id, entry] = entries[0];
    timers.delete(id);
    await entry.fn();
    await flush();
    await flush();
    const next = [...timers.values()];
    assert.equal(next.length, 1, `步进后应只剩一个轮询定时器，实际 ${next.map(v => v.ms).join(",")}`);
    return next[0].ms;
  };
  try {
    state.latestAssetHash = "";
    state.loadedAssetHash = "";
    assert.equal(state.activeConversationId, ROOT);
    assert.equal(state.sse, null);
    stream.connectRealtimeStream();
    assert.equal([...timers.values()][0].ms, 250, "内嵌首轮轮询 250ms");
    assert.equal(await stepPoll(), 2000);
    assert.equal(await stepPoll(), 4000);
    assert.equal(await stepPoll(), 6000);
    assert.equal(await stepPoll(), 6000, "连续失败退避封顶 6000ms");

    failMode = false;
    hasActive = false;
    assert.equal(await stepPoll(), 1200, "成功后清零并立即恢复空闲 1200ms 节奏");
    assert.equal(state.connMode, "poll");

    failMode = true;
    assert.equal(await stepPoll(), 2000, "成功清零后再次失败从 2000ms 重新退避");

    failMode = false;
    hasActive = true;
    assert.equal(await stepPoll(), 250, "成功且活跃时恢复 250ms 节奏");
    getHandler = async () => { state.conversationEpoch++; throw new Error("旧会话迟到的失败"); };
    assert.equal(await stepPoll(), 250);
    assert.equal(state.connMode, "poll");
  } finally {
    timers.clear();
    t.mock.restoreAll();
    state.pollTimer = null;
    state.pollInFlight = false;
    state.sse = null;
    state.connMode = "poll";
  }
});
