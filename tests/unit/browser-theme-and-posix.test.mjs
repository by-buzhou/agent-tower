import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { resolveStudioAsset, studioRequestPath } from "../../core/frontend-assets.mjs";
import {
  fileUriToPath,
  isWorktreeOrTempPath,
  normalizeProjectPath,
  pathToFileUri,
  projectPathKey,
} from "../../sidecars/studio/ui/format.js";
import { resolveHeadlessBrowserExecutable, startSharedEdge, until, withEdge } from "../helpers/edge.mjs";
import { withProjectSandbox } from "../helpers/sandbox.mjs";
test("format.js：POSIX / Windows / UNC file:// 互转、路径键大小写与临时目录识别", () => {
  // 1. fileUriToPath preserves POSIX forward slashes and only converts Windows drive / UNC URIs to backslashes
  assert.equal(fileUriToPath("file:///Users/alice/workspace/demo/core/daemon.mjs"), "/Users/alice/workspace/demo/core/daemon.mjs");
  assert.equal(fileUriToPath("file:///home/alice/App/my%20file.js"), "/home/alice/App/my file.js");
  assert.equal(fileUriToPath("file://localhost/Users/alice/workspace/demo/a.js"), "/Users/alice/workspace/demo/a.js");
  assert.equal(fileUriToPath("file:///C:/Users/alice/workspace/demo/a.js"), "C:\\Users\\alice\\workspace\\demo\\a.js");
  assert.equal(fileUriToPath("file://fileserver/share/demo/my%20file.js"), "\\\\fileserver\\share\\demo\\my file.js");

  // 2. pathToFileUri roundtrips POSIX, Windows drive, UNC, and relative paths with baseDir
  const posixPath = "/Users/alice/workspace/demo/my file.js";
  const posixUri = pathToFileUri(posixPath);
  assert.equal(posixUri, "file:///Users/alice/workspace/demo/my%20file.js");
  assert.equal(fileUriToPath(posixUri), posixPath);
  assert.equal(fileUriToPath(pathToFileUri(".gitignore", "/Users/alice/workspace/demo")), "/Users/alice/workspace/demo/.gitignore");
  assert.equal(fileUriToPath(pathToFileUri("../docs", "/Users/alice/workspace/demo")), "/Users/alice/workspace/docs");

  const winPath = "C:\\Users\\alice\\workspace\\demo\\my file.js";
  const winUri = pathToFileUri(winPath);
  assert.equal(winUri, "file:///C:/Users/alice/workspace/demo/my%20file.js");
  assert.equal(fileUriToPath(winUri), winPath);

  const uncPath = "\\\\fileserver\\share\\demo\\my file.js";
  const uncUri = pathToFileUri(uncPath);
  assert.equal(uncUri, "file://fileserver/share/demo/my%20file.js");
  assert.equal(fileUriToPath(uncUri), uncPath);

  assert.equal(
    pathToFileUri("core/daemon.mjs", "/Users/alice/workspace/demo"),
    "file:///Users/alice/workspace/demo/core/daemon.mjs"
  );
  assert.equal(
    pathToFileUri("core/daemon.mjs", "\\\\fileserver\\share\\demo"),
    "file://fileserver/share/demo/core/daemon.mjs"
  );

  // 3. projectPathKey preserves POSIX case and folds Windows drive paths only
  assert.equal(normalizeProjectPath("file:///Users/alice/workspace/demo/"), "/Users/alice/workspace/demo");
  assert.equal(projectPathKey("/home/alice/App"), "/home/alice/App");
  assert.equal(projectPathKey("/home/alice/app"), "/home/alice/app");
  assert.notEqual(projectPathKey("/home/alice/App"), projectPathKey("/home/alice/app"));
  assert.equal(
    projectPathKey("C:\\Users\\alice\\workspace\\demo\\"),
    projectPathKey("c:/users/alice/workspace/demo")
  );

  // 4. isWorktreeOrTempPath covers macOS /private/tmp & /var/folders alongside Linux / Windows temp paths
  for (const tempPath of [
    "/tmp/job-1",
    "/private/tmp/job-2",
    "/var/folders/ab/cd123/T/job-3",
    "/private/var/folders/ab/cd123/T/job-4",
    "C:\\Users\\alice\\AppData\\Local\\Temp\\job-5",
    "/Users/alice/workspace/demo/.agent-tower/worktrees/wt-1",
  ]) {
    assert.equal(isWorktreeOrTempPath(tempPath), true, `应识别为临时或工作树路径: ${tempPath}`);
  }
  assert.equal(isWorktreeOrTempPath("/Users/alice/workspace/demo"), false);
  assert.equal(isWorktreeOrTempPath("/home/alice/App"), false);
});
test("format.js 加固：#/? 预转义、%25 双重编码与裸 % 安全解码、单字母盘符防误判 UNC、test-runs 沙盒识别", () => {
  // 1. test-runs 沙盒路径识别（Windows 与 POSIX）
  assert.equal(isWorktreeOrTempPath("F:\\repo\\.agent-tower\\test-runs\\run-1"), true);
  assert.equal(isWorktreeOrTempPath("/Users/alice/repo/.agent-tower/test-runs/run-2"), true);
  assert.equal(isWorktreeOrTempPath("/Users/alice/repo/.agent-tower/test-runs"), true);

  // 2. 字面量 # 与 ? 不被 URL 解析腰斩
  assert.equal(fileUriToPath("file:///D:/%E7%A4%BA%E4%BE%8B%E7%9B%AE%E5%BD%95/C#app/dir?v=1"), "D:\\示例目录\\C#app\\dir?v=1");
  assert.equal(fileUriToPath("file:///Users/alice/C#app/foo?bar=1"), "/Users/alice/C#app/foo?bar=1");

  // 3. 最多 2 层 %25 双重编码 + 含裸 % 与非法百分号段安全解码不抛异常
  assert.equal(
    fileUriToPath("file:///D%253A/%25E7%25A4%25BA%25E4%25BE%258B%25E7%259B%25AE%25E5%25BD%2595/%25E5%25AD%2590%25E9%25A1%25B9%25E7%259B%25AE"),
    "D:\\示例目录\\子项目"
  );
  assert.equal(fileUriToPath("file:///Users/alice/my%2520project/demo"), "/Users/alice/my project/demo");
  assert.equal(fileUriToPath("file:///D:/100% done/100%25%20ok/file%ZZ.txt"), "D:\\100% done\\100% ok\\file%ZZ.txt");

  // 4. 单字母盘符落入 host 位时还原为 Windows 盘符路径而非 UNC；多字符主机名仍保持 UNC
  assert.equal(fileUriToPath("file://d:/%E7%A4%BA%E4%BE%8B%E7%9B%AE%E5%BD%95/demo/%E5%AD%90%E9%A1%B9%E7%9B%AE"), "D:\\示例目录\\demo\\子项目");
  assert.equal(fileUriToPath("file://d%3A/%E7%A4%BA%E4%BE%8B%E7%9B%AE%E5%BD%95/demo/%E5%AD%90%E9%A1%B9%E7%9B%AE"), "D:\\示例目录\\demo\\子项目");
  assert.equal(fileUriToPath("file://d%253A/work/demo"), "D:\\work\\demo");
  assert.equal(fileUriToPath("file://d/work/demo"), "D:\\work\\demo");
  assert.equal(fileUriToPath("file://fileserver/share/demo/my%20file.js"), "\\\\fileserver\\share\\demo\\my file.js");
});

test("edge.mjs：三平台浏览器探测优先级与 AGENT_TOWER_REQUIRE_BROWSER=1 硬失败门禁", async () => {
  const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const user = "/Users/alice/Applications/Chromium.app/Contents/MacOS/Chromium";
  for (const [platform, env, paths, expected] of [
    ["darwin", { AGENT_TOWER_BROWSER_PATH: "/chrome", AGENT_TOWER_EDGE_PATH: "/edge" }, ["/chrome", "/edge"], "/chrome"],
    ["win32", { AGENT_TOWER_BROWSER_PATH: "/missing" }, [edge], null],
    ["win32", {}, [edge, chrome], edge], ["win32", {}, [chrome], chrome],
    ["darwin", { HOME: "/Users/alice" }, [mac, user], mac], ["darwin", { HOME: "/Users/alice" }, [user], user],
    ["linux", { PATH: "/bin" }, ["/bin/google-chrome", "/usr/bin/chromium"], "/bin/google-chrome"],
    ["linux", {}, ["/usr/bin/chromium"], "/usr/bin/chromium"], ["linux", {}, [], null],
  ]) assert.equal(resolveHeadlessBrowserExecutable({ platform, env, exists: p => paths.includes(p) }), expected);

  // AGENT_TOWER_REQUIRE_BROWSER=1 with missing browser must reject loudly in both startSharedEdge and withEdge
  const savedEnv = {
    AGENT_TOWER_BROWSER_PATH: process.env.AGENT_TOWER_BROWSER_PATH,
    AGENT_TOWER_EDGE_PATH: process.env.AGENT_TOWER_EDGE_PATH,
    AGENT_TOWER_REQUIRE_BROWSER: process.env.AGENT_TOWER_REQUIRE_BROWSER,
    AGENT_TOWER_SHARED_EDGE_WS: process.env.AGENT_TOWER_SHARED_EDGE_WS,
    AGENT_TOWER_SHARED_EDGE_PORT: process.env.AGENT_TOWER_SHARED_EDGE_PORT,
  };
  try {
    process.env.AGENT_TOWER_BROWSER_PATH = "/nonexistent/browser-bin";
    delete process.env.AGENT_TOWER_EDGE_PATH;
    process.env.AGENT_TOWER_REQUIRE_BROWSER = "1";
    delete process.env.AGENT_TOWER_SHARED_EDGE_WS;
    delete process.env.AGENT_TOWER_SHARED_EDGE_PORT;

    await assert.rejects(() => startSharedEdge(), /Chromium|AGENT_TOWER_BROWSER_PATH/);
    await assert.rejects(() => withEdge(null, "about:blank", async () => {}), /Chromium|AGENT_TOWER_BROWSER_PATH/);
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

const browserExe = resolveHeadlessBrowserExecutable();
const browserSkip = !browserExe && process.env.AGENT_TOWER_REQUIRE_BROWSER !== "1"
  ? "本机未安装 Chromium 内核浏览器（Chrome / Edge / Chromium）"
  : false;

test("双视口布局、宿主主题切换、POSIX 中文链接和输入法回车", { skip: browserSkip }, () => withProjectSandbox("theme-edge", async (dir) => {
  const now = Date.now();
  const threads = [
    { id: "host", isNativeHost: true, status: "running", memberName: "主会话" },
    { id: "w1", parentThreadId: "host", status: "running", memberName: "Claude 执行", provider: "claude-code", model: "claude-opus-5-5",
      livePulse: { phase: "tool", waitingOn: "Tool-" + "x".repeat(120), supportsNativeSteer: true, budgetWarned: true,
        stopRule: "tool_hard_stall", autoStopInSeconds: 80, idleSeconds: 4, transportIdleSeconds: 2 },
      activeRunId: "r1", cumulativeUsage: { totalTokens: 48200 }, currentRun: { id: "r1", status: "running", prompt: "布局验收", usage: { totalTokens: 12400 },
        timings: { warmHit: 1, worktreeMs: 420, snapshotMs: 350, sessionBoundMs: 260, firstTextMs: 1800 } } },
    { id: "w2", parentThreadId: "host", status: "queued", memberName: "Sol 攻坚", provider: "codex", model: "gpt-6.2-sol" },
    ...Array.from({ length: 6 }, (_, i) => ({ id: `done-${i}`, status: "completed", memberName: `done-${i}` })),
  ].map((t) => ({ ...t, projectRoot: "F:/repo", createdAt: now - 5000, updatedAt: now, rootConversationId: "root" }));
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
  const longPath = `sidecars/studio/ui/${"deeply-nested-folder/".repeat(4)}worktree-view-with-a-very-long-name.js`;
  const lightFiles = [{ path: longPath, status: "modified", additions: 12, deletions: 3 }, { path: "core/orchestrator/worktrees.mjs", status: "added", additions: 40, deletions: 0 }];
  const worktreeFixture = {
    worktrees: [
      { id: "wt-run", worktreePath: "F:/repo/.agent-tower/worktrees/wt-run", repoRoot: "F:/repo", branch: `tower/${"long-branch-".repeat(6)}run`, threadId: "w1",
        rootConversationId: "root", threadTitle: "布局验收" + "超长标题".repeat(12), memberLabel: "Claude 执行", liveStep: `$ node scripts/test.mjs ${"theme ".repeat(14)}`, files: lightFiles, filesCount: 34, dirty: true },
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
  boardMessages.at(-1).text = "中文路径 [入口文件](file:///Users/alice/workspace/demo/core/daemon.mjs#L12)";
  const MB = 1024 * 1024;
  const cacheFixture = {
    ok: true, projectRoot: "F:/repo", exists: true, totalBytes: 20 * MB, reclaimableBytes: 6 * MB, scannedAt: now, projectIdle: true,
    worktrees: [{ worktreePath: "F:/repo/.agent-tower/worktrees/wt-alpha", branch: "tower/alpha", memberLabel: "执行官 A", bytes: 2 * MB, cleanable: true, reasons: [] }],
    worktreeCount: 1, idleWorktreeCount: 1, protectedWorktreeCount: 0,
    areas: {
      tmp: { bytes: 0, reclaimableBytes: 0, itemCount: 0 }, testRuns: { bytes: 4096, reclaimableBytes: 4096, itemCount: 1 },
      logs: { bytes: 2048, reclaimableBytes: 1024, itemCount: 2 }, conversations: { bytes: 16 * MB, reclaimableBytes: MB, fragmentBytes: 2 * MB },
      worktrees: { bytes: 2 * MB, reclaimableBytes: 2 * MB, totalCount: 1, cleanableCount: 1, protectedCount: 0 },
    },
    nativeMirrors: { inspected: true, threadCount: 2, itemCount: 10, estimatedBytes: MB },
    archivedThreads: { inspected: true, threadCount: 2, runCount: 3, turnItemCount: 20, estimatedBytes: MB },
  };
  let sends = 0;
  let worktreeDiffCalls = 0;
  const rpcCalls = [];
  let unboundProjectRpcs = 0;
  let mixedQueue = false;
  const server = http.createServer(async (req, res) => {
    const route = studioRequestPath(req.url);
    if (route === "/blank") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end("<!doctype html><body style=\"margin:0\"></body>"); return; }
    if (route === "/api/stream") { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write(": ok\n\n"); return; }
    if (route === "/api/health") { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ok: true })); return; }
    if (route === "/api/bootstrap") {
      const convParam = new URL(req.url, "http://127.0.0.1").searchParams.get("conversationId");
      if (!convParam) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ version: "0.3.16", threads: [], boardMessages: [], availableConversations: [], settings: { presetRevision: 1, defaultOrchestrationMode: "relay" } }));
        return;
      }
      const data = { version: "0.3.16", threads, boardMessages, rootConversationId: "root", workspace: "F:/repo", projectName: "repo",
        settings: { presetRevision: 1, modeProfiles },
        projectConfig: { workspace: "F:/repo", projectKey: "f:/repo", enabled: true, specEnabled: true, rosterSource: "global_template", externalSessionMode: "inherit", externalSessionVisible: false },
        healthIncidents: [{ id: "budget-r1", threadId: "w1", runId: "r1", kind: "budget_warning", status: "open", title: "预算告警" }],
        extensionTemplates: [
          { id: "zcode", name: "ZCode", detected: true, enabled: true, ephemeralSupport: "close-only", envPolicy: "minimal", protocol: "acp", command: "zcode", defaultModels: [{ id: "zcode-model", name: "ZCode Model", efforts: ["low", "high"], contextWindow: 128000 }] },
          { id: "dsh", name: "DSH", detected: true, enabled: true, envPolicy: "inherit", protocol: "acp", command: "dsh", defaultModels: [{ id: "dsh-model", name: "DSH Model", efforts: ["low", "high"], contextWindow: 200000 }] },
          { id: "demo-lib", name: "DemoLib 模板", enabled: false, detected: false, protocol: "acp", command: "demo-lib", description: "演示可接入模板" },
        ],
        systemUpdate: { state: "downloading", latestVersion: "0.3.17", hasUpdate: true, installOrigin: "zip", autoUpdateSupported: true, cancellable: true,
          progress: { percent: 42, downloadedBytes: 4200, totalBytes: 10000 } },
        specCuration: { workspace: "F:/repo", specEnabled: true, autoTrigger: false, singleMaxKb: 2, totalMaxKb: 16, pendingProposal: null, archive: { exists: false } },
        conversationPolicy: { rootConversationId: "root", orchestrationMode: "relay", source: "explicit", policyRevision: 1 } };
      data.pendingRequests = mixedQueue ? [
        { id: "approve", threadId: "w1", kind: "approval", title: "批准读取", options: ["approve_once"], createdAt: now },
        { id: "question", threadId: "w1", kind: "question", provider: "codex", questions: [
          { id: "files", question: "选择文件", multiSelect: true, options: ["甲", "乙", "丙"] },
          { id: "mode", question: "运行方式", options: ["自动", "手动"] },
        ] },
      ] : [];
      if (mixedQueue) data.specCuration.pendingProposal = { id: "proposal", status: "pending", changes: [{ path: "a.md" }] };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
      return;
    }
    if (route.startsWith("/api/")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      let parsed = {};
      try { parsed = JSON.parse(body); } catch {}
      const method = parsed.method || "";
      const params = parsed.params || {};
      rpcCalls.push({ method, params });
      if (!params.conversationId && ["listProjectSpecs", "getRuntimeCacheStatus", "specCuration"].includes(method)) unboundProjectRpcs++;
      let data = { ok: true, result: {} };
      if (["launchThread", "sendToThread"].includes(method)) sends++;
      if (method === "listWorktrees") data = { ok: true, result: worktreeFixture };
      else if (method === "getWorktreeDiff") {
        worktreeDiffCalls++;
        data = { ok: true, result: { files: [{ path: longPath, status: "modified", additions: 1, deletions: 1,
          diff: `diff --git a/${longPath} b/${longPath}\n@@ -1 +1 @@\n-old\n+${"x".repeat(400)}\n` }] } };
      } else if (method === "setConversationPolicy") {
        const mode = params.orchestrationMode || "relay";
        data = { ok: true, result: { conversationPolicy: { rootConversationId: "root", orchestrationMode: mode,
          dispatchEnabled: mode === "relay" || mode === "complex", policyRevision: 2, source: "explicit" } } };
      } else if (method === "listProjectSpecs") {
        data = { ok: true, result: { workspace: "F:/repo", specs: [], pluginSpecs: [], counts: { plugin: 5, business: 0, coding: 0 },
          specEnabled: true, totalProjectBytes: 2048,
          curation: { workspace: "F:/repo", specEnabled: true, autoTrigger: false, singleMaxKb: 2, totalMaxKb: 16 } } };
      } else if (method === "specCuration") {
        data = { ok: true, result: { ok: true, curation: { workspace: "F:/repo", specEnabled: true, autoTrigger: false, singleMaxKb: 2, totalMaxKb: 16 } } };
      } else if (method === "getRuntimeCacheStatus") {
        data = { ok: true, result: cacheFixture };
      } else if (method === "saveExtensionProvider") {
        data = { ok: true, result: { customProviders: [{ id: params.id, name: params.id, enabled: params.enabled !== false, envPolicy: params.envPolicy || "minimal", command: params.command || params.id }] } };
      } else if (method === "saveSettings") {
        data = { ok: true, result: { ok: true, settings: {}, presets: params.presets || {}, modeProfiles: params.modeProfiles } };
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
      const evaluateTagged = (body, expr) => evaluate(expr).catch((e) => { throw Error(e.message + " @ " + body.slice(0, 140)); });
      const frame = (id, w, h, src = "/?conversationId=root") => evaluate(`new Promise((resolve) => {
        const f = document.createElement('iframe');
        f.id = ${JSON.stringify(id)};
        f.style.cssText = 'display:block;border:0;width:${w}px;height:${h}px';
        f.onload = () => resolve(true);
        f.src = ${JSON.stringify(src)};
        document.body.appendChild(f);
      })`);
      const inFrame = (id, body) => evaluateTagged(body, `(() => { const w = document.getElementById(${JSON.stringify(id)}).contentWindow; const d = w.document; ${body} })()`);
      const booted = (id) => until(() => inFrame(id, "return !!w.__AT_BOOTED && d.querySelectorAll('#current-workbench-root [data-open-task]').length > 0 && d.getElementById('at-composer').hidden;"), `${id} 当前工作台首屏`);
      const settle = () => evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
      const clickWhen = async (id, selector) => {
        await until(() => inFrame(id, `return !!d.querySelector(${JSON.stringify(selector)});`), `${id} 等待 ${selector}`);
        await inFrame(id, `d.querySelector(${JSON.stringify(selector)}).click();`);
      };
      const overflow = (id) => inFrame(id, `const m = d.querySelector('#studio-main');
        return { doc: d.documentElement.scrollWidth - w.innerWidth, main: m.scrollWidth - m.clientWidth, header: d.querySelector('#studio-header').scrollWidth - d.querySelector('#studio-header').clientWidth };`);
      const zeroOverflow = async (id, label) => {
        assert.deepEqual(await overflow(id), { doc: 0, main: 0, header: 0 }, `${id} ${label} 横向溢出`);
        const gaps = await inFrame(id, `return [...d.querySelectorAll('.settings-detail .set-row-main')]
          .filter(el => el.getClientRects().length && w.getComputedStyle(el.parentElement).flexDirection === 'column')
          .map(el => Math.round(el.getBoundingClientRect().bottom - el.lastElementChild.getBoundingClientRect().bottom));`);
        assert.ok(gaps.every(gap => gap < 12), `${id} ${label} 竖排说明下方多余留白 ${gaps}px`);
      };
      const checkUpdateHeader = async id => {
        await until(() => inFrame(id, "return d.getElementById('tab-badge-diff').textContent === '2';"), id + " 首屏加载工作树");
        assert.ok(await inFrame(id, `return ['board','members','diff'].every(key => {
          const b = d.getElementById('tab-badge-'+key);
          return b.hidden && Number(b.textContent)>0 && b.getClientRects().length===0;
        });`), id + " 兼容徽标保留读数且不显示");
        const cardMeta = () => inFrame(id, `const meta = d.querySelector('[data-open-task=w1] .task-card-meta');
          return [meta.querySelector('.task-elapsed').textContent, meta.textContent.match(/本轮/g)?.length, meta.textContent.includes('累计'), meta.querySelector('.task-turn-token').textContent];`);
        const initial = await cardMeta();
        assert.deepEqual(initial.slice(1), [1, false, "本轮 12.4K Tok"]);
        await until(async () => (await cardMeta())[0] !== initial[0], id + " 秒表原位更新");
        assert.deepEqual((await cardMeta()).slice(1), initial.slice(1), id + " 秒表不重复写入用量");
        assert.ok(await inFrame(id, `const card = d.querySelector('[data-open-task=w1]');
          const r = card.getBoundingClientRect();
          return [0.03,0.5,0.97].every(x => card.contains(d.elementFromPoint(r.x+r.width*x, r.y+r.height/2)));`), id + " 任务行左右与中部均可命中");
        const header = await inFrame(id, `const t = d.getElementById('swarm-title'), b = d.getElementById('topbar-update-badge');
          const r = b.getBoundingClientRect();
          return { title: t.textContent, clipped: t.scrollWidth > t.clientWidth, version: b.title.includes('v0.3.17'),
            clickable: r.width > 0 && r.height >= 24 && b.contains(d.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) };`);
        assert.deepEqual(header, { title: 'AgentTower', clipped: false, version: true, clickable: true }, id);
        await zeroOverflow(id, "显示更新徽章");
      };
      const checkDetailDiff = async id => {
        assert.ok(await inFrame(id, `const stop = d.querySelector('[data-task-detail=w1] [data-quick-stop=w1]');
          const range = d.createRange();
          range.selectNodeContents(stop);
          const label = range.getBoundingClientRect(), button = stop.getBoundingClientRect();
          return label.width > 0 && Math.abs(label.left + label.width / 2 - button.left - button.width / 2) < 1;`), id + " 停止按钮文字居中");
        const selector = '[data-task-detail=w1] [data-wt-diff-toggle=wt-run]';
        const before = worktreeDiffCalls;
        await clickWhen(id, selector);
        await until(() => inFrame(id, "return !!d.querySelector('[data-task-detail=w1] .wt-diff-body .diff-table');"), id + " 任务详情按文件展开补丁");
        assert.equal(worktreeDiffCalls, before + 1);
        assert.equal(rpcCalls.findLast(r=>r.method === 'getWorktreeDiff').params.filePath, longPath);
        await zeroOverflow(id, "单文件长行补丁");
        await clickWhen(id, selector);
        await until(() => inFrame(id, "return !d.querySelector('[data-task-detail=w1] .wt-diff-body');"), id + " 收起补丁");
        assert.equal(worktreeDiffCalls, before + 1);
      };
      const checkProgress = async id => {
        await until(() => inFrame(id, "return d.querySelector('#system-update-progress').getBoundingClientRect().width > 0"), "热更新进度条可见");
        assert.equal(await inFrame(id, "return d.querySelector('#system-update-progress').value"), 42);
        assert.ok(await inFrame(id, "return d.querySelector('#studio-build-tag').textContent.includes('前端构建')"), "构建标识位于版本页");
      };
      const checkDrawer = async id => {
        mixedQueue = true;
        await clickWhen(id, "#btn-refresh-all");
        await until(() => inFrame(id, "return d.querySelector('.pending-strip-text')?.textContent.includes('4 项');"), id + " 四类待处理同时到达");
        await clickWhen(id, "[data-pending-center-open]");
        await until(() => inFrame(id, "return !!d.querySelector('[data-pending-page], .pending-center-inline');"), `${id} 待处理队列展开`);
        const buttonsFit = await inFrame(id, `const scope = d.querySelector('[data-pending-page]') || d.querySelector('.pending-center-inline');
          const buttons = [...scope.querySelectorAll('[data-inc-action]')];
          return buttons.length === 5 && buttons.every(el => { const b = el.getBoundingClientRect();
            return b.width > 0 && b.left >= 0 && b.right <= w.innerWidth;
          });`);
        assert.ok(buttonsFit, id + " 待处理中心告警按钮未完整显示");
        const center = id === "narrow" ? "[data-pending-page]" : ".pending-center-inline";
        assert.equal(await inFrame(id, `return d.querySelectorAll('${center} [data-pending-key]').length;`), 4);
        await zeroOverflow(id, "四类待处理并存");
        await inFrame(id, `const card = d.querySelector('.request-card[data-req-id=question]');
          for (const value of ['甲','丙','手动']) card.querySelector('input[value="'+value+'"]').click();
          const free = card.querySelector('.req-free-input');
          free.value = '保留说明'; free.dispatchEvent(new w.Event('input', {bubbles: true}));`);
        await clickWhen(id, '[data-pending-page] [data-task-back], [data-pending-center-close]');
        await until(() => inFrame(id, "return !d.querySelector('[data-pending-key]');"), "离开待处理页");
        await clickWhen(id, '[data-collab-view=record]');
        await settle();
        await clickWhen(id, '[data-collab-view=current]');
        await settle();
        await clickWhen(id, '[data-pending-center-open]');
        await clickWhen(id, '[data-req-action=approve_once]');
        await until(() => inFrame(id, "return d.querySelectorAll('[data-pending-key]').length === 3;"), "审批后剩余三项");
        await inFrame(id, `const input = d.querySelector('.req-free-input'); input.focus(); input.setSelectionRange(1,2); d.getElementById('btn-refresh-all').click();`);
        await until(() => inFrame(id, "return d.querySelectorAll('[data-pending-key]').length === 4;"), "刷新重新插入审批卡");
        assert.deepEqual(await inFrame(id, `return [[...d.querySelectorAll('.request-card input:checked')].map(el=>el.value), d.activeElement.value, d.activeElement.selectionStart, d.activeElement.selectionEnd];`),
          [["甲", "丙", "手动"], "保留说明", 1, 2], "跨页、队列换位、刷新后保留勾选、文本与选区");
        await inFrame(id, "d.documentElement.dataset.stale='1'; w.location.reload();");
        await until(() => inFrame(id, "return !d.documentElement.dataset.stale && !!w.__AT_BOOTED && !!d.querySelector('[data-pending-center-open]');"), "重载后恢复待处理入口");
        await clickWhen(id, "[data-pending-center-open]");
        await until(() => inFrame(id, "return d.querySelectorAll('.request-card input:checked').length === 3;"), id + " 整页重载后恢复勾选");
        await clickWhen(id, '[data-req-action=answer]');
        await until(() => inFrame(id, "return !d.querySelector('[data-req-action=answer]');"), "提问处理完成");
        assert.deepEqual(rpcCalls.findLast(r => r.params.requestId === "question").params.answers, { files: { answers: ["甲", "丙", "保留说明"] }, mode: { answers: ["手动"] } });
        mixedQueue = false;
        await clickWhen(id, '#btn-refresh-all');
        await until(() => inFrame(id, "return d.querySelectorAll('[data-pending-key]').length === 1;"), "审批与提案已在其他窗口处理");
        assert.equal(await inFrame(id, "return d.querySelector('#global-requests-banner').getClientRects().length === 0 && d.querySelector('#watchdog-incidents-banner').getClientRects().length === 0;"), true, "顶部不再铺旧长横幅");
        await clickWhen(id, '[data-inc-action=dismiss]');
        await until(() => inFrame(id, "return !d.querySelector('[data-pending-page], .pending-center-inline, [data-pending-center-open]') && d.querySelector('#collab-view-tabs').getClientRects().length > 0;"), "最后一项处理后原帧恢复列表与导航");
        await clickWhen(id, '[data-collab-view="record"]');
        await clickWhen(id, '[data-record-tab="members"]');
        await until(() => inFrame(id, "return !!d.querySelector('#members-roster-list [data-open-member=w1]');"), `${id} 协作成员列表`);
        await clickWhen(id, '#members-roster-list [data-open-member=w1]');
        await until(() => inFrame(id, "return !d.querySelector('#member-drawer-backdrop').hidden && d.querySelectorAll('#md-timeline-body .md-timing-pill').length === 5;"), "成员耗时胶囊");
        const fits = await inFrame(id, `const body = d.querySelector('#md-timeline-body');
          return !!body.querySelector('.md-live-pulse-strip') && body.scrollWidth <= body.clientWidth && [...body.querySelectorAll('.md-timing-pill, .md-live-pulse-item')].every(el => {
            const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= w.innerWidth;
          });`);
        assert.ok(fits, id + " 成员抽屉耗时胶囊溢出");
        await clickWhen(id, "#btn-close-member-drawer");
        await clickWhen(id, '[data-collab-view="current"]');
      };
      const checkWorktrees = async id => {
        const before = worktreeDiffCalls;
        await clickWhen(id, '[data-collab-view="record"]');
        await clickWhen(id, '[data-record-tab="changes"]');
        await until(() => inFrame(id, "return d.querySelectorAll('#wt-diff-viewer [data-wt-card]').length === 4;"), `${id} 代码改动卡片流`);
        const cards = await inFrame(id, `return { pending: d.querySelectorAll('[data-wt-section=pending] [data-wt-card]').length,
          active: d.querySelectorAll('[data-wt-section=active] [data-wt-card]').length,
          history: d.querySelectorAll('[data-wt-section=history] [data-wt-card]').length,
          cleanup: [...d.querySelectorAll('#wt-diff-viewer [data-wt-cleanup]')].map((b) => b.dataset.wtCleanup), patches: d.querySelectorAll('#wt-diff-viewer .wt-diff-body').length,
          columns: new Set([...d.querySelectorAll('#wt-diff-viewer [data-wt-card]')].map((c) => Math.round(c.getBoundingClientRect().left))).size,
          badge: d.querySelector('#tab-badge-diff').textContent,
          mainCollabSelected: d.querySelector('#main-view-tabs [data-view=board]').getAttribute('aria-selected'),
          recordMainSelected: d.querySelector('#collab-view-tabs [data-collab-view=record]').getAttribute('aria-selected'),
          activeCleanupCount: d.querySelectorAll('[data-wt-section=active] [data-wt-cleanup]').length,
          collabVisible: !d.querySelector('#collab-view-tabs').hidden,
          historyBase: d.querySelector('[data-wt-section=history] [data-open-file]').dataset.baseDir };`);
        assert.deepEqual(cards, { pending: 1, active: 1, history: 2, cleanup: ["wt-idle"], patches: 0, columns: 1, badge: "2", mainCollabSelected: "true", recordMainSelected: "true", activeCleanupCount: 0, collabVisible: true, historyBase: "F:/repo" }, `${id} 代码改动三组卡片流`);
        assert.equal(await inFrame(id, "return d.querySelector('#view-diff').textContent.includes('工区履历') || d.querySelector('#view-diff').textContent.includes('独立工区');"), false, "替换晦涩旧工区称谓");
        assert.equal(worktreeDiffCalls, before, "进页不自动拉取补丁");
        await zeroOverflow(id, "代码改动页");
        await clickWhen(id, "#wt-diff-viewer [data-wt-diff-toggle=wt-run]");
        await until(() => inFrame(id, "return !!d.querySelector('#wt-diff-viewer .wt-diff-body .diff-table');"), `${id} 单文件补丁`);
        assert.equal(worktreeDiffCalls, before + 1);
        await zeroOverflow(id, "展开补丁后");
        await clickWhen(id, '[data-collab-view="current"]');
      };

      const checkCollabThemes = async id => {
        try {
          for (const mode of ["light", "dark", "auto", "forced"]) {
            if (mode === "forced") await send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
            else await clickWhen(id, '#theme-mode-seg [data-theme-mode="' + mode + '"]');
            await clickWhen(id, '[data-collab-view=current]');
            await settle();
            assert.ok(await inFrame(id, mode === "forced" ? "return w.matchMedia('(forced-colors: active)').matches;" : `return d.documentElement.dataset.themeMode === '${mode}';`));
            await zeroOverflow(id, mode + " 当前");
            if (mode !== "forced") {
              const ratios = await inFrame(id, `const ctx = d.createElement('canvas').getContext('2d');
                const lum = color => {
                  ctx.fillStyle=color; ctx.fillRect(0,0,1,1);
                  return [...ctx.getImageData(0,0,1,1).data].slice(0,3).map(n=>n/255)
                    .map(c=>c<=0.04045?c/12.92:((c+0.055)/1.055)**2.4)
                    .reduce((sum,c,i)=>sum+c*[0.2126,0.7152,0.0722][i],0);
                };
                return [...d.querySelectorAll('.task-status-label,.task-turn-token')].map(el=>{
                  const a=lum(w.getComputedStyle(el.closest('.task-card')).backgroundColor), b=lum(w.getComputedStyle(el).color);
                  return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
                });`);
              assert.ok(ratios.length && Math.min(...ratios) >= 4.5, id + " " + mode + " 任务状态与用量对比度 " + Math.min(...ratios));
            }
            await clickWhen(id, '[data-collab-view=record]');
            for (const tab of ["activity","members","changes"]) {
              await clickWhen(id, '[data-record-tab=' + tab + ']');
              await settle();
              assert.deepEqual(await inFrame(id, `return ['record-activity-panel','view-members','view-diff'].filter(key=>d.getElementById(key).getClientRects().length);`),
                [{activity:"record-activity-panel",members:"view-members",changes:"view-diff"}[tab]]);
              await zeroOverflow(id, mode + " " + tab);
            }
          }
        } finally {
          await send("Emulation.setEmulatedMedia", { features: [] });
          await clickWhen(id, '[data-collab-view=current]');
          await settle();
        }
      };

      /* ==================== 380x820 窄侧栏 ==================== */
      await frame("narrow", 380, 820);
      await booted("narrow");
      await checkUpdateHeader("narrow");
      await clickWhen("narrow", "#topbar-update-badge");
      await until(() => inFrame("narrow", "return d.getElementById('system-update-section').getClientRects().length > 0;"), "新版徽章直达版本与更新");
      await clickWhen("narrow", '#main-view-tabs [data-view="board"]');
      await settle();
      assert.deepEqual(await inFrame("narrow", "return [w.innerWidth, w.innerHeight];"), [380, 820]);
      await clickWhen("narrow", '[data-collab-view="record"]');
      await clickWhen("narrow", '[data-record-tab="activity"]');
      await until(() => inFrame("narrow", "return !!d.querySelector('#board-feed [data-open-file]');"), "协作动态文件链接");
      assert.deepEqual(await inFrame("narrow", `
        const link = d.querySelector('#board-feed [data-open-file]');
        const range = d.createRange();
        range.selectNodeContents(link);
        return [link.dataset.openFile, link.textContent.includes("入口文件"), range.getBoundingClientRect().width > 0];
      `), ["/Users/alice/workspace/demo/core/daemon.mjs", true, true]);
      await clickWhen("narrow", '[data-collab-view="current"]');
      await until(() => inFrame("narrow", "return !d.getElementById('current-workbench-panel').hidden;"), "返回当前工作台");

      // 顶栏 380px 双行：第二行 4 等分模式条 + 最右侧「分工」，平时底栏 0px
      const narrowHeader = await inFrame("narrow", `
        const tabs = [...d.querySelectorAll('#main-view-tabs [role=tab]')];
        const modes = [...d.querySelectorAll('#topbar-mode-seg [data-topbar-mode]')];
        const mr = modes.map(m => m.getBoundingClientRect());
        const qr = d.getElementById('btn-quick-mode-assign').getBoundingClientRect();
        const tabsRect = d.querySelector('#main-view-tabs').getBoundingClientRect();
        const headRect = d.querySelector('#studio-header').getBoundingClientRect();
        return {
          tabViews: tabs.map(t => t.dataset.view), tabText: tabs.map(t => t.textContent.trim()),
          headerCols: w.getComputedStyle(d.querySelector('.sw-header-row')).gridTemplateColumns.split(' ').length,
          modeLabels: modes.map(m => m.textContent.trim()), modeCols: w.getComputedStyle(d.querySelector('#topbar-mode-seg')).gridTemplateColumns.split(' ').length,
          sameModeTop: new Set(mr.map(r => Math.round(r.top))).size === 1,
          equalModeW: Math.max(...mr.map(r => r.width)) - Math.min(...mr.map(r => r.width)) < 1,
          modeRowBelow: mr[0].top >= tabsRect.bottom - 1,
          quickSameRow: Math.abs(qr.top - mr[0].top) < 2 && qr.left >= mr[3].right - 1 && qr.right <= w.innerWidth && qr.width > 20,
          titleIntact: d.getElementById('swarm-title').scrollWidth <= d.getElementById('swarm-title').clientWidth,
          headerH: headRect.height, pillInDom: !!d.getElementById('btn-conv-dispatch-toggle') && !!d.getElementById('conv-mode-popover'),
          manualLaunchGone: ['#btn-open-dispatch', '#btn-summon-council', '#btn-astra-review', '#btn-empty-council', '#btn-empty-dispatch', '#dispatch-drawer-backdrop', '#council-modal-backdrop', '#review-modal-backdrop'].every(sel => !d.querySelector(sel)),
          boardDupGone: !d.getElementById('btn-board-dispatch'),
          boardTools: ['#btn-collab-search', '#board-search-input', '#btn-board-filter-toggle', '#btn-quick-mode-assign', '#btn-topbar-more'].every(s => !!d.querySelector(s)) && d.getElementById('btn-collab-search').getClientRects().length > 0,
          collabVisible: !d.querySelector('#collab-view-tabs').hidden && d.querySelector('#collab-view-tabs').getClientRects().length > 0,
          composerCollapsed: d.querySelector('#at-composer').hidden && d.getElementById('at-composer').getBoundingClientRect().height === 0 && d.getElementById('composer-bar').hidden,
        };
      `);
      assert.deepEqual(narrowHeader.tabViews, ["board", "settings"]);
      assert.equal(narrowHeader.headerCols, 4);
      assert.ok(narrowHeader.tabText[0].includes("协作") && narrowHeader.tabText[1].includes("设置"));
      assert.deepEqual(narrowHeader.modeLabels, ["原生", "直出", "简单", "复杂"]);
      assert.ok(narrowHeader.modeCols === 4 && narrowHeader.sameModeTop && narrowHeader.equalModeW && narrowHeader.modeRowBelow && narrowHeader.quickSameRow && narrowHeader.titleIntact, `窄栏模式条与分工按钮布局不符：${JSON.stringify(narrowHeader)}`);
      assert.ok(narrowHeader.headerH < 110 && narrowHeader.pillInDom && narrowHeader.boardDupGone && narrowHeader.manualLaunchGone && narrowHeader.boardTools && narrowHeader.collabVisible && narrowHeader.composerCollapsed, `窄栏顶栏/0px底栏契约失败：${JSON.stringify(narrowHeader)}`);

      // 二级栏搜索默认折叠、展开过滤、收起清空
      await clickWhen("narrow", "#btn-collab-search");
      assert.equal(await inFrame("narrow", "return !d.getElementById('collab-search-box').hidden;"), true);
      await inFrame("narrow", `const s = d.getElementById('board-search-input'); s.value = 'Sol 攻坚'; s.dispatchEvent(new w.Event('input', { bubbles: true }));`);
      await until(() => inFrame("narrow", "return [...d.querySelectorAll('#current-workbench-root [data-open-task]')].length === 1;"), "当前列表实时搜索过滤");
      await clickWhen("narrow", "#btn-collab-search-close");
      assert.equal(await inFrame("narrow", "return d.getElementById('collab-search-box').hidden && d.getElementById('board-search-input').value === '';"), true, "收起搜索即清空");

      // 快捷模式条直控 → setConversationPolicy；再切回简单
      await clickWhen("narrow", '#topbar-mode-seg [data-topbar-mode="direct"]');
      await until(() => rpcCalls.some((r) => r.method === "setConversationPolicy" && r.params.orchestrationMode === "direct"), "模式直控直出 RPC");
      await clickWhen("narrow", '#topbar-mode-seg [data-topbar-mode="relay"]');
      await until(() => inFrame("narrow", `return d.querySelector('[data-topbar-mode="relay"]').getAttribute('aria-pressed') === 'true';`), "切回简单模式");

      // 更多菜单收纳连接/遥测/刷新/复制链接/亮暗快切/版本；模式说明浮层与配置阵容直达
      await clickWhen("narrow", "#btn-topbar-more");
      assert.ok(await inFrame("narrow", `return !d.getElementById('topbar-more-popover').hidden && ['#conn-live-badge','#btn-token-breakdown','#btn-refresh-all','#btn-copy-studio-url','#btn-theme-toggle','#topbar-version-label'].every(s => d.querySelector(s).getClientRects().length > 0);`), "更多菜单收纳项全部可见");
      await clickWhen("narrow", "#btn-token-breakdown");
      assert.ok(await inFrame("narrow", `return !d.getElementById('token-popover').hidden && !!d.getElementById('hdr-telemetry-brief').textContent.trim();`), "遥测 Token 明细可见");
      await clickWhen("narrow", "#btn-mode-guide-menu");
      await until(() => inFrame("narrow", "const p = d.getElementById('conv-mode-popover'); return !p.hidden && p.getClientRects().length > 0;"), "窄栏模式说明浮层可见");
      assert.deepEqual(await inFrame("narrow", `const pop = d.querySelector('#conv-mode-popover').getBoundingClientRect();
        return { inside: pop.left >= 0 && pop.right <= w.innerWidth, links: [...d.querySelectorAll('[data-mode-goto-roster]')].map(b => b.dataset.modeGotoRoster) };`),
        { inside: true, links: ["relay", "complex"] });
      await zeroOverflow("narrow", "模式浮层");
      await clickWhen("narrow", "[data-mode-goto-roster=complex]");
      await until(() => inFrame("narrow", "return !!d.querySelector('#view-settings:not([hidden]) [data-mode-editor=complex]');"), "配置阵容直达复杂模式分工子页");

      assert.deepEqual(await inFrame("narrow", `return {
        groups: [...d.querySelectorAll('[data-mode-editor=complex] .roster-mode-group')].map(g => g.dataset.poolGroup),
        switches: [...d.querySelectorAll('[data-mode-editor=complex] [data-mode-stage-toggle][role=switch]')].map(b => b.dataset.modeStageToggle + ':' + b.getAttribute('aria-checked')),
        advisorStars: d.querySelectorAll('[data-mode-editor=complex] [data-mode-group=advisor][data-mode-member-star]').length,
        autoToggles: d.querySelectorAll('[data-curation-auto-toggle]').length,
        mobileBack: d.getElementById('btn-settings-mobile-back').getClientRects().length > 0,
        visibleTitles: [...d.querySelectorAll('#settings-page-title, .roster-mode-editor .roster-subpage-title')].filter(el => el.getClientRects().length).length,
        sticky: w.getComputedStyle(d.querySelector('.roster-mode-subpage-top')).position,
        editorBackText: d.querySelector('[data-mode-editor=complex] [data-roster-back]').textContent.trim(),
        collabBarHidden: d.querySelector('#collab-view-tabs').getClientRects().length === 0,
      };`), { groups: ["advisor", "executor", "reviewer", "curator"], switches: ["advisor:true", "reviewer:false"], advisorStars: 0, autoToggles: 0, mobileBack: false, visibleTitles: 0, sticky: "sticky", editorBackText: "‹ 返回协作", collabBarHidden: true });
      await zeroOverflow("narrow", "复杂模式分工子页");
      await clickWhen("narrow", '[data-mode-editor-switch="relay"]');
      await until(() => inFrame("narrow", "return !!d.querySelector('[data-mode-editor=relay]');"), "分段切到简单模式分工");
      assert.deepEqual(await inFrame("narrow", `return { groups: [...d.querySelectorAll('[data-mode-editor=relay] .roster-mode-group')].map(g => g.dataset.poolGroup), switches: d.querySelectorAll('[data-mode-editor=relay] [data-mode-stage-toggle]').length };`),
        { groups: ["executor"], switches: 0 });
      await clickWhen("narrow", '[data-mode-editor=relay] [data-roster-back="collab"]');
      await until(() => inFrame("narrow", "return !d.getElementById('current-workbench-panel').hidden && !d.querySelector('#collab-view-tabs').hidden;"), "返回协作现场");

      // 顶栏「分工」按当前 relay 一步直达简单模式分工；成员参数设置 › 进完整成员列表
      await clickWhen("narrow", "#btn-quick-mode-assign");
      await until(() => inFrame("narrow", "return !!d.querySelector('#view-settings:not([hidden]) [data-mode-editor=relay]');"), "分工快捷按钮直达简单模式分工");
      await clickWhen("narrow", '[data-mode-editor=relay] .roster-member-settings-link');
      await until(() => inFrame("narrow", "return !!d.querySelector('#role-presets-grid [data-roster-mode-open=relay]');"), "成员参数设置进入完整成员列表");
      await clickWhen("narrow", '[role="tab"][data-view="board"]');
      await until(() => inFrame("narrow", "return !d.querySelector('#view-board').hidden && d.getElementById('at-composer').hidden;"), "回到当前列表且底栏 0px");

      // 记录 · 协作成员：行操作换行、按需弹出纠偏窗、IME 229、关闭归 0px
      await clickWhen("narrow", '[data-collab-view="record"]');
      await clickWhen("narrow", '[data-record-tab="members"]');
      await until(() => inFrame("narrow", "return !!d.querySelector('#members-roster-list [data-focus-composer=w1]');"), "成员行纠偏按钮");
      const memberActionLayout = await inFrame("narrow", `return [...d.querySelectorAll('.member-row-actions')].every(el => {
        const cs = w.getComputedStyle(el);
        return cs.overflowX !== 'auto' && cs.overflowX !== 'scroll' && el.scrollWidth - el.clientWidth <= 1 && [...el.querySelectorAll('button')].every(b => b.getBoundingClientRect().right <= w.innerWidth + 0.5);
      });`);
      assert.ok(memberActionLayout, "成员动作按钮自适应换行无隐形横向滚动");
      await zeroOverflow("narrow", "协作成员列表");

      await clickWhen("narrow", '[data-focus-composer="w1"]');
      assert.equal(await inFrame("narrow", "return d.getElementById('comp-prompt-input') === d.activeElement && !d.getElementById('composer-expanded-body').hidden && d.getElementById('comp-target-heading').textContent.startsWith('纠偏');"), true, "点成员纠偏弹出对应成员发送面板并聚焦");
      await inFrame("narrow", `
        const input = d.getElementById('comp-prompt-input');
        input.value = '中文输入法候选词';
        const evt = new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        Object.defineProperty(evt, 'keyCode', { value: 229 });
        input.dispatchEvent(evt);
      `);
      assert.equal(sends, 0, "输入法选词回车不得派单");
      await clickWhen("narrow", "#btn-composer-close");
      await settle();
      assert.equal(await inFrame("narrow", "return d.getElementById('at-composer').hidden && d.getElementById('at-composer').getBoundingClientRect().height === 0 && d.getElementById('comp-prompt-input').value === '中文输入法候选词';"), true, "关闭后回归 0px 且保留草稿");

      // 任务详情整页推进：隐藏双页签、动作分层、断点现场、详情发起纠偏
      await clickWhen("narrow", '[data-collab-view="current"]');
      await clickWhen("narrow", '[data-open-task="w1"]');
      await until(() => inFrame("narrow", "return !!d.querySelector('[data-task-detail=w1]');"), "w1 任务详情");
      await checkDetailDiff("narrow");
      assert.equal(await inFrame("narrow", "return d.getElementById('collab-view-tabs').getClientRects().length === 0 && d.querySelector('[data-task-detail=w1] [data-task-back]').textContent.trim() === '‹ 当前任务';"), true, "窄屏详情隐藏双页签并吸顶返回");
      await clickWhen("narrow", '[data-task-detail=w1] [data-task-composer]');
      await clickWhen("narrow", '#btn-composer-cfg-pill');
      await until(() => inFrame("narrow", `const b = d.querySelector('#btn-close-cfg-pop'), r = b.getBoundingClientRect();
        return r.height && b.contains(d.elementFromPoint(r.x + r.width/2, r.y + r.height/2));`), "参数弹层未被发送窗裁掉");
      await zeroOverflow("narrow", "纠偏参数弹层");
      await clickWhen("narrow", '#btn-close-cfg-pop');
      assert.equal(await inFrame("narrow", "return !d.getElementById('at-composer').hidden && d.getElementById('comp-target-heading').textContent.includes('纠偏') && d.getElementById('comp-prompt-input').value === '中文输入法候选词';"), true, "详情纠偏复用原目标与草稿");
      await inFrame("narrow", `d.getElementById('comp-prompt-input').value = ''; d.getElementById('btn-composer-close').click();`);
      await clickWhen("narrow", '[data-task-detail=w1] [data-task-back]');
      await until(() => inFrame("narrow", "return d.getElementById('collab-view-tabs').getClientRects().length > 0;"), "返回当前列表恢复双页签");

      const foldMarker = () => inFrame("narrow", "return w.getComputedStyle(d.querySelector('.task-group-fold > summary'),'::before').content;");
      assert.ok((await foldMarker()).includes("▸"));
      await clickWhen("narrow", '.task-group-fold > summary');
      await until(() => inFrame("narrow", "return d.querySelector('[data-open-task=done-1]').getClientRects().length > 0;"), "展开已完成任务");
      assert.ok((await foldMarker()).includes("▾"));
      await clickWhen("narrow", '[data-open-task="done-1"]');
      await until(() => inFrame("narrow", "return !!d.querySelector('[data-task-detail=done-1]');"), "已完成任务详情");
      assert.ok(await inFrame("narrow", "const a = d.querySelector('[data-task-detail=done-1] .task-detail-actions'); return a.textContent.includes('继续对话') && !a.textContent.includes('终审改动') && !a.querySelector('[data-task-review]');"), "已完成主一次动作保留继续对话且无终审改动");
      await clickWhen("narrow", '[data-task-detail=done-1] [data-task-back]');
      await clickWhen("narrow", '[data-open-task="done-0"]');
      await until(() => inFrame("narrow", "return !!d.querySelector('.md-checkpoint-card .md-checkpoint-warning');"), "失败任务详情断点现场");
      assert.ok(await inFrame("narrow", `const card = d.querySelector('.md-checkpoint-card'); const a = d.querySelector('[data-task-detail=done-0] .task-detail-actions');
        return a.textContent.includes('原工单重试') && a.textContent.includes('换模型重试') && card.scrollWidth <= card.clientWidth && card.getBoundingClientRect().right <= w.innerWidth;`), "失败任务动作与断点卡片零溢出");
      await clickWhen("narrow", '[data-task-detail=done-0] [data-task-back]');

      await checkDrawer("narrow");
      await checkWorktrees("narrow");
      await checkCollabThemes("narrow");

      /* 380px 设置：整页目录 → 搜索 → 逐分类推进详情 → ‹ 设置 返回 */
      await clickWhen("narrow", '[role="tab"][data-view="settings"]');
      await until(() => inFrame("narrow", "return !d.querySelector('#view-settings').hidden;"), "进入设置中心");
      const dirState = await inFrame("narrow", `return {
        centerDetail: d.getElementById('settings-center').classList.contains('is-mobile-detail'),
        sidebarVisible: d.querySelector('.settings-sidebar').getClientRects().length > 0,
        detailRects: d.querySelector('.settings-detail').getClientRects().length,
        groups: [...d.querySelectorAll('.settings-nav-group-title')].map(g => g.textContent.trim()),
        itemCount: [...d.querySelectorAll('#settings-subnav [data-settings-pane]')].filter(b => b.getClientRects().length > 0).length,
        summaryShown: [...d.querySelectorAll('#settings-subnav .settings-nav-summary')].every(el => w.getComputedStyle(el).display !== 'none' && el.textContent.trim().length > 0),
        chevronShown: [...d.querySelectorAll('#settings-subnav .settings-nav-chevron')].every(el => w.getComputedStyle(el).display !== 'none'),
      };`);
      assert.equal(dirState.centerDetail, false);
      assert.equal(dirState.sidebarVisible, true);
      assert.equal(dirState.detailRects, 0);
      assert.equal(dirState.groups.length, 3);
      assert.ok(dirState.groups[0].startsWith("当前项目 ·") && dirState.groups[0].includes("repo") && dirState.groups[1].startsWith("全局默认") && dirState.groups[2].startsWith("应用设置"), `目录分组标题不符：${dirState.groups}`);
      assert.equal(dirState.itemCount, 10);
      assert.ok(dirState.summaryShown && dirState.chevronShown, "380px 目录行右侧状态摘要与 › 可见");
      await zeroOverflow("narrow", "380px 设置目录");

      // 搜索过滤与 Esc 清空
      await inFrame("narrow", `const s = d.getElementById('settings-search-input'); s.value = '引擎'; s.dispatchEvent(new w.Event('input', { bubbles: true }));`);
      assert.deepEqual(await inFrame("narrow", `return [...d.querySelectorAll('#settings-subnav [data-settings-pane]')].filter(b => !b.hidden).map(b => b.dataset.settingsPane);`), ["app_engines"]);
      await inFrame("narrow", `const s = d.getElementById('settings-search-input'); s.value = '完全无匹配项xyz'; s.dispatchEvent(new w.Event('input', { bubbles: true }));`);
      assert.equal(await inFrame("narrow", `return !d.getElementById('settings-search-empty').hidden;`), true);
      await inFrame("narrow", `const s = d.getElementById('settings-search-input'); s.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));`);
      assert.equal(await inFrame("narrow", `return [...d.querySelectorAll('#settings-subnav [data-settings-pane]')].filter(b => !b.hidden).length;`), 10);

      const expectedTitles = {
        project_collab: "项目协作", project_members: "成员与分工", project_spec: "项目规范", project_storage: "存储与清理",
        global_defaults: "默认规则", global_members: "默认成员与分工", app_engines: "引擎与模型", app_runtime: "任务运行",
        app_appearance: "外观", app_updates: "版本与更新",
      };
      for (const [pane, title] of Object.entries(expectedTitles)) {
        await until(() => inFrame("narrow", `return !d.getElementById('settings-center').classList.contains('is-mobile-detail');`), `${pane} 目录态`);
        await clickWhen("narrow", `#settings-subnav [data-settings-pane="${pane}"]`);
        await until(() => inFrame("narrow", `return d.getElementById('settings-center').classList.contains('is-mobile-detail') && !!d.getElementById('settings-pane-${pane}') && d.getElementById('settings-pane-${pane}').getClientRects().length > 0 && d.getElementById('settings-page-title').textContent === ${JSON.stringify(title)};`), `${pane} 推进详情`);
        await settle();
        assert.ok(await inFrame("narrow", `return d.getElementById('btn-settings-mobile-back').getClientRects().length > 0 && d.querySelector('.settings-sidebar').getClientRects().length === 0;`), `${pane} 窄栏详情返回条`);

        if (pane === "project_collab") {
          const pc = await inFrame("narrow", `return { path: d.getElementById('project-collab-path').textContent, en: !!d.getElementById('btn-project-enabled'), disp: !!d.getElementById('btn-settings-toggle-dispatch'), ext: d.getElementById('project-external-session-badge').textContent, segN: d.querySelectorAll('#project-external-session-seg [data-ext-session-mode]').length };`);
          assert.deepEqual(pc, { path: "F:/repo", en: true, disp: true, ext: "生效：已隐藏 · 来源：跟随全局", segN: 3 });
        }
        if (pane === "project_members") {
          await until(() => inFrame("narrow", "return !!d.querySelector('#role-presets-grid .roster-curator-section');"), "成员总览 HTML 已渲染");
          assert.deepEqual(await inFrame("narrow", `return { badge: d.getElementById('project-roster-source-badge').textContent,
            hasSync: !!d.getElementById('btn-sync-roster-to-global'), hasReset: !!d.getElementById('btn-reset-roster-to-global'),
            resetPresetsHidden: d.getElementById('btn-reset-presets').hidden, initSpecHidden: d.getElementById('btn-init-project-specs').hidden,
            autoInMembers: d.querySelectorAll('#settings-pane-project_members [data-curation-auto-toggle]').length,
            curatorLabel: d.querySelector('.roster-curator-section .roster-section-title').textContent.trim() };`),
            { badge: "跟随全局默认", hasSync: true, hasReset: true, resetPresetsHidden: true, initSpecHidden: true, autoInMembers: 0, curatorLabel: "规范维护官（不属于任务派发阶段）" });
          // 模板操作菜单收纳 + 同步二次确认不即发 RPC
          await inFrame("narrow", `d.getElementById('roster-template-menu').open = true;`);
          assert.ok(await inFrame("narrow", `return d.getElementById('btn-sync-roster-to-global').getClientRects().length > 0 && d.getElementById('btn-reset-roster-to-global').getClientRects().length > 0;`), "模板操作菜单展开可见两个动作");
          await inFrame("narrow", `d.getElementById('btn-sync-roster-to-global').click();`);
          assert.equal(rpcCalls.filter((r) => r.method === "saveSettings" && r.params.action === "syncProjectToGlobal").length, 0, "首次点击仅进入确认态不发同步 RPC");
          assert.equal(await inFrame("narrow", `return d.getElementById('btn-sync-roster-to-global').textContent;`), "确认设为全局默认？");

          // 成员参数子页：6 项参数、共用提示、只读标识与删除二次确认
          await clickWhen("narrow", '#role-presets-grid [data-roster-member="executor_codex"]');
          await until(() => inFrame("narrow", "return !!d.querySelector('#role-presets-grid [data-member-drawer=executor_codex]');"), "成员参数子页");
          assert.ok(await inFrame("narrow", `const root = d.querySelector('#role-presets-grid');
            return root.textContent.includes('‹ 返回成员与分工') && root.textContent.includes('此成员的参数由简单模式和复杂模式共用；修改引擎、模型或权限会同时影响两种模式')
              && !!root.querySelector('[data-member-label=executor_codex]') && !!root.querySelector('[data-ps-seg=executor_codex]')
              && root.querySelectorAll('[data-ps-key=executor_codex]').length === 4 && root.textContent.includes('标识：')
              && !!root.querySelector('[data-member-description=executor_codex]')
              && !!root.querySelector('[data-member-delete=executor_codex]');`), "成员参数子页六维参数与共用提示");
          await clickWhen("narrow", '#role-presets-grid [data-member-delete="executor_codex"]');
          await until(() => inFrame("narrow", `return d.querySelector('#role-presets-grid [data-member-delete="executor_codex"]')?.textContent === '确认删除？';`), "删除二次确认文案");
          assert.equal(rpcCalls.filter((r) => r.method === "saveSettings" && (r.params.deletePresets || []).length).length, 0, "删除首次点击仅确认");
          await clickWhen("narrow", "#role-presets-grid [data-roster-back]");
          await until(() => inFrame("narrow", "return !!d.querySelector('#role-presets-grid [data-roster-mode-open=relay]');"), "成员参数返回总览");
          await zeroOverflow("narrow", "成员与分工总览");

          await clickWhen("narrow", '#role-presets-grid [data-roster-add]');
          await until(() => inFrame("narrow", "return !!d.querySelector('#member-draft-label');"), "添加成员页打开");
          assert.ok(await inFrame("narrow", `const det = d.querySelector('details.roster-advanced-key'); const k = d.querySelector('#member-draft-key');
            return !!det && !det.open && det.contains(k) && k.closest('details') === det && !!d.querySelector('[data-member-draft-field=description]');`), "添加页成员标识默认折叠且含备注输入");
          await zeroOverflow("narrow", "添加成员页折叠标识表单");
          await clickWhen("narrow", '#role-presets-grid [data-member-draft-cancel]');
          await until(() => inFrame("narrow", "return !!d.querySelector('#role-presets-grid [data-roster-add]');"), "取消添加返回总览");

          // 规范维护官参数子页可编辑引擎/模型/思考强度
          await clickWhen("narrow", '#role-presets-grid .roster-curator-row');
          await until(() => inFrame("narrow", "return !!d.querySelector('[data-curator-provider=curator_codex]');"), "维护官参数子页");
          await zeroOverflow("narrow", "维护官参数子页");
        }
        if (pane === "project_spec") {
          assert.ok(await inFrame("narrow", `return !!d.getElementById('btn-spec-curation-auto') && !!d.getElementById('btn-project-spec-enabled')
            && !!d.getElementById('spec-quota-details') && !d.getElementById('spec-quota-details').open
            && !!d.getElementById('spec-template-archive-details') && d.querySelectorAll('[data-curation-auto-toggle]').length === 0
            && d.getElementById('btn-sync-plugin-spec-templates').textContent === '更新内置规范模板'
            && d.getElementById('btn-init-project-specs').hidden;`), "项目规范开关唯一/折叠容量与模板归档");
        }
        if (pane === "project_storage") {
          await until(() => inFrame("narrow", `return !!d.querySelector('[data-rc-area="worktrees"]');`), "缓存五区明细加载");
          assert.deepEqual(await inFrame("narrow", `return {
            areas: [...d.querySelectorAll('[data-rc-area]')].map(i => i.dataset.rcArea),
            recFold: !!d.querySelector('details[data-rc-fold="recommend"]') && !d.querySelector('details[data-rc-fold="recommend"]').open,
            dangerFold: !!d.querySelector('details[data-rc-fold="danger"]') && !d.querySelector('details[data-rc-fold="danger"]').open,
            text: d.getElementById('runtime-cache-list').textContent,
            refreshLabel: d.getElementById('btn-refresh-runtime-cache').textContent,
          };`).then((r) => ({ ...r, text: [r.text.includes("精简本地会话副本"), r.text.includes("深度压缩会话数据库"), r.text.includes("删除已归档成员的过程明细")] })),
          { areas: ["tmp", "testRuns", "logs", "conversations", "worktrees"], recFold: true, dangerFold: true, text: [true, true, true], refreshLabel: "刷新统计" });
        }
        if (pane === "global_defaults") {
          assert.ok(await inFrame("narrow", `const sel = d.getElementById('sel-default-dispatch-mode');
            return sel.tagName === 'SELECT' && sel.getClientRects().length > 0 && !sel.classList.contains('sr-only')
              && !!d.getElementById('btn-default-project-enabled') && !!d.getElementById('btn-default-spec-enabled')
              && !!d.getElementById('btn-default-external-session-visible') && !!d.getElementById('plugin-spec-template-section')
              && !d.querySelector('#settings-pane-global_defaults #btn-background-external-wait');`), "默认规则下拉与开关及内置模板说明");
        }
        if (pane === "global_members") {
          await clickWhen("narrow", '#global-role-presets-grid [data-roster-member="executor_codex"]');
          await until(() => inFrame("narrow", "return !!d.querySelector('#global-role-presets-grid [data-ps-scope=global][data-ps-field=provider]');"), "全局成员编辑固定 global scope");
          assert.ok(await inFrame("narrow", "return d.getElementById('settings-page-scope').textContent.includes('模板修订 r') && d.getElementById('global-preset-save-status').getClientRects().length > 0;"), "全局模板修订号/总人数与保存状态");
        }
        if (pane === "app_engines") {
          await until(() => inFrame("narrow", "return d.querySelectorAll('#engines-list [data-engine-select]').length > 0;"), "引擎主列表加载");
          await clickWhen("narrow", '#engines-list [data-engine-select="codex"]');
          await until(() => inFrame("narrow", "return d.querySelectorAll('#engines-detail .engine-model-item').length > 0;"), "引擎模型详情");
          await clickWhen("narrow", '#engines-list [data-engine-select="zcode"]');
          await until(() => inFrame("narrow", "return !!d.querySelector('#engines-detail [data-ext-env-policy=zcode]');"), "扩展 envPolicy 详情");
          assert.equal(await inFrame("narrow", `return d.querySelector('#engines-detail [data-ext-env-policy=zcode]').textContent.trim();`), "极简隔离");
          await clickWhen("narrow", '#engines-list [data-engine-select="dsh"]');
          await until(() => inFrame("narrow", "return !!d.querySelector('#engines-detail .engine-hint') && d.querySelector('#engines-detail .engine-hint').textContent.includes('acp');"), "DSH acp 提示");
          await inFrame("narrow", `const s = d.getElementById('catalog-search-input'); s.focus(); s.value = 'zcode-model'; s.dispatchEvent(new w.Event('input', { bubbles: true }));`);
          assert.equal(await inFrame("narrow", "return d.activeElement === d.getElementById('catalog-search-input') && !!d.querySelector('#engines-detail [data-model-id=zcode-model]');"), true, "引擎搜索不丢焦点并过滤模型");
          await inFrame("narrow", `const s = d.getElementById('catalog-search-input'); s.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));`);
          assert.equal(await inFrame("narrow", "return d.getElementById('catalog-search-input').value === '';"), true);
          // 展开可接入模板库
          await inFrame("narrow", `if (d.getElementById('engines-lib-list').hidden) d.querySelector('#engine-workbench [data-ext-lib-toggle]').click();`);
          await clickWhen("narrow", '[data-engine-select="demo-lib"]');
          assert.equal(await inFrame("narrow", `return !!d.querySelector('#engines-detail [data-ext-remove], #engines-detail [data-ext-env-policy]');`), false, "未接入模板没有可移除的配置");
          assert.ok(await inFrame("narrow", `return !!d.querySelector('#engines-detail [data-ext-enable="demo-lib"]') && !!d.querySelector('#engines-detail [data-ext-edit="demo-lib"]');`), "模板库详情可启用与配置");
        }
        if (pane === "app_runtime") {
          assert.ok(await inFrame("narrow", `
            const sw = d.querySelector('#settings-pane-app_runtime button#btn-background-external-wait[role=switch]');
            return !!sw?.getClientRects().length && sw.getAttribute('aria-checked') === 'false' && sw.getAttribute('aria-busy') === 'false'
              && ['aria-labelledby', 'aria-describedby'].every(attr => d.getElementById(sw.getAttribute(attr))?.textContent.trim())
              && sw.getAttribute('aria-labelledby') === 'lbl-background-external-wait'
              && sw.getAttribute('aria-describedby') === 'background-external-wait-desc'
              && d.getElementById('lbl-background-external-wait').textContent === '在后台等待外部子任务'
              && !!sw.closest('.set-row').querySelector('#background-external-wait-save-status[role=status][aria-live=polite]');
          `), "后台等待开关可见与完整 ARIA 契约");
        }
        if (pane === "app_appearance") {
          assert.deepEqual(await inFrame("narrow", `return [...d.querySelectorAll('#theme-mode-seg [data-theme-mode]')].map(b => b.textContent.trim());`), ["跟随宿主", "暗色", "亮色"]);
        }
        if (pane === "app_updates") {
          await checkProgress("narrow");
        }
        await zeroOverflow("narrow", `380px ${pane} ${title}`);
        await clickWhen("narrow", "#btn-settings-mobile-back");
        await until(() => inFrame("narrow", "return !d.getElementById('settings-center').classList.contains('is-mobile-detail') && d.querySelector('.settings-sidebar').getClientRects().length > 0;"), `${pane} 返回目录`);
      }

      // 未绑定窄栏 iframe：四页空态 + 一键前往全局默认
      await frame("unbound", 380, 820, "/");
      await until(() => inFrame("unbound", "return !!w.__AT_BOOTED;"), "未绑定页启动");
      await clickWhen("unbound", "#btn-quick-mode-assign");
      await until(() => inFrame("unbound", "return !d.getElementById('settings-pane-global_members').hidden && !!d.querySelector('#global-role-presets-grid [data-mode-editor=relay]');"), "未绑定分工直达全局默认对应模式分工");
      assert.equal(await inFrame("unbound", "return d.querySelector('#settings-page-title').textContent === '默认成员与分工' && !!d.querySelector('#global-role-presets-grid .roster-mode-switch-seg');"), true);
      assert.equal(unboundProjectRpcs, 0, "未绑定分工直达与停留零项目数据 RPC");
      await zeroOverflow("unbound", "未绑定全局模式分工");
      await clickWhen("unbound", '#main-view-tabs [data-view="settings"]');
      await until(() => inFrame("unbound", "return d.querySelectorAll('#settings-subnav [data-settings-pane]').length === 10 && !d.getElementById('settings-center').classList.contains('is-mobile-detail');"), "未绑定设置目录");
      for (const p of ["project_collab", "project_members", "project_spec", "project_storage"]) {
        await inFrame("unbound", `d.querySelector('#settings-subnav [data-settings-pane="${p}"]').click();`);
        await until(() => inFrame("unbound", "return !d.getElementById('project-unbound-state').hidden && d.getElementById('project-unbound-state').getClientRects().length > 0;"), `${p} 未绑定空态`);
        assert.equal(await inFrame("unbound", `return d.getElementById('settings-pane-${p}').hidden;`), true);
        await zeroOverflow("unbound", `未绑定 ${p}`);
      }
      assert.equal(unboundProjectRpcs, 0, "未绑定项目页零项目数据读写 RPC");
      await clickWhen("unbound", "#btn-unbound-goto-global");
      await until(() => inFrame("unbound", "return d.getElementById('settings-page-title').textContent === '默认规则' && d.getElementById('settings-pane-global_defaults').getClientRects().length > 0;"), "空态直达全局默认");
      await zeroOverflow("unbound", "未绑定跳全局默认");
      await clickWhen("unbound", "#btn-settings-mobile-back");
      await clickWhen("unbound", '[data-settings-pane="global_members"]');
      await clickWhen("unbound", '#global-role-presets-grid [data-roster-member="executor_codex"]');
      await clickWhen("unbound", '#global-role-presets-grid [data-ps-field="model"]');
      await clickWhen("unbound", '#at-open-listbox [data-value="__custom_input__"]');
      await inFrame("unbound", `d.querySelector('#custom-model-id-input').value = 'review-custom-model'; d.querySelector('#btn-confirm-custom-model').click();`);
      await until(() => rpcCalls.some(r => r.method === "saveSettings" && r.params.presets?.executor_codex?.model === "review-custom-model"), "未绑定时全局成员自定义模型落盘");
      const globalSave = rpcCalls.find(r => r.params.presets?.executor_codex?.model === "review-custom-model").params;
      assert.deepEqual([globalSave.scope, globalSave.workspace, globalSave.cwd], ["global", undefined, undefined]);
      assert.equal(unboundProjectRpcs, 0);

      /* ==================== 1440x900 宽屏 ==================== */
      await evaluate("document.getElementById('narrow')?.remove(); document.getElementById('unbound')?.remove();");
      await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 960, deviceScaleFactor: 1, mobile: false });
      await frame("wide", 1440, 900);
      await booted("wide");
      await checkUpdateHeader("wide");
      await clickWhen("wide", "#btn-conv-dispatch-toggle");
      await until(() => inFrame("wide", "return !d.getElementById('conv-mode-popover').hidden && d.getElementById('conv-mode-popover').contains(d.activeElement);"), "说明按钮打开并聚焦模式浮层");
      await inFrame("wide", "d.activeElement.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));");
      assert.equal(await inFrame("wide", "return d.activeElement === d.getElementById('btn-conv-dispatch-toggle') && d.getElementById('conv-mode-popover').hidden;"), true);
      assert.deepEqual(await inFrame("wide", "return [w.innerWidth, w.innerHeight];"), [1440, 900]);
      await settle();
      const wideHeader = await inFrame("wide", `const r = (s) => d.querySelector(s).getBoundingClientRect();
        const l = r('.sw-header-left'), t = r('#main-view-tabs'), m = r('#topbar-mode-seg'), q = r('#btn-quick-mode-assign'), info = r('#btn-conv-dispatch-toggle');
        return { sameRow: Math.abs(l.top - t.top) < 2 && Math.abs(t.top - m.top) < 2,
          modeVisible: d.getElementById('topbar-mode-seg').getClientRects().length > 0,
          quickBetween: Math.abs(q.top - m.top) < 2 && q.left >= m.right - 1 && q.right <= info.left + 1 && q.width > 0,
          pillVisible: d.getElementById('btn-conv-dispatch-toggle').getClientRects().length > 0,
          manualLaunchGone: ['#btn-open-dispatch', '#btn-summon-council', '#btn-astra-review'].every(sel => !d.querySelector(sel)),
          moreClosed: d.getElementById('topbar-more-popover').hidden,
          connInMore: !d.querySelector('#topbar-more-popover #conn-live-badge') ? false : d.querySelector('#topbar-more-popover #conn-live-badge').getClientRects().length === 0,
          themeInMore: d.getElementById('btn-theme-toggle').closest('#topbar-more-popover') === d.getElementById('topbar-more-popover'),
          tokenInMore: d.getElementById('token-popover').closest('#topbar-more-popover') === d.getElementById('topbar-more-popover') };`);
      assert.deepEqual(wideHeader, { sameRow: true, modeVisible: true, quickBetween: true, pillVisible: true, manualLaunchGone: true, moreClosed: true, connInMore: true, themeInMore: true, tokenInMore: true }, `1440 顶栏单行与分工位置契约：${JSON.stringify(wideHeader)}`);

      const wideBoard = await inFrame("wide", `const cs = (s) => w.getComputedStyle(d.querySelector(s));
        return { col: cs('#studio-main').paddingLeft, railDisplay: cs('#board-side-rail').display, railCards: d.querySelectorAll('#board-side-rail .rail-card, [data-rail=mode]').length,
          taskCards: d.querySelectorAll('#current-workbench-root [data-open-task]').length,
          bottomQuickHidden: !d.querySelector('.current-bottom-quick'),
          composerZero: d.getElementById('at-composer').hidden && d.getElementById('at-composer').getBoundingClientRect().height === 0 };`);
      assert.deepEqual(wideBoard, { col: "32px", railDisplay: "none", railCards: 0, taskCards: wideBoard.taskCards > 0 ? wideBoard.taskCards : -1, bottomQuickHidden: true, composerZero: true }, `宽屏移除旧右栏当前模式卡且底栏 0px：${JSON.stringify(wideBoard)}`);
      await clickWhen("wide", '[data-open-task="w1"]');
      await until(() => inFrame("wide", "return !!d.querySelector('.current-has-detail [data-task-detail=w1]');"), "宽屏任务详情右侧自适应");
      assert.equal(await inFrame("wide", "const m = d.querySelector('.current-master-pane').getBoundingClientRect(), dt = d.querySelector('.current-detail-wrap').getBoundingClientRect(); return dt.left >= m.right - 1 && dt.right >= d.querySelector('#view-board').getBoundingClientRect().right - 1 && d.getElementById('collab-view-tabs').getClientRects().length > 0;"), true, "1440 左列表右详情占满工作区且保留双页签");
      await checkDetailDiff("wide");
      await clickWhen("wide", '[data-task-detail=w1] [data-task-composer]');
      await inFrame("wide", "d.getElementById('comp-prompt-input').value = '只发给执行成员';");
      await clickWhen("wide", '.current-master-pane [data-open-task=w2] .task-card-title');
      await until(() => inFrame("wide", "return !!d.querySelector('[data-task-detail=w2]');"), "切换右侧任务详情");
      assert.ok(await inFrame("wide", "return d.getElementById('comp-prompt-input').value === '只发给执行成员' && d.getElementById('comp-target-thread').value === 'w1' && d.getElementById('at-composer').offsetHeight > 0;"));
      await clickWhen("wide", '#btn-comp-steer');
      await until(() => inFrame("wide", "return d.getElementById('at-composer').offsetHeight === 0;"), "发送后回到 0px");
      assert.equal(rpcCalls.findLast(r => r.method === 'sendToThread').params.threadId, "w1");
      await clickWhen("wide", '.current-master-pane [data-open-task=w1]');
      await until(() => inFrame("wide", "return !!d.querySelector('[data-task-detail=w1]');"), "切回执行成员");
      await zeroOverflow("wide", "1440 任务详情");
      await clickWhen("wide", '[data-task-detail=w1] [data-task-back]');
      await clickWhen("wide", '[data-collab-view="record"]');
      await clickWhen("wide", '[data-record-tab="activity"]');
      await until(() => inFrame("wide", "return d.querySelectorAll('#board-feed .board-post').length > 0 && d.getElementById('btn-board-conclusions').getClientRects().length > 0;"), "记录协作动态与仅看结论筛选");
      await clickWhen("wide", "#btn-board-conclusions");
      assert.equal(await inFrame("wide", "return d.getElementById('btn-board-conclusions').getAttribute('aria-pressed');"), "true");
      await clickWhen("wide", "#btn-board-conclusions");
      await clickWhen("wide", '[data-collab-view="current"]');
      await zeroOverflow("wide", "1440 当前工作台");
      await checkDrawer("wide");
      await checkWorktrees("wide");
      await checkCollabThemes("wide");

      // 1440 分层设置中心：236px 目录栏 + 860px 内容区，10 分区逐一验证
      await clickWhen("wide", '#main-view-tabs [role="tab"][data-view="settings"]');
      await until(() => inFrame("wide", "return !d.querySelector('#view-settings').hidden;"), "宽屏进入设置");
      const wideSettingsFrame = await inFrame("wide", `const sb = d.querySelector('.settings-sidebar').getBoundingClientRect();
        const dt = d.querySelector('.settings-detail').getBoundingClientRect();
        return { sidebarW: Math.round(sb.width), detailW: Math.round(dt.width), sideBySide: dt.left >= sb.right,
          backHidden: d.getElementById('btn-settings-mobile-back').getClientRects().length === 0,
          navCount: d.querySelectorAll('#settings-subnav [data-settings-pane]').length,
          collabHidden: d.getElementById('collab-view-tabs').hidden,
          composerHidden: d.getElementById('at-composer').hidden };`);
      assert.deepEqual(wideSettingsFrame, { sidebarW: 236, detailW: 860, sideBySide: true, backHidden: true, navCount: 10, collabHidden: true, composerHidden: true }, `1440 设置分栏尺寸：${JSON.stringify(wideSettingsFrame)}`);

      const widePaneChecks = {
        project_collab: "项目协作", project_members: "成员与分工", project_spec: "项目规范", project_storage: "存储与清理",
        global_defaults: "默认规则", global_members: "默认成员与分工", app_engines: "引擎与模型", app_runtime: "任务运行",
        app_appearance: "外观", app_updates: "版本与更新",
      };
      for (const [pane, title] of Object.entries(widePaneChecks)) {
        await clickWhen("wide", `#settings-subnav [data-settings-pane="${pane}"]`);
        await until(() => inFrame("wide", `return d.getElementById('settings-pane-${pane}').getClientRects().length > 0 && d.getElementById('settings-page-title').textContent === ${JSON.stringify(title)} && d.querySelectorAll('#settings-subnav [data-settings-pane][aria-pressed="true"]').length === 1 && d.querySelector('#settings-subnav [data-settings-pane][aria-pressed="true"]').dataset.settingsPane === "${pane}";`), `宽屏 ${pane} 选中与标题`);
        await settle();

        if (pane === "project_members") {
          await clickWhen("wide", '#role-presets-grid [data-roster-member="executor_codex"]');
          await until(() => inFrame("wide", "return !!d.querySelector('#role-presets-grid [data-member-drawer=executor_codex] .roster-param-grid');"), "宽屏成员参数子页");
          const typeScale = await inFrame("wide", `return { page: w.getComputedStyle(d.getElementById('settings-page-title')).fontSize };`);
          assert.equal(typeScale.page, "19px", "页面标题 19px 字阶");
          await clickWhen("wide", "#role-presets-grid [data-roster-back]");
          await until(() => inFrame("wide", "return !!d.querySelector('#role-presets-grid [data-roster-mode-open=complex]');"), "宽屏返回成员总览");
          await clickWhen("wide", '#role-presets-grid [data-roster-mode-open="complex"]');
          await until(() => inFrame("wide", "return !!d.querySelector('[data-mode-editor=complex]');"), "宽屏复杂模式分工");
          assert.deepEqual(await inFrame("wide", `return { switches: [...d.querySelectorAll('[data-mode-editor=complex] [data-mode-stage-toggle][role=switch]')].map(b => b.dataset.modeStageToggle + ':' + b.getAttribute('aria-checked')),
            groups: [...d.querySelectorAll('[data-mode-editor=complex] .roster-mode-group')].map(g => g.dataset.poolGroup),
            flowBars: d.querySelectorAll('.mode-flow, [data-curation-auto-toggle]').length };`),
            { switches: ["advisor:true", "reviewer:false"], groups: ["advisor", "executor", "reviewer", "curator"], flowBars: 0 });
          await clickWhen("wide", '#role-presets-grid [data-roster-back]');
        }
        if (pane === "project_spec") {
          const scale = await inFrame("wide", `return { sec: w.getComputedStyle(d.querySelector('.roster-section-title, #set-cache-title, .set-section-subtitle') || d.querySelector('.settings-page-title')).fontSize };`);
          assert.ok(scale.sec === "14px" || scale.sec === "19px");
        }
        if (pane === "global_members") {
          assert.ok(await inFrame("wide", "return d.getElementById('settings-page-scope').textContent.includes('模板修订 r') && d.getElementById('settings-page-scope').textContent.includes('共');"), "全局成员页头修订号与总人数");
        }
        if (pane === "app_engines") {
          await until(() => inFrame("wide", "return d.querySelectorAll('#engines-list [data-engine-select]').length > 0;"), "宽屏引擎列表");
          await clickWhen("wide", '#engines-list [data-engine-select="codex"]');
          await until(() => inFrame("wide", "return d.querySelectorAll('#engines-detail .engine-model-item').length > 0;"), "宽屏 codex 模型列表");
          const masterDetailPos = await inFrame("wide", `const m = d.querySelector('.engines-master').getBoundingClientRect(), dt = d.getElementById('engines-detail').getBoundingClientRect();
            return { sideBySide: dt.left >= m.right - 1, copyLabels: [...d.querySelectorAll('#engines-detail [data-copy-model]')].every(b => b.textContent.trim() === '复制 ID') };`);
          assert.deepEqual(masterDetailPos, { sideBySide: true, copyLabels: true });

          // 模型复制 ID 与「正在使用」成员直跳
          await inFrame("wide", `window.__copiedModel = ''; Object.defineProperty(w.navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copiedModel = t; } } });`);
          await clickWhen("wide", "#engines-detail [data-copy-model]");
          await until(() => inFrame("wide", "return !!window.__copiedModel;"), "复制模型 ID 写入剪贴板");
          const usageJump = await inFrame("wide", `const engines = [...d.querySelectorAll('#engines-list [data-engine-select]')].map(b => b.dataset.engineSelect);
            for (const id of engines) {
              d.querySelector('#engines-list [data-engine-select="' + id + '"]').click();
              const roleBtn = d.querySelector('#engines-detail [data-goto-role]');
              if (roleBtn) { const key = roleBtn.dataset.gotoRole; roleBtn.click(); return key; }
            }
            return '';`);
          assert.ok(usageJump, "存在正在使用该模型的成员直跳按钮");
          await until(() => inFrame("wide", "return !d.getElementById('view-settings').hidden && !!d.querySelector('#role-presets-grid [data-member-drawer]') && d.querySelector('#settings-page-title').textContent === '成员与分工';"), "点击正在使用成员直达成员参数子页");
          await inFrame("wide", `d.querySelector('#settings-subnav [data-settings-pane="app_engines"]').click();`);
          await until(() => inFrame("wide", "return d.querySelectorAll('#engines-list [data-engine-select]').length > 0 && d.getElementById('engines-detail').getClientRects().length > 0;"), "返回引擎与模型");

          // envPolicy 切换为继承系统
          await inFrame("wide", `d.querySelector('#engines-list [data-engine-select="zcode"]').click();`);
          await until(() => inFrame("wide", "return !!d.querySelector('#engines-detail [data-ext-env-policy=zcode]');"), "zcode 环境策略按钮");
          await inFrame("wide", `d.querySelector('#engines-detail [data-ext-env-policy=zcode]').click();`);
          await until(() => inFrame("wide", "return d.querySelector('#engines-detail [data-ext-env-policy=zcode]')?.textContent.trim() === '继承系统';"), "envPolicy 切换继承系统生效");
          assert.equal(rpcCalls.findLast(r => r.method === 'saveExtensionProvider').params.enabled, true, "切换策略不能停用已启用的模板");
        }
        await zeroOverflow("wide", `1440 ${pane}`);
      }

      // 字号字阶抽查：成员分区标题 14px / 正文 13.5px / 说明 12.5px
      await clickWhen("wide", '#settings-subnav [data-settings-pane="project_members"]');
      await until(() => inFrame("wide", "return !!d.querySelector('#role-presets-grid .roster-section-title');"), "成员总览字号抽查");
      assert.deepEqual(await inFrame("wide", `return [w.getComputedStyle(d.querySelector('.roster-section-title')).fontSize,
        w.getComputedStyle(d.querySelector('#role-presets-grid .roster-m-name')).fontSize,
        w.getComputedStyle(d.querySelector('.roster-section-desc')).fontSize];`), ["14px", "13.5px", "12.5px"]);

      /* 主题：宿主暗变量 auto → 更多菜单快切亮色/暗色 → 配置页固定亮 → 刷新持久化 → 改回 auto */
      const lum = (rgb) => { const [r, g, b] = rgb.match(/\d+/g).map(Number); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; };
      const themeState = () => inFrame("wide", `return { bg: w.getComputedStyle(d.body).backgroundColor, theme: d.documentElement.dataset.theme, mode: d.documentElement.dataset.themeMode,
        stored: w.localStorage.getItem('at-theme-mode'), icon: d.querySelector('#theme-toggle-icon').textContent };`);
      const checkButtonContrast = async () => {
        const [fg, bg] = await inFrame("wide", `const btn = w.getComputedStyle(d.getElementById('btn-quick-mode-assign')); return [btn.color, btn.backgroundColor];`);
        const luminosity = rgb => rgb.match(/\d+/g).slice(0, 3).map(Number).map(n => n / 255)
          .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
          .reduce((s, c, i) => s + c * [0.2126, 0.7152, 0.0722][i], 0);
        const [lo, hi] = [fg, bg].map(luminosity).sort((a, b) => a - b);
        assert.ok((hi + 0.05) / (lo + 0.05) >= 4.5, `顶栏分工按钮对比度不足 ${fg} / ${bg}`);
      };
      await inFrame("wide", "w.localStorage.removeItem('at-theme-mode'); d.documentElement.style.cssText = '--background:#111111; --foreground:#eeeeee';");
      const dark = await until(async () => { const s = await themeState(); return s.bg === "rgb(17, 17, 17)" && s.theme === "dark" && s; }, "auto 模式跟随宿主暗色变量");
      assert.deepEqual([dark.theme, dark.mode, dark.stored, dark.icon], ["dark", "auto", null, "🌙"]);
      await checkButtonContrast();
      await clickWhen("wide", "#btn-topbar-more");
      await clickWhen("wide", "#btn-theme-toggle");
      const light = await until(async () => { const s = await themeState(); return lum(s.bg) > 0.9 && s; }, "更多菜单点击一次即变亮");
      assert.deepEqual([light.theme, light.mode, light.stored, light.icon], ["light", "light", "light", "☀️"]);
      await checkButtonContrast();
      const titleLum = await inFrame("wide", `return w.getComputedStyle(d.getElementById('settings-page-title')).color;`);
      assert.ok(lum(titleLum) < 0.5, "亮色下设置页标题高对比深色");
      await inFrame("wide", `d.getElementById('studio-main').click();`);
      assert.equal(await inFrame("wide", "return d.getElementById('topbar-more-popover').hidden;"), true, "外部点击关闭更多菜单");

      await clickWhen("wide", '#settings-subnav [data-settings-pane="app_appearance"]');
      await clickWhen("wide", '#theme-mode-seg [data-theme-mode="dark"]');
      assert.equal((await themeState()).mode, "dark");
      await checkButtonContrast();
      await clickWhen("wide", '#theme-mode-seg [data-theme-mode="light"]');
      assert.equal((await themeState()).stored, "light");
      await inFrame("wide", "d.documentElement.dataset.stale = '1'; w.location.reload();");
      await until(() => inFrame("wide", "return !!d.body && !d.documentElement.dataset.stale && w.__AT_BOOTED === true && d.documentElement.dataset.themeMode === 'light' && w.getComputedStyle(d.body).backgroundColor === 'rgb(245, 247, 250)';"), "刷新后保持亮色偏好");
      await clickWhen("wide", '#main-view-tabs [role="tab"][data-view="settings"]');
      await clickWhen("wide", '#settings-subnav [data-settings-pane="app_appearance"]');
      await clickWhen("wide", '#theme-mode-seg [data-theme-mode="auto"]');
      const auto = await themeState();
      assert.deepEqual([auto.mode, auto.stored], ["auto", "auto"], "「跟随宿主」改回 auto");

      /* 强制颜色：主切换与设置目录仅选中项显示实线，结束后归零媒体模拟 */
      await clickWhen("wide", '#settings-subnav [data-settings-pane="project_members"]');
      await until(() => inFrame("wide", "return d.querySelector('#settings-subnav [data-settings-pane=project_members]').getAttribute('aria-pressed') === 'true';"), "强制颜色前选中项就绪");
      try {
        await send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
        assert.equal(await inFrame("wide", `return w.matchMedia('(forced-colors: active)').matches;`), true);
        for (const tabs of ["#main-view-tabs", "#settings-subnav"]) {
          const indicators = await inFrame("wide", `return [...d.querySelectorAll('${tabs} button')].filter(b => {
            const line = w.getComputedStyle(b, '::after');
            return line.content !== 'none' && line.borderBlockEndStyle === 'solid' && parseFloat(line.borderBlockEndWidth) > 0;
          }).map(b => b.getAttribute('aria-selected') ?? b.getAttribute('aria-pressed'));`);
          assert.deepEqual(indicators, ["true"], `${tabs} 强制颜色下只有选中项显示实线`);
        }
      } finally {
        await send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "none" }] });
        await send("Emulation.setEmulatedMedia", { features: [] });
        await send("Emulation.clearDeviceMetricsOverride", {});
      }
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}));
