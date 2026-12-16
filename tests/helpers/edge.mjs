import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { runsRoot } from './sandbox.mjs';

export async function until(read, label) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(40);
  }
  throw Error(`等待超时：${label}`);
}

function defaultExecutableExists(filePath) {
  try {
    if (process.platform !== 'win32') fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function searchPathExecutables(names, env, platform, check) {
  const pathEnv = String(env.PATH || env.Path || '');
  const sep = platform === 'win32' ? ';' : ':';
  const joiner = platform === 'win32' ? path.win32.join : path.posix.join;
  const dirs = pathEnv.split(sep).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = joiner(dir, name);
      if (check(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveHeadlessBrowserExecutable({ env = process.env, platform = process.platform, exists } = {}) {
  const check = typeof exists === 'function' ? (p) => Boolean(p && exists(p)) : defaultExecutableExists;
  const explicit = [env?.AGENT_TOWER_BROWSER_PATH, env?.AGENT_TOWER_EDGE_PATH]
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  if (explicit.length > 0) {
    return explicit.find((p) => check(p)) || null;
  }

  if (platform === 'win32') {
    const drive = env?.SystemDrive || 'C:';
    const localAppData = env?.LOCALAPPDATA || '';
    const candidates = [
      path.win32.join(drive, 'Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.win32.join(drive, 'Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ...(localAppData ? [path.win32.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe')] : []),
      path.win32.join(drive, 'Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.win32.join(drive, 'Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...(localAppData ? [path.win32.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')] : []),
    ];
    return candidates.find((p) => check(p)) || searchPathExecutables(['msedge.exe', 'chrome.exe'], env || {}, platform, check);
  }

  if (platform === 'darwin') {
    const home = String(env?.HOME || os.homedir() || '').trim();
    const appRelPaths = [
      'Google Chrome.app/Contents/MacOS/Google Chrome',
      'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      'Chromium.app/Contents/MacOS/Chromium',
    ];
    const candidates = [
      ...appRelPaths.map((rel) => path.posix.join('/Applications', rel)),
      ...(home ? appRelPaths.map((rel) => path.posix.join(home, 'Applications', rel)) : []),
    ];
    return (
      candidates.find((p) => check(p)) ||
      searchPathExecutables(['google-chrome', 'microsoft-edge', 'chromium', 'chromium-browser'], env || {}, platform, check)
    );
  }

  const linuxNames = ['google-chrome-stable', 'google-chrome', 'microsoft-edge-stable', 'microsoft-edge', 'chromium-browser', 'chromium'];
  const fromPath = searchPathExecutables(linuxNames, env || {}, platform, check);
  if (fromPath) return fromPath;
  for (const dir of ['/usr/bin', '/usr/local/bin', '/snap/bin']) {
    for (const name of linuxNames) {
      const candidate = path.posix.join(dir, name);
      if (check(candidate)) return candidate;
    }
  }
  return null;
}

function browserExecutable() {
  const exe = resolveHeadlessBrowserExecutable();
  if (!exe) {
    throw Error(
      '未找到可用的 Chromium 内核浏览器（Chrome / Edge / Chromium）。请安装浏览器或通过 AGENT_TOWER_BROWSER_PATH / AGENT_TOWER_EDGE_PATH 指定可执行文件。'
    );
  }
  return exe;
}

function createBrowserProfileDir() {
  if (process.platform === 'win32') {
    fs.mkdirSync(runsRoot(), { recursive: true });
    return fs.mkdtempSync(path.join(runsRoot(), 'edge-shared-'));
  }
  // POSIX (especially macOS): Unix domain sockets (SingletonSocket) have a 104-byte sun_path limit.
  // Pick a short system temp base so user-data-dir stays well below 104 bytes even under deep/UTF-8 repo roots.
  const sysTmp = os.tmpdir();
  const shortBase = Buffer.byteLength(sysTmp, 'utf8') <= 56 ? sysTmp : (fs.existsSync('/tmp') ? '/tmp' : sysTmp);
  return fs.mkdtempSync(path.join(shortBase, 'atb-'));
}

// 同一测试进程只冷启动 1 个共享无头 Edge；每次 withEdge 用独立 BrowserContext 隔离存储。
let shared;
let launching;
let hooksInstalled = false;

const alive = proc => proc.exitCode === null && proc.signalCode === null;

// 'exit' 回调只能同步执行：同步杀进程树后再删 profile。
function disposeShared() {
  const current = shared;
  shared = undefined;
  // A stopped instance must never be handed out again by a stale resolved launch promise.
  launching = undefined;
  if (!current) return;
  const { proc, profile } = current;
  if (proc.pid && alive(proc)) {
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    } else {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch { try { proc.kill('SIGKILL'); } catch {} }
    }
  }
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
}

function installExitHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.once('exit', disposeShared);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try {
      process.once(signal, () => { disposeShared(); process.exit(signal === 'SIGINT' ? 130 : 143); });
    } catch { /* 平台不支持该信号 */ }
  }
}

async function launchShared() {
  const exe = browserExecutable();
  const profile = createBrowserProfileDir();
  const args = [
    '--headless', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--disable-extensions', '--disable-sync', '--disable-component-update', '--disable-breakpad', '--disable-crash-reporter',
    '--disable-gpu', '--window-size=900,700', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
    // Windows Edge 兼容层重启会让受管 PID 提前退出，并留下无法回收的浏览器。
    ...(process.platform === 'win32' && path.basename(exe).toLowerCase() === 'msedge.exe' ? ['--edge-skip-compat-layer-relaunch'] : []),
    ...(process.platform !== 'win32' ? ['--password-store=basic', '--use-mock-keychain'] : []),
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : []),
    'about:blank',
  ];
  let proc;
  try {
    proc = spawn(exe, args, { cwd: profile, stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
  } catch (error) {
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
    throw error;
  }
  // 共享浏览器不得拖住测试进程退出；退出时由 'exit' 钩子同步清理。
  proc.unref();
  const entry = { proc, profile, executable: exe };
  shared = entry;
  installExitHooks();
  let spawnError;
  proc.once('error', error => { spawnError = error; });
  try {
    const browserUrl = await until(() => {
      if (spawnError) throw spawnError;
      if (!alive(proc)) throw Error('无头浏览器提前退出，退出码 ' + proc.exitCode);
      const file = path.join(profile, 'DevToolsActivePort');
      if (!fs.existsSync(file)) return false;
      const [port, wsPath] = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      return Number(port) && wsPath ? { port: Number(port), url: `ws://127.0.0.1:${Number(port)}${wsPath}` } : false;
    }, '无头浏览器调试端口');
    entry.port = browserUrl.port;
    entry.browserWs = browserUrl.url;
    return entry;
  } catch (error) {
    if (shared === entry) disposeShared();
    else {
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
    }
    throw error;
  }
}

export async function startSharedEdge() {
  const pending = launching;
  if (pending) {
    const entry = await pending.catch(() => null);
    if (entry && shared === entry && alive(entry.proc)) return entry;
    // 共享实例启动失败或意外退出：丢弃并自动重建。
    if (launching === pending) {
      if (entry && shared === entry) disposeShared();
      launching = undefined;
    }
  }
  const next = launchShared().catch((err) => {
    if (launching === next) launching = undefined;
    throw err;
  });
  launching = next;
  return next;
}

export const stopSharedEdge = disposeShared;
// Test-only introspection of the shared-instance bookkeeping (no handles leaked).
export const sharedEdgeState = () => ({ shared: Boolean(shared), launching: Boolean(launching) });

async function sharedBrowser() {
  if (process.env.AGENT_TOWER_SHARED_EDGE_WS && Number(process.env.AGENT_TOWER_SHARED_EDGE_PORT)) {
    return { port: Number(process.env.AGENT_TOWER_SHARED_EDGE_PORT), browserWs: process.env.AGENT_TOWER_SHARED_EDGE_WS, inherited: true };
  }
  return startSharedEdge();
}

async function connectCdp(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  let id = 0;
  const requests = new Map();
  socket.addEventListener('message', e => {
    const response = JSON.parse(e.data);
    requests.get(response.id)?.(response);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(Error('CDP socket closed: ' + method)); return; }
    const key = ++id;
    const timeout = setTimeout(() => { requests.delete(key); reject(Error('CDP timeout: ' + method)); }, 10000);
    requests.set(key, reply => {
      clearTimeout(timeout);
      requests.delete(key);
      if (reply.error) reject(Error(reply.error.message)); else resolve(reply.result);
    });
    socket.send(JSON.stringify({ id: key, method, params }));
  });
  const close = () => {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
  };
  return { send, close };
}

// Use the installed Edge and Node's built-in CDP WebSocket, with no browser download.
// `dir` 保留为调用方签名兼容；共享 profile 统一建在 runsRoot() 下。
export async function withEdge(_dir, url, exercise) {
  let { port, browserWs, inherited } = await sharedBrowser();
  let browser;
  try {
    browser = await connectCdp(browserWs);
  } catch (err) {
    if (!inherited) throw err;
    delete process.env.AGENT_TOWER_SHARED_EDGE_WS;
    ({ port, browserWs } = await startSharedEdge());
    browser = await connectCdp(browserWs);
  }
  let browserContextId;
  let targetId;
  let page;
  try {
    ({ browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true }));
    ({ targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId, width: 900, height: 700 }));
    page = await connectCdp(`ws://127.0.0.1:${port}/devtools/page/${targetId}`);
    // The layout fixture uses local assets; a remote font must not hold iframe.onload open.
    await page.send('Network.enable');
    await page.send('Network.setBlockedURLs', { urls: ['*://fonts.googleapis.com/*', '*://fonts.gstatic.com/*'] });
    await page.send('Page.navigate', { url });
    const evaluate = async expression => {
      const reply = await page.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
      return reply.result.value;
    };
    await exercise(evaluate, page.send);
  } finally {
    page?.close();
    // 只关闭本次页面与上下文，绝不 Browser.close 共享浏览器。
    if (targetId) await browser.send('Target.closeTarget', { targetId }).catch(() => {});
    if (browserContextId) await browser.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    browser.close();
  }
}
