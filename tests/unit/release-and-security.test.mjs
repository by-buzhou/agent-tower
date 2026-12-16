import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { isMainThread, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { buildInitialRosterFromProbe, DEFAULT_ROLE_PRESETS, inferProviderFromModel, loadProviderCatalogs } from "../../core/catalog.mjs";
import { runGenericAcpTurn } from "../../core/engines/generic-acp.mjs";
import { captureNoWindow, mapAcpPermissionOutcome, resolveCodexBinary, safePathBinary } from "../../core/engines/proc-utils.mjs";
import { assembleSpecPrompt, readProjectSpecs } from "../../core/spec-context.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { MAIN_ROOT, nativePath, resolveMainRoot } from "../../core/storage-paths.mjs";
import { offlineCatalog, project } from "../helpers/fixtures.mjs";
import { runTestWorker, within } from "../helpers/process.mjs";
import { repoRoot, withProjectSandbox } from "../helpers/sandbox.mjs";

import os from "node:os";
import { writeFakeRpcScript } from "../helpers/fake-rpc.mjs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { buildReleaseBundle, extractReleaseZip, verifyReleaseBundle } from "../../scripts/build-release.mjs";
import { detectInstallOrigin, compareSemver, cutover, stage } from "../../scripts/publish-plugin.mjs";

const VERSION = JSON.parse(fs.readFileSync(path.join(repoRoot, "plugin.json"), "utf8")).version;
const sha256File = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

function write(file, content = "public\n") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
  return file;
}
const browserCommand = "node scripts/test.mjs browser-theme-and-posix";
const exportScript = path.join(repoRoot, "scripts", "export-public.mjs");
const syntheticWinUserPath = "C:" + "\\Users" + "\\private_owner\\secret.txt";
const syntheticPosixPath = "/" + "Users/" + "private_owner/secret";
const syntheticLinuxPath = "/" + "home/" + "private_owner/secret";
const syntheticEmail = "10000001" + "@qq.com";
const customRelayTerms = ["internal-relay-alpha", "private-gateway-beta"];

// ZIP 预挂载和净室导出都包含同步子进程。各自独立沙盒并行执行，避免阻塞 ACP 回执。
const runIsolated = job => runTestWorker(import.meta.url, job, { execArgv: ["--experimental-vm-modules", "--no-warnings"] });

if (isMainThread) {
  describe("发版与权限", { concurrency: true }, () => {
    test("确定性 ZIP、完整性校验、路径越界、防降级、预挂载与更新锁", () => runIsolated("zip"));
    test("真实净室导出保留 Git、独立快检、公开用例与浏览器白名单", t =>
      fs.existsSync(exportScript) ? runIsolated("export") : t.skip("公开树不含内部导出器"));
    describe("权限与安装", { concurrency: false }, securityTests);
  });
} else if (workerData === "zip") {
  await withProjectSandbox("release", verifyZip);
} else {
  const api = await import(pathToFileURL(exportScript).href);
  await withProjectSandbox("public", dir => verifyPublic(dir, api));
}

function securityTests() {
  test("source root is dynamic and a mounted plugin creates its fallback only on consumption outside tests", () => withProjectSandbox("root", async dir => {
    assert.equal(MAIN_ROOT, nativePath(repoRoot));
    const home = path.join(dir, "home");
    const mounted = path.join(home, ".gemini", "config", "plugins", "agent-tower");
    const script = path.join(mounted, "core", "storage-paths.mjs");
    write(script, fs.readFileSync(new URL("../../core/storage-paths.mjs", import.meta.url)));
    const fallback = nativePath(path.join(home, ".agent-tower", "workspace"));
    assert.equal(resolveMainRoot(repoRoot, home), nativePath(repoRoot));
    assert.equal(resolveMainRoot(mounted, home), fallback);
    const mcp = JSON.parse(fs.readFileSync(new URL("../../mcp_config.json", import.meta.url), "utf8"));
    assert.equal(mcp.mcpServers.orchestrator.env.AGENT_TOWER_DEFAULT_ROOT, undefined);

    const env = { ...process.env, HOME: home, USERPROFILE: home };
    delete env.NODE_TEST_CONTEXT;
    delete env.AGENT_TOWER_TEST_ROOT;
    const run = await captureNoWindow(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import { MAIN_ROOT, ensureMainRoot, safeRoot } from ${JSON.stringify(pathToFileURL(script).href)};
      assert.equal(MAIN_ROOT, ${JSON.stringify(fallback)});
      assert.ok(!fs.existsSync(MAIN_ROOT));
      for (const key of ["NODE_TEST_CONTEXT", "AGENT_TOWER_TEST_ROOT"]) {
        process.env[key] = "test";
        assert.equal(ensureMainRoot(), MAIN_ROOT);
        assert.ok(!fs.existsSync(MAIN_ROOT));
        delete process.env[key];
      }
      assert.equal(safeRoot(MAIN_ROOT, MAIN_ROOT), MAIN_ROOT);
      console.log(MAIN_ROOT);
    `], { cwd: dir, env });
    assert.equal(run.stdout.trim(), fallback, run.stderr);
    assert.ok(fs.statSync(fallback).isDirectory());
  }));

  test("ACP permissions select only an offered option with explicit approval", () => {
    const options = [
      { optionId: "permanent", kind: "allow_always" },
      { optionId: "no", kind: "reject_once" },
      { optionId: "yes", kind: "allow_once" },
      { optionId: "unsupported", kind: "unknown" },
    ];
    const selected = optionId => ({ outcome: "selected", optionId });
    for (const decision of [undefined, null, "", " ", "unknown", "timeout", "reject", "deny", "cancelled",
      "unsupported", {}, true, { optionId: "missing" }, { optionId: "unsupported" },
      { decision: "deny", optionId: "yes" }, { cancelled: true, optionId: "yes" }, { action: "cancel" },
      { decision: "approve_once", optionId: "permanent" }]) {
      assert.deepEqual(mapAcpPermissionOutcome(decision, options), selected("no"), JSON.stringify(decision));
    }
    for (const decision of ["approve_once", "approve", "allow", "allow_once", "accept", "yes",
      { action: "allow" }, { optionId: "yes" }]) {
      assert.deepEqual(mapAcpPermissionOutcome(decision, options), selected("yes"));
    }
    for (const decision of ["approve_always", "allow_always", "permanent", { optionId: "permanent" }]) {
      assert.deepEqual(mapAcpPermissionOutcome(decision, options), selected("permanent"));
    }
    assert.deepEqual(mapAcpPermissionOutcome(undefined, [{ optionId: "deny" }]), selected("deny"));
    assert.deepEqual(mapAcpPermissionOutcome("approve", [options[0]]), { outcome: "cancelled" });
    assert.deepEqual(mapAcpPermissionOutcome("allow", [options[3]]), { outcome: "cancelled" });
    assert.deepEqual(mapAcpPermissionOutcome("allow", []), { outcome: "cancelled" });
    assert.deepEqual(mapAcpPermissionOutcome("timeout", [undefined, options[2]]), { outcome: "cancelled" });
  });

  test("generic ACP falls back only for method not found, rejects invalid parameters and denies unresolved permissions", () => withProjectSandbox("acp", async dir => {
    const script = writeFakeRpcScript(dir, "approval", String.raw`
      const [scenario] = args;
      fs.appendFileSync(scenario + ".jsonl", line + "\n");
      if (id === "perm") return send({ id: state.promptId, result: { stopReason: "end_turn" } });
      if (method === "session/new") return reply({
        sessionId: "s", modes: { currentModeId: "default" },
        configOptions: [{ id: "model", category: "model", currentValue: "current", options: [{ value: "requested" }] }],
      });
      if (method === "session/set_config_option") return scenario === "fallback"
        ? fail("Method not found", -32601) : fail("Unsupported model", -32602);
      if (method === "session/set_model") return reply({ configOptions: [{ id: "model", currentValue: "requested" }] });
      if (method === "session/prompt") {
        state.promptId = id;
        return send({ id: "perm", method: "session/request_permission", params: { options: [
          { optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" },
        ] } });
      }
    `);
    const cases = [
      ["failure", "requested", ["session/set_config_option"], "failed", undefined],
      ["fallback", "requested", ["session/set_config_option", "session/set_model"], "completed", "yes"],
      ["inherited", "inherit", [], "completed", "no"],
      ["no-handler", "default", [], "completed", "no"],
    ];
    await Promise.all(cases.map(async ([scenario, model, expectedModelCalls, expectedStatus, expectedOption]) => {
      let handle;
      const onPermissionRequest = scenario === "inherited" ? req => { void handle.respondPermission(req.requestId, undefined); } :
        scenario === "fallback" ? () => "allow" : undefined;
      handle = runGenericAcpTurn({ cwd: dir, provider: "fixture-acp", providerConfig: { command: script, args: [scenario] },
        prompt: "test", model, permissionMode: "default", onPermissionRequest });
      let res;
      try {
        res = await within(handle.result, 8000, scenario);
        assert.equal(res.status, expectedStatus, scenario);
      } finally { await handle.forceKill(); }
      const frames = fs.readFileSync(path.join(dir, scenario + ".jsonl"), "utf8").trim().split("\n").map(JSON.parse);
      assert.deepEqual(frames.map(f => f.method).filter(m => ["session/set_config_option", "session/set_model"].includes(m)), expectedModelCalls);
      if (expectedStatus === "failed") {
        assert.equal(res.code, "ACP_MODEL_SWITCH_FAILED");
        assert.equal(frames.some(f => f.method === "session/prompt"), false);
      } else {
        assert.deepEqual(frames.find(f => f.id === "perm").result, { outcome: { outcome: "selected", optionId: expectedOption } });
      }
    }));
  }));

  test("catalog reports disk and host installation evidence and keeps offline models", t => withProjectSandbox("catalog", async dir => {
    const fakeHome = path.join(dir, "home");
    const binDir = path.join(dir, "path");
    const env = { HOME: fakeHome, USERPROFILE: fakeHome, APPDATA: fakeHome, LOCALAPPDATA: fakeHome,
      CODEX_HOME: path.join(fakeHome, ".codex"), PATH: binDir, ANTIGRAVITY_APP_DATA_DIR: "",
      ANTIGRAVITY_LS_ADDRESS: "", ANTIGRAVITY_AGENTAPI_EXE: "", npm_config_prefix: "" };
    const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    t.after(() => {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    Object.assign(process.env, env);
    const absent = () => ({ command: "missing", resolvedPath: "", available: false });
    const options = { cacheDir: dir, agyResolveBinary: absent, kimiResolveBinary: absent, codexResolveBinary: absent };
    const catalog = async overrides => Object.fromEntries((await loadProviderCatalogs({ ...options, ...overrides })).providers.map(p => [p.id, p]));
    const providerIds = ["kimi-code", "codex", "antigravity"];
    const offline = await catalog();
    for (const id of providerIds) {
      const entry = offline[id];
      assert.equal(entry.installed, false, id);
      assert.equal(entry.status, "not_installed", id);
      assert.equal(entry.enabled, true, id);
      assert.ok(entry.models.length, id);
    }
    assert.ok(offline["kimi-code"].models.every(m => m.slug.startsWith("kimi-code/")));
    assert.equal(inferProviderFromModel("kimi-code/fixture"), "kimi-code");
    assert.equal(inferProviderFromModel("custom-gateway/fixture"), "");
    assert.equal(inferProviderFromModel("custom-gateway/fixture", [{ id: "custom-gateway" }]), "custom-gateway");

    const win = process.platform === "win32";
    const executable = name => name + (win ? ".exe" : "");
    const probeName = "agent-tower-fixture";
    const kimiPath = path.join(fakeHome, ".local", "bin", executable(probeName));
    const codexPath = path.join(fakeHome, ".npm-global", "bin", executable("codex"));
    const agyPath = path.join(binDir, executable("agy"));
    fs.mkdirSync(kimiPath, { recursive: true });
    assert.equal(safePathBinary(probeName).available, false);
    assert.equal(safePathBinary(probeName).resolvedPath, "");
    fs.rmdirSync(kimiPath);
    write(kimiPath);
    if (!win) {
      fs.chmodSync(kimiPath, 0o644);
      assert.equal(safePathBinary(probeName).available, false);
      fs.chmodSync(kimiPath, 0o755);
    }
    assert.equal(safePathBinary(probeName).resolvedPath, kimiPath);
    write(codexPath);
    write(agyPath);
    const platforms = { win32: "pc-windows-msvc", darwin: "apple-darwin", linux: "unknown-linux-musl" };
    const arches = { x64: "x86_64", arm64: "aarch64" };
    if (platforms[process.platform] && arches[process.arch]) {
      const prefix = path.join(fakeHome, ".npm-global");
      const npmRoot = win ? prefix : path.join(prefix, "lib");
      const packageName = ["codex", process.platform, process.arch].join("-");
      const triple = [arches[process.arch], platforms[process.platform]].join("-");
      const nativeCodex = path.join(npmRoot, "node_modules", "@openai", packageName, "vendor", triple, "bin", executable("codex"));
      write(nativeCodex);
      assert.equal(resolveCodexBinary().resolvedPath, nativeCodex);
    }
    const installed = await catalog({ agyResolveBinary: undefined, kimiResolveBinary: () => safePathBinary(probeName), codexResolveBinary: undefined });
    for (const id of providerIds) {
      assert.equal(installed[id].installed, true, id);
      assert.equal(installed[id].status, "ready", id);
    }
    assert.equal((await catalog({ agyProbe: async () => undefined })).antigravity.installed, true);
    assert.equal((await catalog({ hostBridgeAvailable: true })).antigravity.installed, true);
    process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
    assert.equal((await catalog()).antigravity.installed, true);
    process.env.ANTIGRAVITY_APP_DATA_DIR = "";
    write(path.join(dir, "agy-catalog-cache.json"), '{"models":[{"slug":"gemini-4-neon"}]}');
    assert.equal((await catalog()).antigravity.installed, true);

    write(path.join(fakeHome, ".kimi-code", "config.toml"), 'default_model = "custom-gateway/fixture"\n[models."custom-gateway/fixture"]\nmodel = "Fixture"\n');
    write(path.join(fakeHome, ".codex", "config.toml"), 'model = "gpt-fixture"\nmodel_catalog_json = "models.json"\n');
    write(path.join(fakeHome, ".codex", "models.json"), '{"models":[{"slug":"gpt-fixture"}]}');
    const configured = await catalog();
    assert.equal(configured.codex.catalogSource, "local-config-catalog");
    assert.equal(configured.codex.configDefaultModel, "gpt-fixture");
    assert.equal(configured["kimi-code"].models[0].slug, "custom-gateway/fixture");

    // Orchestrator ensureCatalog forwards dynamic hostContext to loadProviderCatalogs and invalidates cold cache on attach
    const ws = path.join(dir, "orch-catalog");
    fs.mkdirSync(ws, { recursive: true });
    const orch = createOrchestrator({
      dataDir: path.join(dir, "orch-control"),
      defaultStudioRoot: ws,
      catalogLoader: opts => loadProviderCatalogs({ ...options, cacheDir: path.join(dir, "orch-control"), hostBridgeAvailable: opts.hostBridgeAvailable }),
    });
    try {
      const coldCaps = await orch.getCapabilities({ workspace: ws });
      assert.equal(coldCaps.providers.find(p => p.id === "antigravity").installed, false);
      orch.updateHostContext({ agentApiExe: agyPath, lsAddress: "127.0.0.1:9999", csrfToken: "tok" });
      const warmCaps = await orch.getCapabilities({ workspace: ws });
      assert.equal(warmCaps.providers.find(p => p.id === "antigravity").installed, true);
    } finally {
      await orch.shutdown();
    }
  }));

  test("first-run roster uses configured and live models before static presets", () => {
    const found = { command: "cli", resolvedPath: "resolved" };
    const binaries = { codex: found, "kimi-code": found };
    const { presets } = buildInitialRosterFromProbe({ binaries, hostBridgeAvailable: true, catalog: { providers: [
      { id: "codex", catalogSource: "local-config-catalog", configDefaultModel: "gpt-configured", models: [{ slug: "gpt-first" }] },
      { id: "kimi-code", catalogSource: "kimi-acp-live", models: [{ slug: "kimi-code/live", defaultEffort: "low" }] },
      { id: "antigravity", catalogSource: "agy-live", models: [{ id: "gemini-4-neon" }] },
    ] } });
    assert.equal(presets.executor_codex.model, "gpt-configured");
    assert.equal(presets.curator_codex.model, "gpt-configured");
    assert.equal(presets.curator_codex.permissionMode, "read-only");
    assert.equal(presets.executor_kimi.model, "kimi-code/live");
    assert.equal(presets.advisor_agy.model, "gemini-4-neon");
    assert.equal(presets.curator_agy.model, "gemini-4-neon");
    assert.equal(presets.curator_agy.isolation, "shared");
    const fallback = buildInitialRosterFromProbe({ binaries, catalog: { providers: [
      { id: "codex", catalogSource: "builtin", models: [{ slug: "gpt-unprobed" }] },
    ] } }).presets;
    assert.equal(fallback.executor_codex.model, DEFAULT_ROLE_PRESETS.executor_codex.model);
  });

  test("obsolete ledger prefixes retire silently and supported keys still deliver revocations", () => withProjectSandbox("ledger", dir => {
    const ledger = new Map(["retired/card", "business/removed", "plugin/rules", "plan/work"].map(key => [key, { tier: "inline", sha256: "old" }]));
    const { delta } = assembleSpecPrompt({
      cwd: dir, role: "executor", inventory: readProjectSpecs(dir), rawPrompt: "task", dynamicPrompt: "task", ledger,
    });
    assert.doesNotMatch(delta.prompt, /retired\/card/);
    assert.match(delta.prompt, /business\/removed/);
    for (const key of ["retired/card", "business/removed"]) {
      assert.deepEqual(delta.delivered.find(item => item.key === key), { key, sha256: "revoked", tier: "revoked" });
    }
    assert.equal(delta.delivered.some(item => item.key === "plugin/rules" || item.key === "plan/work"), false);
  }));

  test("orchestrator respondRuntimeRequest defaults empty permission decisions to reject", () => withProjectSandbox("perm-rpc", async dir => {
    const cwd = project(dir, "repo");
    const o = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog });
    o.db.saveSettings({ defaultOrchestrationMode: "complex" });
    try {
      let forwarded = null;
      let finishTurn;
      o.engineManager.runTurn = opts => {
        queueMicrotask(() => {
          void opts.onPermissionRequest?.({ requestId: "perm_empty_v031", title: "Run shell", options: [{ optionId: "no", kind: "reject_once" }] });
        });
        return {
          result: new Promise(resolve => { finishTurn = resolve; }),
          cancel: async () => finishTurn?.({ status: "interrupted" }),
          forceKill: async () => finishTurn?.({ status: "interrupted" }),
          respondPermission: async (id, payload) => {
            forwarded = { id, payload };
            queueMicrotask(() => finishTurn?.({ status: "completed", assistantText: "done" }));
            return true;
          },
        };
      };
      const launched = await o.delegateTask({ cwd, conversationId: "root-perm-v031", presetKey: "executor_codex", task: "perm check", wait: false });
      const deadline = Date.now() + 2000;
      while (!o.db.getRuntimeRequest("perm_empty_v031") && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 10));
      }
      const res = await o.respondRuntimeRequest({ requestId: "perm_empty_v031" });
      assert.equal(res.decision, "reject");
      assert.equal(forwarded?.payload?.decision, "reject");
      assert.deepEqual(o.db.getRuntimeRequest("perm_empty_v031")?.resolution, { decision: "reject" });
      await o.getTaskStatus({ taskId: launched.taskId, waitSeconds: 2 });
    } finally {
      await o.shutdown();
    }
  }));

  test("发布版本按数字段比较，区分 Git 安装与开发仓", () => withProjectSandbox("publish-harden", async (dir) => {
    assert.equal(compareSemver("0.3.3.1", "0.3.3"), 1);
    assert.equal(compareSemver("0.3.3", "0.3.2"), 1);
    assert.equal(compareSemver("0.3.2", "0.3.2"), 0);
    assert.equal(compareSemver("0.3.2", "0.3.3"), -1);
    assert.equal(compareSemver("0.3.3.9007199254740993", "0.3.3.9007199254740992"), 1);

    const source = project(dir, "git-src");
    assert.equal(detectInstallOrigin(source), "git-clone");
    fs.mkdirSync(path.join(source, ".agent-tower", "councils"), { recursive: true });
    assert.equal(detectInstallOrigin(source), "git-clone");
    write(path.join(source, ".agents", "skills", "release-cutover", "SKILL.md"));
    assert.equal(detectInstallOrigin(source), "dev");
  }));
  if (process.platform !== "win32") test("软链调用 check 主入口仍执行且支持 --root", t => withProjectSandbox("v036-main-link", dir => {
    const link = path.join(dir, "check-link.mjs");
    fs.symlinkSync(path.join(repoRoot, "scripts", "check.mjs"), link, "file");
    const result = spawnSync(process.execPath, [link, "--root", repoRoot], { cwd: dir, encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /语法校验通过/);
  }));

  test("公开包使用独立的浏览器守护入口，构建无需外部依赖", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    assert.equal(pkg.scripts["test:browser"], browserCommand);
    assert.equal(pkg.scripts["build:release"], "node scripts/build-release.mjs");
    assert.deepEqual(pkg.dependencies || {}, {});
  });

  function exportTest(name, action) {
    test(name, async t => {
      if (!fs.existsSync(exportScript)) return t.skip("公开树不含内部导出器");
      const api = await import(pathToFileURL(exportScript).href);
      await withProjectSandbox("public", dir => action(dir, api));
    });
  }
  exportTest("缺失浏览器测试、相对依赖、嵌套或受限目标均在写前拒绝", (dir, { exportPublicRepo }) => {
    const sourceDir = path.join(dir, "source");
    const targetDir = path.join(dir, "public");
    const run = () => exportPublicRepo({ sourceDir, targetDir });
    const manifest = write(path.join(sourceDir, "package.json"), JSON.stringify({ scripts: { "test:browser": browserCommand } }));
    assert.throws(run, error => error.code === "PUBLIC_CLOSURE_INCOMPLETE" && error.message.includes("test:browser"));
    write(manifest, "{}");
    write(path.join(sourceDir, "core", "broken.mjs"), "const quote = /'/;\nimport './missing.mjs';\n");
    assert.throws(run, error => error.code === "PUBLIC_CLOSURE_INCOMPLETE" && error.message.includes("missing.mjs"));
    assert.ok(!fs.existsSync(targetDir));
    for (const dest of [sourceDir, path.join(sourceDir, "nested"), dir, os.homedir(), path.join(os.homedir(), ".gemini", "config", "plugins", "agent-tower")]) {
      assert.throws(() => exportPublicRepo({ sourceDir, targetDir: dest, dryRun: true }), /restricted|separate/);
    }
  });

  exportTest("隐私预检覆盖路径、邮箱、密钥和本地红线，报告精确行列", (dir, { exportPublicRepo }) => {
    const source = path.join(dir, "source");
    write(path.join(source, ".agent-tower", "councils", "private-redlines.json"), JSON.stringify(customRelayTerms));
    const cases = [
      syntheticWinUserPath,
      syntheticPosixPath,
      syntheticLinuxPath,
      syntheticEmail,
      ...customRelayTerms,
      "sk-" + "a".repeat(20),
      "ghp_" + "b".repeat(20),
      "AIzaSy" + "c".repeat(30),
    ];
    cases.forEach((sensitive, index) => {
      write(path.join(source, "README.md"), `public first line\n${sensitive}\n`);
      const target = path.join(dir, `target-${index}`);
      assert.throws(() => exportPublicRepo({ sourceDir: source, targetDir: target }), error => {
        assert.equal(error.code, "PRIVACY_REDLINE_VIOLATION");
        assert.equal(error.filePath, path.join(source, "README.md"));
        assert.equal(error.line, 2);
        assert.equal(error.column, 1);
        assert.match(error.message, /README\.md:2:1/);
        return true;
      }, `case ${index}`);
      assert.equal(fs.existsSync(target), false);
    });
  });

  exportTest("禁止数据库、运行配置和非示例环境文件进入公开树", (dir, { exportPublicRepo }) => {
    const forbidden = ["tower.sqlite", "tower.db-wal", "global-settings.json", "daemon-lease.json", "auth.json", ".env", ".env.local"];
    forbidden.forEach((name, index) => {
      const source = path.join(dir, `file-${index}`);
      write(path.join(source, "core", name), "not public");
      assert.throws(() => exportPublicRepo({ sourceDir: source, targetDir: path.join(dir, `file-target-${index}`) }), error => {
        assert.equal(error.code, "PRIVACY_REDLINE_VIOLATION");
        assert.equal(error.filePath, path.join(source, "core", name));
        assert.equal(error.line, 1);
        assert.equal(error.column, 1);
        return true;
      });
    });
  });
}

async function verifyZip(dir) {
  const out1 = path.join(dir, "out-1");
  const out2 = path.join(dir, "out-2");
  const r1 = buildReleaseBundle({ sourceDir: repoRoot, outDir: out1 });
  const r2 = buildReleaseBundle({ sourceDir: repoRoot, outDir: out2 });

  assert.equal(r1.version, VERSION);
  assert.equal(r1.tag, `v${VERSION}`);
  assert.equal(r1.manifest.format, "agent-tower-release-v1");
  assert.equal(r1.manifest.studioProtocolRevision, 1);
  assert.equal(r1.manifest.minNode, ">=24.0.0");
  assert.equal(r1.manifest.requiresHostReload, false);
  assert.equal(r1.manifest.rollbackSafe, true);
  assert.equal(r1.manifest.treeHash, r2.manifest.treeHash, "树哈希必须跨次构建完全确定");
  assert.equal(r1.manifest.asset.name, `agent-tower-v${VERSION}.zip`);
  assert.equal(r1.manifest.asset.sha256, r2.manifest.asset.sha256, "ZIP 产物必须逐字节确定");
  assert.equal(sha256File(r1.zipPath), r1.manifest.asset.sha256);
  assert.equal(fs.statSync(r1.zipPath).size, r1.manifest.asset.size);
  assert.ok(Object.keys(r1.manifest.files).includes("plugin.json"));
  assert.ok(Object.keys(r1.manifest.files).includes("scripts/stage-files.ps1"));
  assert.equal(Object.keys(r1.manifest.files).some((f) => f.startsWith(".git/") || f.startsWith(".agents/") || f.startsWith(".agent-tower/")), false);

  const sums = fs.readFileSync(r1.checksumsPath, "utf8").trim().split(/\r?\n/);
  assert.equal(sums.length, 2);
  assert.equal(sums[0], `${r1.manifest.asset.sha256}  agent-tower-v${VERSION}.zip`);
  assert.equal(sums[1], `${sha256File(r1.manifestPath)}  release-manifest.json`);

  assert.equal(verifyReleaseBundle(out1).mode, "zip");
  const extracted = path.join(dir, "extracted");
  const unpacked = extractReleaseZip(r1.zipPath, extracted);
  assert.equal(unpacked.fileCount, r1.fileCount);
  assert.equal(verifyReleaseBundle(extracted).mode, "extracted");
  assert.equal(fs.existsSync(path.join(extracted, ".git")), false);
  assert.equal(fs.existsSync(path.join(extracted, ".agent-tower")), false);
  assert.equal(fs.existsSync(path.join(extracted, "tests")), false);
  const { check } = await import(pathToFileURL(path.join(extracted, "scripts", "check.mjs")).href);
  assert.ok(check() > 0);
  const ps1 = fs.readFileSync(path.join(extracted, "scripts", "stage-files.ps1"), "utf8");
  assert.ok(ps1.includes("\r\n"), ".ps1 必须保留 CRLF 行尾");
  const mjs = fs.readFileSync(path.join(extracted, "scripts", "check.mjs"), "utf8");
  assert.equal(mjs.includes("\r\n"), false, "非 .ps1 文本必须统一 LF 行尾");
  const target = path.join(dir, "plugins", "agent-tower");
  const control = path.join(dir, "plugin_data", "agent-tower");
  const opts = { source: extracted, project: project(dir, "project"), target, control };
  const installed = write(path.join(target, "plugin.json"), JSON.stringify({ version: "9.9.9.1" }));
  assert.throws(() => stage(opts), { code: "DOWNGRADE_REFUSED" });
  assert.equal(JSON.parse(fs.readFileSync(installed)).version, "9.9.9.1");
  const staged = stage({ ...opts, allowDowngrade: true });
  assert.equal(staged.status, "STAGED");
  assert.equal(staged.hash, r1.manifest.treeHash);
  assert.ok(staged.checked > 20);
  assert.equal(JSON.parse(fs.readFileSync(installed)).version, VERSION);
  const info = JSON.parse(fs.readFileSync(path.join(control, "updates", "install.json")));
  assert.deepEqual([info.origin, info.version, info.commit, info.treeHash, info.installedAt],
    ["zip", VERSION, staged.commit, staged.hash, staged.stagedAt]);
  write(path.join(control, "updates", "apply.lock"), JSON.stringify({ pid: process.pid }));
  await assert.rejects(() => cutover(opts), { code: "UPDATE_IN_PROGRESS" });
  assert.equal(Object.keys(r1.manifest.files).some(f => f.startsWith("tests/") || f === "scripts/test.mjs"), false);
  const packageFile = path.join(extracted, "package.json");
  const original = fs.readFileSync(packageFile);
  fs.appendFileSync(packageFile, "// tampered\n");
  assert.throws(() => verifyReleaseBundle(extracted), error => error.code === "RELEASE_INTEGRITY_FAILED");
  fs.writeFileSync(packageFile, original);

  const traversalDir = path.join(dir, "traversal");
  fs.mkdirSync(traversalDir);
  const zipName = path.basename(r1.zipPath);
  const zip = fs.readFileSync(r1.zipPath);
  for (let offset = 0, found = 0; found < 2; found++) {
    const index = zip.indexOf("README.md", offset);
    assert.ok(index >= 0);
    zip.write("../EAD.md", index, "utf8");
    offset = index + 8;
  }
  const traversalZip = path.join(traversalDir, zipName);
  fs.writeFileSync(traversalZip, zip);
  const digest = data => createHash("sha256").update(data).digest("hex");
  const manifest = { ...r1.manifest, asset: { ...r1.manifest.asset, sha256: digest(zip) } };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  fs.writeFileSync(path.join(traversalDir, "release-manifest.json"), manifestText);
  fs.writeFileSync(path.join(traversalDir, "SHA256SUMS"),
    `${digest(zip)}  ${zipName}\n${digest(Buffer.from(manifestText))}  release-manifest.json\n`);
  assert.throws(() => extractReleaseZip(traversalZip, path.join(dir, "unsafe")),
    error => error.code === "RELEASE_INTEGRITY_FAILED" && /Unsafe release path/.test(error.message));
}

async function verifyPublic(dir, { exportPublicRepo, scanPublicTree }) {
  const srcCopy = path.join(dir, "source");
  const target = path.join(dir, "public");
  for (const entry of fs.readdirSync(repoRoot)) {
    if ([".git", ".agent-tower", ".agents", "node_modules", "tmp"].includes(entry)) continue;
    fs.cpSync(path.join(repoRoot, entry), path.join(srcCopy, entry), { recursive: true });
  }
  write(path.join(srcCopy, "tests", "integration", "private.test.mjs"));
  write(path.join(srcCopy, ".agents", "private.txt"), syntheticWinUserPath);
  write(path.join(srcCopy, ".agent-tower", "plans", "private.md"), syntheticEmail);
  write(path.join(srcCopy, "core", ".DS_Store"), "junk");
  write(path.join(srcCopy, "core", ".env.example"), "EXAMPLE=");
  write(path.join(srcCopy, "tests", "unit", "other-browser.test.mjs"), `import '../helpers/${"edge.mjs"}';`);
  const options = { sourceDir: srcCopy, targetDir: target };
  assert.ok(!fs.existsSync(target));
  const head = write(path.join(target, ".git", "HEAD"), "ref: refs/heads/main");
  const sentinel = write(path.join(target, "stale.txt"), "unchanged");
  assert.equal(exportPublicRepo({ ...options, dryRun: true }).dryRun, true);
  assert.equal(fs.readFileSync(sentinel, "utf8"), "unchanged");
  assert.ok(!fs.existsSync(path.join(target, "README.md")));
  const result = exportPublicRepo(options);
  assert.equal(fs.readFileSync(head, "utf8"), "ref: refs/heads/main");
  assert.deepEqual(scanPublicTree(target, { sourceDir: repoRoot }), { files: result.files, violations: 0 });
  for (const rel of ["stale.txt", ".agents", ".agent-tower", "core/.DS_Store", "tests/integration",
    "tests/unit/other-browser.test.mjs", path.join("scripts", "export-public.mjs")]) {
    assert.ok(!fs.existsSync(path.join(target, rel)), rel);
  }
  for (const rel of [".gitattributes", ".github/workflows/ci.yml", ".github/workflows/release.yml", "core/.env.example",
    "scripts/build-release.mjs", "scripts/clean-sandbox.mjs", "tests/helpers/sandbox.mjs",
    "tests/unit/studio-ui-state.test.mjs", "tests/unit/release-and-security.test.mjs", "tests/unit/browser-theme-and-posix.test.mjs"]) {
    assert.ok(fs.existsSync(path.join(target, rel)), rel);
  }
  const { scripts } = JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8"));
  assert.equal(scripts["test:browser"], browserCommand);
  assert.equal(scripts["export:public"], undefined);
  const run = (...args) => {
    const child = spawnSync(process.execPath, args, { cwd: target, encoding: "utf8", windowsHide: true, timeout: 15000 });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    return child.stdout.trim().split(/\r?\n/);
  };
  const { check } = await import(pathToFileURL(path.join(target, "scripts", "check.mjs")).href);
  assert.ok(check() > 0);
  const fast = run("scripts/test.mjs", "--list", "fast");
  for (const name of ["studio-ui-state", "release-and-security"]) assert.ok(fast.includes(`unit/${name}.test.mjs`));
  assert.ok(!fast.some(name => name.startsWith("integration/") || name.startsWith("unit/browser-")));
  const expected = fs.readdirSync(path.join(repoRoot, "tests", "unit"))
    .filter(name => name.endsWith(".test.mjs") && !name.startsWith("browser-")).sort();
  assert.deepEqual(fast, expected.map(name => "unit/" + name));
  assert.deepEqual(fs.readdirSync(path.join(target, "tests", "unit")).sort(),
    [...expected, "browser-theme-and-posix.test.mjs"].sort());
  const alias = path.join(dir, "中文 链接");
  fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
  try {
    assert.deepEqual(run("scripts/test.mjs", "--list", path.join(alias, "tests", "unit", "studio-ui-state.test.mjs")),
      ["unit/studio-ui-state.test.mjs"]);
  } finally {
    if (process.platform === "win32") fs.rmdirSync(alias);
    else fs.unlinkSync(alias);
  }
  const nested = write(path.join(target, "tests", "integration", "nested", "V099-old.test.mjs"), "");
  assert.throws(() => check(), /禁止新建版本号命名/);
  fs.unlinkSync(nested);
  const ui = path.join(target, "sidecars", "studio", "ui");
  const permissions = path.join(ui, "permissions.js");
  fs.appendFileSync(permissions, '\nexport const example = "document"; // window\n');
  assert.ok(check() > 0);
  const probe = write(path.join(ui, "probe.js"), "export const el = Boolean(document.body);");
  assert.throws(() => check(), /顶层 DOM/);
  write(probe, 'import { other } from "./other.js";\nexport const first = other;');
  assert.throws(() => check(), /缺失的 Studio 导入/);
  write(path.join(ui, "other.js"), 'import { first } from "./probe.js";\nexport const other = first;');
  assert.throws(() => check(), /循环依赖/);
}
