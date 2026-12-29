/**
 * AgentTower Studio — 底部输入栏、队列条、顶栏编排模式胶囊 / 浮层、直出冻结横幅与健康告警横幅 (`ui/composer.js`)

 */













import { deriveInteractionMode, normalizePermissionForProvider } from './permissions.js';
import { escapeHtml, formatCompactNumber, formatExactNumber } from './format.js';
import { setText } from './dom-guards.js';
import { MEMBER_GROUPS, ORCHESTRATION_MODE_META, STATUS_LABELS, activeGroupMembers, applyThreadToComposerConfig, currentOrchestrationMode, currentProjectConfig, currentProjectWorkspace, getEffectiveConversationId, getEffectiveCwd, getScopedRequests, getScopedThreads, getScopedWorktrees, isConversationCollaborationEmpty, isNonDispatchMode, isPassthroughUi, isProjectEnabled, isStatusActive, modeRosterSummary, normalizeModeId, normalizeProjectConfig, normalizeStatus, orchestrationModeMeta, recomputeScopedStats, shouldShowPassthroughGuide, state, actionableSpecProposal, currentSpecCuration, isProjectSpecEnabled } from './state.js';
import { scheduleRender } from './render.js';
import { describeRpcError, isEmbeddedHost, relayHostActions, requiresHostDispatch, rpcCall, showToast } from './net.js';
import { normalizeQueueItem, normalizeThread, normalizeTurnItem, presetDispatchRoute, shortMemberName, threadCancelCapability } from './normalize.js';
import { cancelButtonLabel, formatEffortDisplay, formatModelDisplay, formatProviderBadge, renderRuntimeRequestCard } from './widgets.js';
import { syncComposerSelects } from './options.js';
import { UNBOUND_CONVERSATION_HINT, acceptOpenIncidents, applyConversationPolicyPayload, ensureDispatchAllowedInteractive, hydrateThreadDetails, isConversationDispatchEnabled, loadBootstrap, refreshThreadsList } from './stream.js';
import { getCurrentWorkbenchModel } from './board-view.js';
import { applyActiveModePayload, ensurePresetsSaved } from './presets.js';
export function focusThreadInComposer(threadId, openPopover = false, intent = '') {
  const t = state.threadsMap.get(threadId);
  if (!t) return;
  state.selectedThreadId = threadId;
  state.composerTargetThreadId = threadId;
  state.composerIntent = intent || (isStatusActive(t.status) ? 'steer' : 'continue');
  state.manualTarget = true;
  const ephemeral = document.getElementById('comp-ephemeral-chk');
  if (ephemeral) ephemeral.checked = false;
  applyThreadToComposerConfig(t);
  state.composerPopoverOpen = Boolean(openPopover);
  state.composerExpanded = true;
  state.queuePanelOpen = false;
  syncComposerSelects();
  renderComposerState();
  scheduleRender();
  const input = document.getElementById('comp-prompt-input');
  input?.focus();
}

export function closeComposerPanel() {
  state.composerExpanded = false;
  state.composerPopoverOpen = false;
  renderComposerState();
  scheduleRender();
}

/**
 * 切换当前对话编排模式：乐观更新胶囊 → setConversationPolicy → 失败回滚并 Toast。
 * 切向 direct 为急刹车（冻结待出队队列）；cancelRunning 仅由「中断在途任务」显式传入。
 */
export async function handleSetOrchestrationMode(nextMode, { cancelRunning = false, projectEnabled } = {}) {
  const convId = getEffectiveConversationId();
  if (state.conversationUnbound || (!convId && !isEmbeddedHost())) {
    showToast(`尚未选择对话，无法切换编排模式：${UNBOUND_CONVERSATION_HINT}`, 'error');
    return false;
  }
  if (!convId) {
    showToast('尚未识别到当前宿主对话 ID，请刷新后重试', 'error');
    return false;
  }
  const mode = normalizeModeId(nextMode);
  const prevPolicy = { ...state.conversationPolicy };
  const epoch = state.conversationEpoch;
  const workspace = getEffectiveCwd() || currentProjectWorkspace() || '';
  // 会话级原生透传只改当前对话模式：未接管项目点「原生透传」不触发接管，已接管项目也绝不顺带传 projectEnabled
  const shouldEnableProject = typeof projectEnabled === 'boolean' ? projectEnabled : (!isProjectEnabled() && mode !== 'passthrough' && Boolean(workspace) ? true : undefined);
  const meta = orchestrationModeMeta(mode);
  state.modeSwitching = mode;
  scheduleRender();
  try {
    const rev = Number(prevPolicy.policyRevision);
    // 乐观锁全覆盖：Bootstrap 已到达后即使 source=default（revision 0）也携带期望版本，杜绝旧默认态无锁冲掉其他窗口已设的模式
    const lockRev = Number.isInteger(rev) && rev >= 0 ? rev : undefined;
    const res = await rpcCall('setConversationPolicy', {
      conversationId: convId,
      workspace: workspace || undefined,
      orchestrationMode: mode,
      ...(typeof shouldEnableProject === 'boolean' ? { projectEnabled: shouldEnableProject } : {}),
      expectedPolicyRevision: lockRev,
      cancelRunning: Boolean(cancelRunning),
    });
    if (epoch !== state.conversationEpoch || convId !== getEffectiveConversationId() || workspace !== currentProjectWorkspace()) return false;
    state.modeSwitching = null;
    if (res?.projectConfig) {
      state.projectConfig = normalizeProjectConfig(res.projectConfig);
    } else if (shouldEnableProject === true && state.projectConfig) {
      state.projectConfig = { ...state.projectConfig, enabled: true, enabledCustomized: true };
    }
    if (res?.conversationPolicy) {
      applyConversationPolicyPayload({
        orchestrationMode: mode,
        ...(shouldEnableProject === true ? { projectEnabled: true, nativePassthrough: false } : {}),
        ...res.conversationPolicy,
      });
    } else {
      applyConversationPolicyPayload({
        ...prevPolicy,
        orchestrationMode: mode,
        ...(shouldEnableProject === true ? { projectEnabled: true, nativePassthrough: false } : {}),
        source: 'explicit',
      });
    }
    if (res?.activeMode && typeof res.activeMode === 'object') applyActiveModePayload(res.activeMode);
    if (cancelRunning && res?.cancelledCount) {
      await refreshThreadsList();
      showToast(`${mode === 'passthrough' ? '已切为原生透传模式' : '已切为直出模式'}并中断 ${res.cancelledCount} 项在途子任务`, 'success');
    } else if (shouldEnableProject === true) {
      showToast(`已开启本项目接管并切为「${meta.name}」`, 'success');
    } else if (mode === 'passthrough') {
      showToast('已切为原生透传模式：当前对话零注入，宿主内置子 Agent 全部放行', 'success');
    } else if (mode === 'direct') {
      showToast('已切为直出模式：主会话独立作答，子 Agent 派发已关闭、待出队队列已冻结', 'success');
    } else {
      showToast(`已切换为「${meta.name}」`, 'success');
    }
    scheduleRender();
    return true;
  } catch (err) {
    if (convId === getEffectiveConversationId()) {
      state.modeSwitching = null;
      if (err?.code === 'POLICY_REVISION_CONFLICT') void loadBootstrap().catch(() => {});
    }
    scheduleRender();
    showToast(describeRpcError(err), 'error');
    return false;
  }
}

/** 空看板透传引导卡：一键以简单 / 复杂 / 直出模式启用本项目接管（在途切换期间忽略重复点击）。 */
export async function handleEnableFromPassthroughGuide(mode) {
  if (state.modeSwitching || !['relay', 'complex', 'direct'].includes(mode)) return false;
  return handleSetOrchestrationMode(mode, { projectEnabled: true });
}

/** 一键开启或停用当前项目的 AgentTower 接管（停用即恢复纯原生透传，零注入、不建目录）。 */
export async function handleSetProjectEnabled(enabled, { cancelRunning = false } = {}) {
  const workspace = getEffectiveCwd() || currentProjectWorkspace() || '';
  if (!workspace || state.conversationUnbound) {
    showToast('当前尚未绑定项目目录，请在项目根目录打开面板后重试', 'error');
    return false;
  }
  if (typeof state.projectEnabledSaving === 'boolean') return false;
  const next = Boolean(enabled);
  const convId = getEffectiveConversationId();
  const prevPolicy = { ...state.conversationPolicy };
  const epoch = state.conversationEpoch;
  state.projectEnabledSaving = next;
  scheduleRender();
  try {
    const res = await rpcCall('setConversationPolicy', {
      conversationId: convId || undefined,
      workspace,
      projectEnabled: next,
      ...(cancelRunning ? { cancelRunning: true } : {}),
    });
    if (epoch !== state.conversationEpoch || convId !== getEffectiveConversationId() || workspace !== currentProjectWorkspace()) return false;
    if (res?.projectConfig) {
      state.projectConfig = normalizeProjectConfig(res.projectConfig);
    } else {
      const curCfg = currentProjectConfig() || normalizeProjectConfig({ workspace, rosterSource: 'global_template', rosterRevision: 0 });
      if (curCfg) state.projectConfig = { ...curCfg, enabled: next, enabledCustomized: true };
    }
    if (res?.conversationPolicy) {
      applyConversationPolicyPayload({ projectEnabled: next, nativePassthrough: !next, ...res.conversationPolicy });
    } else {
      applyConversationPolicyPayload({ ...prevPolicy, projectEnabled: next, nativePassthrough: !next });
    }
    if (res?.activeMode && typeof res.activeMode === 'object') applyActiveModePayload(res.activeMode);
    showToast(
      next
        ? '已开启本项目 AgentTower 接管（可在顶栏模式条切换协作模式）'
        : '已停用本项目接管，恢复原生透传（零注入、放行宿主原生子 Agent）',
      'success'
    );
    return true;
  } catch (err) {
    showToast(describeRpcError(err), 'error');
    return false;
  } finally {
    state.projectEnabledSaving = null;
    scheduleRender();
  }
}

/** 兼容旧布尔开关入口（配置页 switch / 停发条）：开启恢复上次的非直出模式，关闭即切为 direct。 */
export async function handleToggleConversationDispatch(nextEnabled, { cancelRunning = false } = {}) {
  const resumeMode = normalizeModeId(state.lastNonDirectMode, 'relay');
  return handleSetOrchestrationMode(nextEnabled ? (isNonDispatchMode(resumeMode) ? 'relay' : resumeMode) : 'direct', { cancelRunning });
}

export async function handleChangeDefaultOrchestrationMode(nextMode) {
  const mode = normalizeModeId(nextMode);
  const statusEl = document.getElementById('dispatch-default-save-status');
  if (statusEl) statusEl.textContent = '保存中…';
  // 仅用于分段控件的乐观显示；只改全局「新对话默认」，绝不改动当前对话模式
  state.defaultDispatchSaving = mode;
  scheduleRender();
  try {
    const convId = getEffectiveConversationId();
    const res = await rpcCall('setConversationPolicy', {
      conversationId: convId || undefined,
      workspace: getEffectiveCwd() || undefined,
      defaultOrchestrationMode: mode,
    });
    const saved = typeof res?.defaultOrchestrationMode === 'string' && res.defaultOrchestrationMode ? normalizeModeId(res.defaultOrchestrationMode) : mode;
    state.defaultOrchestrationMode = saved;
    state.defaultDispatchEnabled = !isNonDispatchMode(saved);
    state.conversationPolicy.defaultOrchestrationMode = saved;
    state.conversationPolicy.defaultDispatchEnabled = !isNonDispatchMode(saved);
    if (convId !== getEffectiveConversationId()) return;
    if (res?.conversationPolicy) applyConversationPolicyPayload(res.conversationPolicy);
    else if (state.conversationPolicy.source === 'default') {
      state.conversationPolicy.orchestrationMode = saved;
      state.conversationPolicy.dispatchEnabled = isProjectEnabled() && !isNonDispatchMode(saved);
    }
    if (statusEl) statusEl.textContent = '已保存 ✓';
    showToast(`新开对话默认模式设为「${orchestrationModeMeta(saved).option}」`, 'success');
    scheduleRender();
  } catch (err) {
    if (statusEl) statusEl.textContent = `保存失败：${describeRpcError(err)}`;
    showToast(describeRpcError(err), 'error');
  } finally {
    state.defaultDispatchSaving = null;
    scheduleRender();
  }
}

const healthExtendInFlight = new Set();
const healthNudgeInFlight = new Set();

export async function handleExtendHealthBudget(incidentId, threadId, runId) {
  const key = String(runId || threadId || incidentId || '');
  if (!key || healthExtendInFlight.has(key)) return false;
  const convId = getEffectiveConversationId();
  const epoch = state.conversationEpoch;
  healthExtendInFlight.add(key);
  scheduleRender();
  try {
    const res = await rpcCall('dismissHealthIncident', {
      action: 'extend_budget',
      incidentId,
      threadId,
      runId,
      extendMs: 900_000,
      conversationId: convId || undefined,
      workspace: convId ? undefined : state.workspace || undefined,
    });
    if (epoch !== state.conversationEpoch || convId !== getEffectiveConversationId()) return false;
    for (const id of res?.dismissedIds || []) state.dismissedIncidentIds.add(String(id));
    if (Array.isArray(res?.incidents)) state.healthIncidents = acceptOpenIncidents(res.incidents);
    if (res?.ok === false || res?.extended === false) {
      showToast(res?.error || res?.reason || '当前任务无法续期（可能已到硬上限或回合已结束）', 'info');
      return false;
    }
    showToast('已续期，当前单轮预算 ' + Math.round(res.budgetMs / 60_000) + ' 分钟', 'success');
    return true;
  } catch (err) {
    showToast(describeRpcError(err), 'error');
    return false;
  } finally {
    healthExtendInFlight.delete(key);
    scheduleRender();
  }
}

export async function handleNudgeHealthThread(threadId, runId) {
  const key = String(threadId || '');
  if (!key || healthNudgeInFlight.has(key)) return false;
  healthNudgeInFlight.add(key);
  try {
    const res = await rpcCall('sendToThread', {
      threadId,
      mode: 'nudge',
      runId,
      nativeOnly: true,
      message: '请简要汇报当前进展或卡点，并继续推进手头任务。',
    });
    if (res?.supported === false || res?.action === 'native_steer_unsupported') {
      showToast('当前引擎不支持原生轻推，未中断或重跑任务。', 'info');
      return false;
    }
    if (res?.action !== 'steered_live') {
      showToast(res?.error || res?.message || '轻推未送达', 'info');
      return false;
    }
    showToast('已向当前回合原生轻推，未中断或重跑任务。', 'success');
    return true;
  } catch (err) {
    showToast(describeRpcError(err), 'error');
    return false;
  } finally {
    healthNudgeInFlight.delete(key);
  }
}

export async function handleDismissHealthIncident(incidentId, dismissAll = false) {
  const convId = getEffectiveConversationId();
  const previous = state.healthIncidents.slice();
  const targets = dismissAll ? previous.map((inc) => String(inc.id || '')) : [String(incidentId || '')];
  const newlyDismissed = targets.filter((id) => id && !state.dismissedIncidentIds.has(id));
  if (!dismissAll && !newlyDismissed.length) return;
  // 乐观隐藏：横幅与关联成员的健康徽标立即消失（renderThreadHealthBadgeHtml 同样按集合过滤）
  for (const id of newlyDismissed) state.dismissedIncidentIds.add(id);
  state.healthIncidents = acceptOpenIncidents(state.healthIncidents);
  scheduleRender();
  try {
    // 作用域与 api/events 轮询完全一致：有对话 ID 只按对话；无对话时才按 state.workspace
    const res = await rpcCall('dismissHealthIncident', {
      incidentId: dismissAll ? undefined : incidentId,
      dismissAll: Boolean(dismissAll),
      conversationId: convId || undefined,
      workspace: convId ? undefined : state.workspace || undefined,
    });
    if (convId !== getEffectiveConversationId()) return;
    if (Array.isArray(res?.incidents)) state.healthIncidents = acceptOpenIncidents(res.incidents);
    scheduleRender();
  } catch (err) {
    // 服务端未确认：回滚乐观隐藏，恢复横幅与成员徽标
    if (convId === getEffectiveConversationId()) {
      for (const id of newlyDismissed) state.dismissedIncidentIds.delete(id);
      const current = new Map(state.healthIncidents.map((inc) => [inc.id, inc]));
      for (const inc of previous) if (!current.has(inc.id)) current.set(inc.id, inc);
      state.healthIncidents = acceptOpenIncidents([...current.values()]);
    }
    scheduleRender();
    showToast(describeRpcError(err), 'error');
  }
}

/** 派发闸门直出回复（bypassed）：统一提示文案（不重试、不启动任何子 Agent）。 */
export function showDispatchBypassedToast(res) {
  showToast(res?.summary || '当前对话处于直出模式（子 Agent 派发已关闭），本次未启动任何任务，输入已保留。', 'error');
}

export async function handleComposerSubmit(mode = 'auto') {
  if (!ensureDispatchAllowedInteractive()) return;
  const epoch = state.conversationEpoch;
  const inputEl = document.getElementById('comp-prompt-input');
  const text = (inputEl?.value || '').trim();
  if (!text) {
    showToast('请先输入指令内容', 'error');
    inputEl?.focus();
    return;
  }

  const targetId = state.selectedThreadId;
  const stillOnTarget = () => epoch === state.conversationEpoch && targetId === state.selectedThreadId;
  const collapseAfterSubmit = () => {
    if (stillOnTarget() && !inputEl.value) closeComposerPanel();
  };
  const ephemeral = Boolean(document.getElementById('comp-ephemeral-chk')?.checked);
  if (!state.bootstrapLoaded && state.bootstrapPromise) {
    await Promise.race([state.bootstrapPromise, new Promise(r => setTimeout(r, 1500))]).catch(() => {});
  }
  if (!(await ensurePresetsSaved()) || epoch !== state.conversationEpoch) return;
  // 等阵容保存期间，用户可能已改写草稿、换了收件人或再次按下发送。
  if (inputEl.value.trim() !== text || targetId !== state.selectedThreadId ||
      ephemeral !== Boolean(document.getElementById('comp-ephemeral-chk')?.checked)) return;

  const freshContext = Boolean(document.getElementById('chk-fresh-context')?.checked);
  const activeThread = !ephemeral && state.selectedThreadId ? state.threadsMap.get(state.selectedThreadId) : null;
  if (!ephemeral && !activeThread && (targetId || (state.composerExpanded && state.composerTargetThreadId))) {
    showToast('收件人已离开当前对话，请重新选择发送目标。', 'error');
    return;
  }
  const effectiveCwd = getEffectiveCwd();
  const permissionMode = normalizePermissionForProvider(state.composer.provider, state.composer.permissionMode);
  const interactionMode = deriveInteractionMode(permissionMode);
  // 宿主原生线程的权限由主窗口管理：续聊时不下发权限字段，后端沿用线程自身配置
  const permissionFields = activeThread?.isNativeHost ? {} : { permissionMode, runtimeMode: permissionMode, interactionMode };
  const activePermissionMode = activeThread
    ? normalizePermissionForProvider(activeThread.provider, activeThread.permissionMode || activeThread.runtimeMode)
    : '';
  const steerPermissionFields = mode === 'steer' && activeThread && permissionMode === activePermissionMode ? {} : permissionFields;
  let snapshot = null;
  const restoreDraft = () => {
    if (stillOnTarget() && !inputEl.value) inputEl.value = text;
  };
  // 乐观更新回滚：派发被闸门拦截或请求失败时恢复成员时间线 / 队列 / 状态
  const rollback = () => {
    if (!snapshot) return;
    const t = state.threadsMap.get(snapshot.id);
    if (t) {
      if (snapshot.optimisticItemId) t.items = t.items.filter((item) => item.id !== snapshot.optimisticItemId);
      if (snapshot.optimisticQueueId) t.queue = t.queue.filter((item) => item.id !== snapshot.optimisticQueueId);
      if (snapshot.optimisticItemId && t.status === 'running' && t.startedAt === snapshot.optimisticStartedAt) {
        t.status = snapshot.status;
        t.startedAt = snapshot.startedAt;
      }
    }
    snapshot = null;
    recomputeScopedStats();
    scheduleRender();
  };

  try {
    inputEl.value = '';
    if (!activeThread) {
      const compRoute = presetDispatchRoute(state.composer.presetKey, { ...state.composer, permissionMode }, { activePoolOnly: true });
      const res = await rpcCall('launchThread', {
        title: text.slice(0, 46),
        message: text,
        prompt: text,
        ...compRoute,
        ...(compRoute.presetKey ? {} : {
          effort: state.composer.effort,
          ...permissionFields,
        }),
        isolation: state.composer.isolation,
        workspaceStrategy: state.composer.isolation === 'worktree' ? { type: 'worktree' } : { type: 'root' },
        ...(ephemeral ? { ephemeral: true } : {}),
        cwd: effectiveCwd || undefined,
        workspace: effectiveCwd || undefined,

      });
      if (epoch !== state.conversationEpoch) return;
      if (res?.bypassed) {
        restoreDraft();
        showDispatchBypassedToast(res);
        return;
      }
      if (requiresHostDispatch(res)) {
        const relayed = await relayHostActions(res);
        if (!relayed.delivered) restoreDraft();
        else collapseAfterSubmit();
        return;
      }
      const newTid = String(res?.threadId || res?.thread?.id || res?.id || '');
      if (newTid) {
        if (ephemeral && stillOnTarget()) document.getElementById('comp-ephemeral-chk').checked = false;
        state.threadsMap.set(
          newTid,
          normalizeThread(
            res.thread || {
              id: newTid,
              title: text.slice(0, 46),
              status: 'running',
              presetKey: compRoute.presetKey || '',
              provider: state.composer.provider,
              isNativeHost: false,
              model: state.composer.model,
              effort: state.composer.effort,
              permissionMode,
              interactionMode,
              isolation: state.composer.isolation,
              cwd: effectiveCwd,
              projectRoot: effectiveCwd,
              items: [{ id: `u_${Date.now()}`, type: 'user_message', text, createdAt: Date.now() }],
            }
          )
        );
        state.boardNeedsAutoScroll = true;
        void hydrateThreadDetails(newTid);
      }
      recomputeScopedStats();
      collapseAfterSubmit();
      if (newTid && stillOnTarget() && !inputEl.value) state.selectedThreadId = newTid;
      scheduleRender();
      showToast('已启动新协作线程', 'success');
      return;
    }

    snapshot = {
      id: activeThread.id,
      queue: [...activeThread.queue],
      status: activeThread.status,
      startedAt: activeThread.startedAt,
    };
    if (mode === 'queue') {
      snapshot.optimisticQueueId = `q_local_${Date.now()}`;
      activeThread.queue.push({ id: snapshot.optimisticQueueId, text, createdAt: Date.now() });
    } else {
      snapshot.optimisticItemId = `u_${Date.now()}`;
      activeThread.items.push(
        normalizeTurnItem({
          id: snapshot.optimisticItemId,
          type: 'user_message',
          text,
          inputIntent: mode === 'steer' ? 'steer' : 'turn_start',
          createdAt: Date.now(),
        })
      );
      activeThread.status = 'running';
      snapshot.optimisticStartedAt = activeThread.startedAt = Date.now();
      state.boardNeedsAutoScroll = true;
    }
    recomputeScopedStats();
    scheduleRender();

    const followsBoundPreset = Boolean(
      !activeThread.isNativeHost &&
      activeThread.presetKey &&
      state.composer.presetKey === activeThread.presetKey &&
      presetDispatchRoute(activeThread.presetKey, { ...state.composer, permissionMode }).presetKey
    );

    const sendRes = await rpcCall('sendToThread', {
      threadId: activeThread.id,
      message: text,
      prompt: text,
      mode,
      freshContext: mode === 'auto' ? freshContext : false,
      ...(followsBoundPreset ? {} : {
        ...(activeThread.provider === state.composer.provider && activeThread.model === state.composer.model ? {} :
          { provider: state.composer.provider, model: state.composer.model }),
        effort: state.composer.effort,
        ...steerPermissionFields,
      }),
    });
    if (epoch !== state.conversationEpoch) return;
    if (sendRes?.bypassed) {
      rollback();
      restoreDraft();
      showDispatchBypassedToast(sendRes);
      return;
    }
    if (requiresHostDispatch(sendRes)) {
      rollback();
      const relayed = await relayHostActions(sendRes);
      if (!relayed.delivered) restoreDraft();
      else collapseAfterSubmit();
      return;
    }

    const sendAction = sendRes?.action;
    if (sendAction === 'queued') {
      if (snapshot.optimisticItemId) {
        activeThread.items = activeThread.items.filter((item) => item.id !== snapshot.optimisticItemId);
        if (activeThread.status === 'running' && activeThread.startedAt === snapshot.optimisticStartedAt) {
          activeThread.status = snapshot.status;
          activeThread.startedAt = snapshot.startedAt;
        }
      }
      if (Array.isArray(sendRes?.queue)) {
        activeThread.queue = sendRes.queue.map((q, i) => normalizeQueueItem(q, i)).filter(Boolean);
      } else if (mode !== 'queue') {
        activeThread.queue = [...snapshot.queue, normalizeQueueItem({ id: `q_local_${Date.now()}`, text, createdAt: Date.now() })];
      }
      snapshot = null;
      recomputeScopedStats();
      showToast('已排入待发队列（当前回合结束后自动执行）', 'info');
    } else {
      snapshot = null;
      if (Array.isArray(sendRes?.queue)) {
        activeThread.queue = sendRes.queue.map((q, i) => normalizeQueueItem(q, i)).filter(Boolean);
      }
      if (sendAction === 'steered_live') showToast('Steer 即时纠偏指令已注入当前回合', 'success');
      else if (sendAction === 'steering_restart') showToast('↻ 当前引擎不支持热注入，已中断本轮并带新指令重启续跑', 'success');
      else if (sendAction === 'started' || sendAction === 'completed') showToast('已启动续聊回合', 'success');
      else if (mode === 'queue') showToast('已排入待发队列', 'success');
      else if (mode === 'steer') showToast('Steer 指令已发送，等待成员状态同步', 'info');
      else showToast('已发送续聊指令', 'success');
    }
    collapseAfterSubmit();
    scheduleRender();
  } catch (err) {
    if (epoch !== state.conversationEpoch) return;
    rollback();
    showToast(describeRpcError(err), 'error');
    restoreDraft();
  }
}

export async function handleQueueAction(threadId, action, queueItem, extra = {}) {
  const thread = state.threadsMap.get(threadId);
  if (!thread || !queueItem) return;
  try {
    const res = await rpcCall('manageQueue', {
      threadId,
      action,
      queueId: queueItem.id,
      queuedRunId: queueItem.id,
      itemId: queueItem.id,
      ...extra,
    });
    if (Array.isArray(res?.queue)) {
      thread.queue = res.queue.map((q, i) => normalizeQueueItem(q, i)).filter(Boolean);
    } else {
      const idx = thread.queue.findIndex((q) => q.id === queueItem.id);
      if (idx >= 0) {
        if (action === 'cancel' || action === 'promote_to_steer') {
          thread.queue.splice(idx, 1);
        } else if (action === 'edit' && extra.text) {
          thread.queue[idx].text = extra.text;
        } else if (action === 'reorder') {
          const swapIdx = extra.direction === 'up' ? idx - 1 : idx + 1;
          if (swapIdx >= 0 && swapIdx < thread.queue.length) {
            const tmp = thread.queue[idx];
            thread.queue[idx] = thread.queue[swapIdx];
            thread.queue[swapIdx] = tmp;
          }
        }
      }
    }
    if (action === 'promote_to_steer') {
      if (res?.steerResult?.action === 'steering_restart') {
        showToast('↻ 当前引擎不支持热注入，已中断本轮并带新指令重启续跑', 'success');
      } else {
        showToast('排队消息已提升为即时 Steer 注入', 'success');
      }
      await hydrateThreadDetails(threadId);
    }
    scheduleRender();
  } catch (err) {
    showToast(describeRpcError(err), 'error');
  }
}

export function renderHeaderAndTitleBar() {
  const standaloneSel = document.getElementById('standalone-conv-select');
  const convList = Array.isArray(state.availableConversations) ? state.availableConversations : [];
  const showStandaloneSel = !isEmbeddedHost() && (convList.length > 0 || state.conversationUnbound);
  if (standaloneSel) {
    standaloneSel.hidden = !showStandaloneSel;
    if (showStandaloneSel) {
      const unbound = state.conversationUnbound || !state.activeConversationId;
      const options = [];
      const seen = new Set();
      for (const c of convList) {
        const cid = String(c?.rootConversationId || c?.conversationId || '').trim();
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        const lbl = `${String(c.title || c.conversationTitle || cid.slice(0, 8))}${c.isRecentHost ? '（插件当前）' : ''}`;
        options.push(`<option value="${escapeHtml(cid)}">${escapeHtml(lbl)}</option>`);
      }
      if (unbound) {
        options.unshift(`<option value="">${convList.length > 0 ? '请选择要查看的对话…' : '暂无活跃对话（请从插件复制链接）'}</option>`);
      } else if (!seen.has(state.activeConversationId)) {
        // 已绑定会话尚未出现在候选列表（如刚由链接打开）：补充当前项，保证下拉选中态一致
        const cur = state.activeConversationId;
        options.unshift(`<option value="${escapeHtml(cur)}">${escapeHtml(state.conversationTitle || cur.slice(0, 8))}</option>`);
      }
      standaloneSel.innerHTML = options.join('');
      standaloneSel.value = unbound ? '' : state.activeConversationId;
      standaloneSel.title = unbound ? '尚未选择对话：请选择要查看的宿主对话，或从 IDE 插件侧栏复制链接' : '切换要查看的对话';
    }
  }

  const fallbackTitle = '当前对话';
  const headingGroup = document.getElementById('swarm-heading-group');
  const titleEl = document.getElementById('swarm-title');
  const subtitleEl = document.getElementById('swarm-subtitle');
  setText('swarm-title', 'AgentTower');
  const effCwd = state.conversationUnbound ? '' : getEffectiveCwd();
  const projName = String(state.projectName || '').trim() || (effCwd ? effCwd.replace(/\\/g, '/').split('/').filter(Boolean).pop() || '' : '');
  const convTitle = String(state.conversationTitle || '').trim();
  const subText = state.conversationUnbound ? (convTitle || '未选择对话') : (projName || convTitle || fallbackTitle);
  if (subtitleEl) {
    setText('swarm-subtitle', subText);
    subtitleEl.hidden = false;
  }
  const fullHover = [
    projName ? `项目：${projName}${effCwd ? ` (${effCwd})` : ''}` : effCwd ? `路径：${effCwd}` : '',
    convTitle ? `对话：${convTitle}` : '',
  ].filter(Boolean).join('\n') || 'AgentTower 协作工作台';
  if (headingGroup && headingGroup.title !== fullHover) headingGroup.title = fullHover;
  if (titleEl && titleEl.title !== fullHover) titleEl.title = 'AgentTower';

  const dot = document.getElementById('conn-status-dot');
  const lbl = document.getElementById('conn-status-label');
  if (dot && lbl) {
    dot.className = 'sw-live-dot ' + state.connMode;
    lbl.textContent =
      state.connMode === 'sse' ? '实时' : state.connMode === 'poll' ? '轮询' : state.connMode === 'offline' ? '离线' : state.connMode === 'unbound' ? '待选' : '连接中';
    // 独立网页端离线：守护进程升级重启后旧链接的会话凭据失效，需从插件侧栏重新复制访问链接
    const connTitle = state.connMode === 'offline'
      ? isEmbeddedHost() ? '连接已断开，正在自动重试' : '连接已断开；若后台守护进程刚升级重启，请从插件侧栏重新复制访问链接'
      : '实时同步连接状态';
    const badge = document.getElementById('conn-live-badge');
    if (badge && badge.title !== connTitle) badge.title = connTitle;
  }

  const dispToggleBtn = document.getElementById('btn-conv-dispatch-toggle');
  const dispToggleTxt = document.getElementById('conv-dispatch-text');
  const projEnabled = isProjectEnabled();
  const mode = currentOrchestrationMode();
  const effMode = !projEnabled ? 'passthrough' : mode;
  const modeMeta = orchestrationModeMeta(effMode);
  if (dispToggleBtn && dispToggleTxt) {
    const cls = `hdr-chip-btn mode-pill mode-info-btn ${modeMeta.cls}${state.modeSwitching ? ' is-switching' : ''}${state.conversationUnbound ? ' is-unbound' : ''}`;
    if (dispToggleBtn.className !== cls) dispToggleBtn.className = cls;
    dispToggleBtn.dataset.mode = state.conversationUnbound ? 'unbound' : effMode;
    dispToggleBtn.setAttribute('aria-expanded', String(!state.conversationUnbound && state.modePopoverOpen));
    dispToggleBtn.setAttribute('aria-disabled', String(state.conversationUnbound));
    if (dispToggleBtn.getAttribute('data-long-label') !== null) dispToggleBtn.removeAttribute('data-long-label');
    setText('conv-dispatch-text', '说明 ▾');
    dispToggleBtn.title = state.conversationUnbound
      ? '尚未选择对话：选择对话后可切换协作模式'
      : `当前协作模式：${modeMeta.name}（${modeMeta.desc}）· 点击查看模式说明与阵容`;
    dispToggleBtn.setAttribute('aria-label', dispToggleBtn.title);
  }
  document.querySelectorAll('#topbar-mode-seg [data-topbar-mode]').forEach((btn) => {
    const on = btn.dataset.topbarMode === effMode && !state.conversationUnbound;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.classList.toggle('is-switching', state.modeSwitching === btn.dataset.topbarMode);
  });
  renderModePopover();
  const morePop = document.getElementById('topbar-more-popover');
  if (morePop) morePop.hidden = !state.topbarMoreOpen;
  document.getElementById('btn-topbar-more')?.setAttribute('aria-expanded', String(state.topbarMoreOpen));
  setText('topbar-version-label', state.version ? `v${String(state.version).replace(/^v/, '')}` : 'AgentTower');

  const st = state.stats;
  const tokLabel = formatCompactNumber(st.totalTokens || 0);
  setText('hdr-telemetry-brief', `${st.running || 0} 运行 · ${tokLabel} Tok`);

  setText('popover-scope-title', `${state.conversationTitle || '当前独立对话'} · 实时消耗`);
  setText('stat-running-count', String(st.running || 0));
  setText('stat-pending-count', String(st.pending || 0));
  setText('stat-completed-count', String(st.completed || 0));
  setText('tok-input', formatExactNumber(st.inputTokens));
  setText('tok-cached', formatExactNumber(st.cachedTokens));
  setText('tok-reasoning', formatExactNumber(st.reasoningTokens));
  setText('tok-output', formatExactNumber(st.outputTokens));
  setText('tok-total', formatExactNumber(st.totalTokens));

  const urlBox = document.getElementById('studio-url-box');
  if (urlBox) urlBox.hidden = false;
}

/* ---------- 顶栏模式胶囊浮层（#conv-mode-popover：264px 单列、position: fixed 右对齐胶囊下沿） ---------- */
export function positionModePopover() {
  const pop = document.getElementById('conv-mode-popover');
  const pill = document.getElementById('btn-conv-dispatch-toggle');
  if (!pop || !pill || pop.hidden) return;
  let r = pill.getBoundingClientRect();
  if (!r.width) {
    const fallback = document.getElementById('topbar-mode-seg') || document.getElementById('btn-topbar-more');
    if (fallback) r = fallback.getBoundingClientRect();
  }
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = window.innerHeight;
  const width = Math.min(264, vw - 16);
  pop.style.width = `${width}px`;
  pop.style.top = `${Math.round(r.bottom + 6)}px`;
  pop.style.left = `${Math.round(Math.min(Math.max(8, r.right - width), vw - width - 8))}px`;
  pop.style.maxHeight = `${Math.max(160, vh - r.bottom - 14)}px`;
}

export function renderModePopover() {
  const pop = document.getElementById('conv-mode-popover');
  if (!pop) return;
  if (state.conversationUnbound) state.modePopoverOpen = false;
  if (!state.modePopoverOpen) {
    if (!pop.hidden) pop.hidden = true;
    return;
  }
  const projEnabled = isProjectEnabled();
  const mode = currentOrchestrationMode();
  const options = [...ORCHESTRATION_MODE_META];
  if (!options.some((m) => m.id === mode)) options.push(orchestrationModeMeta(mode));
  const defaultMeta = orchestrationModeMeta(state.defaultOrchestrationMode);
  // 会话级四档单选：未接管项目以「原生透传」为选中态；停用项目接管仅在项目配置页提供（防顶栏误关全项目）
  pop.innerHTML = `${options.map((m) => {
    const on = !projEnabled ? m.id === 'passthrough' : m.id === mode;
    const desc = !projEnabled && m.id === 'passthrough' ? '本项目未接管 · 零注入 · 放行宿主原生子 Agent' : m.desc;
    const summary = modeRosterSummary(m.id);
    const item = `<button type="button" role="menuitemradio" aria-checked="${on}" class="mode-pop-item ${escapeHtml(m.cls.split(' ')[0])}${on ? ' is-selected' : ''}" data-mode-option="${escapeHtml(m.id)}" tabindex="-1">
        <span class="mode-pop-radio" aria-hidden="true"></span>
        <span class="mode-pop-main"><span class="mode-pop-name">${escapeHtml(m.name)}</span><span class="mode-pop-desc">${escapeHtml(desc)}</span>${summary ? `<span class="mode-pop-roster" data-mode-roster="${escapeHtml(m.id)}">${escapeHtml(summary)}</span>` : ''}</span>
      </button>`;
    // 派发模式（简单 / 复杂）附「配置阵容 →」快捷入口（独立 menuitem，不嵌套在单选项按钮内）
    const roster = isNonDispatchMode(m.id) ? '' : `<button type="button" role="menuitem" class="mode-pop-roster-link" data-mode-goto-roster="${escapeHtml(m.id)}" tabindex="-1" aria-label="${escapeHtml(`配置${m.name}阵容`)}">配置阵容 →</button>`;
    return `<div class="mode-pop-row${on ? ' is-selected' : ''}" role="none">${item}${roster}</div>`;
  }).join('')}<div class="mode-pop-sep" role="separator"></div><button type="button" role="menuitem" class="mode-pop-foot" data-mode-goto-config tabindex="-1">新对话默认：${escapeHtml(defaultMeta.short)}（前往默认规则）</button>`;
  pop.hidden = false;
  positionModePopover();
}

export function openModePopover(focusSelected = false) {
  state.modePopoverOpen = true;
  renderModePopover();
  const pill = document.getElementById('btn-conv-dispatch-toggle');
  pill?.setAttribute('aria-expanded', 'true');
  if (focusSelected) {
    const pop = document.getElementById('conv-mode-popover');
    (pop?.querySelector('[role="menuitemradio"][aria-checked="true"]') || pop?.querySelector('[role^="menuitem"]'))?.focus({ preventScroll: true });
  }
}

export function closeModePopover(restoreFocus = false) {
  if (!state.modePopoverOpen) return;
  state.modePopoverOpen = false;
  renderModePopover();
  const pill = document.getElementById('btn-conv-dispatch-toggle');
  pill?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) (pill?.getClientRects?.().length ? pill : document.getElementById('btn-topbar-more'))?.focus({ preventScroll: true });
}

export function renderMainViewTabs() {
  if (state.activeView === 'global') state.activeView = 'settings';
  if (state.activeView === 'members') { state.collabTab = 'record'; state.recordTab = 'members'; }
  else if (state.activeView === 'diff') { state.collabTab = 'record'; state.recordTab = 'changes'; }
  const isCollab = state.activeView === 'board' || state.activeView === 'members' || state.activeView === 'diff';
  const mainView = isCollab ? state.activeView : 'settings';
  if (isCollab) state.collabView = mainView;
  const { scopedThreads, activeTasks, pendingWorktrees, activeWorktrees, pendingItems } = getCurrentWorkbenchModel();
  const enabledExtCount = state.customProviders.filter((c) => c.enabled !== false).length;
  const currentCount = activeTasks.length;
  if (!pendingItems.length) state.pendingCenterOpen = state.pendingCenterPage = false;
  if (state.taskDetailThreadId && !scopedThreads.some(t => t.id === state.taskDetailThreadId)) state.taskDetailThreadId = '';
  if (state.currentWorktreeDetailId && ![...pendingWorktrees, ...activeWorktrees].some(w => w.id === state.currentWorktreeDetailId)) state.currentWorktreeDetailId = '';

  const applyTabBadge = (id, count, legacy = false) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = String(count);
    el.hidden = legacy || count <= 0;
  };
  applyTabBadge('tab-badge-current', currentCount);
  applyTabBadge('tab-badge-board', currentCount, true);
  applyTabBadge('tab-badge-members', scopedThreads.length, true);
  applyTabBadge('tab-badge-diff', pendingWorktrees.length + activeWorktrees.length, true);
  applyTabBadge('tab-badge-extensions', enabledExtCount);
  const recordDot = document.getElementById('tab-dot-record');
  if (recordDot) recordDot.hidden = pendingWorktrees.length === 0;

  const hasProposal = !state.conversationUnbound && isProjectSpecEnabled() && Boolean(actionableSpecProposal(currentSpecCuration()));
  const update = state.systemUpdate;
  const latestVer = String(update?.latestVersion || '');
  const hasUpdate = update?.hasUpdate === true && Boolean(latestVer) && latestVer !== String(update?.dismissedVersion || '');
  const specDot = document.getElementById('settings-dot-project_spec');
  if (specDot) specDot.hidden = !hasProposal;
  const updateDot = document.getElementById('settings-dot-app_updates');
  if (updateDot) updateDot.hidden = !hasUpdate;
  const settingsDot = document.getElementById('tab-settings-dot');
  if (settingsDot) settingsDot.hidden = !(hasProposal || hasUpdate);

  document.querySelectorAll('#main-view-tabs .sw-tab').forEach((btn) => {
    const v = btn.dataset.view;
    const on = (v === 'settings') ? mainView === 'settings' : mainView !== 'settings';
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  });

  const collabBar = document.getElementById('collab-view-tabs');
  if (collabBar) collabBar.hidden = mainView === 'settings';
  document.querySelectorAll('#collab-view-tabs [data-collab-view]').forEach((btn) => {
    const on = (btn.dataset.collabView === 'record') ? (mainView !== 'settings' && state.collabTab === 'record') : (mainView !== 'settings' && state.collabTab === 'current');
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  });
  const recordSubnav = document.getElementById('record-subnav');
  if (recordSubnav) recordSubnav.hidden = mainView === 'settings' || state.collabTab !== 'record';
  document.querySelectorAll('#record-subnav [data-record-tab]').forEach((btn) => {
    const on = state.collabTab === 'record' && btn.dataset.recordTab === state.recordTab;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', String(on));
  });

  const legacyReqBanner = document.getElementById('global-requests-banner');
  if (legacyReqBanner) { legacyReqBanner.hidden = true; legacyReqBanner.innerHTML = ''; }
  const legacyIncBanner = document.getElementById('watchdog-incidents-banner');
  if (legacyIncBanner) { legacyIncBanner.hidden = true; legacyIncBanner.innerHTML = ''; }

  const subpage = state.activeView === 'board' && state.collabTab === 'current'
    ? (state.taskDetailThreadId ? 'task' : state.currentWorktreeDetailId ? 'worktree' : (state.pendingCenterOpen && state.pendingCenterPage ? 'pending' : ''))
    : '';
  const appEl = document.getElementById('studio-app');
  if (appEl) {
    appEl.dataset.view = mainView;
    appEl.dataset.collabTab = state.collabTab;
    if (subpage) appEl.dataset.collabSubpage = subpage;
    else delete appEl.dataset.collabSubpage;
    if (isPassthroughUi()) appEl.dataset.passthrough = 'true';
    else delete appEl.dataset.passthrough;
  }

  for (const v of ['board', 'members', 'diff', 'settings']) {
    const panel = document.getElementById(`view-${v}`);
    if (panel) panel.hidden = v === 'settings' ? mainView !== 'settings' : mainView !== v;
  }
  const currentPanel = document.getElementById('current-workbench-panel');
  if (currentPanel) currentPanel.hidden = !(mainView === 'board' && state.collabTab === 'current');
  const activityPanel = document.getElementById('record-activity-panel');
  if (activityPanel) activityPanel.hidden = !(mainView === 'board' && state.collabTab === 'record');
  const legacyGlobal = document.getElementById('view-global');
  if (legacyGlobal) legacyGlobal.hidden = true;
}

function getActiveExternalRunningThreads() {
  return getScopedThreads().filter((t) => !t.isNativeHost && isStatusActive(t.status));
}

export function renderDispatchPausedStrip() {
  const strip = document.getElementById('dispatch-paused-strip');
  if (!strip) return;
  if (state.activeView === 'settings' || state.activeView === 'global' || state.taskDetailThreadId || state.currentWorktreeDetailId || (state.pendingCenterOpen && state.pendingCenterPage)) {
    strip.hidden = true;
    return;
  }
  if (state.conversationUnbound) {
    // 未绑定对话：中性引导（非告警色、无操作按钮），不冒充直出模式
    strip.hidden = false;
    strip.classList.remove('is-frozen');
    strip.classList.add('is-unbound');
    strip.innerHTML = `
      <div class="dispatch-paused-msg">
        <strong>${escapeHtml(UNBOUND_CONVERSATION_HINT)}</strong>
      </div>
    `;
    return;
  }
  strip.classList.remove('is-unbound');
  if (!isProjectEnabled()) {
    // 空看板已由透传引导卡承载开启接管入口：看板视图下不再重复堆叠顶部横幅
    if (state.activeView === 'board' && shouldShowPassthroughGuide()) {
      strip.hidden = true;
      strip.classList.remove('is-passthrough');
      strip.innerHTML = '';
      return;
    }
    strip.hidden = false;
    strip.classList.remove('is-frozen');
    strip.classList.add('is-passthrough');
    strip.innerHTML = `
      <div class="dispatch-paused-msg">
        <strong>当前项目处于原生透传模式（未启用 AgentTower 接管，宿主内置子 Agent 全部原样可用）</strong>
      </div>
      <div class="dispatch-paused-actions">
        <button type="button" class="ghost-xs-btn is-accent" data-project-passthrough="enable">开启接管</button>
      </div>
    `;
    return;
  }
  const convPassthrough = currentOrchestrationMode() === 'passthrough';
  strip.classList.toggle('is-passthrough', convPassthrough);
  if (isConversationDispatchEnabled()) {
    strip.hidden = true;
    strip.innerHTML = '';
    return;
  }
  const runningExternal = getActiveExternalRunningThreads().length;
  const runningCount = Math.max(runningExternal, Number(state.conversationPolicy.runningCount || 0));
  const queuedCount = Number(state.conversationPolicy.queuedCount || 0);
  const pending = runningCount + queuedCount;
  strip.hidden = false;
  // 新对话默认即 direct：无在途 / 排队时为中性静音提示，有冻结任务时才升级为琥珀色告警；会话级原生透传沿用同一结构（绿叶提示 + 冻结/在途副标题）
  strip.classList.toggle('is-frozen', pending > 0);
  const detail = pending > 0
    ? `<div class="dispatch-paused-sub">待出队队列已冻结（${queuedCount} 项）${runningCount > 0 ? ` · 在途 ${runningCount} 项将自然收尾` : ''}</div>`
    : '';
  strip.innerHTML = `
      <div class="dispatch-paused-msg">
        <strong>${convPassthrough ? '当前对话处于原生透传模式（零注入，宿主内置子 Agent 全部原样可用）' : '当前对话处于直出模式（子 Agent 派发已关闭）'}</strong>
        ${detail}
      </div>
      <div class="dispatch-paused-actions">
        ${runningCount > 0 ? '<button type="button" class="ghost-xs-btn danger-txt" data-paused-action="cancel_running">中断在途任务</button>' : ''}
        <button type="button" class="ghost-xs-btn is-accent" data-paused-action="switch_relay">切为简单模式</button>
      </div>
    `;
}

const LIVE_HEALTH_INCIDENT_KINDS = new Set(['suspected_stall', 'budget_warning', 'ceiling_warning']);

export function renderWatchdogIncidentsBanner() {
  const banner = document.getElementById('watchdog-incidents-banner');
  if (!banner) return;
  const openIncidents = acceptOpenIncidents(state.healthIncidents);
  if (openIncidents.length === 0) {
    banner.hidden = true;
    banner.innerHTML = '';
    banner._incidentCards = '';
    return;
  }
  banner.hidden = false;
  const headHtml =
    openIncidents.length > 1
      ? `<div class="watchdog-banner-head"><span>运行监控告警 (${openIncidents.length})</span><button type="button" class="ghost-xs-btn" data-inc-action="dismiss_all">全部已读</button></div>`
      : '';
  const cardsHtml = openIncidents
    .slice(0, 4)
    .map((inc) => {
      const sev = inc.severity === 'error' ? 'sev-error' : inc.severity === 'info' ? 'sev-info' : 'sev-warning';
      const icon = inc.severity === 'error' ? '!' : inc.severity === 'info' ? '·' : '!';
      const thread = inc.threadId ? state.threadsMap.get(inc.threadId) : null;
      const kind = [inc.type, inc.kind, inc.state, inc.healthState].map((value) => String(value || '')).find((value) => LIVE_HEALTH_INCIDENT_KINDS.has(value)) || '';
      const pulse = thread?.livePulse;
      const runId = String(inc.runId || thread?.activeRunId || thread?.currentRun?.id || '');
      const canOperate = Boolean(thread && !thread.isNativeHost && isStatusActive(thread.status) && kind && runId && runId === thread.activeRunId);
      const threadBtn = thread
        ? `<button type="button" class="ghost-xs-btn" data-inc-action="locate" data-inc-thread="${escapeHtml(thread.id)}">定位成员</button>`
        : '';
      const liveActions = canOperate ? `
              ${kind !== 'ceiling_warning' && !pulse?.atHardCeiling ? `<button type="button" class="ghost-xs-btn" data-inc-action="extend" data-inc-id="${escapeHtml(inc.id)}" data-inc-thread="${escapeHtml(thread.id)}" data-inc-run="${escapeHtml(runId)}">+15 分钟续期</button>` : ''}
              ${pulse?.supportsNativeSteer === true ? `<button type="button" class="ghost-xs-btn" data-inc-action="nudge" data-inc-thread="${escapeHtml(thread.id)}" data-inc-run="${escapeHtml(runId)}">轻推一次</button>` : ''}
              <button type="button" class="ghost-xs-btn danger-txt" data-inc-action="stop" data-inc-thread="${escapeHtml(thread.id)}" data-inc-run="${escapeHtml(runId)}"${state.interruptTracker.has(thread.id) ? ' disabled' : ''}>优雅停止</button>` : '';
      return `
          <div class="watchdog-incident-card ${sev}" data-incident-id="${escapeHtml(inc.id)}">
            <div class="watchdog-inc-main">
              <div class="watchdog-inc-title">${icon} ${escapeHtml(inc.title || '子任务健康告警')}</div>
              ${inc.detail ? `<div class="watchdog-inc-detail">${escapeHtml(inc.detail)}</div>` : ''}
            </div>
            <div class="watchdog-inc-actions">
              ${liveActions}
              ${threadBtn}
              <button type="button" class="ghost-xs-btn" data-inc-action="dismiss" data-inc-id="${escapeHtml(inc.id)}">忽略</button>
            </div>
          </div>
        `;
    })
    .join('');
  const html = headHtml + cardsHtml;
  if (banner._incidentCards !== html) {
    banner.innerHTML = html;
    banner._incidentCards = html;
  }
}

export function renderGlobalRequestsBanner() {
  const banner = document.getElementById('global-requests-banner');
  if (!banner) return;
  const reqs = getScopedRequests();
  if (reqs.length === 0) {
    banner.hidden = true;
    banner._requestCards = '';
    banner.innerHTML = '';
    return;
  }
  banner.hidden = false;
  const html = reqs.map(req => renderRuntimeRequestCard(req, 'banner')).join('');
  if (banner._requestCards !== html) {
    banner.innerHTML = html;
    banner._requestCards = html;
  }
}

export function renderComposerState() {
  const settingsView = state.activeView === 'settings' || state.activeView === 'global';
  const composerEl = document.getElementById('at-composer');
  const barEl = document.getElementById('composer-bar');
  const composerHidden = !state.composerExpanded || settingsView || state.conversationUnbound;
  if (composerEl && composerEl.hidden !== composerHidden) composerEl.hidden = composerHidden;
  if (barEl && barEl.hidden !== composerHidden) barEl.hidden = composerHidden;
  if (composerHidden) state.composerPopoverOpen = false;
  const promptInput = document.getElementById('comp-prompt-input');
  const composerExpanded = !composerHidden;
  const expandBtn = document.getElementById('btn-composer-expand');
  const expandedBody = document.getElementById('composer-expanded-body');
  if (expandBtn) {
    expandBtn.hidden = true;
    expandBtn.setAttribute('aria-expanded', String(composerExpanded));
  }
  if (expandedBody) expandedBody.hidden = !composerExpanded;
  if (composerEl) {
    composerEl.classList.toggle('is-collapsed', !composerExpanded);
    composerEl.dataset.collapsed = String(!composerExpanded);
  }

  // 1. Popover 显示与目标线程列表同步
  const popEl = document.getElementById('composer-config-popover');
  if (popEl) popEl.hidden = !state.composerPopoverOpen;

  const targetSelect = document.getElementById('comp-target-thread');
  const scoped = getScopedThreads();
  if (targetSelect && document.activeElement !== targetSelect) {
    const opts = [
      `<option value="__NEW__">+ 新建交互线程（当前对话）</option>`,
      ...scoped.map((t) => {
        const s = STATUS_LABELS[normalizeStatus(t.status)] || t.status;
        const label = shortMemberName(t);
        return `<option value="${escapeHtml(t.id)}">${escapeHtml(label)} (${escapeHtml(s)})</option>`;
      }),
    ];
    targetSelect.innerHTML = opts.join('');
    if (state.selectedThreadId && scoped.some((t) => t.id === state.selectedThreadId)) {
      targetSelect.value = state.selectedThreadId;
    } else {
      targetSelect.value = '__NEW__';
    }
  }

  const disposable = document.getElementById('comp-ephemeral-chk')?.checked;
  const activeThread = !disposable && state.selectedThreadId ? state.threadsMap.get(state.selectedThreadId) : null;
  const isRunning = Boolean(activeThread && isStatusActive(activeThread.status));
  const preset = document.getElementById('comp-preset');
  if (preset) {
    preset.disabled = Boolean(activeThread);
    const selected = activeThread ? '' : presetDispatchRoute(state.composer.presetKey, state.composer, { activePoolOnly: true }).presetKey || '';
    // 全界面严锁勾选池：只列当前对话模式阵容中有效启用的成员（简单模式只有执行官；复杂模式按阶段开关）
    const groups = MEMBER_GROUPS.map((g) => {
      const members = activeGroupMembers(g.id);
      if (!members.length) return '';
      return `<optgroup label="${escapeHtml(g.title)}">${members.map((p) => `<option value="${escapeHtml(p.key)}">${escapeHtml(p.label || p.key)}</option>`).join('')}</optgroup>`;
    }).join('');
    preset.innerHTML = '<option value="">自定义</option>' + groups;
    preset.value = selected;
  }

  // 2. 更新紧凑配置胶囊文案（目标 · 引擎/模型 · 思考 · 隔离）
  const activeShortName = activeThread ? shortMemberName(activeThread) : '';
  const modShort = formatModelDisplay(
    state.composer.model,
    activeThread?.effectiveModel || activeThread?.meta?.effectiveModel || ''
  );
  const effShort = formatEffortDisplay(
    state.composer.effort,
    activeThread?.effectiveEffort || activeThread?.meta?.effectiveEffort || ''
  );
  const isoShort = state.composer.isolation === 'worktree' ? 'Worktree' : '共享';
  setText('comp-pill-text', '参数 ▾');
  const cfgPill = document.getElementById('btn-composer-cfg-pill');
  if (cfgPill) cfgPill.title = `${activeShortName || '新会话'} · ${formatProviderBadge(state.composer.provider)}/${modShort} · ${effShort} · ${isoShort}`;
  const targetHeading = activeThread
    ? `${isRunning ? '纠偏' : '继续对话'} · ${activeShortName}`
    : !disposable && state.composerTargetThreadId ? '收件人已离开，请重新选择目标' : '发送指令';
  setText('comp-target-heading', targetHeading);
  if (promptInput) {
    const placeholder = isRunning
      ? `输入即时纠偏指令，回车立即 Steer 注入给 ${activeShortName}…`
      : '向当前目标发指令（空闲续聊 / 运行中 Steer 纠偏，Ctrl+Enter 发送）...';
    if (promptInput.placeholder !== placeholder) promptInput.placeholder = placeholder;
  }

  // 3. 排队条渲染
  const queueStrip = document.getElementById('composer-queue-strip');
  const queueList = document.getElementById('queue-items-list');
  const qItems = activeThread?.queue || [];
  if (queueStrip && queueList) {
    if (composerHidden || qItems.length === 0) {
      queueStrip.hidden = true;
      queueList.innerHTML = '';
    } else {
      queueStrip.hidden = false;
      setText('queue-count', String(qItems.length));
      queueList.innerHTML = qItems
        .map(
          (q, idx) => `
          <div class="queue-item-row" data-qid="${escapeHtml(q.id)}">
            <span class="queue-item-text">${idx + 1}. ${escapeHtml(q.text)}</span>
            <div class="queue-item-btns">
              <button type="button" class="q-mini-btn" data-qact="up" data-qid="${escapeHtml(q.id)}" ${idx === 0 ? 'disabled' : ''}>↑</button>
              <button type="button" class="q-mini-btn" data-qact="down" data-qid="${escapeHtml(q.id)}" ${idx === qItems.length - 1 ? 'disabled' : ''}>↓</button>
              <button type="button" class="q-mini-btn promote" data-qact="promote_to_steer" data-qid="${escapeHtml(q.id)}">Steer</button>
              <button type="button" class="q-mini-btn" data-qact="cancel" data-qid="${escapeHtml(q.id)}">✕</button>
            </div>
          </div>`
        )
        .join('');
    }
  }

  // 4. 空闲发送 vs 运行中 Steer/排队/两段式中断
  const idleBox = document.getElementById('comp-idle-actions');
  const runBox = document.getElementById('comp-running-actions');
  const stopBtn = document.getElementById('btn-comp-stop');
  if (idleBox && runBox) {
    idleBox.hidden = isRunning;
    runBox.hidden = !isRunning;
  }
  const queueBtn = document.getElementById('btn-comp-queue');
  if (queueBtn) {
    queueBtn.hidden = !activeThread;
    if (queueBtn.textContent !== '加入排队') queueBtn.textContent = '加入排队';
  }
  const steerBtn = document.getElementById('btn-comp-steer');
  if (steerBtn) steerBtn.textContent = '立即纠偏';

  const sendBtn = document.getElementById('btn-comp-send');
  if (sendBtn) {
    sendBtn.textContent = '发送指令';
  }

  const stopCapability = activeThread ? threadCancelCapability(activeThread) : 'none';
  if (stopBtn) stopBtn.hidden = composerHidden || !activeThread || stopCapability === 'host_only' || stopCapability === 'none';
  if (stopBtn && activeThread) {
    const trk = state.interruptTracker.get(activeThread.id);
    stopBtn.className = trk?.escalated ? 'stop-btn force-escalated' : 'stop-btn';
    stopBtn.textContent = cancelButtonLabel(activeThread);
  }
}
