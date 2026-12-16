/**
 * AgentTower Studio — 跨视图共享的展示标签与小组件 (`ui/widgets.js`)
 * 引擎色标 / 简称、模型与思考档位展示、健康徽标、中断按钮文案与待批请求卡片等纯 HTML 片段。
 */
import { escapeHtml, formatDurationMs, formatTimeShort, shortenModelName } from './format.js';
import { INHERIT_EFFORT, ROLE_ROW_TITLES, ROLE_SLOT_META, ROUTER_DEFAULT_MODEL, isStatusActive, state } from './state.js';
import { normalizeInjectedSpecs, normalizeProviderId, threadCancelCapability } from './normalize.js';

export function renderThreadHealthBadgeHtml(t) {
  const h = t?.meta?.health;
  const healthState = h?.incidentId && state.dismissedIncidentIds.has(String(h.incidentId)) ? '' : h?.state;
  const runId = t?.activeRunId || t?.currentRun?.id;
  const open = state.healthIncidents.filter(inc => inc.threadId === t?.id && inc.runId === runId &&
    inc.status !== 'resolved' && !state.dismissedIncidentIds.has(String(inc.id)));
  if (healthState === 'ceiling_warning' || open.some(inc => inc.kind === 'ceiling_warning')) {
    return '<span class="health-mini-badge warn" title="任务已临近最终硬上限">⏱ 临近上限</span>';
  }
  if (healthState === 'budget_warning' || open.some(inc => inc.kind === 'budget_warning')) {
    return '<span class="health-mini-badge warn" title="任务已达到单轮预算时长">⏱ 已超预算</span>';
  }
  if (!h || !healthState || healthState === 'healthy') return '';
  if (healthState === 'suspected_stall') {
    return `<span class="health-mini-badge warn" title="${escapeHtml(h.detail || '长时间未收到引擎事件')}">⚠ 疑似卡顿</span>`;
  }
  if (healthState === 'retrying' || healthState === 'transient_retry') {
    return `<span class="health-mini-badge info" title="${escapeHtml(h.detail || '瞬时限流退避自愈中')}">↻ 限流自愈</span>`;
  }
  if (healthState === 'doom_loop') {
    return `<span class="health-mini-badge err" title="${escapeHtml(h.detail || '连续同指纹失败已熔断')}">⛔ 死循环熔断</span>`;
  }
  if (healthState === 'stall_terminated') {
    return `<span class="health-mini-badge err" title="${escapeHtml(h.detail || '无响应超时已自动终止')}">⛔ 超时终止</span>`;
  }
  if (healthState === 'quota_exhausted') {
    return `<span class="health-mini-badge err" title="${escapeHtml(h.detail || '引擎额度已耗尽')}">⛔ 额度耗尽</span>`;
  }
  return '';
}

function pulseSeconds(value) {
  return value === null || value === undefined || value === '' ? NaN : Number(value);
}

function formatPulseAgo(seconds) {
  const n = pulseSeconds(seconds);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 60) return `${Math.floor(n)} 秒前`;
  if (n < 3600) return `${Math.floor(n / 60)} 分钟前`;
  return `${Math.floor(n / 3600)} 小时前`;
}

export function renderLivePulseStripHtml(t) {
  const pulse = t?.livePulse;
  if (!t || t.isNativeHost || !isStatusActive(t.status) || !pulse || typeof pulse !== 'object') return '';
  const phaseLabels = {
    reasoning: '思考中', tool: '工具执行', background: '后台执行', reporting: '汇报中',
    retry_backoff: '重试退避', waiting_approval: '等待审批', waiting_input: '等待输入', starting: '启动中',
  };
  const stopRuleLabels = {
    budget_grace: '预算宽限', idle_hard_stall: '空闲硬停滞', tool_hard_stall: '工具硬停滞', hard_ceiling: '最终硬上限',
  };
  const waiting = pulse.phase === 'waiting_approval' || pulse.phase === 'waiting_input';
  const warning = Boolean(pulse.budgetWarned || pulse.ceilingWarned || pulse.watchdogState === 'suspected_stall');
  const idleSeconds = pulseSeconds(pulse.idleSeconds);
  const transportIdleSeconds = pulseSeconds(pulse.transportIdleSeconds);
  const showTransport = warning || (Number.isFinite(transportIdleSeconds) && Number.isFinite(idleSeconds) && transportIdleSeconds < idleSeconds);
  const phaseLabel = phaseLabels[pulse.phase] || '执行中';
  const waitingText = pulse.waitingOn || phaseLabel;
  const autoStopSeconds = pulseSeconds(pulse.autoStopInSeconds);
  let stopText = '';
  if (waiting) stopText = '等待中·已暂停计时';
  else if (pulse.stopRule || Number.isFinite(autoStopSeconds)) {
    const rule = stopRuleLabels[pulse.stopRule] || '自动停止';
    stopText = `${rule}${Number.isFinite(autoStopSeconds) ? ` · ${Math.max(0, Math.ceil(autoStopSeconds))} 秒后自动停止` : ''}`;
  }
  return `<div class="md-live-pulse-strip${warning ? ' is-warning' : ''}" role="status" aria-label="实时执行脉搏">
    <span class="md-live-pulse-item">最近有效进展 ${escapeHtml(formatPulseAgo(idleSeconds))}</span>
    ${showTransport ? `<span class="md-live-pulse-item">最近连接 ${escapeHtml(formatPulseAgo(transportIdleSeconds))}</span>` : ''}
    <span class="md-live-pulse-item md-live-pulse-state">${escapeHtml(waitingText)}</span>
    ${stopText ? `<span class="md-live-pulse-item md-live-pulse-stop${waiting ? ' is-paused' : ''}">${escapeHtml(stopText)}</span>` : ''}
  </div>`;
}

function checkpointToolLabel(tool) {
  if (typeof tool === 'string') return tool;
  if (!tool || typeof tool !== 'object') return '未命名工具';
  return String(tool.title || tool.name || tool.toolName || tool.command || tool.id || '未命名工具');
}

export function renderCheckpointCardHtml(run) {
  const checkpoint = run?.checkpoint;
  if (!checkpoint || typeof checkpoint !== 'object' || !['failed', 'interrupted'].includes(String(run?.status || ''))) return '';
  const pendingTools = Array.isArray(checkpoint.pendingTools) ? checkpoint.pendingTools : [];
  const worktree = [checkpoint.branch, checkpoint.worktreePath].filter(Boolean).join(' · ');
  return `<section class="md-checkpoint-card${checkpoint.hasSideEffects === true ? ' has-side-effects' : ''}" aria-label="断点现场摘要">
    <div class="md-checkpoint-title">🧭 断点现场 · ${run.status === 'failed' ? '失败前' : '中断前'}执行位置</div>
    <div class="md-checkpoint-row"><strong>最后完成工具</strong><span>${escapeHtml(checkpointToolLabel(checkpoint.lastCompletedTool || '暂无记录'))}</span></div>
    ${pendingTools.length ? `<div class="md-checkpoint-row"><strong>未完成操作</strong><ul class="md-checkpoint-tools">${pendingTools.map((tool) => `<li>${escapeHtml(checkpointToolLabel(tool))}</li>`).join('')}</ul></div>` : ''}
    ${worktree ? `<div class="md-checkpoint-row"><strong>Worktree</strong><span class="md-checkpoint-path">${escapeHtml(worktree)}</span></div>` : ''}
    ${checkpoint.hasSideEffects === true ? '<div class="md-checkpoint-warning">⚠ 工具可能已产生改动，续跑前请核对现场。</div>' : ''}
  </section>`;
}

/** 中断按钮文案：按 cancelCapability 与两阶段状态统一生成（成员行 / 抽屉 / 底栏共用）。 */
export function cancelButtonLabel(t, { long = false } = {}) {
  const capability = threadCancelCapability(t);
  if (capability === 'reconcilable_orphan') return long ? '⟲ 收割失联运行态' : '⟲ 收割失联';
  if (state.cancelInFlight.has(t.id)) return '中断中...';
  const trk = state.interruptTracker.get(t.id);
  if (trk?.escalated) return '⚡ 强制终止';
  if (trk) return '中断中...';
  return long ? '■ 中断执行' : '■ 中断';
}

export function engClass(pid) {
  const id = normalizeProviderId(pid);
  return ['kimi-code', 'codex', 'claude-code', 'antigravity'].includes(id) ? id : 'ext-provider';
}
export function engineShortName(pid) {
  const id = normalizeProviderId(pid);
  if (id === 'kimi-code') return 'Kimi';
  if (id === 'codex') return 'Codex';
  if (id === 'claude-code') return 'Claude';
  if (id === 'antigravity') return 'Antigravity';
  const found = state.providers.find((p) => p.id === id);
  return found ? found.name.replace(/\s*\(.*\)$/, '') : id;
}
export function stripLeadingIcon(label) {
  return String(label || '').replace(/^[\p{Extended_Pictographic}\u{FE0F}\u{200D}\s]+/u, '');
}
export function formatCtx(tokens) {
  const n = Number(tokens || 0);
  if (!n) return '';
  if (n >= 1e6) return `${Math.round(n / 1e5) / 10}M`;
  return `${Math.round(n / 1000)}K`;
}
export function roleTitle(key) {
  return ROLE_ROW_TITLES[key] || state.presets[key]?.label || ROLE_SLOT_META.find((s) => s.key === key)?.label || key;
}

/** 线程最新一轮运行（优先当前 activeRunId，其次最新创建时间）。 */
function latestThreadRun(t) {
  const runs = Array.isArray(t?.recentRuns) ? t.recentRuns.filter(Boolean) : [];
  if (!runs.length) return null;
  return runs.find((r) => r.id && r.id === t.activeRunId) ||
    runs.reduce((best, r) => (Number(r.createdAt || r.startedAt || 0) >= Number(best.createdAt || best.startedAt || 0) ? r : best), runs[0]);
}
/** v0.1.0 模式徽标：本轮临时点将（非直出模式点名停用成员）/ 主会话代审（评审组全停用降级）。 */
export function renderThreadModeBadgesHtml(t) {
  if (!t) return '';
  const run = latestThreadRun(t);
  const metas = [t.meta, run?.meta, run].filter((m) => m && typeof m === 'object');
  const temporary = metas.some((m) => m.temporaryOverride === true);
  const degraded = metas.some((m) => m.degradedReview === true);
  return (temporary ? '<span class="mode-mini-badge is-override" title="该成员已在成员池停用，本轮由对话点名临时调用">本轮临时点将</span>' : '') +
    (degraded ? '<span class="mode-mini-badge is-degraded" title="评审组已全部停用，经确认由主会话代为终审">主会话代审</span>' : '');
}

/* ---------- v0.2.0 项目规范（Spec）注入徽标：看板用户派单卡片 + 成员详情抽屉用户消息气泡共用 ---------- */
export const SPEC_KIND_LABELS = { business: '业务', coding: '编码', plugin: '插件底线' };
// 投递层级 / 命中原因同时兼容契约文案与后端实际枚举（pointer_degraded / diff_path / text_path / tag / role）
export const SPEC_TIER_LABELS = { inline: '全文内联', summary: '摘要指引', reused: '会话沿用', pointer_degraded: '超限降级指引', degraded: '超限降级指引', skipped: '预算略过', budget_skipped: '预算略过' };
export const SPEC_REASON_LABELS = { explicit: '点名', target_path: '目标路径', diff_path: '评审改动', review_diff: '评审改动', text_path: '目标路径', tag: '关键词', keyword: '关键词', role: '角色底线', role_baseline: '角色底线' };
export const SPEC_WARNING_LABELS = { REQUIRED_BUDGET_DEGRADED: '必读规范超限降级', SPEC_NOT_FOUND: '点名规范不存在', PARSE_ERROR: '规范头解析失败', KIND_MISMATCH: '分类与目录不一致', DUPLICATE_SPEC_ID: '规范 ID 重复', INVALID_SPEC_ID: '规范 ID 非法', UNSAFE_SPEC_PATH: '规范路径不安全', INVALID_TARGET_PATH: '目标路径非法', SPEC_GIT_UNAVAILABLE: 'Git 不可用，改动匹配跳过' };

export function formatSpecBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 用户消息条目的注入回执：优先 item.meta.injectedSpecs，其次同 runId 的 run.meta.injectedSpecs；无噪音时返回 null。 */
export function resolveInjectedSpecs(item, thread) {
  const own = item?.meta?.injectedSpecs;
  if (own) return normalizeInjectedSpecs(own);
  if (item?.meta?.live) return null; // Live steer shares a runId but sends only the user text.
  const runId = item?.runId;
  const run = runId && Array.isArray(thread?.recentRuns) ? thread.recentRuns.find((r) => r && r.id === runId) : null;
  return normalizeInjectedSpecs(run?.meta?.injectedSpecs);
}

function renderSpecItemRowHtml(it) {
  const kind = SPEC_KIND_LABELS[it.kind] || it.kind || '规范';
  const tier = SPEC_TIER_LABELS[it.tier] || it.tier || '';
  const reason = SPEC_REASON_LABELS[it.reason] || it.reason || '';
  const name = it.title || it.id || it.key || '未命名规范';
  const degraded = it.tier === 'pointer_degraded' || it.tier === 'degraded';
  return `<li class="spec-inject-row${degraded ? ' is-danger' : ''}" title="${escapeHtml(it.relPath || it.key)}">
      <span class="spec-kind-tag" data-kind="${escapeHtml(it.kind)}">${escapeHtml(kind)}</span>
      <span class="spec-inject-name">${escapeHtml(name)}</span>
      ${it.required ? '<span class="spec-req-tag">必读</span>' : ''}
      ${tier ? `<span class="spec-tier-tag${degraded ? ' is-danger' : it.tier === 'reused' ? ' is-soft' : ''}">${escapeHtml(tier)}</span>` : ''}
      ${reason ? `<span class="spec-meta-faint">${escapeHtml(reason)}</span>` : ''}
      <span class="spec-meta-faint">${escapeHtml(formatSpecBytes(it.bytes))}</span>
    </li>`;
}

/**
 * 注入徽标 + 原位折叠明细。`key` 为展开态键（state.expandedSpecBadges）；明细节点恒渲染、以 hidden 控制，
 * 便于事件层原位切换而不整块重绘（保持键盘焦点）。
 */
export function renderSpecBadgeHtml(spec, key) {
  if (!spec) return '';
  const danger = spec.degradedRequiredCount > 0 || spec.warnings.length > 0;
  let label;
  let tone = '';
  if (spec.deliveredCount > 0) {
    label = `Spec ×${spec.deliveredCount}${spec.reusedCount > 0 ? ` · 沿用 ${spec.reusedCount}` : ''}`;
  } else if (spec.reusedCount > 0) {
    label = `Spec 沿用 ×${spec.reusedCount}`;
    tone = ' is-soft';
  } else {
    label = `Spec 告警 ×${spec.warnings.length}`;
  }
  if (danger) {
    label = `⚠ ${label}`;
    tone = ' is-danger';
  }
  const open = state.expandedSpecBadges.has(key);
  const panelId = `spec-panel-${String(key).replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const tip = spec.deliveredCount > 0
    ? `本轮向子 Agent 注入 ${spec.deliveredCount} 条项目规范（全文 ${spec.inlineCount} · 摘要 ${spec.summaryCount}${spec.reusedCount ? ` · 沿用 ${spec.reusedCount}` : ''}）`
    : spec.reusedCount > 0
    ? `本轮未重发规范 Token，直接沿用原生会话上下文中的 ${spec.reusedCount} 条规范`
    : '本轮规范注入存在告警';
  const warnHtml = spec.warnings.length
    ? `<ul class="spec-warn-list" role="alert">${spec.warnings.map((w) => `<li><strong>${escapeHtml(SPEC_WARNING_LABELS[w.code] || w.code || '告警')}</strong>${w.key ? ` <code>${escapeHtml(w.key)}</code>` : ''}${w.message ? `：${escapeHtml(w.message)}` : ''}</li>`).join('')}</ul>`
    : '';
  const rowsHtml = spec.items.length
    ? `<ul class="spec-inject-list">${spec.items.map(renderSpecItemRowHtml).join('')}</ul>`
    : '<p class="spec-inject-empty">本轮无逐条明细</p>';
  const foot = spec.pluginDelivered ? '<p class="spec-inject-foot">已附带插件角色底线</p>' : '';
  return `<div class="spec-inject">
      <button type="button" class="spec-badge${tone}" data-spec-toggle="${escapeHtml(key)}" aria-expanded="${open}" aria-controls="${escapeHtml(panelId)}" title="${escapeHtml(tip)}">${escapeHtml(label)}<span class="spec-caret" aria-hidden="true">${open ? '▾' : '▸'}</span></button>
      <div class="spec-inject-panel${danger ? ' is-danger' : ''}" id="${escapeHtml(panelId)}"${open ? '' : ' hidden'}>${warnHtml}${rowsHtml}${foot}</div>
    </div>`;
}

export function setTimelineHtml(root, html) {
  const focused = document.activeElement;
  const key = focused?.dataset?.specToggle;
  const restore = key && root.contains(focused);
  root.innerHTML = html;
  if (restore && !focused.isConnected) {
    root.querySelector(`[data-spec-toggle="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  }
}

/** 事件层原位切换徽标展开态（不触发整块重绘，焦点保留在按钮上）。 */
export function toggleSpecBadge(btn) {
  const key = btn?.dataset?.specToggle;
  if (!key) return false;
  const open = !state.expandedSpecBadges.has(key);
  if (open) state.expandedSpecBadges.add(key);
  else state.expandedSpecBadges.delete(key);
  btn.setAttribute('aria-expanded', String(open));
  const caret = btn.querySelector('.spec-caret');
  if (caret) caret.textContent = open ? '▾' : '▸';
  const panel = btn.parentElement?.querySelector('.spec-inject-panel');
  if (panel) panel.hidden = !open;
  return true;
}
export function renderRuntimeRequestCard(req, surface = 'drawer') {
  const thread = state.threadsMap.get(req.threadId);
  const threadLabel = thread ? thread.title : req.threadId || '子 Agent';

  if (req.kind === 'question') {
    const fields = Object.entries(req.schema?.properties || {}).map(([id, field]) => ({
      id, question: field?.title || field?.description || id, multiSelect: field?.type === 'array',
      options: field?.enum || field?.items?.enum || (field?.type === 'boolean' ? ['true', 'false'] : []),
    }));
    const questions = req.questions?.length ? req.questions : fields.length ? fields : [{ question: req.title, options: req.options }];
    return `<div class="request-card" data-req-id="${escapeHtml(req.id)}">
      <div class="req-header">❓ 待补充决策 · ${escapeHtml(threadLabel)}</div>
      ${questions.map((q, i) => {
        const key = q.id ?? fields[i]?.id ?? q.question ?? String(i);
        const inputType = q.multiSelect || req.multiSelect ? 'checkbox' : 'radio';
        const opts = Array.isArray(q.options) ? q.options : [];
        return `<div data-question-key="${escapeHtml(String(key))}">
          <div>${escapeHtml(q.question || q.title || req.title)}</div>
          <div class="question-options-list">${opts.map((opt, idx) => {
            const label = opt?.label ?? opt?.value ?? opt?.text ?? opt ?? idx + 1;
            return `<label class="q-opt-label"><input type="${inputType}" name="qopt_${escapeHtml(surface)}_${escapeHtml(req.id)}_${i}" value="${escapeHtml(String(opt?.value ?? label))}" /><span>${escapeHtml(String(label))}</span></label>`;
          }).join('')}</div>
          <input type="text" class="text-input req-free-input" data-req-input="${escapeHtml(req.id)}" placeholder="或直接输入补充说明..." />
        </div>`;
      }).join('')}
      <button type="button" class="hdr-primary-btn" data-req-action="answer" data-req-id="${escapeHtml(req.id)}">提交回复</button>
    </div>`;
  }

  const scopes = (req.options || []).map(o => String(o?.kind || o?.optionId || o).replaceAll('-', '_').toLowerCase());
  const once = scopes.some(s => ['once', 'allow', 'approve', 'allow_once', 'approve_once', 'accept'].includes(s));
  const session = scopes.some(s => ['session', 'allow_session', 'allowsession', 'approve_session', 'acceptforsession'].includes(s))
    || (req.provider === 'zcode' && once);
  return `
      <div class="request-card" data-req-id="${escapeHtml(req.id)}">
        <div class="req-header">
          <span>⚠️ 敏感操作审批 · ${escapeHtml(threadLabel)}</span>
          <span style="font-size:11px;font-weight:400;">${formatTimeShort(req.createdAt)}</span>
        </div>
        <div style="font-size:12.5px;">${escapeHtml(req.title)}</div>
        ${req.preview ? `<pre class="req-preview">${escapeHtml(req.preview)}</pre>` : ''}
        <div class="req-btn-row">
          ${once ? `<button type="button" class="hdr-primary-btn" data-req-action="approve_once" data-req-id="${escapeHtml(req.id)}">✓ 批准本次</button>` : ''}
          ${session ? `<button type="button" class="ghost-xs-btn" data-req-action="approve_session" data-req-id="${escapeHtml(req.id)}">✓✓ 本会话放行</button>` : ''}
          <button type="button" class="ghost-xs-btn danger-txt" data-req-action="reject" data-req-id="${escapeHtml(req.id)}">✗ 拒绝并打回</button>
        </div>
      </div>
    `;
}

export function formatProviderBadge(pid) {
  if (pid === 'kimi-code') return 'Kimi';
  if (pid === 'codex') return 'Codex';
  if (pid === 'antigravity') return '宿主原生';
  const found = state.providers.find((p) => p.id === pid);
  return found ? found.name.replace(/\s*\(.*\)$/, '') : pid;
}

export function getRoleIcon(role, presetKey = '') {
  const group = state.presets[presetKey]?.group;
  if (group === 'advisor' || presetKey.startsWith('advisor') || role === 'design' || role === 'research') return '🧠';
  if (group === 'reviewer' || presetKey === 'reviewer' || role === 'review') return '🔍';
  if (role === 'test') return '🧪';
  return '⚡';
}

export function formatModelDisplay(modelId, effectiveModel = '', modelDisplayName = '') {
  const rawId = String(modelId || '');
  if (rawId === ROUTER_DEFAULT_MODEL) {
    return effectiveModel ? `跟随默认 (${shortenModelName(effectiveModel)})` : '跟随默认';
  }
  const label = String(modelDisplayName || rawId);
  return label ? shortenModelName(label) : '';
}

export function formatEffortDisplay(effort, effectiveEffort = '') {
  const e = String(effort || '');
  if (e === INHERIT_EFFORT) {
    return effectiveEffort ? `默认思考 (${effectiveEffort})` : '默认思考';
  }
  return e;
}

export function formatThreadElapsed(t) {
  if (!t) return '0.0s';
  if (isStatusActive(t.status)) return formatDurationMs(Date.now() - (t.startedAt || t.createdAt));
  if (t.durationMs > 0) return formatDurationMs(t.durationMs);
  if (t.completedAt && t.startedAt) return formatDurationMs(t.completedAt - t.startedAt);
  return '—';
}

function isFiniteTimingMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function formatTimingMs(ms) {
  const n = Math.max(0, Number(ms) || 0);
  return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`;
}

/** v0.3.4 成员详情抽屉阶段耗时胶囊条：按 run.meta.timings 渲染预热命中、Worktree、快照、就绪、首字及运行中阶段徽标。 */
export function renderRunTimingsBarHtml(run, { live = false, hasText = false, hasTools = false } = {}) {
  const t = run?.timings || run?.meta?.timings;
  if (!t || typeof t !== 'object') return '';
  const pills = [];
  if (t.warmHit === 1 || t.warmHit === true) {
    pills.push('<span class="md-timing-pill is-warm" title="使用已完成握手的单次备机">⚡ 预热命中</span>');
  }
  if (isFiniteTimingMs(t.worktreeMs)) {
    pills.push(`<span class="md-timing-pill" title="Git Worktree 隔离工作树创建耗时">🌿 Worktree ${escapeHtml(formatTimingMs(t.worktreeMs))}</span>`);
  }
  if (isFiniteTimingMs(t.snapshotMs)) {
    pills.push(`<span class="md-timing-pill" title="评审 Git 快照采集耗时">📸 快照 ${escapeHtml(formatTimingMs(t.snapshotMs))}</span>`);
  }
  if (isFiniteTimingMs(t.sessionBoundMs)) {
    pills.push(`<span class="md-timing-pill" title="引擎会话握手就绪耗时">🚀 就绪 ${escapeHtml(formatTimingMs(t.sessionBoundMs))}</span>`);
  }
  if (isFiniteTimingMs(t.firstTextMs)) {
    pills.push(`<span class="md-timing-pill" title="首字输出耗时 (TTFT)">✍️ 首字 ${escapeHtml(formatTimingMs(t.firstTextMs))}</span>`);
  }
  if (live) {
    const stage = run.preparationStage || run.meta?.preparationStage;
    if (stage === 'preparing') {
      pills.push('<span class="md-timing-pill is-live">⏳ 准备中…</span>');
    } else if (!isFiniteTimingMs(t.sessionBoundMs)) {
      pills.push('<span class="md-timing-pill is-live">🔌 握手中…</span>');
    } else if (!isFiniteTimingMs(t.firstTextMs) && !hasText) {
      pills.push(`<span class="md-timing-pill is-live">${hasTools ? '🛠 执行中…' : '💭 思考中…'}</span>`);
    }
  }
  if (!pills.length) return '';
  return `<div class="md-timings-bar" aria-label="阶段耗时">${pills.join('')}</div>`;
}
