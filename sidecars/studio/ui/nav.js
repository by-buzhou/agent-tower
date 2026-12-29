/**
 * AgentTower Studio — 主视图切换与文件定位 (`ui/nav.js`)

 */







import { pathToFileUri, projectPathKey, shortenPath } from './format.js';
import { GLOBAL_SETTINGS_PANES, PROJECT_SETTINGS_PANES, state, SETTINGS_PANES } from './state.js';
import { resetBoardFollow, scheduleRender } from './render.js';
import { copyPlainText, showToast } from './net.js';
import { refreshWorktreesList } from './worktree-view.js';
import { ensureExtensionProvidersLoaded } from './config-view.js';
function applyCollaborationRoute(nextView, collabTab, recordTab) {
  state.activeView = nextView;
  state.collabView = nextView;
  state.collabTab = collabTab;
  state.recordTab = recordTab;
  state.topbarMoreOpen = false;
  state.modePopoverOpen = false;
  state.queuePanelOpen = false;
  const appEl = document.getElementById('studio-app');
  if (appEl) appEl.dataset.view = nextView;
  scheduleRender();
}

export function openCollabTab(tab, recordTab = '') {
  state.mainScrollResetPending = false;
  const area = document.getElementById('studio-main');
  if (area) area.scrollTop = 0;
  const isRecord = tab === 'record' || tab === 'members' || tab === 'diff';
  if (!isRecord) {
    state.taskDetailThreadId = '';
    state.currentWorktreeDetailId = '';
    state.pendingCenterPage = false;
    state.pendingCenterOpen = false;
    state.collabTab = 'current';
    applyCollaborationRoute('board', 'current', state.recordTab || 'activity');
    void refreshWorktreesList();
    return;
  }
  const sub = tab === 'members' ? 'members' : tab === 'diff' ? 'changes' : (['activity', 'members', 'changes'].includes(recordTab) ? recordTab : (['activity', 'members', 'changes'].includes(state.recordTab) ? state.recordTab : 'activity'));
  const nextView = sub === 'members' ? 'members' : sub === 'changes' ? 'diff' : 'board';
  state.taskDetailThreadId = '';
  state.currentWorktreeDetailId = '';
  state.pendingCenterPage = false;
  state.pendingCenterOpen = false;
  if (sub === 'activity') resetBoardFollow();
  applyCollaborationRoute(nextView, 'record', sub);
  if (sub === 'changes') void refreshWorktreesList();
}

export function openRecordTab(recordTab) {
  openCollabTab('record', recordTab);
}

export function openTaskDetail(threadId) {
  if (!threadId || !state.threadsMap.has(threadId)) return;
  state.taskDetailThreadId = threadId;
  state.currentWorktreeDetailId = '';
  state.pendingCenterPage = false;
  if (state.activeView !== 'board' || state.collabTab !== 'current') {
    state.activeView = 'board';
    state.collabTab = 'current';
    state.collabView = 'board';
  }
  state.queuePanelOpen = false;
  state.mainScrollResetPending = true;
  scheduleRender();
}

export function openWorktreeTaskDetail(worktreeId) {
  if (!worktreeId) return;
  state.currentWorktreeDetailId = String(worktreeId);
  state.taskDetailThreadId = '';
  state.pendingCenterPage = false;
  state.activeView = 'board';
  state.collabTab = 'current';
  state.collabView = 'board';
  state.queuePanelOpen = false;
  state.mainScrollResetPending = true;
  scheduleRender();
}

export function setActiveView(viewName) {
  const requested = String(viewName || 'board');
  const isLegacyGlobal = requested === 'global';
  const isSettings = requested === 'settings' || isLegacyGlobal;
  if (!isSettings) {
    if (requested === 'members') openCollabTab('record', 'members');
    else if (requested === 'diff') openCollabTab('record', 'changes');
    else if (requested === 'record' || requested === 'activity') openCollabTab('record', 'activity');
    else openCollabTab('current');
    return;
  }
  state.activeView = 'settings';
  if (isLegacyGlobal) {
    const rememberedGlobal = state.settingsScopePanes.global;
    state.settingsPane = GLOBAL_SETTINGS_PANES.includes(rememberedGlobal) ? rememberedGlobal : 'global_defaults';
    state.settingsMobileDetail = true;
  } else {
    const remembered = SETTINGS_PANES.includes(state.settingsPane) ? state.settingsPane : state.lastSettingsPane;
    state.settingsPane = SETTINGS_PANES.includes(remembered) ? remembered : 'project_collab';
    state.settingsMobileDetail = false;
  }
  state.settingsScope = state.settingsPane.startsWith('project_') ? 'project' : state.settingsPane.startsWith('app_') ? 'app' : 'global';
  state.settingsScopePanes[state.settingsScope] = state.settingsPane;
  state.lastSettingsPane = state.settingsPane;
  state.composerPopoverOpen = false;
  state.queuePanelOpen = false;
  state.mainScrollResetPending = true;
  const appEl = document.getElementById('studio-app');
  if (appEl) appEl.dataset.view = 'settings';
  state.topbarMoreOpen = false;
  state.modePopoverOpen = false;
  const area = document.getElementById('studio-main');
  if (area) area.scrollTop = 0;
  if (state.settingsPane === 'app_engines') void ensureExtensionProvidersLoaded({ auto: true });
  document.querySelector('#main-view-tabs .sw-tab[data-view="settings"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  scheduleRender();
}

export function openFileInHostOrInspector(filePath, baseDir = '') {
  if (!filePath) return;
  if (window.sidecar?.ui?.toggleAuxPane) {
    const uri = pathToFileUri(filePath, baseDir);
    window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri });
    showToast(`已在宿主侧栏请求打开 ${shortenPath(filePath)}`);
    return;
  }
  // 独立浏览器无宿主侧栏：命中当前 Diff 文件则切到变更页并选中，否则复制完整路径供本地编辑器打开
  const diffPath = matchCurrentDiffFile(filePath, baseDir);
  if (diffPath) {
    state.selectedDiffFile = diffPath;
    setActiveView('diff');
    showToast(`独立浏览器模式：已在变更页定位 ${shortenPath(diffPath)}`);
    return;
  }
  const fullPath = resolveFullPath(filePath, baseDir);
  void copyPlainText(fullPath).then((ok) => showToast(
    ok ? `独立浏览器模式：已复制文件路径 ${fullPath}` : `独立浏览器模式：复制失败，文件路径 ${fullPath}`,
    ok ? 'success' : 'error'
  ));
}

function resolveFullPath(rawPath, baseDir = '') {
  const p = String(rawPath || '');
  if (/^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\\\') || !baseDir) return p;
  return `${String(baseDir).replace(/[\\/]+$/, '')}/${p.replace(/^(\.[\\/])+/, '').replace(/^[\\/]+/, '')}`;
}

function diffPathKey(p, foldCase = false) {
  const norm = projectPathKey(p).replace(/^\.\//, '').replace(/^\/+/, '');
  return foldCase ? norm.toLowerCase() : norm;
}

/** 在当前 Diff 文件列表中查找目标文件（兼容相对 / 绝对路径，仅 Windows 盘符路径忽略大小写），返回 Diff 内的原始路径。 */
function matchCurrentDiffFile(filePath, baseDir = '') {
  const files = Array.isArray(state.currentWorktreeDiff?.files) ? state.currentWorktreeDiff.files : [];
  const resolved = resolveFullPath(filePath, baseDir);
  const foldCase = /^[a-zA-Z]:/.test(resolved) || /^[a-zA-Z]:/.test(String(filePath || '')) || /^[a-zA-Z]:/.test(String(baseDir || ''));
  const target = diffPathKey(filePath, foldCase);
  const full = diffPathKey(resolved, foldCase);
  for (const f of files) {
    const raw = typeof f === 'string' ? f : String(f?.path || f?.filePath || f?.file || '');
    const key = diffPathKey(raw, foldCase);
    if (!key) continue;
    if (key === target || key === full || full.endsWith(`/${key}`) || target.endsWith(`/${key}`)) return raw;
  }
  return '';
}
