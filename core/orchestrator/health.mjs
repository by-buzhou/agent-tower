import { projectPathKey } from "./helpers.mjs";

export function createHealthModule(ctx) {
  async function listHealthIncidents(params = {}) {
    const root = ctx.scopePolicy.policyRoot(params);
    const workspace = !root && params.workspace ? await ctx.queries.resolveRepoRootCached(params.workspace) : undefined;
    return { ok: true, incidents: ctx.db.listHealthIncidents({ rootConversationId: root || undefined,
      workspace, includeResolved: params.includeResolved }) };
  }

  async function dismissHealthIncident(params = {}) {
    const root = ctx.scopePolicy.policyRoot(params);
    const workspace = !root && params.workspace ? await ctx.queries.resolveRepoRootCached(params.workspace) : undefined;
    if (params.action === "extend_budget") return extendBudget(params, root, workspace);
    const candidates = params.dismissAll
      ? ctx.db.listHealthIncidents({ rootConversationId: root || undefined, workspace })
      : [ctx.db.getHealthIncident(params.incidentId)].filter(Boolean);
    const dismissedCount = ctx.db.dismissHealthIncident({ incidentId: params.incidentId, rootConversationId: root || undefined,
      workspace, dismissAll: params.dismissAll });
    const dismissed = candidates.filter(c => c.status === "open" && ctx.db.getHealthIncident(c.id)?.status === "resolved");
    const dismissedIds = dismissed.map(c => c.id);
    // Keep the member badge in sync with the banner: clear the thread's soft health state tied to the dismissed alert.
    for (const incident of dismissed) {
      const thread = incident.threadId && ctx.db.getThread(incident.threadId, { includeQueue: false });
      const health = thread?.meta?.health;
      if (!health || !(health.incidentId === incident.id || (!health.incidentId && health.runId === incident.runId &&
        health.state === "suspected_stall" && incident.kind === "suspected_stall"))) continue;
      const updated = ctx.db.upsertThread({ id: thread.id, meta: { health: { state: "healthy", runId: health.runId || incident.runId,
        dismissedIncidentId: incident.id, updatedAt: Date.now() } } });
      ctx.context.emitEvent({ type: "thread_updated", threadId: thread.id, workspace: updated.workspace || updated.cwd,
        healthCleared: true, thread: updated });
    }
    const { incidents } = await listHealthIncidents({ conversationId: root, workspace });
    ctx.context.emitEvent({ type: "health_incident", rootConversationId: root, workspace, dismissedCount, dismissedIds, incidents });
    return { ok: true, dismissedCount, dismissedIds, incidents };
  }

  function extendBudget(params, root, workspace) {
    const incident = params.incidentId ? ctx.db.getHealthIncident(params.incidentId) : null;
    const requestedRun = params.runId || incident?.runId;
    const threadId = params.threadId || incident?.threadId || ctx.activeRuns.get(requestedRun)?.threadId;
    const thread = threadId && ctx.db.getThread(threadId, { includeQueue: false });
    const threadRoot = thread ? ctx.scopePolicy.threadPolicyRoot(thread) : "";
    const listing = () => {
      if (params.conversationId && !root) return [];
      const rootConversationId = root || threadRoot || undefined;
      return rootConversationId || workspace ? ctx.db.listHealthIncidents({ rootConversationId, workspace }) : [];
    };
    const failure = (reason, error) => ({ ok: false, extended: false, reason, error, incidents: listing() });
    const runId = thread && ctx.activeRunByThread.get(thread.id);
    const entry = ctx.activeRuns.get(runId);
    const workspaceKey = projectPathKey(workspace);
    if (!runId || !entry || entry.cancelRequested || entry.watchdogFailure || entry.steeringRestartPending || entry.handle?.passiveHost ||
        thread.isNativeHost || thread.activeRunId !== runId || (requestedRun && requestedRun !== runId) ||
        (params.incidentId && (incident?.status !== "open" || incident.threadId !== thread.id || incident.runId !== runId)) ||
        (params.conversationId && !root) || (root && threadRoot.toLowerCase() !== root.toLowerCase()) ||
        (workspaceKey && ![thread.workspace, thread.cwd, thread.projectRoot, thread.meta?.projectRoot]
          .some(path => projectPathKey(path) === workspaceKey))) {
      return failure("no_active_run", "当前作用域内没有可续期的活动回合");
    }

    const extension = ctx.watchdog.extendBudget(runId, params.extendMs);
    if (!extension.ok) {
      const errors = { at_hard_ceiling: "本轮预算已达到最终时长上限", invalid_extension: "续期时长必须为有限数值",
        no_active_run: "当前回合已结束或未受看门狗管理" };
      return failure(extension.reason, errors[extension.reason]);
    }
    const resolved = resolveSoftStallIncidents(thread, runId, true, false, "extend_budget");
    const health = thread.meta?.health;
    const updated = health?.state === "suspected_stall" && health.runId === runId
      ? ctx.db.upsertThread({ id: thread.id, meta: { health: { state: "healthy", runId, updatedAt: Date.now() } } })
      : thread;
    const withPulse = { ...updated, livePulse: ctx.queries.threadLivePulse(updated) };
    for (const alert of resolved) {
      ctx.context.emitEvent({ type: "health_incident_resolved", rootConversationId: alert.rootConversationId,
        threadId: thread.id, runId, workspace: thread.workspace, incidentId: alert.id, incident: alert, thread: withPulse });
    }
    ctx.context.emitEvent({ type: "thread_updated", threadId: thread.id, runId, workspace: updated.workspace || updated.cwd,
      healthCleared: updated !== thread, thread: withPulse });
    return { ok: true, extended: true, runId, threadId: thread.id, budgetMs: extension.budgetMs, hardCeilingMs: extension.hardCeilingMs,
      extendedCount: extension.extendedCount, dismissedCount: resolved.length, dismissedIds: resolved.map(alert => alert.id), incidents: listing() };
  }

  function resolveSoftStallIncidents(thread, runId, includeBudget = false, includeCeiling = includeBudget, actionTaken = "auto_resolved") {
    const resolved = [];
    for (const incident of ctx.db.listHealthIncidents({ rootConversationId: ctx.scopePolicy.threadPolicyRoot(thread) })) {
      if (incident.threadId !== thread.id ||
          !(incident.kind === "suspected_stall" || (includeBudget && incident.kind === "budget_warning") ||
            (includeCeiling && incident.kind === "ceiling_warning"))) continue;
      if (runId && incident.runId !== runId) continue;
      resolved.push(ctx.db.upsertHealthIncident({ id: incident.id, status: "resolved", actionTaken }));
    }
    return resolved;
  }

  function publishHealth(thread, runId, { kind, detail, retryAttempt = 0, budgetExtendedCount = 0 }, notify = false) {
    const rootConversationId = ctx.scopePolicy.threadPolicyRoot(thread);
    const retry = kind === 'transient_retry';
    const stall = kind === 'suspected_stall';
    const budget = kind === 'budget_warning';
    const ceiling = kind === 'ceiling_warning';
    const warning = stall || budget || ceiling;
    const baseId = retry ? `health_${runId}_${kind}_${retryAttempt}` : `health_${runId}_${kind}`;
    const entry = stall && ctx.activeRuns.get(runId);
    const episode = entry ? (entry.stallEpisodes = (entry.stallEpisodes || 0) + 1) : budget ? budgetExtendedCount + 1 : 1;
    // A second stall in the same run is not the dismissed incident from the first episode.
    const id = episode > 1 ? `${baseId}_${episode}` : baseId;
    const titles = {
      transient_retry: '瞬时故障，已安排重试', suspected_stall: '外部子任务疑似卡住',
      budget_warning: '外部子任务已达到单轮预算时长',
      ceiling_warning: '外部子任务临近最终时长上限',
      stall_terminated: '外部子任务无响应，已终止', doom_loop: '工具调用死循环已熔断',
      quota_exhausted: '外部引擎额度已耗尽', fatal_error: '外部子任务失败',
    };
    const previous = ctx.db.getHealthIncident(id);
    // A soft stall that recovered may stall again within the same run: reopen it instead of staying silent.
    if (previous && !(stall && previous.status === 'resolved')) return;
    const shouldWake = notify && rootConversationId && !ctx.flags.shuttingDown;
    const incident = ctx.db.upsertHealthIncident({
      id, rootConversationId, threadId: thread.id, runId, kind, title: titles[kind], detail,
      severity: retry ? 'info' : warning ? 'warning' : 'error', status: retry ? 'resolved' : 'open',
      actionTaken: retry ? 'auto_retry_scheduled' : warning ? 'warning_only' :
        ['stall_terminated', 'doom_loop'].includes(kind) ? 'run_cancelled' : 'none',
      retryAttempt, notifiedAt: shouldWake ? Date.now() : null, ...(previous ? { resolvedAt: null } : {}),
    });
    const updatedThread = budget || ceiling ? thread : ctx.db.upsertThread({ id: thread.id,
      meta: { health: { state: kind, runId, incidentId: id, retryAttempt, updatedAt: incident.updatedAt } },
    });
    ctx.context.emitEvent({ type: 'health_incident', rootConversationId, threadId: thread.id, runId,
      workspace: thread.workspace, incident, thread: warning ? { ...updatedThread, livePulse: ctx.queries.threadLivePulse(updatedThread) } : updatedThread });
    if (shouldWake) {
      const message = `【AgentTower】${titles[kind]}。线程：${thread.title}。${detail.slice(0, 240)}`;
      void Promise.resolve().then(() => (0, ctx.hostWakeSender)({ conversationId: rootConversationId, message,
        agentApiExe: ctx.hostContext.agentApiExe, projectId: ctx.hostContext.projectId,
        lsAddress: ctx.hostContext.lsAddress, csrfToken: ctx.hostContext.csrfToken,
      })).then(result => { if (result?.ok === false) (0, ctx.log)('Host wake delivery failed'); })
        .catch(() => (0, ctx.log)('Host wake delivery failed'));
    }
  }

  function handleWatchdogSignal(state, signal) {
    const entry = ctx.activeRuns.get(state.runId);
    if (!entry || entry.cancelRequested || entry.handle?.passiveHost || ctx.flags.shuttingDown) return;
    if (['suspected_stall', 'budget_warning', 'ceiling_warning'].includes(signal.kind)) {
      const thread = ctx.db.getThread(entry.threadId, { includeQueue: false });
      if (thread) publishHealth(thread, state.runId, { ...signal, budgetExtendedCount: state.budgetExtendedCount }, signal.kind !== 'suspected_stall');
      return;
    }
    entry.watchdogFailure = signal;
    // Defer until synchronous driver callbacks have returned the process handle.
    entry.watchdogTermination = Promise.resolve().then(async () => {
      if (ctx.activeRuns.get(state.runId) !== entry || entry.handle?.passiveHost) return;
      const handle = entry.handle;
      const cancel = typeof handle?.cancel === 'function';
      const closed = cancel && await stopWithin(handle, 'cancel', ctx.watchdogOptions?.gracefulCancelMs ?? 8000);
      if (!closed && typeof handle?.forceKill === 'function') {
        await stopWithin(handle, 'forceKill', ctx.watchdogOptions?.killTimeoutMs ?? 5000);
      }
      entry.finishWatchdogKill();
    });
  }

  function stopWithin(handle, method, timeoutMs) {
    const stopping = Promise.resolve().then(() => handle[method]());
    void stopping.catch(() => {});
    return new Promise(resolve => {
      const deadline = setTimeout(() => resolve(false), timeoutMs);
      const finish = closed => {
        clearTimeout(deadline);
        resolve(closed);
      };
      Promise.resolve(handle.closed ?? stopping).then(() => finish(true), () => finish(false));
    });
  }

  // Watchdog automatic recovery: a warned run produced real activity again, so close its soft alert.
  function handleStallRecovered(state) {
    const entry = ctx.activeRuns.get(state.runId);
    if (!entry || entry.cancelRequested || entry.handle?.passiveHost || ctx.flags.shuttingDown || ctx.flags.dbClosed) return;
    const thread = ctx.db.getThread(entry.threadId, { includeQueue: false });
    if (!thread) return;
    const resolved = resolveSoftStallIncidents(thread, state.runId);
    const recovered = ctx.db.upsertThread({ id: thread.id, meta: { health: { state: "healthy", runId: state.runId, updatedAt: Date.now() } } });
    const updated = { ...recovered, livePulse: ctx.queries.threadLivePulse(recovered) };
    for (const incident of resolved) {
      ctx.context.emitEvent({ type: "health_incident_resolved", rootConversationId: incident.rootConversationId || ctx.scopePolicy.threadPolicyRoot(thread),
        threadId: thread.id, runId: state.runId, workspace: thread.workspace, incidentId: incident.id, incident, thread: updated });
    }
    ctx.context.emitEvent({ type: "thread_updated", threadId: thread.id, workspace: updated.workspace || updated.cwd, healthRecovered: true, thread: updated });
  }

  return {
    dismissHealthIncident,
    handleStallRecovered,
    handleWatchdogSignal,
    listHealthIncidents,
    publishHealth,
    resolveSoftStallIncidents,
  };
}
