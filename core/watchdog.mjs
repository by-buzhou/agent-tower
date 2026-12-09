import { classifyEngineError } from './engines/proc-utils.mjs';

const activity = new Set([
  'assistant_delta', 'message_delta', 'reasoning_delta', 'tool_call', 'tool_result',
  'command_output_delta', 'command_execution', 'file_change', 'todo_list', 'session_bound', 'usage_update', 'usage_updated',
  'heartbeat', 'background_work',
]);
const toolStartStatuses = new Set(['in_progress', 'inprogress', 'running', 'pending', 'started']);
const toolEndStatuses = new Set([
  'completed', 'failed', 'error', 'errored', 'rejected', 'declined', 'cancelled', 'canceled', 'aborted', 'resolved', 'succeeded', 'success', 'done',
]);
const toolEvents = new Set(['tool_call', 'tool_result', 'command_execution', 'command_output_delta', 'file_change']);
const usageCounters = {
  inputTokens: 'inputTokens', outputTokens: 'outputTokens', totalTokens: 'totalTokens',
  cachedTokens: 'cachedTokens', cachedInputTokens: 'cachedTokens',
  reasoningTokens: 'reasoningTokens', reasoningOutputTokens: 'reasoningTokens', contextUsed: 'contextUsed',
};
const waiting = phase => phase === 'waiting_approval' || phase === 'waiting_input';
const normalize = (value, foldWhitespace = true) => {
  if (typeof value === 'string') return foldWhitespace ? value.trim().replace(/\s+/g, ' ') : value;
  if (Array.isArray(value)) return value.map(item => normalize(item, foldWhitespace));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key], foldWhitespace)]));
  }
  return value;
};

export function toolMayHaveSideEffects(event, name, kind) {
  const readOnly = event.readOnly === true || /^(read|search|inspect|list|view|glob|grep)$/i.test(kind) ||
    /^(read|search|list|view|glob|grep)(?:[_ -](?:file|files|directory|dir|text|code|resources|resource|web|url))?$/i.test(name);
  return Boolean(event.diff || ['file_change', 'command_execution', 'command_output_delta'].includes(event.type) ||
    /edit|write|patch|delete|move|execute|command|shell|terminal|notebook/i.test(kind + ' ' + name) ||
    (!readOnly && (event.type === 'tool_call' || event.type === 'tool_result')));
}

const longEffort = new Set(['xhigh', 'max']);
const ADVISOR_MIN_HARD_MS = 1_200_000;

export function createWatchdog(options = {}) {
  const {
    now = Date.now, softStallMs = 300_000, hardStallMs = 900_000,
    // A long-running tool (build, test suite, install) is not model silence: widen the window while one is in flight.
    toolSoftStallMs = 360_000, toolHardStallMs = 1_800_000,
    // Pure reasoning shares the base window on every engine; an explicit wider reasoning window still applies to wideReasoningProviders.
    reasoningSoftStallMs, reasoningHardStallMs, wideReasoningProviders = ['claude-code'],
    maxDurationMs = 5_400_000, advisorMaxDurationMs = 3_600_000,
    hardCeilingMs, activeProgressGraceMs = 300_000, postBudgetGraceMs = activeProgressGraceMs,
    ceilingWarningLeadMs = 600_000, maxAlternatingCycles = 6,
    maxTransientRetries = 2, baseRetryDelayMs = 1500, maxIdenticalFailures = 3,
    pollIntervalMs = Math.max(1, Math.min(1000, softStallMs || 1, hardStallMs || 1)),
    onSignal = () => {}, onStallRecovered = () => {},
  } = options;
  const explicitHard = options.hardStallMs != null;
  const runs = new Map();
  let timer;

  function signal(state, kind, detail) {
    if (kind === 'stall_terminated' || kind === 'doom_loop') state.terminated = true;
    onSignal(state, { kind, detail });
  }

  const hasPendingWork = state => state.inFlightTools.size > 0 || state.backgroundWorkCount > 0 || state.waitingOnWakeup;

  function baseLimits(state) {
    if (hasPendingWork(state)) {
      return { soft: Math.max(softStallMs, toolSoftStallMs), hard: Math.max(hardStallMs, toolHardStallMs), tools: true };
    }
    if ((reasoningSoftStallMs != null || reasoningHardStallMs != null) && wideReasoningProviders.includes(state.provider)) {
      return { soft: Math.max(softStallMs, reasoningSoftStallMs ?? softStallMs),
        hard: Math.max(hardStallMs, reasoningHardStallMs ?? hardStallMs), tools: false };
    }
    return { soft: softStallMs, hard: hardStallMs, tools: false };
  }

  function limitsFor(state) {
    const limits = baseLimits(state);
    let hard = limits.hard;
    // Slow-thinking efforts legitimately stay silent longer; read-only advisors get a 20m floor unless tests/callers shrink it.
    if (longEffort.has(state.effort)) hard = Math.round(hard * 1.6);
    if (state.role === 'advisor' && !explicitHard) hard = Math.max(hard, ADVISOR_MIN_HARD_MS);
    return hard === limits.hard ? limits : { ...limits, hard };
  }

  const activeElapsed = (state, at) => Math.max(0, (state.waitStartedAt ?? at) - state.startedAt - state.waitedMs);

  const stopDetails = {
    hard_ceiling: state => '外部子任务已达到单轮最终时长上限（' + Math.round(state.hardCeilingMs / 60_000) + ' 分钟），强制终止本轮。',
    budget_grace: () => '外部子任务已超过单轮预算时长，且近期无实质进展，正在终止本轮。',
    tool_hard_stall: () => '外部子任务的工具调用持续无响应，已超过硬兜底时限并自动终止本轮。',
    idle_hard_stall: () => '外部子任务持续无响应，已自动终止本轮。',
  };

  function nextStop(state, at, limits = limitsFor(state)) {
    const duration = activeElapsed(state, at);
    const idle = at - state.lastProgressAt;
    const untilCeiling = state.hardCeilingMs - duration;
    if (state.phase === 'retry_backoff') return ['hard_ceiling', untilCeiling];
    const untilWarning = state.budgetWarnedAt === null ? Math.max(0, state.budgetMs - duration) : 0;
    const untilGrace = Math.max(0, (state.budgetWarnedAt ?? at + untilWarning) + postBudgetGraceMs - at);
    const untilBudgetStop = limits.tools ? Infinity : Math.max(untilGrace, activeProgressGraceMs - idle);
    let untilStall = limits.hard + state.silenceExtensionMs - idle;
    // Once the idle deadline intersects the budget warning, honor its full visible grace.
    if (state.budgetWarned || duration >= state.budgetMs || untilStall >= untilWarning) {
      untilStall = Math.max(untilStall, untilGrace);
    }
    if (untilCeiling <= 0 || (untilCeiling <= untilBudgetStop && untilCeiling <= untilStall)) return ['hard_ceiling', untilCeiling];
    if (untilBudgetStop <= untilStall || untilBudgetStop <= 0) return ['budget_grace', untilBudgetStop];
    return [limits.tools ? 'tool_hard_stall' : 'idle_hard_stall', untilStall];
  }

  function tick() {
    for (const state of runs.values()) {
      if (!state.managed || waiting(state.phase) || state.terminated) continue;
      const at = now();
      const duration = activeElapsed(state, at);
      const elapsed = at - state.lastProgressAt;
      const limits = limitsFor(state);
      if (duration < state.hardCeilingMs) {
        const crossedBudget = duration >= state.budgetMs && !state.budgetWarned;
        if (crossedBudget) {
          state.budgetWarned = true;
          state.budgetWarnedAt = at;
          signal(state, 'budget_warning', '外部子任务已达到单轮预算时长，进入宽限期。');
        }
        if (!state.ceilingWarned && state.ceilingLeadMs > 0 && state.hardCeilingMs - duration <= state.ceilingLeadMs) {
          state.ceilingWarned = true;
          signal(state, 'ceiling_warning', '外部子任务即将达到单轮最终时长上限。');
        }
        if (crossedBudget) continue;
      }
      if (state.phase !== 'retry_backoff' && duration < state.hardCeilingMs && elapsed >= limits.soft + state.silenceExtensionMs && !state.warned) {
        state.warned = true;
        signal(state, 'suspected_stall', limits.tools
          ? '外部子任务的工具调用已长时间未返回结果。'
          : '外部子任务已长时间未收到实质进展。');
      }
      const [rule, remaining] = nextStop(state, at, limits);
      if (remaining <= 0) {
        state.stopRule = rule;
        signal(state, 'stall_terminated', stopDetails[rule](state));
      }
    }
  }

  function start({ runId, threadId = '', provider = '', effort = '', role = '', startedAt = now(), transientRetryCount = 0, managed = true }) {
    const advisor = String(role || '') === 'advisor';
    const configuredBudget = advisor ? advisorMaxDurationMs : maxDurationMs;
    const explicitBudget = advisor ? options.advisorMaxDurationMs : options.maxDurationMs;
    const ceiling = hardCeilingMs ?? (explicitBudget != null ? Math.min(configuredBudget * 2, 10_800_000) : 10_800_000);
    const budgetMs = Math.min(configuredBudget, ceiling);
    const state = {
      runId, threadId, provider: String(provider || ''), effort: String(effort || '').toLowerCase(), role: String(role || ''),
      startedAt, lastProgressAt: startedAt, lastTransportAt: startedAt, phase: 'starting', managed,
      budgetMs, hardCeilingMs: ceiling,
      ceilingLeadMs: options.ceilingWarningLeadMs ?? Math.min(ceilingWarningLeadMs, Math.floor((ceiling - budgetMs || ceiling) / 2)),
      budgetWarned: false, budgetWarnedAt: null, ceilingWarned: false, budgetExtendedCount: 0,
      silenceExtensionMs: 0, waitedMs: 0, waitStartedAt: null, stopRule: null,
      usage: {}, completedTools: [],
      hasSideEffects: false, transientRetryCount, consecutiveFailureCount: 0,
      lastFailureFingerprint: '', items: new Map(), inFlightTools: new Set(), backgroundWorkCount: 0, waitingOnWakeup: false, warned: false, terminated: false,
    };
    runs.set(runId, state);
    if (!timer) {
      timer = setInterval(tick, pollIntervalMs);
      timer.unref?.();
    }
    return state;
  }

  function stop(runId) {
    const state = runs.get(runId);
    runs.delete(runId);
    if (!runs.size) {
      clearInterval(timer);
      timer = undefined;
    }
    return state;
  }

  function phase(runId, next, requestPending = false) {
    const state = runs.get(runId);
    if (!state) return;
    state.requestPending = requestPending;
    if (state.phase === next) return;
    // Time parked on an approval/input request does not count towards the absolute duration ceiling.
    if (waiting(next) && state.waitStartedAt == null) state.waitStartedAt = now();
    else if (!waiting(next) && state.waitStartedAt != null) {
      const pausedMs = Math.max(0, now() - state.waitStartedAt);
      state.waitedMs += pausedMs;
      if (state.budgetWarnedAt !== null) state.budgetWarnedAt += pausedMs;
      state.waitStartedAt = null;
    }
    state.phase = next;
    recordProgress(state, 'status_change');
  }

  function recordProgress(state, eventType) {
    state.lastProgressAt = now();
    state.silenceExtensionMs = 0;
    if (state.warned) {
      state.warned = false;
      try { onStallRecovered(state, { runId: state.runId, threadId: state.threadId, eventType }); } catch {}
    }
  }

  function usageProgress(state, event) {
    const usage = { ...event, ...event.usage };
    let reported = Number.isFinite(usage.contextLimit);
    let grew = false;
    for (const [field, counter] of Object.entries(usageCounters)) {
      const value = usage[field];
      if (!Number.isFinite(value)) continue;
      reported = true;
      if (value > (state.usage[counter] ?? 0)) {
        state.usage[counter] = value;
        grew = true;
      }
    }
    return grew || (!reported && event.usage == null);
  }

  function observe(runId, event) {
    const state = runs.get(runId);
    if (!state || !state.managed || state.terminated) return;
    state.lastTransportAt = now();
    const weakHeartbeat = event.type === 'heartbeat' && (event.transportOnly === true || event.subtype === 'keep_alive');
    const binding = event.type === 'session_bound';
    const usage = event.type === 'usage_update' || event.type === 'usage_updated';
    if (activity.has(event.type) && !weakHeartbeat && (!binding || state.phase === 'starting') && (!usage || usageProgress(state, event))) {
      if (state.phase === 'starting') state.phase = 'running';
      recordProgress(state, event.type);
    }
    trackInFlightTool(state, event);
    if (event.type === 'background_work') {
      state.backgroundWorkCount = Math.max(0, Number(event.activeCount) || 0);
      state.waitingOnWakeup = event.waitingOnWakeup === true;
    }
    if (event.type === 'status_change') {
      const next = event.phase || event.status;
      if (!state.requestPending && (waiting(next) || next === 'running' || next === 'starting')) phase(runId, next);
    }
    if (event.type === 'error') {
      state.error = classifyEngineError({ message: event.error || event.message, ...event });
      if (['quota_exhausted', 'rate_limit_transient'].includes(event.category) && state.error.category !== 'quota_exhausted') {
        state.error = { ...state.error, category: event.category, isRetryable: event.category === 'rate_limit_transient' };
      }
    }
    if (!toolEvents.has(event.type)) return;
    const id = event.toolCallId || event.itemId || event.id;
    const previous = state.items.get(id);
    const name = event.toolName || event.name || previous?.name || event.title || event.type;
    const kind = event.kind && event.kind !== 'other' ? event.kind : previous?.kind || '';
    const input = event.changes?.length ? event.changes : event.rawInput ?? event.input ?? previous?.input;
    if (toolMayHaveSideEffects(event, name, kind)) state.hasSideEffects = true;
    if (!id || previous?.done) return;
    const seen = { name, kind, input, done: false };
    state.items.set(id, seen);
    if (event.outputDelta !== undefined && !event.status && event.exitCode == null) return;
    const status = String(event.status || '').toLowerCase();
    const failed = ['failed', 'error', 'errored', 'rejected'].includes(status) ||
      (event.exitCode != null && Number(event.exitCode) !== 0) || event.isError === true;
    const completed = failed || toolEndStatuses.has(status) || (event.exitCode != null && event.outputDelta === undefined) ||
      (event.type === 'tool_result' && (!status || status === 'resolved'));
    if (!completed) return;
    seen.done = true;
    const error = event.error ?? event.rawOutput ?? event.output ?? event.exitCode ?? status;
    const head = failed ? (typeof error === 'string' ? error.trim().split(/\r?\n/, 1)[0] : JSON.stringify(normalize(error))) : '';
    const outcome = failed ? normalize(head).slice(0, 300) : 'ok';
    if (maxAlternatingCycles >= 4) {
      const tail = state.completedTools;
      tail.push(JSON.stringify([name, normalize(input, false), outcome]));
      if (tail.length > maxAlternatingCycles) tail.shift();
      if (tail.length === maxAlternatingCycles && tail[0] !== tail[1] && tail.every((value, index) => value === tail[index % 2])) {
        signal(state, 'doom_loop', '检测到工具调用交替重复死循环，已自动熔断止损');
        return;
      }
    }
    if (!failed) {
      state.lastFailureFingerprint = '';
      state.consecutiveFailureCount = 0;
      return;
    }
    const fingerprint = JSON.stringify([normalize(name), normalize(input), outcome]);
    state.consecutiveFailureCount = fingerprint === state.lastFailureFingerprint ? state.consecutiveFailureCount + 1 : 1;
    state.lastFailureFingerprint = fingerprint;
    if (state.consecutiveFailureCount >= maxIdenticalFailures) {
      signal(state, 'doom_loop', '检测到连续 ' + maxIdenticalFailures + ' 次相同工具调用失败死循环，已自动熔断止损');
    }
  }

  function trackInFlightTool(state, event) {
    if (!toolEvents.has(event.type)) return;
    const id = event.toolCallId || event.itemId || event.id;
    if (!id) return;
    const status = String(event.status || '').toLowerCase();
    if (event.type === 'tool_result' || toolEndStatuses.has(status) || event.isError === true ||
        (event.exitCode != null && event.outputDelta === undefined)) state.inFlightTools.delete(id);
    else if ((event.type === 'tool_call' || event.type === 'command_execution') &&
      !state.items.get(id)?.done && (toolStartStatuses.has(status) || !status)) state.inFlightTools.add(id);
  }

  function extendBudget(runId, addMs = 900_000) {
    const state = runs.get(runId);
    const snapshot = () => ({ budgetMs: state?.budgetMs ?? null, hardCeilingMs: state?.hardCeilingMs ?? null,
      extendedCount: state?.budgetExtendedCount ?? 0 });
    const reject = reason => ({ ok: false, reason, ...snapshot(), clearedStall: false });
    if (!state?.managed || state.terminated) return reject('no_active_run');
    const at = now();
    if (state.budgetMs >= state.hardCeilingMs || activeElapsed(state, at) >= state.hardCeilingMs) return reject('at_hard_ceiling');
    if (!Number.isFinite(addMs)) return reject('invalid_extension');
    const granted = Math.min(Math.max(60_000, Math.min(3_600_000, Math.trunc(addMs))), state.hardCeilingMs - state.budgetMs);
    const clearedStall = state.warned;
    if (clearedStall || state.silenceExtensionMs > 0) state.silenceExtensionMs += granted;
    state.budgetMs += granted;
    state.budgetWarned = false;
    state.budgetWarnedAt = null;
    state.budgetExtendedCount += 1;
    state.warned = false;
    return { ok: true, ...snapshot(), clearedStall };
  }

  function retryDelay(state, failure, canDispatch) {
    if (!state?.managed || state.terminated || state.hasSideEffects || !canDispatch ||
        failure.category !== 'rate_limit_transient' || state.transientRetryCount >= maxTransientRetries) return null;
    return Math.min(2 ** 31 - 1, failure.retryAfterMs ?? baseRetryDelayMs * 2 ** state.transientRetryCount);
  }

  const inspect = runId => {
    const state = runs.get(runId);
    if (!state) return state;
    const limits = limitsFor(state);
    const at = now();
    const [stopRule, remaining] = state.terminated ? [state.stopRule, 0]
      : state.managed && !waiting(state.phase) ? nextStop(state, at, limits) : [null, null];
    const autoStopInSeconds = remaining === null ? null : Math.max(0, Math.ceil(remaining / 1000));
    return { warned: state.warned, terminated: state.terminated, phase: state.phase,
      inFlightTools: [...state.inFlightTools], backgroundWorkCount: state.backgroundWorkCount,
      waitingOnWakeup: state.waitingOnWakeup, limits,
      lastEventAt: state.lastProgressAt, lastTransportAt: state.lastTransportAt, startedAt: state.startedAt,
      budgetMs: state.budgetMs, maxDurationMs: state.budgetMs, hardCeilingMs: state.hardCeilingMs,
      atHardCeiling: state.budgetMs >= state.hardCeilingMs || activeElapsed(state, at) >= state.hardCeilingMs,
      budgetWarned: state.budgetWarned, ceilingWarned: state.ceilingWarned, budgetExtendedCount: state.budgetExtendedCount,
      hasSideEffects: state.hasSideEffects, stopRule, autoStopInSeconds };
  };

  return { start, stop, phase, observe, retryDelay, inspect, extendBudget, close() {
    for (const id of runs.keys()) stop(id);
  } };
}
