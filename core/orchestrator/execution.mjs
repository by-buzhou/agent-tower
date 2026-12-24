import path from "node:path";
import { toolMayHaveSideEffects } from "../watchdog.mjs";
import { runGit } from "../worktree.mjs";
import { assertReadOnlySupport, curatorRestrictions, resolveRoleTarget } from "../catalog.mjs";
import { rootRejection, inside } from "../storage-paths.mjs";
import { classifyEngineError, safeEngineError } from "../engines/proc-utils.mjs";
import {
  ACTIVE_RUN_STATUSES,
  assertExternalDispatch,
  OWNER_STARTED_AT,
  foreignRunOwnerPid,
  normalizeDriverRuntimeRequest,
  projectPathKey,
  isIsolatedWorktreePath,
  makeId,
  summarizeOutput,
  shouldHideExternalSession,
} from "./helpers.mjs";

const MESSAGE_SEGMENT_BREAK_EVENTS = new Set(["tool_call", "command_execution", "file_change", "todo_list"]);
const TOOL_SIGNAL_MAX_CHARS = 4096;

function toolSignalEnd(text, start = 0) {
  const end = start + TOOL_SIGNAL_MAX_CHARS;
  if (end >= text.length) return text.length;
  return /[\uD800-\uDBFF]/.test(text[end - 1]) ? end - 1 : end;
}

function boundedToolSignalInput(input) {
  if (input === undefined || input === null) return input;
  let serialized;
  try {
    serialized = JSON.stringify(input);
    if (!serialized || Buffer.byteLength(serialized) <= TOOL_SIGNAL_MAX_CHARS) return input;
  } catch { serialized = JSON.stringify(String(input)); }
  // preview 嵌入第二层 JSON 时，原有的引号和反斜杠都会再次转义。
  const result = { inputTruncated: true, preview: "" };
  let remaining = TOOL_SIGNAL_MAX_CHARS - Buffer.byteLength(JSON.stringify(result));
  let end = 0;
  for (const char of serialized) {
    remaining -= char === '"' || char === '\\' ? 2 : Buffer.byteLength(char);
    if (remaining < 0) break;
    end += char.length;
  }
  result.preview = serialized.slice(0, end);
  return result;
}

function boundedToolSignalText(value) {
  if (value === undefined || value === null) return {};
  const text = typeof value === "string" ? value : String(value);
  return text.length > TOOL_SIGNAL_MAX_CHARS
    ? { value: text.slice(0, toolSignalEnd(text)), truncated: true }
    : { value: text };
}

function buildToolCallSignalFields(evt, storedOutput) {
  const diff = boundedToolSignalText(evt.diff);
  const common = {
    input: boundedToolSignalInput(evt.input ?? evt.rawInput),
    ...(diff.value !== undefined ? { diff: diff.value } : {}),
    ...(diff.truncated ? { diffTruncated: true } : {}),
    ...(evt.locations !== undefined ? { locations: evt.locations } : {}),
  };
  if (evt.outputDelta != null && String(evt.outputDelta)) return common;
  const out = boundedToolSignalText(storedOutput);
  return {
    ...common,
    ...(out.value !== undefined ? { output: out.value } : {}),
    ...(out.truncated ? { outputTruncated: true } : {}),
  };
}

export function createExecutionModule(ctx) {
  const builtInRunTurn = ctx.engineManager.runTurn;
  function launchTurn({ sessionPrompt, ...options }) {
    // The built-in manager forwards only `prompt`. Other launch adapters receive separate strings.
    if (ctx.engineManager.runTurn === builtInRunTurn) options.prompt = sessionPrompt;
    return ctx.engineManager.runTurn(options);
  }

  // A dead owner's in-memory pulse is gone. Reconstruct the checkpoint from its persisted turn items.
  function recoverCheckpoint(thread, run, stopReason, capturedAt) {
    const checkpoint = { capturedAt, stopReason, phase: "starting", lastCompletedTool: "", pendingTools: [],
      hasSideEffects: false, worktreePath: thread.worktreePath || "", branch: thread.branch || "", outputChars: 0, stepCount: 0 };
    let afterOrdinal = 0, lastActivityAt = 0, lastCompletedAt = 0;
    while (true) {
      const items = ctx.db.listTurnItems({ threadId: thread.id, runId: run.id, afterOrdinal, limit: 100 });
      for (const item of items) {
        if (item.type === "assistant_message" || item.type === "reasoning") {
          checkpoint.outputChars += item.text.length;
          if (item.updatedAt >= lastActivityAt) {
            lastActivityAt = item.updatedAt;
            checkpoint.phase = item.type === "reasoning" ? "reasoning" : "reporting";
          }
        } else if (["tool_call", "command_execution", "file_change", "dynamic_tool"].includes(item.type)) {
          const name = item.meta?.toolName || item.title || item.type;
          const label = (item.title || name).slice(0, 120);
          checkpoint.stepCount++;
          checkpoint.hasSideEffects ||= toolMayHaveSideEffects(item, name, item.meta?.kind || "");
          if (/^(pending|started|running|streaming|in_?progress|cancelled|canceled|aborted)$/i.test(item.status)) checkpoint.pendingTools.push(label);
          else if (item.updatedAt >= lastCompletedAt) {
            checkpoint.lastCompletedTool = label;
            lastCompletedAt = item.updatedAt;
          }
          if (item.updatedAt >= lastActivityAt) {
            lastActivityAt = item.updatedAt;
            checkpoint.phase = "reasoning";
          }
        }
      }
      if (items.length < 100) break;
      afterOrdinal = items.at(-1).ordinal;
    }
    if (run.status === "waiting_input" || run.status === "waiting_approval") checkpoint.phase = run.status;
    else if (checkpoint.pendingTools.length) checkpoint.phase = "tool";
    return checkpoint;
  }

  // Startup crash recovery: mark orphaned running/starting/waiting threads, runs & runtime requests from dead daemon
  function recoverStaleStateOnStartup() {
    const staleThreads = ctx.db.listThreads({
      statuses: ["running", "starting", "preparing", "waiting", "waiting_approval", "waiting_input"],
      includeSubagents: true,
      limit: 1000,
    });
    for (const t of staleThreads) {
      if (t.meta?.isNativeHost || String(t.id || "").startsWith("thr_native_")) {
        // Daemon restart is not evidence that the host turn settled.
        continue;
      }
      // Another live daemon sharing this project database still owns the turn: leave it alone.
      if (ctx.cancellation.describeRunOwner(t).foreignOwnerPid) continue;
      const runs = ctx.db.listRuns({
        threadId: t.id,
        statuses: ["running", "starting", "preparing", "waiting", "waiting_approval", "waiting_input"],
        limit: 50,
      });
      for (const r of runs) {
        const completedAt = Date.now();
        ctx.db.upsertRun({
          id: r.id,
          threadId: t.id,
          status: "interrupted",
          stopReason: "daemon_restarted",
          error: "Daemon restarted before turn completed",
          completedAt, meta: { checkpoint: recoverCheckpoint(t, r, "daemon_restarted", completedAt) },
        });
        ctx.health.resolveSoftStallIncidents(t, r.id, true);
      }
      ctx.db.upsertThread({
        id: t.id,
        status: "interrupted",
        activeRunId: null,
        lastError: t.lastError || "Interrupted by daemon restart",
        ...(t.meta?.health?.state === "suspected_stall" ? {
          meta: { health: { state: "healthy", runId: t.meta.health.runId, updatedAt: Date.now() } },
        } : {}),
      });
    }
    const staleReqs = ctx.db.listPendingRequests({});
    for (const req of staleReqs) {
      const thread = ctx.db.getThread(req.threadId, { includeQueue: false });
      if (thread?.meta?.isNativeHost || String(req.threadId).startsWith("thr_native_")) continue;
      const run = req.runId ? ctx.db.getRun(req.runId) : null;
      if (ACTIVE_RUN_STATUSES.includes(run?.status) && foreignRunOwnerPid(run)) continue;
      ctx.cancellation.closePendingRequests(thread || { id: req.threadId }, [req.runId]);
    }
  }

  // A thread's stored directory is as explicit as a caller-supplied cwd: never silently run elsewhere. Only a removed
  // isolated worktree degrades to the thread's own primary project root.
  function resolveThreadExecutionCwd(thread) {
    const candidate = thread.worktreePath || thread.cwd || thread.workspace;
    if (!candidate) return ctx.scopePolicy.executionRoot(thread);
    const reason = rootRejection(String(candidate), ctx.dataDir);
    if (!reason) return ctx.db.resolveRoot(candidate);
    const worktreeGone = reason === "missing" && (candidate === thread.worktreePath || isIsolatedWorktreePath(candidate));
    const primary = thread.meta?.projectRoot || thread.workspace;
    if (worktreeGone && primary && primary !== candidate && !rootRejection(String(primary), ctx.dataDir)) return ctx.db.resolveRoot(primary);
    return ctx.scopePolicy.assertUsableRoot(candidate, worktreeGone ? "工作树目录" : "线程工作目录");
  }

  function startEngineExecution({
    thread,
    run,
    effectivePrompt,
    ephemeral,
    nativeReview = false,
    reuseNativeSession = false,
    transientRetryCount = 0,
    previousAttempt,
    synchronous = false,
    launchDriver = launchTurn,
  }) {
    const threadId = thread.id;
    const runId = run.id;
    const curator = ctx.specs.isCuratorThread(thread, run);
    const restrictions = curator ? curatorRestrictions(run.provider || thread.provider) : null;
    const workspace = thread.meta?.projectRoot || thread.workspace || thread.cwd;
    if (curator) ctx.specs.assertCuratorAvailable(workspace, runId);
    let targetCwd, cwdError;
    try {
      targetCwd = resolveThreadExecutionCwd(curator ? { ...thread, cwd: workspace, worktreePath: null } : thread);
      for (const [root, action] of ctx.worktreeOperations) {
        if (projectPathKey(targetCwd) === projectPathKey(root) || inside(root, targetCwd)) {
          throw Object.assign(new Error(`工作树正在${action}，未启动回合。`), { code: "WORKTREE_BUSY" });
        }
      }
    } catch (error) {
      cwdError = error;
      targetCwd = ctx.db.defaultStudioRoot;
    }
    const settings = ctx.db.getSettings(workspace);
    const effectiveEphemeral = ephemeral ?? shouldHideExternalSession(ctx.db, thread, thread.meta?.projectRoot || thread.workspace || thread.cwd);

    const attemptKey = transientRetryCount ? `${runId}_retry_${transientRetryCount}` : runId;
    const reasoningItemId = `item_think_${attemptKey}`;
    const messageItemId = `item_msg_${attemptKey}`;
    const todoItemId = `item_todo_${attemptKey}`;
    // Un-keyed streamed text is split into segments around process events so a post-tool report gets a fresh ordinal.
    const messageSegment = { seg: 0, wrote: false };

    const blocked = ctx.scopePolicy.dispatchBypass({ threadId, _manualCurationBypass: run?.meta?.triggerSource === "manual" }, thread);
    if (blocked) {
      ctx.db.upsertRun({ id: runId, threadId, status: 'interrupted', stopReason: blocked.status, completedAt: Date.now() });
      ctx.db.upsertThread({ id: threadId, status: 'interrupted', activeRunId: null });
      return { ...blocked, settledPromise: Promise.resolve(ctx.db.getRun(runId)) };
    }
    const startedAt = previousAttempt?.startedAt ?? Date.now();
    // A fresh turn starts without the previous turn's leftover health badge (retries keep their own state).
    const staleHealth = !transientRetryCount && thread.meta?.health && thread.meta.health.runId !== runId;
    const updatedThread = ctx.db.upsertThread({
      id: threadId,
      status: "running",
      activeRunId: runId,
      lastError: null,
      ...(curator ? { ...restrictions, role: "curator" } : {}),
      ...(staleHealth ? { meta: { health: { state: "healthy", runId, updatedAt: startedAt } } } : {}),
    });
    const worktreeMs = typeof run.meta?.worktreeMs === "number" && Number.isFinite(run.meta.worktreeMs)
      ? Math.max(0, Math.round(run.meta.worktreeMs))
      : null;
    const snapshotMs = typeof run.meta?.snapshotMs === "number" && Number.isFinite(run.meta.snapshotMs)
      ? Math.max(0, Math.round(run.meta.snapshotMs))
      : null;
    const initialTimings = {
      queueWaitMs: Math.max(0, startedAt - Number(run.createdAt || startedAt)),
      worktreeMs,
      snapshotMs,
      prepMs: 0,
      spawnMs: 0,
      initHandshakeMs: null,
      sessionBoundMs: null,
      firstEventMs: null,
      firstTextMs: null,
      totalMs: 0,
      planBytes: 0,
      specBytes: 0,
      effectivePromptBytes: Buffer.byteLength(String(effectivePrompt || ""), "utf8"),
      specInlineCount: 0,
      reusedSession: 0,
      warmHit: 0,
      budgetMode: "",
      transport: "",
    };
    const updatedRun = ctx.db.upsertRun({
      id: runId,
      threadId,
      status: "running",
      startedAt,
      ...(curator ? { ...restrictions, role: "curator", cwd: targetCwd } : {}),
      meta: {
        ownerPid: process.pid,
        ownerStartedAt: OWNER_STARTED_AT,
        title: updatedThread.title || "",
        taskId: run.meta?.taskId || updatedThread.taskId || "",
        usageReported: Boolean(run.meta?.usageReported),
        preparationStage: "preparing",
        timings: { ...(run.meta?.timings || {}), ...initialTimings },
      },
    });

    let finishWatchdogKill;
    const forcedSettlement = new Promise(resolve => { finishWatchdogKill = resolve; });
    const runEntry = {
      finishWatchdogKill, effectivePrompt, ephemeral, effectiveEphemeral, nativeReview, synchronous, launchDriver,
      runId,
      threadId,
      startedAt,
      handle: null,
      steeringRestartPending: null,
      spawnStartedAt: null,
      timings: { ...initialTimings },
      // Pure in-memory vital signs for task_status `pulse` / alive guards (never written to SQLite per event).
      lastEventAt: startedAt,
      lastTransportAt: startedAt,
      phase: "starting",
      stepCount: previousAttempt?.stepCount || 0,
      outputChars: previousAttempt?.outputChars || 0,
      lastTool: "",
      seenToolIds: new Set(),
      pendingTools: new Map(),
      lastCompletedTool: previousAttempt?.lastCompletedTool || "",
      stallEpisodes: previousAttempt?.stallEpisodes || 0,
    };
    ctx.activeRuns.set(runId, runEntry);
    ctx.activeRunByThread.set(threadId, runId);
    if (curator) runEntry.curation = ctx.specs.startCurator(updatedThread, updatedRun);
    else ctx.specs.onWorkStarted(updatedThread);

    // Emitted after the run is registered so the attached `cancelCapability` reflects the live (stoppable) turn.
    ctx.context.emitEvent({
      type: "run_started",
      threadId,
      runId,
      inputIntent: updatedRun.inputIntent || "",
      title: updatedRun.meta?.title || updatedThread.title || "",
      taskId: updatedRun.meta?.taskId || updatedThread.taskId || "",
      startedAt,
      createdAt: updatedRun.createdAt || startedAt,
      workspace: updatedThread.workspace || targetCwd,
      provider: updatedRun.provider,
      model: updatedRun.model,
      effort: updatedRun.effort,
      run: updatedRun,
      thread: updatedThread,
    });
    const advisorRole = updatedThread.role === "advisor" || settings?.presets?.[updatedThread.presetKey]?.group === "advisor";
    const state = previousAttempt?.watchdogState || ctx.watchdog.start({ runId, threadId, provider: updatedRun.provider, effort: updatedRun.effort,
      role: advisorRole ? "advisor" : updatedThread.role, startedAt, transientRetryCount,
      managed: !updatedThread.isNativeHost });
    runEntry.watchdogState = state;
    if (previousAttempt) {
      state.transientRetryCount = transientRetryCount;
      state.error = null;
      state.items.clear();
      state.inFlightTools.clear();
      state.backgroundWorkCount = 0;
      state.waitingOnWakeup = false;
      ctx.watchdog.phase(runId, "starting");
    }

    const acceptsDriverEvents = () => !ctx.flags.dbClosed && !runEntry.retryPending && !runEntry.watchdogFailure &&
      !runEntry.cancelRequested && ctx.activeRuns.get(runId) === runEntry;
    function persistLiveTimings() {
      if (ctx.flags.dbClosed) return;
      const cur = ctx.db.getRun(runId);
      ctx.db.upsertRun({
        id: runId,
        threadId,
        meta: { ...cur?.meta, preparationStage: runEntry.preparationStage, timings: { ...cur?.meta?.timings, ...runEntry.timings } },
      });
    }
    let handle, preparation;
    runEntry.prepStartedAt = Date.now();
    function launchPrepared(preloadedTop, preloadedMainDrafts) {
      if (!updatedThread.isNativeHost && updatedRun.provider === "antigravity") {
        // A host can attach after a managed turn was queued or put into retry backoff.
        assertExternalDispatch(ctx.engineManager, { ...updatedRun, routing: updatedRun.meta, isolation: updatedThread.isolation },
          updatedThread.presetKey || updatedThread.role, updatedRun.prompt);
      }
      assertReadOnlySupport(updatedRun.provider, updatedRun.permissionMode || updatedThread.permissionMode);
      const runtimeProviderCfg = ctx.catalogSettings.getRuntimeProviderConfig(updatedRun.provider, settings);
      const canUseNativeHostBridge = updatedRun.provider === "antigravity" &&
        Boolean(updatedThread.isNativeHost) && Boolean(ctx.engineManager.getHostContext?.()?.hostBridgeAvailable);
      const oldSessionId = updatedThread.nativeSessionId || undefined;
      const nativeHost = Boolean(updatedThread.isNativeHost);
      const expectedSessionId = reuseNativeSession && !effectiveEphemeral && !nativeReview && !nativeHost
        ? oldSessionId : undefined;
      runEntry.timings.reusedSession = expectedSessionId ? 1 : 0;
      const transport = (updatedRun.provider === "antigravity" ? canUseNativeHostBridge : nativeReview || runtimeProviderCfg?.protocol === "cli") ? "argv" : "stdin";
      runEntry.timings.transport = transport;
      const specTurn = ctx.specs.prepareTurn({ thread: updatedThread, run: updatedRun, cwd: targetCwd,
        expectedSessionId, hideExternalSession: effectiveEphemeral, nativeReview, nativeHost, transport, dynamicPrompt: effectivePrompt,
        preloadedTop, preloadedMainDrafts, selectsPromptOnSend: launchDriver === launchTurn && ctx.engineManager.runTurn === builtInRunTurn });
      runEntry.timings.prepMs = Math.max(0, Date.now() - runEntry.prepStartedAt);
      runEntry.timings.budgetMode = specTurn.budgetMode || "";
      runEntry.specTurn = specTurn;
      runEntry.timings.effectivePromptBytes = Buffer.byteLength(String(specTurn.deltaPrompt || ""), "utf8");
      runEntry.curation?.snapshot();
      runEntry.preparationStage = "handshake";
      runEntry.spawnStartedAt = Date.now();
      const driver = launchDriver({
        runId,
        threadId,
        title: updatedThread.title,
        provider: updatedRun.provider,
        providerConfig: runtimeProviderCfg,
        inheritHostMcp: !curator && updatedRun.meta?.inheritHostMcp === true,
        customProviders: ctx.catalogSettings.getRuntimeCustomProvidersList(settings),
        model: updatedRun.model,
        effort: updatedRun.effort,
        permissionMode: updatedRun.permissionMode || updatedThread.permissionMode,
        interactionMode: updatedRun.interactionMode || updatedThread.interactionMode,
        cwd: targetCwd,
        nativeSessionId: nativeHost && (updatedThread.isNativeHost || reuseNativeSession) ? oldSessionId : expectedSessionId,
        forceAcp: updatedRun.provider === "antigravity" && !canUseNativeHostBridge,
        isNativeHost: updatedThread.isNativeHost,
        hostEnv: ctx.hostSync.buildHostEnvForDriver(),
        appDataDir: ctx.hostContext.appDataDir,
        prompt: specTurn.deltaPrompt,
        sessionPrompt: specTurn.sessionPrompt,
        freshSessionPrompt: specTurn.freshSessionPrompt,
        ephemeral: effectiveEphemeral,
        onEvent(evt) {
          if (evt.type === "engine_teardown") {
            if (ctx.flags.dbClosed || runEntry.retryPending || !Number.isFinite(evt.teardownMs)) return;
            runEntry.timings.teardownMs = Math.max(0, Math.round(evt.teardownMs));
            if (ctx.activeRuns.get(runId) !== runEntry && ctx.db.getRun(runId)) {
              ctx.db.upsertRun({ id: runId, threadId, meta: { timings: { teardownMs: runEntry.timings.teardownMs } } });
            }
            return;
          }
          if (!acceptsDriverEvents()) return;
          const eventAt = Date.now();
          let timingsChanged = false;
          if (runEntry.timings.firstEventMs === null) runEntry.timings.firstEventMs = Math.max(0, eventAt - runEntry.spawnStartedAt);
          if (evt.type === "session_bound") {
            runEntry.preparationStage = null;
            if (runEntry.timings.sessionBoundMs === null) runEntry.timings.sessionBoundMs = Math.max(0, eventAt - runEntry.spawnStartedAt);
            if (evt.warmHit !== undefined) runEntry.timings.warmHit = evt.warmHit ? 1 : 0;
            if (typeof evt.initHandshakeMs === "number" && Number.isFinite(evt.initHandshakeMs)) {
              runEntry.timings.initHandshakeMs = Math.max(0, Math.round(evt.initHandshakeMs));
            }
            runEntry.timings.reusedSession = Number(evt.resumed ?? Boolean(expectedSessionId && expectedSessionId === evt.nativeSessionId));
            if (evt.resumed === false) runEntry.timings.effectivePromptBytes = Buffer.byteLength(String(specTurn.freshSessionPrompt || ""), "utf8");
            persistLiveTimings();
            timingsChanged = true;
          }
          if (runEntry.timings.firstTextMs === null && ["message_delta", "assistant_delta", "assistant_message"].includes(evt.type) && (evt.delta || evt.text)) {
            runEntry.timings.firstTextMs = Math.max(0, eventAt - runEntry.spawnStartedAt);
            persistLiveTimings();
            timingsChanged = true;
          }
          trackPulse(runEntry, evt, eventAt);
          ctx.watchdog.observe(runId, evt);
          specTurn.observe(evt);
          handleDriverEvent(updatedThread, updatedRun, evt, {
            attemptKey,
            timings: timingsChanged ? { ...runEntry.timings } : undefined,
            reasoningItemId,
            messageItemId,
            messageSegment,
            todoItemId,
            ephemeral: effectiveEphemeral || nativeReview,
          });
        },
        onPermissionRequest: curator ? undefined : reqPayload => {
          if (acceptsDriverEvents()) handleDriverRuntimeRequest(updatedThread, updatedRun, "approval", reqPayload);
        },
        onQuestionRequest(reqPayload) {
          if (acceptsDriverEvents()) handleDriverRuntimeRequest(updatedThread, updatedRun, "user-input", reqPayload);
        },
      });
      runEntry.timings.spawnMs = Math.max(0, Date.now() - runEntry.spawnStartedAt);
      persistLiveTimings();
      runEntry.handle = driver;
      state.managed = !driver.passiveHost;
      if (driver.retrySafe === false) state.hasSideEffects = true;
      return driver;
    }
    try {
      if (cwdError) throw cwdError;
      const repoRoot = updatedThread.meta?.projectRoot || updatedThread.workspace || targetCwd;
      const sameRoot = path.relative(repoRoot, targetCwd) === "";
      const waitClosed = typeof ctx.engineManager?.waitForThreadClosed === "function"
        ? ctx.engineManager.waitForThreadClosed.bind(ctx.engineManager)
        : null;
      if (sameRoot && !waitClosed) {
        handle = launchPrepared(targetCwd, "");
      } else {
        const readGit = (cwd, ...args) => runGit(["--no-optional-locks", ...args], { cwd }).then(r => r.stdout, () => null);
        preparation = (async () => {
          let top = targetCwd;
          let drafts = "";
          if (sameRoot) {
            await waitClosed(threadId);
          } else {
            const [resolvedTop] = await Promise.all([
              readGit(targetCwd, "rev-parse", "--show-toplevel").then(out => out?.trim() || targetCwd),
              waitClosed ? waitClosed(threadId) : Promise.resolve(),
            ]);
            top = resolvedTop;
            drafts = !curator && ctx.db.isProjectSpecEnabled(repoRoot) && path.relative(top, repoRoot)
              ? await readGit(repoRoot, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".agent-tower/spec")
              : "";
          }
          if (!acceptsDriverEvents() || ctx.flags.shuttingDown ||
              ctx.scopePolicy.dispatchBypass({ threadId, _manualCurationBypass: updatedRun.meta?.triggerSource === "manual" }, updatedThread)) {
            return { result: { status: "interrupted" } };
          }
          return launchPrepared(top, drafts);
        })();
        handle = { result: preparation.then(driver => driver.result) };
      }
    } catch (error) {
      if (runEntry.spawnStartedAt !== null) runEntry.timings.spawnMs = Math.max(0, Date.now() - runEntry.spawnStartedAt);
      else if (runEntry.prepStartedAt) runEntry.timings.prepMs = Math.max(0, Date.now() - runEntry.prepStartedAt);
      handle = { result: Promise.reject(error) };
    }

    if (!preparation) runEntry.handle = handle;
    const root = ctx.scopePolicy.threadPolicyRoot(updatedThread);
    const curPolicy = root ? ctx.scopePolicy.readConversationPolicy(root, undefined, thread.workspace, true) : null;
    if (root && curPolicy?.dispatchEnabled && !ctx.db.getConversationPolicyRecord(root)) {
      ctx.db.setConversationPolicyRecord({ conversationId: root, orchestrationMode: curPolicy.orchestrationMode, dispatchEnabled: curPolicy.dispatchEnabled, source: 'latched', threadId });
      ctx.context.emitEvent({ type: 'conversation_policy_updated', rootConversationId: root, threadId,
        workspace: thread.workspace, conversationPolicy: ctx.scopePolicy.getConversationPolicy({ threadId }), activeMode: ctx.scopePolicy.getActiveModeSummary({ threadId }) });
    }
    const driverResult = Promise.resolve(handle.result).catch(error => ({
      status: 'failed', error: error?.message || String(error), ...classifyEngineError(error), code: error?.code,
    }));
    const settledPromise = Promise.race([driverResult, forcedSettlement]).then(async result => {
      if (runEntry.watchdogTermination) await runEntry.watchdogTermination;
      if (ctx.flags.dbClosed || result?.detached) {
        if (!ctx.flags.dbClosed) runEntry.curation?.finish({ status: 'interrupted' }, '');
        ctx.watchdog.stop(runId);
        ctx.activeRuns.delete(runId);
        if (ctx.activeRunByThread.get(threadId) === runId) ctx.activeRunByThread.delete(threadId);
        return result;
      }
      return finalizeRun(threadId, runId, startedAt, result, runEntry);
    });
    runEntry.settledPromise = settledPromise;
    return { handle, settledPromise, started: preparation?.then(() => {}, () => {}) };
  }

  /** Updates the in-memory pulse of one live run from a driver event (no I/O). */
  function trackPulse(entry, evt, eventAt) {
    entry.lastTransportAt = eventAt;
    if (["error", "title_updated", "status_change", "usage_update", "usage_updated", "session_bound"].includes(evt.type) ||
        (evt.type === "heartbeat" && (evt.transportOnly === true || evt.subtype === "keep_alive"))) return;
    entry.lastEventAt = eventAt;
    switch (evt.type) {
      case "reasoning_delta":
        entry.phase = "reasoning";
        entry.outputChars += String(evt.delta ?? evt.text ?? "").length;
        break;
      case "message_delta":
      case "assistant_delta":
        entry.phase = "reporting";
        entry.outputChars += String(evt.delta ?? evt.text ?? "").length;
        break;
      case "tool_call":
      case "tool_result":
      case "command_execution":
      case "command_output_delta":
      case "file_change": {
        entry.phase = "tool";
        const id = evt.toolCallId || evt.itemId || evt.id;
        if (entry.watchdogState?.items.get(id)?.done) break;
        const startsTool = evt.type === "tool_call" || evt.type === "command_execution";
        if (startsTool && id && !entry.seenToolIds.has(id)) {
          entry.seenToolIds.add(id);
          entry.stepCount += 1;
        }
        const name = String(evt.title || entry.pendingTools.get(id) || evt.toolName || evt.name || id || "").slice(0, 120);
        if (name && startsTool) entry.lastTool = name;
        const status = String(evt.status || "").toLowerCase();
        if (["cancelled", "canceled", "aborted"].includes(status)) break;
        if (evt.type === "tool_result" || evt.isError === true || (evt.exitCode != null && evt.outputDelta === undefined) ||
          /^(completed|failed|error|errored|rejected|declined|resolved|succeeded|success|done)$/.test(status)) {
          if (name) entry.lastCompletedTool = name;
          entry.pendingTools.delete(id);
        } else if (startsTool && id && name) {
          entry.pendingTools.set(id, name);
        }
        break;
      }
      case "background_work":
        if (Number(evt.activeCount) > 0 || evt.waitingOnWakeup === true) entry.phase = "background";
        break;
      default:
        if (entry.phase === "starting" && evt.type !== "session_bound" && evt.type !== "heartbeat") entry.phase = "reasoning";
    }
  }

  function handleDriverEvent(thread, run, evt, itemIds) {
    const threadId = thread.id;
    const runId = run.id;
    const ws = thread.workspace || thread.cwd;

    if (["tool_call", "command_execution", "file_change"].includes(evt.type)) {
      ctx.db.upsertThread({ id: threadId, updatedAt: Date.now() });
    }
    const segment = itemIds.messageSegment;
    if (segment?.wrote && MESSAGE_SEGMENT_BREAK_EVENTS.has(evt.type)) {
      segment.seg += 1;
      segment.wrote = false;
    }

    if (evt.type === 'assistant_delta') evt = { ...evt, type: 'message_delta' };
    switch (evt.type) {
      case "runtime_request_cancelled": {
        const req = ctx.db.getRuntimeRequest(evt.requestId);
        if (req?.runId !== runId || req.status !== "pending") break;
        const cancelled = ctx.db.upsertRuntimeRequest({ ...req, status: "cancelled", resolution: { decision: "cancelled" }, resolvedAt: Date.now() });
        ctx.turns.publishRuntimeRequestResolution(cancelled, "cancelled");
        break;
      }
      case "effective_model": {
        if (evt.effectiveModel) {
          const run = ctx.db.getRun(runId);
          ctx.db.upsertRun({ id: runId, threadId, meta: { ...run?.meta, effectiveModel: evt.effectiveModel } });
          ctx.context.emitEvent({ type: "effective_model", threadId, runId, workspace: ws, effectiveModel: evt.effectiveModel });
        }
        break;
      }
      case "session_bound": {
        if (evt.nativeSessionId) {
          const cur = ctx.db.getThread(threadId, { includeQueue: false });
          const isNative = Boolean(evt.isNativeHost || cur?.meta?.isNativeHost);
          const hostConvId = evt.hostConversationId || (isNative ? evt.nativeSessionId : cur?.hostConversationId || "");
          if (!itemIds.ephemeral) ctx.db.upsertThread({
            id: threadId,
            nativeSessionId: evt.nativeSessionId,
            ...(hostConvId ? { hostConversationId: hostConvId } : {}),
            ...(isNative
              ? { meta: { ...(cur?.meta || {}), isNativeHost: true, hostConversationId: hostConvId } }
              : {}),
          });
          if (!itemIds.ephemeral) ctx.db.upsertRun({ id: runId, threadId, nativeSessionId: evt.nativeSessionId });
          ctx.context.emitEvent({
            type: "session_bound",
            threadId,
            runId,
            workspace: ws,
            ...(itemIds.ephemeral ? {} : { nativeSessionId: evt.nativeSessionId }),
            timings: itemIds.timings,
            resumed: evt.resumed ?? (evt.nativeSessionId === thread.nativeSessionId),
            ...(evt.effectiveModel ? { effectiveModel: evt.effectiveModel } : {}),
            ...(isNative ? { isNativeHost: true, hostConversationId: hostConvId } : {}),
          });
        }
        break;
      }
      case "title_updated": {
        if (evt.title) {
          const cur = ctx.db.getThread(threadId, { includeQueue: false });
          if (cur && (!cur.title || cur.title === "New Session" || cur.title === "Agent Task")) {
            const nextT = ctx.db.upsertThread({ id: threadId, title: evt.title });
            ctx.context.emitEvent({
              type: "title_updated",
              threadId,
              runId,
              workspace: ws,
              title: evt.title,
              thread: nextT,
            });
          }
        }
        break;
      }
      case "reasoning_delta": {
        const delta = evt.delta ?? evt.text ?? "";
        if (!delta) break;
        const tItemId = evt.itemId ? `item_think_${itemIds.attemptKey}_${evt.itemId}` : itemIds.reasoningItemId;
        ctx.db.appendTurnItemDelta(tItemId, {
          threadId,
          runId,
          type: "reasoning",
          title: "Thinking",
          textDelta: delta,
          status: "streaming",
        });
        ctx.context.emitEvent({
          type: "reasoning_delta",
          threadId,
          runId,
          workspace: ws,
          itemId: tItemId,
          delta,
        });
        break;
      }
      case "message_delta": {
        const delta = evt.delta ?? evt.text ?? "";
        if (!delta) break;
        let mItemId = evt.itemId ? `item_msg_${itemIds.attemptKey}_${evt.itemId}` : itemIds.messageItemId;
        if (!evt.itemId && segment) {
          if (segment.seg > 0) mItemId = `${itemIds.messageItemId}_s${segment.seg}`;
          segment.wrote = true;
        }
        ctx.db.appendTurnItemDelta(mItemId, {
          threadId,
          runId,
          type: "assistant_message",
          textDelta: delta,
          status: "streaming",
        });
        ctx.context.emitEvent({
          type: "message_delta",
          threadId,
          runId,
          workspace: ws,
          itemId: mItemId,
          ...(itemIds.timings ? { timings: itemIds.timings } : {}),
          delta,
          phase: evt.phase || "final_answer",
        });
        break;
      }
      case "tool_call": {
        const rawToolId = evt.toolCallId || evt.itemId || evt.id || "tool";
        const itemId = rawToolId.startsWith("item_") && itemIds.attemptKey === runId
          ? rawToolId : `item_tool_${itemIds.attemptKey}_${rawToolId}`;
        const delta = String(evt.outputDelta ?? "");
        const item = ctx.db.upsertTurnItem({
          id: itemId,
          threadId,
          runId,
          type: "tool_call",
          role: "tool",
          kind: evt.kind || "other",
          title: evt.title || evt.toolName || evt.name || "Tool Call",
          status: evt.status || "in_progress",
          toolCallId: rawToolId,
          rawInput: evt.rawInput ?? evt.input,
          output: evt.output ?? evt.rawOutput,
          outputDelta: delta,
          diff: evt.diff,
          locations: evt.locations,
          meta: {
            toolName: evt.toolName || evt.name,
            exitCode: evt.exitCode ?? null,
            durationMs: evt.durationMs ?? null,
          },
        });
        const signal = {
          type: "tool_call",
          threadId,
          runId,
          workspace: ws,
          itemId,
          toolCallId: rawToolId,
          toolName: evt.toolName || evt.name || "tool",
          name: evt.name || evt.toolName || "tool",
          kind: evt.kind || "other",
          title: boundedToolSignalText(evt.title || evt.toolName || "Tool Call").value,
          status: evt.status || "in_progress",
          ...buildToolCallSignalFields(evt, item.output),
          exitCode: evt.exitCode,
          durationMs: evt.durationMs,
        };
        // 增量必须无损。只分帧增量本身，累计输出仍只写一次 turn_items。
        if (!delta) ctx.context.emitEvent(signal);
        for (let start = 0; start < delta.length;) {
          const end = toolSignalEnd(delta, start);
          ctx.context.emitEvent({ ...signal, outputOffset: item.output.length - delta.length + start, outputDelta: delta.slice(start, end) });
          start = end;
        }
        break;
      }
      case "todo_list": {
        const entries = evt.entries || evt.items || [];
        const textLines = entries.map(
          (e) => `[${e.status || "pending"}] ${e.content || e.title || e.step || ""}`
        );
        ctx.db.upsertTurnItem({
          id: itemIds.todoItemId,
          threadId,
          runId,
          type: "todo_list",
          role: "assistant",
          title: "Plan / Checklist",
          text: textLines.join("\n"),
          status: "completed",
          meta: { entries, items: entries },
        });
        ctx.context.emitEvent({
          type: "todo_list",
          threadId,
          runId,
          workspace: ws,
          itemId: itemIds.todoItemId,
          entries,
          items: entries,
        });
        break;
      }
      case "usage_updated": {
        const u = evt.usage || {};
        const usagePatch = {
          inputTokens: Number(u.inputTokens) || 0,
          cachedTokens: Number(u.cachedTokens ?? u.cachedInputTokens) || 0,
          reasoningTokens: Number(u.reasoningTokens ?? u.reasoningOutputTokens) || 0,
          outputTokens: Number(u.outputTokens) || 0,
          totalTokens: Number(u.totalTokens) || 0,
          contextUsed: Number(evt.contextUsed ?? u.contextUsed) || 0,
          contextLimit: Number(evt.contextLimit ?? u.contextLimit) || 0,
        };
        const meta = { usageReported: true };
        ctx.db.upsertRun({ id: runId, threadId, usage: usagePatch, meta });
        const nextThread = ctx.db.upsertThread({ id: threadId, usage: usagePatch, meta });
        ctx.context.emitEvent({
          type: "usage_updated",
          threadId,
          runId,
          workspace: ws,
          usage: nextThread.usage,
          usageReported: true,
        });
        break;
      }
      case "error": {
        const errMsg = evt.error || evt.message || "Engine error";
        ctx.db.upsertTurnItem({
          id: `item_err_${runId}_${Date.now()}`,
          threadId,
          runId,
          type: "error",
          role: "system",
          title: evt.category ? `Error (${evt.category})` : "Runtime Error",
          text: errMsg,
          status: "failed",
        });
        ctx.context.emitEvent({
          type: "error",
          threadId,
          runId,
          workspace: ws,
          error: errMsg,
          message: errMsg,
          category: evt.category,
        });
        break;
      }
      default:
        break;
    }
  }

  function handleDriverRuntimeRequest(thread, run, kind, reqPayload) {
    const threadId = thread.id;
    const runId = run.id;
    const request = normalizeDriverRuntimeRequest(threadId, run, kind, reqPayload);
    const waitStatus = kind === "user-input" ? "waiting_input" : "waiting_approval";
    if (ctx.flags.dbClosed || !ctx.activeRuns.has(runId)) return;
    const duplicate = ctx.db.listPendingRequests({ threadId }).find(r =>
      r.runId === runId && r.kind === kind && (r.logicalKey || r.toolCallId) === request.logicalKey);
    if (duplicate) {
      const entry = ctx.activeRuns.get(runId);
      entry.requestAliases ??= new Map();
      if (!entry.requestAliases.has(duplicate.id)) entry.requestAliases.set(duplicate.id, new Set());
      if (duplicate.id !== request.id) entry.requestAliases.get(duplicate.id).add(request.id);
      return;
    }
    ctx.watchdog.phase(runId, waitStatus, true);
    const pulseEntry = ctx.activeRuns.get(runId);
    pulseEntry.phase = waitStatus;
    pulseEntry.lastEventAt = Date.now();

    const storedReq = ctx.db.upsertRuntimeRequest(request);

    ctx.db.upsertRun({ id: runId, threadId, status: waitStatus });
    const waitingThread = ctx.db.upsertThread({ id: threadId, status: waitStatus });

    ctx.context.emitEvent({
      type: "runtime_request",
      threadId,
      runId,
      workspace: thread.workspace || thread.cwd,
      requestId: storedReq.id,
      request: storedReq,
      thread: { ...waitingThread, livePulse: ctx.queries.threadLivePulse(waitingThread) },
    });
  }

  async function finalizeRun(threadId, runId, startedAt, result, runEntry) {
    const pulse = ctx.dispatch.runPulse(ctx.db.getRun(runId));
    const state = ctx.watchdog.inspect(runId) ? runEntry.watchdogState : null;
    const checkpointState = state || runEntry.watchdogState;
    const phase = !state && ["waiting_input", "waiting_approval"].includes(checkpointState?.phase) ? checkpointState.phase
      : !state && checkpointState?.inFlightTools.size ? "tool"
      : !state && (checkpointState?.backgroundWorkCount || checkpointState?.waitingOnWakeup) ? "background"
      : pulse?.phase || runEntry.phase;
    const thread = ctx.db.getThread(threadId, { includeQueue: false });
    const ownsRun = thread?.activeRunId === runId;
    const managed = !runEntry.handle?.passiveHost;
    const watchdogFailure = runEntry.watchdogFailure;
    if (watchdogFailure) {
      result = { ...result, status: 'failed', error: watchdogFailure.detail, stopReason: watchdogFailure.kind };
    } else if (runEntry.cancelRequested) {
      result = { ...result, status: 'interrupted', error: null, stopReason: 'cancelled' };
    }
    const specViolation = runEntry.curation?.check();
    if (specViolation) {
      result = { ...result, status: "failed", error: specViolation.message, code: specViolation.code, stopReason: specViolation.code };
    }

    if (ownsRun) runEntry.specTurn?.settle(result);

    const classification = classifyEngineError({ ...result, message: result.error || '' });
    const finalCategory = result.category || classification.category;
    const failure = [classification, result, state?.error].find(e => e?.category === 'quota_exhausted') || {
      category: finalCategory === 'provider_error' ? state?.error?.category || finalCategory : finalCategory,
      retryAfterMs: result.retryAfterMs ?? classification.retryAfterMs ?? state?.error?.retryAfterMs,
    };
    const retryDelay = !specViolation && result.status === 'failed' && ownsRun && !runEntry.cancelRequested &&
      !runEntry.steeringRestartPending && !ctx.flags.shuttingDown
      ? ctx.watchdog.retryDelay(state, failure, !ctx.scopePolicy.dispatchBypass({ threadId })) : null;

    // Cancel leftover requests without switching a terminating run back to running.
    ctx.cancellation.closePendingRequests(thread || { id: threadId }, [runId]);

    // Seal any streaming items for this run
    const runItems = ctx.db.listTurnItems({ threadId, runId, view: "activity", limit: 500 });
    for (const it of runItems) {
      if (it.status === "streaming" || it.status === "in_progress") {
        ctx.db.upsertTurnItem({
          id: it.id,
          threadId,
          runId,
          type: it.type,
          status: result.status === "failed" ? "failed" : "completed",
        });
      }
    }

    if (retryDelay !== null) {
      const retryAttempt = state.transientRetryCount + 1;
      runEntry.retryPending = true;
      runEntry.phase = "retry_backoff";
      runEntry.lastEventAt = Date.now();
      ctx.watchdog.phase(runId, "retry_backoff");
      const delayed = new Promise(resolve => {
        const timer = setTimeout(() => resolve(true), retryDelay);
        const cancel = async () => {
          runEntry.cancelRequested = true;
          clearTimeout(timer);
          resolve(false);
        };
        runEntry.handle = { cancel, forceKill: cancel, steer: async () => ({ supported: false }) };
      });
      ctx.db.upsertRun({ id: runId, threadId, status: 'starting' });
      ctx.db.upsertThread({ id: threadId, status: 'starting' });
      ctx.health.publishHealth(thread, runId, {
        kind: 'transient_retry', retryAttempt, detail: '瞬时故障，将在 ' + retryDelay + ' 毫秒后重试。',
      });
      const elapsed = await delayed;
      if (elapsed && !ctx.flags.shuttingDown && !runEntry.cancelRequested && !ctx.scopePolicy.dispatchBypass({ threadId })) {
        return startEngineExecution({
          thread: ctx.db.getThread(threadId, { includeQueue: false }), run: ctx.db.getRun(runId),
          effectivePrompt: runEntry.effectivePrompt,
          ephemeral: runEntry.ephemeral, nativeReview: runEntry.nativeReview,
          reuseNativeSession: Boolean(thread.nativeSessionId), synchronous: runEntry.synchronous,
          launchDriver: runEntry.launchDriver, transientRetryCount: retryAttempt, previousAttempt: runEntry,
        }).settledPromise;
      }
      if (runEntry.watchdogFailure) {
        await runEntry.watchdogTermination;
        result = { status: "failed", stopReason: runEntry.watchdogFailure.kind, error: runEntry.watchdogFailure.detail };
      } else if (runEntry.cancelRequested || ctx.flags.shuttingDown) {
        result = { status: 'interrupted', stopReason: 'cancelled' };
      }
    }
    ctx.watchdog.stop(runId);
    ctx.activeRuns.delete(runId);
    if (ctx.activeRunByThread.get(threadId) === runId) ctx.activeRunByThread.delete(threadId);

    // Every terminal state closes warnings for the settled run.
    if (managed && thread && !ctx.flags.dbClosed) {
      const softResolved = ctx.health.resolveSoftStallIncidents(thread, ownsRun ? undefined : runId, true);
      const softHealth = ctx.db.getThread(threadId, { includeQueue: false })?.meta?.health?.state === 'suspected_stall';
      const afterSoft = softHealth && result.status !== 'completed'
        ? ctx.db.upsertThread({ id: threadId, meta: { health: { state: 'healthy', runId, updatedAt: Date.now() } } }) : null;
      for (const incident of softResolved) {
        ctx.context.emitEvent({ type: 'health_incident_resolved', rootConversationId: incident.rootConversationId || ctx.scopePolicy.threadPolicyRoot(thread),
          threadId, runId: incident.runId, workspace: thread.workspace, incidentId: incident.id, incident,
          ...(afterSoft ? { thread: afterSoft } : {}) });
      }
    }

    if (ownsRun && managed && !ctx.flags.shuttingDown && !runEntry.steeringRestartPending) {
      if (result.status === 'failed') {
        const kind = runEntry.watchdogFailure?.kind || (failure.category === 'quota_exhausted' ? 'quota_exhausted' : 'fatal_error');
        const detail = safeEngineError(result.error || '外部引擎执行失败。');
        const synchronous = runEntry.synchronous || ctx.synchronousWaits.has(runId) || ctx.synchronousWaits.has(threadId);
        ctx.health.publishHealth(thread, runId, { kind, detail }, !synchronous);
      } else if (result.status === 'completed') {
        for (const incident of ctx.db.listHealthIncidents({ rootConversationId: ctx.scopePolicy.threadPolicyRoot(thread) })) {
          if (incident.threadId === threadId) {
            const resolved = ctx.db.upsertHealthIncident({ id: incident.id, status: 'resolved' });
            ctx.context.emitEvent({ type: 'health_incident', rootConversationId: resolved.rootConversationId,
              threadId, runId: resolved.runId, workspace: thread.workspace, incident: resolved });
          }
        }
        ctx.db.upsertThread({ id: threadId, meta: { health: { state: 'healthy', runId, updatedAt: Date.now() } } });
      }
    }

    // Ensure final assistant text is captured if driver returned non-streamed text
    const attemptKey = state?.transientRetryCount ? runId + '_retry_' + state.transientRetryCount : runId;
    const messageId = 'item_msg_' + attemptKey;
    const inAttempt = it => it.id === messageId || it.id.startsWith(messageId + '_') &&
      (state?.transientRetryCount || !it.id.startsWith(messageId + '_retry_'));
    const [lastMessage] = ctx.db.listTurnItems({ threadId, runId, view: "last_assistant", limit: 1, tail: true });
    const lastSegment = lastMessage && inAttempt(lastMessage) ? lastMessage.text : "";
    if (!lastSegment && result.assistantText) {
      ctx.db.upsertTurnItem({
        id: messageId,
        threadId,
        runId,
        type: "assistant_message",
        role: "assistant",
        text: result.assistantText,
        status: "completed",
      });
    }

    const completedAt = Date.now();
    const durationMs = Math.max(0, completedAt - startedAt);
    // Card summary prefers this attempt's last non-empty message segment (the final report), not an opening
    // "waiting for…" transition; result.assistantText keeps the full concatenation.
    const summary = summarizeOutput((result.reviewText && !result.assistantText ? result.reviewText : lastSegment) ||
      result.assistantText || result.reviewText);

    const usagePatch = result.usage
      ? {
          inputTokens: Number(result.usage.inputTokens) || 0,
          cachedTokens: Number(result.usage.cachedTokens ?? result.usage.cachedInputTokens) || 0,
          reasoningTokens: Number(result.usage.reasoningTokens ?? result.usage.reasoningOutputTokens) || 0,
          outputTokens: Number(result.usage.outputTokens) || 0,
          totalTokens: Number(result.usage.totalTokens) || 0,
          contextUsed: Number(result.usage.contextUsed) || 0,
          contextLimit: Number(result.usage.contextLimit) || 0,
        }
      : undefined;

    const finalStatus =
      result.status === "completed" || result.status === "interrupted" || result.status === "failed"
        ? result.status
        : "completed";

    const latestMeta = ctx.db.getRun(runId)?.meta || {};
    const checkpoint = finalStatus === "failed" || finalStatus === "interrupted" ? {
      capturedAt: completedAt,
      stopReason: result.stopReason || finalStatus,
      phase: runEntry.retryPending ? "retry_backoff" : phase,
      lastCompletedTool: runEntry.lastCompletedTool,
      pendingTools: [...runEntry.pendingTools.values()],
      hasSideEffects: Boolean(checkpointState?.hasSideEffects),
      worktreePath: thread?.worktreePath || "",
      branch: thread?.branch || "",
      outputChars: runEntry.outputChars,
      stepCount: runEntry.stepCount,
    } : null;
    const injectedSpecs = latestMeta.injectedSpecs || {};
    const resultWarmHit = result?.warmHit !== undefined ? (result.warmHit ? 1 : 0) : runEntry.timings.warmHit;
    const resultInitHandshakeMs = typeof result?.initHandshakeMs === "number" && Number.isFinite(result.initHandshakeMs)
      ? Math.max(0, Math.round(result.initHandshakeMs))
      : runEntry.timings.initHandshakeMs;
    const resultTeardownMs = typeof result?.teardownMs === "number" && Number.isFinite(result.teardownMs)
      ? Math.max(0, Math.round(result.teardownMs))
      : runEntry.timings.teardownMs;
    const timings = {
      ...runEntry.timings,
      worktreeMs: runEntry.timings.worktreeMs ?? null,
      snapshotMs: runEntry.timings.snapshotMs ?? null,
      initHandshakeMs: resultInitHandshakeMs ?? null,
      sessionBoundMs: runEntry.timings.sessionBoundMs ?? null,
      firstEventMs: runEntry.timings.firstEventMs ?? null,
      firstTextMs: runEntry.timings.firstTextMs ?? null,
      ...(resultTeardownMs !== undefined ? { teardownMs: resultTeardownMs } : {}),
      warmHit: Number(resultWarmHit) ? 1 : 0,
      budgetMode: injectedSpecs.budgetMode || runEntry.timings.budgetMode || "",
      totalMs: durationMs,
      planBytes: injectedSpecs.planBytes || 0,
      specBytes: injectedSpecs.specBytes || 0,
      specInlineCount: Number(injectedSpecs.inlineCount) || 0,
    };
    const finishedRun = ctx.db.upsertRun({
      id: runId,
      threadId,
      status: finalStatus,
      nativeSessionId: runEntry.effectiveEphemeral || runEntry.nativeReview ? undefined : result.nativeSessionId || undefined,
      assistantText: result.assistantText || result.reviewText || undefined,
      stopReason: result.stopReason || finalStatus,
      error: result.error || null,
      meta: {
        ...latestMeta,
        ...(checkpoint ? { checkpoint } : {}),
        summary,
        ...(result.code ? { errorCode: result.code } : {}),
        ...(result.effectiveModel ? { effectiveModel: result.effectiveModel } : {}),
        timings: { ...(latestMeta.timings || {}), ...timings },
        preparationStage: null,
      },
      usage: usagePatch,
      durationMs,
      completedAt,
    });

    const curThread = ctx.db.getThread(threadId, { includeQueue: false });
    const persistedSessionId = runEntry.effectiveEphemeral || runEntry.nativeReview ? undefined : result.nativeSessionId;
    const ownsThread = curThread?.activeRunId === runId;
    const updatedThread = ownsThread ? ctx.db.upsertThread({
      id: threadId,
      status: finalStatus,
      activeRunId: null,
      nativeSessionId: persistedSessionId || curThread?.nativeSessionId || null,
      summary: summary || curThread?.summary || "",
      lastError: finalStatus === "failed" ? result.error || "Run failed" : null,
      usage: usagePatch,
    }) : curThread;

    runEntry.curation?.finish(ownsThread && !ctx.flags.shuttingDown ? result : { status: "interrupted" },
      result.assistantText || runItems.filter(item => item.type === "assistant_message" && item.text &&
        (item.id === messageId || item.id.startsWith(messageId + "_"))).map(item => item.text).join("\n"));
    if (ownsThread && !runEntry.curation) ctx.specs.onWorkSettled(updatedThread, finishedRun);

    ctx.context.emitEvent({
      type: "run_completed",
      threadId,
      runId,
      workspace: updatedThread?.workspace || updatedThread?.cwd,
      status: finalStatus,
      summary: summary || updatedThread?.summary || "",
      durationMs,
      error: result.error || null,
      run: finishedRun,
      thread: updatedThread,
    });

    if (!ownsThread) return finishedRun;

    // Check if a steering_restart was requested while cancelling this turn (a user stop always wins over it)
    if (!ctx.flags.shuttingDown && runEntry?.steeringRestartPending && !runEntry.cancelRequested) {
      const pendingSteer = runEntry.steeringRestartPending;
      runEntry.steeringRestartPending = null;
      await ctx.turns.executeFollowUpTurn(threadId, {
        message: pendingSteer.text,
        inputIntent: "steer",
        ...pendingSteer.overrides,
      });
      return finishedRun;
    }

    // Otherwise, if the run completed (or was interrupted without full thread cancel), drain next queued run!
    if (finalStatus === "completed" && !ctx.flags.shuttingDown) {
      await drainNextQueuedRun(threadId);
    }

    return finishedRun;
  }

  function drainNextQueuedRun(threadId) {
    if (ctx.activeRunByThread.has(threadId) || ctx.pendingTurnStartLocks.has(threadId)) return null;
    if (ctx.scopePolicy.dispatchBypass({ threadId })) return null;
    ctx.pendingTurnStartLocks.add(threadId);
    try {
      if (ctx.scopePolicy.dispatchBypass({ threadId })) return null;
      return startNextQueuedRun(threadId);
    } finally {
      ctx.pendingTurnStartLocks.delete(threadId);
    }
  }

  function startNextQueuedRun(threadId) {
    if (ctx.updates.isUpdating()) return null;
    if (ctx.scopePolicy.dispatchBypass({ threadId })) return null;
    const queued = ctx.db.listQueuedRuns(threadId);
    if (!queued.length) return null;

    let nextRun = queued[0];
    let thread = ctx.db.getThread(threadId, { includeQueue: false });
    if (!thread) return null;
    const queuedMode = nextRun.meta?.orchestrationMode || ctx.scopePolicy.readConversationPolicy(ctx.scopePolicy.threadPolicyRoot(thread)).orchestrationMode;
    const queuedIntent = nextRun.meta?.executionIntent;
    const queuedPreset = nextRun.meta?.nextPresetKey ?? thread.presetKey;
    const curator = ctx.specs.isCuratorThread(thread, nextRun);
    if (curator) {
      const workspace = thread.meta?.projectRoot || thread.workspace || thread.cwd;
      if (!ctx.db.isProjectSpecEnabled(workspace) || ctx.specs.curationStatus(workspace).running) return null;
      nextRun = ctx.db.upsertRun({ id: nextRun.id, threadId, role: "curator", ...curatorRestrictions(nextRun.provider) });
    }
    if ((nextRun.meta?.followThreadPreset || nextRun.meta?.nextPresetKey) && queuedPreset && !thread.isNativeHost) {
      const settings = ctx.db.getSettings(thread.meta?.projectRoot || thread.workspace || thread.cwd);
      const presets = settings?.presets || {};
      if (Object.hasOwn(presets, queuedPreset)) {
        const refreshed = resolveRoleTarget({
          role: curator ? "curator" : thread.role,
          presetKey: queuedPreset,
          presets,
          customProviders: settings?.customProviders || [],
          catalog: ctx.flags.cachedCatalog,
          deletedPresets: settings.deletedPresets,
          orchestrationMode: queuedMode,
          executionIntent: queuedIntent,
        });
        nextRun = ctx.db.upsertRun({
          id: nextRun.id,
          threadId,
          provider: refreshed.provider,
          model: refreshed.model,
          effort: refreshed.effort,
          permissionMode: refreshed.permissionMode,
          interactionMode: refreshed.interactionMode,
          meta: { ...nextRun.meta, resolvedModel: refreshed.model },
        });
      }
    }
    const previousProvider = thread.meta?.pendingHandoffFromProvider || thread.provider;
    const switched = nextRun.provider !== thread.provider || nextRun.provider !== previousProvider;
    const fresh = nextRun.meta?.freshContext;
    const hideExternalSession = shouldHideExternalSession(ctx.db, thread, thread.meta?.projectRoot || thread.workspace || thread.cwd);
    const reuseNativeSession = Boolean(thread.nativeSessionId) && !fresh && !switched && !hideExternalSession;
    const rawPrompt = nextRun.prompt;
    const prompt = nextRun.meta?.reviewSpec
      ? ctx.review.buildTurnPrompt(nextRun.meta.reviewSpec, thread.worktreePath || thread.cwd, nextRun.meta.reviewSpec.customPrompt)
      : rawPrompt;
    const effectivePrompt = !reuseNativeSession && !fresh
      ? ctx.turns.buildLocalContinuationPrompt(thread, previousProvider, nextRun.provider, prompt) : prompt;
    thread = ctx.db.upsertThread({ id: threadId, presetKey: queuedPreset, provider: nextRun.provider, model: nextRun.model, effort: nextRun.effort,
      permissionMode: nextRun.permissionMode, interactionMode: nextRun.interactionMode,
      ...(curator ? { role: "curator", isolation: "shared" } : {}),
      ...((switched || fresh || (hideExternalSession && !thread.isNativeHost)) ? { nativeSessionId: null } : {}),
      ...((switched || fresh) ? { meta: { pendingHandoffFromProvider: null } } : {}),
    });

    // Record user_message item for the dequeued run
    ctx.db.upsertTurnItem({
      id: `item_user_${nextRun.id}`,
      threadId,
      runId: nextRun.id,
      type: "user_message",
      role: "user",
      text: nextRun.prompt,
      status: "completed",
      meta: { dequeued: true },
    });

    if (ctx.scopePolicy.dispatchBypass({ threadId })) return null;
    ctx.db.upsertRun({
      id: nextRun.id,
      threadId,
      status: "starting",
      queuePosition: null,
      meta: { orchestrationMode: queuedMode },
    });

    ctx.context.emitEvent({
      type: "queue_updated",
      threadId,
      workspace: thread.workspace || thread.cwd,
      queue: ctx.db.listQueuedRuns(threadId),
    });

    startEngineExecution({
      thread,
      run: nextRun,
      effectivePrompt,
      reuseNativeSession,
      ephemeral: hideExternalSession,
    });
    return nextRun;
  }

  return {
    drainNextQueuedRun,
    recoverCheckpoint,
    recoverStaleStateOnStartup,
    startEngineExecution,
  };
}
