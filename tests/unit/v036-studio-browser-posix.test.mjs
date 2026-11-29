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
  renderMarkdownSafe,
} from "../../sidecars/studio/ui/format.js";
import { resolveHeadlessBrowserExecutable, startSharedEdge, until, withEdge } from "../helpers/edge.mjs";

test("v0.3.6 format.js：POSIX / Windows / UNC file:// 互转、路径键大小写与临时目录识别", () => {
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

  // 5. renderMarkdownSafe emits forward-slash data-open-file for POSIX file:// links
  const mdHtml = renderMarkdownSafe("查看 [daemon.mjs](file:///Users/alice/workspace/demo/core/daemon.mjs#L12-L20)");
  assert.match(mdHtml, /data-open-file="\/Users\/alice\/workspace\/demo\/core\/daemon\.mjs"/);
  assert.doesNotMatch(mdHtml, /data-open-file="[^"]*\\/);
});

test("v0.3.6+ format.js 加固：#/? 预转义、%25 双重编码与裸 % 安全解码、单字母盘符防误判 UNC、test-runs 沙盒识别", () => {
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

test("v0.3.6 edge.mjs：三平台浏览器探测优先级与 AGENT_TOWER_REQUIRE_BROWSER=1 硬失败门禁", async () => {
  const makeExists = (paths) => {
    const set = new Set(paths);
    return (p) => set.has(p);
  };

  // Explicit override takes precedence (AGENT_TOWER_BROWSER_PATH > AGENT_TOWER_EDGE_PATH)
  assert.equal(
    resolveHeadlessBrowserExecutable({
      platform: "darwin",
      env: { AGENT_TOWER_BROWSER_PATH: "/opt/custom/chrome", AGENT_TOWER_EDGE_PATH: "/opt/custom/edge" },
      exists: makeExists(["/opt/custom/chrome", "/opt/custom/edge"]),
    }),
    "/opt/custom/chrome"
  );
  // Explicit nonexistent override fails closed (returns null instead of silently falling back)
  assert.equal(
    resolveHeadlessBrowserExecutable({
      platform: "win32",
      env: { AGENT_TOWER_BROWSER_PATH: "/nonexistent/custom-browser", SystemDrive: "C:" },
      exists: makeExists(["C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"]),
    }),
    null
  );

  // win32: Edge preferred, then Chrome
  assert.equal(
    resolveHeadlessBrowserExecutable({
      platform: "win32",
      env: { SystemDrive: "C:" },
      exists: makeExists([
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      ]),
    }),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
  );
  assert.equal(
    resolveHeadlessBrowserExecutable({
      platform: "win32",
      env: { SystemDrive: "C:" },
      exists: makeExists(["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]),
    }),
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
  );

  // darwin: Chrome -> Edge -> Chromium -> ~/Applications
  assert.equal(
    resolveHeadlessBrowserExecutable({
      platform: "darwin",
      env: { HOME: "/Users/alice" },
      exists: makeExists([
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      ]),
    }),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  );
  assert.equal(
    resolveHeadlessBrowserExecutable({
      platform: "darwin",
      env: { HOME: "/Users/alice" },
      exists: makeExists(["/Users/alice/Applications/Chromium.app/Contents/MacOS/Chromium"]),
    }),
    "/Users/alice/Applications/Chromium.app/Contents/MacOS/Chromium"
  );

  // linux: PATH & /usr/bin candidates
  assert.equal(
    resolveHeadlessBrowserExecutable({
      platform: "linux",
      env: { PATH: "/usr/local/bin:/usr/bin" },
      exists: makeExists(["/usr/bin/google-chrome-stable"]),
    }),
    "/usr/bin/google-chrome-stable"
  );
  assert.equal(
    resolveHeadlessBrowserExecutable({
      platform: "linux",
      env: { PATH: "" },
      exists: makeExists(["/usr/bin/chromium"]),
    }),
    "/usr/bin/chromium"
  );
  assert.equal(
    resolveHeadlessBrowserExecutable({
      platform: "linux",
      env: { PATH: "" },
      exists: makeExists([]),
    }),
    null
  );

  // AGENT_TOWER_REQUIRE_BROWSER=1 with missing browser must reject loudly in both startSharedEdge and withEdge
  const savedEnv = {
    AGENT_TOWER_BROWSER_PATH: process.env.AGENT_TOWER_BROWSER_PATH,
    AGENT_TOWER_EDGE_PATH: process.env.AGENT_TOWER_EDGE_PATH,
    AGENT_TOWER_REQUIRE_BROWSER: process.env.AGENT_TOWER_REQUIRE_BROWSER,
    AGENT_TOWER_SHARED_EDGE_WS: process.env.AGENT_TOWER_SHARED_EDGE_WS,
    AGENT_TOWER_SHARED_EDGE_PORT: process.env.AGENT_TOWER_SHARED_EDGE_PORT,
  };
  try {
    process.env.AGENT_TOWER_BROWSER_PATH = "/nonexistent/browser-bin-v036";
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

test("v0.3.6 无头浏览器实测：POSIX file:// 正斜杠渲染、IME keyCode=229 选词回车不误发与双视口零溢出", { skip: browserSkip }, async () => {
  const now = Date.now();
  const rpcCalls = [];
  const posixWorkspace = "/Users/alice/workspace/demo";
  const posixFileUri = "file:///Users/alice/workspace/demo/core/daemon.mjs";

  const server = http.createServer(async (req, res) => {
    const route = studioRequestPath(req.url);
    if (route === "/blank") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><body></body>");
      return;
    }
    if (route === "/api/stream") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": connected\n\n");
      return;
    }
    if (route.startsWith("/api/")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      let data = { ok: true, result: {} };
      if (route === "/api/bootstrap") {
        data = {
          version: "0.3.6",
          rootConversationId: "conv-posix",
          workspace: posixWorkspace,
          projectName: "demo",
          conversationTitle: "POSIX Studio Verification",
          availableConversations: [{ rootConversationId: "conv-posix", title: "POSIX Studio Verification" }],
          conversationPolicy: {
            conversationId: "conv-posix",
            rootConversationId: "conv-posix",
            orchestrationMode: "relay",
            dispatchEnabled: true,
            policyRevision: 1,
            source: "explicit",
          },
          threads: [
            {
              id: "worker-1",
              memberName: "worker-1",
              presetKey: "executor_codex",
              provider: "codex",
              model: "gpt-6.2-sol",
              status: "completed",
              cwd: posixWorkspace,
              projectRoot: posixWorkspace,
              rootConversationId: "conv-posix",
              createdAt: now - 3000,
              updatedAt: now - 1000,
            },
          ],
          boardMessages: [
            {
              seq: 1,
              ts: now - 500,
              threadId: "worker-1",
              agent: "worker-1",
              rootConversationId: "conv-posix",
              text: `已核验入口文件 [daemon.mjs](${posixFileUri}#L12)`,
            },
          ],
          settings: {
            presetRevision: 1,
            defaultOrchestrationMode: "relay",
            defaultDispatchEnabled: true,
          },
        };
      } else if (route === "/api/rpc") {
        const parsed = body.trim() ? JSON.parse(body) : {};
        rpcCalls.push({ method: parsed.method, params: parsed.params });
        data = { ok: true, result: { ok: true } };
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(data));
      return;
    }
    if (route === "/preload.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end("");
      return;
    }
    const asset = resolveStudioAsset(route);
    if (!asset) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": asset.contentType, "X-Content-Type-Options": "nosniff" });
    res.end(asset.content);
  });

  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    await withEdge(null, `${origin}/blank`, async (evaluate) => {
      await until(() => evaluate("document.readyState === 'complete' && location.pathname === '/blank'"), "空白宿主页");
      await evaluate(`new Promise((resolve) => {
        const f = document.createElement('iframe');
        f.id = 'posix-studio';
        f.style.cssText = 'display:block;border:0;width:380px;height:820px';
        f.onload = () => resolve(true);
        f.src = '/?conversationId=conv-posix&workspace=${encodeURIComponent(posixWorkspace)}';
        document.body.appendChild(f);
      })`);
      const inFrame = (expr) => evaluate(`(() => { const w = document.getElementById('posix-studio').contentWindow; const d = w.document; ${expr} })()`);
      await until(() => inFrame("return !!w.__AT_BOOTED && !!d.querySelector('#board-feed [data-open-file]');"), "Studio POSIX 看板渲染");

      // 1. Assert POSIX file:// link renders with forward slashes in data-open-file
      const openFileAttr = await inFrame("return d.querySelector('#board-feed [data-open-file]')?.dataset?.openFile || '';");
      assert.equal(openFileAttr, "/Users/alice/workspace/demo/core/daemon.mjs", "POSIX file:// 胶囊必须保留正斜杠路径");

      // 2. Assert IME keyCode === 229 Enter on #comp-prompt-input does NOT trigger submit
      const beforeSendCount = rpcCalls.filter((c) => c.method === "launchThread" || c.method === "sendToThread").length;
      const inputValAfterIme = await inFrame(`
        const input = d.getElementById('comp-prompt-input');
        input.value = '中文输入法候选词';
        const evt = new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        Object.defineProperty(evt, 'keyCode', { value: 229 });
        input.dispatchEvent(evt);
        return input.value;
      `);
      assert.equal(inputValAfterIme, "中文输入法候选词", "IME keyCode=229 回车不得清空输入框");
      const afterSendCount = rpcCalls.filter((c) => c.method === "launchThread" || c.method === "sendToThread").length;
      assert.equal(afterSendCount, beforeSendCount, "IME keyCode=229 回车不得误触发发送 RPC");

      // 3. Assert zero horizontal overflow at 380x820 and 1440x900
      const narrow = await inFrame("return { sw: d.documentElement.scrollWidth, cw: d.documentElement.clientWidth };");
      assert.ok(narrow.sw <= narrow.cw, `380x820 出现横向溢出: scrollWidth=${narrow.sw} > clientWidth=${narrow.cw}`);

      await evaluate("const f = document.getElementById('posix-studio'); f.style.width = '1440px'; f.style.height = '900px';");
      await until(() => inFrame("return d.documentElement.clientWidth >= 1400;"), "切换 1440x900 视口");
      const wide = await inFrame("return { sw: d.documentElement.scrollWidth, cw: d.documentElement.clientWidth };");
      assert.ok(wide.sw <= wide.cw, `1440x900 出现横向溢出: scrollWidth=${wide.sw} > clientWidth=${wide.cw}`);
    });
  } finally {
    server.close();
  }
});
