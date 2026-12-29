/**
 * AgentTower Studio — 看板视图与时间线详情 (`ui/board-view.js`)

 */
import { escapeHtml, formatCompactNumber, formatDurationMs, formatTimeShort, renderMarkdownSafe, stripAnsi } from './format.js';
import { STATUS_LABELS, actionableSpecProposal, currentSpecCuration, getEffectiveCwd, getHostConversationId, getScopedRequests, getScopedThreads, getScopedWorktreeHistory, getScopedWorktrees, isConversationCollaborationEmpty, isProjectSpecEnabled, isStatusActive, isStatusPendingIntervention, normalizeStatus, shouldShowPassthroughGuide, state } from './state.js';
import { scheduleRender, scrollMainToBottom, updateJumpLatestButtonVisibility } from './render.js';
import { agentPastelColor, groupThreadWorkOrders, normalizeInjectedSpecs, shortMemberName, threadCancelCapability } from './normalize.js';
import { engClass, formatModelDisplay, formatProviderBadge, formatThreadElapsed, renderCheckpointCardHtml, renderLivePulseStripHtml, renderRunTimingsBarHtml, renderRuntimeRequestCard, renderSpecBadgeHtml, renderThreadHealthBadgeHtml, renderThreadModeBadgesHtml, resolveInjectedSpecs, setTimelineHtml } from './widgets.js';
import { refreshLiveElapsedLabels } from './members-view.js';
import { classifyLiveWorktrees, renderWorktreeDetailPageHtml, renderWorktreeFilesAndDiffsHtml, worktreeOwnerLabel, worktreeStats } from './worktree-view.js';
import { acceptOpenIncidents } from './stream.js';

/* ---------- Tab 1: 看板 (Board) ---------- */
// v0.2.10.2 单帖 HTML 记忆缓存（LRU 512）：完结帖按稳定键复用，Tab 往返 / 轮询重绘零重复 renderMarkdownSafe
const BOARD_POST_HTML_CACHE_MAX = 512;
const boardPostHtmlCache = new Map();
// 折叠测量缓存：postId → { key, overflows }（键含帖子稳定键与 feed 宽度），切回看板只测量新帖 / 运行中帖
const boardClampCache = new Map();
const BOARD_MEMBER_CHIPS_FOLD_AT = 20;
const BOARD_MEMBER_CHIPS_SHOWN = 16;

function hashBoardText(text) {
  const str = String(text || '');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${str.length}:${(h >>> 0).toString(36)}`;
}

/** 完结帖稳定键：覆盖渲染输出依赖的全部字段；运行中 / 轨迹展开中的帖子返回空串（不缓存）。 */
function boardPostCacheKey(p, latest) {
  if (p.isRunningTurn || state.expandedTraces.has(p.postId)) return '';
  const t = p.thread || {};
  return [
    p.postId, p.seq, latest ? 1 : 0, p.ts || 0, p.isUser ? 1 : 0, p.isDispatch ? 1 : 0, p.authorName, p.targetName, p.inputIntent || '',
    t.id, t.model, t.effectiveModel || t.meta?.effectiveModel || '', t.modelDisplayName || '', t.durationMs || 0,
    t.id && state.threadsMap.has(t.id) ? 1 : 0, state.expandedBodies.has(p.postId) ? 1 : 0,
    p.isUser ? '' : renderThreadHealthBadgeHtml(t) + renderThreadModeBadgesHtml(t),
    p.isUser && p.injectedSpecs ? renderSpecBadgeHtml(p.injectedSpecs, p.postId) : '',
    p.reasoningSummary || '', p.toolCount || 0, p.failedToolCount || 0, p.toolItems.length, p.todoItems.length,
    p.reasoningItems.map((r) => `${r.status}:${r.durationMs || 0}:${r.createdAt || 0}:${r.completedAt || 0}`).join(','),
    resolveBoardTurnDurationMs(p, 0),
    p.errorItems.map((er) => er.error || '').join('\u0001'),
    hashBoardText(p.bodyText),
  ].join('\u0002');
}

function renderBoardPostHtmlCached(p, latest) {
  const key = boardPostCacheKey(p, latest);
  if (!key) return { html: renderBoardPostHtml(p, latest), key };
  const hit = boardPostHtmlCache.get(key);
  if (hit !== undefined) {
    boardPostHtmlCache.delete(key);
    boardPostHtmlCache.set(key, hit);
    return { html: hit, key };
  }
  const html = renderBoardPostHtml(p, latest);
  boardPostHtmlCache.set(key, html);
  if (boardPostHtmlCache.size > BOARD_POST_HTML_CACHE_MAX) boardPostHtmlCache.delete(boardPostHtmlCache.keys().next().value);
  return { html, key };
}

function protocolMemberName(t) {
  return String(t?.memberName || t?.meta?.memberName || '').trim().toLowerCase();
}

function getScopedBoardMessages(threads) {
  if (!Array.isArray(state.boardMessages) || state.boardMessages.length === 0) return [];
  const scopedIds = new Set(threads.map((t) => t.id));
  const scopedNames = new Set(threads.map(protocolMemberName).filter(Boolean));
  const activeRoot = state.rootConversationId || state.activeConversationId || getHostConversationId();

  return state.boardMessages.filter((m) => {
    if (m.threadId) {
      if (scopedIds.has(m.threadId)) return true;
      if (state.threadsMap.has(m.threadId)) return false;
    }
    if (activeRoot && m.rootConversationId && m.rootConversationId.toLowerCase() !== activeRoot.toLowerCase()) {
      return false;
    }
    if (scopedNames.has(String(m.agent || '').toLowerCase())) return true;
    return !activeRoot || (m.rootConversationId && m.rootConversationId.toLowerCase() === activeRoot.toLowerCase());
  });
}

function stripLeadingBoardMentions(text) {
  const t = String(text || '');
  const rest = t.replace(/^(\s*@[A-Za-z0-9_.-]+[,:]?)+\s*/, '');
  return rest || t;
}

export function buildBoardPosts(threads) {
  const posts = [];
  const byId = new Map(threads.map((t) => [t.id, t]));
  const byNameLower = new Map();
  for (const t of threads) {
    const rawName = protocolMemberName(t);
    if (rawName) byNameLower.set(rawName, t);
  }

  const scopedMsgs = getScopedBoardMessages(threads);
  const matchedMessages = scopedMsgs.map((m) => ({
    message: m,
    thread: (m.threadId && (byId.get(m.threadId) || state.threadsMap.get(m.threadId))) ||
      byNameLower.get(String(m.agent || '').toLowerCase()) || null,
  }));
  const coveredThreadIds = new Set(matchedMessages.map(({ thread }) => thread?.id));
  const emittedResultRuns = new Set();
  const activeOrderByThread = new Map();
  const settledItemsByThread = new Map();
  for (const t of threads) {
    const active = isStatusActive(t.status);
    if (!coveredThreadIds.has(t.id) || (!active && (t.isSwarmMember || !t.items?.length))) continue;
    const currentOrder = groupThreadWorkOrders(t).at(-1);
    if (!currentOrder) continue;
    if (active) {
      activeOrderByThread.set(t.id, currentOrder);
    } else {
      const { items, runIds } = currentOrder;
      const runId = runIds.at(-1);
      if (runId && items.some((item) => item.type !== 'user_message' && item.runId === runId)) {
        settledItemsByThread.set(t.id, { runId, items });
      }
    }
  }

  for (const { message: m, thread: matchedThread } of matchedMessages) {
    if (matchedThread && m.source === 'orchestrator-result' && String(m.text || '').trim() === '正在执行任务…') {
      if (settledItemsByThread.get(matchedThread.id)?.runId === m.runId) continue;
      const activeOrder = activeOrderByThread.get(matchedThread.id);
      const liveRunId = String(matchedThread.activeRunId || matchedThread.currentRun?.id || activeOrder?.runs?.at(-1)?.id || activeOrder?.primaryRunId || '');
      const hasLiveActivity = Boolean(activeOrder && activeOrder.items.some((item) =>
        item.type !== 'user_message' && (!item.runId || !liveRunId || item.runId === liveRunId)));
      if (liveRunId && m.runId === liveRunId && hasLiveActivity) continue;
    }
    if (matchedThread && m.source === 'orchestrator-result' && m.runId) {
      emittedResultRuns.add(`${matchedThread.id}:${m.runId}`);
    }

    const targets = (m.mentions || []).filter((n) => n && n !== m.agent);
    if (m.all && !targets.includes('all')) targets.push('all');
    const targetName = targets.map((x) => `@${x}`).join(' ');
    const cleanBody = targets.length > 0 ? stripLeadingBoardMentions(m.text) : m.text;
    const authorLower = String(m.agent || '').toLowerCase();
    const isDispatch = m.source === 'orchestrator-dispatch' ||
      (m.source === 'native-swarm' && ['coordinator', 'commander', 'user', '你'].includes(authorLower) && targets.length > 0);
    const authorThread = protocolMemberName(matchedThread) === authorLower ? matchedThread : byNameLower.get(authorLower);
    const authorDisplay = ['coordinator', 'commander'].includes(authorLower)
      ? '主会话'
      : (authorThread ? shortMemberName(authorThread) : m.agent);
    const targetDisplay = targets.map((x) => {
      const targetKey = String(x || '').toLowerCase();
      if (['coordinator', 'commander'].includes(targetKey)) return '@主会话';
      const targetThread = protocolMemberName(matchedThread) === targetKey ? matchedThread : byNameLower.get(targetKey);
      return `@${targetThread ? shortMemberName(targetThread) : x}`;
    }).join(' ');

    posts.push({
      postId: `bm_${m.source}_${m.seq}_${m.agent}`,
      seq: m.seq,
      hasExplicitSeq: m.source === 'native-swarm' && m.seq > 0,
      thread: matchedThread || {
        id: m.threadId || `ext_${m.agent}`,
        title: m.agent,
        memberName: m.agent,
        provider: m.provider || 'antigravity',
        model: m.model || m.modelDisplayName || '',
        modelDisplayName: m.modelDisplayName || '',
        effectiveModel: m.effectiveModel || '',
        meta: m.meta || {},
        isNativeHost: m.source === 'native-swarm',
        status: m.hasError ? 'failed' : 'completed',
      },
      isUser: false,
      isDispatch,
      authorName: authorDisplay,
      authorRaw: m.agent,
      targetName: targetDisplay || targetName,
      targetNamesLower: targets.map((x) => String(x || '').toLowerCase()),
      inputIntent: '',
      ts: m.ts || 0,
      bodyText: cleanBody,
      injectedSpecs: isDispatch ? normalizeInjectedSpecs(m.meta?.injectedSpecs) : null,
      reasoningSummary: m.reasoningSummary || '',
      failedToolCount: m.failedToolCount || 0,
      toolCount: Number(m.toolCount || 0),
      reasoningItems: [],
      toolItems: [],
      todoItems: [],
      errorItems: m.hasError ? [{ error: m.errorText || '执行遇到异常' }] : [],
      isRunningTurn: false,
    });
  }

  for (const t of threads) {
    const covered = coveredThreadIds.has(t.id);
    const activeOrder = activeOrderByThread.get(t.id);
    const settled = settledItemsByThread.get(t.id);
    if (covered && t.isSwarmMember) continue;
    if (covered && !isStatusActive(t.status) && (!settled || emittedResultRuns.has(`${t.id}:${settled.runId}`))) continue;
    // 终态汇总抵达前，只补写最新回合的本地结论。
    const items = activeOrder?.items || settled?.items || (Array.isArray(t.items) ? t.items : []);
    const parentThread = t.parentThreadId ? byId.get(t.parentThreadId) || state.threadsMap.get(t.parentThreadId) : null;
    const authorShort = shortMemberName(t);
    const parentShort = parentThread ? shortMemberName(parentThread) : '';

    if (items.length === 0) {
      if (covered) continue;
      const fallbackBody = t.error
        ? `执行遇到问题：${t.error}`
        : t.summary || (isStatusActive(t.status) ? '正在初始化执行上下文...' : `状态：${STATUS_LABELS[t.status] || t.status}`);
      posts.push({
        postId: `post_synth_${t.id}`,
        hasExplicitSeq: false,
        thread: t,
        isUser: false,
        authorName: authorShort,
        authorRaw: protocolMemberName(t),
        targetName: parentShort ? `@${parentShort}` : '',
        ts: t.startedAt || t.createdAt || t.updatedAt,
        bodyText: fallbackBody,
        reasoningSummary: '',
        toolCount: 0,
        reasoningItems: [],
        toolItems: [],
        todoItems: [],
        hasError: Boolean(t.error || t.status === 'failed'), failedToolCount: 0,
        errorItems: t.error || t.status === 'failed' ? [{ error: t.error || '回合失败' }] : [],
        isRunningTurn: isStatusActive(t.status),
      });
      continue;
    }

    let curTurn = null;
    const flushTurn = () => {
      if (!curTurn) return;
      const run = t.recentRuns?.find(r => r.id === curTurn.runId);
      if (run) curTurn.errorItems = run.status === 'failed' || run.error ? [{ error: run.error || '回合失败' }] : [];
      else if (!curTurn.errorItems.length && t.status === 'failed' && curTurn.isLast) curTurn.errorItems.push({ error: t.error || '回合失败' });
      const hasAnyContent =
        curTurn.assistantTexts.length > 0 ||
        curTurn.reasoningItems.length > 0 ||
        curTurn.toolItems.length > 0 ||
        curTurn.todoItems.length > 0 ||
        curTurn.errorItems.length > 0;
      if (hasAnyContent) {
        posts.push({
          postId: curTurn.id,
          hasExplicitSeq: false,
          thread: t,
          isUser: false,
          authorName: authorShort,
          authorRaw: protocolMemberName(t),
          targetName: parentShort ? `@${parentShort}` : '',
          ts: curTurn.ts,
          bodyText: curTurn.assistantTexts.join('\n\n'),
          reasoningSummary: '',
          hasError: curTurn.errorItems.length > 0,
          failedToolCount: curTurn.toolItems.filter(it => it.status === 'failed').length,
          toolCount: curTurn.toolItems.length,
          reasoningItems: curTurn.reasoningItems,
          toolItems: curTurn.toolItems,
          todoItems: curTurn.todoItems,
          errorItems: curTurn.errorItems,
          isRunningTurn: curTurn.isRunning,
        });
      }
      curTurn = null;
    };

    const ensureTurn = (seedTs, idx) => {
      if (!curTurn) {
        curTurn = {
          id: `turn_${t.id}_${idx}`,
          ts: seedTs || t.startedAt || t.createdAt,
          assistantTexts: [],
          reasoningItems: [],
          toolItems: [],
          todoItems: [],
          errorItems: [],
          isRunning: false,
        };
      }
      return curTurn;
    };

    const coveredDispatchRuns = new Set(
      activeOrder
        ? scopedMsgs
            .filter((message) => message.source === 'orchestrator-dispatch' && message.threadId === t.id && message.runId)
            .map((message) => message.runId)
        : []
    );
    const seenCoveredDispatch = new Set();
    items.forEach((item, idx) => {
      if (settled && (item.type === 'user_message' || item.runId !== settled.runId)) return;
      if (item.type === 'user_message') {
        flushTurn();
        if (item.meta?.live !== true && item.runId && coveredDispatchRuns.has(item.runId) && !seenCoveredDispatch.has(item.runId)) {
          seenCoveredDispatch.add(item.runId);
          return;
        }
        if (coveredDispatchRuns.size > 0 && item === activeOrder?.promptItem) return;
        posts.push({
          postId: `u_${t.id}_${item.id}_${idx}`,
          hasExplicitSeq: false,
          thread: t,
          isUser: true,
          isDispatch: true,
          authorName: parentShort || '你',
          authorRaw: protocolMemberName(parentThread),
          targetName: `@${authorShort}`,
          targetNamesLower: [protocolMemberName(t)],
          inputIntent: item.inputIntent || '',
          ts: item.createdAt || t.createdAt,
          bodyText: item.text || '',
          injectedSpecs: resolveInjectedSpecs(item, t),
          reasoningSummary: '',
          toolCount: 0,
          reasoningItems: [],
          toolItems: [],
          todoItems: [],
          errorItems: [],
          isRunningTurn: false,
        });
      } else {
        if (activeOrder && item.runId && emittedResultRuns.has(`${t.id}:${item.runId}`)) return;
        if (curTurn?.runId && item.runId && item.runId !== curTurn.runId) flushTurn();
        const turn = ensureTurn(item.createdAt, idx);
        turn.runId ||= item.runId;
        if (!settled && item.status === 'running') turn.isRunning = true;
        if (item.type === 'reasoning') {
          turn.reasoningItems.push(item);
        } else if (item.type === 'assistant_message') {
          if (item.text) turn.assistantTexts.push(item.text);
        } else if (item.type === 'command_execution' || item.type === 'file_change' || item.type === 'tool_call') {
          turn.toolItems.push(item);
        } else if (item.type === 'todo_list') {
          turn.todoItems.push(item);
        } else if (item.type === 'error') {
          if (item.toolCallId) turn.toolItems.push({ ...item, status: 'failed' });
          else turn.errorItems.push({ ...item, error: item.error || item.text });
        }
      }
    });
    if (curTurn) curTurn.isLast = true;
    flushTurn();
  }

  posts.sort((a, b) => {
    if (a.hasExplicitSeq && b.hasExplicitSeq) return a.seq - b.seq;
    return (a.ts || 0) - (b.ts || 0);
  });
  let nextAutoSeq = 1;
  for (const p of posts) {
    if (p.hasExplicitSeq && p.seq > 0) {
      nextAutoSeq = Math.max(nextAutoSeq, p.seq + 1);
    } else {
      p.seq = nextAutoSeq++;
    }
  }
  return posts;
}

/**
 * 宽屏（≥ 1120px）看板右侧 300px 吸顶实时状态边栏 .board-side-rail：
 * ① 当前模式与已启用阵容速览 ② 活跃 / 排队成员（复用 data-open-member 打开详情）③ 待处理审批与活跃 Worktree 快照。
 * 窄栏下由 CSS 隐藏（DOM 保留、零横向占用）；内容不变时 innerHTML 护栏自动跳过重写。
 */
export function renderBoardSideRail() {
  const rail = document.getElementById('board-side-rail');
  if (!rail) return;
  rail.hidden = true;
  rail.innerHTML = '';
}

/** 当前搜索词与成员筛选下的看板帖子（窗口切片前的完整序列）。 */
export function getFilteredBoardPosts(scopedThreads = getScopedThreads()) {
  const allPosts = buildBoardPosts(scopedThreads);
  const q = state.boardSearch.trim().toLowerCase();
  const selectedNamesLower = new Set();
  if (state.boardMemberFilters.size > 0) {
    for (const key of state.boardMemberFilters) {
      const t = state.threadsMap.get(key);
      if (t) {
        if (protocolMemberName(t)) selectedNamesLower.add(protocolMemberName(t));
      } else selectedNamesLower.add(String(key).toLowerCase());
    }
  }
  return allPosts.filter((p) => {
    if (state.boardConclusionsOnly && (p.isUser || p.isDispatch || !String(p.bodyText || '').trim())) return false;
    if (state.boardMemberFilters.size > 0) {
      const matchId = state.boardMemberFilters.has(p.thread.id);
      const matchName = selectedNamesLower.has(String(p.authorRaw || '').toLowerCase());
      const matchTarget = Array.isArray(p.targetNamesLower) &&
        p.targetNamesLower.some((name) => selectedNamesLower.has(name) || name === 'all');
      if (!matchId && !matchName && !matchTarget) return false;
    }
    if (q) {
      const hay = `${p.authorName} ${p.authorRaw || ''} ${p.targetName} ${p.targetNamesLower?.join(' ') || ''} ${p.bodyText} ${p.thread.model} ${p.thread.provider}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/** 点击 #序号 引用：目标帖被折叠在更早消息中时调大可见窗口使其进入视野；找不到（被筛选掉）返回 false。 */
export function revealBoardSeq(seq) {
  const posts = getFilteredBoardPosts();
  const idx = posts.findIndex((p) => String(p.seq) === String(seq));
  if (idx < 0) return false;
  const need = posts.length - idx;
  if (Number.isFinite(state.boardVisibleLimit) && need > state.boardVisibleLimit) state.boardVisibleLimit = need;
  return true;
}

function renderBoardWindowBar(total, visible) {
  const summary = document.getElementById('board-window-summary');
  if (summary) summary.textContent = visible < total ? `显示最新 ${visible} / 共 ${total} 条` : `共 ${total} 条发言`;
  document.querySelectorAll('#board-page-size [data-board-limit]').forEach((b) => {
    const on = b.dataset.boardLimit === state.boardPageSize;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
}

function renderBoardMemberChipsHtml(scopedThreads) {
  if (scopedThreads.length === 0) return '<span class="sub-note">当前对话暂无成员</span>';
  let shown = scopedThreads;
  if (scopedThreads.length > BOARD_MEMBER_CHIPS_FOLD_AT && !state.boardChipsExpanded) {
    // getScopedThreads 已按「待介入 → 活跃 → 最近更新」排序：取前 16 位，另补已选中的筛选胶囊
    shown = scopedThreads.filter((t, i) => i < BOARD_MEMBER_CHIPS_SHOWN || state.boardMemberFilters.has(t.id) ||
      state.boardMemberFilters.has(protocolMemberName(t)));
  }
  const chips = shown
    .map((t) => {
      const label = shortMemberName(t);
      const active = state.boardMemberFilters.size === 0 || state.boardMemberFilters.has(t.id) || state.boardMemberFilters.has(protocolMemberName(t));
      return `<button type="button" class="member-filter-chip ${active ? '' : 'dim'}" data-chip-thread="${escapeHtml(t.id)}" data-chip-name="${escapeHtml(label)}">${escapeHtml(label)}</button>`;
    })
    .join('');
  const rest = scopedThreads.length - shown.length;
  return rest > 0 ? `${chips}<button type="button" class="member-filter-chip is-more" data-expand-board-chips="1">+展开其余 ${rest} 位</button>` : chips;
}

function renderBoardOlderBarHtml(hiddenCount) {
  return `<div class="board-older-bar" role="status">
      <span class="sub-note">已折叠更早 ${hiddenCount} 条发言</span>
      <span class="board-older-actions">
        <button type="button" class="ghost-xs-btn" data-board-load-older="20">↑ 加载更早 ${Math.min(20, hiddenCount)} 条</button>
        <button type="button" class="ghost-xs-btn" data-board-load-older="all">显示全部</button>
      </span>
    </div>`;
}

let boardWindowFirstPostId = '';
let boardWindowLimit = 0;

/** 空看板双态引导：本项目未接管时以一键选模式启用接管卡替换默认协作引导（静态节点仅切换显隐，保留按钮节点）。 */
function renderPassthroughGuide() {
  const guide = document.getElementById('board-passthrough-guide');
  const defaultCard = document.getElementById('board-empty-default');
  const showGuide = shouldShowPassthroughGuide();
  if (guide) guide.hidden = !showGuide;
  if (defaultCard) defaultCard.hidden = showGuide;
  if (!guide) return;
  if (!showGuide) return;
  const switching = state.modeSwitching;
  guide.querySelectorAll('[data-passthrough-enable]').forEach((btn) => {
    btn.disabled = Boolean(switching);
    const busy = switching === btn.dataset.passthroughEnable;
    if (busy) btn.setAttribute('aria-busy', 'true');
    else btn.removeAttribute('aria-busy');
  });
}

export function renderBoardView() {
  if (state.activeView !== 'board' || state.collabTab !== 'record') return;
  const scopedThreads = getScopedThreads();
  renderBoardSideRail();
  const toolbarEl = document.getElementById('board-toolbar');
  const feedEl = document.getElementById('board-feed');
  const jumpEl = document.getElementById('btn-jump-latest');

  if (toolbarEl) toolbarEl.hidden = false;
  if (feedEl) feedEl.hidden = false;

  const filterDot = document.getElementById('board-filter-dot');
  const hasFilter = Boolean(state.boardSearch.trim()) || state.boardMemberFilters.size > 0 || Boolean(state.boardConclusionsOnly);
  if (filterDot) filterDot.hidden = !hasFilter;

  const filterPanel = document.getElementById('board-filters-panel');
  if (filterPanel) filterPanel.hidden = !state.boardFiltersOpen;
  const conclusionBtn = document.getElementById('btn-board-conclusions');
  if (conclusionBtn) {
    conclusionBtn.classList.toggle('active', Boolean(state.boardConclusionsOnly));
    conclusionBtn.setAttribute('aria-pressed', String(Boolean(state.boardConclusionsOnly)));
  }
  const conclusionChk = document.getElementById('chk-board-conclusions');
  if (conclusionChk) conclusionChk.checked = Boolean(state.boardConclusionsOnly);

  const followChk = document.getElementById('chk-board-follow');
  if (followChk) followChk.checked = state.boardFollow;

  const chipsBox = document.getElementById('board-member-chips');
  if (chipsBox) chipsBox.innerHTML = renderBoardMemberChipsHtml(scopedThreads);

  const filteredPosts = getFilteredBoardPosts(scopedThreads);

  if (!feedEl) return;

  if (filteredPosts.length === 0) {
    renderBoardWindowBar(0, 0);
    feedEl.__atBoardHtml = '';
    feedEl.innerHTML = `<div class="empty-stage-box"><p>${isConversationCollaborationEmpty(scopedThreads, state.boardMessages) ? '当前对话还没有协作动态。' : '当前搜索或成员筛选条件下暂无匹配消息。'}</p></div>`;
    if (jumpEl) jumpEl.hidden = true;
    return;
  }

  // 按需窗口：默认只渲染最新 N 条；用户上翻阅读期间新帖到达时扩窗保住首条可见帖，阅读位置不被顶走
  // （仅当可见上限仍是上一帧所用值；用户主动切档 / 加载更早 / #序号展开时以显式上限为准）
  let limit = state.boardVisibleLimit;
  if (state.boardUserScrolledUp && Number.isFinite(limit) && limit === boardWindowLimit && boardWindowFirstPostId) {
    const anchorIdx = filteredPosts.findIndex((p) => p.postId === boardWindowFirstPostId);
    if (anchorIdx >= 0 && filteredPosts.length - anchorIdx > limit) {
      limit = filteredPosts.length - anchorIdx;
      state.boardVisibleLimit = limit;
    }
  }
  const hiddenCount = Number.isFinite(limit) ? Math.max(0, filteredPosts.length - limit) : 0;
  const visiblePosts = hiddenCount > 0 ? filteredPosts.slice(-limit) : filteredPosts;
  boardWindowFirstPostId = visiblePosts[0]?.postId || '';
  boardWindowLimit = limit;
  renderBoardWindowBar(filteredPosts.length, visiblePosts.length);

  const postKeys = new Map();
  const parts = hiddenCount > 0 ? [{ key: '__older__', html: renderBoardOlderBarHtml(hiddenCount) }] : [];
  visiblePosts.forEach((p, i) => {
    const { html: postHtml, key } = renderBoardPostHtmlCached(p, i === visiblePosts.length - 1);
    if (key) postKeys.set(p.postId, key);
    parts.push({ key: p.postId, html: postHtml });
  });
  const html = parts.map((part) => part.html).join('');
  const feedChanged = html !== feedEl.__atBoardHtml;
  if (feedChanged) {
    const freshPosts = patchBoardFeed(feedEl, parts);
    feedEl.__atBoardHtml = html;
    measureBoardClamps(postKeys, freshPosts);
  }

  if (state.boardFollow && !state.boardUserScrolledUp && (state.boardNeedsAutoScroll || feedChanged)) {
    state.boardNeedsAutoScroll = false;
    scrollMainToBottom();
  }
  updateJumpLatestButtonVisibility();
}

/**
 * 看板 Feed 按帖子键增量协调：HTML 未变的帖子节点原样保留（content-visibility 记住的真实高度、浏览器滚动锚定、
 * 焦点与秒表文本都不丢），只替换 / 插入变化帖并删除离开窗口的帖子。返回新建节点集合供折叠测量；
 * 缺少 DOM 能力的桩环境回退整块 innerHTML（返回 null = 全部重测）。
 */
function patchBoardFeed(feedEl, parts) {
  if (typeof feedEl.insertBefore !== 'function' || !feedEl.children || typeof document.createElement !== 'function') {
    setTimelineHtml(feedEl, parts.map((part) => part.html).join(''));
    return null;
  }
  const focused = document.activeElement;
  const focusKey = focused?.dataset?.specToggle;
  const restoreFocus = Boolean(focusKey && feedEl.contains(focused));
  const reusable = new Map();
  for (const el of Array.from(feedEl.children)) {
    if (el.__atBoardHtml !== undefined && el.dataset?.boardKey) reusable.set(el.dataset.boardKey, el);
  }
  const fresh = new Set();
  let cursor = feedEl.firstChild;
  for (const { key, html } of parts) {
    let el = reusable.get(key);
    if (el && el.__atBoardHtml === html) {
      reusable.delete(key);
    } else {
      const tpl = document.createElement('template');
      tpl.innerHTML = html.trim();
      el = tpl.content.firstElementChild;
      if (!el) continue;
      el.dataset.boardKey = key;
      el.__atBoardHtml = html;
      fresh.add(el);
    }
    if (el === cursor) cursor = cursor.nextSibling;
    else feedEl.insertBefore(el, cursor);
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
  // 绕过 innerHTML 的增量写入后作废 no-op 护栏快照，防止之后同内容整块写入被误判为未变
  feedEl.__atLastHtml = undefined;
  if (restoreFocus && !focused.isConnected) {
    feedEl.querySelector(`[data-spec-toggle="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
  }
  return fresh;
}

function measureBoardClamps(postKeys = new Map(), freshPosts = null) {
  const feedEl = document.getElementById('board-feed');
  if (!feedEl || typeof feedEl.querySelectorAll !== 'function') return;
  const width = Number(feedEl.clientWidth || 0);
  const measurements = [];
  const settled = [];
  for (const body of feedEl.querySelectorAll('.post-body')) {
    const postEl = body.closest?.('.board-post');
    // 增量协调保留下来的旧节点沿用其已有折叠态，只测量新建 / 替换的帖子
    if (freshPosts && postEl && !freshPosts.has(postEl)) continue;
    const postId = postEl?.dataset?.postId || '';
    const btn = body.nextElementSibling?.classList?.contains('post-more') ? body.nextElementSibling : null;
    const key = postKeys.get(postId);
    const clampKey = key && width > 0 ? `${key}@${width}` : '';
    const cached = clampKey ? boardClampCache.get(postId) : null;
    if (cached && cached.key === clampKey) {
      // 稳定帖在同一宽度下测量结果不变：直接复用，免去 content-visibility 跳过区域的强制布局
      settled.push({ body, btn, wasOpen: state.expandedBodies.has(postId), overflows: cached.overflows });
      continue;
    }
    measurements.push({ body, btn, postId, clampKey, wasOpen: state.expandedBodies.has(postId) });
    body.classList.add('clamped');
    body.classList.remove('open');
  }
  for (const entry of measurements) {
    const height = entry.body.clientHeight;
    entry.overflows = height > 0 && entry.body.scrollHeight > height + 4;
    if (entry.clampKey && height > 0) {
      boardClampCache.set(entry.postId, { key: entry.clampKey, overflows: entry.overflows });
      if (boardClampCache.size > BOARD_POST_HTML_CACHE_MAX) boardClampCache.delete(boardClampCache.keys().next().value);
    }
  }
  for (const { body, btn, wasOpen, overflows } of [...measurements, ...settled]) {
    body.classList.toggle('open', wasOpen);
    body.classList.toggle('clamped', overflows);
    if (btn) {
      btn.hidden = !overflows;
      btn.setAttribute('aria-expanded', String(wasOpen));
      btn.textContent = wasOpen ? '收起' : '展开全文';
    }
  }
}

export function resolveBoardTurnDurationMs(post, reasoningDurationMs = 0) {
  if (reasoningDurationMs > 0) return reasoningDurationMs;
  const items = [...(post.reasoningItems || []), ...(post.toolItems || [])];
  const startedAt = Math.min(...items.map((item) => Number(item.createdAt || 0)).filter(Boolean));
  const completedAt = Math.max(...items.map((item) => Number(item.completedAt || item.createdAt || 0)).filter(Boolean));
  const spanMs = startedAt > 0 && completedAt > startedAt ? completedAt - startedAt : 0;
  return spanMs || Number(post.thread?.durationMs || 0);
}

export function renderBoardPostHtml(p, latest) {
  const t = p.thread;
  const isCommandPost = Boolean(p.isUser || p.isDispatch);
  const authorLow = String(p.authorRaw || p.authorName || '').toLowerCase();
  const initials = p.isUser
    ? '你'
    : p.isDispatch && ['coordinator', 'commander'].includes(authorLow)
    ? '主'
    : (p.authorName || 'A').charAt(0).toUpperCase();
  const avBg = isCommandPost ? '' : `style="--av:${agentPastelColor(p.authorName)}"`;
  const avatarCls = isCommandPost ? 'post-avatar user' : 'post-avatar';

  const targetHtml = p.targetName ? `<span class="post-to-arrow">→ ${escapeHtml(p.targetName)}</span>` : '';
  const dispatchTag = p.isDispatch && !p.isUser ? '<span class="post-dispatch-tag">派单指令</span>' : '';
  const steerTag = p.inputIntent === 'steer' ? '<span class="post-model-faint">Steer</span>' : '';
  const postModelLabel = formatModelDisplay(t.model, t.effectiveModel || t.meta?.effectiveModel || '', t.modelDisplayName);
  const modelShort = !isCommandPost && postModelLabel ? `<span class="post-model-faint">${escapeHtml(postModelLabel)}</span>` : '';

  let traceHtml = '';
  const totalTools = p.toolItems.length || p.toolCount || 0;
  const hasReasoning = p.reasoningItems.length > 0 || Boolean(p.reasoningSummary);
  const hasTodos = p.todoItems.length > 0;
  if (!isCommandPost && (hasReasoning || totalTools > 0 || hasTodos)) {
    const isExpanded = state.expandedTraces.has(p.postId);
    const rsRunning = p.reasoningItems.some((r) => r.status === 'running') || p.isRunningTurn;

    let rsDurMs = 0;
    let rsLiveStart = 0;
    for (const r of p.reasoningItems) {
      if (r.status === 'running') {
        const st = Number(r.createdAt || 0);
        if (st > 0 && (!rsLiveStart || st < rsLiveStart)) rsLiveStart = st;
      } else {
        rsDurMs += r.durationMs || Math.max(0, (r.completedAt || r.createdAt) - r.createdAt);
      }
    }

    rsDurMs = resolveBoardTurnDurationMs(p, rsDurMs);

    const summaryParts = [];
    if (hasReasoning && !(rsRunning && rsLiveStart)) {
      summaryParts.push(rsDurMs > 0 ? `${rsRunning ? '思考中' : '思考'} ${formatDurationMs(rsDurMs)}` : p.reasoningSummary || '思考记录');
    }
    if (totalTools > 0) summaryParts.push(`${totalTools} 次工具调用${p.failedToolCount ? `（${p.failedToolCount} 次失败）` : ''}`);
    if (hasTodos && !totalTools) summaryParts.push('执行计划');
    // 运行中的思考计时交由 350ms 秒表 ticker 原地更新 textContent，HTML 字符串保持稳定，避免整块重绘闪烁
    const liveRsHtml = rsRunning && rsLiveStart
      ? `<span>思考中 <span data-live-rs-start="${rsLiveStart}"></span></span>${summaryParts.length ? '<span> · </span>' : ''}`
      : '';

    traceHtml = `
        <div class="post-trace-box">
          <button type="button" class="post-trace-toggle" data-trace-post="${escapeHtml(p.postId)}" aria-expanded="${isExpanded}">
            <span>${isExpanded ? '▾' : '▸'}</span>
            ${rsRunning ? '<span class="trace-dot running"></span>' : ''}
            ${liveRsHtml}<span>${escapeHtml(summaryParts.join(' · '))}</span>
          </button>
          ${isExpanded ? renderTraceDetailHtml(p) : ''}
        </div>
      `;
  }

  const errorHtml = p.errorItems
    .map(
      (er) => `
      <div class="error-inline-box" style="grid-column:2;">
        <div>❌ <strong>执行异常：</strong>${escapeHtml(er.error || '任务中断')}</div>
        <div class="req-btn-row">
          <button type="button" class="ghost-xs-btn" data-retry-thread="${escapeHtml(t.id)}">🔄 重试</button>
          <button type="button" class="ghost-xs-btn" data-switch-retry="${escapeHtml(t.id)}">🔀 换模型重试</button>
        </div>
      </div>
    `
    )
    .join('');

  const isBodyOpen = state.expandedBodies.has(p.postId);
  const bodyContent = p.bodyText
    ? `<div class="markdown-prose">${renderMarkdownSafe(p.bodyText)}</div>`
    : p.isRunningTurn
    ? `<span style="color:var(--sw-fg-muted);font-size:12px;">正在执行中…</span>`
    : '';
  const canOpenMember = Boolean(t.id && state.threadsMap.has(t.id));

  return `
      <article class="board-post${latest ? ' is-latest-post' : ''}${isCommandPost ? ' is-dispatch-post' : ''}" data-post-id="${escapeHtml(p.postId)}" data-seq="${p.seq}" data-thread-id="${escapeHtml(t.id)}">
        <div class="${avatarCls}" ${avBg}>${escapeHtml(initials)}</div>
        <div class="post-head">
          <div class="post-who">
            <button type="button" class="post-author-btn" ${canOpenMember ? `data-open-member="${escapeHtml(t.id)}"` : ''}>${escapeHtml(p.authorName)}</button>
            ${targetHtml}
            ${dispatchTag}
            ${steerTag}
            ${modelShort}
            ${!isCommandPost ? renderThreadHealthBadgeHtml(t) + renderThreadModeBadgesHtml(t) : ''}
          </div>
          <span class="post-meta-ts">#${p.seq} · ${escapeHtml(formatTimeShort(p.ts))}</span>
        </div>
        ${bodyContent ? `<div class="post-body ${isBodyOpen ? 'open' : ''}">${bodyContent}</div><button type="button" class="post-more" data-toggle-body="${escapeHtml(p.postId)}" aria-expanded="${isBodyOpen}" hidden>${isBodyOpen ? '收起' : '展开全文'}</button>` : ''}
        ${isCommandPost && p.injectedSpecs ? renderSpecBadgeHtml(p.injectedSpecs, p.postId) : ''}
        ${traceHtml}
        ${errorHtml}
      </article>
    `;
}

function renderTraceDetailHtml(post) {
  const t = post.thread;
  const chunks = [];

  if (post.reasoningItems.length > 0) {
    const mergedRs = post.reasoningItems.map((r) => r.text).filter(Boolean).join('\n\n');
    if (mergedRs) chunks.push(`<div class="trace-reasoning-block">${escapeHtml(mergedRs)}</div>`);
  } else if (post.reasoningSummary) {
    chunks.push(`<div class="trace-reasoning-block">${escapeHtml(post.reasoningSummary)}</div>`);
  }

  for (const todo of post.todoItems) {
    const itemsHtml = (todo.entries || [])
      .map((e) => {
        const done = e.status === 'completed' || e.done;
        return `<div>${done ? '✅' : '⏳'} ${escapeHtml(e.content || e.title || e.text || JSON.stringify(e))}</div>`;
      })
      .join('');
    if (itemsHtml) chunks.push(`<div class="trace-reasoning-block"><strong>执行计划</strong>${itemsHtml}</div>`);
  }

  for (const item of post.toolItems) {
    const expKey = `${t.id}:${item.id}`;
    const isOutOpen = state.expandedToolIds.has(expKey);
    const isFail = item.status === 'failed' || (item.exitCode !== null && item.exitCode !== 0);
    const ico = item.status === 'running' ? '⏳' : isFail ? '✗' : '✓';

    let label = item.title || item.type;
    let extraRight = '';
    if (item.type === 'command_execution') {
      label = `$ ${item.command || item.title || '执行命令'}`;
      if (item.exitCode !== null) extraRight = `exit ${item.exitCode}`;
    } else if (item.type === 'file_change') {
      label = item.filePath || item.title || '修改文件';
      extraRight = `<span class="stat-add">+${item.additions}</span> <span class="stat-del">-${item.deletions}</span>`;
    }

    const rawOut = stripAnsi(String(item.output || item.diff || ''));
    const fileBtn = item.filePath
      ? `<button type="button" class="file-link-btn" data-open-file="${escapeHtml(item.filePath)}" data-base-dir="${escapeHtml(t.worktreePath || t.cwd || '')}">打开文件</button>`
      : '';
    const outToggle = rawOut
      ? `<button type="button" class="ghost-xs-btn" data-toggle-tool-out="${escapeHtml(expKey)}">${isOutOpen ? '收起' : '输出'}</button>`
      : '';

    chunks.push(`
        <div class="trace-tool-row">
          <div class="trace-tool-head">
            <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${ico} ${escapeHtml(label)}</span>
            <span style="display:inline-flex;align-items:center;gap:5px;flex-shrink:0;">
              ${extraRight}
              ${fileBtn}
              ${outToggle}
            </span>
          </div>
          ${rawOut && isOutOpen ? `<pre class="trace-tool-output">${escapeHtml(rawOut)}</pre>` : ''}
        </div>
      `);
  }

  return `<div class="post-trace-detail">${chunks.join('')}</div>`;
}

/* ========================================================================
 * 当前任务工作台：唯一待处理中心、语义工单分组、任务详情与按需发送入口
 * ======================================================================== */
function cleanOneLine(text, max = 140) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function currentTaskOrders(t) {
  const orders = groupThreadWorkOrders(t);
  return { orders, currentOrder: orders.at(-1) || null, orderCount: Math.max(orders.length, Number(t?.orderCount) || 0) };
}

function taskOrderTitle(t, currentOrder) {
  const raw = String(t.title || '').trim();
  const prompt = String(currentOrder?.promptItem?.text || '').trim();
  const fallback = raw && !['未命名任务线程', 'New Session', 'Agent Task'].includes(raw) ? raw : (prompt || shortMemberName(t));
  return cleanOneLine(fallback, 90);
}

function taskProgressSummary(t, currentOrder) {
  const conclusion = currentOrder?.conclusionItems?.at(-1)?.text;
  if (conclusion) return cleanOneLine(conclusion, 150);
  const error = currentOrder?.errorItems?.at(-1)?.error || currentOrder?.errorItems?.at(-1)?.text || t.error;
  if (error) return cleanOneLine(`异常：${error}`, 150);
  const notes = currentOrder?.intermediateNotes || [];
  if (notes.length) return cleanOneLine(notes.at(-1).text, 150);
  const tools = (currentOrder?.processItems || []).filter((it) => ['tool_call', 'command_execution', 'file_change'].includes(it.type));
  const lastTool = tools.at(-1);
  if (lastTool) return cleanOneLine(lastTool.command || lastTool.filePath || lastTool.title || '执行工具中', 150);
  return cleanOneLine(t.summary || (isStatusActive(t.status) ? '正在启动并推进任务…' : (STATUS_LABELS[normalizeStatus(t.status)] || t.status)), 150);
}

function taskCurrentUsage(t, currentOrder) {
  const usage = currentOrder?.isCurrent !== false && t.currentRun?.usage ? t.currentRun.usage : (currentOrder?.usage || t.usage || {});
  const total = Number(usage?.totalTokens) || 0;
  const reported = currentOrder?.isCurrent !== false && t.currentRun
    ? Boolean(t.currentRun.usageReported || total > 0)
    : Boolean(t.usageReported || currentOrder?.usageReported || total > 0);
  return isStatusActive(t.status) && !reported ? '—' : formatCompactNumber(total);
}

function worktreesForTaskThread(t, worktrees = getScopedWorktrees()) {
  return worktrees.filter((w) => (w.threadId && w.threadId === t.id) || (t.worktreePath && w.path === t.worktreePath) || (t.worktreeId && w.id === t.worktreeId));
}

function taskMatchesQuery(t, title, summary) {
  const q = String(state.boardSearch || '').trim().toLowerCase();
  if (!q) return true;
  return `${title} ${shortMemberName(t)} ${summary} ${t.branch || ''} ${t.model || ''}`.toLowerCase().includes(q);
}

export function getPendingWorkItems() {
  const items = [];
  for (const req of getScopedRequests()) {
    const t = req.threadId ? state.threadsMap.get(req.threadId) : null;
    const label = t ? shortMemberName(t) : '协作成员';
    items.push({
      key: `req:${req.id}`,
      kind: 'request',
      threadId: req.threadId || '',
      title: req.kind === 'question' ? '提问待回答' : '权限审批',
      summary: `${label} · ${cleanOneLine(req.title || (req.kind === 'question' ? '请补充任务决策' : '敏感操作待批准'), 70)}`,
      ref: req,
    });
  }
  for (const inc of acceptOpenIncidents(state.healthIncidents)) {
    const t = inc.threadId ? state.threadsMap.get(inc.threadId) : null;
    items.push({
      key: `inc:${inc.id}`,
      kind: 'incident',
      threadId: inc.threadId || '',
      title: '健康告警',
      summary: `${t ? `${shortMemberName(t)} · ` : ''}${cleanOneLine(inc.title || inc.detail || '运行监控告警', 70)}`,
      ref: inc,
    });
  }
  const proposal = isProjectSpecEnabled() ? actionableSpecProposal(currentSpecCuration()) : null;
  if (proposal && !state.conversationUnbound) {
    items.push({
      key: `spec:${proposal.id || 'pending'}`,
      kind: 'spec',
      threadId: '',
      title: '规范维护提醒',
      summary: `规范维护提案待确认（${proposal.changes?.length || 0} 处变更）`,
      ref: proposal,
    });
  }
  return items;
}

export function getCurrentWorkbenchModel() {
  const allScoped = getScopedThreads();
  const scopedThreads = allScoped.filter((t) => !t.isNativeHost || Boolean(t.parentThreadId));
  const incidentThreadIds = new Set(acceptOpenIncidents(state.healthIncidents).map((i) => i.threadId).filter(Boolean));
  const activeTasks = [];
  const completedTasks = [];
  for (const t of scopedThreads) {
    const st = normalizeStatus(t.status);
    if (isStatusActive(t.status) || isStatusPendingIntervention(t) || st === 'failed' || st === 'interrupted' || incidentThreadIds.has(t.id)) activeTasks.push(t);
    else completedTasks.push(t);
  }
  const liveGroups = classifyLiveWorktrees(getScopedWorktrees());
  const queueEntries = [];
  for (const t of allScoped) {
    (Array.isArray(t.queue) ? t.queue : []).forEach((item, idx) => queueEntries.push({ thread: t, item, idx, size: t.queue.length }));
  }
  const pendingItems = getPendingWorkItems();
  return {
    scopedThreads: allScoped,
    taskThreads: scopedThreads,
    activeTasks,
    completedTasks,
    pendingWorktrees: liveGroups.pending,
    activeWorktrees: liveGroups.active,
    pendingItems,
    queueEntries,
    queueCount: queueEntries.length,
  };
}

function healthIncidentItemHtml(inc) {
  const LIVE_KINDS = new Set(['suspected_stall', 'budget_warning', 'ceiling_warning']);
  const sev = inc.severity === 'error' ? 'sev-error' : inc.severity === 'info' ? 'sev-info' : 'sev-warning';
  const thread = inc.threadId ? state.threadsMap.get(inc.threadId) : null;
  const kind = [inc.type, inc.kind, inc.state, inc.healthState].map((v) => String(v || '')).find((v) => LIVE_KINDS.has(v)) || '';
  const pulse = thread?.livePulse;
  const runId = String(inc.runId || thread?.activeRunId || thread?.currentRun?.id || '');
  const canOperate = Boolean(thread && !thread.isNativeHost && isStatusActive(thread.status) && kind && runId && runId === thread.activeRunId);
  const stopLabel = thread && state.interruptTracker.get(thread.id)?.escalated ? '强制终止' : '优雅停止';
  return `<div class="watchdog-incident-card pending-incident-card ${sev}" data-incident-id="${escapeHtml(inc.id)}">
    <div class="watchdog-inc-main">
      <div class="watchdog-inc-title">健康告警 · ${escapeHtml(inc.title || '子任务健康告警')}</div>
      ${inc.detail ? `<div class="watchdog-inc-detail">${escapeHtml(inc.detail)}</div>` : ''}
    </div>
    <div class="watchdog-inc-actions">
      ${canOperate && kind !== 'ceiling_warning' && !pulse?.atHardCeiling ? `<button type="button" class="ghost-xs-btn" data-inc-action="extend" data-inc-id="${escapeHtml(inc.id)}" data-inc-thread="${escapeHtml(thread.id)}" data-inc-run="${escapeHtml(runId)}">+15 分钟续期</button>` : ''}
      ${canOperate && pulse?.supportsNativeSteer === true ? `<button type="button" class="ghost-xs-btn" data-inc-action="nudge" data-inc-thread="${escapeHtml(thread.id)}" data-inc-run="${escapeHtml(runId)}">轻推一次</button>` : ''}
      ${canOperate ? `<button type="button" class="ghost-xs-btn danger-txt" data-inc-action="stop" data-inc-thread="${escapeHtml(thread.id)}" data-inc-run="${escapeHtml(runId)}"${state.cancelInFlight.has(thread.id) || state.interruptTracker.get(thread.id)?.escalated === false ? ' disabled' : ''}>${stopLabel}</button>` : ''}
      ${thread ? `<button type="button" class="ghost-xs-btn" data-inc-action="locate" data-inc-thread="${escapeHtml(thread.id)}">定位任务</button>` : ''}
      <button type="button" class="ghost-xs-btn" data-inc-action="dismiss" data-inc-id="${escapeHtml(inc.id)}">忽略</button>
    </div>
  </div>`;
}

function pendingItemCardsHtml(items, surface = 'center') {
  const parts = [];
  let cardIdx = 0;
  for (const item of items) {
    if (item.kind === 'request') {
      parts.push(`<div class="pending-item-card pending-request-item" data-pending-key="${escapeHtml(item.key)}">${renderRuntimeRequestCard(item.ref, `${surface}_${cardIdx++}`)}</div>`);
    } else if (item.kind === 'incident') {
      parts.push(`<div class="pending-item-card" data-pending-key="${escapeHtml(item.key)}">${healthIncidentItemHtml(item.ref)}</div>`);
    } else if (item.kind === 'spec') {
      parts.push(`<div class="pending-item-card spec-pending-card" data-pending-key="${escapeHtml(item.key)}">
        <div class="req-header">规范维护提案待确认</div>
        <p class="pending-card-desc">维护官已整理 ${item.ref.changes?.length || 0} 处规范更新建议，确认前不会写入项目规范文件。</p>
        <div class="req-btn-row"><button type="button" class="hdr-primary-btn" data-goto-spec-proposal="1">前往确认提案 ›</button></div>
      </div>`);
    }
  }
  return parts.join('');
}

// 同一提问可能同时出现在宽屏队列和任务详情。按请求、题目与选项值保存，队列换位不改变答案。
export function rememberPendingAnswer(event) {
  const card = event.target.closest?.('.request-card[data-req-id]');
  if (!card) return;
  const answers = new Map();
  for (const group of card.querySelectorAll('[data-question-key]')) {
    answers.set(group.dataset.questionKey, {
      values: [...group.querySelectorAll('input:checked')].map(input => input.value),
      text: group.querySelector('.req-free-input')?.value || '',
    });
  }
  state.pendingFormDrafts.set(card.dataset.reqId, answers);
  restorePendingForms(document, card);
}

export function restorePendingForms(root, source) {
  if (!state.pendingFormDrafts.size) return;
  for (const card of root.querySelectorAll('.request-card[data-req-id]')) {
    const answers = state.pendingFormDrafts.get(card.dataset.reqId);
    if (!answers || card === source) continue;
    for (const group of card.querySelectorAll('[data-question-key]')) {
      const saved = answers.get(group.dataset.questionKey);
      if (!saved) continue;
      for (const input of group.querySelectorAll('input')) {
        if (input.type === 'text') {
          if (input.value !== saved.text) input.value = saved.text;
        } else input.checked = saved.values.includes(input.value);
      }
    }
  }
}

function replaceCurrentRootHtml(root, html) {
  if (!root || root.__atCurrentHtml === html) return;
  const openPersist = new Map();
  let focusSnap = null;
  try {
    root.querySelectorAll?.('details[data-persist-key]')?.forEach((d) => openPersist.set(d.getAttribute('data-persist-key'), d.open));
    const ae = document.activeElement;
    const card = ae && root.contains(ae) ? ae.closest?.('.request-card[data-req-id]') : null;
    if (card) {
      const inputs = [...card.querySelectorAll('input, textarea')];
      focusSnap = { reqId: card.dataset.reqId, inDetail: Boolean(card.closest('[data-task-detail]')), idx: inputs.indexOf(ae), start: ae.selectionStart, end: ae.selectionEnd };
    }
  } catch {}
  root.innerHTML = html;
  root.__atCurrentHtml = html;
  restorePendingForms(root);
  try {
    root.querySelectorAll?.('details[data-persist-key]')?.forEach((d) => {
      const key = d.getAttribute('data-persist-key');
      if (openPersist.has(key)) d.open = openPersist.get(key);
    });
    if (focusSnap && focusSnap.idx >= 0) {
      const targetCard = [...root.querySelectorAll('.request-card[data-req-id]')].find(c => c.dataset.reqId === focusSnap.reqId && Boolean(c.closest('[data-task-detail]')) === focusSnap.inDetail);
      const input = targetCard ? [...targetCard.querySelectorAll('input, textarea')][focusSnap.idx] : null;
      input?.focus?.({ preventScroll: true });
      if (input && typeof focusSnap.start === 'number' && input.setSelectionRange) input.setSelectionRange(focusSnap.start, focusSnap.end);
    }
  } catch {}
}

function pendingStripHtml(pendingItems) {
  if (!pendingItems.length) return '';
  return `<div class="pending-compact-strip" role="status">
    <span class="pending-strip-text" title="${escapeHtml(pendingItems.map((i) => i.summary).join('；'))}">等待你处理 ${pendingItems.length} 项 · <span>${escapeHtml(pendingItems[0].summary)}</span></span>
    <span class="pending-strip-sep" aria-hidden="true">|</span>
    <button type="button" class="pending-strip-btn" data-pending-center-open="1">处理 ›</button>
  </div>`;
}

function taskCardHtml(t, worktrees) {
  const { currentOrder, orderCount } = currentTaskOrders(t);
  const st = normalizeStatus(t.status);
  const title = taskOrderTitle(t, currentOrder);
  const summary = taskProgressSummary(t, currentOrder);
  if (!taskMatchesQuery(t, title, summary)) return '';
  const mName = shortMemberName(t);
  const dotCls = isStatusPendingIntervention(t) ? 'waiting' : isStatusActive(t.status) ? 'running' : st === 'failed' || st === 'interrupted' ? 'failed' : 'completed';
  const statusLabel = isStatusPendingIntervention(t) ? '待你处理' : (STATUS_LABELS[st] || st);
  const wts = worktreesForTaskThread(t, worktrees);
  const wtStatsHtml = wts.length ? wts.map((wt) => {
    const s = worktreeStats(wt);
    return `<span class="task-wt-stat">${s.filesCount} 个文件改动 <span class="stat-add">+${s.additions}</span> <span class="stat-del">-${s.deletions}</span></span>`;
  }).join('') : '';
  return `<article class="task-card${state.taskDetailThreadId === t.id ? ' is-selected' : ''}" data-open-task="${escapeHtml(t.id)}" role="button" tabindex="0" aria-label="${escapeHtml(`查看任务 ${title}`)}">
    <div class="task-card-top">
      <span class="task-status-dot is-${dotCls}" aria-hidden="true"></span>
      <span class="task-card-title">${escapeHtml(title)}</span>
      <span class="task-order-no num">第 ${Math.max(1, orderCount)} 单</span>
    </div>
    <div class="task-card-meta">
      <span class="task-status-label is-${dotCls}">${escapeHtml(statusLabel)}</span>
      ${isStatusActive(t.status)
        ? `<span class="task-elapsed num" data-elapsed-thread="${escapeHtml(t.id)}" data-task-elapsed></span>`
        : `<span class="task-elapsed num">${escapeHtml(formatThreadElapsed(t))}</span>`}
      <span class="task-turn-token">本轮 ${escapeHtml(taskCurrentUsage(t, currentOrder))} Tok</span>
    </div>
    <div class="task-card-owner"><span class="task-owner-name">${escapeHtml(mName)}</span><span class="task-card-progress">${escapeHtml(summary)}</span></div>
    ${wtStatsHtml ? `<div class="task-card-wt">${wtStatsHtml}</div>` : ''}
  </article>`;
}

function pendingWorktreeCardHtml(wt) {
  const title = wt.threadTitle || wt.branch || '代码改动';
  const owner = worktreeOwnerLabel(wt);
  const s = worktreeStats(wt);
  const q = String(state.boardSearch || '').trim().toLowerCase();
  if (q && !`${title} ${owner} ${wt.branch} ${(wt.files || []).map((f) => f.path).join(' ')}`.toLowerCase().includes(q)) return '';
  const armed = (state.pendingConfirms.get(`wt:${state.conversationEpoch}:${wt.id}:${wt.dirty ? 'force' : 'clean'}`) || 0) > Date.now();
  return `<article class="task-card orphan-worktree-card${state.currentWorktreeDetailId === wt.id ? ' is-selected' : ''}" data-open-worktree="${escapeHtml(wt.id)}" role="button" tabindex="0">
    <div class="task-card-top">
      <span class="task-status-dot is-waiting" aria-hidden="true"></span>
      <span class="task-card-title">${escapeHtml(title)}</span>
      <span class="task-order-no">待收尾</span>
    </div>
    <div class="task-card-owner"><span class="task-owner-name">${escapeHtml(owner)}</span><span class="task-card-progress">${wt.integratedAt ? '改动已合入，隔离目录待清理' : '负责人已结束或归档，隔离分支仍有改动'}</span></div>
    <div class="task-card-wt"><span class="task-wt-branch mono">${escapeHtml(wt.branch)}</span><span class="task-wt-stat">${s.filesCount} 个文件改动 <span class="stat-add">+${s.additions}</span> <span class="stat-del">-${s.deletions}</span></span></div>
    <div class="task-card-actions" data-no-open="1">
      <button type="button" class="ghost-xs-btn" data-open-worktree="${escapeHtml(wt.id)}">查看 Diff</button>
      <button type="button" class="ghost-xs-btn danger-txt" data-wt-cleanup="${escapeHtml(wt.id)}">${armed ? '确认丢弃?' : '丢弃清理'}</button>
    </div>
  </article>`;
}

function currentListPaneHtml(model) {
  const worktrees = [...model.activeWorktrees, ...model.pendingWorktrees];
  const card = t => taskCardHtml(t, worktrees);
  const activeCards = model.activeTasks.map(card).filter(Boolean).join('');
  const pendingWtCards = model.pendingWorktrees.map(pendingWorktreeCardHtml).filter(Boolean).join('');
  const completedCards = model.completedTasks.map(card).filter(Boolean).join('');
  const inlinePending = state.pendingCenterOpen && !state.pendingCenterPage
    ? `<section class="pending-center-inline" aria-label="等待处理队列">
        <div class="pending-center-head"><strong>等待处理（${model.pendingItems.length}）</strong><button type="button" class="ghost-xs-btn" data-pending-center-close="1">收起</button></div>
        ${model.pendingItems.length ? `<div class="pending-cards-list">${pendingItemCardsHtml(model.pendingItems, 'inline')}</div>` : '<p class="sub-note">所有待处理项均已处理完毕。</p>'}
      </section>`
    : '';
  const hasVisible = activeCards || pendingWtCards || completedCards;
  return `<div class="current-list-pane" data-current-list-pane="1">
    ${pendingStripHtml(model.pendingItems)}
    ${inlinePending}
    <section class="task-group" data-task-group="active">
      <h3 class="task-group-title">进行中与待处理（${model.activeTasks.length}）</h3>
      ${activeCards ? `<div class="task-card-list">${activeCards}</div>` : `<p class="task-group-empty">${state.boardSearch ? '无匹配的进行任务' : '暂无进行中或待处理任务'}</p>`}
    </section>
    ${model.pendingWorktrees.length ? `<section class="task-group" data-task-group="pending-worktrees">
      <h3 class="task-group-title">待收尾改动（${model.pendingWorktrees.length}）</h3>
      ${pendingWtCards ? `<div class="task-card-list">${pendingWtCards}</div>` : '<p class="task-group-empty">当前搜索条件下无匹配的待收尾改动</p>'}
    </section>` : ''}
    ${model.completedTasks.length ? `<details class="task-group task-group-fold" data-task-fold-group="completed" ${state.completedTasksOpen ? 'open' : ''}>
      <summary class="task-group-title">已完成（${model.completedTasks.length}）</summary>
      ${completedCards ? `<div class="task-card-list">${completedCards}</div>` : '<p class="task-group-empty">当前搜索条件下无已完成任务</p>'}
    </details>` : ''}
    ${!hasVisible && !model.pendingItems.length && state.boardSearch ? '<div class="empty-stage-box"><p>没有符合当前搜索词的任务或改动。</p></div>' : ''}
  </div>`;
}

function taskPendingCardsForThread(threadId) {
  const all = getPendingWorkItems().filter((item) => item.threadId === threadId);
  return all.length ? `<div class="task-pending-cards"><div class="task-section-kicker">该任务待处理</div><div class="pending-cards-list">${pendingItemCardsHtml(all, `task_${threadId}`)}</div></div>` : '';
}

function taskCheckpointHtml(t, order) {
  const direct = renderCheckpointCardHtml(t.currentRun);
  if (direct) return direct;
  const st = normalizeStatus(t.status);
  if (st !== 'failed' && st !== 'interrupted' && !order?.errorItems?.length) return '';
  const pendingTools = (order?.processItems || []).filter((it) => it.status === 'running' || it.status === 'pending').slice(0, 5);
  return `<section class="md-checkpoint-card has-side-effects" aria-label="断点现场摘要">
    <div class="md-checkpoint-title">断点现场 · ${st === 'failed' ? '任务失败中断' : '执行中断'}</div>
    ${order?.errorItems?.length ? `<div class="md-checkpoint-row"><strong>失败原因</strong><span>${escapeHtml(order.errorItems.at(-1).error || order.errorItems.at(-1).text || t.error || '执行异常')}</span></div>` : t.error ? `<div class="md-checkpoint-row"><strong>失败原因</strong><span>${escapeHtml(t.error)}</span></div>` : ''}
    <div class="md-checkpoint-row"><strong>未完成工具</strong><span>${escapeHtml(pendingTools.length ? pendingTools.map((it) => it.title || it.command || it.filePath || it.type).join('、') : '可基于原工单继续重试')}</span></div>
    <div class="md-checkpoint-warning">重试或换模型前请核对已落盘改动与隔离分支状态。</div>
  </section>`;
}

function taskWorktreeSectionHtml(t) {
  const live = worktreesForTaskThread(t);
  if (live.length) {
    return `<section class="task-detail-section task-code-section" aria-label="代码改动">
      <h4 class="task-section-title">代码改动</h4>
      ${live.map((wt) => {
        const s = worktreeStats(wt);
        return `<div class="task-code-wt">
          <div class="task-code-wt-head"><span class="mono">分支：${escapeHtml(wt.branch)}</span><span>${s.filesCount} 个文件改动 <span class="stat-add">+${s.additions}</span> <span class="stat-del">-${s.deletions}</span></span></div>
          ${renderWorktreeFilesAndDiffsHtml(wt) || '<p class="sub-note">正在统计文件改动…</p>'}
        </div>`;
      }).join('')}
    </section>`;
  }
  const hist = getScopedWorktreeHistory().find((h) => h.threadId === t.id);
  if (!hist || !hist.filesCount && !hist.files.length) return '';
  return `<section class="task-detail-section task-code-section" aria-label="代码改动">
    <h4 class="task-section-title">代码改动（历史记录）</h4>
    <div class="task-code-wt-head"><span class="mono">分支：${escapeHtml(hist.branch)}</span><span>${hist.filesCount || hist.files.length} 个文件 · +${hist.additions}/-${hist.deletions}</span></div>
    <div class="wt-file-pills">${hist.files.map((f) => `<span class="wt-file-pill"><button type="button" class="wt-file-name" data-open-file="${escapeHtml(f.path)}" data-base-dir="${escapeHtml(hist.repoRoot || getEffectiveCwd() || '')}" title="在主仓路径打开 ${escapeHtml(f.path)}"><span class="wt-file-status">${escapeHtml(f.status)}</span>${escapeHtml(f.path)}</button><span class="stat-add">+${f.additions}</span><span class="stat-del">-${f.deletions}</span></span>`).join('')}</div>
  </section>`;
}

function taskTraceRowsHtml(t, order) {
  const parts = [];
  if (order.promptItem) parts.push(`<div class="md-item-card md-prompt-card"><div class="md-card-meta">派单指令 · ${formatTimeShort(order.promptItem.createdAt)}</div><div class="markdown-prose">${renderMarkdownSafe(order.promptItem.text || '')}</div></div>`);
  for (const item of order.steerItems || []) {
    parts.push(`<div class="md-item-card md-steer-card"><div class="md-card-meta">纠偏补充 · ${formatTimeShort(item.createdAt)}</div><div class="markdown-prose">${renderMarkdownSafe(item.text || '')}</div></div>`);
  }
  const tools = (order.processItems || []).filter((it) => ['tool_call', 'command_execution', 'file_change'].includes(it.type));
  for (const item of tools) {
    const expKey = `${t.id}:${item.id}`;
    const open = state.expandedToolIds.has(expKey);
    const label = item.type === 'command_execution' ? `$ ${item.command || item.title || '执行命令'}` : item.type === 'file_change' ? `${item.filePath || item.title} (+${item.additions || 0}/-${item.deletions || 0})` : `🔧 ${item.title || item.type}`;
    const out = stripAnsi(String(item.output || item.diff || ''));
    const fileBtn = item.filePath ? `<button type="button" class="file-link-btn" data-open-file="${escapeHtml(item.filePath)}" data-base-dir="${escapeHtml(t.worktreePath || t.cwd || '')}">打开文件</button>` : '';
    const toggleBtn = (out || item.meta?.toolPreview || item.meta?.nativeMirror?.slimmed) ? `<button type="button" class="ghost-xs-btn" data-toggle-tool-out="${escapeHtml(expKey)}" data-tool-thread="${escapeHtml(t.id)}" data-item-id="${escapeHtml(item.id)}">${open ? '收起' : '输出'}</button>` : '';
    parts.push(`<div class="trace-tool-row" data-task-tool-item="${escapeHtml(item.id)}"><div class="trace-tool-head"><span class="trace-tool-label">${escapeHtml(label)}</span><span class="trace-tool-actions">${fileBtn}${toggleBtn}</span></div>${open ? `<pre class="trace-tool-output">${escapeHtml(out || '正在回读完整输出…')}</pre>` : ''}</div>`);
  }
  for (const item of order.conclusionItems || []) {
    parts.push(`<div class="md-item-card md-conclusion-card"><div class="md-card-meta">阶段结论 · ${formatTimeShort(item.createdAt)}</div><div class="markdown-prose">${renderMarkdownSafe(item.text || '')}</div></div>`);
  }
  return parts.join('') || '<p class="sub-note">当前工单暂无工具调用明细。</p>';
}

function taskRuntimeInfoHtml(t, order) {
  const run = order?.runs?.at(-1) || t.currentRun || null;
  const usage = order?.usage || t.currentRun?.usage || t.usage || {};
  const curTok = Number(usage.totalTokens) || 0;
  const cumTok = Number(t.cumulativeUsage?.totalTokens || t.usage?.totalTokens) || 0;
  const pulse = renderLivePulseStripHtml(t) || '<p class="sub-note">暂无实时脉搏数据（成员空闲或原生线程未上报脉搏）。</p>';
  const timings = run ? renderRunTimingsBarHtml(run, { live: isStatusActive(t.status), hasText: Boolean(order?.conclusionItems?.length), hasTools: Boolean(order?.processItems?.length) }) : '';
  return `<div class="task-runtime-body">
    <div class="task-runtime-model"><span class="eng-tag ${engClass(t.provider)}">${escapeHtml(formatProviderBadge(t.provider))}</span><span>${escapeHtml(formatModelDisplay(t.model, t.effectiveModel || t.meta?.effectiveModel || '', t.modelDisplayName) || t.model || '默认模型')}</span><span>思考 ${escapeHtml(t.effort || '默认')}</span></div>
    ${pulse}
    ${timings ? `<div class="task-timings-row">${timings}</div>` : ''}
    <div class="task-usage-grid"><div>本轮 Token <strong class="num">${escapeHtml(isStatusActive(t.status) && !t.usageReported && !curTok ? '—' : formatCompactNumber(curTok))}</strong></div><div>累计 Token <strong class="num">${escapeHtml(formatCompactNumber(cumTok))}</strong></div></div>
  </div>`;
}

function taskHistoryOrdersHtml(t, historyOrders, currentOrder) {
  if (!historyOrders.length) return '';
  const groupKey = `${t.id}:task-history`;
  const groupOpen = state.expandedTraces.has(groupKey);
  const body = !groupOpen ? '<p class="sub-note task-lazy-hint">展开后按需加载历史工单详情。</p>' : historyOrders.map((order, idx) => {
    const key = `${t.id}:task-hist:${order.key}`;
    const open = state.expandedTraces.has(key);
    const nextStart = historyOrders[idx + 1]?.startedAt || currentOrder?.startedAt || Infinity;
    void nextStart;
    const hasItems = Boolean(order.items.length);
    const inner = open ? (hasItems ? taskTraceRowsHtml(t, order) : '<p class="sub-note">正在按需回读该工单历史明细…</p>') : '';
    return `<details class="task-history-order" data-task-order-trace="${escapeHtml(key)}" data-task-order-tid="${escapeHtml(t.id)}" data-hist-run="${escapeHtml(order.runIds.join(',') || order.primaryRunId || '')}" data-hist-empty="${hasItems ? '0' : '1'}" ${open ? 'open' : ''}>
      <summary>第 ${order.orderNo} 单 · ${escapeHtml(cleanOneLine(order.title || order.promptItem?.text || '历史工单', 48))} · ${escapeHtml(STATUS_LABELS[normalizeStatus(order.status)] || order.status)}</summary>
      ${open ? `<div class="task-history-order-body">${inner}</div>` : ''}
    </details>`;
  }).join('');
  return `<details class="task-fold task-history-fold" data-task-trace-key="${escapeHtml(groupKey)}" data-persist-key="fold:${escapeHtml(groupKey)}" ${groupOpen ? 'open' : ''}>
    <summary class="task-fold-summary">该成员的历史工单（${historyOrders.length}）</summary>
    ${groupOpen ? `<div class="task-fold-body">${body}</div>` : ''}
  </details>`;
}

function taskMoreMenuHtml(t) {
  const hasHost = Boolean(t.hostConversationId || (t.isNativeHost && t.nativeSessionId));
  const isSwarm = Boolean((t.isSwarmMember || t.meta?.isSwarmMember) && String(t.memberName || t.meta?.memberName || '').trim() && !['coordinator', 'commander'].includes(String(t.role || '').toLowerCase()));
  const armed = (state.pendingConfirms.get(`del:${t.id}`) || 0) > Date.now();
  const killArmed = (state.pendingConfirms.get(`swarmkill:${t.id}`) || 0) > Date.now();
  return `<details class="task-more-menu" data-persist-key="more:${escapeHtml(t.id)}">
    <summary class="ghost-xs-btn task-more-summary" aria-label="更多操作">更多 ⋯</summary>
    <div class="task-more-pop" role="menu">
      <button type="button" class="more-pop-item" data-switch-retry="${escapeHtml(t.id)}" role="menuitem">换模型重试</button>
      ${hasHost ? `<button type="button" class="more-pop-item" data-jump-host="${escapeHtml(t.id)}" role="menuitem">跳回主窗口对话</button>` : ''}
      ${isSwarm ? `<button type="button" class="more-pop-item" data-swarm-finish="${escapeHtml(t.id)}" role="menuitem">原生成员请求收尾</button><button type="button" class="more-pop-item danger-txt" data-swarm-kill="${escapeHtml(t.id)}" role="menuitem">${killArmed ? '确认永久移除?' : '永久移除原生成员'}</button>` : ''}
      <button type="button" class="more-pop-item danger-txt" data-del-thread="${escapeHtml(t.id)}" role="menuitem">${armed ? '确认删除成员会话?' : '归档删除成员会话'}</button>
    </div>
  </details>`;
}

function taskDetailActionsHtml(t) {
  const running = isStatusActive(t.status);
  const st = normalizeStatus(t.status);
  const id = escapeHtml(t.id);
  if (running) {
    const cap = threadCancelCapability(t);
    const stopLabel = state.interruptTracker.get(t.id)?.escalated ? '强制终止' : '停止';
    return `<button type="button" class="hdr-primary-btn task-primary-action" data-task-composer="${id}" data-composer-intent="steer">纠偏</button>
      ${cap === 'host_only' || cap === 'none' ? '' : `<button type="button" class="ghost-xs-btn danger-txt task-stop-action" data-quick-stop="${id}" title="先优雅中断，2 秒未停可点击强制终止">${stopLabel}</button>`}`;
  }
  if (st === 'failed' || st === 'interrupted') {
    return `<button type="button" class="hdr-primary-btn task-primary-action" data-retry-thread="${id}">原工单重试</button>
      <button type="button" class="ghost-xs-btn" data-switch-retry="${id}">换模型重试</button>`;
  }
  return `<button type="button" class="hdr-primary-btn task-primary-action" data-task-composer="${id}" data-composer-intent="continue">继续对话</button>`;
}

function taskDetailPaneHtml(t) {
  const mName = shortMemberName(t);
  const { orders, currentOrder, orderCount } = currentTaskOrders(t);
  const historyOrders = currentOrder ? orders.slice(0, -1) : [];
  const conclusion = currentOrder?.conclusionItems?.map((i) => i.text).filter(Boolean).join('\n\n') || '';
  const progress = taskProgressSummary(t, currentOrder);
  const heroTitle = !isStatusActive(t.status) && conclusion ? '最终结论' : '当前进展';
  const heroBody = conclusion || progress;
  const execKey = `${t.id}:task-exec`;
  const execOpen = state.expandedTraces.has(execKey);
  const runtimeKey = `${t.id}:task-runtime`;
  const runtimeOpen = state.expandedTraces.has(runtimeKey);
  return `<div class="task-detail-pane" data-task-detail="${escapeHtml(t.id)}">
    <div class="task-detail-topbar">
      <button type="button" class="task-back-btn" data-task-back="1">‹ 当前任务</button>
      <span class="task-detail-topbar-title" title="${escapeHtml(taskOrderTitle(t, currentOrder))}">${escapeHtml(mName)} · 第 ${Math.max(1, orderCount)} 单</span>
      ${taskMoreMenuHtml(t)}
    </div>
    <div class="task-detail-scroll-body">
      <section class="task-hero-card">
        <div class="task-hero-kicker">${heroTitle} · ${escapeHtml(STATUS_LABELS[normalizeStatus(t.status)] || t.status)}</div>
        <h3 class="task-hero-title">${escapeHtml(taskOrderTitle(t, currentOrder))}</h3>
        <div class="task-hero-summary markdown-prose">${renderMarkdownSafe(heroBody || '暂无结论摘要')}</div>
      </section>
      ${taskPendingCardsForThread(t.id)}
      ${taskCheckpointHtml(t, currentOrder)}
      ${taskWorktreeSectionHtml(t)}
      <details class="task-fold" data-task-trace-key="${escapeHtml(execKey)}" data-task-trace-tid="${escapeHtml(t.id)}" data-persist-key="fold:${escapeHtml(execKey)}" ${execOpen ? 'open' : ''}>
        <summary class="task-fold-summary">执行记录${currentOrder?.processItems?.length ? `（${currentOrder.processItems.length} 条过程）` : ''}</summary>
        ${execOpen ? `<div class="task-fold-body">${taskTraceRowsHtml(t, currentOrder || { processItems: [], conclusionItems: [], steerItems: [] })}</div>` : ''}
      </details>
      <details class="task-fold" data-task-trace-key="${escapeHtml(runtimeKey)}" data-persist-key="fold:${escapeHtml(runtimeKey)}" ${runtimeOpen ? 'open' : ''}>
        <summary class="task-fold-summary">运行详情与耗时</summary>
        ${runtimeOpen ? `<div class="task-fold-body">${taskRuntimeInfoHtml(t, currentOrder)}</div>` : ''}
      </details>
      ${taskHistoryOrdersHtml(t, historyOrders, currentOrder)}
    </div>
    <div class="task-detail-actions">${taskDetailActionsHtml(t)}</div>
  </div>`;
}

function pendingCenterPageHtml(model) {
  return `<div class="pending-center-page" data-pending-page="1">
    <div class="task-detail-topbar">
      <button type="button" class="task-back-btn" data-task-back="1">‹ 当前任务</button>
      <span class="task-detail-topbar-title">等待处理（${model.pendingItems.length}）</span>
    </div>
    <p class="task-section-desc">统一处理权限审批、多选提问、健康告警与规范维护提案；处理完最后一条会自动返回列表。</p>
    <div class="pending-cards-list pending-page-cards">${pendingItemCardsHtml(model.pendingItems, 'page')}</div>
  </div>`;
}

export function renderCurrentView() {
  const root = document.getElementById('current-workbench-root');
  if (!root) return;
  const model = getCurrentWorkbenchModel();
  if (state.pendingCenterOpen && model.pendingItems.length === 0) {
    state.pendingCenterPage = false;
    state.pendingCenterOpen = false;
  }
  let detailThread = state.taskDetailThreadId ? model.scopedThreads.find(t => t.id === state.taskDetailThreadId) : null;
  if (state.taskDetailThreadId && !detailThread) {
    state.taskDetailThreadId = '';
    detailThread = null;
  }
  const worktreeDetail = state.currentWorktreeDetailId ? getScopedWorktrees().find((w) => w.id === state.currentWorktreeDetailId) : null;
  if (state.currentWorktreeDetailId && !worktreeDetail) state.currentWorktreeDetailId = '';
  const showEmpty = !detailThread && !worktreeDetail && !model.pendingItems.length && !model.pendingWorktrees.length && isConversationCollaborationEmpty(model.taskThreads, state.boardMessages);
  const emptyBox = document.getElementById('board-empty-state');
  if (emptyBox) emptyBox.hidden = !showEmpty;
  if (showEmpty) {
    renderPassthroughGuide();
    replaceCurrentRootHtml(root, '');
    return;
  }
  let html;
  if (worktreeDetail) {
    html = renderWorktreeDetailPageHtml(worktreeDetail);
  } else if (state.pendingCenterPage) {
    html = pendingCenterPageHtml(model);
  } else if (detailThread) {
    html = `<div class="current-workspace current-has-detail"><div class="current-master-pane">${currentListPaneHtml(model)}</div><div class="current-detail-wrap">${taskDetailPaneHtml(detailThread)}</div></div>`;
  } else {
    html = `<div class="current-workspace">${currentListPaneHtml(model)}</div>`;
  }
  replaceCurrentRootHtml(root, html);
  refreshLiveElapsedLabels(root);
}

export function renderCollabWorkspaceChrome() {
  const model = getCurrentWorkbenchModel();
  for (const id of state.pendingFormDrafts.keys()) {
    if (!state.pendingRequests.has(id)) state.pendingFormDrafts.delete(id);
  }
  const isSettings = state.activeView === 'settings' || state.activeView === 'global';
  if (model.queueCount === 0 && state.queuePanelOpen) state.queuePanelOpen = false;
  const queueBtn = document.getElementById('btn-collab-queue');
  const queuePanel = document.getElementById('collab-queue-panel');
  if (queueBtn) {
    queueBtn.hidden = isSettings || model.queueCount === 0;
    queueBtn.setAttribute('aria-expanded', String(!queueBtn.hidden && Boolean(state.queuePanelOpen)));
  }
  const queueCountEl = document.getElementById('collab-queue-count');
  if (queueCountEl) queueCountEl.textContent = String(model.queueCount);
  if (queuePanel) {
    queuePanel.hidden = isSettings || !state.queuePanelOpen || model.queueCount === 0;
    if (!queuePanel.hidden) {
      const html = `<div class="collab-queue-head"><strong>待发队列（${model.queueCount}）</strong><button type="button" class="ghost-xs-btn" data-close-queue-panel="1">收起</button></div>
        ${model.queueEntries.map((entry, idx) => `<div class="queue-item-row" data-qid="${escapeHtml(entry.item.id)}" data-q-thread="${escapeHtml(entry.thread.id)}">
          <span class="queue-item-text" title="${escapeHtml(entry.item.text)}">${escapeHtml(shortMemberName(entry.thread))}：${escapeHtml(entry.item.text)}</span>
          <div class="queue-item-btns">
            <button type="button" class="q-mini-btn" data-qact="up" data-qid="${escapeHtml(entry.item.id)}" data-q-thread="${escapeHtml(entry.thread.id)}"${entry.idx === 0 ? ' disabled' : ''}>↑</button>
            <button type="button" class="q-mini-btn" data-qact="down" data-qid="${escapeHtml(entry.item.id)}" data-q-thread="${escapeHtml(entry.thread.id)}"${entry.idx === entry.size - 1 ? ' disabled' : ''}>↓</button>
            <button type="button" class="q-mini-btn promote" data-qact="promote_to_steer" data-qid="${escapeHtml(entry.item.id)}" data-q-thread="${escapeHtml(entry.thread.id)}">立即纠偏</button>
            <button type="button" class="q-mini-btn" data-qact="cancel" data-qid="${escapeHtml(entry.item.id)}" data-q-thread="${escapeHtml(entry.thread.id)}">取消</button>
          </div>
        </div>`).join('')}`;
      if (queuePanel.__atQueueHtml !== html) {
        queuePanel.innerHTML = html;
        queuePanel.__atQueueHtml = html;
      }
    } else queuePanel.__atQueueHtml = '';
  }
  const searchBox = document.getElementById('collab-search-box');
  const searchBtn = document.getElementById('btn-collab-search');
  if (searchBox) searchBox.hidden = isSettings || !state.searchOpen;
  if (searchBtn) {
    searchBtn.hidden = isSettings;
    searchBtn.setAttribute('aria-expanded', String(Boolean(state.searchOpen)));
    searchBtn.classList.toggle('active', Boolean(state.searchOpen));
  }
  const searchInput = document.getElementById('board-search-input');
  if (searchInput && searchInput.value !== state.boardSearch && (typeof document === 'undefined' || document.activeElement !== searchInput)) {
    searchInput.value = state.boardSearch || '';
  }
}

export function renderBoardWorkspace() {
  if (state.collabTab === 'record') renderBoardView();
  else renderCurrentView();
}
