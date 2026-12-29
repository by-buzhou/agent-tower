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
import * as boardView from "../../sidecars/studio/ui/board-view.js";
import * as worktreeView from "../../sidecars/studio/ui/worktree-view.js";
import { bindGlobalEvents } from "../../sidecars/studio/ui/events.js";
import { checkAssetUpdate, httpGetJson, relayHostActionPrompts, rpcCall } from "../../sidecars/studio/ui/net.js";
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
    appendChild(child) { if (id === "toast-container") toasts.push({ kind: child.className.split(/\s+/).at(-1), text: child.textContent }); },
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
globalThis.document = { addEventListener() {}, activeElement: null, documentElement: { dataset: {} }, body: { append() {} },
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

test("未绑定时不自动提交旧草稿，恢复的项目草稿在切换前锁定原项目", async () => {
  resetAll("");
  const key = "at-preset-field-drafts:/";
  store.set(key, JSON.stringify({ reviewer: { label: "旧版草稿" } }));
  P.restorePresetDrafts();
  assert.equal(P.hasPendingPresetChanges(), false);
  assert.ok(store.has(key));
  state.workspace = A;
  store.set(key + "|f:/proj-a", JSON.stringify({ reviewer: { label: "A 草稿" } }));
  P.restorePresetDrafts();
  assert.equal(P.hasPendingPresetChanges(), true);
  switchProject(B, 3, "B");
  await flush();
  assert.deepEqual(saves().map(p => [p.scope, p.workspace, p.presets.reviewer.label]), [["project", A, "A 草稿"]]);
  assert.equal(state.presets.reviewer.label, "B-reviewer");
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
  state.presets.native = { key: "native", ...presets.native, label: "原生维护" };
  state.modeProfiles.complex.curator = { enabledKeys: ["native", "curator_codex"], preferredKey: null };
  assert.equal(S.preferredCuratorMember().key, "native", "无星标时按后端勾选顺序展示维护官");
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
  byId("comp-prompt-input").value = "排队时当前回合刚好结束";
  rpcHandler = () => {
    thread.status = "completed";
    return { action: "queued" };
  };
  await composer.handleComposerSubmit("queue");
  assert.equal(thread.status, "completed", "排队回执不得覆盖刚到的终态");
});

test("Composer 保存阵容期间不重复发送、不把旧指令转投新目标", async () => {
  seedThread();
  rpcHandler = () => ({ action: "steered_live" });
  await Promise.all([composer.handleComposerSubmit("steer"), composer.handleComposerSubmit("steer")]);
  assert.equal(rpcLog.filter(r => r.method === "sendToThread").length, 1);
  byId("comp-prompt-input").value = "给原成员";
  const sending = composer.handleComposerSubmit("steer");
  state.selectedThreadId = "";
  await sending;
  assert.equal(lastRpc("launchThread"), undefined);
  assert.equal(byId("comp-prompt-input").value, "给原成员");
});

test("发送期间切到另一位收件人，迟到回执不收起新面板，目标消失也不误新建", async () => {
  seedThread();
  seedThread({ id: "t2", status: "completed", memberName: "乙" });
  composer.focusThreadInComposer("t1");
  let finish;
  rpcHandler = () => new Promise(resolve => { finish = resolve; });
  const sending = composer.handleComposerSubmit("steer");
  await flush();
  composer.focusThreadInComposer("t2");
  finish({ action: "steered_live" });
  await sending;
  assert.equal(state.composerExpanded, true);
  assert.equal(state.selectedThreadId, "t2");
  assert.ok(byId("comp-target-heading").textContent.startsWith("继续对话"));
  state.threadsMap.delete("t2");
  byId("comp-prompt-input").value = "给乙的消息";
  rpcHandler = () => ({});
  await composer.handleComposerSubmit("auto");
  assert.equal(lastRpc("launchThread"), undefined);
  assert.equal(byId("comp-prompt-input").value, "给乙的消息");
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

test("新建与续聊省略未选中的 ephemeral，选中则显式传 true", async () => {
  for (const mode of ["new", "continue"]) for (const checked of [false, true]) {
    resetSession();
    byId("comp-ephemeral-chk").checked = checked;
    rpcHandler = () => ({ bypassed: true, action: "steered_live" });
    let method = "launchThread";
    if (mode === "continue") {
      state.selectedThreadId = seedThread().id;
      state.manualTarget = true;
      if (!checked) method = "sendToThread";
    }
    await composer.handleComposerSubmit(mode === "new" ? "auto" : "steer");
    if (checked) assert.equal(lastSend(), undefined);
    const params = lastRpc(method);
    assert.equal(Object.hasOwn(params, "ephemeral"), checked);
    if (checked) assert.equal(params.ephemeral, true);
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

test("backgroundExternalWait 状态同步、开关 aria-checked 渲染、保存回写与点击事件", async () => {
  resetSession();
  assert.equal(state.backgroundExternalWait, false);
  assert.equal(state.backgroundExternalWaitSaving, null);

  stream.ingestStreamPayload({ type: "settings_updated", scope: "global", settings: { backgroundExternalWait: true } });
  assert.equal(state.backgroundExternalWait, true);
  N.applySessionAndUpdatePayload({ settings: { backgroundExternalWait: "not-bool" } });
  assert.equal(state.backgroundExternalWait, true);

  state.backgroundExternalWait = false;
  state.backgroundExternalWaitSaving = null;
  C.renderBackgroundExternalWaitSwitch();
  const sw = byId("btn-background-external-wait");
  assert.equal(sw.getAttribute("aria-checked"), "false");
  assert.equal(sw.classList.contains("is-on"), false);
  assert.equal(sw.disabled, false);
  assert.equal(sw.getAttribute("aria-busy"), "false");

  state.backgroundExternalWait = true;
  C.renderBackgroundExternalWaitSwitch();
  assert.equal(sw.getAttribute("aria-checked"), "true");
  assert.equal(sw.classList.contains("is-on"), true);

  state.backgroundExternalWaitSaving = false;
  C.renderBackgroundExternalWaitSwitch();
  assert.equal(sw.getAttribute("aria-checked"), "false");
  assert.equal(sw.disabled, true);
  assert.equal(sw.getAttribute("aria-busy"), "true");
  state.backgroundExternalWaitSaving = null;

  resetSession();
  rpcHandler = (_method, p) => ({ settings: { backgroundExternalWait: p.backgroundExternalWait } });
  assert.equal(await actions.toggleBackgroundExternalWait(), true);
  assert.deepEqual([lastRpc("saveSettings").scope, lastRpc("saveSettings").backgroundExternalWait], ["global", true]);
  assert.equal(state.backgroundExternalWait, true);
  assert.equal(state.backgroundExternalWaitSaving, null);
  assert.equal(byId("background-external-wait-save-status").textContent, "已保存 ✓");

  const click = sw.listeners.click;
  assert.equal(typeof click, "function");
  click();
  await flush();
  assert.equal(state.backgroundExternalWait, false);
  assert.deepEqual([lastRpc("saveSettings").scope, lastRpc("saveSettings").backgroundExternalWait], ["global", false]);
  C.renderBackgroundExternalWaitSwitch();
  assert.equal(sw.getAttribute("aria-checked"), "false");

  rpcHandler = () => ({ error: { code: "SAVE_FAIL", message: "写入失败" } });
  assert.equal(await actions.toggleBackgroundExternalWait(), false);
  assert.equal(state.backgroundExternalWait, false);
  assert.match(byId("background-external-wait-save-status").textContent, /^保存失败/);

  const pending = Promise.withResolvers();
  rpcHandler = () => pending.promise;
  const saveWait = actions.toggleBackgroundExternalWait();
  const before = rpcLog.length;
  assert.equal(await actions.toggleBackgroundExternalWait(), false);
  assert.equal(rpcLog.length, before);
  stream.ingestStreamPayload({ type: "settings_updated", scope: "global", settings: { autoCheckUpdates: false } });
  pending.resolve({ settings: { backgroundExternalWait: true, autoCheckUpdates: true } });
  assert.equal(await saveWait, true);
  assert.equal(state.backgroundExternalWaitSaving, null);
  assert.equal(state.autoCheckUpdates, false, "迟到的保存回执不能覆盖其他开关的新广播");
  rpcHandler = () => ({});
});


const navMod = await import("../../sidecars/studio/ui/nav.js");

function countSubstr(hay, needle) {
  return String(hay || "").split(needle).length - 1;
}

test("版本 A 路由与 setSettingsPane 向后兼容映射、静态 DOM 契约与文件数红线", () => {
  const html = fs.readFileSync(path.join(studioDir, "index.html"), "utf8");
  assert.equal(uiFiles.length, 23, "ui/*.js 保持 23 个模块");
  assert.ok(fs.readFileSync(path.join(studioDir, "app.js"), "utf8").trimEnd().split(/\r?\n/).length <= 300);
  const mainTabsBlock = html.slice(html.indexOf('id="main-view-tabs"'), html.indexOf('</nav>', html.indexOf('id="main-view-tabs"')));
  assert.deepEqual([...mainTabsBlock.matchAll(/data-view="([^"]+)"/g)].map((m) => m[1]), ["board", "settings"]);
  const collabBlock = html.slice(html.indexOf('id="collab-view-tabs"'), html.indexOf('</nav>', html.indexOf('id="collab-view-tabs"')));
  assert.deepEqual([...collabBlock.matchAll(/data-collab-view="([^"]+)"/g)].map((m) => m[1]), ["current", "record"]);
  assert.ok(!html.includes('id="btn-board-dispatch"'), "看板工具栏重复派发按钮已清理");
  assert.ok(!html.includes("fonts.googleapis.com"), "不引入外部字体 CDN");
  const requiredIds = [
    "main-view-tabs", "topbar-mode-seg", "btn-conv-dispatch-toggle", "conv-mode-popover",
    "btn-topbar-more", "topbar-more-popover", "conn-live-badge", "token-popover", "hdr-telemetry-brief", "btn-refresh-all",
    "btn-copy-studio-url", "btn-theme-toggle", "topbar-update-badge", "settings-search-input", "settings-subnav",
    "btn-settings-mobile-back", "preset-save-status", "global-preset-save-status", "project-unbound-state", "btn-unbound-goto-global",
    "btn-project-enabled", "project-external-session-seg", "btn-settings-toggle-dispatch", "project-specs-section",
    "btn-spec-curation-auto", "spec-curation-panel", "project-specs-body", "spec-quota-details", "spec-template-archive-details",
    "btn-sync-roster-to-global", "btn-reset-roster-to-global", "btn-reset-presets", "btn-init-project-specs",
    "runtime-cache-section", "sel-default-dispatch-mode", "default-dispatch-seg", "btn-default-project-enabled",
    "btn-default-spec-enabled", "btn-default-external-session-visible", "role-presets-grid", "global-role-presets-grid",
    "catalog-search-input", "btn-refresh-extensions", "btn-reload-capabilities", "btn-open-ext-wizard", "engine-workbench",
    "btn-background-external-wait", "lbl-background-external-wait", "background-external-wait-desc", "background-external-wait-save-status",
    "theme-mode-seg", "system-update-section", "system-update-progress", "studio-build-tag",
    "comp-prompt-input", "composer-bar", "btn-composer-expand", "btn-composer-collapse", "composer-config-popover",
    "btn-quick-mode-assign", "btn-collab-search", "btn-collab-queue", "record-subnav", "current-workbench-root",
    "comp-target-heading", "btn-composer-close", "record-activity-panel", "current-workbench-panel",
  ];
  for (const id of requiredIds) assert.ok(html.includes(`id="${id}"`), `缺少静态 ID ${id}`);
  const allIds = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(allIds).size, allIds.length, "静态 HTML 不得有重复 ID");
  for (const p of S.SETTINGS_PANES) assert.ok(html.includes(`id="settings-pane-${p}"`), `缺少分区容器 ${p}`);

  resetAll();
  navMod.setActiveView("global");
  composer.renderMainViewTabs();
  assert.equal(state.activeView, "settings");
  assert.equal(state.settingsPane, "global_defaults");
  assert.equal(state.settingsScope, "global");
  assert.equal(byId("studio-app").dataset.view, "settings");
  assert.equal(byId("view-settings").hidden, false);
  assert.equal(byId("view-global").hidden, true);

  navMod.setActiveView("diff");
  assert.equal(state.activeView, "diff");
  assert.equal(state.collabView, "diff");
  assert.equal(state.collabTab, "record");
  assert.equal(state.recordTab, "changes");
  navMod.setActiveView("members");
  assert.equal(state.activeView, "members");
  assert.equal(state.collabTab, "record");
  assert.equal(state.recordTab, "members");
  navMod.setActiveView("board");
  assert.equal(state.activeView, "board");
  assert.equal(state.collabTab, "current");
  navMod.setActiveView("settings");
  composer.renderMainViewTabs();
  assert.equal(state.activeView, "settings");
  assert.equal(state.settingsMobileDetail, false);

  const aliases = {
    roles: "project_members", project: "project_spec", cache: "project_storage",
    general: "global_defaults", "global-roles": "global_members", extensions: "app_engines", catalog: "app_engines",
  };
  for (const [legacy, canonical] of Object.entries(aliases)) {
    C.setSettingsPane(legacy);
    assert.equal(state.settingsPane, canonical, legacy + " 映射失败");
    assert.equal(state.activeView, "settings");
  }
  const scopes = { project: "project", global: "global", app: "app" };
  for (const pane of S.SETTINGS_PANES) {
    C.setSettingsPane(pane);
    assert.equal(state.settingsPane, pane);
    assert.equal(state.settingsScope, scopes[S.settingsScopeOf(pane)]);
  }
  const before = state.settingsPane;
  C.setSettingsPane("not-a-pane");
  assert.equal(state.settingsPane, before, "未知 pane 忽略");

  sessionStorage.setItem(S.settingsPaneKey(), "cache");
  assert.equal(S.readStoredSettingsPane(), "project_storage");
  sessionStorage.setItem(S.settingsPaneKey(), "project_members");
  assert.equal(S.readStoredSettingsPane(), "project_members");
  resetAll();
});

test("未绑定项目四页只读空态且零项目 RPC、零跨作用域暗写；全局页正常可用", () => {
  resetAll();
  state.projectConfig = S.normalizeProjectConfig(cfgOf(A, { rosterSource: "global_template", rosterCustomized: false }));
  assert.equal(S.hasBoundProject(), true);
  for (const p of S.PROJECT_SETTINGS_PANES) {
    C.setSettingsPane(p);
    C.renderSettingsView();
    assert.equal(byId("project-unbound-state").hidden, true);
    assert.equal(byId(`settings-pane-${p}`).hidden, false);
  }

  C.openRosterMember("executor_codex");
  C.renderSettingsView();
  assert.ok(byId("role-presets-grid").html.includes("data-ps-key"));
  state.conversationUnbound = true;
  assert.equal(S.hasBoundProject(), false);
  rpcLog.length = 0;
  for (const p of S.PROJECT_SETTINGS_PANES) {
    C.setSettingsPane(p);
    C.renderSettingsView();
    assert.equal(byId("project-unbound-state").hidden, false, `${p} 未绑定空态可见`);
    assert.equal(byId(`settings-pane-${p}`).hidden, true, `${p} 功能容器阻断`);
  }
  assert.equal(rpcLog.filter((r) => ["listProjectSpecs", "getRuntimeCacheStatus", "specCuration", "saveSettings"].includes(r.method)).length, 0,
    "未绑定项目设置页不得发起项目读写 RPC");
  assert.ok(byId("role-presets-grid").html === "" || !byId("role-presets-grid").html.includes("data-ps-key"), "未绑定时不渲染项目成员编辑触发器");

  C.setSettingsPane("global_members");
  C.renderSettingsView();
  assert.equal(byId("project-unbound-state").hidden, true);
  assert.equal(byId("settings-pane-global_members").hidden, false);
  assert.ok(byId("global-role-presets-grid").html.includes("成员列表"));
  assert.equal(byId("global-preset-save-status").hidden, false);
  assert.equal(byId("preset-save-status").hidden, true);

  C.setSettingsPane("global_defaults");
  C.renderSettingsView();
  assert.equal(byId("settings-page-title").textContent, "默认规则");
  resetAll();
});

test("成员实体列表、参数子页共用提示与六维参数、模式分工唯一开关与军师无首选", () => {
  resetAll();
  state.projectConfig = S.normalizeProjectConfig(cfgOf(A, { rosterSource: "global_template", rosterCustomized: false }));
  C.setSettingsPane("project_members");
  C.renderSettingsView();
  const overview = byId("role-presets-grid").html;
  assert.ok(overview.includes("成员列表") && overview.includes("模式分工"));
  assert.ok(overview.includes("规范维护官（不属于任务派发阶段）"));
  assert.ok(overview.includes("前往项目规范 ›"));
  assert.ok(overview.includes("简单模式分工") && overview.includes("复杂模式分工"));
  assert.ok(!overview.includes("data-curation-auto-toggle"), "成员页不得重复自动维护开关");
  assert.ok(!overview.includes("data-mode-stage-toggle"), "成员总览不直接铺阶段开关");
  assert.equal(byId("project-roster-source-badge").textContent, "跟随全局默认");
  assert.equal(byId("project-roster-source-desc").textContent, "本项目首次修改后，将自动保存为独立阵容");
  assert.equal(byId("btn-reset-presets").hidden, true);

  state.rosterView = "member";
  state.rosterMemberKey = "executor_codex";
  C.renderSettingsView();
  const editor = byId("role-presets-grid").html;
  assert.ok(editor.includes("‹ 返回成员与分工"));
  assert.ok(editor.includes("此成员的参数由简单模式和复杂模式共用；修改引擎、模型或权限会同时影响两种模式"));
  assert.ok(editor.includes("标识：") && editor.includes(">executor_codex</code>"));
  assert.ok(editor.includes('data-member-label="executor_codex"') && editor.includes('data-member-description="executor_codex"'));
  for (const field of ["provider", "model", "effort", "permissionMode"]) {
    assert.ok(editor.includes(`data-ps-field="${field}"`), `缺少参数 ${field}`);
  }
  assert.ok(editor.includes('data-ps-seg="executor_codex"'));
  assert.ok(editor.includes('data-member-delete="executor_codex"'));
  const modelOpts = presetOptions(state.presets.executor_codex, "model");
  assert.ok(modelOpts.some((o) => o.value === S.CUSTOM_MODEL_PROMPT_VALUE), "模型下拉保留自定义模型 ID 入口");

  state.rosterMemberKey = "curator_codex";
  C.renderSettingsView();
  const curatorEditor = byId("role-presets-grid").html;
  assert.ok(curatorEditor.includes('data-curator-provider="curator_codex"'));
  assert.ok(curatorEditor.includes('data-curator-locked="permissionMode"') && curatorEditor.includes('data-curator-locked="isolation"'));

  state.rosterView = "mode";
  state.rosterMode = "complex";
  C.renderSettingsView();
  const complexHtml = byId("role-presets-grid").html;
  assert.equal(countSubstr(complexHtml, "data-mode-stage-toggle="), 2, "复杂模式仅军师/评审两个唯一阶段开关");
  assert.ok(complexHtml.includes('data-pool-group="curator"'), "复杂模式分工包含规范维护第四阶段且不增冗余开关");
  assert.ok(!/<button[^>]*data-mode-member-star[^>]*data-mode-group="advisor"/.test(complexHtml), "军师组无首选按钮");
  assert.ok(complexHtml.includes('data-mode-member-star="executor_codex"'));

  state.rosterMode = "relay";
  C.renderSettingsView();
  const relayHtml = byId("role-presets-grid").html;
  assert.equal(countSubstr(relayHtml, "data-mode-stage-toggle="), 0);
  assert.ok(relayHtml.includes('data-pool-group="executor"') && !relayHtml.includes('data-pool-group="reviewer"'));

  C.gotoRolePreset("executor_codex");
  assert.equal(state.settingsPane, "project_members");
  assert.equal(state.rosterView, "member");
  assert.equal(state.rosterMemberKey, "executor_codex");

  C.closeRosterSubpage("project");
  assert.equal(state.rosterView, "overview");
  resetAll();
});

test("顶栏标题与模式直控状态、更多菜单与更新/提案提示圆点、来源条独立态", () => {
  resetAll();
  state.projectName = "演示项目";
  composer.renderHeaderAndTitleBar();
  assert.equal(byId("swarm-title").textContent, "AgentTower");
  assert.equal(byId("swarm-subtitle").textContent, "演示项目");
  assert.equal(byId("swarm-subtitle").hidden, false);
  assert.equal(byId("btn-conv-dispatch-toggle").dataset.mode, "relay");
  assert.equal(byId("conv-dispatch-text").textContent, "说明 ▾");

  state.topbarMoreOpen = true;
  composer.renderHeaderAndTitleBar();
  assert.equal(byId("topbar-more-popover").hidden, false);
  assert.equal(byId("studio-url-box").hidden, false);
  assert.ok(byId("hdr-telemetry-brief").textContent.includes("Tok"));
  state.topbarMoreOpen = false;
  composer.renderHeaderAndTitleBar();
  assert.equal(byId("topbar-more-popover").hidden, true);

  state.activeView = "board";
  state.systemUpdate = { hasUpdate: true, latestVersion: "9.9.9", dismissedVersion: "" };
  composer.renderMainViewTabs();
  assert.equal(byId("tab-settings-dot").hidden, false);
  assert.equal(byId("settings-dot-app_updates").hidden, false);
  state.systemUpdate = { hasUpdate: true, latestVersion: "9.9.9", dismissedVersion: "9.9.9" };
  composer.renderMainViewTabs();
  assert.equal(byId("settings-dot-app_updates").hidden, true);
  state.systemUpdate = { hasUpdate: false };

  state.specCuration = { ...state.specCuration, specEnabled: true, pendingProposal: { id: "p-dot", status: "pending", changes: [] } };
  composer.renderMainViewTabs();
  assert.equal(byId("settings-dot-project_spec").hidden, false);
  assert.equal(byId("tab-settings-dot").hidden, false);
  state.specCuration = { ...state.specCuration, pendingProposal: null };
  composer.renderMainViewTabs();
  assert.equal(byId("settings-dot-project_spec").hidden, true);
  assert.equal(byId("tab-settings-dot").hidden, true);

  state.activeView = "members";
  composer.renderMainViewTabs();
  assert.equal(byId("collab-view-tabs").hidden, false);
  assert.equal(byId("view-members").hidden, false);
  assert.equal(byId("view-settings").hidden, true);
  state.activeView = "settings";
  composer.renderMainViewTabs();
  assert.equal(byId("collab-view-tabs").hidden, true);
  assert.equal(byId("view-global").hidden, true);

  state.activeView = "settings";
  state.settingsPane = "project_members";
  state.projectConfig = S.normalizeProjectConfig(cfgOf(A, { rosterSource: "project", rosterCustomized: true }));
  C.renderSettingsView();
  assert.equal(byId("project-roster-source-badge").textContent, "项目独立阵容");
  assert.equal(byId("project-roster-source-desc").textContent, "不再随全局修改变化");
  assert.equal(byId("settings-page-scope").textContent.includes("仅当前项目"), true);

  C.setSettingsPane("global_members");
  assert.ok(byId("settings-page-scope").textContent.includes("共"));
  assert.ok(byId("settings-page-scope").textContent.includes("模板修订 r"));
  resetAll();
});

test("按需发送面板平时 0px 隐藏，显式纠偏弹出并解耦阅读目标，发送后收起且保留 IME 229 防误发", async () => {
  resetAll();
  seedThread({ status: "running", queue: [{ id: "q1", text: "排队待办 A", createdAt: 120 }] });
  seedThread({ id: "t2", memberName: "另一成员", status: "completed" });
  byId("comp-prompt-input").value = "";
  state.composerExpanded = false;
  state.composerPopoverOpen = false;
  composer.renderComposerState();
  assert.equal(byId("at-composer").hidden, true);
  assert.equal(byId("composer-bar").hidden, true);
  assert.equal(byId("composer-expanded-body").hidden, true);
  assert.equal(byId("btn-composer-expand").hidden, true, "不再渲染常驻收折条");
  assert.equal(byId("at-composer").dataset.collapsed, "true");
  assert.equal(byId("composer-queue-strip").hidden, true);

  state.selectedThreadId = "";
  state.manualTarget = false;
  S.syncActiveTargetThread();
  composer.renderComposerState();
  assert.equal(byId("composer-expanded-body").hidden, true, "自动目标同步不得强行展开底栏");

  composer.focusThreadInComposer("t1", false, "steer");
  assert.equal(state.composerExpanded, true);
  assert.equal(state.selectedThreadId, "t1");
  assert.equal(byId("composer-expanded-body").hidden, false);
  assert.equal(byId("at-composer").hidden, false);
  assert.equal(byId("composer-queue-strip").hidden, false);
  assert.ok(byId("comp-target-heading").textContent.startsWith("纠偏 ·"));
  assert.equal(byId("btn-comp-queue").hidden, false);
  assert.equal(byId("btn-comp-queue").textContent, "加入排队");
  assert.equal(byId("btn-comp-steer").textContent, "立即纠偏");

  byId("comp-prompt-input").value = "已打开面板的私有草稿";
  navMod.openTaskDetail("t2");
  S.syncActiveTargetThread();
  composer.renderComposerState();
  assert.equal(state.taskDetailThreadId, "t2");
  assert.equal(state.selectedThreadId, "t1", "切换查看任务详情不改写已打开面板收件人");
  assert.equal(byId("comp-prompt-input").value, "已打开面板的私有草稿");

  const input = byId("comp-prompt-input");
  const sendsBefore = rpcLog.filter((r) => ["sendToThread", "launchThread"].includes(r.method)).length;
  const evt229 = { key: "Enter", shiftKey: false, isComposing: false, keyCode: 229, prevented: false, preventDefault() { this.prevented = true; } };
  input.listeners.keydown(evt229);
  assert.equal(evt229.prevented, false);
  await flush();
  assert.equal(rpcLog.filter((r) => ["sendToThread", "launchThread"].includes(r.method)).length, sendsBefore, "229 候选词回车不得发送");

  rpcHandler = () => ({ action: "steered_live" });
  await composer.handleComposerSubmit("steer");
  assert.equal(state.composerExpanded, false, "发送完成后立即收起");
  assert.equal(byId("at-composer").hidden, true);
  assert.equal(byId("composer-bar").hidden, true);

  state.conversationUnbound = true;
  state.composerExpanded = true;
  composer.renderComposerState();
  assert.equal(byId("at-composer").hidden, true, "未绑定会话强制隐藏发送面板");
  resetAll();
});

test("「当前 | 记录」任务工作台分组、孤立改动托底、待处理中心统一收纳与详情动作分层", async () => {
  resetAll();
  seedThread({ id: "t1", memberName: "执行甲", status: "running", queue: [{ id: "q1", text: "后续补充", createdAt: 120 }] });
  seedThread({ id: "t2", memberName: "完成乙", status: "completed", queue: [], items: [{ id: "done1", type: "assistant_message", text: "全部改完并通过测试", createdAt: 130 }] });
  seedThread({ id: "t3", memberName: "失败丙", status: "failed", queue: [], error: "测试失败", currentRun: { id: "rf", status: "failed", checkpoint: { pendingTools: ["Edit"], hasSideEffects: true } } });
  seedThread({ id: "host-root", memberName: "主会话", isNativeHost: true, status: "running", queue: [] });
  state.worktrees = [
    N.normalizeWorktree({ id: "wt-active", threadId: "t1", rootConversationId: ROOT, branch: "tower/t1", filesCount: 2, additions: 8, deletions: 3, dirty: true }),
    N.normalizeWorktree({ id: "wt-orphan", threadId: "gone-owner", rootConversationId: ROOT, branch: "tower/orphan", threadTitle: "归档遗留改动", memberLabel: "已归档执行官", files: [{ path: "src/a.js", status: "modified", additions: 4, deletions: 1 }], dirty: true }),
  ];
  state.pendingRequests.set("req-1", { id: "req-1", threadId: "t1", rootConversationId: ROOT, kind: "question", status: "pending", title: "选择方案", questions: [{ question: "选哪个", options: ["A", "B"] }] });
  state.healthIncidents = [{ id: "inc-1", threadId: "t1", runId: "run-1", kind: "budget_warning", status: "open", title: "预算告警" }];
  state.specCuration = { ...state.specCuration, specEnabled: true, pendingProposal: { id: "prop-1", status: "pending", changes: [{}, {}] } };

  const model = boardView.getCurrentWorkbenchModel();
  assert.deepEqual(model.activeTasks.map((t) => t.id), ["t1", "t3"]);
  assert.deepEqual(model.completedTasks.map((t) => t.id), ["t2"]);
  assert.ok(!model.taskThreads.some((t) => t.id === "host-root"), "主会话根节点不冒充任务卡");
  assert.deepEqual(model.pendingWorktrees.map((w) => w.id), ["wt-orphan"]);
  assert.equal(model.pendingItems.length, 3);
  assert.equal(model.queueCount, 1);
  const mapSizeBefore = state.threadsMap.size;
  worktreeView.renderDiffView();
  boardView.renderCurrentView();
  assert.equal(state.threadsMap.size, mapSizeBefore, "孤立改动绝不构造假成员线程");
  const listHtml = byId("current-workbench-root").innerHTML;
  assert.ok(listHtml.includes("进行中与待处理") && listHtml.includes("待收尾改动") && listHtml.includes("已完成"));
  assert.ok(listHtml.includes("等待你处理 3 项") && listHtml.includes("已归档执行官"));
  assert.ok(listHtml.includes("+4") && listHtml.includes("-1"));

  state.taskDetailThreadId = "t1";
  boardView.renderCurrentView();
  const runDetail = byId("current-workbench-root").innerHTML;
  assert.ok(runDetail.includes("当前进展") && runDetail.includes("纠偏") && runDetail.includes("停止") && runDetail.includes("更多 ⋯"));
  assert.ok(runDetail.includes("代码改动") && runDetail.includes("执行记录") && runDetail.includes("运行详情与耗时"));

  state.taskDetailThreadId = "t2";
  boardView.renderCurrentView();
  const doneDetail = byId("current-workbench-root").innerHTML;
  assert.ok(doneDetail.includes("全部改完并通过测试") && doneDetail.includes("继续对话") && !doneDetail.includes("终审改动") && !doneDetail.includes("data-task-review"));

  state.taskDetailThreadId = "t3";
  boardView.renderCurrentView();
  const failDetail = byId("current-workbench-root").innerHTML;
  assert.ok(failDetail.includes("原工单重试") && failDetail.includes("换模型重试") && failDetail.includes("断点现场"));

  const narrow = window.matchMedia;
  try {
    window.matchMedia = (q) => ({ matches: String(q).includes("900px") });
    state.taskDetailThreadId = "";
    state.pendingCenterOpen = false;
    state.pendingCenterPage = false;
    boardView.renderCurrentView();
    byId("current-workbench-root").listeners.click({ target: { closest: (sel) => sel === "[data-pending-center-open]" ? { dataset: {} } : null } });
    assert.deepEqual([state.pendingCenterOpen, state.pendingCenterPage], [true, true], "窄屏点击进入整页等待处理");
    boardView.renderCurrentView();
    assert.ok(byId("current-workbench-root").innerHTML.includes("data-pending-page=\"1\""));

    state.pendingRequests.clear();
    state.healthIncidents = [];
    state.specCuration = { ...state.specCuration, pendingProposal: null };
    boardView.renderCurrentView();
    assert.deepEqual([state.pendingCenterOpen, state.pendingCenterPage], [false, false], "全部处理完自动回到列表");
  } finally {
    window.matchMedia = narrow;
  }
  resetAll();
});

test("任务清空后仍能处理孤立改动与规范提案，历史合入与清理状态互不混淆", () => {
  state.worktrees = [N.normalizeWorktree({id: "orphan", rootConversationId: ROOT, threadId: "gone", branch: "tower/orphan"})];
  boardView.renderCurrentView();
  assert.ok(byId("current-workbench-root").innerHTML.includes("tower/orphan"));
  state.worktrees = [];
  state.specCuration = curation({ pendingProposal: { id: "only", status: "pending", changes: [] } });
  boardView.renderCurrentView();
  assert.equal(byId("board-empty-state").hidden, true);
  assert.ok(byId("current-workbench-root").innerHTML.includes("等待你处理 1 项"));
  for (const [outcome, label] of Object.entries({ merged: "已合入", integrated: "已合入并清理", cleaned: "已清理", discarded: "已丢弃", removed: "已移除" })) {
    state.worktreeHistory = [N.normalizeWorktreeHistory({ rootConversationId: ROOT, outcome })];
    worktreeView.renderDiffView();
    assert.ok(byId("wt-diff-viewer").innerHTML.includes(label), outcome);
  }
});

test("顶栏「分工」与说明浮层直达对应模式分工，未绑定落全局且返回协作保留现场且不切换对话模式", () => {
  resetAll();
  state.taskDetailThreadId = "t1";
  byId("studio-main").scrollTop = 77;
  stream.applyConversationPolicyPayload({ rootConversationId: ROOT, orchestrationMode: "complex", source: "explicit", policyRevision: 2 });
  C.openModeAssignShortcut();
  assert.equal(state.settingsPane, "project_members");
  assert.equal(state.rosterView, "mode");
  assert.equal(state.rosterMode, "complex");
  C.renderSettingsView();
  const editorHtml = byId("role-presets-grid").html;
  assert.ok(editorHtml.includes("‹ 返回协作") && editorHtml.includes("成员参数设置 ›"));
  assert.ok(editorHtml.includes('data-mode-editor-switch="relay"') && editorHtml.includes('data-mode-editor-switch="complex"'));

  C.openRosterModeSubpage("relay", "project");
  C.renderSettingsView();
  assert.equal(state.rosterMode, "relay");
  assert.equal(S.currentOrchestrationMode(), "complex", "切换分工编辑页不得改当前对话模式");
  assert.ok(byId("role-presets-grid").html.includes('data-mode-editor="relay"'));

  const projectDirtyBefore = state.dirtyModeProfiles.size;
  C.toggleModeMember("relay", "executor", "executor_codex", "project");
  assert.equal(state.dirtyModeProfiles.size, projectDirtyBefore + 1, "勾选修改进入自动保存脏集");
  state.dirtyModeProfiles.clear();

  C.closeRosterSubpage("project", "collab");
  assert.equal(state.activeView, "board");
  assert.equal(state.taskDetailThreadId, "t1");
  assert.equal(state.collabTab, "current");
  assert.equal(state.rosterReturnToCollab, null);

  stream.applyConversationPolicyPayload({ rootConversationId: ROOT, orchestrationMode: "passthrough", source: "explicit", policyRevision: 3 });
  C.openModeAssignShortcut();
  assert.equal(state.rosterMode, "complex");
  assert.equal(S.currentOrchestrationMode(), "passthrough");
  C.closeRosterSubpage("project", "collab");
  assert.equal(rpcLog.length, 0, "浏览和切换分工不提交设置或切换对话模式");

  resetAll("");
  state.conversationUnbound = true;
  stream.applyConversationPolicyPayload({ rootConversationId: ROOT, orchestrationMode: "direct", source: "explicit", policyRevision: 1 });
  C.openModeAssignShortcut();
  assert.equal(state.settingsPane, "global_members");
  assert.equal(state.rosterMode, "complex", "direct 默认直达复杂模式分工，未绑定走全局");
  state.globalPresets = seedPresets();
  C.openRosterModeSubpage("relay", "global");
  C.renderSettingsView();
  const globalHtml = byId("global-role-presets-grid").html;
  assert.ok(globalHtml.includes("全局默认模板") && globalHtml.includes('data-mode-editor="relay"'));
  const enabledRelayKeys = state.globalModeProfiles.relay.executor.enabledKeys;
  assert.ok(enabledRelayKeys.length > 1);
  C.toggleModeMember("relay", "executor", enabledRelayKeys[0], "global");
  assert.ok(P.hasPendingGlobalPresetChanges(), "全局分工勾选应进入全局自动保存脏集");
  assert.equal(state.dirtyModeProfiles.size, 0, "未绑定编辑分工绝不污染项目脏集");
  resetAll();
});

test("人工军师团/独立终审/新建派发入口、三套弹层与死草稿字段全部移除，保留纠偏重试与透传引导", () => {
  const html = fs.readFileSync(path.join(studioDir, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(studioDir, "styles.css"), "utf8");
  for (const id of [
    "btn-open-dispatch", "btn-summon-council", "btn-astra-review", "btn-empty-council", "btn-empty-dispatch",
    "btn-tpl-council", "dispatch-drawer-backdrop", "council-modal-backdrop", "review-modal-backdrop",
  ]) assert.ok(!html.includes(`id="${id}"`), `已废弃入口/弹层不应残留 #${id}`);

  const emptyDefault = html.slice(html.indexOf('id="board-empty-default"'), html.indexOf('id="board-passthrough-guide"'));
  assert.ok(!emptyDefault.includes("empty-actions"), "空态默认卡不再含人工派发按钮组");
  assert.ok(emptyDefault.includes("直接在主对话交代需求") && emptyDefault.includes("实时进展、待处理事项与代码改动会自动在此呈现"));
  assert.ok(html.includes('id="board-passthrough-guide"') && html.includes("data-passthrough-enable"));
  for (const id of [
    "member-drawer-backdrop", "retry-modal-backdrop", "ext-modal-backdrop", "custom-model-modal-backdrop",
    "at-composer", "comp-prompt-input", "btn-collab-queue", "btn-quick-mode-assign", "btn-topbar-more",
  ]) assert.ok(html.includes(`id="${id}"`), `保留能力 DOM #${id} 必须存在`);

  for (const cls of ["quick-launch-pills", "collab-wide-quick", "current-bottom-quick", "btn-new-task"]) {
    assert.ok(!html.includes(cls) && !css.includes(cls), `死样式类 ${cls} 已清理`);
  }
  for (const key of ["reviewDraft", "reviewDraftCustomized", "batchDrafts", "dispatchSelection", "dispatchMode", "selectedPresetChip"]) {
    assert.ok(!(key in state), `state.${key} 死字段已清理`);
  }
  for (const fn of [
    "submitDispatchDrawer", "openDispatchDrawer", "openCouncilModal", "closeCouncilModal", "submitCouncilSummon",
    "openCodeReviewModal", "closeCodeReviewModal", "submitCodeReviewModal", "triggerAstraCodeReview", "handleReviewPoolAction",
  ]) assert.equal(modals[fn], undefined, `modals.${fn} 死导出已移除`);
  assert.equal(typeof modals.openRetryModal, "function");
  assert.equal(typeof modals.executeRetry, "function");
  assert.equal(typeof modals.openExtensionWizard, "function");
  assert.equal("stageGateMessage" in composer, false);

  members.renderMembersView();
  const emptyMembers = byId("members-roster-list").innerHTML;
  assert.ok(!emptyMembers.includes("新建任务"));
  seedThread({ id: "done-x", status: "completed", items: [{ id: "a1", type: "assistant_message", text: "已完成结论", createdAt: 130 }] });
  state.membersStatusFilter = "active";
  members.renderMembersView();
  const filteredMembers = byId("members-roster-list").innerHTML;
  assert.notEqual(filteredMembers, emptyMembers);
  assert.ok(!filteredMembers.includes("新建任务"));
  state.membersStatusFilter = "all";
  state.taskDetailThreadId = "done-x";
  boardView.renderCurrentView();
  const doneHtml = byId("current-workbench-root").innerHTML;
  assert.ok(doneHtml.includes("继续对话") && doneHtml.includes("更多 ⋯"));
  assert.ok(!doneHtml.includes("终审") && !doneHtml.includes("data-current-council") && !doneHtml.includes("current-bottom-quick"));

  state.detailDrawerThreadId = "done-x";
  members.renderMemberDrawer();
  const barHtml = byId("md-actions-bar").innerHTML;
  assert.ok(barHtml.includes("继续对话") && barHtml.includes("切换模型/思考"));
  assert.ok(!barHtml.includes("astra-review") && !barHtml.includes("终审"));

  seedThread({ id: "run-y", status: "running" });
  state.detailDrawerThreadId = "run-y";
  members.renderMemberDrawer();
  const runBarHtml = byId("md-actions-bar").innerHTML;
  assert.ok(runBarHtml.includes("立即纠偏") && runBarHtml.includes("data-md-action="));
  assert.ok(!runBarHtml.includes("终审"));
});

test("规范维护的补充说明或打回意见失焦后仍阻止热刷新，清空后可刷新", async () => {
  const originalQuery = document.querySelectorAll;
  const originalReload = location.reload;
  const draft = { value: "保留尚未提交的维护意见" };
  const next = "b".repeat(64);
  let reloads = 0;
  try {
    state.loadedAssetHash = "a".repeat(64);
    byId("comp-prompt-input").value = "";
    document.querySelectorAll = selector => selector === "[data-at-draft]" ? [draft] : [];
    location.reload = () => reloads++;
    getHandler = () => ({ ok: true, frontendAssetHash: next });
    checkAssetUpdate(next);
    await flush();
    assert.equal(reloads, 0);
    draft.value = "";
    checkAssetUpdate(next);
    await flush();
    assert.equal(reloads, 1);
  } finally {
    document.querySelectorAll = originalQuery;
    if (originalReload === undefined) delete location.reload;
    else location.reload = originalReload;
  }
});

test("relayHostActionPrompts 失败/成功计数区分，纠偏与重试在代派失败时只报错不弹假成功且恢复草稿", async () => {
  const origAgent = window.sidecar.agent;
  const origExec = document.execCommand;
  try {
    window.sidecar.agent = undefined;
    document.execCommand = undefined;

    assert.deepEqual(await relayHostActionPrompts({ ok: true }), { attempted: 0, delivered: 0 });
    assert.equal(toasts.length, 0);

    const failed = await relayHostActionPrompts({ code: "HOST_DISPATCH_REQUIRED", hostAction: { hostPrompt: "原生代派" } });
    assert.deepEqual(failed, { attempted: 1, delivered: 0 });
    assert.equal(toasts.at(-1).kind, "error");
    assert.equal(toasts.some(t => t.kind === "success"), false, "代派失败不得弹成功绿条");

    resetSession();
    const retryThread = seedThread({ id: "t-retry-fail", status: "failed", error: "测试失败" });
    const statusBefore = retryThread.status;
    rpcHandler = (m) => m === "retryRun" ? { code: "HOST_DISPATCH_REQUIRED", hostActions: [{ hostPrompt: "原生重试代派" }] } : {};
    await modals.executeRetry("t-retry-fail");
    assert.equal(lastRpc("retryRun").threadId, "t-retry-fail");
    assert.equal(retryThread.status, statusBefore);
    assert.equal(toasts.some(t => t.kind === "error"), true, "重试代派失败有红条");
    assert.equal(toasts.some(t => t.kind === "success"), false, "重试代派失败不得再弹「已重新发起执行」绿条");

    resetSession();
    seedThread({ id: "t1", status: "running" });
    composer.focusThreadInComposer("t1", false, "steer");
    byId("comp-prompt-input").value = "保留这条纠偏草稿";
    toasts.length = 0;
    rpcHandler = (m) => m === "sendToThread" ? { code: "HOST_DISPATCH_REQUIRED", hostActions: [{ hostPrompt: "原生续聊代派" }] } : {};
    await composer.handleComposerSubmit("steer");
    assert.equal(byId("comp-prompt-input").value, "保留这条纠偏草稿", "代派失败恢复纠偏草稿");
    assert.equal(state.composerExpanded, true, "代派失败不收起纠偏面板");
    assert.equal(toasts.some(t => t.kind === "error"), true);
    assert.equal(toasts.some(t => t.kind === "success"), false, "代派失败不弹成功 Toast");

    const sent = [];
    window.sidecar.agent = { async sendMessage(text) { sent.push(text); } };
    byId("comp-prompt-input").value = "成功投递的纠偏";
    rpcHandler = (m) => m === "sendToThread" ? { code: "HOST_DISPATCH_REQUIRED", hostActions: [{ hostPrompt: "原生续聊代派" }] } : {};
    await composer.handleComposerSubmit("steer");
    assert.equal(sent.length, 1);
    assert.equal(byId("comp-prompt-input").value, "", "代派成功清空草稿");
    assert.equal(state.composerExpanded, false, "代派成功收起纠偏面板");

    const partial = await relayHostActionPrompts({ hostActions: [{ hostPrompt: "有效指令" }, {}, { hostPrompt: "  " }] });
    assert.deepEqual(partial, { attempted: 3, delivered: 1 });
    assert.equal(sent.at(-1), "有效指令");
  } finally {
    window.sidecar.agent = origAgent;
    if (origExec === undefined) delete document.execCommand;
    else document.execCommand = origExec;
  }
});


test("shortMemberName 展示名与底层 ID 解耦，memberChipName 跟随真实显示名且协议匹配不混用", () => {
  state.presets = seedPresets();
  state.globalPresets = { custom_remote: { key: "custom_remote", group: "executor", label: "全局外援" } };
  state.presets.executor_codex.label = "后端攻坚手";
  assert.equal(N.shortMemberName({ isNativeHost: true, memberName: "coordinator", role: "commander" }), "主会话");
  assert.equal(N.shortMemberName({ isNativeHost: true, parentThreadId: "", memberName: "host-root" }), "主会话");
  assert.equal(N.shortMemberName({ memberName: "coordinator" }), "主会话");
  assert.equal(N.shortMemberName({ presetKey: "executor_codex", memberName: "executor_codex" }), "后端攻坚手");
  assert.equal(N.shortMemberName({ memberName: "executor_codex-2" }), "后端攻坚手 #2");
  assert.equal(N.shortMemberName({ memberName: "custom_remote-3" }), "全局外援 #3");
  assert.equal(N.shortMemberName({ presetKey: "missing_preset", memberName: "custom_missing", meta: { memberLabel: "历史快照中文名" } }), "历史快照中文名");
  assert.equal(N.shortMemberName({ memberName: "agent-a1b2c3" }), "原生子成员");
  assert.equal(N.shortMemberName({ memberName: "agent-a1b2c3", title: "资料检索员" }), "资料检索员");
  assert.equal(N.shortMemberName({ memberName: "custom_unmatched" }), "custom_unmatched");

  assert.equal(S.memberChipName("executor_codex"), "后端攻坚手");
  assert.equal(widgets.roleTitle("executor_codex"), "后端攻坚手");
  state.presets.executor_codex.label = "一个非常非常非常长的成员名字";
  assert.ok(S.memberChipName("executor_codex").endsWith("…") && S.memberChipName("executor_codex").length <= 12);

  const worker = seedThread({ id: "sw1", isSwarmMember: true, memberName: "worker_swarm_1", presetKey: "executor_codex", role: "executor" });
  state.presets.executor_codex.label = "执行 · 中文名";
  assert.equal(members.nativeSwarmMemberName(worker), "worker_swarm_1");
  assert.ok(members.swarmFinishPrompt(members.nativeSwarmMemberName(worker)).startsWith("@worker_swarm_1 "));
  state.boardMessages = [
    { seq: 1, agent: "coordinator", mentions: ["worker_swarm_1"], text: "@worker_swarm_1 请核查并发", rootConversationId: ROOT, source: "native-swarm", ts: 101 },
    { seq: 2, agent: "worker_swarm_1", text: "已完成并发核查结论", rootConversationId: ROOT, source: "native-swarm", ts: 102 },
  ];
  worker.rootConversationId = ROOT;
  const orders = N.groupThreadWorkOrders(worker);
  const allTexts = orders.flatMap((o) => o.items.map((i) => i.text || ""));
  assert.ok(allTexts.some((t) => t.includes("已完成并发核查结论")), "Swarm 黑板合并必须继续用原始 memberName 而非中文显示名");

  state.threadsMap.set("sw1", worker);
  const posts = boardView.buildBoardPosts([worker]);
  const boardPost = posts.find((p) => p.authorRaw === "worker_swarm_1" && p.postId.startsWith("bm_"));
  assert.ok(boardPost && boardPost.thread.id === "sw1" && boardPost.authorName === "执行 · 中文名", "看板帖子按原始 memberName 归到线程且展示中文名");
  const other = seedThread({ id: "sw2", isSwarmMember: true, memberName: "worker_swarm_2", presetKey: "executor_codex", role: "executor" });
  state.boardMessages.push({ seq: 3, agent: other.memberName, text: "同名成员消息", rootConversationId: ROOT, source: "native-swarm", ts: 103 });
  state.boardMemberFilters.add(worker.id);
  assert.deepEqual(boardView.getFilteredBoardPosts([worker, other]).map(p => p.authorRaw).sort(), ["coordinator", worker.memberName]);
});

test("带数字后缀的自定义键与分身按绑定身份区分，历史快照保留编号", () => {
  state.presets.worker = { label: "原成员" };
  state.presets["worker-2"] = { label: "独立成员" };
  assert.equal(N.shortMemberName({ presetKey: "worker-2", memberName: "worker-2" }), "独立成员");
  assert.equal(N.shortMemberName({ memberName: "worker-2" }), "独立成员");
  assert.equal(N.shortMemberName({ presetKey: "worker", memberName: "worker-2" }), "原成员 #2");
  assert.equal(N.shortMemberName({ presetKey: "lost", memberName: "lost-2", meta: { memberLabel: "历史成员" } }), "历史成员 #2");
});

test("项目防抖期间收到其他窗口取消星标的广播，保存备注和勾选不能复活星标", async () => {
  switchProject(A, 5, "A");
  C.toggleModeMember("relay", "executor", "executor_kimi");
  C.setMemberDescription("executor_codex", "本地备注");
  const remote = roster(A, 6, "A");
  remote.modeProfiles.relay.executor.preferredKey = null;
  P.mergeRemotePresets(remote);
  rpcHandler = (_method, params) => {
    if (params.expectedPresetRevision === 5) return { error: { code: "PRESET_REVISION_CONFLICT", details: { currentRevision: 6, settings: remote } } };
    return { ...remote, presetRevision: 7, modeProfiles: params.modeProfiles || remote.modeProfiles };
  };
  await P.ensurePresetsSaved();
  assert.equal(state.modeProfiles.relay.executor.preferredKey, null);
  assert.ok(!state.modeProfiles.relay.executor.enabledKeys.includes("executor_kimi"));
  assert.equal(saves().at(-1).presets.executor_codex.description, "本地备注");
});

test("全局 CAS 合并保留本地取消星标、清空备注和远端勾选、改名", async () => {
  const initial = roster(A, 5, "A");
  P.mergeRemoteGlobalTemplate(initial);
  C.setGlobalModePreferred("relay", "executor", "executor_claude");
  C.setGlobalMemberDescription("executor_codex", "");
  const remote = roster(A, 6, "B");
  remote.modeProfiles.relay.executor.enabledKeys = ["executor_codex", "executor_claude"];
  rpcHandler = (_method, params) => {
    if (params.expectedPresetRevision === 5) return { error: { code: "PRESET_REVISION_CONFLICT", details: { currentRevision: 6, settings: remote } } };
    return { globalTemplate: { ...remote, presetRevision: 7, modeProfiles: params.modeProfiles || remote.modeProfiles } };
  };
  await P.saveAllGlobalRolePresets();
  assert.deepEqual(saves().at(-1).presets.executor_codex, { description: "" });
  assert.deepEqual(state.globalModeProfiles.relay.executor, { enabledKeys: ["executor_codex", "executor_claude"], preferredKey: null });
  assert.equal(state.globalPresets.executor_codex.label, "B-executor_codex");
});

test("备注发生同字段冲突后，失焦不能把旧输入重新写回", async () => {
  switchProject(A, 5, "A");
  const grid = byId("role-presets-grid");
  const event = { target: { dataset: { memberDescription: "executor_codex" }, value: "本地备注" } };
  grid.listeners.input(event);
  const remote = roster(A, 6, "A");
  remote.presets.executor_codex.description = "远端备注";
  rpcHandler = () => ({ error: { code: "PRESET_REVISION_CONFLICT", details: { currentRevision: 6, settings: remote } } });
  await P.ensurePresetsSaved();
  grid.listeners.change(event);
  assert.equal(state.presets.executor_codex.description, "远端备注");
  assert.equal(P.hasPendingPresetChanges(), false);
});

test("项目成员删除回执迟到，同键重建保留新名称与备注", async () => {
  switchProject(A, 5, "A");
  P.queuePresetDelete("executor_codex");
  const hold = Promise.withResolvers();
  rpcHandler = (_method, params) => params.deletePresets ? hold.promise : { ...roster(A, 7, "A"), presets: structuredClone(state.presets) };
  const saving = P.saveAllRolePresets();
  await flush();
  C.startAddMember("executor");
  C.updateMemberDraftField("key", "executor_codex");
  C.updateMemberDraftField("label", "新成员");
  C.updateMemberDraftField("description", "新备注");
  C.confirmAddMember();
  const removed = roster(A, 6, "A");
  delete removed.presets.executor_codex;
  hold.resolve(removed);
  await saving;
  assert.equal(saves().at(-1).presets.executor_codex.description, "新备注");
  assert.equal(state.presets.executor_codex.label, "新成员");
});

test("星标可选：归一化、切开/关、取消勾选与删除不强推他人、新增不占星标", () => {
  const profiles = S.normalizeClientModeProfiles({
    relay: { executor: { enabledKeys: ["executor_codex", "executor_kimi"], preferredKey: null } },
    complex: {
      executor: { enabledKeys: ["executor_codex", "executor_kimi"], preferredKey: "" },
      reviewer: { enabledKeys: ["reviewer"], preferredKey: "reviewer" },
      curator: { enabledKeys: ["curator_codex"], preferredKey: null },
    },
  }, state.presets);
  assert.equal(profiles.relay.executor.preferredKey, null);
  assert.equal(profiles.complex.executor.preferredKey, null);
  assert.equal(profiles.complex.curator.preferredKey, null);
  assert.equal(S.normalizeClientModeProfiles({ relay: { executor: { enabledKeys: ["executor_claude", "executor_kimi"] } } }, state.presets).relay.executor.preferredKey, "executor_claude");

  state.modeProfiles.relay.executor = { enabledKeys: ["executor_codex", "executor_kimi"], preferredKey: null };
  C.setModePreferred("relay", "executor", "executor_codex");
  assert.equal(state.modeProfiles.relay.executor.preferredKey, "executor_codex");
  assert.ok(toasts.some((t) => t.text.includes("再次点击可取消")));
  C.setModePreferred("relay", "executor", "executor_codex");
  assert.equal(state.modeProfiles.relay.executor.preferredKey, null);
  assert.ok(toasts.some((t) => t.text.includes("已取消首选，未设首选时由主会话按备注与任务自主选人")));

  C.setModePreferred("relay", "executor", "executor_kimi");
  C.toggleModeMember("relay", "executor", "executor_kimi");
  assert.equal(state.modeProfiles.relay.executor.preferredKey, null);
  assert.deepEqual(state.modeProfiles.relay.executor.enabledKeys, ["executor_codex", "executor_kimi"].filter(k => k !== "executor_kimi"));
  C.toggleModeMember("relay", "executor", "executor_kimi");
  assert.equal(state.modeProfiles.relay.executor.preferredKey, null, "重新勾选且当前无星标时不强占星标");

  state.modeProfiles.relay.executor.preferredKey = "executor_codex";
  P.queuePresetDelete("executor_codex");
  assert.equal(state.modeProfiles.relay.executor.preferredKey, null, "删除当前首选不推下一位上星标");
  state.pendingDeletes.clear();
  state.modeProfiles.relay.executor = { enabledKeys: ["executor_kimi"], preferredKey: null };
  state.presets[S.MEMBER_DRAFT_KEY] = P.newCustomPresetBase("executor");
  P.commitMemberDraft("executor_added_no_star", "relay");
  assert.ok(state.modeProfiles.relay.executor.enabledKeys.includes("executor_added_no_star"));
  assert.equal(state.modeProfiles.relay.executor.preferredKey, null, "新增成员不强占空星标");

  state.rosterView = "mode";
  state.rosterMode = "relay";
  C.renderSettingsView();
  const modeHtml = byId("role-presets-grid").html;
  assert.ok(modeHtml.includes("★ 首选可选：设了优先派该成员，不设由主会话自主选人"));
  state.modeProfiles.relay.executor.preferredKey = "executor_kimi";
  C.renderSettingsView();
  assert.ok(byId("role-presets-grid").html.includes("点击取消首选"));
});

test("备注 description 脏标记、事件防抖保存、清空持久化与草稿建议名/折叠标识", async () => {
  state.projectConfig = S.normalizeProjectConfig(cfgOf(A, { rosterSource: "project", rosterCustomized: true }));
  state.globalPresets = seedPresets();
  C.setSettingsPane("project_members");
  state.rosterView = "member";
  state.rosterMemberKey = "executor_codex";
  C.renderSettingsView();
  assert.ok(byId("role-presets-grid").html.includes('data-member-description="executor_codex"'));

  byId("role-presets-grid").listeners.input({ target: { dataset: { memberDescription: "executor_codex" }, value: "擅长数据库事务与压测" } });
  assert.equal(state.presets.executor_codex.description, "擅长数据库事务与压测");
  assert.ok(state.dirtyPresets.get("executor_codex")?.has("description"), "备注进入脏标记");
  assert.ok([...store.values()].some((v) => v.includes("擅长数据库事务与压测")), "备注进入 sessionStorage 草稿暂存");

  state.rosterView = "overview";
  C.renderSettingsView();
  assert.ok(byId("role-presets-grid").html.includes('class="roster-m-desc"') && byId("role-presets-grid").html.includes("擅长数据库事务与压测"));

  rpcHandler = () => ({ ok: true, presetRevision: Math.max(1, (state.serverPresetRevision || 0) + 1) });
  await P.ensurePresetsSaved();
  assert.equal(lastRpc("saveSettings").presets.executor_codex.description, "擅长数据库事务与压测");

  byId("role-presets-grid").listeners.input({ target: { dataset: { memberDescription: "executor_codex" }, value: "" } });
  await P.ensurePresetsSaved();
  assert.equal(lastRpc("saveSettings").presets.executor_codex.description, "", "备注可清空为空字符串并保存");

  C.setMemberDescription("executor_codex", "全局调度参考", "global");
  assert.equal(state.globalPresets.executor_codex.description, "全局调度参考");
  assert.ok(state.globalDirtyPresets.get("executor_codex")?.has("description"));

  state.rosterView = "draft";
  C.startAddMember("executor");
  C.renderSettingsView();
  const draftHtml = byId("role-presets-grid").html;
  const detailsStart = draftHtml.indexOf('<details class="roster-advanced-key">');
  const keyInputPos = draftHtml.indexOf('id="member-draft-key"');
  assert.ok(detailsStart >= 0 && keyInputPos > detailsStart && draftHtml.indexOf("</details>", detailsStart) > keyInputPos, "成员标识收进默认折叠 details");
  assert.ok(draftHtml.includes('data-member-draft-field="description"'));
  let draft = state.presets[S.MEMBER_DRAFT_KEY];
  assert.match(draft.label, /^执行 · /);
  const nextProvider = state.providers.find(p => p.id !== draft.provider);
  C.editRolePreset(S.MEMBER_DRAFT_KEY, "provider", nextProvider.id);
  assert.equal(draft.label, "执行 · " + nextProvider.name);

  C.setMemberDraftGroup("advisor");
  draft = state.presets[S.MEMBER_DRAFT_KEY];
  assert.match(draft.label, /^军师 · /);
  C.updateMemberDraftField("label", "Argon");
  assert.equal(draft.draftKey, "advisor_argon");
  C.updateMemberDraftField("description", "草稿备注");
  assert.equal(draft.description, "草稿备注");
  C.setMemberDraftGroup("reviewer");
  assert.equal(draft.label, "Argon", "手改名称后切换分组不覆盖");
  for (const key of ["coordinator", "a!", "executor_codex"]) {
    C.updateMemberDraftField("key", key);
    C.confirmAddMember();
    assert.equal(state.presets[S.MEMBER_DRAFT_KEY], draft);
    assert.equal(byId("member-draft-error").hidden, false);
  }

  C.startAddMember("reviewer");
  C.updateMemberDraftField("label", "");
  const autoKey = state.presets[S.MEMBER_DRAFT_KEY].draftKey;
  C.confirmAddMember("project");
  assert.ok(state.presets[autoKey]);
  assert.match(state.presets[autoKey].label, /^评审 · /, "留空名称保存时自动采用建议名");
  assert.equal(state.presets[autoKey].description, "");
  clearTimeout(state.presetTimer);
});
