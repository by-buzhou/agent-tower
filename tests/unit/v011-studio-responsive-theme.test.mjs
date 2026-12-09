import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { resolveStudioAsset, studioRequestPath } from "../../core/frontend-assets.mjs";
import { repoRoot, withProjectSandbox } from "../helpers/sandbox.mjs";
import { resolveHeadlessBrowserExecutable, until, withEdge } from "../helpers/edge.mjs";

// v0.1.1 Track B：三档模式归一、modeProfiles 草稿 / 重基、主题切换根治（宿主内联暗色变量下切亮色立竿见影）、
// 380px 侧边栏零横向溢出 + ≥ 1024 / 1280px 宽屏多栏，均以静态契约 + Node 驱动真实模块 + 本机无头 Edge 实测三层校验。
const studioDir = path.join(repoRoot, "sidecars", "studio");
const read = (...parts) => fs.readFileSync(path.join(studioDir, ...parts), "utf8");
const css = read("styles.css");
const html = read("index.html");

/* ---------- 静态契约 ---------- */
function ruleBody(selector) {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `styles.css 缺少 ${selector}`);
  return css.slice(start, css.indexOf("}", start) + 1);
}
function mediaBlock(query) {
  const start = css.indexOf(`@media ${query} {`);
  assert.ok(start >= 0, `styles.css 缺少 @media ${query}`);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(start, i + 1);
  }
  throw Error(`@media ${query} 未闭合`);
}

test("v0.1.1 主题根治：data-theme-mode 两套色板为纯字面值，无宿主 var(--background) 回退污染", () => {
  for (const mode of ["light", "dark"]) {
    const body = ruleBody(`html[data-theme-mode="${mode}"]`);
    assert.doesNotMatch(body, /var\(/, `html[data-theme-mode="${mode}"] 不得引用任何变量（含 --background / --foreground 宿主变量）`);
    for (const v of ["--sw-bg", "--sw-card", "--sw-bg-elevated", "--sw-fg", "--sw-fg-2", "--sw-fg-muted", "--sw-border", "--sw-hover", "--sw-line", "--sw-fill", "--sw-field", "--sw-primary"]) {
      assert.match(body, new RegExp(`\\n  ${v}: #[0-9a-f]{6};`), `${mode} 色板缺少字面值 ${v}`);
    }
    assert.match(body, new RegExp(`color-scheme: ${mode};`));
  }
  assert.match(ruleBody('html[data-theme-mode="light"]'), /--sw-bg: #f5f7fa;[\s\S]*--sw-card: #ffffff;[\s\S]*--sw-fg: #181b20;/);
  // 固定主题必须写在 auto 桥接规则（html[data-theme="light"]）之后，同优先级靠源码顺序胜出
  assert.ok(css.indexOf('html[data-theme-mode="light"] {') > css.indexOf('html[data-theme="light"] {'));
  assert.match(css, /:root \{[^}]*--sw-bg: var\(--background,/, "auto 模式仍桥接宿主变量");
  assert.match(html, /<html lang="zh-CN" data-theme="dark" data-theme-mode="auto">/);
  const general = html.slice(html.indexOf('id="settings-pane-general"'));
  assert.deepEqual([...general.matchAll(/data-theme-mode="(\w+)"/g)].map((m) => m[1]), ["auto", "dark", "light"], "配置页「界面外观主题」三选一");
  assert.match(general, /id="theme-mode-seg" role="radiogroup"/);
});

test("v0.1.1 宽屏双形态：@media 1024 / 1120 / 1280 布局规则齐备，窄栏基线不变", () => {
  const w1024 = mediaBlock("(min-width: 1024px)");
  assert.match(w1024, /--col: min\(1180px, calc\(100vw - 48px\)\);/);
  assert.match(w1024, /\.hdr-chip-btn\.mode-pill::after \{\s*content: attr\(data-long-label\);/, "宽屏胶囊经 ::after 显示完整模式名（textContent 契约不变）");
  // v0.3.10 工区卡片流宽窄同构单列：宽屏不再拆左侧文件树 + 右侧 Diff 双栏
  assert.doesNotMatch(w1024, /\.diff-view-shell|\.wt-changed-files/);
  assert.match(ruleBody(".wt-diff-viewer"), /display: flex;[^}]*flex-direction: column;[^}]*min-width: 0;/);
  assert.match(ruleBody(".wt-file-pill"), /min-width: 0;[^}]*max-width: 100%;/);
  assert.match(w1024, /\.members-roster-list \{[^}]*grid-template-columns: repeat\(auto-fill, minmax\(320px, 1fr\)\);/);
  assert.match(w1024, /#settings-pane-general \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(w1024, /#settings-pane-general > \.plugin-spec-template-section,\s*#settings-pane-general > \.set-about \{\s*grid-column: 1 \/ -1;/);
  assert.match(w1024, /#settings-pane-cache \{[^}]*display: grid;[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/, "会话与缓存宽屏双列并排");
  assert.match(w1024, /\.cat-group:not\(\[hidden\]\) \{[^}]*display: grid;/);
  const w1120 = mediaBlock("(min-width: 1120px)");
  assert.match(w1120, /#view-board \{[^}]*grid-template-columns: minmax\(0, 1fr\) 300px;/);
  assert.match(w1120, /#view-board > \.board-side-rail \{[^}]*position: sticky;[^}]*display: flex;/);
  const w1280 = mediaBlock("(min-width: 1280px)");
  assert.match(w1280, /--col: min\(1440px, calc\(100vw - 64px\)\);/);
  assert.match(w1280, /\.pool-columns\[data-scope="complex"\] \{[^}]*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);[^}]*align-items: start;/);
  assert.match(w1280, /#role-presets-grid\[data-scope="relay"\],\s*#global-role-presets-grid\[data-scope="relay"\] \{\s*display: grid;[^}]*grid-template-columns: minmax\(0, 1fr\);/, "全局默认成员池与项目成员池共享 1280px 单列全宽布局");
  // 窄栏基线：--col 760px、侧栏默认隐藏、胶囊 ≤ 96px
  assert.match(css, /:root \{[^}]*--col: 760px;/);
  assert.match(ruleBody(".board-side-rail"), /display: none;/);
  assert.match(css, /\.hdr-chip-btn\.mode-pill \{[^}]*max-width: 96px;/);
  assert.match(html, /<aside id="board-side-rail" class="board-side-rail" aria-label="实时状态边栏"><\/aside>/);
});

test("v0.3.3 双顶层配置视觉：双层标题组、主导航胶囊 Tab 固定盒模型、子页面卡片切换器浅槽底框", () => {
  // 左上角双层标题：主项目名 + 次级真实会话副标题，单行省略号截断
  assert.match(ruleBody(".swarm-heading-group"), /flex: 1 1 auto;[^}]*min-width: 0;[^}]*display: flex;[^}]*flex-direction: column;/);
  assert.match(ruleBody(".swarm-title"), /font-size: var\(--text-sm\);[^}]*font-weight: 700;[^}]*text-overflow: ellipsis;/);
  assert.match(ruleBody(".swarm-subtitle"), /font-size: var\(--text-2xs\);[^}]*color: var\(--sw-fg-muted\);[^}]*text-overflow: ellipsis;/);
  // 主导航胶囊 Tab：选中 / 未选中固定盒模型零抖动（padding / border-width / font-size / font-weight 完全一致）
  const tab = ruleBody(".sw-tab");
  assert.match(tab, /height: 30px;[^}]*padding: 0 9px;[^}]*border: 1px solid transparent;[^}]*border-radius: var\(--r-md\);[^}]*font-weight: 600;/);
  assert.match(css, /\.sw-tab\[aria-selected="true"\][^{]*\{[^}]*background: color-mix\(in srgb, var\(--sw-primary\) 12%, var\(--sw-card\)\);[^}]*color: var\(--sw-primary\);/);
  assert.match(css, /\.sw-tab\[aria-selected="true"\]::after[^{]*\{\s*border-block-end: 2\.5px solid var\(--sw-primary\);/, "选中指示条用 border-block-end 兼容高对比度模式");
  assert.match(css, /\.sw-tab:hover \{[^}]*background: var\(--sw-hover\);/);
  // 二级子页面卡片切换器：立体浅槽底框 + 3 / 4 列网格均分 + 选中浮起卡片态
  assert.match(css, /\.set-subnav\.subpage-switcher \{[^}]*display: grid;[^}]*padding: 4px;[^}]*border: 1px solid var\(--sw-border\);[^}]*border-radius: var\(--r-lg\);[^}]*background: var\(--sw-fill\);/);
  assert.match(ruleBody(".subpage-switcher--3"), /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\);/);
  assert.match(ruleBody(".subpage-switcher--4"), /grid-template-columns: repeat\(4, minmax\(0, 1fr\)\);/);
  const subtab = ruleBody(".set-subtab");
  assert.match(subtab, /height: 32px;[^}]*border: 1px solid transparent;[^}]*border-radius: var\(--r-md\);[^}]*font-weight: 600;/);
  assert.match(css, /\.set-subtab\[aria-pressed="true"\] \{[^}]*background: var\(--sw-card\);[^}]*color: var\(--sw-primary\);[^}]*box-shadow: 0 1px 3px rgba\(0, 0, 0, 0\.12\);/);
  assert.match(css, /\.set-subtab\[aria-pressed="true"\]::after \{\s*border-block-end: 2px solid var\(--sw-primary\);/);
  // 页内切换胶囊全面提亮：.seg 外框底槽 + 选中浮起；成员筛选 / 看板条数浅槽底框
  const seg = ruleBody(".seg");
  assert.match(seg, /height: 32px;[^}]*padding: 3px;[^}]*border: 1px solid var\(--sw-border\);[^}]*background: var\(--sw-fill\);/);
  assert.match(css, /\.seg-btn\[aria-checked="true"\] \{[^}]*background: var\(--sw-card\);[^}]*color: var\(--sw-primary\);[^}]*box-shadow: 0 1px 2px rgba\(0, 0, 0, 0\.1\);/);
  assert.match(ruleBody(".members-filter-chips"), /border: 1px solid var\(--sw-border\);[^}]*background: var\(--sw-fill\);/);
  assert.match(ruleBody(".board-page-size"), /border: 1px solid var\(--sw-border\);[^}]*background: var\(--sw-fill\);/);
  assert.match(css, /\.mini-filter-pill\.active[^{]*\{[^}]*background: var\(--sw-card\);[^}]*color: var\(--sw-primary\);/);
  // 配置卡片层级与双配置底栏收起
  assert.match(ruleBody(".set-group"), /border: 1px solid var\(--sw-border\);/);
  assert.match(css, /#studio-app\[data-view="settings"\] #at-composer \{\s*display: none;/);
  assert.match(css, /#studio-app\[data-view="global"\] #at-composer \{\s*display: none;/);
});

/* ---------- Node 驱动真实模块：三档归一 + modeProfiles 草稿 / 重基 ---------- */
test("v0.3.8 新对话默认四档分段：宽容器 4 列、≤ 520px 容器 2 × 2 网格，HTML 与隐藏 select 首位为原生透传", () => {
  const seg = html.match(/<div class="seg seg--modes" id="default-dispatch-seg"[\s\S]*?<\/div>/)?.[0] || "";
  assert.deepEqual([...seg.matchAll(/data-default-mode="(\w+)"/g)].map((m) => m[1]), ["passthrough", "direct", "relay", "complex"]);
  assert.match(seg, /aria-checked="true" data-default-mode="direct"/, "direct 仍为默认选中");
  const sel = html.match(/<select id="sel-default-dispatch-mode"[\s\S]*?<\/select>/)?.[0] || "";
  assert.deepEqual([...sel.matchAll(/<option value="(\w+)">/g)].map((m) => m[1]), ["passthrough", "direct", "relay", "complex"]);
  assert.match(css, /\.seg\.seg--modes \{\s*grid-template-columns: minmax\(0, 1\.4fr\) minmax\(0, 1\.4fr\) minmax\(0, 1fr\) minmax\(0, 1fr\);/);
  assert.match(css, /@container settings \(max-width: 520px\) \{\s*\.seg\.seg--modes \{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
});

test("v0.1.1 三档归一与 modeProfiles 草稿 / 冲突重基（Node 驱动真实 ui 模块）", async () => {
  const store = new Map();
  const local = new Map();
  const rpcLog = [];
  const toasts = [];
  let handler = () => ({ result: {} });
  globalThis.location = { pathname: "/v011", search: "" };
  globalThis.sessionStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  globalThis.localStorage = { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, String(v)) };
  globalThis.requestAnimationFrame = () => 0;
  const root = { dataset: {}, appendChild() {} };
  globalThis.document = {
    activeElement: null, documentElement: root,
    getElementById: (id) => (id === "toast-container" ? { appendChild: (el) => toasts.push(el.textContent) } : null),
    querySelector: () => null, querySelectorAll: () => [],
    createElement: () => ({ className: "", textContent: "", style: {}, remove() {} }),
  };
  globalThis.getComputedStyle = () => ({ color: "rgb(17, 17, 17)" });
  globalThis.window = { sidecar: { conversationId: "conv-v011", fetch: async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    rpcLog.push({ method, params });
    const data = await handler(method, params);
    return { ok: data?.ok !== false, status: data?.ok === false ? 409 : 200, json: async () => data };
  } } };
  const mod = (f) => import(pathToFileURL(path.join(studioDir, "ui", f)).href);
  const S = await mod("state.js");
  const P = await mod("presets.js");
  const stream = await mod("stream.js");
  const theme = await mod("theme.js");
  const { state } = S;

  assert.deepEqual(S.ORCHESTRATION_MODE_META.map((m) => m.id), ["passthrough", "direct", "relay", "complex"]);
  assert.deepEqual(["simple", "custom:a1", "custom:release_flow", "passthrough", "direct", "relay", "complex", "custom:", "x"].map((m) => S.normalizeModeId(m)),
    ["relay", "complex", "complex", "passthrough", "direct", "relay", "complex", "direct", "direct"]);
  stream.applyConversationPolicyPayload({ rootConversationId: "conv-v011", orchestrationMode: "custom:release_flow", source: "explicit" });
  assert.deepEqual([S.currentOrchestrationMode(), state.lastNonDirectMode], ["complex", "complex"]);

  // 草稿：勾选修改写入 sessionStorage，刷新后恢复并重新入队
  for (const slot of S.ROLE_SLOT_META) state.presets[slot.key] = S.seedPreset(slot.key);
  const settings = (rev, modeProfiles) => ({ presetRevision: rev, deletedPresets: [], presets: Object.fromEntries(S.ROLE_SLOT_META.map((s) => [s.key, S.seedPreset(s.key)])), modeProfiles });
  P.mergeRemotePresets({ settings: settings(1, structuredClone(S.DEFAULT_MODE_PROFILES)) });
  state.modeProfiles.complex.advisor.stageEnabled = false;
  P.markModeProfileDirty("complex", "advisor");
  assert.deepEqual(JSON.parse(store.get("at-preset-field-drafts:/v011")).__modeProfiles, { complex: { advisor: { stageEnabled: false, enabledKeys: ["advisor_kimi", "advisor_codex", "advisor_claude"] } } });
  state.dirtyModeProfiles.clear();
  state.modeProfiles = structuredClone(S.DEFAULT_MODE_PROFILES);
  P.restorePresetDrafts();
  assert.deepEqual([state.modeProfiles.complex.advisor.stageEnabled, [...state.dirtyModeProfiles.keys()]], [false, ["complex.advisor"]]);

  // 冲突重基：远端改了另一组 → 合并后携带最新 revision 重试，本地修改不丢
  const theirs = structuredClone(S.DEFAULT_MODE_PROFILES);
  theirs.relay.executor = { enabledKeys: ["executor_codex"], preferredKey: "executor_codex" };
  let calls = 0;
  handler = (method, params) => (++calls === 1
    ? { ok: false, code: "PRESET_REVISION_CONFLICT", error: "conflict", details: { currentRevision: 2, settings: settings(2, theirs) } }
    : { result: { settings: settings(3, params.modeProfiles) } });
  await P.saveAllRolePresets();
  const saves = rpcLog.filter((r) => r.method === "saveSettings").map((r) => r.params);
  assert.deepEqual(saves.map((p) => p.expectedPresetRevision), [1, 2]);
  assert.deepEqual([saves[1].modeProfiles.relay.executor.enabledKeys, saves[1].modeProfiles.complex.advisor.stageEnabled], [["executor_codex"], false]);
  assert.deepEqual([P.hasPendingPresetChanges(), state.serverPresetRevision, store.has("at-preset-field-drafts:/v011")], [false, 3, false]);

  // 主题：按已生效 data-theme 翻转并写入 localStorage；存储受限时回退内存
  state.themeMode = "auto";
  theme.applyStudioTheme();
  assert.deepEqual([root.dataset.themeMode, root.dataset.theme], ["auto", "dark"], "宿主 --background 为暗色时 auto 判定 dark");
  theme.toggleStudioTheme();
  assert.deepEqual([root.dataset.themeMode, root.dataset.theme, local.get("at-theme-mode")], ["light", "light", "light"]);
  theme.toggleStudioTheme();
  assert.deepEqual([root.dataset.theme, local.get("at-theme-mode")], ["dark", "dark"]);
  globalThis.localStorage = { getItem() { throw Error("denied"); }, setItem() { throw Error("denied"); } };
  assert.equal(theme.setThemeMode("light"), "light", "Webview 存储受限时不抛错");
  assert.deepEqual([theme.readStoredThemeMode(), root.dataset.theme], ["light", "light"], "回退内存 state.themeMode");
});

/* ---------- 本机无头 Edge 实测：380x820 零横向溢出 / 1440x900 宽屏多栏 / 宿主暗色变量下切亮色 ---------- */
const browserExe = resolveHeadlessBrowserExecutable();
const browserSkip = !browserExe && process.env.AGENT_TOWER_REQUIRE_BROWSER !== "1"
  ? "本机未安装 Chromium 内核浏览器（Chrome / Edge / Chromium）"
  : false;

test("v0.1.1 无头 Edge 实测：380x820 零横向溢出、1440x900 宽屏多栏、宿主暗色变量下点击主题按钮真实变亮", { skip: browserSkip }, () => withProjectSandbox("v011-edge", async (dir) => {
  const now = Date.now();
  const threads = [
    { id: "host", isNativeHost: true, status: "running", memberName: "主会话" },
    { id: "w1", parentThreadId: "host", status: "running", memberName: "Claude 执行", provider: "claude-code", model: "claude-opus-5-5",
      livePulse: { phase: "tool", waitingOn: "Tool-" + "x".repeat(120), supportsNativeSteer: true, budgetWarned: true,
        stopRule: "tool_hard_stall", autoStopInSeconds: 80, idleSeconds: 4, transportIdleSeconds: 2 },
      activeRunId: "r1", currentRun: { id: "r1", status: "running", prompt: "布局验收",
        timings: { warmHit: 1, worktreeMs: 420, snapshotMs: 350, sessionBoundMs: 260, firstTextMs: 1800 } } },
    { id: "w2", parentThreadId: "host", status: "queued", memberName: "Sol 攻坚", provider: "codex", model: "gpt-6.2-sol" },
    ...Array.from({ length: 6 }, (_, i) => ({ id: `done-${i}`, status: "completed", memberName: `done-${i}` })),
  ].map((t) => ({ ...t, createdAt: now - 5000, updatedAt: now, rootConversationId: "root" }));
  const boardMessages = Array.from({ length: 14 }, (_, i) => ({ seq: i + 1, ts: now + i, threadId: i % 2 ? "w1" : "w2", agent: i % 2 ? "w1" : "w2",
    text: `进展 ${i + 1} · 超长路径 sidecars/studio/ui/config-view.js${"#".repeat(i === 3 ? 160 : 0)} 修改完成`, rootConversationId: "root" }));
  Object.assign(threads.find(t => t.id === "done-0"), { status: "failed", currentRun: { id: "r-done", status: "failed",
    checkpoint: { lastCompletedTool: "x".repeat(120), pendingTools: ["Edit"], worktreePath: "/repo/" + "y".repeat(200), hasSideEffects: true } } });
  Object.assign(boardMessages[0], { threadId: "done-0", agent: "done-0" });
  const modeProfiles = {
    relay: { executor: { enabledKeys: ["executor_claude", "executor_codex"], preferredKey: "executor_claude" } },
    complex: {
      advisor: { stageEnabled: true, enabledKeys: ["advisor_kimi", "advisor_codex", "advisor_claude"] },
      executor: { enabledKeys: ["executor_kimi", "executor_codex", "executor_claude", "executor_hydrogen"], preferredKey: "executor_claude" },
      reviewer: { stageEnabled: false, enabledKeys: ["reviewer"], preferredKey: "reviewer" },
    },
  };
  // v0.3.10 工区卡片流：2 个活体（运行中 / 已停笔残留）+ 2 条履历（长路径、长结论），补丁仅按需单文件拉取
  const longPath = `sidecars/studio/ui/${"deeply-nested-folder/".repeat(4)}worktree-view-with-a-very-long-name.js`;
  const lightFiles = [{ path: longPath, status: "modified", additions: 12, deletions: 3 }, { path: "core/orchestrator/worktrees.mjs", status: "added", additions: 40, deletions: 0 }];
  const worktreeFixture = {
    worktrees: [
      { id: "wt-run", worktreePath: "F:/repo/.agent-tower/worktrees/wt-run", repoRoot: "F:/repo", branch: `tower/${"long-branch-".repeat(6)}run`, threadId: "w1",
        rootConversationId: "root", threadTitle: "布局验收" + "超长标题".repeat(12), memberLabel: "Claude 执行", liveStep: `$ node scripts/test.mjs ${"v011 ".repeat(14)}`, files: lightFiles, filesCount: 34, dirty: true },
      { id: "wt-idle", worktreePath: "F:/repo/.agent-tower/worktrees/wt-idle", repoRoot: "F:/repo", branch: "tower/idle", threadId: "done-0",
        rootConversationId: "root", threadTitle: "已停笔残留", files: lightFiles.slice(1), dirty: true },
    ],
    history: [
      { id: "wt-h1", threadId: "done-1", runId: "r-h1", rootConversationId: "root", title: "已合入的活", memberLabel: "done-1", branch: "tower/h1", repoRoot: "F:/repo",
        outcome: "integrated", strategy: "apply_unstaged", files: lightFiles, filesCount: 2, additions: 52, deletions: 3, durationMs: 95000, completedAt: now - 1000,
        summary: "完成工区卡片流改造，" + "结论正文".repeat(60) },
      { id: "wt-h2", threadId: "gone", runId: "r-h2", rootConversationId: "root", title: "丢弃的活", memberLabel: "已归档分身", branch: "tower/h2", repoRoot: "F:/repo",
        threadArchived: true, outcome: "cleaned", files: [], durationMs: 1000, completedAt: now - 5000, summary: "" },
    ],
  };
  let worktreeDiffCalls = 0;
  const server = http.createServer(async (req, res) => {
    const route = studioRequestPath(req.url);
    if (route === "/blank") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end("<!doctype html><body style=\"margin:0\"></body>"); return; }
    if (route === "/api/stream") { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(": ok\n\n"); return; }
    if (route.startsWith("/api/")) {
      let data = { result: {} };
      if (route === "/api/bootstrap") data = { threads, boardMessages, rootConversationId: "root", settings: { presetRevision: 1, modeProfiles },
        healthIncidents: [{ id: "budget-r1", threadId: "w1", runId: "r1", kind: "budget_warning", status: "open", title: "预算告警" }],
        extensionTemplates: [{ id: "zcode", detected: true, enabled: true, ephemeralSupport: "close-only", envPolicy: "minimal" }],
        systemUpdate: { state: "downloading", installOrigin: "zip", autoUpdateSupported: true, cancellable: true,
          progress: { percent: 42, downloadedBytes: 4200, totalBytes: 10000 } },
        conversationPolicy: { rootConversationId: "root", orchestrationMode: "relay", source: "explicit", policyRevision: 1 } };
      else {
        let body = "";
        for await (const chunk of req) body += chunk;
        const method = (() => { try { return JSON.parse(body).method; } catch { return ""; } })();
        if (method === "listWorktrees") data = { ok: true, result: worktreeFixture };
        else if (method === "getWorktreeDiff") {
          worktreeDiffCalls++;
          data = { ok: true, result: { files: [{ path: longPath, status: "modified", additions: 1, deletions: 1,
            diff: `diff --git a/${longPath} b/${longPath}\n@@ -1 +1 @@\n-old\n+${"x".repeat(400)}\n` }] } };
        }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
      return;
    }
    if (route === "/preload.js") { res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" }); res.end(); return; }
    const asset = resolveStudioAsset(route);
    if (!asset) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": asset.contentType, "X-Content-Type-Options": "nosniff" });
    res.end(asset.content);
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    await withEdge(dir, `http://127.0.0.1:${server.address().port}/blank`, async (evaluate, send) => {
      await until(() => evaluate("document.readyState === 'complete' && location.pathname === '/blank'"), "空白宿主页");
      const evaluateTagged = (body, expr) => evaluate(expr).catch((e) => { throw Error(e.message + " @ " + body.slice(0, 120)); });
      // 同源 iframe 提供真实视口宽度（媒体查询 / 容器查询按 iframe 视口生效）
      const frame = (id, w, h) => evaluate(`new Promise((resolve) => {
        const f = document.createElement('iframe');
        f.id = ${JSON.stringify(id)};
        f.style.cssText = 'display:block;border:0;width:${w}px;height:${h}px';
        f.onload = () => resolve(true);
        f.src = '/?conversationId=root';
        document.body.appendChild(f);
      })`);
      const inFrame = (id, body) => evaluateTagged(body, `(() => { const w = document.getElementById(${JSON.stringify(id)}).contentWindow; const d = w.document; ${body} })()`);
      const booted = (id) => until(() => inFrame(id, "return !!w.__AT_BOOTED && d.querySelectorAll('.board-post').length > 0 && d.querySelector('#conv-dispatch-text').textContent === '简单▾';"), `${id} 首屏`);
      const settle = () => new Promise((r) => setTimeout(r, 180));
      // 等待目标节点渲染（视图切换后由 rAF 合帧重绘）再点击，避免点到尚未生成的节点
      const clickWhen = async (id, selector) => {
        await until(() => inFrame(id, `return !!d.querySelector(${JSON.stringify(selector)});`), `${id} 等待 ${selector}`);
        await inFrame(id, `d.querySelector(${JSON.stringify(selector)}).click();`);
      };
      const overflow = (id) => inFrame(id, `const m = d.querySelector('#studio-main');
        return { doc: d.documentElement.scrollWidth - w.innerWidth, main: m.scrollWidth - m.clientWidth, header: d.querySelector('#studio-header').scrollWidth - d.querySelector('#studio-header').clientWidth };`);
      const checkProgress = async id => {
        await until(() => inFrame(id, "return d.querySelector('#system-update-progress').getBoundingClientRect().width > 0"), "热更新进度条可见");
        assert.equal(await inFrame(id, "return d.querySelector('#system-update-progress').value"), 42);
        assert.deepEqual(await overflow(id), { doc: 0, main: 0, header: 0 }, `${id} 更新面板横向溢出`);
      };
      const checkDrawer = async id => {
        const buttonsFit = await inFrame(id, `const buttons = [...d.querySelectorAll('#watchdog-incidents-banner [data-inc-action]')];
          return buttons.length === 5 && buttons.every(el => { const b = el.getBoundingClientRect();
            return b.width > 0 && b.left >= 0 && b.right <= w.innerWidth;
          });`);
        assert.ok(buttonsFit, id + " 告警按钮未完整显示");
        await clickWhen(id, "[data-open-member=w1]");
        await until(() => inFrame(id, "return !d.querySelector('#member-drawer-backdrop').hidden && d.querySelectorAll('#md-timeline-body .md-timing-pill').length === 5;"), "成员耗时胶囊");
        const fits = await inFrame(id, `const body = d.querySelector('#md-timeline-body');
          return !!body.querySelector('.md-live-pulse-strip') && body.scrollWidth <= body.clientWidth && [...body.querySelectorAll('.md-timing-pill, .md-live-pulse-item')].every(el => {
            const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= w.innerWidth;
          });`);
        assert.ok(fits, id + " 成员抽屉耗时胶囊溢出");
        await clickWhen(id, "#btn-close-member-drawer");
      };

      // 工区页：进页只拉轻量列表不拉补丁；仅非运行态残留卡可丢弃；履历文件回退主仓打开；点 ▸Diff 才按需加载单文件补丁
      const checkWorktrees = async id => {
        const before = worktreeDiffCalls;
        await clickWhen(id, "[role=tab][data-view=diff]");
        await until(() => inFrame(id, "return d.querySelectorAll('#wt-diff-viewer [data-wt-card]').length === 4;"), `${id} 工区卡片流`);
        const cards = await inFrame(id, `return { live: d.querySelectorAll('[data-wt-section=live] [data-wt-card]').length,
          history: d.querySelectorAll('[data-wt-section=history] [data-wt-card]').length,
          cleanup: [...d.querySelectorAll('[data-wt-cleanup]')].map((b) => b.dataset.wtCleanup), patches: d.querySelectorAll('.wt-diff-body').length,
          columns: new Set([...d.querySelectorAll('[data-wt-card]')].map((c) => Math.round(c.getBoundingClientRect().left))).size,
          badge: d.querySelector('#tab-badge-diff').textContent, tab: d.querySelector('[role=tab][data-view=diff] span').textContent,
          historyBase: d.querySelector('[data-wt-section=history] [data-open-file]').dataset.baseDir };`);
        assert.deepEqual(cards, { live: 2, history: 2, cleanup: ["wt-idle"], patches: 0, columns: 1, badge: "2", tab: "工区", historyBase: "F:/repo" }, `${id} 工区卡片流`);
        assert.equal(worktreeDiffCalls, before, "进页不自动拉取补丁");
        assert.deepEqual(await overflow(id), { doc: 0, main: 0, header: 0 }, `${id} 工区页横向溢出`);
        await clickWhen(id, "[data-wt-diff-toggle]");
        await until(() => inFrame(id, "return !!d.querySelector('.wt-diff-body .diff-table');"), `${id} 单文件补丁`);
        assert.equal(worktreeDiffCalls, before + 1);
        assert.deepEqual(await overflow(id), { doc: 0, main: 0, header: 0 }, `${id} 展开补丁后横向溢出`);
        await clickWhen(id, "[role=tab][data-view=board]");
      };

      /* 380x820：紧凑单列，看板 / 工区 / 配置（传话筒 + 复杂阵容）/ 全局与扩展 / 模式浮层 全部零横向溢出 */
      await frame("narrow", 380, 820);
      await booted("narrow");
      await checkDrawer("narrow");
      await clickWhen("narrow", "[data-open-member=done-0]");
      await until(() => inFrame("narrow", "return !!d.querySelector('.md-checkpoint-card .md-checkpoint-warning');"), "断点现场");
      assert.ok(await inFrame("narrow", `const card = d.querySelector('.md-checkpoint-card');
        return card.scrollWidth <= card.clientWidth && card.getBoundingClientRect().right <= w.innerWidth;`), "窄栏断点卡片溢出");
      await clickWhen("narrow", "#btn-close-member-drawer");
      await checkWorktrees("narrow");
      const narrowSteps = [
        ["board", ""],
        ["roles-relay", "d.querySelector('[role=tab][data-view=settings]').click();"],
        ["roles-complex", "d.querySelector('[data-mode-scope=complex]').click();"],
        ["drawer", "d.querySelector('[data-member-more=executor_codex]').click();"],
        ["general", "d.querySelector('[role=tab][data-view=global]').click(); d.querySelector('[data-settings-pane=general]').click();"],
        ["extensions", "d.querySelector('[data-settings-pane=extensions]').click();"],
        ["popover", "d.querySelector('[role=tab][data-view=board]').click(); d.querySelector('#btn-conv-dispatch-toggle').click();"],
      ];
      for (const [label, js] of narrowSteps) {
        if (js) await inFrame("narrow", js);
        await settle();
        if (label === "general") await checkProgress("narrow");
        if (label === "extensions") assert.ok(await inFrame("narrow", "return !!d.querySelector('[data-ext-env-policy=zcode]')?.getClientRects().length;"));
        assert.deepEqual(await overflow("narrow"), { doc: 0, main: 0, header: 0 }, `380px ${label} 出现横向溢出`);
      }
      const narrow = await inFrame("narrow", `const cs = (s) => w.getComputedStyle(d.querySelector(s));
        const pill = d.querySelector('#btn-conv-dispatch-toggle').getBoundingClientRect();
        const pop = d.querySelector('#conv-mode-popover').getBoundingClientRect();
        return { rail: cs('#board-side-rail').display, short: cs('#conv-dispatch-text').display, long: w.getComputedStyle(d.querySelector('#btn-conv-dispatch-toggle'), '::after').content, pillText: d.querySelector('#btn-conv-dispatch-toggle').textContent.trim(), pillW: pill.width,
          popInside: pop.left >= 0 && pop.right <= w.innerWidth, roster: d.querySelector('[data-mode-roster=relay]')?.textContent,
          rosterLinks: [...d.querySelectorAll('[data-mode-goto-roster]')].map((b) => b.dataset.modeGotoRoster) };`);
      assert.equal(narrow.rail, "none", "< 1120px 隐藏右侧边栏");
      assert.deepEqual([narrow.short !== "none", narrow.long, narrow.pillText.replace(/\s+/g, " ")], [true, "none", "⚡ 简单▾"], "窄栏胶囊显示短名");
      assert.ok(narrow.pillW <= 96, `胶囊宽 ${narrow.pillW}px 超出 96px`);
      assert.ok(narrow.popInside, "模式浮层不得溢出视口");
      assert.equal(narrow.roster, "已选执行官：Claude★ · Sol");
      assert.deepEqual(narrow.rosterLinks, ["relay", "complex"]);
      // 「配置阵容 →」直达配置页对应阵容
      await clickWhen("narrow", "[data-mode-goto-roster=complex]");
      await until(() => inFrame("narrow", "return d.querySelector('#view-settings:not([hidden]) [data-mode-scope=complex][aria-checked=true]') && d.querySelectorAll('.pool-columns[data-scope=complex] > .pool-group').length === 3;"), "配置阵容直达复杂阵容");

      /* 1440x900：宽屏多栏（先卸载窄栏并扩容顶层视口，避免宽屏 iframe 落在视口外被渲染节流） */
      await evaluate("document.getElementById('narrow')?.remove();");
      await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 960, deviceScaleFactor: 1, mobile: false });
      await frame("wide", 1440, 900);
      await booted("wide");
      await settle();
      const wideBoard = await inFrame("wide", `const cs = (s) => w.getComputedStyle(d.querySelector(s));
        const rail = d.querySelector('#board-side-rail').getBoundingClientRect(); const feed = d.querySelector('#board-feed').getBoundingClientRect();
        return { col: cs('#studio-main').paddingLeft, rail: cs('#board-side-rail').display, railW: Math.round(rail.width), sideBySide: rail.left >= feed.right,
          long: w.getComputedStyle(d.querySelector('#btn-conv-dispatch-toggle'), '::after').content, short: cs('#conv-dispatch-text').display, pillText: d.querySelector('#btn-conv-dispatch-toggle').textContent, cards: d.querySelectorAll('#board-side-rail .rail-card').length,
          members: [...d.querySelectorAll('#board-side-rail [data-open-member]')].map((b) => b.dataset.openMember) };`);
      assert.deepEqual([wideBoard.rail, wideBoard.railW, wideBoard.sideBySide, wideBoard.cards], ["flex", 300, true, 4], "≥ 1120px 主时间线 + 右侧 300px 状态边栏");
      assert.equal(wideBoard.col, "32px", "≥ 1280px --col = min(1440px, 100vw - 64px)");
      assert.deepEqual([wideBoard.long, wideBoard.short, wideBoard.pillText.replace(/\s+/g, " ").trim()], ['"简单模式▾"', "none", "⚡ 简单▾"], "宽屏胶囊经 ::after 显示完整模式名，textContent 不变");
      assert.ok(["w1", "w2", "host"].every((id) => wideBoard.members.includes(id)), "边栏列出活跃 / 排队成员并复用 data-open-member");
      assert.deepEqual(await overflow("wide"), { doc: 0, main: 0, header: 0 }, "1440px 看板横向溢出");
      await checkDrawer("wide");
      await checkWorktrees("wide");
      await clickWhen("wide", "[role=tab][data-view=global]");
      await clickWhen("wide", "[data-settings-pane=general]");
      await checkProgress("wide");
      await clickWhen("wide", "[role=tab][data-view=settings]");
      await clickWhen("wide", "[data-mode-scope=complex]");
      await settle();
      const wideRoles = await inFrame("wide", `const cols = d.querySelector('.pool-columns[data-scope=complex]'); const cs = w.getComputedStyle(cols);
        const tops = [...cols.children].map((g) => Math.round(g.getBoundingClientRect().top));
        return { tracks: cs.gridTemplateColumns.split(' ').length, groups: [...cols.children].map((g) => g.dataset.poolGroup), sameRow: new Set(tops).size === 1,
          skipped: !!d.querySelector('[data-stage-skipped=reviewer]'), stageSwitches: [...d.querySelectorAll('[data-mode-stage-toggle][role=switch]')].map((b) => b.dataset.modeStageToggle + ':' + b.getAttribute('aria-checked')) };`);
      assert.deepEqual(wideRoles, { tracks: 3, groups: ["advisor", "executor", "reviewer"], sameRow: true, skipped: true, stageSwitches: ["advisor:true", "reviewer:false"] }, "≥ 1280px 复杂阵容三栏并排");
      for (const [view, panes] of [["settings", ["roles", "project", "cache"]], ["global", ["general", "global-roles", "extensions", "catalog"]]]) {
        await clickWhen("wide", `[role=tab][data-view=${view}]`);
        for (const pane of panes) {
          await clickWhen("wide", `[data-settings-pane="${pane}"]`);
          if (pane === "roles" || pane === "global-roles") {
            const grid = pane === "roles" ? "#role-presets-grid" : "#global-role-presets-grid";
            await clickWhen("wide", `${grid} [data-member-more=executor_codex]`);
            await until(() => inFrame("wide", `return !!d.querySelector('${grid} [data-member-drawer=executor_codex]');`), "展开成员抽屉");
            assert.equal(await inFrame("wide", `return d.querySelector('${grid} .pool-row').getBoundingClientRect().height;`), 36);
          }
          await settle();
          if (pane === "extensions") assert.ok(await inFrame("wide", "return !!d.querySelector('[data-ext-env-policy=zcode]')?.getClientRects().length;"));
          assert.ok(await inFrame("wide", `return !!d.querySelector('#settings-pane-${pane}').getClientRects().length;`), `${pane} 可见`);
          assert.deepEqual(await overflow("wide"), { doc: 0, main: 0, header: 0 }, `1440px ${pane} 横向溢出`);
        }
      }
      await inFrame("wide", "d.querySelector('[role=tab][data-view=members]').click();");
      await settle();
      assert.ok(await inFrame("wide", "return w.getComputedStyle(d.querySelector('#members-roster-list')).gridTemplateColumns.split(' ').length >= 3;"), "成员视图多列卡片网格");
      assert.deepEqual(await overflow("wide"), { doc: 0, main: 0, header: 0 }, "1440px 成员视图横向溢出");

      /* 宿主在 <html style> 注入暗色变量 → 点击 #btn-theme-toggle 后背景真实变亮并写入 localStorage */
      const lum = (rgb) => { const [r, g, b] = rgb.match(/\d+/g).map(Number); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; };
      const themeState = () => inFrame("wide", `return { bg: w.getComputedStyle(d.body).backgroundColor, theme: d.documentElement.dataset.theme, mode: d.documentElement.dataset.themeMode,
        stored: w.localStorage.getItem('at-theme-mode'), icon: d.querySelector('#theme-toggle-icon').textContent };`);
      await inFrame("wide", "w.localStorage.removeItem('at-theme-mode'); d.documentElement.style.cssText = '--background:#111111; --foreground:#eeeeee';");
      const dark = await until(async () => { const s = await themeState(); return s.bg === "rgb(17, 17, 17)" && s.theme === "dark" && s; }, "auto 模式跟随宿主暗色变量");
      assert.deepEqual([dark.theme, dark.mode, dark.stored, dark.icon], ["dark", "auto", null, "🌙"]);
      await inFrame("wide", "d.querySelector('#btn-theme-toggle').click();");
      const light = await until(async () => { const s = await themeState(); return lum(s.bg) > 0.9 && s; }, "点击一次即变亮");
      assert.deepEqual([light.theme, light.mode, light.stored, light.icon], ["light", "light", "light", "☀️"]);
      const tabColor = await until(async () => { const c = await inFrame("wide", "return w.getComputedStyle(d.querySelector('.sw-tab')).color;"); return lum(c) < 0.5 && c; }, "亮色下文字为深色（高对比度）");
      assert.ok(lum(tabColor) < 0.5, "亮色下文字为深色（高对比度）");
      await inFrame("wide", "d.querySelector('#btn-theme-toggle').click();");
      const back = await until(async () => { const s = await themeState(); return lum(s.bg) < 0.1 && s; }, "再次点击切回暗色");
      assert.deepEqual([back.theme, back.stored], ["dark", "dark"]);
      // 配置页「跟随宿主」改回 auto；偏好持久化到 localStorage，重新加载后仍生效（界面外观主题位于 全局配置 → 默认与外观）
      await inFrame("wide", "d.querySelector('[role=tab][data-view=global]').click(); d.querySelector('[data-settings-pane=general]').click(); d.querySelector('#theme-mode-seg [data-theme-mode=light]').click();");
      assert.equal((await themeState()).stored, "light");
      // 给旧文档打标再刷新：只认新文档完成挂载，避免导航提交前读到旧页面
      await inFrame("wide", "d.documentElement.dataset.v011Stale = '1'; w.location.reload();");
      await until(() => inFrame("wide", "return !!d.body && !d.documentElement.dataset.v011Stale && w.__AT_BOOTED === true && d.documentElement.dataset.themeMode === 'light' && w.getComputedStyle(d.body).backgroundColor === 'rgb(245, 247, 250)';"), "刷新后保持亮色偏好");
      await clickWhen("wide", "[role=tab][data-view=global]");
      await clickWhen("wide", "[data-settings-pane=general]");
      await clickWhen("wide", "#theme-mode-seg [data-theme-mode=auto]");
      const auto = await themeState();
      assert.deepEqual([auto.mode, auto.stored], ["auto", "auto"], "「跟随宿主」改回 auto");

      /* 强制颜色无障碍指示条放在末尾测完显式归零，杜绝子帧媒体模拟残留污染色彩计算 */
      await send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
      assert.equal(await inFrame("wide", `return w.matchMedia('(forced-colors: active)').matches;`), true);
      for (const tabs of ["#main-view-tabs", "#global-settings-subnav"]) {
        const indicators = await inFrame("wide", `return [...d.querySelectorAll('${tabs} button')].filter(b => {
          const line = w.getComputedStyle(b, '::after');
          return line.content !== 'none' && line.borderBlockEndStyle === 'solid' && parseFloat(line.borderBlockEndWidth) > 0;
        }).map(b => b.getAttribute('aria-selected') ?? b.getAttribute('aria-pressed'));`);
        assert.deepEqual(indicators, ["true"], `${tabs} 强制颜色下只有选中项显示实线`);
      }
      await send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "none" }] });
      await send("Emulation.setEmulatedMedia", { features: [] });
      await send("Emulation.clearDeviceMetricsOverride", {});
    });
  } finally {
    server.close();
  }
}));
