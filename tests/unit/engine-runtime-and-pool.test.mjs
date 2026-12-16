import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { loadProviderCatalogs } from "../../core/catalog.mjs";
import { createEngineManager } from "../../core/engines/index.mjs";
import { createWarmPool } from "../../core/engines/warm-pool.mjs";
import { probeCliProvider, runGenericCliTurn } from "../../core/engines/generic-cli.mjs";
import {
  buildCleanChildEnv, captureNoWindow, forceKillProcessTree, noWindowSpawnOptions, redactSensitiveText,
  resolveAgyBinary, resolveClaudeBinary, resolveExternalCommand, resolveHostAgentApiBinary,
  resolveKimiBinary, resolveStandaloneNodeRuntime, safeEngineError, spawnNoWindow,
} from "../../core/engines/proc-utils.mjs";
import { resolveNodeBinary, writeFakeRpcScript } from "../helpers/fake-rpc.mjs";
import { within } from "../helpers/process.mjs";
import { withProjectSandbox } from "../helpers/sandbox.mjs";

const readFrames = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
async function complete(handle) {
  try {
    const result = await within(handle.result, 7000, "turn result");
    await within(handle.closed, 5000, "engine exit");
    return result;
  } catch (err) { await handle.forceKill?.(); throw err; }
}
function mockEnv(t, vars) {
  for (const [key, value] of Object.entries(vars)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test("预热容量含握手中进程，按键去重，超时和 drain 均关闭", () => withProjectSandbox("pool", async dir => {
  const pluginDataDir = path.join(dir, "control");
  for (const name of [".DS_Store", "._cached", "Thumbs.db", "desktop.ini"]) write(path.join(pluginDataDir, "warm-cwd", name));
  const pool = createWarmPool({ pluginDataDir, enabled: true, allowInTest: true, idleTtlMs: 40 });
  const started = Promise.withResolvers(), expired = Promise.withResolvers(), pending = Promise.withResolvers();
  const spawned = [];
  const spawn = name => cwd => {
    assert.equal(cwd, path.join(pluginDataDir, "warm-cwd"));
    spawned.push(name);
    if (spawned.length === 2) started.resolve();
    return { rpc: {}, exited: new Promise(() => {}), close: async () => (name === "kimi" ? pending : expired).resolve() };
  };
  try {
    for (let i = 0; i < 2; i++) pool.acquire("kimi-code", "k", "m", spawn("kimi"), () => pending.promise);
    pool.acquire("codex", "c", "m", spawn("codex"), async () => ({}));
    pool.acquire("codex", "c", "other", spawn("extra"), async () => ({}));
    await within(started.promise, 2000, "pool spawn");
    await within(expired.promise, 2000, "idle expiry");
    assert.deepEqual(spawned.sort(), ["codex", "kimi"]);
    await within(pool.drain(), 2000, "drain");
    await within(pending.promise, 2000, "pending closed");
  } finally { pending.resolve(); await pool.drain(); }
}));

function fixture(dir) {
  const log = path.join(dir, "calls.ndjson");
  const script = writeFakeRpcScript(dir, "pool", `
    record({ method, params });
    if (method === "turn/start") {
      reply({ turn: { id: "u" } });
      return notify("turn/completed", { threadId: "t", turn: { id: "u", status: "completed" } });
    }
    if (method === "session/prompt") {
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { text: "done" } });
      return reply({ stopReason: "end_turn" });
    }
    if (method === "session/close" && scenario === "hold") {
      const timer = setInterval(() => {
        if (fs.existsSync(log + ".release")) { clearInterval(timer); reply(); }
      }, 10);
      return;
    }
  `, String.raw`
    const [log, engine, scenario, ...flags] = args;
    const record = data => fs.appendFileSync(log, JSON.stringify({ pid: process.pid, engine, ...data }) + "\n");
    record({ method: "spawn", cwd: process.cwd(), args: flags });
    if (flags.includes("review")) process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\n", () => process.exit(0));
  `);
  return { calls: () => readFrames(log), binary: (engine, scenario = "ok", env) =>
    () => ({ ...resolveNodeBinary(script, log, engine, scenario)(), env }), config: (engine, scenario) => ({ command: script, args: [log, engine, scenario] }) };
}
async function until(read, title) {
  const until = Date.now() + 4000;
  do {
    const value = await read();
    if (value) return value;
    await delay(15);
  } while (Date.now() < until);
  assert.fail(title);
}

const assertGone = pid => until(() => {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === "ESRCH"; }
}, `process ${pid} exited`);

test("Codex and Kimi consume initialized spares once and bind the real workspace", () => withProjectSandbox("warm", async dir => {
  const cli = fixture(dir);
  const cwd = fs.mkdirSync(path.join(dir, "project"), { recursive: true });
  const pluginDataDir = path.join(dir, "control");
  const neutral = path.join(pluginDataDir, "warm-cwd");
  const manager = createEngineManager({ pluginDataDir, warmPoolOptions: { enabled: true, allowInTest: true } });
  try {
    for (const [provider, engine, sessionMethod] of [["codex", "codex", "thread/start"], ["kimi-code", "kimi", "session/new"]]) {
      const events = [];
      const run = () => manager.runTurn({ provider, cwd, prompt: "test", resolveBinary: cli.binary(engine), onEvent: event => events.push(event) });
      const cold = run();
      assert.equal((await cold.result).warmHit, false);
      await cold.closed;
      const spawn = await until(() => cli.calls().find(row => row.engine === engine && row.cwd === neutral), "warm child spawned");
      await until(() => cli.calls().some(row => row.pid === spawn.pid && row.method === "initialize"), "warm child initialized");
      // The child logs initialize before the pool receives its reply. A turn in that gap may start cold.
      const result = await until(async () => {
        const handle = run();
        const turn = await handle.result;
        await handle.closed;
        assert.equal(turn.status, "completed");
        return turn.warmHit && turn;
      }, "initialized spare acquired");
      assert.equal(typeof result.initHandshakeMs, "number");
      assert.ok(events.some(event => event.type === "session_bound" && event.warmHit && event.initHandshakeMs === result.initHandshakeMs));
      const consumed = cli.calls().filter(row => row.pid === spawn.pid);
      assert.equal(consumed.filter(row => row.method === "initialize").length, 1);
      if (engine === "codex") assert.equal(consumed.filter(row => row.method === "initialized").length, 1);
      assert.deepEqual(consumed.filter(row => row.method === sessionMethod).map(row => row.params.cwd), [cwd]);
      await assertGone(spawn.pid);
    }
    await manager.shutdownAll();
    for (const row of cli.calls().filter(row => row.method === "spawn")) await assertGone(row.pid);
  } finally { await manager.shutdownAll(); }
}));

test("Codex disables global and project MCP keys, bypasses uncovered spares, and isolates reviews", () => withProjectSandbox("mcp", async dir => {
  const cli = fixture(dir);
  const home = fs.mkdirSync(path.join(dir, "config"), { recursive: true });
  const cwd = fs.mkdirSync(path.join(dir, "repo"), { recursive: true });
  const neutral = path.join(dir, "control", "warm-cwd");
  const resolveBinary = cli.binary("codex", "ok", { CODEX_HOME: home });
  fs.writeFileSync(path.join(home, "config.toml"), [
    'instructions = """', "[mcp_servers.fake]", '"""',
    '[mcp_servers."slow.global" ] # comment', 'command = "fake"',
    '[mcp_servers.extra.env]', 'VALUE = "a#b"',
  ].join("\n"));
  const manager = createEngineManager({ pluginDataDir: path.dirname(neutral), warmPoolOptions: { enabled: true, allowInTest: true } });
  const run = inheritHostMcp => manager.runTurn({ provider: "codex", cwd, resolveBinary, inheritHostMcp });
  try {
    await run().closed;
    const spare = await until(() => cli.calls().find(row => row.cwd === neutral), "global warm spare");
    await until(() => cli.calls().some(row => row.pid === spare.pid && row.method === "initialized"), "warm Codex initialized");
    fs.mkdirSync(path.join(cwd, ".codex"));
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), 'mcp_servers = { "inline.dotted".command = "slow", \'project key\' = { command = "fake" } }\n');
    const isolated = run();
    assert.equal((await isolated.result).warmHit, false);
    await isolated.closed;
    const inherited = run(true);
    await inherited.closed;
    const review = manager.runReview({ cwd, resolveBinary });
    assert.equal((await review.result).status, "completed");
    await review.closed;
    const local = cli.calls().filter(row => row.cwd === cwd);
    const overrides = row => row.args.filter(arg => arg.startsWith("mcp_servers"));
    const globalKeys = ['mcp_servers={"extra"={enabled=false},"slow.global"={enabled=false}}'];
    const allKeys = ['mcp_servers={"extra"={enabled=false},"slow.global"={enabled=false},"inline.dotted"={enabled=false},"project key"={enabled=false}}'];
    assert.deepEqual(local.map(overrides), [globalKeys, allKeys, [], allKeys]);
    assert.equal(cli.calls().some(row => row.pid === spare.pid && row.method === "thread/start"), false);
  } finally { await manager.shutdownAll(); }
}));

test("result settles while ACP close hangs and thread/path fences wait for exit", () => withProjectSandbox("fence", async dir => {
  const cli = fixture(dir);
  const cwd = path.join(dir, "repo", "subdir");
  fs.mkdirSync(cwd, { recursive: true });
  const manager = createEngineManager();
  try {
    const handle = manager.runTurn({ provider: "qwen", threadId: "fenced", cwd, providerConfig: cli.config("qwen", "hold") });
    assert.equal((await handle.result).assistantText, "done");
    assert.equal(manager.getActiveCount(), 0);
    await assert.rejects(manager.waitForThreadClosed("fenced", 15), { code: "ENGINE_CLOSE_TIMEOUT" });
    await assert.rejects(manager.waitForPathClosed(path.dirname(cwd), 15), { code: "ENGINE_CLOSE_TIMEOUT" });
    await manager.waitForPathClosed(cwd + "-neighbor", 15);
    fs.writeFileSync(path.join(dir, "calls.ndjson.release"), "");
    await manager.waitForThreadClosed("fenced");
    await manager.waitForPathClosed(cwd);
    await handle.closed;
    await assertGone(cli.calls().find(row => row.method === "spawn").pid);
    fs.rmdirSync(cwd);
  } finally { await manager.shutdownAll(); }
}));
function write(file, text = "") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o755 });
  return file;
}

function executable(file, text = "#!/usr/bin/env node\n") {
  write(file, text);
  if (process.platform !== "win32") fs.chmodSync(file, 0o755);
  return file;
}

function withHome(home, action) {
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try { return action(); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("独立 Node 寻址覆盖当前进程、NVM 最高版本、Homebrew、Windows 与 Electron 兜底", () => withProjectSandbox("node-runtime", dir => {
  const current = resolveStandaloneNodeRuntime({ env: { PATH: "" }, execPath: process.execPath, versions: { node: "24.0.0" } });
  assert.equal(current.command, process.execPath);
  assert.equal(current.isElectron, false);

  const nvmHome = path.join(dir, "nvm-home");
  for (const version of ["v23.11.0", "v24.2.1", "v24.10.0", "v25.0.0"]) {
    executable(path.join(nvmHome, ".nvm", "versions", "node", version, "bin", "node"));
  }
  const nvm = resolveStandaloneNodeRuntime({
    env: { HOME: nvmHome, PATH: "" }, platform: "linux", execPath: path.join(dir, "electron"),
    probeMajor: file => Number(/v(\d+)\./.exec(file)?.[1]),
    versions: { node: "20.0.0", electron: "35.0.0" }, systemNodeDirs: [],
  });
  assert.equal(nvm.command, path.join(nvmHome, ".nvm", "versions", "node", "v25.0.0", "bin", "node"));

  const brewHome = path.join(dir, "brew-home");
  const brew = path.join(dir, "homebrew", "bin");
  const brewNode = executable(path.join(brew, "node"));
  const legacy = path.join(dir, "old-bin");
  executable(path.join(legacy, "node"));
  const homebrew = resolveStandaloneNodeRuntime({
    env: { HOME: brewHome, PATH: legacy }, platform: "darwin", execPath: path.join(dir, "electron"),
    probeMajor: file => file === brewNode ? 24 : 18,
    versions: { node: "20.0.0", electron: "35.0.0" }, systemNodeDirs: [brew],
  });
  assert.equal(homebrew.command, brewNode);

  const programFiles = path.join(dir, "Program Files");
  const windowsNode = executable(path.join(programFiles, "nodejs", "node.exe"));
  const windows = resolveStandaloneNodeRuntime({
    env: { ProgramFiles: programFiles, PATH: "" }, platform: "win32", execPath: path.join(dir, "electron.exe"),
    probeMajor: () => 24,
    versions: { node: "20.0.0", electron: "35.0.0" },
  });
  assert.equal(windows.command, windowsNode);

  const fallback = resolveStandaloneNodeRuntime({
    env: { HOME: path.join(dir, "empty"), PATH: "" }, platform: "linux", execPath: path.join(dir, "electron"),
    versions: { node: "24.0.0", electron: "40.0.0" }, systemNodeDirs: [],
  });
  assert.deepEqual(fallback, {
    command: path.join(dir, "electron"), extraEnv: { ELECTRON_RUN_AS_NODE: "1" }, isElectron: true,
  });
}));

test("POSIX 子进程 PATH 保留原优先级并追加真实 Node 与版本管理器目录", () => withProjectSandbox("child-path", dir => {
  const home = path.join(dir, "home");
  const brew = path.join(dir, "homebrew", "bin");
  const volta = path.join(home, ".volta", "bin");
  fs.mkdirSync(brew, { recursive: true });
  fs.mkdirSync(volta, { recursive: true });
  const nodeCmd = path.join(brew, "node");
  const env = buildCleanChildEnv({}, {}, { env: { HOME: home, PATH: "/usr/bin:/bin" }, platform: "linux", nodeCmd });
  assert.ok(env.PATH.startsWith("/usr/bin:/bin:"));
  assert.equal(env.PATH.split(brew).length - 1, 1);
  assert.ok(env.PATH.includes(volta));
  assert.ok(env.PATH.indexOf("/usr/bin") < env.PATH.indexOf(brew));
}));

test("无后缀软链与 env node CLI 直接解包为 Node 入口，PS1 使用平台命令", () => withProjectSandbox("cli-unpack", dir => {
  const entry = write(path.join(dir, "entry.mjs"), "console.log('ok');\n");
  if (process.platform !== "win32") {
    fs.chmodSync(entry, 0o644);
    const link = path.join(dir, "linked-cli");
    fs.symlinkSync(entry, link, "file");
    const resolved = resolveExternalCommand(link, ["--flag"], [link]);
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.args, [fs.realpathSync(entry), "--flag"]);
    assert.equal(resolved.resolvedPath, fs.realpathSync(entry));
  }
  const shim = executable(path.join(dir, "extensionless-cli"));
  const interpreted = resolveExternalCommand(shim, ["acp"], [shim]);
  assert.equal(interpreted.command, process.execPath);
  assert.deepEqual(interpreted.args, [shim, "acp"]);
  const ps1 = write(path.join(dir, "agent.ps1"), "Write-Output ok\n");
  if (process.platform !== "win32") fs.chmodSync(ps1, 0o644);
  const powershell = resolveExternalCommand(ps1, [], [ps1]);
  assert.equal(powershell.command, process.platform === "win32" ? "pwsh.exe" : "pwsh");
}));

test("POSIX agentapi shim、agy 与全局 npm CLI 路径可发现且 agentApiExe 不回显 undefined", () => withProjectSandbox("engine-paths", dir => withHome(path.join(dir, "home"), () => {
  const home = process.env.HOME;
  const languageServer = executable(path.join(home, "antigravity", "language_server"));
  const shim = executable(path.join(home, ".gemini", "antigravity", "bin", "agentapi"),
    "#!/bin/sh\n\"${HOME}/antigravity/language_server\" agentapi \"$@\"\n");
  assert.ok(fs.existsSync(shim));
  const hostEnv = { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, "AppData", "Local"),
    ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1", ANTIGRAVITY_CSRF_TOKEN: "fixture" };
  const host = resolveHostAgentApiBinary(hostEnv);
  assert.equal(host.resolvedPath, languageServer);
  assert.equal(host.available, true);
  const manager = createEngineManager({ hostEnv });
  assert.equal(manager.getHostContext().agentApiExe, languageServer);

  const agy = executable(path.join(home, ".gemini", "antigravity", "bin", "agy"));
  assert.equal(resolveAgyBinary().resolvedPath, agy);
  const kimi = write(path.join(home, ".npm-global", "lib", "node_modules", "@moonshot-ai", "kimi-code", "dist", "main.mjs"));
  assert.equal(resolveKimiBinary().resolvedPath, kimi);
  const claude = write(path.join(home, ".npm-global", "lib", "node_modules", "@anthropic-ai", "claude-code", "cli.js"));
  assert.equal(resolveClaudeBinary().resolvedPath, claude);
})));

test("POSIX captureNoWindow 超时按进程组清理孙进程", t => withProjectSandbox("process-group", async dir => {
  if (process.platform === "win32") return t.skip("POSIX process-group assertion");
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(child.pid);
    setInterval(() => {}, 1000);
  `;
  let grandchildPid = 0;
  await assert.rejects(captureNoWindow(process.execPath, ["-e", script], { cwd: dir, timeoutMs: 500 }), error => {
    grandchildPid = Number(error.stdout.trim());
    assert.ok(grandchildPid > 0);
    assert.equal(error.code, "ETIMEDOUT");
    return true;
  });
  const deadline = Date.now() + 5000;
  let alive = true;
  while (Date.now() < deadline && alive) {
    await new Promise(resolve => setTimeout(resolve, 50));
    try { process.kill(grandchildPid, 0); } catch (error) { if (error.code === "ESRCH") alive = false; }
  }
  assert.equal(alive, false, `孙进程 ${grandchildPid} 未被清理`);
}));

test("batch shims resolve %~dp0 for JavaScript and native executables", () => withProjectSandbox("shims", dir => {
  const bin = path.join(dir, "bin folder");
  fs.mkdirSync(bin);
  const script = path.join(bin, "entry.mjs");
  fs.writeFileSync(script, "");
  const exe = path.join(bin, "entry.exe");
  fs.writeFileSync(exe, "", { mode: 0o755 });
  for (const [suffix, name, entry] of [["cmd", "entry.mjs", script], ["bat", "entry.exe", exe]]) {
    const wrapper = path.join(dir, "qwen." + suffix);
    fs.writeFileSync(wrapper, '@echo off\nif exist "%~dp0bin folder\\entry.exe" echo ready\n@"%~dp0bin folder\\' + name + '" %*\n', { mode: 0o755 });
    const resolved = resolveExternalCommand(wrapper, ["--acp"]);
    assert.equal(resolved.resolvedPath, entry);
    assert.deepEqual(resolved.args, suffix === "cmd" ? [script, "--acp"] : ["--acp"]);
  }
}));

test("Win32 no-window launches preserve pipes, exit codes and process-tree cleanup", () => withProjectSandbox("no-console", async cwd => {
  assert.deepEqual(noWindowSpawnOptions({ stdio: "ignore", detached: false, shell: true }, "win32"),
    { stdio: "ignore", detached: true, windowsHide: true, shell: false });
  assert.equal(noWindowSpawnOptions({ detached: false }, "linux").detached, false);
  assert.equal(noWindowSpawnOptions({ detached: true }, "linux").detached, true);
  const echo = spawnNoWindow(process.execPath, ["-e", "process.stdin.pipe(process.stdout);process.stderr.write('err');process.exitCode=7"],
    { cwd, stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(echo, "close");
  let out = "", err = "";
  echo.stdout.setEncoding("utf8").on("data", chunk => { out += chunk; });
  echo.stderr.setEncoding("utf8").on("data", chunk => { err += chunk; });
  echo.stdin.on("error", () => {});
  echo.stdin.end("pipe works");
  try { assert.deepEqual(await within(closed, 5000, "piped child"), [7, null]); }
  finally { if (echo.exitCode === null) await forceKillProcessTree(echo); }
  assert.deepEqual([out, err], ["pipe works", "err"]);
  await assert.rejects(captureNoWindow(process.execPath, ["-e", "process.stderr.write('failed');process.exitCode=9"], { cwd }),
    { code: 9, stdout: "", stderr: "failed" });
  await assert.rejects(captureNoWindow(process.execPath, ["-e", "setInterval(()=>{},1000)"], { cwd, timeoutMs: 250 }),
    { code: "ETIMEDOUT" });
  if (process.platform === "win32") {
    const parent = spawnNoWindow(process.execPath, ["-e", `
      const { spawn } = require('node:child_process');
      const kid = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, windowsHide: true, stdio: 'ignore' });
      kid.on('spawn', () => console.log(kid.pid));
      setInterval(()=>{},1000);`], { cwd, stdio: ["ignore", "pipe", "ignore"] });
    const exited = once(parent, "close");
    let pid;
    try {
      const [chunk] = await within(once(parent.stdout, "data"), 5000, "grandchild launch");
      pid = Number(String(chunk).trim());
      assert.ok(pid > 0);
      assert.doesNotThrow(() => process.kill(pid, 0));
      await forceKillProcessTree(parent);
      await within(exited, 5000, "process-tree exit");
      await assertGone(pid);
      pid = undefined;
    } finally {
      await forceKillProcessTree(parent);
      if (pid) try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
}));

test("configured refresh is spawn-free; AGY binary successes and failures are remembered", () => withProjectSandbox("refresh-cached", async dir => {
  const home = path.join(dir, "home");
  const codex = path.join(home, ".codex"), kimi = path.join(home, ".kimi-code");
  fs.mkdirSync(codex, { recursive: true });
  fs.mkdirSync(kimi, { recursive: true });
  const writeConfig = revision => {
    fs.writeFileSync(path.join(codex, "config.toml"), `model = "gpt-fixture-${revision}"\nmodel_catalog_json = "models.json"`);
    fs.writeFileSync(path.join(codex, "models.json"), JSON.stringify({ models: [{ slug: `gpt-fixture-${revision}`, display_name: "Codex fixture" }] }));
    fs.writeFileSync(path.join(kimi, "config.toml"), `default_model = "kimi-code/fixture-${revision}"\n[models."kimi-code/fixture-${revision}"]\nmodel = "Fixture"`);
  };
  const marker = path.join(dir, "commands.txt");
  const cli = path.join(dir, "fake-agy.mjs");
  const writeBinary = fail => fs.writeFileSync(cli, `import fs from 'node:fs';\nconst name=process.argv[2]; fs.appendFileSync('commands.txt', name + '\\n');\n${fail ? 'process.exit(1);' : `if (name === 'models') console.log('gemini-4-neon | Neon'); else if (name === '--version') console.log('agy 1.5.9'); else process.exit(1);`}`);
  const restore = Object.fromEntries(["HOME", "USERPROFILE", "CODEX_HOME"].map(key => [key, process.env[key]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CODEX_HOME: codex });
  const options = { cwd: dir, cacheDir: dir, refresh: true,
    codexProbe: () => assert.fail("Configured Codex must not spawn"), kimiProbe: () => assert.fail("Configured Kimi must not spawn"),
    agyResolveBinary: () => ({ command: process.execPath, prefixArgs: [cli], resolvedPath: cli }),
  };
  const provider = (catalog, id) => catalog.providers.find(p => p.id === id);
  const commands = () => fs.readFileSync(marker, "utf8").trim().split("\n").sort();
  try {
    writeConfig("one");
    writeBinary(false);
    const [first, concurrent] = await Promise.all([loadProviderCatalogs(options), loadProviderCatalogs(options)]);
    assert.equal(provider(first, "antigravity").catalogSource, "agy-live");
    assert.equal(provider(concurrent, "antigravity").catalogSource, "agy-live");
    assert.deepEqual(commands(), ["--version", "models"]);
    writeConfig("two");
    const cached = await loadProviderCatalogs(options);
    assert.deepEqual(commands(), ["--version", "models"]);
    assert.equal(provider(cached, "antigravity").catalogSource, "agy-cache");
    assert.ok(provider(cached, "antigravity").models.some(m => m.slug === "gemini-pro-orchestrator-neon"));
    assert.ok(provider(cached, "codex").models.some(m => m.slug === "gpt-fixture-two"));
    assert.ok(provider(cached, "kimi-code").models.some(m => m.slug === "kimi-code/fixture-two"));
    writeBinary(true);
    assert.equal(provider(await loadProviderCatalogs(options), "antigravity").catalogSource, "agy-cache");
    const attempted = ["--version", "models", "models"];
    assert.deepEqual(commands(), attempted);
    await loadProviderCatalogs(options);
    assert.deepEqual(commands(), attempted);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "agy-catalog-cache.json"), "utf8"));
    assert.deepEqual(saved.attempts.map(a => a.status), ["ok", "failed"]);
    assert.notEqual(saved.attempts[0].fingerprint, saved.attempts[1].fingerprint);
    assert.ok(saved.models.some(m => m.slug === "gemini-4-neon"));
  } finally {
    for (const [k, v] of Object.entries(restore)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}));

test("CLI probe and runtime redact credentials and retain missing-key diagnostics", t => withProjectSandbox("cli", async dir => {
  mockEnv(t, { OTHER_PASSWORD: "unrelated-fixture", FIXTURE_ALLOWED: "allowed-fixture" });
  const output = "no API key: OPENAI_API_KEY=plain-fixture PASSWORD='another fixture' AUTH_TOKEN=Bearer assigned-fixture Bearer bare-fixture "
    + "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signfixture abcd1234.longfixturesecret sk-fixture-secret\n"
    + "Full diagnostics:\ncanary-in-crash-block";
  assert.match(redactSensitiveText(output), /REDACTED/);
  assert.match(safeEngineError(output), /no API key/);
  const cli = path.join(dir, "cli.cjs");
  fs.writeFileSync(cli, "const assert = require('node:assert/strict');\n"
    + "assert.equal(process.env.OTHER_PASSWORD, undefined); assert.equal(process.env.FIXTURE_ALLOWED, 'allowed-fixture');\n"
    + "assert.equal(process.env.AGENT_TOWER_CHILD_PROCESS, '1');\n"
    + "console.log(JSON.stringify({ reasoning: 'Bearer reasoning-fixture', delta: 'sk-message-fixture' }));\n"
    + "console.log(" + JSON.stringify(output) + "); console.error(" + JSON.stringify(output) + "); process.exitCode = 1;");
  const config = { command: cli, envPolicy: "minimal", credentialEnvKeys: ["FIXTURE_ALLOWED"] };
  const probe = await probeCliProvider({ ...config, cwd: dir });
  assert.equal(probe.ok, false);
  const events = [];
  const result = await runGenericCliTurn({ providerConfig: config, cwd: dir, onEvent: e => events.push(e) }).result;
  assert.equal(result.status, "failed");
  assert.equal(result.category, "permission_error");
  assert.doesNotMatch(JSON.stringify([result, events]), /reasoning-fixture|sk-message-fixture|plain-fixture|canary-in-crash-block/);
  for (const text of [probe.versionOutput ?? probe.error, result.error, redactSensitiveText(output)]) {
    assert.match(text, /no API key/);
    assert.doesNotMatch(text, /plain-fixture|another fixture|assigned-fixture|bare-fixture|eyJ|longfixturesecret|sk-fixture-secret|canary-in-crash-block|Full diagnostics/);
  }
}));

test("Generic CLI emits heartbeats for status JSON and plain stdout", () => withProjectSandbox("cli-heartbeat", async dir => {
  const script = write(path.join(dir, 'cli.cjs'), String.raw`
console.log("");
console.log(JSON.stringify({ type: "status", state: "busy" }));
console.log(JSON.stringify({ state: "still busy" }));
console.log("plain output");
`);
  const events = [];
  const result = await complete(runGenericCliTurn({
    cwd: dir, providerConfig: { command: script, args: [] }, heartbeatIntervalMs: 0,
    onEvent: event => events.push(event),
  }));
  assert.equal(result.status, "completed", result.error);
  assert.equal(result.assistantText, "plain output");
  assert.equal(result.reasoningText, "");
  assert.deepEqual(events.filter(e => e.type === "heartbeat").map(e => e.subtype), ["status", "jsonl", "stdout"]);
}));
