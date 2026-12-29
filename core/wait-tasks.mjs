import path from "node:path";
import { fileURLToPath } from "node:url";
import { daemonRpc, openDaemonStream, resolveSharedDataDir } from "./daemon-client.mjs";
import { isMainModule } from "./storage-paths.mjs";

export const BATCH_REPORT_BUDGET = 12000;
export const DEFAULT_WAIT_TIMEOUT_MS = 3600000;
export const DEFAULT_WAIT_POLL_MS = 15000;
export const TASK_ID_PATTERN = /^[A-Za-z0-9_.:][A-Za-z0-9_.:-]*$/;

const MIN_TIMEOUT_MS = 200;
const MAX_TIMEOUT_MS = 14400000;
const MIN_POLL_MS = 100;
const MAX_POLL_MS = 60000;
const SETTLED_STATUSES = new Set(["completed", "failed", "interrupted"]);
const RELEVANT_SSE_TYPES = new Set([
  "thread_updated", "thread_created", "run_completed", "run_updated", "run_started",
  "approval_requested", "runtime_request", "health_incident", "board_updated", "queue_updated", "turn_item",
]);
const STREAM_BACKOFF_MS = [1000, 2000, 5000];
const DEFAULT_SCRIPT_PATH = fileURLToPath(new URL("./wait-tasks.mjs", import.meta.url));

function clampNumber(value, fallback, min, max, label) {
  if (value === undefined || value === null || value === "") return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw Object.assign(new Error(`${label} 必须是有限数字`), { code: "INVALID_WAIT_ARGS" });
  }
  return Math.min(max, Math.max(min, Math.round(num)));
}

function invalidArgs(message) {
  return Object.assign(new Error(message), { code: "INVALID_WAIT_ARGS" });
}

export function parseWaitArgs(argv = []) {
  const args = Array.isArray(argv) ? argv.map(item => String(item)) : [];
  let timeoutMs;
  let pollMs;
  let dataDir;
  let any = false;
  let ignoreWarnings = false;
  const rawIds = [];

  const takeValue = (index, inlineValue, flag) => {
    const value = inlineValue ?? args[index + 1];
    if (!value?.trim() || (inlineValue === undefined && value.startsWith("--"))) throw invalidArgs(`${flag} 缺少参数值`);
    return { value, next: inlineValue === undefined ? index + 1 : index };
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--any") { any = true; continue; }
    if (arg === "--ignore-warnings") { ignoreWarnings = true; continue; }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      const inlineValue = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (flag === "--timeout-ms") {
        const { value, next } = takeValue(i, inlineValue, flag);
        timeoutMs = value;
        i = next;
      } else if (flag === "--poll-ms") {
        const { value, next } = takeValue(i, inlineValue, flag);
        pollMs = value;
        i = next;
      } else if (flag === "--data-dir") {
        const { value, next } = takeValue(i, inlineValue, flag);
        dataDir = path.resolve(value);
        i = next;
      } else {
        throw invalidArgs(`未知参数: ${flag}`);
      }
      continue;
    }
    if (arg.startsWith("-")) throw invalidArgs(`未知参数: ${arg}`);
    if (!arg.trim()) throw invalidArgs("taskId 不能为空");
    if (!TASK_ID_PATTERN.test(arg)) throw invalidArgs(`非法 taskId: ${arg}`);
    rawIds.push(arg);
  }

  const taskIds = [...new Set(rawIds)];
  if (!taskIds.length) throw invalidArgs("至少提供一个非空 taskId");

  return {
    taskIds,
    timeoutMs: clampNumber(timeoutMs, DEFAULT_WAIT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, "--timeout-ms"),
    pollMs: clampNumber(pollMs, DEFAULT_WAIT_POLL_MS, MIN_POLL_MS, MAX_POLL_MS, "--poll-ms"),
    dataDir,
    any,
    ignoreWarnings,
  };
}

function quoteCommandPath(value) {
  const raw = String(value);
  if (process.platform === "win32") {
    const win = raw.replaceAll("\\", "/");
    // PowerShell expands $() even after a backslash in double quotes.
    if (/["$`“”„]/.test(win)) return "'" + win.replace(/['‘’‚]/g, "$&$&") + "'";
    return `"${win}"`;
  }
  return `"${raw.replace(/(["$`\\])/g, "\\$1")}"`;
}

function samePath(a, b) {
  if (!a || !b) return false;
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function buildWaitCommand(taskIds, { scriptPath, dataDir, timeoutMs, pollMs, any, ignoreWarnings } = {}) {
  const list = (Array.isArray(taskIds) ? taskIds : taskIds != null ? [taskIds] : [])
    .map(id => String(id ?? "").trim())
    .filter(id => TASK_ID_PATTERN.test(id));
  const ids = [...new Set(list)];
  if (!ids.length) return "";

  const parts = ["node", quoteCommandPath(scriptPath || DEFAULT_SCRIPT_PATH)];
  if (timeoutMs !== undefined && timeoutMs !== null && timeoutMs !== "") {
    parts.push("--timeout-ms", String(clampNumber(timeoutMs, DEFAULT_WAIT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, "timeoutMs")));
  }
  if (pollMs !== undefined && pollMs !== null && pollMs !== "") {
    parts.push("--poll-ms", String(clampNumber(pollMs, DEFAULT_WAIT_POLL_MS, MIN_POLL_MS, MAX_POLL_MS, "pollMs")));
  }
  if (any === true) parts.push("--any");
  if (ignoreWarnings === true) parts.push("--ignore-warnings");
  if (dataDir && String(dataDir).trim()) {
    // The host terminal need not inherit the daemon's AGENT_TOWER_DATA_DIR override.
    const sharedDir = resolveSharedDataDir({});
    if (!samePath(dataDir, sharedDir)) parts.push("--data-dir", quoteCommandPath(path.resolve(String(dataDir))));
  }
  parts.push(...ids);
  return parts.join(" ");
}

function isSettledStatus(st) {
  return Boolean(st) && (SETTLED_STATUSES.has(st.status) || st.workState === "result_available");
}

function isNotFoundError(err) {
  const code = String(err?.code || "");
  if (code === "NOT_FOUND" || code === "TASK_NOT_FOUND") return true;
  return /未找到任务或会话|任务或会话不存在|\btask\b.*not found/i.test(String(err?.message || ""));
}

function isTransportError(err) {
  if (!err) return false;
  const code = String(err?.code || "");
  if (["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ECONNABORTED", "EPIPE", "UND_ERR_SOCKET", "DAEMON_UPDATING"].includes(code)) return true;
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|timed out|fetch failed|unreachable|failed to start or connect to AgentTower Core Daemon/i.test(String(err?.message || ""));
}

export async function waitForTasks(options = {}) {
  const inputIds = Array.isArray(options.taskIds) ? options.taskIds : [];
  if (!inputIds.length || inputIds.some(id => typeof id !== "string" || !TASK_ID_PATTERN.test(id.trim()))) {
    throw invalidArgs("taskIds 必须为非空合法任务 ID 列表");
  }
  const ids = [...new Set(inputIds.map(id => id.trim()))];

  const timeoutMs = clampNumber(options.timeoutMs, DEFAULT_WAIT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, "timeoutMs");
  const pollMs = clampNumber(options.pollMs, DEFAULT_WAIT_POLL_MS, MIN_POLL_MS, MAX_POLL_MS, "pollMs");
  const debounceMs = Math.max(10, Number(options.debounceMs) || 150);
  const retryMs = Math.max(10, Number(options.retryMs) || 250);
  const maxDaemonFailures = Math.max(1, Number(options.maxDaemonFailures) || 5);
  const any = options.any === true;
  const ignoreWarnings = options.ignoreWarnings === true;
  const dataDir = options.dataDir ? path.resolve(String(options.dataDir)) : undefined;
  const rpcImpl = options.rpc || ((method, params, opts) => daemonRpc(method, params, opts));
  const openStreamImpl = options.openStream || (opts => openDaemonStream(opts));
  const externalSignal = options.signal;

  const controller = new AbortController();
  const states = new Map();
  const notFoundIds = new Set();
  const failures = new Map();
  let closed = false;
  let checkInFlight = false;
  let checkQueued = false;
  let streamGen = 0;
  let streamHandle = null;
  let streamBackoffIndex = 0;
  let timeoutTimer = null;
  let pollTimer = null;
  let debounceTimer = null;
  let debounceFirstAt = 0;
  let reconnectTimer = null;
  let retryTimer = null;
  let resolveDone;

  const donePromise = new Promise(resolve => { resolveDone = resolve; });

  function cleanup() {
    closed = true;
    clearInterval(pollTimer);
    for (const timer of [timeoutTimer, debounceTimer, reconnectTimer, retryTimer]) clearTimeout(timer);
    streamGen++;
    try { streamHandle?.close(); } catch {}
    streamHandle = null;
    controller.abort();
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }

  function onExternalAbort() {
    finish("aborted", { ok: false });
  }

  function compactEntry(id, st, share) {
    const entry = {
      taskId: id,
      status: st?.status ?? "unknown",
      workState: st?.workState ?? "",
    };
    if (st?.threadId) entry.threadId = st.threadId;
    if (st?.summary) entry.summary = st.summary;
    if (st?.error) entry.error = st.error;
    if (st?.pulse) entry.pulse = st.pulse;
    if (isSettledStatus(st) && typeof st.finalReport === "string") {
      const raw = st.finalReport;
      const clipped = raw.length > share;
      entry.finalReport = clipped ? raw.slice(0, share) : raw;
      if (clipped || st.finalReportTruncated) {
        entry.finalReportTruncated = true;
        entry.finalReportTotalLength = Number.isFinite(st.finalReportTotalLength) ? st.finalReportTotalLength : raw.length;
      }
      if (st.itemId) entry.itemId = st.itemId;
      if (clipped) entry.nextTextOffset = share;
      else if (st.nextTextOffset !== undefined) entry.nextTextOffset = st.nextTextOffset;
    }
    return entry;
  }

  async function fetchTask(id, includeReport) {
    const res = await rpcImpl("getTaskStatus", { taskId: id, wait: false, includeReport }, {
      dataDir,
      timeoutMs: 10000,
      signal: controller.signal,
    });
    if (res === null || res === undefined || (res && typeof res === "object" && (res.notFound === true || res.status === "not_found"))) {
      const err = new Error(`未找到任务或会话: ${id}`);
      err.code = "NOT_FOUND";
      throw err;
    }
    return res;
  }

  function finish(reason, { ok = true, extra } = {}) {
    if (closed) return;
    cleanup();
    const settledIds = ids.filter(id => isSettledStatus(states.get(id)));
    const share = Math.floor(BATCH_REPORT_BUDGET / Math.max(1, settledIds.length));
    resolveDone({
      ok, reason, taskIds: ids, settledTaskIds: settledIds, ...extra,
      tasks: ids.map(id => notFoundIds.has(id)
        ? { taskId: id, status: "not_found", workState: "" }
        : compactEntry(id, states.get(id), share)),
    });
  }

  function isAttention(st) {
    if (!st || isSettledStatus(st)) return false;
    if (st.status === "waiting_approval" || st.status === "waiting_input") return true;
    if (Array.isArray(st.pendingRequests) && st.pendingRequests.length > 0) return true;
    if (st.pulse?.watchdogState === "terminated") return true;
    if (!ignoreWarnings && (st.pulse?.budgetWarned === true || st.pulse?.ceilingWarned === true)) return true;
    return false;
  }

  function evaluateExit() {
    if (notFoundIds.size === ids.length) return finish("not_found", { ok: false });
    const active = ids.filter(id => !notFoundIds.has(id));
    const attentionTaskIds = active.filter(id => isAttention(states.get(id)));
    if (attentionTaskIds.length) return finish("attention_required", { extra: { attentionTaskIds } });
    const settled = active.filter(id => isSettledStatus(states.get(id)));
    if (settled.length && (any || settled.length === active.length)) finish("settled");
  }

  async function checkNow() {
    if (closed) return;
    if (checkInFlight) { checkQueued = true; return; }
    clearTimeout(retryTimer);
    retryTimer = null;
    checkInFlight = true;
    try {
      const targets = ids.filter(id => !notFoundIds.has(id) && !isSettledStatus(states.get(id)));
      const results = await Promise.all(targets.map(async id => {
        try {
          let st = await fetchTask(id, false);
          // Read once at settlement, before a reused thread can move on to another order.
          if (!closed && isSettledStatus(st)) st = await fetchTask(id, true);
          return { id, st };
        } catch (err) { return { id, err }; }
      }));
      if (closed) return;
      const failedTaskIds = [];
      for (const { id, st, err } of results) {
        if (err && isNotFoundError(err)) {
          failures.delete(id);
          notFoundIds.add(id);
          states.delete(id);
          continue;
        }
        if (err && isTransportError(err)) {
          failures.set(id, (failures.get(id) || 0) + 1);
          continue;
        }
        failures.delete(id);
        if (err || !st || typeof st !== "object" || (!st.status && !st.workState)) {
          failedTaskIds.push(id);
        } else {
          states.set(id, st);
        }
      }
      if (failedTaskIds.length) return finish("rpc_error", { ok: false, extra: { failedTaskIds } });
      evaluateExit();
      if (closed || !failures.size) return;
      const unreachable = ids.filter(id => failures.get(id) >= maxDaemonFailures);
      if (unreachable.length) return finish("daemon_unreachable", { ok: false, extra: { failedTaskIds: unreachable } });
      retryTimer = setTimeout(checkNow, retryMs);
    } finally {
      checkInFlight = false;
      if (checkQueued && !closed) {
        checkQueued = false;
        void checkNow();
      }
    }
  }

  function scheduleCheck(delayMs = debounceMs) {
    if (closed) return;
    if (!debounceTimer) debounceFirstAt = Date.now();
    else clearTimeout(debounceTimer);
    const elapsed = Date.now() - debounceFirstAt;
    const waitMs = Math.max(0, Math.min(delayMs, 500 - elapsed));
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void checkNow();
    }, waitMs);
  }

  function handleStreamData(evt) {
    if (!evt || typeof evt !== "object") return;
    // The connected frame precedes live events. Cover the gap since the last status read.
    if (evt.type === "connected") { scheduleCheck(); return; }
    streamBackoffIndex = 0;
    if (!RELEVANT_SSE_TYPES.has(evt.type)) return;
    if (evt.threadId && ids.every(id => {
      const threadId = states.get(id)?.threadId;
      return threadId && threadId !== evt.threadId;
    })) return;
    scheduleCheck();
  }

  function handleStreamError(gen) {
    if (closed || gen !== streamGen) return;
    streamGen++;
    try { streamHandle?.close(); } catch {}
    streamHandle = null;
    const delayMs = STREAM_BACKOFF_MS[streamBackoffIndex];
    streamBackoffIndex = Math.min(streamBackoffIndex + 1, STREAM_BACKOFF_MS.length - 1);
    reconnectTimer = setTimeout(connectStream, delayMs);
  }

  async function connectStream() {
    if (closed) return;
    const gen = ++streamGen;
    try {
      const handle = await openStreamImpl({
        dataDir,
        liveOnly: true,
        signal: controller.signal,
        onData: evt => { if (!closed && gen === streamGen) handleStreamData(evt); },
        onError: () => handleStreamError(gen),
      });
      if (closed || gen !== streamGen) {
        try { handle?.close(); } catch {}
        return;
      }
      streamHandle = handle;
    } catch {
      handleStreamError(gen);
    }
  }

  if (externalSignal?.aborted) {
    onExternalAbort();
    return donePromise;
  }
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  timeoutTimer = setTimeout(() => finish("timeout"), timeoutMs);
  pollTimer = setInterval(checkNow, pollMs);
  void connectStream();
  void checkNow();

  return donePromise;
}

async function runCli(argv) {
  let opts;
  try {
    opts = parseWaitArgs(argv);
  } catch (err) {
    process.stderr.write(JSON.stringify({ ok: false, code: err?.code || "INVALID_WAIT_ARGS", error: String(err?.message || err) }) + "\n");
    return 2;
  }

  const ac = new AbortController();
  const onSignal = () => ac.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const result = await waitForTasks({ ...opts, signal: ac.signal });
    const line = JSON.stringify(result) + "\n";
    const code = result.ok || result.reason === "not_found" ? 0 : 1;
    await new Promise(resolve => process.stdout.write(line, resolve));
    return code;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

if (isMainModule(import.meta.url)) {
  runCli(process.argv.slice(2))
    .then(code => { process.exit(code); })
    .catch(err => {
      process.stderr.write(JSON.stringify({ ok: false, code: err?.code || "WAIT_FAILED", error: String(err?.message || err) }) + "\n");
      process.exit(2);
    });
}
