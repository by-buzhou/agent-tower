/**
 * AgentTower Studio — 工区（Worktree）动态与履历 (`ui/worktree-view.js`)
 * 单列卡片流：上半区「正在干 / 待收尾」只认磁盘活体分支，下半区「本对话做过的活」读后端冻结快照。
 * 进页与刷新只拉无补丁的轻量文件统计；单文件补丁点「▸Diff」才按需加载，并以递增序号防乱序。
 */
import { escapeHtml, formatDurationMs, formatTimeShort, renderUnifiedDiffHtml, shortenPath } from './format.js';
import { getEffectiveConversationId, getEffectiveCwd, getScopedWorktreeHistory, getScopedWorktrees, isStatusActive, isStatusPendingIntervention, state } from './state.js';
import { scheduleRender } from './render.js';
import { armOrConfirm, rpcCall, showToast } from './net.js';
import { normalizeWorktree, normalizeWorktreeHistory, shortMemberName } from './normalize.js';

const fileDiffKey = (wtId, filePath) => `${wtId}\n${filePath}`;

export async function refreshWorktreesList() {
  try {
    const convId = getEffectiveConversationId();
    if (!convId) return;
    const epoch = state.conversationEpoch;
    const seq = ++state.worktreeListSeq;
    const res = await rpcCall('listWorktrees', { conversationId: convId, workspace: undefined, includeHistory: true, includeFiles: true });
    if (seq !== state.worktreeListSeq || epoch !== state.conversationEpoch || convId !== getEffectiveConversationId()) return;
    const list = Array.isArray(res) ? res : res?.worktrees || [];
    state.worktrees = list.map((w, i) => normalizeWorktree(w, i)).filter(Boolean);
    state.worktreeHistory = (Array.isArray(res?.history) ? res.history : []).map((h, i) => normalizeWorktreeHistory(h, i)).filter(Boolean);
    const liveFiles = new Set(state.worktrees.flatMap(w => (w.files || []).map(f => fileDiffKey(w.id, f.path))));
    for (const key of [...state.worktreeFileDiffs.keys()]) {
      if (!liveFiles.has(key)) state.worktreeFileDiffs.delete(key);
    }
    state.worktreeFocusReady = true;
    scheduleRender();
  } catch {}
}

/** 看板右栏 / 成员页分支标签跳转：记下目标卡片，渲染后滚动高亮（列表刷新完仍未命中则放弃）。 */
export function focusWorktreeCard(id, threadId = '') {
  state.worktreeFocusId = String(id || '');
  state.worktreeFocusThreadId = threadId;
  state.worktreeFocusPending = Boolean(id || threadId);
  state.worktreeFocusReady = false;
  scheduleRender();
}

/** 按线程定位卡片：优先活体分支，其次本对话履历。 */
export function worktreeCardIdForThread(threadId) {
  const live = getScopedWorktrees().find((w) => w.threadId === threadId);
  if (live) return live.id;
  return getScopedWorktreeHistory().find((h) => h.threadId === threadId)?.id || '';
}

/** 展开 / 收起单文件补丁；仅展开时按需请求 `includePatch: true`，迟到或已作废的响应一律丢弃。 */
export async function toggleWorktreeFileDiff(wtId, filePath) {
  const key = fileDiffKey(wtId, filePath);
  if (state.worktreeFileDiffs.has(key)) {
    state.worktreeFileDiffs.delete(key);
    scheduleRender();
    return;
  }
  const wt = getScopedWorktrees().find((w) => w.id === wtId);
  if (!wt) return;
  const seq = ++state.worktreeDiffSeq;
  const epoch = state.conversationEpoch;
  state.worktreeFileDiffs.set(key, { seq, loading: true, diff: '', error: '' });
  scheduleRender();
  try {
    const res = await rpcCall('getWorktreeDiff', {
      workspace: wt.projectRoot || undefined,
      worktreeId: wt.id,
      threadId: wt.threadId || undefined,
      worktreePath: wt.path || undefined,
      filePath,
      includePatch: true,
    });
    if (epoch !== state.conversationEpoch || state.worktreeFileDiffs.get(key)?.seq !== seq) return;
    const files = Array.isArray(res?.files) ? res.files : [];
    const hit = files.find((f) => String(f?.path || '') === filePath) || files[0];
    state.worktreeFileDiffs.set(key, { seq, loading: false, diff: String(hit?.diff ?? res?.diff ?? ''), error: '' });
  } catch (err) {
    if (epoch !== state.conversationEpoch || state.worktreeFileDiffs.get(key)?.seq !== seq) return;
    state.worktreeFileDiffs.set(key, { seq, loading: false, diff: '', error: err?.message || String(err) });
  }
  scheduleRender();
}

const cleanupConfirmKey = (wt) => `wt:${state.conversationEpoch}:${wt.id}:${wt.dirty ? 'force' : 'clean'}`;
export const worktreeCleanupConfirmKey = cleanupConfirmKey;

/** 非运行态残留分支兜底：二次确认后丢弃清理（未合入改动随目录一并丢弃）。 */
export async function handleCleanupWorktree(wtId) {
  const wt = getScopedWorktrees().find((w) => w.id === wtId);
  if (!wt || classifyLiveWorktrees([wt]).active.length) return;
  const force = Boolean(wt.dirty);
  if (!armOrConfirm(cleanupConfirmKey(wt), `${force ? '该分支仍有未合入改动，清理后将永久丢弃！' : ''}请再次点击确认丢弃清理「${wt.branch}」`)) return;
  const cwd = wt.projectRoot || getEffectiveCwd();
  const epoch = state.conversationEpoch;
  try {
    const res = await rpcCall('cleanupWorktree', {
      worktreeId: wt.id,
      threadId: wt.threadId || undefined,
      worktreePath: wt.path || undefined,
      cwd: cwd || undefined,
      workspace: cwd || undefined,
      force,
      deleteBranch: false,
    });
    if (epoch !== state.conversationEpoch) return;
    if (res?.historyError) showToast(`工区已清理，${res.historyError}`, 'error');
    else showToast('🗑 工区分支已丢弃清理', 'success');
    state.worktrees = state.worktrees.filter((w) => w.id !== wt.id);
    if (state.currentWorktreeDetailId === wt.id) state.currentWorktreeDetailId = '';
    await refreshWorktreesList();
  } catch (err) {
    if (epoch === state.conversationEpoch) showToast(err.message, 'error');
  }
}

export function worktreeOwnerLabel(wt) {
  const t = wt?.threadId ? state.threadsMap.get(wt.threadId) : null;
  return t ? shortMemberName(t) : (String(wt?.memberLabel || '').trim() || '已归档成员');
}

export function worktreeStats(wt) {
  const files = Array.isArray(wt?.files) ? wt.files : [];
  const sum = (key) => files.reduce((acc, f) => acc + (Number(f?.[key]) || 0), 0);
  return {
    filesCount: Math.max(Number(wt?.filesCount) || 0, files.length),
    additions: Number(wt?.additions) || sum('additions'),
    deletions: Number(wt?.deletions) || sum('deletions'),
  };
}

export function classifyLiveWorktrees(live = getScopedWorktrees()) {
  const active = [];
  const pending = [];
  for (const wt of live || []) {
    const t = wt.threadId ? state.threadsMap.get(wt.threadId) : null;
    const archived = Boolean(t?.archived || (wt.threadId && state.archivedThreadIds.has(wt.threadId)));
    const ownerActive = !archived && (isStatusActive(t?.status || wt.threadStatus) || (t && isStatusPendingIntervention(t)));
    if (ownerActive) active.push(wt);
    else pending.push(wt);
  }
  return { active, pending };
}

export function renderWorktreeFilesAndDiffsHtml(wt, baseDirOverride = '') {
  const files = Array.isArray(wt?.files) ? wt.files : [];
  return filePillsHtml(files, Math.max(worktreeStats(wt).filesCount, files.length), baseDirOverride || wt?.path || wt?.cwd || '', wt?.id || '') + expandedDiffsHtml(wt);
}

/* ---------- 渲染 ---------- */
function coarseElapsed(ms) {
  const min = Math.floor(Math.max(0, Number(ms) || 0) / 60000);
  if (min < 1) return '不到 1 分钟';
  if (min < 60) return `${min} 分钟`;
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}

function memberPillHtml(label) {
  return label ? `<span class="wt-member-pill">${escapeHtml(label)}</span>` : '';
}

function filePillsHtml(files, total, baseDir, wtId = '') {
  if (!files.length) return '';
  const pills = files.map((f) => {
    const open = wtId ? state.worktreeFileDiffs.has(fileDiffKey(wtId, f.path)) : false;
    const toggle = wtId
      ? `<button type="button" class="wt-file-diff-toggle" data-wt-diff-toggle="${escapeHtml(wtId)}" data-wt-diff-file="${escapeHtml(f.path)}" aria-expanded="${open}" title="${open ? '收起补丁' : '查看该文件补丁'}">${open ? '▾' : '▸Diff'}</button>`
      : '';
    return `<span class="wt-file-pill"><button type="button" class="wt-file-name" data-open-file="${escapeHtml(f.path)}" data-base-dir="${escapeHtml(baseDir)}" title="${escapeHtml(f.path)}"><span class="wt-file-status">${escapeHtml(f.status)}</span>${escapeHtml(shortenPath(f.path))}</button><span class="stat-add">+${f.additions}</span><span class="stat-del">-${f.deletions}</span>${toggle}</span>`;
  });
  const more = total > files.length ? `<span class="wt-file-more">另 ${total - files.length} 个文件</span>` : '';
  return `<div class="wt-file-pills">${pills.join('')}${more}</div>`;
}

function expandedDiffsHtml(wt) {
  const blocks = [];
  for (const [key, entry] of state.worktreeFileDiffs) {
    if (!key.startsWith(`${wt.id}\n`)) continue;
    const filePath = key.slice(wt.id.length + 1);
    const body = entry.loading
      ? '<p class="wt-diff-loading">正在加载补丁…</p>'
      : entry.error
        ? `<div class="error-inline-box">读取补丁失败：${escapeHtml(entry.error)}</div>`
        : entry.diff.trim() ? renderUnifiedDiffHtml(entry.diff) : '<p class="wt-diff-loading">该文件暂无补丁内容。</p>';
    blocks.push(`<div class="diff-file-block"><div class="diff-file-header"><span class="wt-diff-path">${escapeHtml(filePath)}</span></div><div class="wt-diff-body">${body}</div></div>`);
  }
  return blocks.join('');
}

function liveCardHtml(wt, now, group = 'pending') {
  const thread = wt.threadId ? state.threadsMap.get(wt.threadId) : null;
  const status = thread?.status || wt.threadStatus || '';
  const running = isStatusActive(status);
  const protectedBranch = group === 'active';
  const stateLabel = protectedBranch ? '进行中 · 分支受保护' : wt.integratedAt ? '已合入 · 待清理' : (!thread ? '孤立改动 · 待收尾' : '待收尾 · 未合入改动');
  const createdAt = Number(thread?.createdAt || wt.threadCreatedAt) || 0;
  const endAt = running ? now : Number(thread?.updatedAt || wt.threadUpdatedAt) || 0;
  const elapsed = createdAt && endAt > createdAt ? coarseElapsed(endAt - createdAt) : '';
  const progress = String(wt.integratedAt ? '改动已合入主工作区，隔离目录待清理' : wt.liveStep || (protectedBranch ? '正在推进代码改动' : '改动保留在隔离分支，待合入或清理')).replace(/\s+/g, ' ').slice(0, 100);
  const member = worktreeOwnerLabel(wt);
  const armed = (state.pendingConfirms.get(cleanupConfirmKey(wt)) || 0) > Date.now();
  const stats = worktreeStats(wt);
  const actions = [
    wt.threadId && state.threadsMap.has(wt.threadId) ? `<button type="button" class="ghost-xs-btn" data-wt-open-task="${escapeHtml(wt.threadId)}">查看任务 ↗</button>` : '',
    protectedBranch ? '' : `<button type="button" class="ghost-xs-btn danger-txt" data-wt-cleanup="${escapeHtml(wt.id)}">${armed ? '确认丢弃?' : '丢弃清理'}</button>`,
  ].filter(Boolean).join('');
  return `<article class="wt-card${state.worktreeFocusId === wt.id ? ' is-focused' : ''}" data-wt-card="${escapeHtml(wt.id)}">
    <div class="wt-card-head">
      <span class="wt-dot ${protectedBranch ? 'is-running' : 'is-idle'}" aria-hidden="true"></span>
      <span class="wt-card-title">${escapeHtml(wt.threadTitle || wt.branch)}</span>
      ${memberPillHtml(member)}
      <span class="wt-card-state">${escapeHtml(stateLabel)}${elapsed ? ` · ${escapeHtml(elapsed)}` : ''}</span>
    </div>
    <div class="wt-card-sub"><span class="wt-card-progress">${escapeHtml(progress)}</span><span class="wt-card-branch">分支：${escapeHtml(wt.branch)}</span></div>
    <div class="wt-card-stats">${stats.filesCount} 个文件改动 <span class="stat-add">+${stats.additions}</span> <span class="stat-del">-${stats.deletions}</span></div>
    ${renderWorktreeFilesAndDiffsHtml(wt)}
    ${actions ? `<div class="wt-card-actions">${actions}</div>` : ''}
  </article>`;
}

const OUTCOME_BADGES = {
  integrated: ['✓ 已合入并清理', 'is-done'],
  merged: ['✓ 已合入', 'is-done'],
  no_changes: ['✓ 无改动回收', 'is-done'],
  cleaned: ['已清理', 'is-idle'],
  discarded: ['已丢弃', 'is-idle'],
  cache_cleaned: ['🧹 缓存清理回收', 'is-idle'],
  removed: ['已移除', 'is-idle'],
};

function historyCardHtml(h) {
  const [badge, tone] = Object.hasOwn(OUTCOME_BADGES, h.outcome) ? OUTCOME_BADGES[h.outcome] : ['已归档', 'is-idle'];
  const thread = h.threadId && !h.threadArchived ? state.threadsMap.get(h.threadId) : null;
  const when = [h.completedAt ? formatTimeShort(h.completedAt) : '', h.durationMs ? `耗时 ${formatDurationMs(h.durationMs)}` : ''].filter(Boolean).join(' · ');
  return `<article class="wt-card wt-card--history${state.worktreeFocusId === h.id ? ' is-focused' : ''}" data-wt-card="${escapeHtml(h.id)}">
    <div class="wt-card-head">
      <span class="wt-outcome-badge ${tone}">${escapeHtml(badge)}</span>
      <span class="wt-card-title">${escapeHtml(h.title || h.branch)}</span>
      ${memberPillHtml(thread ? shortMemberName(thread) : h.memberLabel)}
      ${when ? `<span class="wt-card-state">${escapeHtml(when)}</span>` : ''}
    </div>
    ${h.summary ? `<p class="wt-card-summary">${escapeHtml(h.summary)}</p>` : ''}
    ${filePillsHtml(h.files, Math.max(h.filesCount || 0, h.files.length), h.repoRoot)}
    ${thread ? `<div class="wt-card-actions"><button type="button" class="ghost-xs-btn" data-wt-open-task="${escapeHtml(h.threadId)}">查看任务 ↗</button></div>` : ''}
  </article>`;
}

export function renderWorktreeDetailPageHtml(wt) {
  const thread = wt.threadId ? state.threadsMap.get(wt.threadId) : null;
  const active = classifyLiveWorktrees([wt]).active.length > 0;
  const stats = worktreeStats(wt);
  const armed = (state.pendingConfirms.get(cleanupConfirmKey(wt)) || 0) > Date.now();
  return `<section class="task-worktree-detail" data-wt-detail="${escapeHtml(wt.id)}">
    <div class="task-detail-topbar">
      <button type="button" class="task-back-btn" data-task-back="1">‹ 当前任务</button>
      <span class="task-detail-topbar-title">待收尾改动详情</span>
    </div>
    <div class="task-hero-card">
      <div class="task-hero-kicker">代码改动 · ${escapeHtml(worktreeOwnerLabel(wt))}</div>
      <h3 class="task-hero-title">${escapeHtml(wt.threadTitle || wt.branch)}</h3>
      <p class="task-hero-summary">分支 ${escapeHtml(wt.branch)} · ${stats.filesCount} 个文件改动（+${stats.additions} / -${stats.deletions}）${active ? ' · 进行中，分支受保护' : ''}</p>
      <div class="task-inline-actions">
        ${wt.threadId && thread ? `<button type="button" class="ghost-xs-btn" data-wt-open-task="${escapeHtml(wt.threadId)}">查看负责人任务</button>` : ''}
        ${wt.threadId && thread ? `<button type="button" class="ghost-xs-btn" data-wt-goto-activity="${escapeHtml(wt.threadId)}">去协作动态看对话</button>` : '<button type="button" class="ghost-xs-btn" data-wt-goto-activity="">去协作动态看历史</button>'}
        ${active ? '' : `<button type="button" class="ghost-xs-btn danger-txt" data-wt-cleanup="${escapeHtml(wt.id)}">${armed ? '确认丢弃?' : '丢弃清理'}</button>`}
      </div>
    </div>
    <section class="task-detail-section"><h4 class="task-section-title">文件列表（点击 Diff 按需展开）</h4>${renderWorktreeFilesAndDiffsHtml(wt) || '<p class="sub-note">暂无文件改动统计。</p>'}</section>
  </section>`;
}

/* ---------- 记录 · 代码改动 ---------- */
export function renderDiffView() {
  const viewer = document.getElementById('wt-diff-viewer');
  if (!viewer) return;
  const q = String(state.boardSearch || '').trim().toLowerCase();
  const matches = (w, isHistory = false) => !q || `${w.branch || ''} ${w.title || w.threadTitle || ''} ${w.memberLabel || ''} ${worktreeOwnerLabel(w)} ${(w.files || []).map(f => f.path).join(' ')}`.toLowerCase().includes(q);
  const liveGroups = classifyLiveWorktrees(getScopedWorktrees());
  const pending = liveGroups.pending.filter(w => matches(w));
  const active = liveGroups.active.filter(w => matches(w));
  const history = getScopedWorktreeHistory().filter(h => matches(h, true));
  if (state.worktreeFocusPending && state.worktreeFocusThreadId) {
    state.worktreeFocusId = worktreeCardIdForThread(state.worktreeFocusThreadId);
  }
  const now = Date.now();
  const html = !pending.length && !active.length && !history.length
    ? `<div class="empty-stage-box"><p>${q ? '当前搜索条件下没有匹配的代码改动。' : '这个对话还没有代码改动记录。选择「独立 Worktree」派发后，改动会按状态汇总在这里。'}</p></div>`
    : `<section class="wt-section" data-wt-section="pending">
        <h3 class="wt-section-title">待收尾改动 <span class="num">(${pending.length})</span></h3>
        ${pending.length ? pending.map((wt) => liveCardHtml(wt, now, 'pending')).join('') : '<p class="wt-section-empty">暂无待收尾或孤立改动。</p>'}
      </section>
      <section class="wt-section" data-wt-section="active">
        <h3 class="wt-section-title">进行中改动 <span class="num">(${active.length})</span></h3>
        ${active.length ? active.map((wt) => liveCardHtml(wt, now, 'active')).join('') : '<p class="wt-section-empty">暂无进行中的受保护分支。</p>'}
      </section>
      <section class="wt-section" data-wt-section="history">
        <h3 class="wt-section-title">已完成改动 <span class="num">(${history.length})</span></h3>
        ${history.length ? history.map(historyCardHtml).join('') : '<p class="wt-section-empty">合入或清理后的改动会留档在这里，点击文件回主仓打开。</p>'}
      </section>`;
  if (html !== state.worktreeViewHtml) {
    viewer.innerHTML = html;
    state.worktreeViewHtml = html;
  }
  if (!state.worktreeFocusPending) return;
  const card = viewer.querySelector?.(`[data-wt-card="${CSS.escape(state.worktreeFocusId)}"]`);
  if (card) {
    card.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    state.worktreeFocusPending = false;
  } else if (state.worktreeFocusReady) {
    state.worktreeFocusReady = false;
    state.worktreeFocusPending = false;
  }
}
