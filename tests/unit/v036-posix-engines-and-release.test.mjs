import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createEngineManager } from "../../core/engines/index.mjs";
import {
  buildCleanChildEnv,
  captureNoWindow,
  resolveAgyBinary,
  resolveClaudeBinary,
  resolveExternalCommand,
  resolveHostAgentApiBinary,
  resolveKimiBinary,
  resolveStandaloneNodeRuntime,
} from "../../core/engines/proc-utils.mjs";
import { createWarmPool } from "../../core/engines/warm-pool.mjs";
import { buildReleaseBundle, extractReleaseZip, verifyReleaseBundle } from "../../scripts/build-release.mjs";
import { repoRoot, withProjectSandbox } from "../helpers/sandbox.mjs";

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

test("v0.3.6 独立 Node 寻址覆盖当前进程、NVM 最高版本、Homebrew、Windows 与 Electron 兜底", () => withProjectSandbox("v036-node-runtime", dir => {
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

test("v0.3.6 POSIX 子进程 PATH 保留原优先级并追加真实 Node 与版本管理器目录", () => withProjectSandbox("v036-child-path", dir => {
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

test("v0.3.6 无后缀软链与 env node CLI 直接解包为 Node 入口，PS1 使用平台命令", () => withProjectSandbox("v036-cli-unpack", dir => {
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

test("v0.3.6 POSIX agentapi shim、agy 与全局 npm CLI 路径可发现且 agentApiExe 不回显 undefined", () => withProjectSandbox("v036-engine-paths", dir => withHome(path.join(dir, "home"), () => {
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

test("v0.3.6 POSIX captureNoWindow 超时按进程组清理孙进程", t => withProjectSandbox("v036-process-group", async dir => {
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

test("v0.3.6 纯 Node ZIP 解包与双模式校验覆盖正常、文件篡改和路径穿越", () => withProjectSandbox("v036-release-zip", dir => {
  const built = buildReleaseBundle({ sourceDir: repoRoot, outDir: path.join(dir, "bundle") });
  assert.equal(verifyReleaseBundle(built.outDir).verified, true);
  const extracted = extractReleaseZip(built.zipPath, path.join(dir, "extracted"));
  assert.equal(verifyReleaseBundle(extracted.outDir).verified, true);
  const packageFile = path.join(extracted.outDir, "package.json");
  const original = fs.readFileSync(packageFile);
  fs.appendFileSync(packageFile, "// tampered\n");
  assert.throws(() => verifyReleaseBundle(extracted.outDir), error => error.code === "RELEASE_INTEGRITY_FAILED");
  fs.writeFileSync(packageFile, original);

  const traversalDir = path.join(dir, "traversal");
  fs.mkdirSync(traversalDir);
  const zipName = path.basename(built.zipPath);
  const zip = fs.readFileSync(built.zipPath);
  for (let offset = 0, found = 0; found < 2; found++) {
    const index = zip.indexOf("README.md", offset);
    assert.ok(index >= 0);
    zip.write("../EAD.md", index, "utf8");
    offset = index + 8;
  }
  const traversalZip = path.join(traversalDir, zipName);
  fs.writeFileSync(traversalZip, zip);
  const digest = data => createHash("sha256").update(data).digest("hex");
  const manifest = { ...built.manifest, asset: { ...built.manifest.asset, sha256: digest(zip) } };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  fs.writeFileSync(path.join(traversalDir, "release-manifest.json"), manifestText);
  fs.writeFileSync(path.join(traversalDir, "SHA256SUMS"),
    `${digest(zip)}  ${zipName}\n${digest(Buffer.from(manifestText))}  release-manifest.json\n`);
  assert.throws(() => extractReleaseZip(traversalZip, path.join(dir, "unsafe")),
    error => error.code === "RELEASE_INTEGRITY_FAILED" && /Unsafe release path/.test(error.message));
}));

test("v0.3.6 净室导出精确放行浏览器守护单测并校验导入闭包", t => withProjectSandbox("v036-public-export", async dir => {
  const exportScript = path.join(repoRoot, "scripts", "export-public.mjs");
  if (!fs.existsSync(exportScript)) return t.skip("公开树不包含内部导出器");
  const { exportPublicRepo } = await import(pathToFileURL(exportScript).href);
  const source = path.join(dir, "source");
  write(path.join(source, "plugin.json"), JSON.stringify({ version: "0.3.5" }));
  write(path.join(source, "package.json"), JSON.stringify({ scripts: { check: "node scripts/check.mjs" } }));
  write(path.join(source, "scripts", "check.mjs"), "export const check = true;\n");
  write(path.join(source, "tests", "helpers", "edge.mjs"), "export const edge = true;\n");
  for (const name of ["v011-studio-responsive-theme.test.mjs", "v036-studio-browser-posix.test.mjs", "other-browser.test.mjs"]) {
    write(path.join(source, "tests", "unit", name), `import '../helpers/${"edge.mjs"}';\n`);
  }
  const target = path.join(dir, "public");
  exportPublicRepo({ sourceDir: source, targetDir: target });
  assert.ok(fs.existsSync(path.join(target, "tests", "unit", "v011-studio-responsive-theme.test.mjs")));
  assert.ok(fs.existsSync(path.join(target, "tests", "unit", "v036-studio-browser-posix.test.mjs")));
  assert.equal(fs.existsSync(path.join(target, "tests", "unit", "other-browser.test.mjs")), false);
  write(path.join(source, "core", "broken.mjs"), "import './absent.mjs';\n");
  assert.throws(() => exportPublicRepo({ sourceDir: source, targetDir: path.join(dir, "broken-public") }),
    error => error.code === "PUBLIC_CLOSURE_INCOMPLETE");
}));

test("v0.3.6 warm-cwd 仅忽略已知系统元数据垃圾", () => withProjectSandbox("v036-warm-junk", async dir => {
  const pluginDataDir = path.join(dir, "control");
  for (const name of [".DS_Store", "._cached", "Thumbs.db", "desktop.ini"]) write(path.join(pluginDataDir, "warm-cwd", name), "junk");
  fs.mkdirSync(path.join(pluginDataDir, "warm-cwd", "__MACOSX"));
  const pool = createWarmPool({ pluginDataDir, enabled: true, allowInTest: true });
  let spawned = false;
  const fake = { rpc: { closed: false }, exited: new Promise(() => {}), close: async () => {} };
  pool.acquire("kimi-code", "fingerprint", "isolation", () => { spawned = true; return fake; }, async () => ({}));
  const deadline = Date.now() + 3000;
  while (!spawned && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(spawned, true);
  await pool.drain();
}));

test("v0.3.6 软链调用 check 主入口仍执行且支持 --root", t => withProjectSandbox("v036-main-link", dir => {
  if (process.platform === "win32") return t.skip("POSIX symlink assertion");
  const link = path.join(dir, "check-link.mjs");
  fs.symlinkSync(path.join(repoRoot, "scripts", "check.mjs"), link, "file");
  const result = spawnSync(process.execPath, [link, "--root", repoRoot], { cwd: dir, encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /语法校验通过/);
}));
