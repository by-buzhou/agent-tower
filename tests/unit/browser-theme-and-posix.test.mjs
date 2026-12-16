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
  // 工区卡片流：2 个活体（运行中 / 已停笔残留）+ 2 条履历（长路径、长结论），补丁仅按需单文件拉取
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
  let sends = 0;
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
        if (["launchThread", "sendToThread"].includes(method)) sends++;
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
      const booted = (id) => until(() => inFrame(id, "return !!w.__AT_BOOTED && d.querySelectorAll('.board-post').length > 0 && !!d.querySelector('#board-feed [data-open-file]');"), `${id} 首屏`);
      const settle = () => evaluate("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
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
          badge: d.querySelector('#tab-badge-diff').textContent,
          historyBase: d.querySelector('[data-wt-section=history] [data-open-file]').dataset.baseDir };`);
        assert.deepEqual(cards, { live: 2, history: 2, cleanup: ["wt-idle"], patches: 0, columns: 1, badge: "2", historyBase: "F:/repo" }, `${id} 工区卡片流`);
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
      assert.deepEqual(await inFrame("narrow", "return [w.innerWidth, w.innerHeight];"), [380, 820]);
      assert.deepEqual(await inFrame("narrow", `
        const link = d.querySelector('#board-feed [data-open-file]');
        const range = d.createRange();
        range.selectNodeContents(link);
        return [link.dataset.openFile, link.textContent.includes("入口文件"), range.getBoundingClientRect().width > 0];
      `), ["/Users/alice/workspace/demo/core/daemon.mjs", true, true]);
      const inputValue = await inFrame("narrow", `
        const input = d.getElementById('comp-prompt-input');
        input.value = '中文输入法候选词';
        const evt = new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        Object.defineProperty(evt, 'keyCode', { value: 229 });
        input.dispatchEvent(evt);
        return input.value;
      `);
      assert.equal(inputValue, "中文输入法候选词");
      await checkDrawer("narrow");
      assert.equal(sends, 0, "输入法选词回车不得派单");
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
      assert.ok(narrow.short !== "none" && narrow.long === "none" && narrow.pillText);
      assert.ok(narrow.pillW <= 96, `胶囊宽 ${narrow.pillW}px 超出 96px`);
      assert.ok(narrow.popInside, "模式浮层不得溢出视口");
      assert.ok(narrow.roster.includes("Claude") && narrow.roster.includes("Sol"));
      assert.deepEqual(narrow.rosterLinks, ["relay", "complex"]);
      // 「配置阵容 →」直达配置页对应阵容
      await clickWhen("narrow", "[data-mode-goto-roster=complex]");
      await until(() => inFrame("narrow", "return d.querySelector('#view-settings:not([hidden]) [data-mode-scope=complex][aria-checked=true]') && d.querySelectorAll('.pool-columns[data-scope=complex] > .pool-group').length === 3;"), "配置阵容直达复杂阵容");

      /* 1440x900：宽屏多栏（先卸载窄栏并扩容顶层视口，避免宽屏 iframe 落在视口外被渲染节流） */
      await evaluate("document.getElementById('narrow')?.remove();");
      await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 960, deviceScaleFactor: 1, mobile: false });
      await frame("wide", 1440, 900);
      await booted("wide");
      assert.deepEqual(await inFrame("wide", "return [w.innerWidth, w.innerHeight];"), [1440, 900]);
      await settle();
      const wideBoard = await inFrame("wide", `const cs = (s) => w.getComputedStyle(d.querySelector(s));
        const rail = d.querySelector('#board-side-rail').getBoundingClientRect(); const feed = d.querySelector('#board-feed').getBoundingClientRect();
        return { col: cs('#studio-main').paddingLeft, rail: cs('#board-side-rail').display, railW: Math.round(rail.width), sideBySide: rail.left >= feed.right,
          long: w.getComputedStyle(d.querySelector('#btn-conv-dispatch-toggle'), '::after').content, short: cs('#conv-dispatch-text').display, pillText: d.querySelector('#btn-conv-dispatch-toggle').textContent, cards: d.querySelectorAll('#board-side-rail .rail-card').length,
          members: [...d.querySelectorAll('#board-side-rail [data-open-member]')].map((b) => b.dataset.openMember) };`);
      assert.deepEqual([wideBoard.rail, wideBoard.railW, wideBoard.sideBySide, wideBoard.cards], ["flex", 300, true, 4], "≥ 1120px 主时间线 + 右侧 300px 状态边栏");
      assert.equal(wideBoard.col, "32px", "≥ 1280px --col = min(1440px, 100vw - 64px)");
      assert.ok(wideBoard.long !== "none" && wideBoard.short === "none");
      assert.equal(wideBoard.pillText.trim(), narrow.pillText);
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
      await inFrame("wide", "d.documentElement.dataset.stale = '1'; w.location.reload();");
      await until(() => inFrame("wide", "return !!d.body && !d.documentElement.dataset.stale && w.__AT_BOOTED === true && d.documentElement.dataset.themeMode === 'light' && w.getComputedStyle(d.body).backgroundColor === 'rgb(245, 247, 250)';"), "刷新后保持亮色偏好");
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
    server.closeAllConnections();
  }
}));
