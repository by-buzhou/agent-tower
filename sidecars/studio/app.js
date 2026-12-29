/**
 * AgentTower · 前端工作台组合入口 v0.2.0（三类 Spec 按需注入 + 运行缓存安全清理 + 三档编排模式胶囊）（浏览器原生 ES Module，零构建依赖）
 * 像官方原生 Swarm 插件一样严格单会话独立隔离 (Per-Conversation Isolation)：
 * 1. 宿主内嵌模式绑定当前对话 conversationId（URL/sidecar 变化立即 resetForConversation 清空重拉），禁用 EventSource；
 * 2. 两行极简 Swarm 顶栏 + 空协作引导卡 + 无边框双列 Board + 聚合详情抽屉；
 * 3. 底部紧凑配置胶囊 Composer（联动型号/思考档位/跟随默认/自定义模型 ID/排队条/Steer/两段式 2 秒强制终止）。
 *
 * 本文件只做组合：安装 DOM 护栏与自绘下拉 → 写入环境相关初始状态 → 注册视图 → 绑定全局事件 →
 * 首屏同步渲染与秒表 → window.load 后延迟网络同步。各子模块位于 ./ui/*.js，顶层零副作用。
 */
import { installInnerHtmlNoopGuard } from './ui/dom-guards.js';
import { FALLBACK_PROVIDERS, ROLE_SLOT_META, STUDIO_FRONTEND_BUILD, getHostConversationId, getInitialQueryConversationId, getInitialQueryWorkspace, boardLimitFor, readStoredBoardPageSize, readStoredSettingsPane, seedPreset, settingsScopeOf, state } from './ui/state.js';
import { registerViews, renderApp, scheduleRender } from './ui/render.js';
import { isEmbeddedHost, showToast } from './ui/net.js';
import { normalizeProvidersCatalog } from './ui/normalize.js';
import { hasPendingGlobalPresetChanges, hasPendingPresetChanges, restorePresetDrafts, saveAllGlobalRolePresets, saveAllRolePresets } from './ui/presets.js';
import { presetOptions, syncComposerSelects } from './ui/options.js';
import { applyHostWorkspaceChange, connectRealtimeStream, loadBootstrap, recoverBootstrap, resolveEmbeddedHostWorkspace, resetForConversation } from './ui/stream.js';
import { renderDiffView } from './ui/worktree-view.js';
import { editGlobalRolePreset, editRolePreset, renderGlobalSettingsView, renderSettingsView } from './ui/config-view.js';
import { renderBoardWorkspace, renderCollabWorkspaceChrome, restorePendingForms } from './ui/board-view.js';
import { renderMemberDrawer, renderMembersView, startLiveStopwatchTicker } from './ui/members-view.js';
import { renderComposerState, renderDispatchPausedStrip, renderHeaderAndTitleBar, renderMainViewTabs } from './ui/composer.js';
import { initCustomSelect } from './ui/custom-select.js';
import { setupHostThemeSync } from './ui/theme.js';
import { bindGlobalEvents } from './ui/events.js';

/* ========================================================================
 * 15. 零阻塞首屏启动入口：同步完成首屏渲染后异步建连与宿主工作区对齐
 * ======================================================================== */
function checkHostConversationChange() {
  if (!isEmbeddedHost()) return false;
  const liveHostConv = getHostConversationId();
  if (liveHostConv === state.activeConversationId) return false;
  void resetForConversation(liveHostConv);
  return true;
}

function flushPendingAllPresets() {
  const tasks = [];
  if (hasPendingPresetChanges()) tasks.push(saveAllRolePresets());
  if (hasPendingGlobalPresetChanges()) tasks.push(saveAllGlobalRolePresets());
  return tasks.length ? Promise.all(tasks) : undefined;
}

function startDeferredNetworkSync() {
  window.sidecar?.onWorkspaceChange?.(applyHostWorkspaceChange);
  const workspaceReady = resolveEmbeddedHostWorkspace();
  const bootstrap = workspaceReady.then(() => loadBootstrap());
  return bootstrap
    // 扩展模板不在首屏拉取：首次进入「引擎与模型」或打开扩展向导时由 ensureExtensionProvidersLoaded 按需加载
    .then(() => flushPendingAllPresets())
    .catch((err) => {
      state.connMode = 'offline';
      scheduleRender();
      showToast(`正在等待编排守护服务就绪: ${err.message}`);
    })
    .finally(() => {
      connectRealtimeStream();
    });
}

function initStudioShellSync() {
  if (typeof window.sidecar?.onConversationChange === 'function') {
    window.sidecar.onConversationChange(checkHostConversationChange);
  }
  window.addEventListener('focus', checkHostConversationChange);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flushPendingAllPresets();
    // 侧栏重新可见且处于离线 / 首屏快照未就绪：幂等补拉完整 Bootstrap 唤醒重连（关开面板即可自愈）
    if (document.visibilityState === 'visible' && checkHostConversationChange()) return;
    if (document.visibilityState === 'visible' && (state.connMode === 'offline' || !state.bootstrapLoaded)) void recoverBootstrap();
  });
  window.addEventListener('pagehide', () => {
    // 只在页面离开时暂存本标签未提交的答案，下一次同会话快照读取后立即移除。
    const drafts = [...state.pendingFormDrafts].filter(([id]) => state.pendingRequests.has(id));
    if (drafts.length && state.rootConversationId) {
      try {
        sessionStorage.setItem(`at-answers:${state.rootConversationId}`, JSON.stringify(drafts.map(([id, answers]) => [id, [...answers]])));
      } catch { /* Webview 可禁用存储 */ }
    }
    void flushPendingAllPresets();
  });
  restorePresetDrafts();
  setupHostThemeSync();
  bindGlobalEvents();
  syncComposerSelects();
  renderApp();
  startLiveStopwatchTicker();
  window.__AT_BOOTED = true;

  // 确保 window.load 事件已触发完毕后再发起异步网络同步，杜绝宿主面板转圈圈
  // 首帧即可点击「分工」，把延迟启动的间隙也纳入首次快照等待。
  state.bootstrapPromise = new Promise(resolve => {
    const start = () => setTimeout(() => resolve(startDeferredNetworkSync()), 16);
    if (document.readyState === 'complete') start();
    else window.addEventListener('load', start, { once: true });
  });
}

/** 写入依赖宿主 / 浏览器环境的初始状态（与原 IIFE 求值 state 字面量时的取值一致）。 */
function initState() {
  state.workspace = getInitialQueryWorkspace();
  // 宿主 sidecar 硬锁定优先；独立网页端 ?conversationId= 仅作首屏初始绑定，之后可经顶栏下拉切换
  state.activeConversationId = getHostConversationId() || getInitialQueryConversationId();
  state.collabTab = 'current';
  state.recordTab = 'activity';
  state.conversationUnbound = !state.activeConversationId;
  state.connMode = isEmbeddedHost() ? 'poll' : 'connecting';
  state.settingsPane = readStoredSettingsPane();
  state.settingsScope = settingsScopeOf(state.settingsPane);
  state.settingsScopePanes[state.settingsScope] = state.settingsPane;
  state.lastSettingsPane = state.settingsPane;
  state.boardPageSize = readStoredBoardPageSize();
  state.boardVisibleLimit = boardLimitFor(state.boardPageSize);
  // 离线兜底：内置种子成员（含 group / enabled / builtin）；Bootstrap 下发的动态成员池随后整体覆盖
  for (const slot of ROLE_SLOT_META) {
    state.presets[slot.key] = seedPreset(slot.key);
    state.globalPresets[slot.key] = seedPreset(slot.key);
  }
  state.providers = normalizeProvidersCatalog(FALLBACK_PROVIDERS, false, []);
  state.loadedAssetHash = document.querySelector('meta[name="agent-tower-asset-hash"]')?.content || '';
}

function bootStudio() {
  installInnerHtmlNoopGuard();
  const isGlobalSelect = (el) => el.dataset.psScope === 'global' || Boolean(el.closest?.('#global-role-presets-grid'));
  state.closeCustomSelect = initCustomSelect({
    getOptions: (el) => presetOptions((isGlobalSelect(el) ? state.globalPresets : state.presets)[el.dataset.psKey], el.dataset.psField),
    onChoose: (el, value) => (isGlobalSelect(el) ? editGlobalRolePreset : editRolePreset)(el.dataset.psKey, el.dataset.psField, value),
    onOpenChange: (open) => {
      state.uiRenderFrozen = open;
      if (!open && state.uiRenderDeferred) {
        state.uiRenderDeferred = false;
        scheduleRender();
      }
    },
  });
  const tag = document.getElementById('studio-build-tag');
  if (tag) tag.textContent = `前端构建 ${STUDIO_FRONTEND_BUILD}`;
  initState();
  registerViews({
    chrome: [renderHeaderAndTitleBar, renderMainViewTabs, renderCollabWorkspaceChrome, renderDispatchPausedStrip],
    main: { board: renderBoardWorkspace, members: renderMembersView, diff: renderDiffView, settings: renderSettingsView, global: renderGlobalSettingsView },
    drawer: () => {
      renderMemberDrawer();
      restorePendingForms(document.getElementById('md-timeline-body'));
    },
    composer: renderComposerState,
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initStudioShellSync);
  } else {
    initStudioShellSync();
  }
}

bootStudio();
