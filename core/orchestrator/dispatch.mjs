import { setTimeout as delay } from "node:timers/promises";
import { readPlanDocument, specSelection } from "../spec-context.mjs";
import { buildAgyPinnedModelId, isInheritedModel, splitAgyModelVariant, swarmMemberName } from "../catalog.mjs";
import { readNativeSwarmSnapshot, readNativeTranscriptPulse, resolveDefaultAppDataDir } from "../engines/agy-native.mjs";
import { nativePath } from "../storage-paths.mjs";
import { cleanupWorktree, createIsolatedWorktree, getRepoRoot } from "../worktree.mjs";
import {
  normalizeProjectPath,
  projectPathKey,
  isIsolatedWorktreePath,
  resolveEphemeralFlag,
  shouldHideExternalSession,
  makeId,
  summarizeTitle,
  summarizeOutput,
  isThreadBusyStatus,
  enrichThreadForClient,
  deriveCleanMemberName,
  buildExternalWaitHint,
  isExternalTaskRunning,
} from "./helpers.mjs";

const FINAL_REPORT_LIMIT = 4000;
const BATCH_REPORT_BUDGET = 12000;
const ADVISORY_ROLES = new Set(["advisor", "design", "research", "curator"]);
const reportLimit = role => ADVISORY_ROLES.has(role) ? 6000 : FINAL_REPORT_LIMIT;

// In-process only (never serialisable from MCP/RPC input): a batch hands its pre-resolved repo root to each item.
const BATCH_CONTEXT = Symbol("batchContext");

/** Read-only evidence paths travel next to the spec selection until spec-context owns them. */
export function readPathsSelection(params = {}) {
  const readPaths = Array.isArray(params.readPaths)
    ? [...new Set(params.readPaths.filter(item => typeof item === "string" && item.trim()).map(item => item.trim()))] : [];
  return readPaths.length ? { readPaths } : {};
}

/** Cut a report to `limit` chars and describe how to read the rest through thread_read({ itemId, textOffset }). */
export function clipFinalReport(report, limit = FINAL_REPORT_LIMIT) {
  if (typeof report?.finalReport !== "string" || report.finalReport.length <= limit) return report;
  return { ...report, finalReport: report.finalReport.slice(0, limit), finalReportTruncated: true,
    finalReportTotalLength: report.finalReportTotalLength ?? report.finalReport.length,
    itemId: report.itemId ?? null, nextTextOffset: limit };
}

const REPORT_KEYS = ["finalReport", "finalReportTruncated", "finalReportTotalLength", "itemId", "nextTextOffset"];
function withoutReport(result) {
  if (!result || typeof result !== "object" || !("finalReport" in result)) return result;
  const rest = { ...result };
  for (const key of REPORT_KEYS) delete rest[key];
  return rest;
}

const TASK_ACTIVE_RUN_STATUSES = new Set(["starting", "preparing", "running", "waiting", "waiting_approval", "waiting_input"]);

export function createDispatchModule(ctx) {
  const nativeHandoffs = new Map();
  let handoffSequence = 0;

  function lastAssistantItem(threadId, runId) {
    if (!threadId) return null;
    return ctx.db.listTurnItems({ threadId, ...(runId ? { runId } : {}), view: "last_assistant", limit: 1, tail: true })[0] || null;
  }

  /** A finished run's card summary prefers its last non-empty message segment over the full concatenation. */
  function runSummary(threadId, run) {
    const finished = ["completed", "failed", "interrupted"].includes(run?.status);
    if (finished && typeof run.meta?.summary === "string") return run.meta.summary;
    const segment = finished ? String(lastAssistantItem(threadId, run.id)?.text || "").trim() : "";
    return summarizeOutput(segment || run?.assistantText);
  }

  /** Full final answer for a finished turn: external runs keep assistantText, native child sessions only have items. */
  function finalReportFields({ threadId, runId, run, role }, limit) {
    const item = lastAssistantItem(threadId, runId);
    const runText = String(run?.assistantText || "");
    const text = runText.trim() ? runText : String(item?.text || "");
    const itemId = item && item.text === text ? item.id : runText && run?.id ? `report:${run.id}` : null;
    limit ??= reportLimit(run?.role || run?.meta?.role || role ||
      (threadId && ctx.db.getThread(threadId, { includeQueue: false })?.role));
    return clipFinalReport({ finalReport: text, ...(itemId ? { itemId } : {}) }, limit);
  }

  function findNativeHandoff({ handoffId = "", rootConversationId = "", conversationId = "", presetKey = "", swarmName = "", label = "", nativeKind = "",
    role = "", unboundWorkspace = "", includeClaimed = false, requireUnique = false, matchesToolArgs } = {}) {
    const rootKey = String(rootConversationId || "").toLowerCase();
    const convKey = String(conversationId || "").toLowerCase();
    const labelKey = String(label || "").trim().toLowerCase();
    const matches = [...nativeHandoffs.values()].filter(ticket =>
      (includeClaimed || !ticket.claimedAt) && (!ticket.expiresAt || ticket.claimedAt || ticket.expiresAt > Date.now()) &&
      (!handoffId || ticket.handoffId === handoffId) &&
      (!rootKey || ticket.rootConversationId.toLowerCase() === rootKey ||
        (!ticket.rootConversationId && unboundWorkspace && projectPathKey(ticket.repoRoot) === projectPathKey(unboundWorkspace))) &&
      (!convKey || String(ticket.conversationId || "").toLowerCase() === convKey) &&
      (!presetKey || ticket.presetKey === presetKey) &&
      (!labelKey || String(ticket.label || "").trim().toLowerCase() === labelKey) &&
      (!nativeKind || ticket.nativeKind === nativeKind) &&
      (!role || ticket.role === role) &&
      (!matchesToolArgs || matchesToolArgs(ticket.hostAction)) &&
      (!swarmName || ticket.swarmName.toLowerCase() === String(swarmName).toLowerCase()));
    if (requireUnique && matches.length !== 1) return null;
    return matches.sort((a, b) => b.sequence - a.sequence)[0] || null;
  }

  function createNativeHostHandoff({ params = {}, resolved, rootConversationId = "", role = "executor", brief = "", cwd = "", repoRoot = "", activeMode, curation } = {}) {
    if (resolved?.provider !== "antigravity") return null;
    // An already-resident Swarm member is only reachable through the host board, never through a managed ACP/agentapi turn.
    const existingSwarmMember = params.existingSwarmMember === true;
    const settings = ctx.db.getSettings(repoRoot);
    const acpMode = params.antigravityAcpMode || settings.antigravityAcpMode || "off";
    if (acpMode === "api_key" && !existingSwarmMember) return null;
    const resolvedPresetKey = resolved.routing?.requestedPresetKey || params.presetKey || "";
    const preset = settings.presets?.[resolvedPresetKey] || {};
    const normalizedRole = resolved.role === "curator" ? "curator" :
      preset.group === "reviewer" ? "review" : preset.group || role || "executor";
    const curator = normalizedRole === "curator";
    // Validate only: the plan body reaches the child once, privately, through PreInvocation (nativeChildPlaybook).
    const plan = readPlanDocument({ cwd, repoRoot, planPath: params.planPath });
    const handoffId = makeId("hnd");
    const requestedModel = resolved.model;
    const coarseModel = isInheritedModel(requestedModel) ? "inherit" : splitAgyModelVariant(requestedModel).model.toLowerCase();
    const resident = params.multiTurn === true || params.persistSession === true || params.nativeResident === true;
    const nativeKind = !existingSwarmMember && (isInheritedModel(requestedModel) || ["pro", "flash", "flash_lite"].includes(coarseModel)) && !resident
      ? "subagent" : "swarm";
    const residentName = existingSwarmMember ? String(params.memberName || "").trim() : "";
    let swarmName = residentName || swarmMemberName(resolvedPresetKey || params.memberName || normalizedRole);
    if (!swarmName || ["all", "coordinator"].includes(swarmName)) swarmName = "tower-agent";
    const label = preset.label || preset.title || resolvedPresetKey || normalizedRole;
    const rawTask = String(brief || "").trim();
    let nativeBrief = rawTask;
    if (curator) {
      nativeBrief = `[AgentTower Curation Ticket #${handoffId}]\n${nativeBrief}`;
      nativeBrief += "\n\n仅做只读梳理，严禁改写任何文件或执行命令。回复末尾必须附唯一一个以 ```agent-tower-spec-proposal 开头的完整代码块。";
      if (nativeKind === "swarm") nativeBrief += "向 @coordinator 发送 [done] 消息，消息末尾附同一个完整代码块，再调用 swarm_wait。";
    }
    if (normalizedRole === "advisor" && nativeKind === "swarm") {
      nativeBrief += "\n\n完成独立盲评后向 @coordinator 发 `@coordinator [done]`，随后调用 swarm_wait；不要先读他人黑板。";
    }
    if (plan?.relPath) nativeBrief += `\n\n定稿规划：${plan.relPath}（已由宿主注入，若未见 <agent_tower_plan> 请直接读取该文件）`;
    let tool;
    let args;
    let residentConversationId;
    let boardHead;
    if (nativeKind === "subagent") {
      tool = "invoke_subagent";
      args = { TypeName: curator ? "research" : "self", Role: label, Model: coarseModel,
        Workspace: resolved.isolation === "worktree" ? "share" : "inherit", Prompt: nativeBrief };
    } else {
      const cachedSnapshot = ctx.latestSwarmSnapshots.get(rootConversationId) ||
        ctx.latestSwarmSnapshots.get(String(rootConversationId).toLowerCase());
      const liveSnapshot = rootConversationId ? readNativeSwarmSnapshot({
        conversationId: rootConversationId,
        appDataDir: resolveDefaultAppDataDir(params.appDataDir || ctx.hostContext.appDataDir, ctx.hostSync.buildHostEnvForDriver()),
      }) : null;
      const snapshot = liveSnapshot?.found ? liveSnapshot : cachedSnapshot;
      if (liveSnapshot?.found) ctx.latestSwarmSnapshots.set(liveSnapshot.rootConversationId, liveSnapshot);
      boardHead = Number(snapshot?.head || 0);
      // Any live (non-killed) member with this name is reused via @mention, whatever its waiting/working/stopped state.
      const liveMember = snapshot?.members?.find(member => String(member.name || "").toLowerCase() === swarmName.toLowerCase() && !member.killed);
      if (liveMember || existingSwarmMember) {
        if (liveMember?.name) swarmName = liveMember.name;
        tool = "post_message";
        args = { text: `@${swarmName} ${nativeBrief}` };
        residentConversationId = liveMember?.conversation_id || params.conversationId || undefined;
        const previous = residentConversationId && findNativeHandoff({ rootConversationId,
          conversationId: residentConversationId, nativeKind, includeClaimed: true });
        const thread = previous && ctx.hostSync.findThreadByHostConversationId(residentConversationId);
        if (thread && !previous.finishedStatus) {
          const prior = nativeTaskStatus({ ticket: previous, thread }, {});
          if (prior.workState === "result_available") previous.finishedStatus = prior;
        }
      } else {
        tool = "swarm";
        args = { action: "add", name: swarmName, model: buildAgyPinnedModelId(requestedModel, resolved.effort),
          workspace: resolved.isolation === "worktree" ? "share" : "inherit", brief: nativeBrief };
      }
    }
    const hostPrompt = `${curator ? `[AgentTower Curation Ticket #${handoffId}]\n` : ""}请执行宿主原生派遣票据 #${handoffId}：调用 ${tool}，参数 ${JSON.stringify(args)}。严禁调用 agentapi new-conversation 或 agy acp。`;
    const hostAction = { handoffId, presetKey: resolvedPresetKey, label, role: normalizedRole, nativeKind, tool, args, hostPrompt };
    const ticket = { handoffId, rootConversationId: String(rootConversationId || ""), presetKey: resolvedPresetKey,
      label, role: normalizedRole, nativeKind, swarmName, requestedModel, cwd: cwd || "", repoRoot: repoRoot || "",
      ...specSelection(params), ...readPathsSelection(params),
      temporaryOverride: Boolean(resolved.routing?.temporaryOverride),
      planPath: plan?.relPath || "", rawTask, brief: nativeBrief, hostAction, sequence: ++handoffSequence, createdAt: Date.now(),
      // Board cursor at dispatch time: only posts after it belong to this round (resident members are re-dispatched).
      ...(nativeKind === "swarm" ? { boardHead, residentConversationId } : {}) };
    if (curator) ctx.specs.issueNativeCuration(ticket, { ...curation, residentConversationId, boardHead });
    nativeHandoffs.set(handoffId, ticket);
    if (curator && ticket.rootConversationId && ctx.hostSync.nativeTranscriptAvailable(ticket.rootConversationId)) {
      void ctx.hostSync.syncNativeHostConversation(ticket.rootConversationId, { workspace: repoRoot }).catch(error => ctx.log(error.message));
    }
    while (nativeHandoffs.size > 256) {
      const oldest = [...nativeHandoffs.values()].find(item => item.role !== "curator");
      if (!oldest) break;
      nativeHandoffs.delete(oldest.handoffId);
    }
    return { ok: true, bypassed: false, status: "waiting_host_dispatch", code: "HOST_DISPATCH_REQUIRED",
      handoffId, nativeKind, presetKey: resolvedPresetKey, role: normalizedRole, hostAction, hostActions: [hostAction],
      ...(curator ? { runId: ticket.runId } : {}),
      ...(ticket.temporaryOverride ? { temporaryOverride: true } : {}),
      summary: `待宿主执行原生派遣票据 #${handoffId}（${tool} -> ${resolvedPresetKey || swarmName}）`, activeMode: activeMode || ctx.scopePolicy.getActiveModeSummary({ conversationId: rootConversationId, workspace: repoRoot }) };
  }

  function claimNativeHandoff({ rootConversationId, presetKey, swarmName, label, nativeKind, conversationId, curationPrompt, invocation = false,
    swarmState = "", freshOutput = false }) {
    if (!rootConversationId) return null;
    const existing = conversationId && findNativeHandoff({ rootConversationId, conversationId, nativeKind, includeClaimed: true });
    // A waiting Swarm member woken for a second job must bind the newer unclaimed ticket (new brief / planPath)
    // instead of replaying the ticket its conversation claimed last time.
    const member = existing && nativeKind === "swarm"
      ? { presetKey: presetKey || existing.presetKey || "", swarmName: swarmName || existing.swarmName || "" }
      : { presetKey, swarmName };
    const ticket = (label && (!existing || nativeKind === "swarm") ? findNativeHandoff({ rootConversationId, ...member, label, nativeKind }) : null) ||
      (!existing || (nativeKind === "swarm" && (member.presetKey || member.swarmName)) ? findNativeHandoff({ rootConversationId, ...member, nativeKind, requireUnique: !member.presetKey && !member.swarmName }) : null);
    if (!ticket || (existing && ticket.sequence < existing.sequence)) return existing || null;
    if (ticket.role === "curator" && nativeKind === "subagent" &&
        curationPrompt !== ticket.hostAction.args.Prompt) return existing || null;
    if (ticket.role === "curator" && nativeKind === "swarm" && !swarmName && !member.presetKey) return existing || null;
    if (ticket.role === "curator" && (!conversationId || !(
      ticket.admittedAt || (ticket.residentConversationId?.toLowerCase() === conversationId.toLowerCase() &&
        (invocation || freshOutput || ["working", "running"].includes(String(swarmState).toLowerCase())))
    ))) return existing || null;
    if (ticket.role === "curator" && !ctx.specs.claimNativeCuration(ticket, conversationId)) return existing || null;
    ticket.claimedAt = Date.now();
    ticket.conversationId = conversationId || "";
    return ticket;
  }

  function delegateWaitTimeout(params, settings) {
    const mode = String(params.mode || settings.defaultMode || "async").toLowerCase();
    return mode === "wait" || mode === "sync" ? Math.max(1000, Number(params.timeoutMs) || 600000) : 0;
  }

  function findReusableRoleThread({ rootConversationId, repoRoot, role, presetKey, memberName, provider }, roster) {
    if (!rootConversationId) return null;
    const members = roster ?? ctx.db.listRoleThreads(repoRoot, role, rootConversationId);
    return members.find(t => !t.archived && !t.isNativeHost && !t.meta?.ephemeral && !t.worktreePath && t.isolation !== "worktree" && !t.meta?.targetWorktreeId &&
      !isThreadBusyStatus(t.status) && !ctx.activeRunByThread.has(t.id) && !ctx.pendingTurnStartLocks.has(t.id) &&
      (presetKey
        ? t.presetKey === presetKey || (!t.presetKey && t.provider === provider && (t.meta?.baseMemberName || t.meta?.memberName) === memberName)
        : t.provider === provider && (t.meta?.baseMemberName || t.meta?.memberName) === memberName) && !ctx.db.listQueuedRuns(t.id).length);
  }

  function allocateRoleMember(scope, allowReuse) {
    const roster = scope.rootConversationId ? ctx.db.listRoleThreads(scope.repoRoot, scope.role, scope.rootConversationId) : [];
    let existing = allowReuse && findReusableRoleThread(scope, roster);
    // New work orders keep the idle member card but start a clean native session unless explicitly continued.
    if (existing && scope.continueSession !== true &&
      (existing.nativeSessionId || existing.meta?.pendingHandoffFromProvider || existing.meta?.usageReported ||
        Object.values(existing.usage || {}).some((value) => value))) {
      existing = ctx.db.upsertThread({
        id: existing.id,
        nativeSessionId: null,
        usage: {
          inputTokens: 0,
          cachedTokens: 0,
          reasoningTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          contextUsed: 0,
          contextLimit: existing.usage?.contextLimit || 0,
        },
        meta: { ...existing.meta, pendingHandoffFromProvider: null, usageReported: false },
      });
    }
    if (existing) return { existing, memberName: existing.meta.memberName || scope.memberName };
    const names = new Set(roster.filter(t => !t.meta?.ephemeral).map(t => t.meta?.memberName));
    let memberName = scope.memberName;
    for (let n = 2; names.has(memberName); n++) memberName = `${scope.memberName}-${n}`;
    return { existing: null, memberName };
  }

  async function waitForDelegateResult(base, remainingMs, { includeReport = true } = {}) {
    const { threadId, runId } = base;
    const isTerminal = run => ["completed", "failed", "interrupted"].includes(run?.status);
    const isBlocked = t => (!runId || t?.activeRunId === runId) && ["waiting_approval", "waiting_input"].includes(t?.status);
    const { timedOut } = await ctx.context.withSynchronousWait(remainingMs > 0 && (runId || threadId), () => ctx.context.waitForCondition(() => {
      const cur = ctx.db.getThread(threadId, { includeQueue: false });
      return isBlocked(cur) || (runId ? isTerminal(ctx.db.getRun(runId)) : cur && ctx.queries.computeWorkState(cur) === "result_available");
    }, remainingMs, 400));
    const latest = ctx.db.getThread(threadId, { includeQueue: false });
    const run = runId && ctx.db.getRun(runId);
    const workState = runId ? (isTerminal(run) ? "result_available" : "working") : ctx.queries.computeWorkState(latest);
    const report = includeReport !== false && (runId ? isTerminal(run) : workState === "result_available")
      ? finalReportFields({ threadId, runId, run, role: latest?.role }) : {};
    return {
      ...withoutReport(base), childThreadId: threadId,
      provider: run?.provider || base.provider, model: run?.model || base.model,
      effort: run?.effort || base.effort, isolation: base.isolation || latest?.isolation,
      status: isBlocked(latest) ? latest.status : run?.status || base.status,
      workState,
      waitTimedOut: timedOut, summary: runId ? runSummary(threadId, run) : latest?.summary || "",
      error: (runId ? run?.error : latest?.lastError) || null, usage: (runId ? run?.usage : latest?.usage) || {},
      pendingRequests: ctx.db.listPendingRequests({ threadId }).filter(r => !runId || r.runId === runId),
      ...report,
    };
  }

  const reportOpts = params => ({ includeReport: params.includeReport !== false });

  async function assertCuratorSpecEnabled(params) {
    ctx.specs.assertSpecEnabled(await ctx.queries.resolveRepoRootCached(ctx.scopePolicy.executionRoot(params)));
  }

  async function delegateTask(params = {}) {
    const result = await dispatchWithReceipt(params);
    // Receipts are durable. Render the command for the current switch and installation only on return.
    if (!result?.taskId || result.waitTimedOut === false || !isExternalTaskRunning(result)) return result;
    const enabled = ctx.db.getSettings().backgroundExternalWait === true;
    return enabled ? { ...result, ...buildExternalWaitHint([result.taskId], { enabled, dataDir: ctx.dataDir }) } : result;
  }

  async function dispatchWithReceipt(params) {
    ctx.scopePolicy.explicitExecutionRoot(params);
    params = ctx.scopePolicy.withDispatchConversation(params);
    if (params.role === "curator") await assertCuratorSpecEnabled(params);
    const bypass = ctx.scopePolicy.dispatchBypass(params);
    if (bypass) return bypass;
    const reqKey = String(params.clientRequestId ?? "").trim();
    if (!reqKey) return delegateTaskCore({ ...params, clientRequestId: undefined });
    const flightKey = `delegateTask:${reqKey}`;
    const waitMs = delegateWaitTimeout(params, ctx.db.getSettings());
    const deadline = Date.now() + (waitMs || 10000);
    const pending = { status: "pending", ownerPid: process.pid, threadId: makeId("thr"), taskId: params.taskId || makeId("task"), runId: makeId("run") };
    async function dispatchOnce() {
      const root = params[BATCH_CONTEXT]?.root || await ctx.queries.resolveRepoRootCached(ctx.scopePolicy.executionRoot(params));
      while (true) {
        const denied = ctx.scopePolicy.dispatchBypass(params);
        if (denied) return denied;
        if (ctx.db.claimCommandReceipt(reqKey, pending, "delegateTask", root)) break;
        const receipt = ctx.db.getCommandReceipt(reqKey, "delegateTask");
        if (!receipt) continue;
        const remainingMs = Math.max(0, deadline - Date.now());
        if (receipt.status !== "pending" || !receipt.ownerPid) {
          if (receipt.code === "HOST_DISPATCH_REQUIRED") return receipt;
          if (waitMs && receipt.waitTimedOut === undefined) return waitForDelegateResult(receipt, remainingMs, reportOpts(params));
          if (params.includeReport === false) return withoutReport(receipt);
          if (typeof receipt.finalReport !== "string" || receipt.finalReport.length <= FINAL_REPORT_LIMIT) return receipt;
          const role = receipt.runId && ctx.db.getRun(receipt.runId)?.role;
          return clipFinalReport(receipt, reportLimit(role || ctx.db.getThread(receipt.threadId, { includeQueue: false })?.role));
        }
        const t = ctx.db.getThread(receipt.threadId, { includeQueue: false });
        if (t) {
          if (waitMs) return waitForDelegateResult(receipt, remainingMs, reportOpts(params));
          return { taskId: receipt.taskId, childThreadId: t.id, threadId: t.id, runId: receipt.runId, status: t.status, provider: t.provider, model: t.model };
        }
        try { process.kill(receipt.ownerPid, 0); } catch (err) {
          if (err.code === "ESRCH" && ctx.db.releaseCommandReceipt(reqKey, receipt)) continue;
        }
        if (!remainingMs) {
          if (waitMs) return waitForDelegateResult(receipt, 0, reportOpts(params));
          return { status: "pending", taskId: receipt.taskId, threadId: receipt.threadId, runId: receipt.runId };
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(50, remainingMs)));
      }
      try {
        const result = await delegateTaskCore({ ...params, clientRequestId: reqKey }, pending);
        if (result.bypassed) ctx.db.releaseCommandReceipt(reqKey, pending);
        else if (result.code === "HOST_DISPATCH_REQUIRED") ctx.db.saveCommandReceipt(reqKey, "delegateTask", result);
        return result;
      }
      catch (err) { ctx.db.releaseCommandReceipt(reqKey, pending); throw err; }
    }
    if (ctx.inFlightClientRequests.has(flightKey)) {
      return waitMs ? dispatchOnce() : ctx.inFlightClientRequests.get(flightKey);
    }
    const flight = dispatchOnce().finally(() => ctx.inFlightClientRequests.delete(flightKey));
    ctx.inFlightClientRequests.set(flightKey, flight);
    return flight;
  }

  function dispatchCurator(params, source, beforeStart) {
    return ctx.updates.runWrite("dispatchCurator", params,
      () => delegateTaskCore({ ...params, role: "curator", _skipInferConversation: true }, undefined, { source, beforeStart }));
  }

  // v0.3.10: lightweight snapshot kept on the run so the Studio "工区" history survives worktree removal.
  function worktreeRunMeta(info, repoRoot) {
    if (!info?.worktreePath) return {};
    return { worktree: { id: info.worktreeId || info.id || "", branch: info.branch || "", worktreePath: info.worktreePath, repoRoot: info.repoRoot || repoRoot || "" } };
  }

  async function createRequiredWorktree(options, rootConversationId) {
    const phase = { type: "worktree_preparation", rootConversationId, threadId: options.threadId,
      workspace: options.workspace, title: options.taskSlug };
    ctx.context.emitEvent({ ...phase, active: true });
    try {
      return await createIsolatedWorktree(options);
    } catch (wtErr) {
      const rawMessage = wtErr?.message || String(wtErr);
      const suffix = "（已拒绝退回原工作目录执行）";
      const message = rawMessage.endsWith(suffix) ? rawMessage : `${rawMessage}${suffix}`;
      throw Object.assign(new Error(message, { cause: wtErr }), {
        code: typeof wtErr?.code === "string" && wtErr.code ? wtErr.code : "WORKTREE_CREATE_FAILED",
      });
    } finally {
      ctx.context.emitEvent({ ...phase, active: false });
    }
  }

  async function delegateTaskCore(params = {}, claim, curation) {
    const rawTask = String(params.task ?? params.prompt ?? params.message ?? "").trim();
    if (!rawTask) {
      throw new Error("delegateTask 需要非空的 task 任务描述");
    }

    const rootConversationId = ctx.scopePolicy.policyRoot(params);
    const policy = ctx.scopePolicy.readConversationPolicy(rootConversationId);
    let orchestrationMode = policy.orchestrationMode;
    const executionIntent = params.executionIntent;
    if (executionIntent && !["read", "write"].includes(executionIntent)) {
      throw Object.assign(new Error("executionIntent 仅支持 read 或 write"), { code: "INVALID_EXECUTION_INTENT" });
    }

    const batch = params[BATCH_CONTEXT];
    const baseWorkspace = ctx.scopePolicy.executionRoot(params);
    let repoRoot = curation ? baseWorkspace : batch?.base === baseWorkspace ? batch.root : (await getRepoRoot(baseWorkspace)) || baseWorkspace;

    let effectiveParentThreadId = params.parentThreadId || null;
    if (!effectiveParentThreadId && (params.parentConversationId || params.conversationId)) {
      const parentHost = ctx.hostSync.findThreadByHostConversationId(params.parentConversationId || params.conversationId);
      if (parentHost) effectiveParentThreadId = parentHost.id;
    }
    if (!params.cwd && !params.workspace && effectiveParentThreadId) {
      const pThread = ctx.db.getThread(effectiveParentThreadId, { includeQueue: false });
      const pRoot = pThread?.meta?.projectRoot || pThread?.workspace;
      if (pRoot && !isIsolatedWorktreePath(pRoot)) {
        repoRoot = pRoot;
      }
    }
    repoRoot = normalizeProjectPath(repoRoot);
    const validBatchTarget = () => batch?.mode === orchestrationMode && batch.projectKey === projectPathKey(repoRoot) &&
      batch.revision === ctx.db.getProjectRoster(repoRoot).rosterRevision;
    const resolveTarget = curation ? ctx.catalogSettings.resolveCuratorTarget : ctx.catalogSettings.resolveEffectiveTarget;
    let resolved = validBatchTarget() ? batch.resolved : await resolveTarget({
      ...params, workspace: repoRoot, role: params.role || "executor", orchestrationMode,
      allowDisabledPreset: Boolean(params.presetKey) && params.allowDisabledPreset === true,
    });
    const rechecked = !curation && ctx.scopePolicy.dispatchBypass(params);
    if (rechecked) return rechecked;
    const nativeTarget = () => resolved.provider === "antigravity" &&
      (params.antigravityAcpMode || ctx.db.getSettings(repoRoot).antigravityAcpMode) !== "api_key";
    const issueNative = () => createNativeHostHandoff({ params, resolved, rootConversationId, role: params.role || "executor",
      brief: rawTask, cwd: baseWorkspace, repoRoot, curation: { source: curation?.source, ticketTtlMs: params.ticketTtlMs } });
    if (nativeTarget()) {
      if (curation?.beforeStart && !await curation.beforeStart(true)) return null;
      return issueNative();
    }
    if (resolved.role !== "curator") readPlanDocument({ cwd: baseWorkspace, repoRoot, planPath: params.planPath });

    let threadId = claim?.threadId;
    const taskId = claim?.taskId || params.taskId || makeId("task");
    const title = params.title ? String(params.title).trim() : summarizeTitle(rawTask, "Delegated Subagent");

    let effectiveIsolation = resolved.isolation;
    let worktreeInfo = null;
    let worktreeMs = null;
    if (effectiveIsolation === "worktree") {
      threadId ||= makeId("thr");
      const wtStart = Date.now();
      worktreeInfo = await createRequiredWorktree({
        cwd: baseWorkspace,
        workspace: repoRoot,
        threadId,
        taskSlug: title,
        branch: params.branch || params.workspaceStrategy?.branch,
        baseRef: params.baseRef || params.workspaceStrategy?.baseRef || "HEAD",
      }, rootConversationId);
      worktreeMs = Math.max(0, Date.now() - wtStart);
    }

    const afterWorktreeBypass = !curation && ctx.scopePolicy.dispatchBypass(params);
    if (afterWorktreeBypass) {
      if (worktreeInfo?.worktreePath) await cleanupWorktree({ worktreePath: worktreeInfo.worktreePath, repoRoot, force: true }).catch(() => {});
      return afterWorktreeBypass;
    }
    try {
      const currentPolicy = ctx.scopePolicy.readConversationPolicy(rootConversationId);
      const currentBypass = !curation && ctx.scopePolicy.dispatchBypass(params);
      if (currentBypass) {
        if (worktreeInfo?.worktreePath) await cleanupWorktree({ worktreePath: worktreeInfo.worktreePath, repoRoot, force: true }).catch(() => {});
        return currentBypass;
      }
      orchestrationMode = currentPolicy.orchestrationMode;
      if (!validBatchTarget()) resolved = await resolveTarget({
        ...params,
        workspace: repoRoot,
        role: params.role || "executor",
        presetKey: resolved.routing?.requestedPresetKey || params.presetKey,
        orchestrationMode,
        executionIntent: params.executionIntent,
        allowDisabledPreset: Boolean(params.presetKey) && params.allowDisabledPreset === true,
      });
      if (nativeTarget()) {
        if (worktreeInfo?.worktreePath) await cleanupWorktree({ worktreePath: worktreeInfo.worktreePath, repoRoot, force: true }).catch(() => {});
        if (curation?.beforeStart && !await curation.beforeStart(true)) return null;
        return issueNative();
      }
      if (resolved.isolation !== effectiveIsolation) {
        if (worktreeInfo?.worktreePath && resolved.isolation !== "worktree") {
          await cleanupWorktree({ worktreePath: worktreeInfo.worktreePath, repoRoot, force: true }).catch(() => {});
          worktreeInfo = null;
          worktreeMs = null;
        }
        effectiveIsolation = resolved.isolation;
      }
      if (effectiveIsolation === "worktree" && !worktreeInfo) {
        threadId ||= makeId("thr");
        const wtStart = Date.now();
        worktreeInfo = await createRequiredWorktree({
          cwd: baseWorkspace, workspace: repoRoot, threadId, taskSlug: title,
          branch: params.branch || params.workspaceStrategy?.branch,
          baseRef: params.baseRef || params.workspaceStrategy?.baseRef || "HEAD",
        }, rootConversationId);
        worktreeMs = Math.max(0, Date.now() - wtStart);
      }
    } catch (error) {
      if (worktreeInfo?.worktreePath) await cleanupWorktree({ worktreePath: worktreeInfo.worktreePath, repoRoot, force: true }).catch(() => {});
      throw error;
    }
    if (curation?.beforeStart && !await curation.beforeStart(false)) return null;
    if (resolved.role === "curator") ctx.specs.assertCuratorAvailable(repoRoot);
    const execCwd = nativePath(worktreeInfo?.worktreePath || (resolved.role === "curator" ? repoRoot : baseWorkspace));
    const isDisposableThread = resolveEphemeralFlag(params, [baseWorkspace, repoRoot, execCwd]);
    const settings = ctx.db.getSettings(repoRoot);
    const selection = specSelection(params);
    const activePresets = settings.presets;
    const selectedPreset = resolved.routing?.requestedPresetKey ? activePresets[resolved.routing.requestedPresetKey] : null;
    const effectiveRole = resolved.role || (selectedPreset?.group === "reviewer" ? "review" : selectedPreset?.group || params.role || "executor");
    const memberKey = resolved.routing?.requestedPresetKey;
    const baseMemberName = params.memberName || deriveCleanMemberName({ role: effectiveRole, presetKey: memberKey, provider: resolved.provider });
    // continueSession (or the legacy explicit freshContext: false) resumes the member's previous native session.
    const continueSession = params.freshContext !== true && (params.continueSession === true || params.freshContext === false);
    const { existing, memberName } = allocateRoleMember({ rootConversationId, repoRoot, role: effectiveRole,
      presetKey: memberKey, memberName: baseMemberName, provider: resolved.provider, continueSession },
      params.createNewThread !== true && params.forceNewThread !== true && effectiveIsolation !== "worktree" && !isDisposableThread);
    threadId = existing?.id || threadId || makeId("thr");
    const switched = existing && existing.provider !== resolved.provider;
    const hideExternalSession = isDisposableThread || shouldHideExternalSession(ctx.db, continueSession ? existing : null, repoRoot, params.persistSession);
    const freshSession = !continueSession || switched;
    const reuseNativeSession = !freshSession && !hideExternalSession && Boolean(existing?.nativeSessionId);
    const effectivePrompt = existing && continueSession && !reuseNativeSession
      ? ctx.turns.buildLocalContinuationPrompt(existing, existing.provider, resolved.provider, rawTask) : rawTask;

    const thread = ctx.db.upsertThread({
      id: threadId,
      taskId,
      parentThreadId: existing ? existing.parentThreadId : effectiveParentThreadId,
      parentConversationId: params.parentConversationId || params.conversationId || null,
      title,
      role: effectiveRole,
      presetKey: memberKey || existing?.presetKey || null,
      provider: resolved.provider,
      model: resolved.model,
      effort: resolved.effort,
      permissionMode: resolved.permissionMode,
      interactionMode: resolved.interactionMode,
      isolation: effectiveIsolation,
      status: "starting",
      nativeSessionId: freshSession || hideExternalSession ? null : undefined,
      ...(existing && freshSession ? {
        usage: {
          inputTokens: 0,
          cachedTokens: 0,
          reasoningTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          contextUsed: 0,
          contextLimit: existing.usage?.contextLimit || 0,
        },
      } : {}),
      summary: "", completedAt: null, startedAt: Date.now(), durationMs: 0,
      workspace: repoRoot,
      cwd: execCwd,
      worktreePath: worktreeInfo?.worktreePath || null,
      worktreeId: worktreeInfo?.worktreeId || null,
      branch: worktreeInfo?.branch || null,
      baseRef: worktreeInfo?.baseRef || null,
      meta: {
        projectRoot: repoRoot,
        ...(selection.targetPaths.length || existing?.meta?.targetPaths ? { targetPaths: selection.targetPaths } : {}),
        ...(effectiveRole === "curator" ? { triggerSource: curation?.source || "delegate" } : {}),
        memberName, baseMemberName,
        ...((selectedPreset?.label || existing?.meta?.memberLabel) ? { memberLabel: selectedPreset?.label || existing.meta.memberLabel } : {}),
        ...(isDisposableThread ? { ephemeral: true } : {}),
        externalSessionVisible: !hideExternalSession,
        ...(rootConversationId ? { rootConversationId } : {}),
        ...(worktreeInfo?.baseSha || worktreeInfo?.headSha ? { baseSha: worktreeInfo.baseSha || worktreeInfo.headSha } : {}),
        ...resolved.routing,
        orchestrationMode,
        ...(orchestrationMode === "relay" ? { executionIntent } : {}),
        ...(existing && freshSession ? { pendingHandoffFromProvider: null, usageReported: false } : {}),
      },
    });

    const enrichedThread = enrichThreadForClient(thread, { repoRootCache: ctx.repoRootCache, fallbackWorkspace: repoRoot });

    ctx.context.emitEvent({
      type: existing ? "thread_updated" : "thread_created",
      threadId,
      taskId,
      workspace: repoRoot,
      ...(rootConversationId ? { rootConversationId } : {}),
      thread: enrichedThread,
    });

    if (worktreeInfo) {
      ctx.context.emitEvent({
        type: "worktree_updated",
        threadId,
        workspace: repoRoot,
        worktree: worktreeInfo,
      });
    }

    const runId = claim?.runId || makeId("run");
    const run = ctx.db.upsertRun({
      id: runId,
      threadId,
      status: "starting",
      role: effectiveRole,
      provider: resolved.provider,
      model: resolved.model,
      effort: resolved.effort,
      permissionMode: resolved.permissionMode,
      interactionMode: resolved.interactionMode,
      prompt: rawTask,
      inputIntent: "delegate",
      meta: { taskId, title, ...resolved.routing, ...(params.inheritHostMcp === true ? { inheritHostMcp: true } : {}), ...(worktreeMs !== null ? { worktreeMs } : {}), ...worktreeRunMeta(worktreeInfo, repoRoot), ...selection, ...readPathsSelection(params), orchestrationMode, ...(orchestrationMode === "relay" ? { executionIntent } : {}) },
      cwd: execCwd,
    });

    ctx.db.upsertTurnItem({
      id: `item_user_${runId}`,
      threadId,
      runId,
      type: "user_message",
      role: "user",
      text: rawTask,
      status: "completed",
    });

    const execution = ctx.execution.startEngineExecution({
      thread,
      run,
      effectivePrompt,
      reuseNativeSession,
      ephemeral: hideExternalSession,
    });
    if (execution.bypassed) return execution;
    if (execution.started) await execution.started;

    const asyncResponse = {
      taskId,
      childThreadId: threadId,
      threadId,
      runId,
      provider: resolved.provider,
      model: resolved.model,
      effort: resolved.effort,
      isolation: effectiveIsolation,
      worktreeId: worktreeInfo?.worktreeId || null,
      worktreePath: worktreeInfo?.worktreePath || null,
      branch: worktreeInfo?.branch || null,
      status: "running",
      workState: "working",
      next: `Call task_status({ taskId: "${taskId}" }) or monitor live in AgentTower.`,
      activeMode: ctx.scopePolicy.getActiveModeSummary({ conversationId: rootConversationId, workspace: repoRoot }),
    };
    if (params.clientRequestId) ctx.db.saveCommandReceipt(params.clientRequestId, "delegateTask", asyncResponse);
    const waitMs = delegateWaitTimeout(params, settings);
    const response = waitMs
      ? await waitForDelegateResult({ ...asyncResponse, isolation: effectiveIsolation }, waitMs, reportOpts(params))
      : asyncResponse;
    if (params.clientRequestId) ctx.db.saveCommandReceipt(params.clientRequestId, "delegateTask", response);
    return response;
  }

  async function delegateParallelBatch(params = {}) {
    ctx.scopePolicy.explicitExecutionRoot(params);
    params = ctx.scopePolicy.withDispatchConversation(params);

    const tasks = Array.isArray(params.tasks) ? params.tasks : [];
    const bypass = ctx.scopePolicy.dispatchBypass(params);
    if (bypass) {
      for (const task of tasks) {
        if (task?.role !== "curator") continue;
        await assertCuratorSpecEnabled({ ...params, ...task, cwd: task.cwd ?? task.workspace ?? params.cwd });
      }
      return bypass;
    }
    const batchRoot = ctx.scopePolicy.policyRoot(params);
    if (tasks.length === 0) {
      throw new Error("delegateParallelBatch 需要至少包含 1 个任务的 tasks 数组");
    }

    if (tasks.length > 6 && params.allowLargeBatch !== true) throw new Error("单批最多 6 个任务，请拆分或显式传 allowLargeBatch: true");
    const tasksWithText = Array.from(tasks, (entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error(`delegateParallelBatch 第 ${index + 1} 项任务必须是对象`);
      }
      const { taskSuffix, ...item } = entry;
      const taskText = [item.task ?? params.sharedTask, taskSuffix]
        .map(value => typeof value === "string" ? value.trim() : "").filter(Boolean).join("\n\n");
      if (!taskText) throw new Error(`delegateParallelBatch 第 ${index + 1} 项任务为空，请提供 task 或顶层 sharedTask`);
      return { ...item, task: taskText };
    });
    const catalog = await ctx.catalogSettings.ensureCatalog();
    const batchId = makeId("batch");
    const mode = String(params.mode || "async").toLowerCase();
    const shouldWaitAll = mode === "wait_all" || mode === "wait" || mode === "sync";
    const timeoutMs = Math.max(2000, Number(params.timeoutMs) || 600000);

    const batchConversationId = batchRoot;

    const repoRoots = new Map();
    const prepared = [];
    for (const item of tasksWithText) {
      ctx.scopePolicy.explicitExecutionRoot(item);
      const merged = {
        ...item,
        cwd: item.cwd ?? item.workspace ?? params.cwd,
        workspace: item.workspace ?? params.workspace,
        parentThreadId: item.parentThreadId || params.parentThreadId,
        parentConversationId: item.parentConversationId || params.parentConversationId || batchConversationId,
        conversationId: item.conversationId || batchConversationId,
        planPath: item.planPath ?? params.planPath,
        continueSession: item.continueSession ?? params.continueSession,
        freshContext: item.freshContext ?? params.freshContext,
        ephemeral: item.ephemeral ?? params.ephemeral,
        persistSession: item.persistSession ?? params.persistSession,
        ...(item.readPaths ?? params.readPaths ? { readPaths: item.readPaths ?? params.readPaths } : {}),
        ...((item.includeReport ?? params.includeReport) === false ? { includeReport: false } : {}),
        _skipInferConversation: true,
        mode: shouldWaitAll ? "wait" : "async",
        timeoutMs,
      };
      const base = ctx.scopePolicy.executionRoot(merged);
      const mode = ctx.scopePolicy.readConversationPolicy(ctx.scopePolicy.policyRoot(merged)).orchestrationMode;

      if (!repoRoots.has(base)) repoRoots.set(base, await ctx.queries.resolveRepoRootCached(base));
      const root = repoRoots.get(base);
      const projectKey = projectPathKey(root);
      const revision = ctx.db.getProjectRoster(root).rosterRevision;
      const resolved = await ctx.catalogSettings.resolveEffectiveTarget({ ...merged, workspace: root, role: item.role || "executor", orchestrationMode: mode }, catalog);
      prepared.push({ ...merged, [BATCH_CONTEXT]: { base, root, projectKey, resolved, revision, mode } });
    }
    const launched = await Promise.all(prepared.map(item => delegateTask(item)));

    if (launched.every(r => r.bypassed && r.conversationId === launched[0].conversationId)) return launched[0];
    const allCompleted = launched.every((r) => r.status === "completed");
    // wait_all shares one report budget across the finished tasks.
    const reported = launched.filter(r => typeof r?.finalReport === "string").length;
    if (reported) {
      // Each result already applies its role limit, including replayed receipts.
      const share = Math.floor(BATCH_REPORT_BUDGET / reported);
      for (let i = 0; i < launched.length; i++) launched[i] = clipFinalReport(launched[i], share);
    }
    const uniqueRoots = [...new Set(repoRoots.values())];
    const batchWorkspace = params.workspace || params.cwd
      ? await ctx.queries.resolveRepoRootCached(ctx.scopePolicy.executionRoot(params))
      : (uniqueRoots.length === 1 ? uniqueRoots[0] : ctx.scopePolicy.configWorkspace(params, batchRoot));
    const hostActions = launched.flatMap(result => result.hostActions || []);
    return {
      batchId,
      mode: shouldWaitAll ? "wait_all" : "async",
      count: launched.length,
      allCompleted,
      tasks: launched,
      hostActions,
      activeMode: ctx.scopePolicy.getActiveModeSummary({ conversationId: batchRoot, ...(batchWorkspace ? { workspace: batchWorkspace } : {}) }),
      ...buildExternalWaitHint(launched.filter(r => isExternalTaskRunning(r)).map(r => r.taskId).filter(Boolean), {
        enabled: ctx.db.getSettings(batchWorkspace).backgroundExternalWait === true,
        dataDir: ctx.dataDir,
        hasHostActions: hostActions.length > 0,
      }),
    };
  }

  /**
   * Pick the run that answers for a task: an in-flight retry/continuation first (so wait:true really waits),
   * then the original run while it stands as a successful report, else the latest successful replacement.
   */
  function resolveTaskRun(indexedRun, taskId) {
    const runs = ctx.db.listRuns({ threadId: indexedRun.threadId, taskId, limit: 200 })
      .filter(run => run.status !== "queued" && run.status !== "cancelled");
    if (!runs.length) return indexedRun;
    const active = runs.filter(run => TASK_ACTIVE_RUN_STATUSES.has(run.status)).at(-1);
    if (active) return active;
    const hasReport = run => Boolean(String(run.assistantText || "").trim() ||
      String(lastAssistantItem(run.threadId, run.id)?.text || "").trim());
    const original = runs[0];
    if (original.status === "completed" && hasReport(original) && !runs.some(run => run.inputIntent === "retry")) return original;
    const completed = runs.filter(run => run.status === "completed");
    return completed.filter(hasReport).at(-1) || completed.at(-1) || runs.at(-1);
  }

  // ---- External run pulse: in-memory vital signs (activeRuns + watchdog), DB tail only after a restart ----
  const PULSE_ACTIVE_STATUSES = new Set(["starting", "running", "waiting_approval", "waiting_input"]);
  const waitingPhase = value => value === "waiting_approval" || value === "waiting_input";
  const secondsSince = (at, nowMs) => at ? Math.max(0, Math.round((nowMs - at) / 1000)) : null;
  const ITEM_PHASES = { reasoning: "reasoning", assistant_message: "reporting", tool_call: "tool", command_execution: "tool", file_change: "tool" };
  function pulseWaitingOn(phase, tool, wd) {
    if (phase === "waiting_approval") return "等待用户审批";
    if (phase === "waiting_input") return "等待用户回答";
    if (phase === "retry_backoff") return "等待重试";
    if (phase === "background") return wd?.waitingOnWakeup ? "等待定时唤醒" : "等待后台任务";
    return phase === "tool" ? (tool ? "工具执行: " + tool : "等待工具返回") : null;
  }

  function supportsNativeSteer(run, entry) {
    return Boolean(run && PULSE_ACTIVE_STATUSES.has(run.status) && ["codex", "claude-code"].includes(run.provider) &&
      typeof entry?.handle?.steer === "function" && !entry.handle.passiveHost && !entry.nativeReview &&
      !entry.retryPending && !entry.steeringRestartPending && !entry.cancelRequested && !entry.watchdogFailure);
  }

  /** Unified `pulse` for one external run; null once the run is no longer active. */
  function runPulse(run) {
    if (!run || !PULSE_ACTIVE_STATUSES.has(run.status)) return null;
    const nowMs = Date.now();
    const entry = ctx.activeRuns.get(run.id);
    if (entry) {
      const wd = ctx.watchdog.inspect(run.id);
      const inFlight = wd?.inFlightTools?.length || 0;
      const background = (Number(wd?.backgroundWorkCount) || 0) + (wd?.waitingOnWakeup ? 1 : 0);
      let phase = entry.phase || "starting";
      if (waitingPhase(run.status) || waitingPhase(wd?.phase)) phase = waitingPhase(wd?.phase) ? wd.phase : run.status;
      else if (entry.retryPending) phase = "retry_backoff";
      else if (inFlight) phase = "tool";
      else if (background) phase = "background";
      else if (phase === "tool" || phase === "background") phase = "reasoning";
      const lastActivityAt = wd?.lastEventAt ?? entry.lastEventAt ?? entry.startedAt;
      const lastTransportAt = Math.max(Number(entry.lastTransportAt) || 0, Number(wd?.lastTransportAt) || 0);
      const toolId = wd?.inFlightTools?.[0];
      const tool = entry.pendingTools?.get(toolId) || toolId || entry.lastTool;
      return {
        phase,
        idleSeconds: secondsSince(lastActivityAt, nowMs),
        transportIdleSeconds: secondsSince(lastTransportAt, nowMs),
        elapsedSeconds: secondsSince(Number(entry.startedAt) || Number(run.startedAt) || 0, nowMs),
        outputChars: entry.outputChars || 0,
        stepCount: entry.stepCount || 0,
        lastTool: entry.lastTool || "",
        watchdogState: !wd ? "unmonitored" : wd.terminated ? "terminated" : wd.warned ? "suspected_stall" : "healthy",
        budgetWarned: Boolean(wd?.budgetWarned),
        ceilingWarned: Boolean(wd?.ceilingWarned),
        budgetExtendedCount: wd?.budgetExtendedCount ?? 0,
        stopRule: wd?.stopRule ?? null,
        waitingOn: pulseWaitingOn(phase, tool, wd),
        supportsNativeSteer: supportsNativeSteer(run, entry),
        atHardCeiling: Boolean(wd?.atHardCeiling),
        autoStopInSeconds: wd ? wd.autoStopInSeconds ?? null : null,
        inFlightTools: inFlight,
        backgroundWorkCount: background,
        lastActivityAt,
      };
    }
    // No live entry (daemon restart / another process): derive from the newest persisted item of this run.
    let latest = typeof ctx.db.getRunLatestActivity === "function" ? ctx.db.getRunLatestActivity(run.id, run.threadId) : undefined;
    if (latest === undefined) {
      const items = ctx.db.listTurnItems({ threadId: run.threadId, runId: run.id, view: "activity", limit: 1, tail: true });
      const item = items.at(-1);
      latest = item ? { type: item.type, title: item.title || "", updatedAt: Number(item.updatedAt) || 0 } : null;
    }
    const lastActivityAt = Math.max(Number(latest?.updatedAt) || 0, Number(run.startedAt) || 0);
    const phase = waitingPhase(run.status) ? run.status : ITEM_PHASES[latest?.type] || "starting";
    return {
      phase,
      idleSeconds: secondsSince(lastActivityAt, nowMs),
      elapsedSeconds: secondsSince(Number(run.startedAt) || 0, nowMs),
      outputChars: Number(latest?.textChars) || 0,
      stepCount: Number(latest?.itemCount) || 0,
      lastTool: ITEM_PHASES[latest?.type] === "tool" ? String(latest?.title || "") : "",
      watchdogState: "unmonitored",
      budgetWarned: false,
      ceilingWarned: false,
      budgetExtendedCount: 0,
      stopRule: null,
      waitingOn: pulseWaitingOn(phase, latest?.title),
      supportsNativeSteer: false,
      atHardCeiling: false,
      autoStopInSeconds: null,
      inFlightTools: 0,
      backgroundWorkCount: 0,
      lastActivityAt,
    };
  }

  /** A live external run that MCP callers must not cancel/restart blindly (fresh output, tools in flight or mid-report). */
  function isRunAlive(pulse) {
    if (!pulse || waitingPhase(pulse.phase) || pulse.watchdogState === "terminated" || pulse.watchdogState === "suspected_stall") return false;
    return (pulse.idleSeconds ?? Infinity) < 120 || pulse.inFlightTools > 0 || pulse.backgroundWorkCount > 0 ||
      pulse.phase === "reporting" || pulse.phase === "tool" || pulse.phase === "background";
  }

  /** Public pulse shape (drops internal guard counters). */
  const publicPulse = pulse => pulse && {
    phase: pulse.phase, idleSeconds: pulse.idleSeconds, elapsedSeconds: pulse.elapsedSeconds, outputChars: pulse.outputChars,
    stepCount: pulse.stepCount, lastTool: pulse.lastTool, watchdogState: pulse.watchdogState, autoStopInSeconds: pulse.autoStopInSeconds,
    budgetWarned: pulse.budgetWarned, ceilingWarned: pulse.ceilingWarned, budgetExtendedCount: pulse.budgetExtendedCount,
    stopRule: pulse.stopRule, waitingOn: pulse.waitingOn, supportsNativeSteer: pulse.supportsNativeSteer,
    atHardCeiling: pulse.atHardCeiling,
    ...(pulse.transportIdleSeconds !== undefined ? { transportIdleSeconds: pulse.transportIdleSeconds } : {}),
  };

  // ---- Native (Antigravity host) handoff pulse: task_status for hnd_… / thr_native_… / host conversation ids ----
  const NATIVE_WAIT_POLL_MS = 1000;
  const HOST_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
  const NATIVE_TOOL_ITEMS = new Set(["tool_call", "dynamic_tool", "command_execution", "file_change"]);
  const lower = value => String(value || "").toLowerCase();
  const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const isNativeChild = thread => Boolean(thread && (thread.isNativeHost || thread.meta?.isNativeHost) && thread.role !== "commander");

  /** `{ ticket, thread }` for a native key, or null when the key is not a native handoff / native child thread. */
  function resolveNativeTarget(key) {
    const ticket = nativeHandoffs.get(key) || null;
    let thread = null;
    if (ticket) {
      const conv = ticket.conversationId || ticket.residentConversationId;
      thread = conv ? ctx.hostSync.findThreadByHostConversationId(conv) : null;
    } else if (/^hnd_/i.test(key)) {
      // After a daemon restart the in-memory ticket is gone; the claimed thread still records meta.handoffId.
      [thread] = ctx.db.listThreads({ handoffId: key, includeSubagents: true, includeArchived: true, includeQueue: false, limit: 1 });
    } else {
      thread = ctx.db.getThread(key, { includeQueue: false }) ||
        (HOST_UUID.test(key) ? ctx.db.getConversationThread(key) : null);
      if (!isNativeChild(thread)) return null;
    }
    if (thread && !isNativeChild(thread)) thread = null;
    if (!ticket && !thread) return null;
    return { ticket: ticket || (thread?.meta?.handoffId && nativeHandoffs.get(thread.meta.handoffId)) || null, thread };
  }

  async function refreshNativeRoot(root, workspace) {
    if (!root || !ctx.hostSync.nativeTranscriptAvailable(root)) return;
    try { await ctx.hostSync.syncNativeHostConversation(root, { workspace }); } catch (error) { ctx.log?.(error.message); }
  }

  /** Board-aware work state + compact vital signs of one native child; never blocks. */
  function nativeTaskStatus({ ticket, thread }, params) {
    const activeMode = ctx.scopePolicy.getActiveModeSummary(thread ? { threadId: thread.id }
      : { conversationId: ticket.rootConversationId, workspace: ticket.repoRoot });
    const base = { ok: true, taskId: ticket?.handoffId || thread.meta?.handoffId || thread.taskId || thread.id,
      ...(ticket?.handoffId || thread?.meta?.handoffId ? { handoffId: ticket?.handoffId || thread.meta.handoffId } : {}),
      presetKey: ticket?.presetKey || thread?.presetKey || "", role: ticket?.role || thread?.role || "",
      provider: "antigravity", model: thread?.model || ticket?.requestedModel || "",
      nativeKind: ticket?.nativeKind || thread?.meta?.nativeKind || (thread?.meta?.isSwarmMember ? "swarm" : "subagent") };
    if (!thread) {
      return { ...base, status: "waiting_host_dispatch", workState: "waiting_host_dispatch",
        summary: `待宿主执行原生派遣票据 #${ticket.handoffId}（${ticket.hostAction.tool} -> ${ticket.presetKey || ticket.swarmName}）`,
        hostAction: ticket.hostAction, activeMode };
    }

    const root = ticket?.rootConversationId || thread.rootConversationId || thread.meta?.rootConversationId || "";
    const snapshot = root ? ctx.latestSwarmSnapshots.get(root) || ctx.latestSwarmSnapshots.get(lower(root)) : null;
    const convId = lower(thread.hostConversationId || thread.nativeSessionId);
    const memberName = lower(ticket?.swarmName || thread.meta?.memberName);
    const members = snapshot?.members || [];
    const member = members.find(m => convId && lower(m.conversation_id) === convId) ||
      (memberName ? members.find(m => lower(m.name) === memberName) : null);
    const isSwarm = base.nativeKind === "swarm";
    const swarmState = lower(member?.state || thread.meta?.swarmState);

    const tail = ctx.db.listTurnItems({ threadId: thread.id, view: "activity", limit: 5, tail: true });
    const lastItem = tail.at(-1);
    const lastToolItem = tail.findLast(item => NATIVE_TOOL_ITEMS.has(item.type)) ||
      ctx.db.listTurnItems({ threadId: thread.id, view: "worktree_step", limit: 1, tail: true })[0];
    // Transcript-derived times only: updatedAt is the DB write time and moves on every re-sync.
    const itemAt = item => Math.max(Number(item?.createdAt) || 0, Number(item?.completedAt) || 0);
    const transcript = member || (convId && readNativeTranscriptPulse(convId, ctx.hostContext.appDataDir));
    const lastStepAt = Math.max(Number(transcript?.lastStepAt) || 0, ...tail.map(itemAt), 0);
    const lastActivityAt = Math.max(lastStepAt, Math.round(Number(member?.transcriptMtime) || 0));

    // Only board posts after this ticket's cursor belong to the current round.
    const name = lower(member?.name) || memberName;
    const round = ticket || thread.meta?.nativeDispatch;
    const fresh = isSwarm ? (snapshot?.messages || []).filter(m => m.seq > (round?.boardHead || 0)) : [];
    const boardDispatch = ticket ? ticket.hostAction.tool === "post_message" : round?.viaBoard;
    const mentionsMember = m => (m.mentions || []).some(n => lower(n) === name) ||
      new RegExp(`@${escapeRegExp(name)}(?![\\w-])`, "i").test(m.text || "");
    const coordinator = members.find(m => lower(m.conversation_id) === lower(root) || m.role === "coordinator");
    const hostDispatch = m => lower(m.agent) === lower(coordinator?.name || "coordinator") && mentionsMember(m);
    const dispatchPost = name && (boardDispatch ? fresh.find(hostDispatch) : !round && fresh.findLast(hostDispatch));
    const reply = name && (!boardDispatch || dispatchPost) && fresh.findLast(m => lower(m.agent) === name && m.seq > (dispatchPost?.seq || 0));
    const dispatchedAt = Math.max(Number(round?.createdAt) || 0, Number(dispatchPost?.ts) || 0);
    const steppedSinceDispatch = lastStepAt > dispatchedAt;

    let workState;
    let settledWithoutBoardPost = false;
    if (thread.archived || member?.killed || swarmState === "killed") workState = "result_available";
    else if (!isSwarm) workState = ctx.queries.computeWorkState(thread);
    else if (swarmState === "working") workState = "working";
    else if (boardDispatch && !dispatchPost) workState = "waiting_host_dispatch";
    else if (!round) workState = swarmState === "waiting" ? "result_available" : ctx.queries.computeWorkState(thread);
    else if (swarmState === "waiting" && reply) workState = "result_available";
    else if (swarmState === "waiting" && steppedSinceDispatch) {
      // Back to waiting after working on this round but no board post: settle instead of waiting forever.
      settledWithoutBoardPost = true;
      workState = "result_available";
    } else workState = "working";

    const nativePulse = {
      stepCount: transcript?.steps ?? (Number(lastItem?.ordinal) || 0),
      lastActivityAt: lastActivityAt || null,
      idleSeconds: lastActivityAt ? Math.max(0, Math.round((Date.now() - lastActivityAt) / 1000)) : null,
      lastStepType: lastItem?.type || "",
      lastTool: lastToolItem ? String(lastToolItem.title || lastToolItem.command || lastToolItem.filePath || "") : "",
      swarmState: swarmState || "",
      boardReplied: Boolean(reply),
      settledWithoutBoardPost,
    };
    const nowMs = Date.now();
    const startedAt = Number(round?.createdAt) || Number(thread.createdAt) || 0;
    const pulse = {
      phase: workState === "working" ? (NATIVE_TOOL_ITEMS.has(lastItem?.type) ? "tool" : lastItem?.type === "assistant_message" ? "reporting" : "reasoning")
        : workState,
      idleSeconds: nativePulse.idleSeconds,
      elapsedSeconds: startedAt ? Math.max(0, Math.round((nowMs - startedAt) / 1000)) : null,
      outputChars: 0,
      stepCount: nativePulse.stepCount,
      lastTool: nativePulse.lastTool,
      watchdogState: "unmonitored",
      autoStopInSeconds: null,
    };

    let report = {};
    let summary = isSwarm && round ? "" : thread.summary || "";
    const limit = reportLimit(base.role);
    if (reply) {
      summary = summarizeOutput(reply.text);
      if (params.includeReport !== false && workState === "result_available") {
        report = clipFinalReport({ finalReport: reply.text, itemId: `board:${reply.seq}` }, limit);
      }
    } else if (workState === "result_available") {
      const item = lastAssistantItem(thread.id);
      // A resident member's previous-round answer is not this round's report.
      const current = item && (!isSwarm || !round || itemAt(item) >= dispatchedAt);
      if (current) summary = summarizeOutput(item.text);
      if (current && params.includeReport !== false) report = clipFinalReport({ finalReport: item.text, itemId: item.id }, limit);
    }
    return {
      ...base, childThreadId: thread.id, threadId: thread.id, title: thread.title,
      status: workState === "waiting_host_dispatch" ? "waiting_host_dispatch" : thread.status,
      workState, summary, error: thread.lastError || null, usage: thread.usage || {},
      effort: thread.effort, isolation: thread.isolation, queueCount: thread.queueCount || 0,
      pendingRequests: [], updatedAt: thread.updatedAt, pulse, nativePulse, activeMode, ...report,
    };
  }

  async function getNativeTaskStatus(key, params) {
    let target = resolveNativeTarget(key);
    let root = target?.ticket?.rootConversationId || target?.thread?.rootConversationId;
    let workspace = target?.ticket?.repoRoot || target?.thread?.meta?.projectRoot || target?.thread?.workspace;
    if (!target) {
      const conversationId = key.replace(/^thr_native_/, "");
      if (!HOST_UUID.test(conversationId)) return null;
      root = ctx.scopePolicy.policyRoot({ conversationId });
      if (!root || lower(root) === lower(conversationId)) return null;
      workspace = ctx.db.getConversationPolicyRecord(root)?.workspace;
    }
    const timeoutMs = Math.max(0, Number(params.timeoutMs ?? 120000) || 0);
    const deadline = Date.now() + timeoutMs;
    let timer;
    const timeout = params.wait && new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); });
    try {
      for (;;) {
        if (!target?.ticket?.finishedStatus && (!params.wait || Date.now() < deadline)) {
          const sync = refreshNativeRoot(root, workspace);
          if (timeout) await Promise.race([sync, timeout]);
          else await sync;
        }
        target = resolveNativeTarget(key) || target;
        if (!target) return null;
        const finished = target.ticket?.finishedStatus;
        const status = finished ? (params.includeReport === false ? withoutReport(finished) : finished) : nativeTaskStatus(target, params);
        if (!params.wait) return status;
        if (status.workState === "result_available") return { ...status, waitTimedOut: false };
        const left = deadline - Date.now();
        if (left <= 0) return { ...status, waitTimedOut: true };
        await delay(Math.min(NATIVE_WAIT_POLL_MS, left));
      }
    } finally { clearTimeout(timer); }
  }

  async function getTaskStatus(params = {}) {
    const key = params.taskId || params.threadId || params.id;
    if (!key) throw new Error("getTaskStatus 需要提供 taskId 或 threadId");

    // A task identifies a single run even after its member accepts another task.
    const indexedRun = ctx.db.getTaskRun(key);
    const taskRun = indexedRun ? resolveTaskRun(indexedRun, key) : null;
    if (taskRun) {
      const thread = ctx.db.getThread(taskRun.threadId);
      const result = await waitForDelegateResult({ taskId: key, threadId: thread.id, runId: taskRun.id,
        isolation: thread.isolation, worktreeId: thread.worktreeId, worktreePath: thread.worktreePath, branch: thread.branch },
        params.wait ? Math.max(500, Number(params.timeoutMs) || 120000) : 0, reportOpts(params));
      const currentRun = ctx.db.getRun(taskRun.id);
      const pulse = runPulse(currentRun);
      return { ...result, title: taskRun.meta.title, role: thread.role, queueCount: thread.queue.length,
        updatedAt: Math.max(Number(currentRun.updatedAt) || 0, pulse?.lastActivityAt || 0),
        ...(pulse ? { pulse: publicPulse(pulse) } : {}),
        activeMode: ctx.scopePolicy.getActiveModeSummary({ threadId: thread.id }) };
    }
    const native = await getNativeTaskStatus(String(key), params);
    if (native) return native;
    let thread = ctx.db.getThread(key);
    if (!thread) {
      throw new Error(`未找到任务或会话: ${key}`);
    }

    if (params.wait) {
      const timeoutMs = Math.max(500, Number(params.timeoutMs) || 120000);
      await ctx.context.withSynchronousWait(thread.id, () => ctx.context.waitForCondition(() => {
        const cur = ctx.db.getThread(thread.id, { includeQueue: false });
        if (!cur) return true;
        if (cur.status === "waiting_approval" || cur.status === "waiting_input") return true;
        return ctx.queries.computeWorkState(cur) === "result_available";
      }, timeoutMs));
      thread = ctx.db.getThread(thread.id);
    }

    const pendingRequests = ctx.db.listPendingRequests({ threadId: thread.id });
    const workState = ctx.queries.computeWorkState(thread);
    const finished = ["completed", "failed", "interrupted"].includes(thread.status) || workState === "result_available";
    const latestRun = finished && params.includeReport !== false ? ctx.db.getLatestRun(thread.id) : null;
    const report = finished && params.includeReport !== false
      ? finalReportFields({ threadId: thread.id, runId: latestRun?.id, run: latestRun, role: thread.role }) : {};
    const activeRun = !finished && thread.activeRunId ? ctx.db.getRun(thread.activeRunId) : null;
    const pulse = runPulse(activeRun);

    return {
      taskId: thread.taskId || thread.id,
      childThreadId: thread.id,
      threadId: thread.id,
      title: thread.title,
      role: thread.role,
      provider: thread.provider,
      model: thread.model,
      effort: thread.effort,
      isolation: thread.isolation,
      worktreeId: thread.worktreeId,
      worktreePath: thread.worktreePath,
      branch: thread.branch,
      status: thread.status,
      workState,
      summary: thread.summary || "",
      error: thread.lastError || null,
      usage: thread.usage,
      queueCount: Array.isArray(thread.queue) ? thread.queue.length : 0,
      pendingRequests,
      updatedAt: Math.max(Number(thread.updatedAt) || 0, Number(activeRun?.updatedAt) || 0, pulse?.lastActivityAt || 0),
      ...(pulse ? { pulse: publicPulse(pulse) } : {}),
      activeMode: ctx.scopePolicy.getActiveModeSummary({ threadId: thread.id }),
      ...report,
    };
  }

  async function launchThread(params = {}) {
    ctx.scopePolicy.explicitExecutionRoot(params);
    params = ctx.scopePolicy.withDispatchConversation(params);
    if (params.role === "curator") await assertCuratorSpecEnabled(params);
    const bypass = ctx.scopePolicy.dispatchBypass(params);
    if (bypass) return bypass;
    const launchRootConvId = ctx.scopePolicy.policyRoot(params);
    const launchPolicy = ctx.scopePolicy.readConversationPolicy(launchRootConvId);
    let orchestrationMode = launchPolicy.orchestrationMode;
    const executionIntent = params.executionIntent;

    const initialMessage = String(params.message ?? params.prompt ?? "").trim();
    const baseWorkspace = ctx.scopePolicy.executionRoot(params);
    let repoRoot = (await getRepoRoot(baseWorkspace)) || baseWorkspace;

    let effectiveParentThreadId = params.parentThreadId || null;
    if (!effectiveParentThreadId && (params.parentConversationId || params.conversationId)) {
      const parentHost = ctx.hostSync.findThreadByHostConversationId(params.parentConversationId || params.conversationId);
      if (parentHost) effectiveParentThreadId = parentHost.id;
    }
    if (!params.cwd && !params.workspace && effectiveParentThreadId) {
      const pThread = ctx.db.getThread(effectiveParentThreadId, { includeQueue: false });
      const pRoot = pThread?.meta?.projectRoot || pThread?.workspace;
      if (pRoot && !isIsolatedWorktreePath(pRoot)) {
        repoRoot = pRoot;
      }
    }
    repoRoot = normalizeProjectPath(repoRoot);
    let resolved = await ctx.catalogSettings.resolveEffectiveTarget({
      workspace: repoRoot,
      role: params.role || "general",
      presetKey: params.presetKey,
      provider: params.provider,
      model: params.model,
      effort: params.effort,
      modelSelection: params.modelSelection,
      permissionMode: params.permissionMode,
      runtimeMode: params.runtimeMode,
      interactionMode: params.interactionMode,
      isolation: params.isolation,
      workspaceStrategy: params.workspaceStrategy,
      target: params.target,
      orchestrationMode,
      executionIntent,
      allowDisabledPreset: Boolean(params.presetKey) && params.allowDisabledPreset === true,
    });

    const rechecked = ctx.scopePolicy.dispatchBypass(params);
    if (rechecked) return rechecked;
    const nativeHandoff = createNativeHostHandoff({ params, resolved, rootConversationId: launchRootConvId,
      role: params.role || "general", brief: initialMessage, cwd: baseWorkspace, repoRoot });
    if (nativeHandoff) return nativeHandoff;
    if (resolved.role !== "curator") readPlanDocument({ cwd: baseWorkspace, repoRoot, planPath: params.planPath });

    const threadId = makeId("thr");
    const title = params.title
      ? String(params.title).trim()
      : initialMessage
        ? summarizeTitle(initialMessage, "New Session")
        : "New Session";

    let effectiveIsolation = resolved.isolation;
    let worktreeInfo = null;
    let worktreeMs = null;
    if (effectiveIsolation === "worktree") {
      const wtStart = Date.now();
      worktreeInfo = await createRequiredWorktree({
        cwd: baseWorkspace,
        workspace: repoRoot,
        threadId,
        taskSlug: title,
        branch: params.branch || params.workspaceStrategy?.branch,
        baseRef: params.baseRef || params.workspaceStrategy?.baseRef || "HEAD",
      }, launchRootConvId);
      worktreeMs = Math.max(0, Date.now() - wtStart);
    }

    const afterWorktreeBypass = ctx.scopePolicy.dispatchBypass(params);
    if (afterWorktreeBypass) {
      if (worktreeInfo?.worktreePath) await cleanupWorktree({ worktreePath: worktreeInfo.worktreePath, repoRoot, force: true }).catch(() => {});
      return afterWorktreeBypass;
    }
    try {
      const currentPolicy = ctx.scopePolicy.readConversationPolicy(launchRootConvId);
      const currentBypass = ctx.scopePolicy.dispatchBypass(params);
      if (currentBypass) {
        if (worktreeInfo?.worktreePath) await cleanupWorktree({ worktreePath: worktreeInfo.worktreePath, repoRoot, force: true }).catch(() => {});
        return currentBypass;
      }
      orchestrationMode = currentPolicy.orchestrationMode;
      resolved = await ctx.catalogSettings.resolveEffectiveTarget({
        ...params,
        workspace: repoRoot,
        role: params.role || "general",
        presetKey: resolved.routing?.requestedPresetKey || params.presetKey,
        orchestrationMode,
        executionIntent: params.executionIntent,
        allowDisabledPreset: Boolean(params.presetKey) && params.allowDisabledPreset === true,
      });
      const reroutedNative = createNativeHostHandoff({ params, resolved, rootConversationId: launchRootConvId,
        role: params.role || "general", brief: initialMessage, cwd: baseWorkspace, repoRoot });
      if (reroutedNative) {
        if (worktreeInfo?.worktreePath) await cleanupWorktree({ worktreePath: worktreeInfo.worktreePath, repoRoot, force: true }).catch(() => {});
        return reroutedNative;
      }
      if (resolved.isolation !== effectiveIsolation) {
        if (worktreeInfo?.worktreePath && resolved.isolation !== "worktree") {
          await cleanupWorktree({ worktreePath: worktreeInfo.worktreePath, repoRoot, force: true }).catch(() => {});
          worktreeInfo = null;
          worktreeMs = null;
        }
        effectiveIsolation = resolved.isolation;
      }
      if (effectiveIsolation === "worktree" && !worktreeInfo) {
        const wtStart = Date.now();
        worktreeInfo = await createRequiredWorktree({
          cwd: baseWorkspace, workspace: repoRoot, threadId, taskSlug: title,
          branch: params.branch || params.workspaceStrategy?.branch,
          baseRef: params.baseRef || params.workspaceStrategy?.baseRef || "HEAD",
        }, launchRootConvId);
        worktreeMs = Math.max(0, Date.now() - wtStart);
      }
    } catch (error) {
      if (worktreeInfo?.worktreePath) await cleanupWorktree({ worktreePath: worktreeInfo.worktreePath, repoRoot, force: true }).catch(() => {});
      throw error;
    }
    const execCwd = nativePath(worktreeInfo?.worktreePath || baseWorkspace);
    const isDisposableThread = resolveEphemeralFlag(params, [baseWorkspace, repoRoot, execCwd]);
    const hideExternalSession = isDisposableThread || shouldHideExternalSession(ctx.db, null, repoRoot, params.persistSession);
    const role = params.role || "general";
    const launchSettings = ctx.db.getSettings(repoRoot);
    const launchPresets = launchSettings.presets || launchSettings.rolePresets || {};
    const launchPreset = resolved.routing?.requestedPresetKey ? launchPresets[resolved.routing.requestedPresetKey] : null;
    const effectiveLaunchRole = resolved.role || (launchPreset?.group === "reviewer" ? "review" : launchPreset?.group || role);
    if (effectiveLaunchRole === "curator") ctx.specs.assertCuratorAvailable(repoRoot);
    const launchMemberName =
      params.memberName ||
      deriveCleanMemberName({
        role: effectiveLaunchRole,
        presetKey: launchPreset?.key || "",
        provider: resolved.provider,
        title,
        id: threadId,
      });

    let thread = ctx.db.upsertThread({
      id: threadId,
      parentThreadId: effectiveParentThreadId,
      parentConversationId: params.parentConversationId || params.conversationId || null,
      title,
      role: effectiveLaunchRole,
      presetKey: launchPreset?.key || null,
      provider: resolved.provider,
      model: resolved.model,
      effort: resolved.effort,
      permissionMode: resolved.permissionMode,
      interactionMode: resolved.interactionMode,
      isolation: effectiveIsolation,
      status: initialMessage ? "starting" : "idle",
      workspace: repoRoot,
      cwd: execCwd,
      worktreePath: worktreeInfo?.worktreePath || null,
      worktreeId: worktreeInfo?.worktreeId || null,
      branch: worktreeInfo?.branch || null,
      baseRef: worktreeInfo?.baseRef || null,
      meta: {
        projectRoot: repoRoot,
        memberName: launchMemberName,
        ...(launchPreset?.label ? { memberLabel: launchPreset.label } : {}),
        ...(isDisposableThread ? { ephemeral: true } : {}),
        externalSessionVisible: !hideExternalSession,
        ...(launchRootConvId ? { rootConversationId: launchRootConvId } : {}),
        ...(worktreeInfo?.baseSha || worktreeInfo?.headSha ? { baseSha: worktreeInfo.baseSha || worktreeInfo.headSha } : {}),
        ...resolved.routing,
        orchestrationMode,
        ...(orchestrationMode === "relay" ? { executionIntent } : {}),
      },
    });

    const enrichedLaunchThread = enrichThreadForClient(thread, {
      repoRootCache: ctx.repoRootCache,
      fallbackWorkspace: repoRoot,
    });

    ctx.context.emitEvent({
      type: "thread_created",
      threadId,
      workspace: repoRoot,
      ...(launchRootConvId ? { rootConversationId: launchRootConvId } : {}),
      thread: enrichedLaunchThread,
    });

    if (worktreeInfo) {
      ctx.context.emitEvent({
        type: "worktree_updated",
        threadId,
        workspace: repoRoot,
        worktree: worktreeInfo,
      });
    }

    let runId = null;
    if (initialMessage) {
      runId = makeId("run");
      const run = ctx.db.upsertRun({
        id: runId,
        threadId,
        status: "starting",
        role: effectiveLaunchRole,
        provider: resolved.provider,
        model: resolved.model,
        effort: resolved.effort,
        permissionMode: resolved.permissionMode,
        interactionMode: resolved.interactionMode,
        prompt: initialMessage,
        inputIntent: "initial",
        meta: { ...resolved.routing, ...(params.inheritHostMcp === true ? { inheritHostMcp: true } : {}), ...(worktreeMs !== null ? { worktreeMs } : {}), ...worktreeRunMeta(worktreeInfo, repoRoot), ...specSelection(params), ...readPathsSelection(params), orchestrationMode, ...(orchestrationMode === "relay" ? { executionIntent } : {}) },
        cwd: execCwd,
      });

      ctx.db.upsertTurnItem({
        id: `item_user_${runId}`,
        threadId,
        runId,
        type: "user_message",
        role: "user",
        text: initialMessage,
        status: "completed",
      });

      const exec = ctx.execution.startEngineExecution({
        thread,
        run,
        reuseNativeSession: false,
        synchronous: String(params.mode || "").toLowerCase() === "wait",
        ephemeral: hideExternalSession,
      });

      if (exec.bypassed) return exec;
      if (exec.started) await exec.started;
      if (String(params.mode || "").toLowerCase() === "wait") {
        await exec.settledPromise;
      }
      thread = ctx.db.getThread(threadId);
    }

    const enrichedRet = enrichThreadForClient(thread, {
      repoRootCache: ctx.repoRootCache,
      fallbackWorkspace: repoRoot,
    });

    return {
      threadId,
      id: threadId,
      runId,
      status: enrichedRet?.status || "idle",
      worktreePath: worktreeInfo?.worktreePath || null,
      branch: worktreeInfo?.branch || null,
      thread: enrichedRet,
      activeMode: ctx.scopePolicy.getActiveModeSummary({ conversationId: launchRootConvId, workspace: repoRoot }),
      ...(initialMessage && String(params.mode || "").toLowerCase() !== "wait" && !enrichedRet?.isNativeHost && !["completed", "failed", "interrupted"].includes(enrichedRet?.status)
        ? buildExternalWaitHint([threadId], { enabled: launchSettings.backgroundExternalWait === true, dataDir: ctx.dataDir })
        : {}),
    };
  }

  return {
    allocateRoleMember,
    claimNativeHandoff,
    dispatchCurator,
    createNativeHostHandoff,
    delegateParallelBatch,
    delegateTask,
    finalReportFields,
    lastAssistantItem,
    findNativeHandoff,
    revokeNativeHandoff: handoffId => nativeHandoffs.delete(handoffId),
    getTaskStatus,
    runPulse,
    supportsNativeSteer,
    isRunAlive,
    publicPulse,
    launchThread,
    readPathsSelection,
  };
}
