import { spawn } from "node:child_process";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { forceKillProcessTree } from "../../core/engines/proc-utils.mjs";

// 同步文件操作和进程级 mock 在独立线程内运行，异常由 once 原样传回测试进程。
export async function runTestWorker(url, job, options = {}) {
  const worker = new Worker(new URL(url), { ...options, workerData: job });
  const [code] = await once(worker, "exit");
  if (code !== 0) throw Error(`${job} worker exited with code ${code}`);
}

export async function within(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

export function spawnSupervised(command, args, { timeoutMs, ...options }) {
  const processGroup = process.platform !== "win32";
  const proc = spawn(command, args, { ...options, detached: processGroup, windowsHide: true });
  let timeout = false, spawnError;
  let killing;
  const stop = () => killing ||= forceKillProcessTree(proc, { processGroup });
  const timer = setTimeout(() => { timeout = true; void stop(); }, timeoutMs);
  proc.once("error", error => { spawnError = error; });
  const closed = new Promise(resolve => proc.once("close", (code, signal) => {
    clearTimeout(timer);
    resolve({ code, signal, timeout, spawnError });
  }));
  return { proc, closed, async stop() { await stop(); return within(closed, 5000, "child cleanup"); } };
}
