/**
 * AgentTower Studio — 统一分层设置中心：成员与分工、项目规范、存储清理、默认规则、引擎与模型、运行与外观、版本更新 (`ui/config-view.js`)
 */














import { deriveInteractionMode } from './permissions.js';
import { escapeHtml, formatCatalogSourceLabel, formatTimeShort, normalizeProjectPath, pathToFileUri, projectPathKey, shortenModelName, shortenPath } from './format.js';
import { isUserInteractingWithin, setText } from './dom-guards.js';
import { CUSTOM_MODEL_PROMPT_VALUE, GLOBAL_SETTINGS_PANES, MEMBER_DRAFT_KEY, MEMBER_GROUPS, MEMBER_GROUP_IDS, MODE_PROFILE_GROUPS, MODE_PROFILE_IDS, MODE_PROFILE_LABELS, ORCHESTRATION_MODE_META, PRESET_FIELD_LABELS, PROJECT_SETTINGS_PANES, ROLE_SHORT_TITLES, SETTINGS_PANES, SETTINGS_SCOPES, SETTINGS_SCOPE_DEFAULT_PANE, SPEC_CURATION_CHANGE_LABELS, actionableSpecProposal, applySpecCurationPayload, currentOrchestrationMode, currentProjectConfig, currentProjectWorkspace, currentSpecCuration, getEffectiveConversationId, getEffectiveCwd, isCuratorBlockedProvider, isModeStageEnabled, isProjectEnabled, isProjectSpecEnabled, isStatusActive, listPoolMembers, modeEnabledMembers, modeGroupProfile, modeProfileIssues, normalizeModeId, normalizeProjectConfig, normalizeSpecArchive, orchestrationModeMeta, preferredCuratorMember, presetDisplayLabel, settingsPaneKey, settingsScopeOf, specCurationWorkspace, state, DISPATCH_GROUP_IDS, SETTINGS_NAV_GROUPS, SETTINGS_PANE_META, hasBoundProject, normalizeSettingsPane } from './state.js';
import { scheduleRender } from './render.js';
import { armOrConfirm, copyPlainText, describeRpcError, relayToHostConversation, rpcCall, showToast } from './net.js';
import { applyProviderSnapshot, extensionArgsText, isSystemUpdateTransitionState, normalizeModelTokenLimit, normalizeProviderId } from './normalize.js';
import { SPEC_KIND_LABELS, SPEC_WARNING_LABELS, engClass, formatCtx, formatModelDisplay, formatSpecBytes, roleTitle } from './widgets.js';
import { applyCuratorLocks, commitGlobalMemberDraft, commitMemberDraft, ensurePresetsSaved, isValidCustomPresetKey, markGlobalModeProfileDirty, markGlobalPresetDirty, markModeProfileDirty, markPresetDirty, mergeRemotePresets, newCustomPresetBase, queueGlobalPresetDelete, queuePresetDelete, roleForMemberGroup, suggestCustomPresetKey, suggestedMemberDraftLabel, syncCurrentProjectSpecFromGlobal, syncGlobalSavePillVisibility, syncSavePillVisibility } from './presets.js';
import { presetOptions, presetTrigger, reconcileModelSelection, remapPermissionOnProviderChange, syncComposerSelects } from './options.js';
import { openCustomModelModal } from './custom-model.js';
import { applyConversationPolicyPayload, applyProjectDefault, isConversationDispatchEnabled } from './stream.js';
import { refreshWorktreesList } from './worktree-view.js';
/* ========================================================================
 * 9. 🧩 AgentTower 开放平台扩展中心
 * ======================================================================== */
export async function refreshExtensionProviders(silent = false) {
  const load = state.extensionTemplatesLoad;
  const scanToken = load.scanToken = (load.scanToken || 0) + 1;
  let success = false;
  try {
    const previous = state.providers;
    const res = await rpcCall('listExtensionProviders', { refresh: !silent });
    if (scanToken !== load.scanToken || previous !== state.providers || res?.catalogEpoch < state.catalogEpoch) return false; // 扫描期间已收到更新的目录或删除回执
    const rawTpls = Array.isArray(res)
      ? res
      : res?.templates || res?.extensionTemplates || res?.builtinTemplates || state.extensionTemplates;
    applyProviderSnapshot({ catalogEpoch: res?.catalogEpoch, extensionTemplates: rawTpls, customProviders: res?.customProviders ?? res?.savedProviders, providers: res?.providers });
    success = true;
    syncComposerSelects();
    scheduleRender();
    if (!silent) showToast('已扫描本地 CLI 安装，模型列表未重新探测', 'success');
    return true;
  } catch (err) {
    if (scanToken === load.scanToken && !silent) showToast(err.message, 'error');
    return false;
  } finally {
    if (scanToken === load.scanToken) {
      load.loaded = success;
      load.failed = !success;
    }
  }
}

export async function applyExtensionSave(saved) {
  if (!saved?.customProviders) return refreshExtensionProviders(true);
  applyProviderSnapshot(saved);
  syncComposerSelects();
  scheduleRender();
}

/**
 * 扩展模板按需懒加载：已加载直接复用，在途复用同一 Promise；auto（渲染触发）失败后不再自动重试，
 * 用户再次切入子页、打开扩展向导或点「↻」时才重拉。
 */
export function ensureExtensionProvidersLoaded({ auto = false } = {}) {
  const load = state.extensionTemplatesLoad;
  if (load.loaded) return Promise.resolve(true);
  if (load.pending) return load.pending;
  if (auto && load.failed) return Promise.resolve(false);
  load.pending = refreshExtensionProviders(true).finally(() => { load.pending = null; });
  return load.pending;
}

export function parseArgsInput(str) {
  const s = String(str || '').trim();
  if (!s) return [];
  const tokens = [];
  const regex = /"((?:[^"]|"")*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = regex.exec(s)) !== null) {
    tokens.push(m[1]?.replaceAll('""', '"') ?? m[2] ?? m[3]);
  }
  return tokens;
}

export function parseModelsTextarea(text, defaultEfforts = ['low', 'medium', 'high']) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split('|').map((s) => s.trim());
    const id = parts[0];
    if (!id) continue;
    out.push({ id, name: parts[1] || id, efforts: [...defaultEfforts] });
  }
  return out;
}

export function parseEnvInput(str) {
  const env = {};
  for (const line of String(str || '').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0) {
      const k = t.slice(0, eq).trim();
      const v = t.slice(eq + 1).trim();
      if (k) env[k] = v;
    }
  }
  return env;
}

function extDriverKindFor(protocol, fallback = '') {
  if (fallback) return fallback;
  if (protocol === 'zcode') return 'zcode';
  if (protocol === 'cli') return 'generic-cli';
  return 'generic-acp';
}

function normalizeProbedModels(rawModels, efforts) {
  if (!Array.isArray(rawModels)) return [];
  return rawModels
    .map((m) => {
      if (typeof m === 'string') return { id: m, name: m, efforts: [...efforts] };
      const id = String(m?.id || m?.slug || m?.value || '').trim();
      if (!id) return null;
      const maxOut = normalizeModelTokenLimit(m.maxOutputTokens);
      const modelEfforts = Array.isArray(m?.efforts) ? m.efforts.map(String) : [...efforts];
      return {
        id,
        name: String(m?.name || m?.displayName || id),
        ...(m.group ? { group: String(m.group) } : {}),
        ...(m.description ? { description: String(m.description) } : {}),
        contextWindow: normalizeModelTokenLimit(m.contextWindow ?? m.maxContextTokens),
        ...(maxOut ? { maxOutputTokens: maxOut } : {}),
        efforts: modelEfforts,
        ...(m.enabled === false ? { enabled: false } : {}),
        ...(m.defaultEffort ? { defaultEffort: String(m.defaultEffort) } : {}),
        ...(m.isDefault !== undefined ? { isDefault: Boolean(m.isDefault) } : {}),
      };
    })
    .filter(Boolean);
}

export function retainModelChoices(id, result) {
  const saved = state.customProviders.find(p => p.id === id);
  if (!saved || !result?.models?.length) return result;
  const disabled = new Set(saved.models.filter(m => m.enabled === false).map(m => m.id));
  const models = result.models.map(m => {
    const key = typeof m === 'string' ? m : m.id || m.slug;
    if (!disabled.has(key)) return m;
    return typeof m === 'string' ? { id: key, enabled: false } : { ...m, enabled: false };
  });
  const enabled = models.filter(m => m.enabled !== false).map(m => typeof m === 'string' ? m : m.id || m.slug);
  const defaultModel = [saved.defaultModel, result.defaultModel].find(key => key && enabled.includes(key)) || enabled[0];
  return { ...result, models, defaultModel };
}

export async function quickEnableTemplateProvider(tplId) {
  const tpl = state.extensionTemplates.find((t) => t.id === tplId);
  if (!tpl) return false;
  const protocol = tpl.protocol === 'zcode' || tpl.protocol === 'cli' ? tpl.protocol : 'acp';
  const driverKind = extDriverKindFor(protocol, tpl.driverKind);
  const envPolicy = tpl.envPolicy === 'minimal' ? 'minimal' : 'inherit';
  let efforts = Array.isArray(tpl.efforts) && tpl.efforts.length ? [...tpl.efforts] : ['low', 'medium', 'high'];
  let models = tpl.defaultModels || [{ id: 'default', name: `${tpl.name} 默认模型` }];
  let probedLive = false;
  let probeNote = '';
  let defaultModel;
  let ephemeralSupport = tpl.ephemeralSupport;

  try {
    const probeRes = await rpcCall('probeExtensionProvider', {
      force: true,
      id: tpl.id,
      protocol,
      driverKind,
      command: tpl.command,
      args: tpl.args || [],
      argsTemplate: extensionArgsText(tpl),
      envPolicy,
      cwd: getEffectiveCwd() || undefined,
    }).then(res => retainModelChoices(tpl.id, res)).catch((err) => ({ ok: false, error: err?.message || String(err) }));

    if (probeRes && probeRes.ok !== false && probeRes.reachable !== false && !probeRes.error) {
      defaultModel = probeRes.defaultModel;
      ephemeralSupport = probeRes.ephemeralSupport ?? (probeRes.capabilities?.sessionCapabilities?.delete ? 'delete' : 'close-only');
      if (Array.isArray(probeRes.efforts) && probeRes.efforts.length > 0) efforts = probeRes.efforts.map(String);
      const liveModels = normalizeProbedModels(probeRes.models, efforts);
      if (liveModels.length > 0) {
        models = liveModels;
        probedLive = true;
      }
    } else if (probeRes?.error) {
      probeNote = String(probeRes.error);
    }

    const saved = await rpcCall('saveExtensionProvider', {
      id: tpl.id,
      name: tpl.name,
      displayName: tpl.name,
      protocol,
      driverKind,
      command: tpl.command,
      args: tpl.args || [],
      argsTemplate: extensionArgsText(tpl),
      envPolicy,
      ephemeralSupport,
      defaultModel,
      models,
      efforts,
      enabled: true,
    });
    await applyExtensionSave(saved);
    if (probedLive) {
      showToast(`已启用扩展引擎 ${tpl.name}（握手同步 ${models.length} 款模型）`, 'success');
    } else {
      const hint = probeNote ? `（${probeNote}；请先完成登录或在「配置」中核对路径与密钥）` : '（未拉取到实时模型，请先完成登录或在「配置」中核对密钥）';
      showToast(`已启用扩展引擎 ${tpl.name}${hint}`, 'info');
    }
    return true;
  } catch (err) {
    showToast(err.message, 'error');
    return false;
  }
}

export async function toggleExtensionEnvPolicy(extId) {
  const id = String(extId || '').trim();
  if (!id) return false;
  const custom = state.customProviders.find((c) => c.id === id);
  const tpl = state.extensionTemplates.find((t) => t.id === id);
  const src = custom || tpl;
  if (!src) return false;
  const current = src.envPolicy === 'minimal' ? 'minimal' : 'inherit';
  const nextPolicy = current === 'minimal' ? 'inherit' : 'minimal';
  const name = src.name || src.displayName || id;
  try {
    const saved = await rpcCall('saveExtensionProvider', {
      id,
      envPolicy: nextPolicy,
      ...(custom ? {} : { command: src.command || id, enabled: Boolean(src.enabled),
        protocol: src.protocol, driverKind: src.driverKind, args: src.args, argsTemplate: extensionArgsText(src),
        models: src.defaultModels, efforts: src.efforts }),
    });
    await applyExtensionSave(saved);
    showToast(`已将「${name}」环境策略切换为${nextPolicy === 'minimal' ? '极简隔离' : '继承系统'}`, 'success');
    return true;
  } catch (err) {
    showToast(describeRpcError(err), 'error');
    return false;
  }
}

export async function removeOrDisableExtension(extId) {
  if (!extId) return;
  try {
    const removed = await rpcCall('removeExtensionProvider', { id: extId });
    document.getElementById('ext-modal-backdrop').hidden = true;
    applyProviderSnapshot({
      ...removed,
      customProviders: removed?.customProviders ?? state.customProviders.filter(c => c.id !== extId),
    });
    syncComposerSelects();
    scheduleRender();
    showToast(`已移除扩展引擎 ${extId}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function rosterCtx(scope = 'project') {
  if (scope === 'global') {
    return {
      scope: 'global',
      presets: state.globalPresets,
      modeProfiles: state.globalModeProfiles,
      pendingDeletes: state.globalPendingDeletes,
      collapsedGroups: state.globalCollapsedGroups,
      getEditingMode: () => (MODE_PROFILE_IDS.includes(state.globalEditingModeProfile) ? state.globalEditingModeProfile : 'complex'),
      setEditingMode: (m) => { state.globalEditingModeProfile = m; },
      getOpenMemberKey: () => state.globalOpenMemberKey,
      setOpenMemberKey: (k) => { state.globalOpenMemberKey = k; },
      getDraftKeyTouched: () => state.globalMemberDraftKeyTouched,
      setDraftKeyTouched: (v) => { state.globalMemberDraftKeyTouched = v; },
      markPresetDirty: markGlobalPresetDirty,
      markModeProfileDirty: markGlobalModeProfileDirty,
      queuePresetDelete: queueGlobalPresetDelete,
      commitMemberDraft: commitGlobalMemberDraft,
      idPrefix: 'global-',
      fkPrefix: 'global:',
      confirmPrefix: 'global-member-del:',
    };
  }
  return {
    scope: 'project',
    presets: state.presets,
    modeProfiles: state.modeProfiles,
    pendingDeletes: state.pendingDeletes,
    collapsedGroups: state.collapsedGroups,
    getEditingMode: () => editingModeProfile(),
    setEditingMode: (m) => { state.editingModeProfile = m; },
    getOpenMemberKey: () => state.openMemberKey,
    setOpenMemberKey: (k) => { state.openMemberKey = k; },
    getDraftKeyTouched: () => state.memberDraftKeyTouched,
    setDraftKeyTouched: (v) => { state.memberDraftKeyTouched = v; },
    markPresetDirty,
    markModeProfileDirty,
    queuePresetDelete,
    commitMemberDraft,
    idPrefix: '',
    fkPrefix: '',
    confirmPrefix: 'member-del:',
  };
}

export function editRolePreset(key, field, value, scope = 'project') {
  if (field === 'label') {
    setMemberLabel(key, value, scope);
    return;
  }
  const ctx = rosterCtx(scope);
  const cfg = ctx.presets[key];
  if (!cfg || !presetOptions(cfg, field).some(o => o.value === value && !o.disabled)) return;
  const curator = cfg.group === 'curator';
  if (curator && field === 'provider' && isCuratorBlockedProvider(value)) {
    showToast('该引擎标识不可用于规范维护组，请选择外部 CLI 或宿主原生引擎', 'error');
    return;
  }
  if (curator && (field === 'permissionMode' || field === 'isolation')) {
    showToast('规范维护官恒为只读提案：权限与目录隔离跟随引擎自动锁定', 'info');
    return;
  }
  const commit = (next) => {
    const current = ctx.presets[key];
    if (!current) return;
    const previous = { ...current };
    if (field === 'provider' && current.provider !== next) current.model = '';
    current[field] = next;
    // 换引擎：权限按跨引擎安全映射携带（绝不自动落到高危档）；改权限：同步 Plan 交互
    if (field === 'provider') remapPermissionOnProviderChange(current, previous.provider);
    if (field === 'permissionMode') {
      current.interactionMode = deriveInteractionMode(current.permissionMode);
      if (Object.hasOwn(current, 'runtimeMode')) current.runtimeMode = current.permissionMode;
    }
    reconcileModelSelection(current);
    // 规范维护组：换引擎后权限重新锁定为该引擎的只读档（Codex read-only / 其余 plan）+ Plan 交互 + 共享目录
    if (current.group === 'curator') applyCuratorLocks(current);
    if (key === MEMBER_DRAFT_KEY && field === 'provider' && autoLabelDrafts.has(current)) {
      current.label = suggestedMemberDraftLabel(current.group, current.provider);
      current.title = current.label;
    }
    ctx.markPresetDirty(key, Object.keys(current).filter(f => previous[f] !== current[f]));
    scheduleRender();
  };
  if (field === 'model' && value === CUSTOM_MODEL_PROMPT_VALUE) {
    const provider = cfg.provider;
    openCustomModelModal({ providerId: provider, previousModel: cfg.model, onApply: id => {
      if (ctx.presets[key]?.provider === provider) commit(id);
      else showToast('引擎已变化，请重新选择自定义模型', 'error');
    } });
  } else commit(value);
}
export function editGlobalRolePreset(key, field, value) {
  return editRolePreset(key, field, value, 'global');
}
/* ---------- 统一分层设置中心（10 个分类分区 + 成员/分工子页） ----------
 * 渲染约束：
 * 1. 每次 scheduleRender 都会进入这里；innerHTML 护栏让"字符串不变即跳过"，因此展开 / 过滤这类
 *    纯视图态在每次渲染后由 applyCatalogFilter / applyExtLibState 重新施加到 DOM（也能触发 CSS 过渡）。
 * 2. 焦点在 INPUT/SELECT/TEXTAREA（目录搜索框 / 成员显示名）时只刷新二级导航，不重写分区内容。
 * 3. 分区内容被重写时，借 data-fk 把焦点还给"同一个"控件，键盘用户不会丢焦点。
 */
/* ---------- v0.1.1 分模式阵容：单层勾选 / ★ 首选 / 阶段总开关 / ⋯ 共享参数抽屉 / 新增与删除 ----------
 * v0.2.2 全成员平权：不再区分内置 / 自定义，任何成员均可删除，不再提供「恢复默认」黄金等级。 */
function groupMetaOf(group) {
  return MEMBER_GROUPS.find((g) => g.id === group) || null;
}
const GROUP_NOUNS = { advisor: '军师', executor: '执行', reviewer: '评审', curator: '规范维护' };
const autoLabelDrafts = new WeakSet();
/** 配置页当前编辑的阵容：首次进入时当前对话为复杂模式则编辑复杂阵容，否则编辑简单模式阵容（纯 UI 态，不改对话模式）。 */
export function editingModeProfile() {
  if (!MODE_PROFILE_IDS.includes(state.editingModeProfile)) {
    state.editingModeProfile = currentOrchestrationMode() === 'complex' ? 'complex' : 'relay';
  }
  return state.editingModeProfile;
}
export function editingGlobalModeProfile() {
  if (!MODE_PROFILE_IDS.includes(state.globalEditingModeProfile)) {
    state.globalEditingModeProfile = 'complex';
  }
  return state.globalEditingModeProfile;
}
export function setEditingModeProfile(mode, scope = 'project') {
  const ctx = rosterCtx(scope);
  if (!MODE_PROFILE_IDS.includes(mode) || ctx.getEditingMode() === mode) return;
  ctx.setEditingMode(mode);
  ctx.setOpenMemberKey('');
  // 切换阵容时丢弃另一阵容里未确认的新增草稿所属组（简单模式只有执行组）
  const draft = ctx.presets[MEMBER_DRAFT_KEY];
  if (draft && !MODE_PROFILE_GROUPS[mode].includes(draft.group)) delete ctx.presets[MEMBER_DRAFT_KEY];
  state.pendingSettingsFocus = { keys: [`${ctx.fkPrefix}scope:${mode}`] };
  scheduleRender();
}
export function setGlobalEditingModeProfile(mode) {
  return setEditingModeProfile(mode, 'global');
}
/** 单层勾选：控制 modeProfiles[mode][group].enabledKeys；执行组保护最后 1 名勾选成员。 */
export function toggleModeMember(mode, group, key, scope = 'project') {
  const ctx = rosterCtx(scope);
  const entry = ctx.modeProfiles?.[mode]?.[group];
  const p = ctx.presets[key];
  if (!entry || !p || key === MEMBER_DRAFT_KEY) return;
  const checked = entry.enabledKeys.includes(key);
  if (checked && group === 'executor' && modeEnabledMembers(mode, group, scope).length <= 1) {
    showToast('至少保留 1 名执行官', 'error');
    return;
  }
  entry.enabledKeys = checked ? entry.enabledKeys.filter((k) => k !== key) : [...entry.enabledKeys, key];
  if (checked && entry.preferredKey === key) entry.preferredKey = null;
  // 旧版全局停用的成员被勾选进阵容时同步恢复启用，避免守护进程按旧语义拒派
  if (!checked && p.enabled === false) {
    p.enabled = true;
    ctx.markPresetDirty(key, ['enabled']);
  }
  ctx.markModeProfileDirty(mode, group);
  state.pendingSettingsFocus = { keys: [`${ctx.fkPrefix}check:${mode}:${key}`] };
  scheduleRender();
}
export function toggleGlobalModeMember(mode, group, key) {
  return toggleModeMember(mode, group, key, 'global');
}
/** ★ 首选（可选）：点击已勾选成员设为首选，再次点击当前首选取消为 null。 */
export function setModePreferred(mode, group, key, scope = 'project') {
  const ctx = rosterCtx(scope);
  const entry = ctx.modeProfiles?.[mode]?.[group];
  if (!entry || !groupMetaOf(group)?.starrable) return;
  if (entry.preferredKey === key) {
    entry.preferredKey = null;
    ctx.markModeProfileDirty(mode, group);
    state.pendingSettingsFocus = { keys: [`${ctx.fkPrefix}star:${mode}:${key}`] };
    scheduleRender();
    showToast('已取消首选，未设首选时由主会话按备注与任务自主选人', 'info');
    return;
  }
  if (!entry.enabledKeys.includes(key)) {
    showToast('仅已勾选成员可设为首选 ★，请先勾选该成员', 'error');
    return;
  }
  entry.preferredKey = key;
  ctx.markModeProfileDirty(mode, group);
  state.pendingSettingsFocus = { keys: [`${ctx.fkPrefix}star:${mode}:${key}`] };
  scheduleRender();
  showToast(`${scope === 'global' ? '全局默认模板 · ' : ''}${MODE_PROFILE_LABELS[mode]}·${groupMetaOf(group).title}首选 ★ 已设为「${presetDisplayLabel(key, scope)}」（再次点击可取消）`, 'success');
}
export function setGlobalModePreferred(mode, group, key) {
  return setModePreferred(mode, group, key, 'global');
}
/** 复杂阵容军师 / 审核阶段总开关：关闭仅跳过该阶段，组内勾选状态原样保留。 */
export function toggleModeStage(mode, group, scope = 'project') {
  const ctx = rosterCtx(scope);
  const entry = ctx.modeProfiles?.[mode]?.[group];
  if (mode !== 'complex' || group === 'executor' || !entry) return;
  entry.stageEnabled = entry.stageEnabled === false;
  ctx.markModeProfileDirty(mode, group);
  state.pendingSettingsFocus = { keys: [`${ctx.fkPrefix}stage:${group}`, `${ctx.fkPrefix}flow:${group}`] };
  scheduleRender();
}
export function toggleGlobalModeStage(mode, group) {
  return toggleModeStage(mode, group, 'global');
}
export function toggleMemberDrawer(key, scope = 'project') {
  const ctx = rosterCtx(scope);
  ctx.setOpenMemberKey(ctx.getOpenMemberKey() === key ? '' : key);
  state.pendingSettingsFocus = { keys: [`${ctx.fkPrefix}more:${key}`] };
  scheduleRender();
}
export function toggleGlobalMemberDrawer(key) {
  return toggleMemberDrawer(key, 'global');
}
/** 项目未开启 Spec 时规范维护组默认折叠（用户点击展开后记住），其余组与全局成员池按常规折叠集合。 */
function isPoolGroupCollapsed(ctx, group) {
  if (ctx.scope === 'project' && group === 'curator' && !isProjectSpecEnabled()) return !state.curatorSpecOffExpanded;
  return ctx.collapsedGroups.has(group);
}
export function togglePoolGroup(group, scope = 'project') {
  const ctx = rosterCtx(scope);
  if (ctx.scope === 'project' && group === 'curator' && !isProjectSpecEnabled()) state.curatorSpecOffExpanded = !state.curatorSpecOffExpanded;
  else if (ctx.collapsedGroups.has(group)) ctx.collapsedGroups.delete(group);
  else ctx.collapsedGroups.add(group);
  state.pendingSettingsFocus = { keys: [`${ctx.fkPrefix}pool-toggle:${group}`] };
  scheduleRender();
}
export function toggleGlobalPoolGroup(group) {
  return togglePoolGroup(group, 'global');
}
export function setMemberLabel(key, value, scope = 'project') {
  const ctx = rosterCtx(scope);
  const p = ctx.presets[key];
  const label = String(value || '').trim().slice(0, 40);
  if (!p || !label || p.label === label) return;
  p.label = label;
  p.title = label;
  ctx.markPresetDirty(key, ['label', 'title']);
  scheduleRender();
}
export function setGlobalMemberLabel(key, value) {
  return setMemberLabel(key, value, 'global');
}
export function setMemberDescription(key, value, scope = 'project') {
  const ctx = rosterCtx(scope);
  const p = ctx.presets[key];
  if (!p) return;
  const description = String(value ?? '').slice(0, 200);
  if (String(p.description || '') === description) return;
  p.description = description;
  ctx.markPresetDirty(key, ['description']);
}
export function setGlobalMemberDescription(key, value) {
  return setMemberDescription(key, value, 'global');
}
export function deleteCustomMember(key, scope = 'project') {
  const ctx = rosterCtx(scope);
  const p = ctx.presets[key];
  if (!p) return;
  if (p.group === 'executor' && listPoolMembers('executor', scope).length === 1) {
    showToast('至少保留 1 名执行官，请先添加其他执行官', 'error');
    return;
  }
  const suffix = scope === 'global' ? '（仅影响全局默认模板，不影响已独立定制的项目）' : '（在途与历史线程保留原引擎 / 模型快照）';
  if (!armOrConfirm(`${ctx.confirmPrefix}${key}`, `再次点击确认删除「${p.label || key}」${suffix}`)) return;
  ctx.queuePresetDelete(key);
  scheduleRender();
  showToast(`已删除${scope === 'global' ? '全局模板' : ''}成员「${p.label || key}」`, 'success');
}
export function deleteGlobalCustomMember(key) {
  return deleteCustomMember(key, 'global');
}
export function startAddMember(group, scope = 'project') {
  if (!groupMetaOf(group)) return;
  const ctx = rosterCtx(scope);
  const target = groupMetaOf(group) ? group : 'executor';
  const base = newCustomPresetBase(target, MEMBER_DRAFT_KEY, scope);
  const draft = { ...base, label: suggestedMemberDraftLabel(target, base.provider), draftKey: suggestCustomPresetKey('', target, scope) };
  autoLabelDrafts.add(draft);
  ctx.presets[MEMBER_DRAFT_KEY] = draft;
  ctx.setDraftKeyTouched(false);
  ctx.collapsedGroups.delete(target);
  ctx.setOpenMemberKey('');
  state.pendingSettingsFocus = { keys: [`${ctx.fkPrefix}draft:label`], scroll: true };
  scheduleRender();
}
export function startAddGlobalMember(group) {
  return startAddMember(group, 'global');
}
/** 草稿表单内输入框仍持有焦点时，配置页会暂停重绘（isUserInteractingWithin）；提交 / 取消前先释放焦点。 */
function releaseDraftFocus() {
  const ae = document.activeElement;
  if (ae && ae.closest?.('[data-member-draft]')) ae.blur();
}
export function cancelAddMember(scope = 'project') {
  const ctx = rosterCtx(scope);
  releaseDraftFocus();
  delete ctx.presets[MEMBER_DRAFT_KEY];
  ctx.setDraftKeyTouched(false);
  state.rosterView = 'overview';
  scheduleRender();
}
export function cancelAddGlobalMember() {
  return cancelAddMember('global');
}
/** 草稿输入：显示名驱动键名自动生成（用户手动改过键名后不再覆盖）；只改 state 与草稿区 DOM，不触发整页重绘。 */
export function updateMemberDraftField(field, value, scope = 'project') {
  const ctx = rosterCtx(scope);
  const draft = ctx.presets[MEMBER_DRAFT_KEY];
  if (!draft) return;
  if (field === 'label') {
    draft.label = String(value || '').slice(0, 40);
    draft.title = draft.label;
    if (draft.label.trim()) autoLabelDrafts.delete(draft);
    else autoLabelDrafts.add(draft);
    if (!ctx.getDraftKeyTouched()) {
      draft.draftKey = suggestCustomPresetKey(draft.label, draft.group, scope);
      const keyInput = document.getElementById(`${ctx.idPrefix}member-draft-key`);
      if (keyInput && keyInput.value !== draft.draftKey) keyInput.value = draft.draftKey;
    }
  } else if (field === 'key') {
    ctx.setDraftKeyTouched(true);
    draft.draftKey = String(value || '').trim().toLowerCase();
  } else if (field === 'description') {
    draft.description = String(value ?? '').slice(0, 200);
  }
  const errEl = document.getElementById(`${ctx.idPrefix}member-draft-error`);
  if (errEl) errEl.hidden = true;
}
export function updateGlobalMemberDraftField(field, value) {
  return updateMemberDraftField(field, value, 'global');
}
export function setMemberDraftGroup(group, scope = 'project') {
  const ctx = rosterCtx(scope);
  const draft = ctx.presets[MEMBER_DRAFT_KEY];
  const meta = groupMetaOf(group);
  if (!draft || !meta || draft.group === group || !MEMBER_GROUP_IDS.includes(group)) return;
  draft.group = group;
  draft.role = roleForMemberGroup(group);
  if (group === 'curator') {
    applyCuratorLocks(draft);
    reconcileModelSelection(draft);
  }
  if (autoLabelDrafts.has(draft)) {
    draft.label = suggestedMemberDraftLabel(group, draft.provider);
    draft.title = draft.label;
  }
  // 键名跟随组前缀（用户手动改过键名后不再覆盖）
  if (!ctx.getDraftKeyTouched()) draft.draftKey = suggestCustomPresetKey(draft.label, group, scope);
  ctx.collapsedGroups.delete(group);
  state.pendingSettingsFocus = { keys: [`${ctx.fkPrefix}draft-group:${group}`] };
  scheduleRender();
}
export function setGlobalMemberDraftGroup(group) {
  return setMemberDraftGroup(group, 'global');
}
function memberDraftError(draft, scope = 'project') {
  const ctx = rosterCtx(scope);
  const label = String(draft.label || '').trim();
  const key = String(draft.draftKey || '');
  if (!label) return '请填写成员显示名';
  if (!isValidCustomPresetKey(key)) return '成员键需以小写字母开头，仅含小写字母/数字/下划线/连字符（3~64 位），且不可使用系统保留词';
  if (ctx.presets[key] && !ctx.pendingDeletes.has(key)) return `成员键 ${key} 已存在，请换一个`;
  if (!draft.provider || !draft.model) return '请选择引擎与模型';
  if (draft.group === 'curator' && isCuratorBlockedProvider(draft.provider)) return '该引擎标识不可用于规范维护组，请选择外部 CLI 或宿主原生引擎';
  return '';
}
export function confirmAddMember(scope = 'project') {
  const ctx = rosterCtx(scope);
  const draft = ctx.presets[MEMBER_DRAFT_KEY];
  if (!draft) return;
  draft.label = String(draft.label || '').trim() || suggestedMemberDraftLabel(draft.group, draft.provider);
  draft.title = draft.label;
  draft.description = String(draft.description || '').slice(0, 200);
  if (!String(draft.draftKey || '').trim() || (!ctx.getDraftKeyTouched() && !isValidCustomPresetKey(draft.draftKey))) {
    draft.draftKey = suggestCustomPresetKey(draft.label, draft.group, scope);
  }
  const error = memberDraftError(draft, scope);
  if (error) {
    const errEl = document.getElementById(`${ctx.idPrefix}member-draft-error`);
    if (errEl) { errEl.textContent = error; errEl.hidden = false; }
    showToast(error, 'error');
    return;
  }
  const key = draft.draftKey;
  const group = draft.group;
  const mode = group === 'executor' ? ctx.getEditingMode() : 'complex';
  releaseDraftFocus();
  ctx.pendingDeletes.delete(key);
  delete draft.draftKey;
  // 确认即自动勾选进当前编辑阵容对应组，与成员对象同一次 saveSettings 提交
  ctx.commitMemberDraft(key, mode);
  state.rosterView = 'overview';
  state.pendingSettingsFocus = { keys: [`${ctx.fkPrefix}roster:member:${key}`], scroll: true };
  scheduleRender();
  const target = group === 'curator' ? '规范维护组' : MODE_PROFILE_LABELS[mode];
  showToast(`已新增${scope === 'global' ? '全局模板' : ''}成员「${ctx.presets[key]?.label || key}」，并勾选进${target}`, 'success');
}
export function confirmAddGlobalMember() {
  return confirmAddMember('global');
}


function releaseSettingsInputFocus() {
  const ae = document.activeElement;
  if (ae && ae !== document.body && document.getElementById("settings-detail")?.contains(ae) && /^(INPUT|SELECT|TEXTAREA)$/.test(String(ae.tagName || ""))) {
    ae.blur?.();
  }
}

/** 切换设置分区：兼容新旧 pane 名，同步唯一设置中心视图与窄栏推进态。 */
export function setSettingsPane(pane, { resetScroll = true } = {}) {
  const next = normalizeSettingsPane(pane);
  if (!next) return;
  const prev = state.settingsPane;
  if (state.rosterReturnToCollab && next !== `${state.rosterReturnToCollab.scope}_members`) state.rosterReturnToCollab = null;
  state.settingsPane = next;
  state.lastSettingsPane = next;
  state.settingsScope = settingsScopeOf(next);
  state.settingsScopePanes[state.settingsScope] = next;
  state.activeView = 'settings';
  state.settingsMobileDetail = true;
  state.composerPopoverOpen = false;
  state.topbarMoreOpen = false;
  state.modePopoverOpen = false;
  if (prev !== next) {
    state.rosterView = 'overview';
    state.rosterMemberKey = '';
  }
  state.settingsQuery = '';
  const searchInput = document.getElementById('settings-search-input');
  if (searchInput && searchInput.value !== '') searchInput.value = '';
  const appEl = document.getElementById('studio-app');
  if (appEl) appEl.dataset.view = 'settings';
  const vs = document.getElementById('view-settings');
  const vg = document.getElementById('view-global');
  if (vs) vs.hidden = false;
  if (vg) vg.hidden = true;
  try { sessionStorage.setItem(settingsPaneKey(), next); } catch { /* Storage is optional. */ }
  if (next === 'app_engines') void ensureExtensionProvidersLoaded({ auto: true });
  if (resetScroll) {
    state.mainScrollResetPending = true;
    const area = document.getElementById('studio-main');
    if (area) area.scrollTop = 0;
  }
  releaseSettingsInputFocus();
  renderSettingsSubnav();
  scheduleRender();
}

/** 一级作用域切换（兼容旧入口）：回到该作用域上次停留的分类。 */
export function setSettingsScope(scope, opts) {
  if (!SETTINGS_SCOPES.includes(scope)) return;
  const remembered = state.settingsScopePanes[scope];
  setSettingsPane(settingsScopeOf(remembered) === scope ? remembered : SETTINGS_SCOPE_DEFAULT_PANE[scope], opts);
}

export function gotoProjectSpecsSection() {
  setSettingsPane('project_spec', { resetScroll: false });
  const scrollIn = () => document.getElementById('project-specs-section')?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  requestAnimationFrame(() => requestAnimationFrame(scrollIn));
}

function captureRosterCollabReturn() {
  if (state.activeView === 'settings') return;
  state.rosterReturnToCollab = {
    scope: hasBoundProject() ? 'project' : 'global',
    activeView: state.activeView,
    collabTab: state.collabTab || 'current',
    recordTab: state.recordTab || 'activity',
    taskDetailThreadId: state.taskDetailThreadId || '',
    currentWorktreeDetailId: state.currentWorktreeDetailId || '',
    pendingCenterOpen: Boolean(state.pendingCenterOpen),
    pendingCenterPage: Boolean(state.pendingCenterPage),
    scrollTop: Number(document.getElementById('studio-main')?.scrollTop || 0),
  };
}

export function openModeAssignShortcut(modeOverride = '') {
  const current = state.conversationUnbound ? state.defaultOrchestrationMode : isProjectEnabled() ? currentOrchestrationMode() : 'passthrough';
  const targetMode = modeOverride === 'relay' || modeOverride === 'complex'
    ? modeOverride
    : current === 'relay' ? 'relay' : 'complex';
  if (state.activeView !== 'settings') captureRosterCollabReturn();
  const scope = hasBoundProject() ? 'project' : 'global';
  if (state.rosterReturnToCollab) state.rosterReturnToCollab.scope = scope;
  openRosterModeSubpage(targetMode, scope);
}

export function openRosterModeSubpage(mode, scope = 'project') {
  if (!MODE_PROFILE_IDS.includes(mode)) return;
  if (scope === 'project' && !hasBoundProject()) scope = 'global';
  const pane = scope === 'global' ? 'global_members' : 'project_members';
  setSettingsPane(pane);
  state.rosterView = 'mode';
  state.rosterMode = mode;
  state.settingsMobileDetail = true;
  rosterCtx(scope).setEditingMode(mode);
  state.pendingSettingsFocus = { keys: [`${rosterCtx(scope).fkPrefix}mode-tab:${mode}`] };
  scheduleRender();
}

export function openRosterMember(key, scope = 'project') {
  const ctx = rosterCtx(scope);
  if (!key || !ctx.presets[key] || key === MEMBER_DRAFT_KEY) return;
  const pane = scope === 'global' ? 'global_members' : 'project_members';
  setSettingsPane(pane, { resetScroll: false });
  state.rosterView = 'member';
  state.rosterMemberKey = key;
  ctx.setOpenMemberKey(key);
  state.settingsMobileDetail = true;
  state.pendingSettingsFocus = { keys: [`${ctx.fkPrefix}ps:${key}:model`, `${ctx.fkPrefix}ps:${key}:provider`], scroll: false };
  scheduleRender();
}

export function closeRosterSubpage(scope = 'project', backTarget = 'overview') {
  const snap = state.rosterReturnToCollab;
  if (backTarget === 'collab' && snap) {
    const ctx = rosterCtx(scope);
    if (state.rosterView === 'draft') delete ctx.presets[MEMBER_DRAFT_KEY];
    state.rosterReturnToCollab = null;
    state.rosterView = 'overview';
    state.rosterMemberKey = '';
    ctx.setOpenMemberKey('');
    state.activeView = ['board', 'members', 'diff'].includes(snap.activeView) ? snap.activeView : 'board';
    state.collabTab = snap.collabTab || 'current';
    state.recordTab = snap.recordTab || 'activity';
    state.collabView = state.activeView;
    state.taskDetailThreadId = snap.taskDetailThreadId || '';
    state.currentWorktreeDetailId = snap.currentWorktreeDetailId || '';
    state.pendingCenterOpen = Boolean(snap.pendingCenterOpen);
    state.pendingCenterPage = Boolean(snap.pendingCenterPage);
    state.settingsMobileDetail = false;
    releaseSettingsInputFocus();
    const appEl = document.getElementById('studio-app');
    if (appEl) appEl.dataset.view = state.activeView;
    const vs = document.getElementById('view-settings');
    if (vs) vs.hidden = true;
    renderSettingsSubnav();
    scheduleRender();
    const epoch = state.conversationEpoch;
    requestAnimationFrame(() => {
      if (epoch !== state.conversationEpoch || state.activeView !== snap.activeView) return;
      const area = document.getElementById('studio-main');
      if (area) area.scrollTop = snap.scrollTop || 0;
    });
    return;
  }
  const ctx = rosterCtx(scope);
  if (state.rosterView === 'draft') delete ctx.presets[MEMBER_DRAFT_KEY];
  state.rosterView = 'overview';
  state.rosterMemberKey = '';
  ctx.setOpenMemberKey('');
  releaseSettingsInputFocus();
  renderSettingsSubnav();
  scheduleRender();
}

export function gotoRolePreset(key) {
  openRosterMember(key, hasBoundProject() ? 'project' : 'global');
}

function setHtmlKeepingFocus(el, html, afterSet) {
  const ae = document.activeElement;
  const key = ae && ae !== document.body && el.contains(ae) ? ae.dataset?.fk || '' : '';
  el.innerHTML = html;
  afterSet?.();
  if (key && !el.contains(document.activeElement)) {
    el.querySelector(`[data-fk="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  }
}

function flushPendingSettingsFocus() {
  if (!state.pendingSettingsFocus) return;
  const { keys, scroll } = state.pendingSettingsFocus;
  state.pendingSettingsFocus = null;
  for (const key of keys) {
    const el = document.querySelector(`#view-settings [data-fk="${CSS.escape(key)}"]`);
    if (!el || el.closest('[hidden]')) continue;
    el.focus({ preventScroll: true });
    if (scroll) (el.closest('.roster-member-editor, .roster-mode-group, .pool-draft') || el).scrollIntoView?.({ block: 'center' });
    return;
  }
}

export function renderSettingsView() {
  renderUnifiedSettingsCenter();
}

export function renderGlobalSettingsView() {
  renderUnifiedSettingsCenter();
}

function renderUnifiedSettingsCenter() {
  renderSettingsSubnav();
  const pane = state.settingsPane;
  if (pane.startsWith('project_') && !hasBoundProject()) {
    state.pendingSettingsFocus = null;
    const grid = document.getElementById('role-presets-grid');
    if (grid?.innerHTML) grid.innerHTML = '';
    return;
  }
  // 展开的自绘下拉已冻结整帧。选完后 select 仍持有焦点，不能继续阻塞联动字段和失败回滚。
  if (document.activeElement?.tagName !== 'SELECT' && isUserInteractingWithin(document.getElementById('settings-detail'))) return;
  if (pane === 'project_collab') renderProjectCollabPane();
  else if (pane === 'project_members') renderRolesV2ForScope('role-presets-grid', 'project');
  else if (pane === 'project_spec') renderProjectPane();
  else if (pane === 'project_storage') renderStoragePane();
  else if (pane === 'global_defaults') renderDefaultRulesPane();
  else if (pane === 'global_members') renderRolesV2ForScope('global-role-presets-grid', 'global');
  else if (pane === 'app_engines') {
    void ensureExtensionProvidersLoaded({ auto: true });
    renderEnginesMasterDetail();
  } else if (pane === 'app_runtime') {
    renderBackgroundExternalWaitSwitch();
  } else if (pane === 'app_appearance') {
    document.querySelectorAll('#theme-mode-seg [data-theme-mode]').forEach((seg) => {
      const on = seg.dataset.themeMode === state.themeMode;
      seg.setAttribute('aria-checked', String(on));
      seg.tabIndex = on ? 0 : -1;
    });
  } else if (pane === 'app_updates') {
    renderSystemUpdateSection();
    setText('settings-about-version', `AgentTower v${state.version || ''}`);
  }
  flushPendingSettingsFocus();
}

/** 设置搜索：纯 DOM 过滤左侧分类，不重写搜索框节点。 */
export function applySettingsSearchFilter() {
  const nav = document.getElementById('settings-subnav');
  if (!nav) return;
  const query = String(state.settingsQuery || '').trim().toLowerCase();
  const center = document.getElementById('settings-center');
  if (center) center.classList.toggle('is-searching', Boolean(query));
  let visibleCount = 0;
  for (const groupEl of nav.querySelectorAll('[data-settings-group]')) {
    const groupMeta = SETTINGS_NAV_GROUPS.find((g) => g.id === groupEl.dataset.settingsGroup);
    const groupTitle = groupMeta?.title || '';
    let groupVisible = 0;
    for (const btn of groupEl.querySelectorAll('[data-settings-pane]')) {
      const meta = SETTINGS_PANE_META[btn.dataset.settingsPane];
      const hay = `${meta?.title || ''} ${meta?.keywords || ''} ${groupTitle}`.toLowerCase();
      const ok = !query || query.split(/\s+/).every((term) => hay.includes(term));
      btn.hidden = !ok;
      if (ok) groupVisible++;
    }
    groupEl.hidden = groupVisible === 0;
    visibleCount += groupVisible;
  }
  const empty = document.getElementById('settings-search-empty');
  if (empty) empty.hidden = visibleCount > 0;
}

/** 当前项目名徽标文案（未绑定对话 / 无工作区时不提示跨作用域暗写）。 */
function projectNameInfo() {
  const ws = currentProjectWorkspace();
  if (!ws || !hasBoundProject()) return { bound: false, name: '未绑定', title: '当前对话未绑定项目目录' };
  const name = ws.split('/').filter(Boolean).pop() || ws;
  return { bound: true, name, title: ws };
}

function settingsNavSummaryText(pane) {
  if (pane.startsWith('project_') && !hasBoundProject()) return '未绑定';
  if (pane === 'project_collab') return isProjectEnabled() ? orchestrationModeMeta(currentOrchestrationMode()).short : '原生透传';
  if (pane === 'project_members') {
    const n = DISPATCH_GROUP_IDS.reduce((sum, g) => sum + listPoolMembers(g, 'project').length, 0);
    const independent = currentProjectConfig()?.rosterSource === 'project' || currentProjectConfig()?.rosterCustomized;
    return `${n} 人 · ${independent ? '独立' : '跟随全局'}`;
  }
  if (pane === 'project_spec') {
    if (!isProjectSpecEnabled()) return '已停用';
    return actionableSpecProposal(currentSpecCuration()) ? '有提案待确认' : '已开启';
  }
  if (pane === 'project_storage') {
    const bytes = state.runtimeCache.data?.totalBytes;
    return typeof bytes === 'number' ? formatCacheBytes(bytes) : '运行缓存';
  }
  if (pane === 'global_defaults') return `默认：${orchestrationModeMeta(state.defaultOrchestrationMode).short}`;
  if (pane === 'global_members') {
    const n = MEMBER_GROUP_IDS.reduce((sum, g) => sum + listPoolMembers(g, 'global').length, 0);
    return `共 ${n} 人`;
  }
  if (pane === 'app_engines') return `${state.providers.length} 个引擎`;
  if (pane === 'app_runtime') return state.backgroundExternalWait ? '后台等待已开' : '后台等待已关';
  if (pane === 'app_appearance') return { auto: '跟随宿主', dark: '暗色', light: '亮色' }[state.themeMode] || '跟随宿主';
  if (pane === 'app_updates') {
    return state.systemUpdate?.hasUpdate && state.systemUpdate?.latestVersion ? `新版 v${String(state.systemUpdate.latestVersion).replace(/^v/, '')}` : `v${state.version || ''}`;
  }
  return '';
}

function renderSettingsSubnav() {
  const pane = normalizeSettingsPane(state.settingsPane) || 'project_collab';
  state.settingsPane = pane;
  const scope = settingsScopeOf(pane);
  state.settingsScope = scope;
  const bound = hasBoundProject();
  const info = projectNameInfo();

  const badge = document.getElementById('settings-scope-project-name');
  if (badge) {
    setText('settings-scope-project-name', info.bound ? info.name : '未绑定');
    badge.title = info.title;
  }
  document.querySelectorAll('#settings-subnav [data-settings-pane]').forEach((btn) => {
    const on = btn.dataset.settingsPane === pane;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.tabIndex = on ? 0 : -1;
  });
  for (const p of SETTINGS_PANES) {
    const el = document.getElementById(`settings-pane-${p}`);
    if (!el) continue;
    const hideForUnbound = p.startsWith('project_') && !bound;
    el.hidden = p !== pane || hideForUnbound;
  }
  for (const sumEl of document.querySelectorAll('[data-settings-summary]')) {
    const text = settingsNavSummaryText(sumEl.dataset.settingsSummary);
    if (sumEl.textContent !== text) sumEl.textContent = text;
  }
  const unboundCard = document.getElementById('project-unbound-state');
  if (unboundCard) unboundCard.hidden = !(pane.startsWith('project_') && !bound);
  const center = document.getElementById('settings-center');
  if (center) {
    center.classList.toggle('is-mobile-detail', Boolean(state.settingsMobileDetail));
    center.classList.toggle('is-roster-shortcut', Boolean(state.rosterReturnToCollab && state.rosterView === 'mode' && (pane === 'project_members' || pane === 'global_members')));
  }
  const mobileBack = document.getElementById('btn-settings-mobile-back');
  if (mobileBack) {
    const label = state.rosterReturnToCollab && state.rosterView !== 'mode' ? '‹ 返回协作' : '‹ 设置';
    if (mobileBack.textContent !== label) mobileBack.textContent = label;
  }

  const meta = SETTINGS_PANE_META[pane] || SETTINGS_PANE_META.project_collab;
  setText('settings-page-title', meta.title);
  let scopeText = meta.scopeText;
  if (pane.startsWith('project_')) {
    scopeText = info.bound ? `作用范围：仅当前项目 · ${info.name}（${shortenPath(currentProjectWorkspace())}）` : '作用范围：当前项目（未绑定目录）';
  } else if (pane === 'global_members') {
    const liveTotal = MEMBER_GROUP_IDS.reduce((sum, g) => sum + listPoolMembers(g, 'global').length, 0);
    const tplTotal = Number(state.globalTemplate?.counts?.total) || 0;
    const total = liveTotal || tplTotal;
    const rev = state.globalServerRevision >= 0 ? state.globalServerRevision : (Number(state.globalTemplate?.presetRevision) || 0);
    scopeText = `模板修订 r${rev} · 共 ${total} 人 · 供新项目首次继承，不影响已独立定制的项目`;
  }
  setText('settings-page-scope', scopeText);
  applySettingsSearchFilter();
  syncSavePillVisibility();
  syncGlobalSavePillVisibility();
}

function renderRolesV2ForScope(gridId, scope) {
  const grid = document.getElementById(gridId);
  if (!grid) return;
  if (scope === 'project') renderRosterSourceHead();
  else renderGlobalRosterTemplateSection();
  if (scope === 'project' && !hasBoundProject()) {
    setHtmlKeepingFocus(grid, '');
    return;
  }
  const view = ['overview', 'member', 'mode', 'draft'].includes(state.rosterView) ? state.rosterView : 'overview';
  const ctx = rosterCtx(scope);
  const mode = MODE_PROFILE_IDS.includes(state.rosterMode) ? state.rosterMode : 'complex';
  grid.dataset.rosterView = view;
  grid.dataset.scope = view === 'mode' ? mode : scope;
  let html = '';
  if (view === 'member') {
    const p = ctx.presets[state.rosterMemberKey];
    html = p ? renderRosterMemberEditorHtml(p, scope) : renderRosterOverviewHtml(scope);
  } else if (view === 'mode') {
    html = renderRosterModeEditorHtml(mode, scope);
  } else if (view === 'draft' && ctx.presets[MEMBER_DRAFT_KEY]) {
    html = renderRosterDraftHtml(ctx.presets[MEMBER_DRAFT_KEY], scope);
  } else {
    html = renderRosterOverviewHtml(scope);
  }
  setHtmlKeepingFocus(grid, html);
}

function rosterV2EngineName(providerId) {
  return state.providers.find((x) => x.id === providerId)?.name || String(providerId || '未选引擎');
}

function rosterV2PermissionLabel(p) {
  const label = presetOptions(p, 'permissionMode').find((o) => o.value === p.permissionMode)?.label || p.permissionMode || '默认';
  return String(label).replace(/\s*·\s*高危$/, '').replace(/\s*\([^)]*\)\s*$/, '');
}

function rosterV2ModesText(p, scope) {
  const modes = [];
  for (const m of MODE_PROFILE_IDS) {
    if (!MODE_PROFILE_GROUPS[m].includes(p.group)) continue;
    const entry = modeGroupProfile(m, p.group, scope);
    if (!(entry.enabledKeys || []).includes(p.key)) continue;
    if (m === 'complex' && !isModeStageEnabled(m, p.group, scope)) continue;
    modes.push(m === 'relay' ? '简单' : '复杂');
  }
  return modes.length ? modes.join('、') : '未加入分工';
}

function rosterV2ModeSummary(mode, scope) {
  const live = scope === 'project' && currentOrchestrationMode() === mode ? ' · 当前对话使用中' : '';
  if (mode === 'relay') {
    const n = modeEnabledMembers('relay', 'executor', scope).length;
    const pref = modeGroupProfile('relay', 'executor', scope).preferredKey;
    return `执行官 ${n} 名${pref ? ` · 首选 ${presetDisplayLabel(pref, scope)}` : ''}${live}`;
  }
  const advisor = modeEnabledMembers('complex', 'advisor', scope).length;
  const executor = modeEnabledMembers('complex', 'executor', scope).length;
  const reviewer = modeEnabledMembers('complex', 'reviewer', scope).length;
  const curator = modeEnabledMembers('complex', 'curator', scope).length;
  const offStages = ['advisor', 'reviewer'].filter((g) => !isModeStageEnabled('complex', g, scope)).length;
  return `军师 ${advisor} · 执行 ${executor} · 评审 ${reviewer} · 规范维护 ${curator}${offStages ? `（${offStages} 个阶段已停用）` : ''}${live}`;
}

function renderRosterOverviewHtml(scope) {
  const ctx = rosterCtx(scope);
  const members = DISPATCH_GROUP_IDS.flatMap((g) => listPoolMembers(g, scope));
  const rows = members.length ? members.map((p) => {
    const key = escapeHtml(p.key);
    const groupNoun = GROUP_NOUNS[p.group] || '成员';
    const engineModel = `${rosterV2EngineName(p.provider)} · ${formatModelDisplay(p.model) || shortenModelName(p.model) || '默认模型'}`;
    const meta = `${rosterV2PermissionLabel(p)} · ${rosterV2ModesText(p, scope)}`;
    const desc = String(p.description || '').trim();
    return `<button type="button" class="roster-member-row" data-roster-member="${key}" data-member-key="${key}" data-fk="${ctx.fkPrefix}roster:member:${key}" aria-label="${escapeHtml(`编辑成员 ${p.label || p.key}`)}">
        <span class="roster-row-info">
          <span class="roster-row-title-line"><span class="roster-m-name">${escapeHtml(p.label || p.key)}</span><span class="roster-m-group">${escapeHtml(groupNoun)}</span></span>
          <span class="roster-m-sub">${escapeHtml(engineModel)}</span>
          ${desc ? `<span class="roster-m-desc" title="${escapeHtml(desc)}">${escapeHtml(desc)}</span>` : ''}
        </span>
        <span class="roster-row-side"><span class="roster-m-meta">${escapeHtml(meta)}</span><span class="roster-row-chevron" aria-hidden="true">›</span></span>
      </button>`;
  }).join('') : '<p class="roster-empty">暂无成员，点击右上角「＋ 添加成员」创建。</p>';

  const curatorMembers = listPoolMembers('curator', scope);
  const curatorRows = curatorMembers.length
    ? curatorMembers.map((p) => renderRosterAssignmentRow(p, 'complex', ctx)).join('')
    : '<p class="roster-empty">暂未配置规范维护官，请先添加维护官。</p>';

  const modeEntries = MODE_PROFILE_IDS.map((m) => {
    const title = m === 'relay' ? '简单模式分工' : '复杂模式分工';
    return `<button type="button" class="roster-mode-entry" data-roster-mode-open="${m}" data-mode-scope="${m}" data-fk="${ctx.fkPrefix}roster:mode:${m}">
        <span class="roster-mode-entry-main"><span class="roster-mode-entry-title">${title}</span><span class="roster-mode-entry-sub">${escapeHtml(rosterV2ModeSummary(m, scope))}</span></span>
        <span class="roster-row-chevron" aria-hidden="true">›</span>
      </button>`;
  }).join('');

  return `<section class="roster-section" aria-label="成员列表">
      <div class="roster-section-head">
        <h3 class="roster-section-title">成员列表</h3>
        <button type="button" class="ghost-xs-btn is-accent" data-roster-add="1" data-fk="${ctx.fkPrefix}roster:add">＋ 添加成员</button>
      </div>
      <p class="roster-section-desc">成员参数在简单与复杂模式间共用，点击成员行修改引擎、模型或权限。</p>
      <div class="roster-list">${rows}</div>
    </section>
    <section class="roster-section" aria-label="模式分工">
      <div class="roster-section-head"><h3 class="roster-section-title">模式分工</h3></div>
      <p class="roster-section-desc">按模式分别设置参与成员、首选与军师 / 评审阶段开关。</p>
      <div class="roster-mode-entries">${modeEntries}</div>
    </section>
    <section class="roster-section roster-curator-section" aria-label="规范维护官">
      <div class="roster-curator-headline">
        <h3 class="roster-section-title">规范维护官（不属于任务派发阶段）</h3>
        <button type="button" class="ghost-xs-btn is-accent" data-pool-add="curator" data-fk="${ctx.fkPrefix}pool-add:curator">＋ 添加维护官</button>
      </div>
      <p class="roster-section-desc">勾选可用的维护官，★ 首选可选：设了优先派该成员，不设由主会话自主选人。维护官仅提交只读提案，写入须经确认。自动维护开关仅在「项目规范」页设置。<button type="button" class="link-action-btn" data-goto-project-pane="1" data-fk="${ctx.fkPrefix}roster:goto-spec">前往项目规范 ›</button></p>
      <div class="roster-list">${curatorRows}</div>
    </section>`;
}

function renderRosterSourceHead() {
  const cfg = currentProjectConfig();
  const info = projectNameInfo();
  const source = info.bound && (cfg?.rosterSource === 'project' || cfg?.rosterCustomized) ? 'project' : 'global_template';
  const badge = document.getElementById('project-roster-source-badge');
  if (badge) {
    setText('project-roster-source-badge', source === 'project' ? '项目独立阵容' : '跟随全局默认');
    badge.dataset.source = source;
    badge.title = source === 'project'
      ? `「${info.name}」已保存独立成员与分工，不再随全局修改变化`
      : `「${info.name}」当前跟随全局默认；本项目首次修改后，将自动保存为独立阵容`;
  }
  setText('project-roster-source-desc', source === 'project' ? '不再随全局修改变化' : '本项目首次修改后，将自动保存为独立阵容');
  const bar = document.getElementById('project-roster-source-bar');
  if (bar) bar.hidden = !info.bound || state.rosterView !== 'overview';
  const busy = state.rosterActionBusy;
  const syncBtn = document.getElementById('btn-sync-roster-to-global');
  if (syncBtn) {
    const armed = (state.pendingConfirms.get('roster:sync-global') || 0) > Date.now();
    syncBtn.hidden = !info.bound;
    syncBtn.disabled = Boolean(busy);
    syncBtn.classList.toggle('is-armed', armed);
    const label = busy === 'sync' ? '保存中…' : armed ? '确认设为全局默认？' : '将本项目设为全局默认';
    if (syncBtn.textContent !== label) syncBtn.textContent = label;
  }
  const resetRoster = document.getElementById('btn-reset-roster-to-global');
  if (resetRoster) {
    const armed = (state.pendingConfirms.get('roster:reset-global') || 0) > Date.now();
    resetRoster.hidden = !info.bound;
    resetRoster.disabled = Boolean(busy) || source !== 'project';
    resetRoster.classList.toggle('is-armed', armed);
    resetRoster.title = source !== 'project' ? '当前已跟随全局默认模板' : '丢弃本项目独立阵容，恢复跟随全局默认模板（需二次确认）';
    const label = busy === 'reset' ? '恢复中…' : armed ? '确认恢复跟随全局默认？' : '恢复跟随全局默认';
    if (resetRoster.textContent !== label) resetRoster.textContent = label;
  }
  const resetBtn = document.getElementById('btn-reset-presets');
  if (resetBtn) resetBtn.hidden = true;
}

async function runRosterTemplateAction(kind) {
  if (state.rosterActionBusy) return false;
  const workspace = currentProjectWorkspace();
  if (!workspace) {
    showToast('当前未绑定项目目录，无法同步 / 恢复项目阵容', 'info');
    return false;
  }
  const sync = kind === 'sync';
  const confirmKey = sync ? 'roster:sync-global' : 'roster:reset-global';
  const prompt = sync
    ? '再次点击确认：将本项目成员与分工设为全局默认（仅供之后新项目继承，不覆盖其他已独立定制的项目，不含项目规范开关与配额）'
    : '再次点击确认：丢弃本项目独立阵容，恢复跟随全局默认模板';
  if (!armOrConfirm(confirmKey, prompt)) {
    renderRosterSourceHead();
    return false;
  }
  state.rosterActionBusy = kind;
  renderRosterSourceHead();
  try {
    // 先把本项目待保存修改落盘，避免同步 / 恢复与在途草稿交错
    if (!(await ensurePresetsSaved()) || currentProjectWorkspace() !== workspace) return false;
    const res = await rpcCall('saveSettings', { action: sync ? 'syncProjectToGlobal' : 'resetProjectToGlobal', workspace, cwd: workspace });
    if (currentProjectWorkspace() === workspace) mergeRemotePresets(res || {});
    showToast(sync ? '已将本项目设为全局默认，之后的新项目将以此为初值' : '已恢复跟随全局默认模板', 'success');
    return true;
  } catch (err) {
    showToast(`${sync ? '设为全局默认' : '恢复跟随全局默认'}失败：${describeRpcError(err)}`, 'error');
    return false;
  } finally {
    state.rosterActionBusy = '';
    scheduleRender();
  }
}
export function handleSyncRosterToGlobal() {
  return runRosterTemplateAction('sync');
}
export function handleResetRosterToGlobal() {
  return runRosterTemplateAction('reset');
}

function renderRosterMemberEditorHtml(p, scope) {
  const ctx = rosterCtx(scope);
  const curator = p.group === 'curator';
  const notice = curator
    ? '规范维护官的引擎、模型与思考强度可在此调整；权限与目录恒为只读锁定。'
    : '此成员的参数由简单模式和复杂模式共用；修改引擎、模型或权限会同时影响两种模式';
  return `<div class="roster-subpage roster-member-editor" data-member-drawer="${escapeHtml(p.key)}">
      <div class="roster-subpage-top">
        <button type="button" class="roster-back-btn" data-roster-back="overview" data-fk="${ctx.fkPrefix}roster:back">‹ 返回成员与分工</button>
        <span class="roster-subpage-kind">${curator ? '规范维护官参数' : (GROUP_NOUNS[p.group] || '成员') + '参数'}</span>
      </div>
      <h3 class="roster-subpage-title">${escapeHtml(p.label || p.key)}</h3>
      <p class="roster-shared-notice" role="note">${escapeHtml(notice)}</p>
      ${renderMemberDrawerHtml(p, scope)}
    </div>`;
}

function renderRosterAssignmentRow(p, mode, ctx, checkedCount) {
  const gid = p.group;
  const group = groupMetaOf(gid);
  const scope = ctx.scope;
  const key = escapeHtml(p.key);
  const entry = modeGroupProfile(mode, gid, scope);
  const checked = (entry.enabledKeys || []).includes(p.key);
  const lastGuard = checked && gid === 'executor' && checkedCount <= 1;
  const isStar = group.starrable && checked && entry.preferredKey === p.key;
  const desc = String(p.description || '').trim();
  return `<div class="roster-mode-row${checked ? ' is-checked' : ''}" data-member-key="${key}">
      <button type="button" class="pool-check${checked ? ' is-on' : ''}" role="checkbox" aria-checked="${checked}" data-mode-member-check="${key}" data-mode-group="${gid}" data-mode="${mode}" data-fk="${ctx.fkPrefix}check:${mode}:${key}"${lastGuard ? ' aria-disabled="true"' : ''} aria-label="${escapeHtml((checked ? '取消勾选 ' : '勾选 ') + (p.label || p.key))}" title="${lastGuard ? '至少保留 1 名执行官' : checked ? '点击移出该模式分工' : '点击加入该模式分工'}"><span class="pool-check-box" aria-hidden="true"></span></button>
      <button type="button" class="roster-mode-member-main${gid === 'curator' ? ' roster-member-row roster-curator-row' : ''}" data-roster-member="${key}" data-fk="${ctx.fkPrefix}roster:member:${key}" title="编辑成员引擎与模型参数">
        <span class="roster-m-name">${escapeHtml(p.label || p.key)}</span>
        <span class="roster-m-sub">${escapeHtml(rosterV2EngineName(p.provider))} · ${escapeHtml(formatModelDisplay(p.model) || p.model || '')}</span>
        ${desc ? `<span class="roster-m-desc" title="${escapeHtml(desc)}">${escapeHtml(desc)}</span>` : ''}
      </button>
      ${group.starrable ? `<button type="button" class="roster-star-btn${isStar ? ' is-on' : ''}" data-mode-member-star="${key}" data-mode-group="${gid}" data-mode="${mode}" data-fk="${ctx.fkPrefix}star:${mode}:${key}" aria-pressed="${isStar}" aria-label="${escapeHtml((isStar ? '取消首选：' : '设为首选：') + (p.label || p.key))}" title="${checked ? (isStar ? '点击取消首选（不设首选由主会话自主选人）' : '点击设为首选 ★') : '请先勾选后再设首选'}">首选</button>` : ''}
    </div>`;
}

function renderRosterModeEditorHtml(mode, scope) {
  const ctx = rosterCtx(scope);
  const issues = modeProfileIssues(mode, scope);
  const groupIds = MODE_PROFILE_GROUPS[mode];
  const groupsHtml = groupIds.map((gid) => {
    const group = groupMetaOf(gid);
    const members = listPoolMembers(gid, scope);
    const checkedCount = modeEnabledMembers(mode, gid, scope).length;
    const isCurator = gid === 'curator';
    const stageable = mode === 'complex' && (gid === 'advisor' || gid === 'reviewer');
    const stageOn = stageable ? isModeStageEnabled(mode, gid, scope) : true;
    const specOn = scope === 'project' ? isProjectSpecEnabled() : true;
    const stageCtl = gid === 'executor'
      ? '<span class="roster-fixed-tag">常驻阶段 · 至少保留 1 名</span>'
      : isCurator
        ? scope === 'project'
          ? `<span class="roster-curator-ctl"><span class="roster-fixed-tag">${specOn ? '只读维护 · 规范已开' : '项目规范未开'}</span><button type="button" class="link-action-btn" data-goto-project-pane="1" data-fk="${ctx.fkPrefix}mode:goto-spec">规范设置 ›</button></span>`
          : '<span class="roster-fixed-tag">只读维护 · 按项目规范生效</span>'
        : stageable
          ? `<button type="button" class="set-switch pool-stage-switch${stageOn ? ' is-on' : ''}" role="switch" aria-checked="${stageOn}" data-mode-stage-toggle="${gid}" data-mode="${mode}" data-fk="${ctx.fkPrefix}stage:${gid}" aria-label="${escapeHtml(group.stageTitle + '开关')}" title="${stageOn ? '已开启，点击跳过该阶段（保留勾选）' : '已停用，点击开启该阶段'}"><span class="set-switch-track" aria-hidden="true"><span class="set-switch-thumb"></span></span></button>`
          : '';
    const issuesHtml = !stageable || stageOn
      ? issues.filter((i) => i.group === gid).map((i) => `<div class="pool-issue" role="alert" data-pool-issue="${escapeHtml(i.kind)}">${escapeHtml(i.message)}</div>`).join('')
      : '';
    const rows = members.length ? members.map((p) => renderRosterAssignmentRow(p, mode, ctx, checkedCount)).join('')
      : isCurator
        ? `<div class="roster-mode-empty-row"><p class="roster-empty">暂未配置规范维护官。</p><button type="button" class="ghost-xs-btn is-accent" data-pool-add="curator" data-fk="${ctx.fkPrefix}pool-add:curator">＋ 添加维护官</button></div>`
        : '<p class="roster-empty">本组暂无成员，返回「成员与分工」点击「＋ 添加成员」创建。</p>';
    return `<section class="roster-mode-group${stageable && !stageOn ? ' is-stage-off' : ''}" data-pool-group="${gid}" data-role-group="${gid}" aria-label="${escapeHtml(group.title)}">
        <div class="roster-mode-group-head">
          <div class="roster-mode-group-titles"><h4 class="roster-mode-group-title">${escapeHtml(group.title)}</h4><span class="roster-mode-group-count num">已勾选 ${checkedCount} / ${members.length}</span></div>
          ${stageCtl}
        </div>
        ${stageable && !stageOn ? `<p class="roster-stage-note">该阶段已停用，已保留勾选状态；开启后按上方勾选参与分工。</p>` : ''}
        ${isCurator && scope === 'project' && !specOn ? '<p class="roster-stage-note">本项目尚未开启规范维护，可先配置维护官阵容，开启「项目规范」后自动或按需生效。</p>' : ''}
        ${issuesHtml}
        <div class="roster-mode-list">${rows}</div>
      </section>`;
  }).join('');
  const relayHint = mode === 'relay'
    ? '<p class="roster-section-desc roster-relay-hint">简单模式仅调度「执行」阶段；如需配置军师、评审与规范维护，请切换到上方「复杂模式分工」。</p>'
    : '';
  const title = mode === 'relay' ? '简单模式分工' : '复杂模式分工';
  const backToCollab = Boolean(state.rosterReturnToCollab);
  const scopeNote = scope === 'global'
    ? '正在编辑全局默认模板。修改会自动保存，不切换当前对话模式。'
    : '仅对当前项目生效。勾选成员加入分工，修改会自动保存，不切换当前对话模式。';
  return `<div class="roster-subpage roster-mode-editor" data-mode-editor="${mode}">
      <div class="roster-subpage-top roster-mode-subpage-top">
        <button type="button" class="roster-back-btn" data-roster-back="${backToCollab ? 'collab' : 'overview'}" data-fk="${ctx.fkPrefix}roster:back">${backToCollab ? '‹ 返回协作' : '‹ 返回成员与分工'}</button>
        <button type="button" class="ghost-xs-btn roster-member-settings-link" data-roster-back="overview" data-fk="${ctx.fkPrefix}roster:members">成员参数设置 ›</button>
      </div>
      <div class="seg roster-mode-switch-seg" role="tablist" aria-label="模式分工切换">
        ${MODE_PROFILE_IDS.map((m) => `<button type="button" role="tab" aria-selected="${m === mode}" class="seg-btn roster-mode-switch-btn${m === mode ? ' active' : ''}" data-mode-editor-switch="${m}" data-fk="${ctx.fkPrefix}mode-tab:${m}">${m === 'relay' ? '简单模式分工' : '复杂模式分工'}</button>`).join('')}
      </div>
      ${backToCollab ? '' : `<h3 class="roster-subpage-title">${title}</h3>`}
      <p class="roster-section-desc">${escapeHtml(scopeNote)}</p>
      <p class="roster-section-desc roster-star-note">★ 首选可选：设了优先派该成员，不设由主会话自主选人</p>
      ${groupsHtml}
      ${relayHint}
    </div>`;
}

function renderMemberDrawerHtml(p, scope = 'project') {
  const ctx = rosterCtx(scope);
  const key = escapeHtml(p.key);
  const armed = (state.pendingConfirms.get(`${ctx.confirmPrefix}${p.key}`) || 0) > Date.now();
  const footer = `<button type="button" class="set-mini-btn is-danger${armed ? ' is-armed' : ''}" data-member-delete="${key}" data-fk="${ctx.fkPrefix}delete:${key}" aria-label="${escapeHtml(armed ? `确认删除成员「${p.label || p.key}」` : `删除成员「${p.label || p.key}」`)}">${armed ? '确认删除？' : '删除成员'}</button>`;
  return `<div class="pool-drawer roster-editor-card" id="${ctx.idPrefix}pool-drawer-${key}">
      <label class="pool-field pool-field--wide"><span class="pool-field-lbl">显示名称</span>
        <input type="text" class="text-input pool-label-input" data-member-label="${key}" data-fk="${ctx.fkPrefix}label:${key}" value="${escapeHtml(p.label || '')}" maxlength="40" autocomplete="off" spellcheck="false" />
      </label>
      <label class="pool-field pool-field--wide"><span class="pool-field-lbl">备注（主会话调度参考）</span>
        <input type="text" class="text-input" data-member-description="${key}" data-fk="${ctx.fkPrefix}desc:${key}" value="${escapeHtml(p.description || '')}" maxlength="200" placeholder="可选，填写专长或适用场景" autocomplete="off" />
      </label>
      ${presetFieldsGridHtml(p, scope)}
      <div class="pool-drawer-foot roster-editor-foot">
        <div class="roster-key-box roster-key-inline">标识：<code class="pool-key" title="成员标识创建后不可修改">${key}</code></div>
        ${footer}
      </div>
    </div>`;
}

function presetFieldsGridHtml(p, scope = 'project') {
  if (p.group === 'curator') return curatorFieldsGridHtml(p, scope);
  return `<div class="pool-drawer-grid roster-param-grid">
        <div class="pool-field"><span class="pool-field-lbl">${PRESET_FIELD_LABELS.provider}</span>${presetTrigger(p, p, 'provider', { scope })}</div>
        <div class="pool-field"><span class="pool-field-lbl">${PRESET_FIELD_LABELS.model}</span>${presetTrigger(p, p, 'model', { scope })}</div>
        <div class="pool-field"><span class="pool-field-lbl">${PRESET_FIELD_LABELS.effort}</span>${presetTrigger(p, p, 'effort', { scope })}</div>
        <div class="pool-field"><span class="pool-field-lbl">${PRESET_FIELD_LABELS.permissionMode}</span>${presetTrigger(p, p, 'permissionMode', { scope })}</div>
      </div>
      <div class="pool-field pool-field--row"><span class="pool-field-lbl">${PRESET_FIELD_LABELS.isolation}</span>${isolationSegHtml(p, p, scope)}</div>`;
}

export function curatorProviderOptions() {
  return state.providers.filter((x) => x && !isCuratorBlockedProvider(x.id)).map((x) => ({ value: x.id, label: x.name || x.id }));
}

function curatorFieldsGridHtml(p, scope = 'project') {
  const ctx = rosterCtx(scope);
  const key = escapeHtml(p.key);
  const provider = normalizeProviderId(p.provider);
  const opts = curatorProviderOptions();
  if (!opts.some((o) => o.value === provider)) opts.unshift({ value: provider, label: `${provider}（不可用于规范维护）` });
  const selectId = `${ctx.idPrefix}ps-${key}-provider`;
  const select = `<select class="compact-select ps-curator-provider" data-curator-provider="${key}" id="${selectId}" name="curator-provider" data-fk="${ctx.fkPrefix}ps:${key}:provider" aria-label="${escapeHtml(`${p.label || p.key} · ${PRESET_FIELD_LABELS.provider}`)}">${opts
    .map((o) => `<option value="${escapeHtml(o.value)}"${o.value === provider ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}</select>`;
  const perm = provider === 'antigravity'
    ? '只读沙盒 / Hook 门禁 (plan)'
    : (presetOptions(p, 'permissionMode').find((o) => o.value === p.permissionMode)?.label || p.permissionMode || '');
  return `<div class="pool-drawer-grid roster-param-grid">
        <div class="pool-field"><label class="pool-field-lbl" for="${selectId}">${PRESET_FIELD_LABELS.provider}</label>${select}</div>
        <div class="pool-field"><span class="pool-field-lbl">${PRESET_FIELD_LABELS.model}</span>${presetTrigger(p, p, 'model', { scope })}</div>
        <div class="pool-field"><span class="pool-field-lbl">${PRESET_FIELD_LABELS.effort}</span>${presetTrigger(p, p, 'effort', { scope })}</div>
        <div class="pool-field"><span class="pool-field-lbl">${PRESET_FIELD_LABELS.permissionMode}</span><span class="pool-locked-field" data-curator-locked="permissionMode" title="规范维护官恒为只读提案，权限跟随引擎自动锁定">只读锁定：${escapeHtml(String(perm).replace(/\s*·\s*高危$/, ''))}</span></div>
      </div>
      <div class="pool-field pool-field--row"><span class="pool-field-lbl">${PRESET_FIELD_LABELS.isolation}</span><span class="pool-locked-field" data-curator-locked="isolation" title="只读梳理不需要隔离 Worktree">共享目录（只读锁）</span></div>`;
}

function renderRosterDraftHtml(draft, scope = 'project') {
  const ctx = rosterCtx(scope);
  const curator = draft.group === 'curator';
  const groups = curator ? ['curator'] : DISPATCH_GROUP_IDS;
  const target = curator ? '规范维护组' : MODE_PROFILE_LABELS[draft.group === 'executor' ? ctx.getEditingMode() : 'complex'];
  const suggestedLabel = suggestedMemberDraftLabel(draft.group, draft.provider);
  return `<div class="roster-subpage pool-draft roster-draft-form" data-member-draft>
      <div class="roster-subpage-top">
        <button type="button" class="roster-back-btn" data-roster-back="overview" data-fk="${ctx.fkPrefix}roster:draft-back">‹ 返回成员与分工</button>
      </div>
      <h3 class="roster-subpage-title">添加成员</h3>
      <p class="roster-section-desc">保存后立即加入成员列表，并勾选进${target}。</p>
      <label class="pool-field pool-field--wide"><span class="pool-field-lbl">显示名称</span>
        <input type="text" id="${ctx.idPrefix}member-draft-label" class="text-input" data-member-draft-field="label" data-fk="${ctx.fkPrefix}draft:label" value="${escapeHtml(draft.label || '')}" maxlength="40" placeholder="${escapeHtml(suggestedLabel)}" autocomplete="off" />
      </label>
      <div class="pool-field pool-field--wide"><span class="pool-field-lbl">所属分组</span><div class="seg seg--group seg--wrap" role="radiogroup" aria-label="所属分组">${groups.map((id) => {
        const g = groupMetaOf(id);
        return `<button type="button" class="seg-btn" role="radio" aria-checked="${draft.group === id}" tabindex="${draft.group === id ? 0 : -1}" data-member-draft-group="${escapeHtml(id)}" data-fk="${ctx.fkPrefix}draft-group:${escapeHtml(id)}">${escapeHtml(g.title)}</button>`;
      }).join('')}</div></div>
      ${presetFieldsGridHtml(draft, scope)}
      <label class="pool-field pool-field--wide"><span class="pool-field-lbl">备注（主会话调度参考）</span>
        <input type="text" class="text-input" data-member-draft-field="description" value="${escapeHtml(draft.description || '')}" maxlength="200" placeholder="可选，填写专长或适用场景" autocomplete="off" />
      </label>
      <details class="roster-advanced-key"><summary>高级选项：自定义成员标识</summary>
        <label class="pool-field pool-field--wide"><span class="pool-field-lbl">成员标识（小写字母、数字、下划线或连字符）</span>
          <input type="text" id="${ctx.idPrefix}member-draft-key" class="text-input mono-area" data-member-draft-field="key" data-fk="${ctx.fkPrefix}draft:key" value="${escapeHtml(draft.draftKey || '')}" maxlength="64" placeholder="advisor_argon" autocomplete="off" spellcheck="false" />
        </label>
      </details>
      <p id="${ctx.idPrefix}member-draft-error" class="pool-draft-err" role="alert" hidden></p>
      <div class="pool-drawer-foot roster-editor-foot">
        <span></span>
        <div class="set-head-actions">
          <button type="button" class="ghost-xs-btn" data-member-draft-cancel data-fk="${ctx.fkPrefix}draft:cancel">取消</button>
          <button type="button" class="ghost-xs-btn is-accent" data-member-draft-save data-fk="${ctx.fkPrefix}draft:save">保存成员</button>
        </div>
      </div>
    </div>`;
}

function isolationSegHtml(slot, cfg, scope = 'project') {
  const ctx = rosterCtx(scope);
  const key = escapeHtml(slot.key);
  const current = cfg.isolation === 'worktree' ? 'worktree' : 'shared';
  const opts = [
    { value: 'shared', long: '共享目录', short: '共享', aria: '共享项目目录', tip: '共享项目目录（默认，常驻会话可续聊）' },
    { value: 'worktree', long: '独立 Worktree', short: 'WT', aria: '独立 Worktree', tip: '独立 Git Worktree 沙盒' },
  ];
  return `<div class="seg seg--iso" role="radiogroup" aria-label="${escapeHtml(`${cfg.label || roleTitle(slot.key)} · ${PRESET_FIELD_LABELS.isolation}`)}">${opts
    .map((o) => `<button type="button" class="seg-btn" role="radio" aria-checked="${current === o.value}" tabindex="${current === o.value ? 0 : -1}" aria-label="${o.aria}" title="${escapeHtml(o.tip)}" data-ps-seg="${key}" data-value="${o.value}" data-fk="${ctx.fkPrefix}seg:${key}:${o.value}"><span class="seg-long">${o.long}</span></button>`)
    .join('')}</div>`;
}

/* ----- 合并后的「引擎与模型」：左引擎列表（内置 + 已接入扩展 + 可接入模板库）/ 右详情 ----- */
function buildPresetUsageIndex() {
  const usage = new Map();
  const scope = hasBoundProject() ? 'project' : 'global';
  for (const group of MEMBER_GROUP_IDS) {
    for (const cfg of listPoolMembers(group, scope)) {
      const k = `${normalizeProviderId(cfg.provider)}\n${cfg.model}`;
      if (!usage.has(k)) usage.set(k, []);
      usage.get(k).push(cfg);
    }
  }
  return usage;
}

function collectEngineCatalogData() {
  const providersById = new Map(state.providers.map((p) => [String(p.id), p]));
  const builtin = state.providers.filter((p) => !p.isExtension).map((p) => ({
    kind: 'provider',
    id: String(p.id),
    name: p.name || p.id,
    provider: p,
    isExtension: false,
    enabled: true,
    installed: p.installed !== false,
    version: p.version || '',
    probedAt: Number(p.probedAt || 0),
    models: Array.isArray(p.models) ? p.models : [],
  }));

  const extSources = new Map();
  for (const tpl of state.extensionTemplates) {
    if (!tpl?.id) continue;
    extSources.set(String(tpl.id), { template: tpl, custom: null });
  }
  for (const cust of state.customProviders) {
    if (!cust?.id) continue;
    const prev = extSources.get(String(cust.id)) || { template: null, custom: null };
    prev.custom = cust;
    extSources.set(String(cust.id), prev);
  }

  const connectedExt = [];
  const library = [];
  for (const [id, pair] of extSources) {
    const { template, custom } = pair;
    const prov = providersById.get(id) || null;
    const enabled = custom ? custom.enabled !== false : Boolean(template?.enabled || prov);
    const detected = Boolean(template?.detected || custom?.detected || custom?.configured || prov);
    const customModels = Array.isArray(custom?.models) ? custom.models.map((m) => typeof m === 'string' ? { id: m, name: m } : m).filter(Boolean) : null;
    const modelsRaw = prov?.models ?? customModels ?? template?.models ?? template?.defaultModels ?? [];
    const item = {
      kind: enabled || detected ? 'extension' : 'library',
      id,
      name: prov?.name || custom?.name || custom?.displayName || template?.name || id,
      provider: prov,
      template,
      custom,
      isExtension: true,
      enabled,
      installed: prov ? prov.installed !== false : Boolean(template?.detected || custom?.command),
      version: prov?.version || custom?.version || '',
      probedAt: Number(prov?.probedAt || custom?.probedAt || template?.probedAt || 0),
      protocol: custom?.protocol || template?.protocol || prov?.protocol || 'acp',
      models: modelsRaw.filter((m) => m && m.enabled !== false),
      envPolicy: (custom?.envPolicy || prov?.envPolicy || template?.envPolicy) === 'minimal' ? 'minimal' : 'inherit',
      probeText: extensionProbeSummary({ ...(template || {}), ...(custom || {}), ...(prov || {}) }),
    };
    if (item.kind === 'library') library.push(item);
    else connectedExt.push(item);
  }
  for (const prov of state.providers) {
    if (!prov.isExtension || extSources.has(String(prov.id))) continue;
    connectedExt.push({
      kind: 'extension', id: String(prov.id), name: prov.name || prov.id, provider: prov, isExtension: true,
      enabled: true, installed: prov.installed !== false, version: prov.version || '', probedAt: Number(prov.probedAt || 0),
      protocol: prov.protocol || 'acp', models: prov.models || [],
      envPolicy: prov.envPolicy === 'minimal' ? 'minimal' : 'inherit',
    });
  }
  return { builtin, connectedExt, library };
}

function engineCatalogModelMatches(m, terms) {
  if (!terms.length) return true;
  const hay = [m.name, m.id, m.group].filter(Boolean).join(' ').toLowerCase();
  return terms.every((t) => hay.includes(t));
}

function engineCatalogItemMatches(item, terms) {
  if (!terms.length) return true;
  const headHay = [item.name, item.id, item.template?.description || ''].filter(Boolean).join(' ').toLowerCase();
  if (terms.every((t) => headHay.includes(t))) return true;
  return (item.models || []).some((m) => engineCatalogModelMatches(m, terms));
}

function renderEngineMasterItemHtml(item, selected) {
  const eid = escapeHtml(item.id);
  const kindText = item.kind === 'library' ? '模板' : item.isExtension ? (item.enabled ? '扩展 · 已启用' : '扩展 · 已停用') : '内置';
  const modelCount = item.kind === 'library' ? '' : ` · ${item.models.length} 款模型`;
  return `<button type="button" class="engine-master-item${selected ? ' is-selected' : ''}" role="listitem" data-engine-select="${eid}" data-fk="engine:sel:${eid}" aria-pressed="${selected}">
      <span class="engine-master-main">
        <span class="engine-master-name">${escapeHtml(item.name)}</span>
        <span class="engine-master-sub">${escapeHtml(kindText)}${escapeHtml(modelCount)}</span>
      </span>
      <span class="roster-row-chevron" aria-hidden="true">›</span>
    </button>`;
}

function renderEngineModelRowHtml(p, m, usage, defModelId) {
  const ctx = formatCtx(m.contextWindow);
  const efforts = Array.isArray(m.efforts) ? m.efforts : [];
  const effHtml = efforts.map((e) => (e === m.defaultEffort ? `<b>${escapeHtml(e)}</b>` : escapeHtml(e))).join(' · ');
  const users = usage.get(`${p.id}\n${m.id}`) || [];
  const usedHtml = users.length
    ? `<div class="cat-model-used"><span class="cat-used-lbl">正在使用：</span>${users
        .map((cfg) => `<button type="button" class="cat-used" data-goto-role="${escapeHtml(cfg.key)}" title="点击前往成员参数">${escapeHtml(cfg.label || cfg.key)}</button>`)
        .join('')}</div>`
    : '';
  return `<div class="engine-model-item" data-model-id="${escapeHtml(m.id)}">
      <div class="cat-model-top">
        <span class="cat-model-name">${escapeHtml(m.name || m.id)}</span>
        ${m.id === defModelId ? '<span class="cat-tag is-default">默认</span>' : ''}
        ${ctx ? `<span class="cat-tag num" title="上下文长度">${escapeHtml(ctx)}</span>` : ''}
        ${effHtml ? `<span class="cat-efforts" title="思考档位（加粗为默认）">${effHtml}</span>` : ''}
      </div>
      <div class="cat-model-bottom">
        <code class="cat-model-id" title="${escapeHtml(m.id)}">${escapeHtml(m.id)}</code>
        <button type="button" class="cat-copy-btn" data-copy-model="${escapeHtml(m.id)}" aria-label="${escapeHtml(`复制模型 ID ${m.id}`)}">复制 ID</button>
      </div>
      ${usedHtml}
    </div>`;
}

function renderEngineDetailHtml(item, terms) {
  if (!item) return '<div class="settings-empty-state">没有匹配的引擎，试试其他关键词或点击「扫描本机引擎」。</div>';
  const eid = escapeHtml(item.id);
  const p = item.provider;
  const defModelId = p ? (p.configDefaultModel || p.models.find((m) => m.isDefault)?.id || '') : '';
  const defModel = item.models.find((m) => m.id === defModelId) || item.models.find((m) => m.isDefault) || item.models[0];
  const engineHit = terms.length && terms.every((t) => `${item.name} ${item.id}`.toLowerCase().includes(t));
  const models = item.kind === 'library' ? [] : (terms.length && !engineHit ? item.models.filter((m) => engineCatalogModelMatches(m, terms)) : item.models);
  const versionText = item.version ? `v${String(item.version).replace(/^v/, '')}` : '未标注';
  const probedText = item.probedAt > 0 ? formatTimeShort(item.probedAt) : '尚未探测';
  const hint = dshProfileHint(item.id);
  const sourceText = item.kind === 'library' ? '可接入模板（尚未接入）' : item.isExtension ? '已接入扩展' : '内置引擎';

  let controls = '';
  if (item.isExtension) {
    const envText = item.envPolicy === 'minimal' ? '极简隔离' : '继承系统';
    const envDesc = item.envPolicy === 'minimal' ? '仅透传基础环境变量与本平台所需密钥' : '透传当前终端全部环境变量';
    const envBtn = item.kind !== 'library'
      ? `<button type="button" class="ghost-xs-btn ext-env-pill${item.envPolicy === 'minimal' ? ' is-minimal' : ''}" data-ext-env-policy="${eid}" data-fk="ext-env:${eid}" title="${escapeHtml(`当前：${envDesc} · 点击切换`)}">${envText}</button>`
      : `<span class="set-desc">${envText}（接入后可切换）</span>`;
    let actionBtns = '';
    if (item.kind === 'library') {
      actionBtns = `<button type="button" class="ghost-xs-btn is-accent" data-ext-enable="${eid}" data-fk="ext-on:${eid}">启用</button>
        <button type="button" class="ghost-xs-btn" data-ext-edit="${eid}" data-fk="ext-edit:${eid}">配置接入</button>`;
    } else {
      const toggleBtn = item.enabled
        ? `<button type="button" class="ghost-xs-btn" data-ext-disable="${eid}" data-fk="ext-off:${eid}">停用</button>`
        : `<button type="button" class="ghost-xs-btn is-accent" data-ext-enable="${eid}" data-fk="ext-on:${eid}">启用</button>`;
      const removeArmed = (state.pendingConfirms.get(`ext-remove:${item.id}`) || 0) > Date.now();
      actionBtns = `${toggleBtn}<button type="button" class="ghost-xs-btn" data-ext-edit="${eid}" data-fk="ext-edit:${eid}">配置</button>`;
      if (item.custom) actionBtns += `<button type="button" class="ghost-xs-btn danger-txt${removeArmed ? ' is-armed' : ''}" data-ext-remove="${eid}" data-fk="ext-remove:${eid}">${removeArmed ? '确认移除？' : '移除'}</button>`;
    }
    controls = `<section class="engine-detail-block" aria-label="扩展设置">
        <div class="set-row engine-kv-row">
          <div class="set-row-main"><div class="set-row-title">子进程环境变量策略</div><p class="set-row-desc">${escapeHtml(envDesc)}</p></div>
          ${envBtn}
        </div>
        <div class="set-fold-actions engine-action-row">${actionBtns}</div>
      </section>`;
  }

  const usage = buildPresetUsageIndex();
  const modelsHtml = item.kind === 'library'
    ? `<div class="engine-detail-block"><p class="set-row-desc">接入后将自动握手探测可用模型。模板说明：${escapeHtml(item.template?.description || '配置命令路径后即可启用')}</p></div>`
    : `<section class="engine-detail-block" aria-label="可用模型">
        <div class="engine-models-head"><h4 class="roster-section-title">可用模型（${models.length}）</h4></div>
        ${models.length ? `<div class="engine-model-list">${models.map((m) => renderEngineModelRowHtml({ id: item.id }, m, usage, defModelId)).join('')}</div>` : '<p class="set-desc">暂无匹配模型，可点击「重新探测模型」拉取最新列表。</p>'}
      </section>`;

  return `<div class="engine-detail-card" data-engine-detail="${eid}">
      <div class="engine-detail-head">
        <div>
          <h3 class="engine-detail-title">${escapeHtml(item.name)}</h3>
          <p class="set-desc">${escapeHtml(sourceText)}${item.protocol ? ` · ${escapeHtml(String(item.protocol).toUpperCase())}` : ''}${!item.installed ? ' · 未检测到本机程序' : ''}</p>
        </div>
      </div>
      <dl class="engine-kv-grid">
        <dt>版本</dt><dd class="num">${escapeHtml(versionText)}</dd>
        <dt>最近探测</dt><dd>${escapeHtml(probedText)}</dd>
        <dt>默认模型</dt><dd>${escapeHtml(defModel ? (defModel.name || defModel.id) : '未设置')}</dd>
      </dl>
      ${hint ? `<p class="engine-hint" role="note">${escapeHtml(hint)}</p>` : ''}
      ${controls}
      ${modelsHtml}
    </div>`;
}

function renderEnginesMasterDetail() {
  const { builtin, connectedExt, library } = collectEngineCatalogData();
  const terms = String(state.catalogQuery || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searchInput = document.getElementById('catalog-search-input');
  if (searchInput && document.activeElement !== searchInput && searchInput.value !== state.catalogQuery) searchInput.value = state.catalogQuery;

  const fBuiltin = builtin.filter((item) => engineCatalogItemMatches(item, terms));
  const fExt = connectedExt.filter((item) => engineCatalogItemMatches(item, terms));
  const fLib = library.filter((item) => engineCatalogItemMatches(item, terms));
  const allVisible = [...fBuiltin, ...fExt, ...fLib];
  if (!allVisible.some((item) => item.id === state.enginesSelectedId)) {
    state.enginesSelectedId = allVisible[0]?.id || '';
  }
  const selected = allVisible.find((item) => item.id === state.enginesSelectedId) || null;

  const totalModels = state.providers.reduce((sum, p) => sum + (p.models?.length || 0), 0);
  setText('catalog-sync-subtitle', `${state.providers.length} 个可用引擎 · ${totalModels} 款模型`);

  const listEl = document.getElementById('engines-list');
  if (listEl) {
    const parts = [];
    if (fBuiltin.length) {
      parts.push('<div class="engines-list-group-label">内置引擎</div>', ...fBuiltin.map((item) => renderEngineMasterItemHtml(item, item.id === state.enginesSelectedId)));
    }
    if (fExt.length) {
      parts.push('<div class="engines-list-group-label">已接入扩展</div>', ...fExt.map((item) => renderEngineMasterItemHtml(item, item.id === state.enginesSelectedId)));
    }
    setHtmlKeepingFocus(listEl, parts.join(''));
  }
  const libBox = document.querySelector('.engines-lib');
  const libCount = document.getElementById('engines-lib-count');
  if (libCount) libCount.textContent = fLib.length ? `（${fLib.length}）` : '';
  if (libBox) libBox.hidden = fLib.length === 0;
  const libList = document.getElementById('engines-lib-list');
  if (libList) setHtmlKeepingFocus(libList, fLib.map((item) => renderEngineMasterItemHtml(item, item.id === state.enginesSelectedId)).join(''));

  const detailEl = document.getElementById('engines-detail');
  if (detailEl) setHtmlKeepingFocus(detailEl, renderEngineDetailHtml(selected, terms));
  applyExtLibState();

  const empty = document.getElementById('catalog-empty-hint');
  if (empty) {
    const none = allVisible.length === 0;
    empty.hidden = !none;
    if (none) setText('catalog-empty-hint', terms.length ? `没有匹配「${state.catalogQuery}」的引擎或模型` : '暂未发现可用引擎');
  }
}

export function applyCatalogFilter() {
  renderEnginesMasterDetail();
}

export function toggleCatalogProvider(id) {
  if (!id) return;
  state.enginesSelectedId = String(id);
  renderEnginesMasterDetail();
}

export async function copyText(text, trigger) {
  const ok = await copyPlainText(text);
  trigger?.focus({ preventScroll: true });
  showToast(ok ? `已复制 ${text}` : '复制失败，请手动选择模型 ID', ok ? 'success' : 'error');
}

export async function setExtensionEnabledState(extId, enabled) {
  const id = String(extId || '').trim();
  if (!id) return false;
  const custom = state.customProviders.find((c) => c.id === id);
  if (!custom) return enabled ? quickEnableTemplateProvider(id) : false;
  try {
    const saved = await rpcCall('saveExtensionProvider', { id, enabled });
    await applyExtensionSave(saved);
    showToast(`已${enabled ? '启用' : '停用'}扩展「${custom.name || id}」`, 'success');
    return true;
  } catch (err) {
    showToast(describeRpcError(err), 'error');
    return false;
  }
}

export function confirmRemoveExtension(extId) {
  const id = String(extId || '').trim();
  if (!id) return false;
  if (!armOrConfirm(`ext-remove:${id}`, `再次点击确认移除扩展「${id}」及其本地保存配置？`)) {
    scheduleRender();
    return false;
  }
  void removeOrDisableExtension(id);
  return true;
}

/* ----- 【项目配置】子页 2：项目规范（Spec）与专职维护官 ----- */
function renderProjectPane() {
  ensureProjectSpecsLoaded();
  if (!state.projectSpecs.loading) ensureSpecCurationStatus();
  renderProjectSpecsSection();
}

function renderProjectCollabPane() {
  renderProjectEnabledRow();
  renderConvDispatchRow();
  renderProjectExternalSessionSection();
  const ws = currentProjectWorkspace();
  setText('project-collab-path', ws || '未绑定项目目录');
  const copyBtn = document.getElementById('btn-copy-project-path');
  if (copyBtn) copyBtn.disabled = !ws;
}

/* ----- 【项目配置】子页 3：当前对话编排派发 + 运行缓存安全清理 ----- */
function renderProjectEnabledRow() {
  const projWorkspace = currentProjectWorkspace();
  const projBound = Boolean(projWorkspace);
  const projSaving = state.projectEnabledSaving;
  const shownProjOn = typeof projSaving === 'boolean' ? projSaving : projBound && isProjectEnabled();
  const projBadge = document.getElementById('project-enabled-badge');
  if (projBadge) {
    projBadge.textContent = !projBound ? '未绑定项目' : shownProjOn ? '已接管 · 生效中' : '未启用 · 原生透传';
    projBadge.className = `set-source-badge ${!projBound ? 'is-unbound' : shownProjOn ? 'is-project' : 'is-template'}`;
  }
  const projSwitch = document.getElementById('btn-project-enabled');
  if (projSwitch) {
    projSwitch.setAttribute('aria-checked', String(shownProjOn));
    projSwitch.classList.toggle('is-on', shownProjOn);
    projSwitch.disabled = !projBound || typeof projSaving === 'boolean';
    projSwitch.setAttribute('aria-busy', String(typeof projSaving === 'boolean'));
    projSwitch.title = !projBound
      ? '未绑定项目目录'
      : shownProjOn
        ? '已在本项目启用 AgentTower 接管（点击停用并恢复纯原生透传）'
        : '本项目当前处于纯原生透传（点击开启 AgentTower 接管）';
  }
}

export async function toggleProjectEnabled() {
  const ws = currentProjectWorkspace();
  if (!ws || state.conversationUnbound || typeof state.projectEnabledSaving === 'boolean') return false;
  const next = !isProjectEnabled();
  const epoch = state.conversationEpoch;
  state.projectEnabledSaving = next;
  renderProjectEnabledRow();
  try {
    const res = await rpcCall('saveSettings', { scope: 'project', workspace: ws, projectEnabled: next });
    if (epoch !== state.conversationEpoch || ws !== currentProjectWorkspace()) return false;
    if (res?.projectConfig) {
      state.projectConfig = normalizeProjectConfig(res.projectConfig);
    } else {
      const curCfg = currentProjectConfig() || normalizeProjectConfig({ workspace: ws, rosterSource: 'global_template', rosterRevision: 0 });
      if (curCfg) state.projectConfig = { ...curCfg, enabled: next, enabledCustomized: true };
    }
    applyConversationPolicyPayload({ projectEnabled: res?.projectConfig?.enabled ?? next });
    showToast(
      next ? '已在本项目启用 AgentTower 接管' : '已停用本项目接管，恢复纯原生透传模式',
      'success'
    );
    return true;
  } catch (err) {
    showToast(describeRpcError(err), 'error');
    return false;
  } finally {
    state.projectEnabledSaving = null;
    renderProjectCollabPane();
    scheduleRender();
  }
}

function renderConvDispatchRow() {
  const projEnabled = isProjectEnabled();
  const dispEnabled = isConversationDispatchEnabled();
  const modeMeta = orchestrationModeMeta(currentOrchestrationMode());
  const convBadge = document.getElementById('settings-conv-dispatch-badge');
  if (convBadge) {
    const convPassthrough = projEnabled && modeMeta.id === 'passthrough';
    convBadge.className = `set-source-badge ${!projEnabled || convPassthrough ? '' : dispEnabled ? 'is-project' : 'is-template'}`;
    setText('settings-conv-dispatch-badge', !projEnabled ? '未接管 · 原生透传' : convPassthrough ? '原生透传' : dispEnabled ? `${modeMeta.short}模式 · 派发中` : '已暂停派发');
  }
  setText(
    'settings-conv-dispatch-desc',
    !projEnabled ? '本项目未启用 AgentTower，宿主原生子 Agent 正常使用' : dispEnabled ? '开启时可派发子 Agent；点击可暂停当前对话派发' : '当前对话已暂停子 Agent 派发，点击可恢复'
  );
  const convSwitch = document.getElementById('btn-settings-toggle-dispatch');
  if (convSwitch) {
    convSwitch.setAttribute('aria-checked', String(projEnabled && dispEnabled));
    convSwitch.classList.toggle('is-on', projEnabled && dispEnabled);
    convSwitch.disabled = !projEnabled;
    convSwitch.title = !projEnabled
      ? '请先开启「在此项目中启用 AgentTower」'
      : dispEnabled ? '点击暂停当前对话的子 Agent 派发' : `点击恢复派发（切为「${orchestrationModeMeta(state.lastNonDirectMode).name}」）`;
  }
}

function renderStoragePane() {
  ensureRuntimeCacheLoaded();
  renderRuntimeCacheSection();
}

function renderDefaultRulesPane() {
  const shownDefault = normalizeModeId(state.defaultDispatchSaving ?? state.defaultOrchestrationMode);
  const defSelect = document.getElementById('sel-default-dispatch-mode');
  if (defSelect) {
    defSelect.value = ORCHESTRATION_MODE_META.some((m) => m.id === shownDefault) ? shownDefault : 'direct';
  }
  document.querySelectorAll('#default-dispatch-seg [data-default-mode]').forEach((btn) => {
    const on = btn.dataset.defaultMode === shownDefault;
    btn.setAttribute('aria-checked', String(on));
    btn.tabIndex = on ? 0 : -1;
  });
  renderDefaultProjectSwitch();
  renderDefaultSpecSwitch();
  renderDefaultExternalSessionSwitch();
  renderPluginSpecTemplateSection();
}

export function renderDefaultExternalSessionSwitch() {
  const sw = document.getElementById('btn-default-external-session-visible');
  if (!sw) return;
  const saving = state.defaultExternalSessionSaving;
  const on = typeof saving === 'boolean' ? saving : state.defaultExternalSessionVisible === true;
  sw.setAttribute('aria-checked', String(on));
  sw.classList.toggle('is-on', on);
  sw.disabled = typeof saving === 'boolean';
  sw.setAttribute('aria-busy', String(typeof saving === 'boolean'));
  sw.title = on ? '默认在外部客户端保留会话（点击关闭）' : '默认隐藏外部会话（点击开启）';
}

export function renderBackgroundExternalWaitSwitch() {
  const sw = document.getElementById('btn-background-external-wait');
  if (!sw) return;
  const saving = state.backgroundExternalWaitSaving;
  const on = typeof saving === 'boolean' ? saving : state.backgroundExternalWait === true;
  sw.setAttribute('aria-checked', String(on));
  sw.classList.toggle('is-on', on);
  sw.disabled = typeof saving === 'boolean';
  sw.setAttribute('aria-busy', String(typeof saving === 'boolean'));
  sw.title = on ? '在后台等待外部子任务已开启（点击关闭）' : '在后台等待外部子任务已关闭（点击开启）';
}

export function renderProjectExternalSessionSection() {
  const cfg = currentProjectConfig();
  const bound = Boolean(currentProjectWorkspace());
  const mode = ['inherit', 'hidden', 'visible'].includes(cfg?.externalSessionMode) ? cfg.externalSessionMode : 'inherit';
  const visible = mode === 'inherit' ? state.defaultExternalSessionVisible === true : mode === 'visible';
  const customized = mode !== 'inherit';
  const badge = document.getElementById('project-external-session-badge');
  if (badge) {
    badge.textContent = !bound ? '未绑定项目' : `生效：${visible ? '保留可见' : '已隐藏'} · 来源：${customized ? '本项目' : '跟随全局'}`;
    badge.className = `set-source-badge ${!bound ? 'is-unbound' : customized ? 'is-project' : 'is-template'}`;
  }
  document.querySelectorAll('#project-external-session-seg [data-ext-session-mode]').forEach((btn) => {
    const on = btn.dataset.extSessionMode === mode;
    btn.setAttribute('aria-checked', String(on));
    btn.tabIndex = on ? 0 : -1;
    btn.disabled = !bound || Boolean(state.projectExternalSessionSaving);
  });
}

function formatUpdateBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${Math.round(value)} B`;
}

function describeInstallOrigin(update) {
  const origin = update?.installOrigin || 'unknown';
  if (origin === 'dev') return '开发仓挂载（仅提示；请通过命令行执行发布热切，面板不自动覆盖）';
  if (origin === 'git-clone') return update?.autoUpdateSupported ? 'Git 克隆挂载（支持在线热更新）' : 'Git 克隆挂载（仅提示）';
  if (origin === 'zip') return update?.autoUpdateSupported ? '标准安装包挂载（支持在线热更新）' : '标准挂载（仅提示）';
  return '安装形态未知（仅提示）';
}

function describeUpdateLastResult(lastResult) {
  const status = String(lastResult?.status || '');
  if (!status) return '';
  const fromVer = String(lastResult?.fromVersion || '').replace(/^v/, '');
  const toVer = String(lastResult?.toVersion || '').replace(/^v/, '');
  const msg = String(lastResult?.message || '').trim();
  const suffix = msg ? `：${msg}` : '';
  if (status === 'auto_rolled_back') {
    const target = toVer ? ` v${toVer}` : (fromVer ? ` v${fromVer}` : '上一稳定版本');
    return `新版本启动探活失败，已自动回滚至${target}${suffix}`;
  }
  if (status === 'applied') return `已热更新至${toVer ? ` v${toVer}` : '最新版本'}${suffix}`;
  if (status === 'rolled_back') return `已回滚至${toVer ? ` v${toVer}` : '上一版本'}${suffix}`;
  if (status === 'cancelled') return `已取消本次热更新${suffix}`;
  return msg || `更新结果：${status}`;
}

export function renderSystemUpdateSection() {
  const update = state.systemUpdate;
  const st = String(update?.state || 'idle');
  const inTransition = isSystemUpdateTransitionState(st);
  const progress = update?.progress || {};
  const rollback = update?.rollback || {};
  const lastResult = update?.lastResult || {};
  const latestVer = String(update?.latestVersion || '').replace(/^v/, '');
  const hasPercent = typeof progress.percent === 'number' && Number.isFinite(progress.percent);
  const clampedPercent = hasPercent ? Math.max(0, Math.min(100, progress.percent)) : null;

  setText('system-update-current-version', `v${String(update?.currentVersion || state.version || '未知').replace(/^v/, '')}`);
  setText('system-update-install-origin', describeInstallOrigin(update));

  const busy = state.systemUpdateCancelPending ? 'cancelCutover' : state.systemUpdateBusy;
  const progressMsg = String(progress.message || '').trim();
  const status = busy === 'check' || st === 'checking' ? '正在检测新版本…'
    : st === 'downloading' ? (progressMsg || (hasPercent ? `正在下载新版本（${Math.round(clampedPercent)}%）…` : '正在下载新版本…'))
    : st === 'verifying' ? (progressMsg || '正在校验安装包完整性与沙盒预检…')
    : st === 'quiescing' ? (progressMsg || '正在等待在途任务自然排空…')
    : st === 'applying' ? (progressMsg || '正在切换并验证新版本守护进程…')
    : st === 'rolling_back' ? (progressMsg || '正在回滚至上一稳定版本…')
    : st === 'unavailable' ? `暂时无法检测${update?.error ? `：${update.error}` : ''}`
    : update?.hasUpdate ? (update.installOrigin === 'dev' ? `发现新版 v${latestVer}（开发仓请使用命令行发布热切）` : `发现新版 v${latestVer}`)
    : st === 'up_to_date' ? '当前已是最新版'
    : '尚未检测更新';
  setText('system-update-status-text', status);

  const progressWrap = document.getElementById('system-update-progress-wrap');
  const progressEl = document.getElementById('system-update-progress');
  const progressMeta = document.getElementById('system-update-progress-meta');
  if (progressWrap) progressWrap.hidden = !inTransition;
  if (progressEl) {
    if (inTransition && hasPercent) {
      progressEl.value = clampedPercent;
      progressEl.setAttribute('value', String(clampedPercent));
    } else {
      progressEl.removeAttribute('value');
    }
  }
  if (progressMeta) {
    const parts = [];
    if (hasPercent) parts.push(`${Math.round(clampedPercent)}%`);
    if (progress.totalBytes > 0) {
      parts.push(`${formatUpdateBytes(progress.downloadedBytes)} / ${formatUpdateBytes(progress.totalBytes)}`);
    } else if (progress.downloadedBytes > 0) {
      parts.push(`已下载 ${formatUpdateBytes(progress.downloadedBytes)}`);
    }
    const metaText = inTransition ? parts.join(' · ') : '';
    if (progressMeta.textContent !== metaText) progressMeta.textContent = metaText;
    progressMeta.hidden = !metaText;
  }

  const resultEl = document.getElementById('system-update-result');
  if (resultEl) {
    const resultStatus = !inTransition ? String(lastResult.status || '') : '';
    const resultText = resultStatus ? describeUpdateLastResult(lastResult) : '';
    if (resultText) {
      resultEl.dataset.status = resultStatus;
      resultEl.setAttribute('role', resultStatus === 'auto_rolled_back' || resultStatus === 'failed' ? 'alert' : 'status');
      if (resultEl.textContent !== resultText) resultEl.textContent = resultText;
      resultEl.hidden = false;
    } else {
      resultEl.dataset.status = '';
      resultEl.setAttribute('role', 'status');
      if (resultEl.textContent !== '') resultEl.textContent = '';
      resultEl.hidden = true;
    }
  }

  const auto = document.getElementById('btn-auto-check-updates');
  if (auto) {
    const saving = state.autoCheckUpdatesSaving;
    const on = typeof saving === 'boolean' ? saving : state.autoCheckUpdates !== false;
    auto.setAttribute('aria-checked', String(on));
    auto.classList.toggle('is-on', on);
    auto.disabled = typeof saving === 'boolean';
    auto.setAttribute('aria-busy', String(typeof saving === 'boolean'));
  }
  const check = document.getElementById('btn-check-updates-now');
  if (check) {
    check.disabled = Boolean(busy) || inTransition;
    check.textContent = busy === 'check' ? '检查中…' : '立即检查';
  }
  const applyBtn = document.getElementById('btn-apply-system-update');
  if (applyBtn) {
    const showApply = update?.hasUpdate === true && update?.autoUpdateSupported === true && update?.installOrigin !== 'dev' && !inTransition;
    const armed = (state.pendingConfirms.get('system-update-apply') || 0) > Date.now();
    applyBtn.hidden = !showApply;
    applyBtn.disabled = Boolean(busy) || inTransition;
    applyBtn.classList.toggle('is-armed', armed);
    const label = busy === 'apply' ? '启动更新中…' : armed ? '确认下载并热更新？' : '下载并热更新';
    if (applyBtn.textContent !== label) applyBtn.textContent = label;
  }
  const cancelBtn = document.getElementById('btn-cancel-system-update');
  if (cancelBtn) {
    cancelBtn.hidden = update?.cancellable !== true;
    cancelBtn.disabled = busy === 'cancelCutover';
    const label = busy === 'cancelCutover' ? '取消中…' : '取消更新';
    if (cancelBtn.textContent !== label) cancelBtn.textContent = label;
  }
  const rollbackBtn = document.getElementById('btn-rollback-system-update');
  if (rollbackBtn) {
    const rbVer = String(rollback.version || '').replace(/^v/, '');
    const showRollback = rollback.available === true && Boolean(rbVer) && rollback.rollbackSafe !== false && !inTransition;
    const armed = (state.pendingConfirms.get('system-update-rollback') || 0) > Date.now();
    rollbackBtn.hidden = !showRollback;
    rollbackBtn.disabled = Boolean(busy) || inTransition;
    rollbackBtn.classList.toggle('is-armed', armed);
    const label = busy === 'rollback' ? '回滚中…' : armed ? `确认回滚至 v${rbVer}？` : `回滚至上一版（v${rbVer}）`;
    if (rollbackBtn.textContent !== label) rollbackBtn.textContent = label;
  }
  const link = document.getElementById('link-system-update-release');
  if (link) {
    link.hidden = !update?.hasUpdate || !update.releaseUrl;
    if (update?.releaseUrl) link.href = update.releaseUrl;
    else link.removeAttribute('href');
  }
  const dismiss = document.getElementById('btn-dismiss-update');
  if (dismiss) {
    dismiss.hidden = !update?.hasUpdate || !update.latestVersion || inTransition;
    dismiss.disabled = Boolean(busy) || inTransition;
  }
  const notes = document.getElementById('system-update-notes');
  if (notes) {
    const text = update?.hasUpdate ? String(update.releaseNotes || '') : '';
    if (notes.textContent !== text) notes.textContent = text;
    notes.hidden = !text;
  }
}

/** 全局「新项目默认启用 AgentTower 接管」开关：只改属性与类名，不覆盖轨道节点。 */
function renderDefaultProjectSwitch() {
  const sw = document.getElementById('btn-default-project-enabled');
  if (!sw) return;
  const saving = state.defaultProjectSaving;
  const on = typeof saving === 'boolean' ? saving : state.defaultProjectEnabled === true;
  sw.setAttribute('aria-checked', String(on));
  sw.classList.toggle('is-on', on);
  sw.disabled = typeof saving === 'boolean';
  sw.setAttribute('aria-busy', String(typeof saving === 'boolean'));
  sw.title = on ? '新项目默认启用 AgentTower 接管（点击关闭）' : '新项目默认纯原生透传（点击开启）';
}

export async function toggleDefaultProjectEnabled() {
  if (typeof state.defaultProjectSaving === 'boolean') return false;
  const next = !(state.defaultProjectEnabled === true);
  const statusEl = document.getElementById('default-project-save-status');
  state.defaultProjectSaving = next;
  if (statusEl) statusEl.textContent = '保存中…';
  renderDefaultProjectSwitch();
  try {
    const res = await rpcCall('saveSettings', { scope: 'global', defaultProjectEnabled: next });
    const saved = res?.settings?.defaultProjectEnabled ?? res?.defaultProjectEnabled;
    applyProjectDefault(typeof saved === 'boolean' ? saved : next);
    if (statusEl) statusEl.textContent = '已保存 ✓';
    showToast(
      state.defaultProjectEnabled
        ? '跟随全局默认的项目已启用 AgentTower 接管'
        : '跟随全局默认的项目已恢复纯原生透传',
      'success'
    );
    return true;
  } catch (err) {
    if (statusEl) statusEl.textContent = `保存失败：${describeRpcError(err)}`;
    showToast(describeRpcError(err), 'error');
    return false;
  } finally {
    state.defaultProjectSaving = null;
    renderDefaultProjectSwitch();
    scheduleRender();
  }
}

/** 全局「新项目默认开启项目规范（Spec）」开关：只改属性与类名，不覆盖轨道节点。 */
function renderDefaultSpecSwitch() {
  const sw = document.getElementById('btn-default-spec-enabled');
  if (!sw) return;
  const saving = state.defaultSpecSaving;
  const on = typeof saving === 'boolean' ? saving : state.defaultSpecEnabled === true;
  sw.setAttribute('aria-checked', String(on));
  sw.classList.toggle('is-on', on);
  sw.disabled = typeof saving === 'boolean';
  sw.setAttribute('aria-busy', String(typeof saving === 'boolean'));
  sw.title = on ? '新项目默认接入项目规范（点击关闭）' : '新项目默认不接入项目规范（点击开启）';
}

export async function toggleDefaultSpecEnabled() {
  if (typeof state.defaultSpecSaving === 'boolean') return false;
  const next = !(state.defaultSpecEnabled === true);
  const statusEl = document.getElementById('default-spec-save-status');
  state.defaultSpecSaving = next;
  if (statusEl) statusEl.textContent = '保存中…';
  renderDefaultSpecSwitch();
  try {
    const res = await rpcCall('saveSettings', { scope: 'global', defaultSpecEnabled: next });
    const saved = res?.settings?.defaultSpecEnabled ?? res?.defaultSpecEnabled;
    state.defaultSpecEnabled = typeof saved === 'boolean' ? saved : next;
    if (res && typeof res === 'object') {
      mergeRemotePresets({ globalTemplate: res.globalTemplate, settings: { defaultSpecEnabled: state.defaultSpecEnabled } }, { skipRoster: true });
      syncCurrentProjectSpecFromGlobal(res.projectConfig, state.defaultSpecEnabled);
    }
    if (statusEl) statusEl.textContent = '已保存 ✓';
    showToast(state.defaultSpecEnabled ? '新项目将默认接入项目规范（已有项目不受影响）' : '新项目将默认不接入项目规范（已有项目不受影响）', 'success');
    return true;
  } catch (err) {
    if (statusEl) statusEl.textContent = `保存失败：${describeRpcError(err)}`;
    showToast(describeRpcError(err), 'error');
    return false;
  } finally {
    state.defaultSpecSaving = null;
    renderDefaultSpecSwitch();
    scheduleRender();
  }
}

/** 全局默认成员池模板实时摘要：版本修订号 + 四组成员数，直接跟随可编辑全局成员池同步刷新。 */
const TEMPLATE_GROUPS = [['advisor', '军师'], ['executor', '执行'], ['reviewer', '评审'], ['curator', '维护']];
function renderGlobalRosterTemplateSection() {
  const summary = document.getElementById('global-roster-template-summary');
  if (!summary) return;
  const tpl = state.globalTemplate;
  const liveCount = (group) => listPoolMembers(group, 'global').length;
  const liveCounts = Object.fromEntries(TEMPLATE_GROUPS.map(([g]) => [g, liveCount(g)]));
  const liveTotal = Object.values(liveCounts).reduce((a, b) => a + b, 0);
  if (!tpl && liveTotal === 0) {
    const fallback = '全局默认模板 · 当前守护进程未下发模板摘要（升级后显示）';
    if (summary.textContent !== fallback) summary.textContent = fallback;
    return;
  }
  const useLive = liveTotal > 0 || state.globalPendingDeletes.size > 0 || !tpl?.counts;
  const counts = useLive ? liveCounts : tpl.counts;
  const total = useLive ? liveTotal : (Number(tpl.counts.total) || 0);
  const rev = state.globalServerRevision >= 0 ? state.globalServerRevision : (Number(tpl?.presetRevision) || 0);
  const text = `全局默认模板 r${rev} · ${TEMPLATE_GROUPS.map(([g, n]) => `${n} ${Number(counts[g]) || 0}`).join(' · ')} · 共 ${total} 名`;
  if (summary.textContent !== text) summary.textContent = text;
}

function extCommandPreview(ext) {
  return `${ext.command || ext.id} ${extensionArgsText(ext)}`.trim();
}
export function extensionProbeSummary(ext) {
  const source = { desktop: '桌面版', npm: 'PATH', path: 'PATH', custom: '自定义命令' }[ext.binarySource];
  const ts = Number(ext.probedAt || ext.updatedAt);
  return [
    source || ext.binarySource,
    extCommandPreview(ext),
    ts > 0 ? `探测于 ${new Date(ts).toLocaleString('zh-CN', { hour12: false })}` : '',
    ext.probeError || ext.probeStale ? '探测失败，沿用上次快照' : '',
  ].filter(Boolean).join(' · ');
}
export function dshProfileHint(id) {
  return id === 'dsh' ? 'DSH ACP 使用独立的 acp 配置，CLI 禁止直连桌面 desktop 配置。在客户端修改模型后，请同步至 acp 再重新探测。' : '';
}
export function applyExtLibState() {
  const lib = document.querySelector('#engine-workbench [data-ext-lib]') || document.querySelector('.engines-lib');
  if (!lib) return;
  const open = Boolean(state.extLibOpen) || Boolean(String(state.catalogQuery || '').trim());
  lib.classList.toggle('is-open', open);
  lib.querySelector('[data-ext-lib-toggle]')?.setAttribute('aria-expanded', String(open));
  const list = document.getElementById('engines-lib-list');
  if (list) list.hidden = !open;
}

export function renderExtRowHtml(ext) {
  const id = escapeHtml(ext.id);
  const name = ext.name || ext.id;
  const summary = extensionProbeSummary(ext);
  const hint = dshProfileHint(ext.id);
  const envPolicy = ext.envPolicy === 'minimal' ? 'minimal' : 'inherit';
  const stateTag = ext.enabled ? '<span class="ext-state is-enabled">已启用</span>'
    : `<span class="ext-state is-detected">${ext.detected ? '本机已检测' : '已配置'}</span>`;
  const histBadge = ext.ephemeralSupport === 'close-only'
    ? '<span class="ext-cap-badge" title="该引擎不支持自动删除会话，默认隐藏模式下每轮新开会话且本地保留历史">本地保留历史</span>'
    : '';
  const envBtn = `<button type="button" class="ext-env-pill${envPolicy === 'minimal' ? ' is-minimal' : ''}" data-ext-env-policy="${id}" data-fk="ext-env:${id}" aria-label="${escapeHtml(`切换 ${name} 环境变量策略`)}" title="${envPolicy === 'minimal' ? '当前：极简隔离（仅透传基础环境与本平台密钥）· 点击切换为继承系统' : '当前：继承系统（透传当前终端全部环境变量）· 点击切换为极简隔离'}">${envPolicy === 'minimal' ? '极简隔离' : '继承系统'}</button>`;
  const primary = ext.enabled
    ? `<button type="button" class="set-mini-btn is-danger" data-ext-disable="${id}" data-fk="ext-off:${id}" aria-label="${escapeHtml(`停用 ${name}`)}">停用</button>`
    : ext.isBuiltinTemplate
    ? `<button type="button" class="set-mini-btn is-primary" data-ext-enable="${id}" data-fk="ext-on:${id}" aria-label="${escapeHtml(`启用 ${name}`)}">启用</button>`
    : '';
  return `<div class="ext-row${ext.enabled ? ' is-enabled' : ''}">
      <div class="ext-row-top"><span class="ext-row-name">${escapeHtml(name)}</span><span class="ext-proto-tag">${escapeHtml((ext.protocol || 'acp').toUpperCase())}</span>${stateTag}${histBadge}</div>
      <div class="ext-row-sub is-cmd" title="${escapeHtml(ext.binaryPath || summary)}">${escapeHtml(summary)}${hint ? `<div class="ext-profile-hint">${escapeHtml(hint)}</div>` : ''}</div>
      <div class="ext-row-actions">${envBtn}${primary}<button type="button" class="set-mini-btn" data-ext-edit="${id}" data-fk="ext-edit:${id}" aria-label="${escapeHtml(`配置 ${name}`)}">配置</button></div>
    </div>`;
}
function renderExtLibRowHtml(ext) {
  const id = escapeHtml(ext.id);
  const name = ext.name || ext.id;
  const sub = ext.description || extCommandPreview(ext);
  return `<div class="ext-row">
      <div class="ext-row-top"><span class="ext-row-name">${escapeHtml(name)}</span><span class="ext-proto-tag">${escapeHtml((ext.protocol || 'acp').toUpperCase())}</span></div>
      <div class="ext-row-sub" title="${escapeHtml(sub)}">${escapeHtml(sub)}</div>
      <div class="ext-row-actions"><button type="button" class="set-mini-btn" data-ext-edit="${id}" data-fk="ext-edit:${id}" aria-label="${escapeHtml(`配置 ${name}`)}">配置</button></div>
    </div>`;
}

/* ========================================================================
 * 10. v0.1.2 运行缓存清理：按需只读统计 + 四重安全锁保护的一键清理（零定时轮询）
 * ======================================================================== */
export function formatCacheBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(1)} ${units[i]}`;
}

function runtimeCacheScopeKey() {
  return `${getEffectiveConversationId() || ''}|${getEffectiveCwd() || ''}`;
}

// 切入「存储与清理」分区（或会话 / 工作区变化后仍停留在该分区）时只拉取一次
function ensureRuntimeCacheLoaded() {
  const rc = state.runtimeCache;
  if (state.activeView !== 'settings' || state.settingsPane !== 'project_storage' || !hasBoundProject()) return;
  const key = runtimeCacheScopeKey();
  if (rc.loading || rc.cleaning || rc.loadedForWorkspace === key) return;
  if (rc.loadedForWorkspace) {
    rc.data = null;
    rc.lastResult = null;
  }
  void refreshRuntimeCacheStatus({ silent: true });
}

export async function refreshRuntimeCacheStatus({ silent = false } = {}) {
  const rc = state.runtimeCache;
  if (rc.loading) return rc.data;
  const key = runtimeCacheScopeKey();
  rc.loading = true;
  rc.loadedForWorkspace = key;
  rc.error = '';
  renderRuntimeCacheSection();
  try {
    const data = await rpcCall('getRuntimeCacheStatus', {});
    // 请求期间切换了会话 / 工作区：丢弃旧结果，并在旧请求收尾后重新拉取新范围。
    if (runtimeCacheScopeKey() === key) {
      rc.data = data && typeof data === 'object' ? data : null;
      return rc.data;
    }
    return null;
  } catch (err) {
    if (runtimeCacheScopeKey() === key) {
      rc.error = describeRpcError(err);
      if (!silent) showToast(`运行缓存统计失败：${rc.error}`, 'error');
    }
    return null;
  } finally {
    const stale = runtimeCacheScopeKey() !== key;
    rc.loading = false;
    if (stale) {
      rc.loadedForWorkspace = '';
      rc.data = null;
      rc.lastResult = null;
      rc.error = '';
    }
    renderRuntimeCacheSection();
    if (stale) ensureRuntimeCacheLoaded();
  }
}

// v0.3.11 五大安全区：显示名与一句话说明（顺序即 RPC areas 顺序）
const RC_AREAS = [
  { key: 'tmp', label: '临时文件', desc: '合并残留的影子索引与补丁；有合并进行中时自动跳过' },
  { key: 'testRuns', label: '测试沙盒', desc: '.agent-tower/test-runs/ 下残留的测试目录' },
  { key: 'logs', label: '运行日志', desc: '轮转日志与临时文件；发布回执始终保留' },
  { key: 'conversations', label: '会话数据库瘦身', desc: '折叠 WAL，空白页达到 8 MiB 时回收预留缓冲以外的部分，裁剪旧事件。会话历史零损失' },
  { key: 'worktrees', label: '闲置工作树', desc: '干净且已合入的隔离工作树；运行中 / 有改动 / 未合入自动保护' },
];
const RC_AREA_KEYS = RC_AREAS.map((a) => a.key);
const RC_FILE_AREAS = new Set(['tmp', 'testRuns', 'logs']);

// 勾选状态绑定 runtimeCacheScopeKey()：切会话 / 项目后自动回到默认全选安全项、未勾高危项
function rcSelection() {
  const rc = state.runtimeCache;
  const scope = runtimeCacheScopeKey();
  if (!rc.selection || rc.selection.scope !== scope) {
    rc.selection = { scope, areas: new Set(RC_AREA_KEYS), wtPicked: null, purge: false, slimNative: false, deepVacuum: false, wtOpen: null };
  }
  return rc.selection;
}

function rcWorktreeKey(w) {
  return w?.worktreePath ? projectPathKey(w.worktreePath) : '';
}

// wtPicked === null 表示「全部干净闲置工作树」；否则为按 projectPathKey 逐条勾选的子集
function rcWorktreePick(sel, data) {
  const list = Array.isArray(data?.worktrees) ? data.worktrees.filter((w) => w && typeof w === 'object') : [];
  const cleanable = list.filter((w) => w.cleanable && w.worktreePath);
  const inArea = sel.areas.has('worktrees');
  const picked = !inArea ? [] : sel.wtPicked ? cleanable.filter((w) => sel.wtPicked.has(rcWorktreeKey(w))) : cleanable;
  const on = inArea && (sel.wtPicked === null || picked.length > 0);
  return { list, cleanable, picked, on, partial: on && picked.length > 0 && picked.length < cleanable.length };
}

// 危险区可用性：旧后端无 archivedThreads 时整块隐藏（返回 null）
function rcPurgeState(data) {
  const at = data?.archivedThreads;
  if (!at || typeof at !== 'object') return null;
  if (data.projectIdle === false) return { disabled: true, reason: '项目有运行中 / 排队 / 待审批任务，暂不可清除' };
  if (at.inspected && !(Number(at.threadCount) > 0)) return { disabled: true, reason: '暂无可清除的已归档会话明细' };
  return { disabled: false, reason: '' };
}

// v0.3.11 档位 2 推荐档：精简宿主原生镜像 / 深度重建数据库；旧后端缺新字段时整项隐藏（返回 null）
const RC_BUSY_REASON = '项目有运行中 / 排队 / 待审批任务，暂不可执行';
function rcRecommendState(data) {
  const nm = data?.nativeMirrors && typeof data.nativeMirrors === 'object' ? data.nativeMirrors : null;
  const conv = data?.areas?.conversations;
  const busy = data?.projectIdle === false;
  const slim = !nm ? null
    : busy ? { disabled: true, reason: RC_BUSY_REASON }
      : nm.inspected && !(Number(nm.itemCount) > 0) ? { disabled: true, reason: '暂无可精简的本地会话副本' }
        : { disabled: false, reason: '' };
  const deepSupported = Boolean(nm) || Boolean(conv && typeof conv === 'object' && conv.fragmentBytes !== undefined);
  const deep = !deepSupported ? null : busy ? { disabled: true, reason: RC_BUSY_REASON } : { disabled: false, reason: '' };
  return { slim, deep };
}

function rcEffectiveAreas(sel, pick) {
  return RC_AREA_KEYS.filter((k) => (k === 'worktrees' ? pick.on : sel.areas.has(k)));
}

// 未改默认全选且未勾推荐 / 高危项 → {}（兼容旧后端旧行为）；否则显式传 areas / worktreePaths / 推荐项 / 高危清除参数
function runtimeCacheCleanParams(sel, data) {
  const pick = rcWorktreePick(sel, data);
  const areas = rcEffectiveAreas(sel, pick);
  const conv = areas.includes('conversations');
  const purge = sel.purge && conv;
  const slim = Boolean(sel.slimNative) && conv;
  const deep = Boolean(sel.deepVacuum) && conv;
  if (areas.length === RC_AREA_KEYS.length && !purge && !slim && !deep && sel.wtPicked === null) return {};
  const params = { areas };
  if (areas.includes('worktrees')) params.worktreePaths = pick.picked.map((w) => w.worktreePath);
  if (slim) params.slimNativeMirrors = true;
  if (deep) params.deepVacuum = true;
  if (purge) {
    params.purgeArchivedThreads = true;
    const at = Number(data?.scannedAt);
    if (at > 0) params.archivedBefore = at;
  }
  return params;
}

function rcSelectionSig(params) {
  return JSON.stringify([runtimeCacheScopeKey(), params.archivedBefore, params.areas, (params.worktreePaths || []).map(projectPathKey).sort(),
    Boolean(params.slimNativeMirrors), Boolean(params.deepVacuum)]);
}

// 任意改勾：作废旧的高危二次确认（确认键绑定勾选签名），再重绘
function rcSelectionChanged() {
  for (const key of [...state.pendingConfirms.keys()]) {
    if (String(key).startsWith('rc-purge:')) state.pendingConfirms.delete(key);
  }
  renderRuntimeCacheSection();
}

export function onRuntimeCacheListChange(input) {
  const rc = state.runtimeCache;
  if (rc.cleaning || !input) return;
  const sel = rcSelection();
  const area = input.getAttribute('data-rc-area');
  const wtPath = input.getAttribute('data-rc-wt-path');
  if (area && RC_AREA_KEYS.includes(area)) {
    if (input.checked) sel.areas.add(area);
    else sel.areas.delete(area);
    if (area === 'worktrees') sel.wtPicked = null;
    if (area === 'conversations' && !input.checked) Object.assign(sel, { purge: false, slimNative: false, deepVacuum: false });
  } else if (wtPath) {
    const pick = rcWorktreePick(sel, rc.data);
    const next = new Set(pick.picked.map(rcWorktreeKey));
    if (input.checked) next.add(projectPathKey(wtPath));
    else next.delete(projectPathKey(wtPath));
    if (!next.size) {
      sel.areas.delete('worktrees');
      sel.wtPicked = null;
    } else {
      sel.areas.add('worktrees');
      sel.wtPicked = pick.cleanable.every((w) => next.has(rcWorktreeKey(w))) ? null : next;
    }
  } else if (input.hasAttribute('data-rc-purge-archived')) {
    const ps = rcPurgeState(rc.data);
    sel.purge = Boolean(input.checked && ps && !ps.disabled);
    if (sel.purge) sel.areas.add('conversations');
  } else if (input.hasAttribute('data-rc-slim-native') || input.hasAttribute('data-rc-deep-vacuum')) {
    const slimInput = input.hasAttribute('data-rc-slim-native');
    const st = rcRecommendState(rc.data)[slimInput ? 'slim' : 'deep'];
    const on = Boolean(input.checked && st && !st.disabled);
    sel[slimInput ? 'slimNative' : 'deepVacuum'] = on;
    if (on) sel.areas.add('conversations');
  } else {
    return;
  }
  rcSelectionChanged();
}

export function onRuntimeCacheListClick(btn) {
  const rc = state.runtimeCache;
  if (!btn) return;
  const sel = rcSelection();
  if (btn.hasAttribute('data-rc-wt-toggle')) {
    sel.wtOpen = !rcWorktreeListOpen(sel, rcWorktreePick(sel, rc.data).list.length);
    renderRuntimeCacheSection();
    return;
  }
  if (rc.cleaning) return;
  if (btn.hasAttribute('data-rc-select-safe')) sel.areas = new Set(RC_AREA_KEYS);
  else if (btn.hasAttribute('data-rc-select-none')) sel.areas = new Set();
  else return;
  sel.wtPicked = null;
  Object.assign(sel, { purge: false, slimNative: false, deepVacuum: false });
  rcSelectionChanged();
}

// 1～4 个工作树默认展开，0 个或 ≥ 5 个默认折叠；用户手动切换后以手动为准
function rcWorktreeListOpen(sel, count) {
  return count > 0 && (sel.wtOpen ?? count <= 4);
}

export async function handleCleanRuntimeCache() {
  const rc = state.runtimeCache;
  if (rc.cleaning || rc.loading) return;
  const key = runtimeCacheScopeKey();
  const sel = rcSelection();
  const params = runtimeCacheCleanParams(sel, rc.data);
  if (params.areas && (!params.areas.length || !rc.data?.areas)) {
    renderRuntimeCacheSection();
    return;
  }
  if (params.purgeArchivedThreads && !armOrConfirm(`rc-purge:${rcSelectionSig(params)}`,
    '再次点击确认：将清除本项目全部会话中已归档线程的重型明细与旧运行记录（保留看板历史发言与工区做过的活），不可撤销')) {
    renderRuntimeCacheSection();
    return;
  }
  rc.cleaning = true;
  renderRuntimeCacheSection();
  let cleaned = false;
  try {
    const res = await rpcCall('cleanRuntimeCache', params);
    if (runtimeCacheScopeKey() === key) {
      rc.lastResult = res || null;
      if (res?.status) {
        rc.data = res.status;
        rc.loadedForWorkspace = key;
      }
      const partial = res?.errors?.length || res?.sqliteCompaction?.ok === false;
      showToast(`运行缓存清理${partial ? '遇到错误' : '完成'}：${describeRuntimeCacheCleanResult(res).join('，')}`, partial ? 'error' : 'success');
      cleaned = true;
    }
  } catch (err) {
    if (runtimeCacheScopeKey() === key) showToast(`运行缓存清理失败：${describeRpcError(err)}`, 'error');
  } finally {
    const stale = runtimeCacheScopeKey() !== key;
    rc.cleaning = false;
    // 高危项与推荐项只对本次执行生效：无论成败都自动取消勾选，防止下次误触
    if (params.purgeArchivedThreads) sel.purge = false;
    if (params.slimNativeMirrors) sel.slimNative = false;
    if (params.deepVacuum) sel.deepVacuum = false;
    if (stale) {
      rc.loadedForWorkspace = '';
      rc.data = null;
      rc.lastResult = null;
      rc.error = '';
    }
    renderRuntimeCacheSection();
  }
  if (runtimeCacheScopeKey() !== key) {
    ensureRuntimeCacheLoaded();
    return;
  }
  await refreshRuntimeCacheStatus({ silent: true });
  if (cleaned && runtimeCacheScopeKey() === key) void refreshWorktreesList({ silent: true });
}

function describeRuntimeCacheCleanResult(res) {
  const removed = Array.isArray(res?.removedWorktrees) ? res.removedWorktrees.length : 0;
  const kept = protectedCacheWorktrees().length;
  const gone = Array.isArray(res?.notFoundWorktreePaths) ? res.notFoundWorktreePaths.length : 0;
  const parts = [`已释放 ${formatCacheBytes(res?.freedBytes)}`];
  if (removed) parts.push(`清理 ${removed} 个闲置工作树`);
  if (gone) parts.push(`${gone} 个所选工作树已不存在`);
  if (kept) parts.push(`${kept} 个受保护工作树已保留`);
  const sqlite = res?.sqliteCompaction;
  // physicalFreedBytes 为磁盘实测缩减量（区别于上方逻辑清删量 freedBytes）
  const file = sqlite?.vacuumMode === 'full_vacuum' ? '深度压缩后数据库文件' : '数据库文件';
  if (Number(sqlite?.physicalFreedBytes) > 0) parts.push(`${file}实际缩小 ${formatCacheBytes(sqlite.physicalFreedBytes)}`);
  else if (Number(sqlite?.physicalFreedBytes) < 0) parts.push(`${file}增加 ${formatCacheBytes(-sqlite.physicalFreedBytes)}`);
  else if (sqlite?.physicalFreedBytes === 0 && (sqlite.vacuumed || res?.nativeMirrorsSlimmed?.committed || res?.archivedThreadsPurged?.committed)) parts.push(`${file}大小未变`);
  else if (sqlite?.vacuumed && Number(sqlite.freedBytes) > 0) parts.push(`数据库温和压实回收 ${formatCacheBytes(sqlite.freedBytes)}`);
  if (sqlite?.vacuumed && sqlite.checkpointedAfterVacuum === false) parts.push('压实后的 WAL 尚未写回');
  if (sqlite?.ok === false) parts.push(`数据库压实失败（${sqlite.error || sqlite.reason || sqlite.vacuumSkippedReason}）`);
  else if (sqlite?.vacuumSkippedReason) parts.push(rcVacuumSkipText(sqlite.vacuumSkippedReason));
  const slimmed = res?.nativeMirrorsSlimmed;
  if (slimmed && typeof slimmed === 'object') parts.push(...describeNativeMirrorsSlimmed(slimmed));
  const purged = res?.archivedThreadsPurged;
  if (purged && typeof purged === 'object') {
    const n = (v) => Number(v) || 0;
    if (n(purged.affectedThreads) > 0) {
      parts.push(`清除 ${n(purged.affectedThreads)} 个已归档会话的明细（${n(purged.deletedRuns)} 条运行记录、${n(purged.deletedTurnItems)} 条过程明细；看板历史发言与工区做过的活已保留）`);
    }
    if (purged.skippedReason === 'active_tasks') {
      parts.push('项目有运行中任务，其余归档明细已跳过');
    } else if (purged.skippedReason && purged.skippedReason !== 'missing') {
      parts.push('归档明细清理未完成');
    } else if (!n(purged.affectedThreads)) {
      parts.push('没有可清除的已归档会话明细');
    }
  }
  if (res?.errors?.length) parts.push(res.errors.join('；'));
  return parts;
}

// 压实跳过原因不再静默：逐一给出中文说明（active_tasks 文案与 v0.2.7 保持一致）
const RC_VACUUM_SKIP_TEXT = {
  active_tasks: '有运行中任务，数据库物理压实已跳过',
  below_watermark: '数据库空白页未达到回收阈值，本次无需物理压实',
  low_disk_space: '磁盘剩余空间不足，数据库物理压实已跳过',
  integrity_check_failed: '数据库完整性检查未通过，已跳过物理压实以保护数据',
  no_new_free_pages: '本次没有新释放的数据库页，物理压实已跳过',
};
function rcVacuumSkipText(reason) {
  return RC_VACUUM_SKIP_TEXT[reason] || `数据库物理压实已跳过（${reason}）`;
}

function describeNativeMirrorsSlimmed(s) {
  const n = (v) => Number(v) || 0;
  const parts = [];
  if (n(s.slimmedItems) > 0) parts.push(`精简 ${n(s.affectedThreads)} 个会话的 ${n(s.slimmedItems)} 条宿主原生镜像明细（原件仍在宿主本地，可按需回读）`);
  if (n(s.skippedMissingSource) > 0) parts.push(`${n(s.skippedMissingSource)} 个会话原件缺失或无法核对，已保留库内副本`);
  if (n(s.skippedActive) > 0) parts.push(`${n(s.skippedActive)} 个活跃会话已跳过`);
  if (s.skippedReason === 'active_tasks') parts.push('项目有运行中任务，原生镜像精简已跳过');
  else if (s.skippedReason && s.skippedReason !== 'missing') parts.push('原生镜像精简未完成');
  else if (s.committed === false) parts.push('原生镜像精简未提交');
  else if (!n(s.slimmedItems) && !n(s.skippedMissingSource) && !n(s.skippedActive)) parts.push('没有可精简的宿主原生镜像');
  return parts;
}

// 受保护工作树 = 当前统计中不可清理项 ∪ 刚执行完清理的跳过项（按路径去重）
function protectedCacheWorktrees() {
  const rc = state.runtimeCache;
  const seen = new Map();
  const add = (w) => {
    if (!w || w.cleanable) return;
    const key = w.worktreePath ? projectPathKey(w.worktreePath) : String(w.worktreeId || w.name || '');
    if (key && !seen.has(key)) seen.set(key, w);
  };
  for (const w of rc.data?.worktrees || []) add(w);
  for (const w of rc.lastResult?.skippedWorktrees || []) add({ ...w, cleanable: false });
  return [...seen.values()];
}

// 单区明细：优先读新版 areas，旧响应缺 areas 时回退 bytesByArea（可回收量未知则只显示占用）
function rcAreaInfo(data, key, pick) {
  const a = data?.areas?.[key];
  if (a && typeof a === 'object') return { ...a, bytes: Number(a.bytes) || 0, reclaimableBytes: Number(a.reclaimableBytes) || 0, known: true };
  const bytes = Number(data?.bytesByArea?.[key]) || 0;
  if (key === 'worktrees') return { bytes, reclaimableBytes: pick.cleanable.reduce((s, w) => s + (Number(w.bytes) || 0), 0), known: true };
  return { bytes, reclaimableBytes: 0, known: false };
}

function rcAreaMetaText(key, info) {
  const n = (v) => Number(v) || 0;
  const bits = [`占用 ${formatCacheBytes(info.bytes)}`];
  if (info.known && info.reclaimableBytes > 0) bits.push(`可回收 ${formatCacheBytes(info.reclaimableBytes)}`);
  if (key === 'tmp' && info.busy) bits.push('合并进行中，本次跳过');
  if (key === 'testRuns' && n(info.protectedCount)) bits.push(`${n(info.protectedCount)} 个运行中沙盒保护`);
  if (key === 'logs' && n(info.preservedCount)) bits.push(`保留 ${n(info.preservedCount)} 项`);
  if (key === 'conversations' && n(info.walBytes)) bits.push(`WAL ${formatCacheBytes(info.walBytes)}`);
  return bits.join(' · ');
}

function rcWorktreeItemHtml(w) {
  const reasons = (Array.isArray(w.reasons) ? w.reasons : []).map((r) => r?.label).filter(Boolean);
  const locked = !w.cleanable || !w.worktreePath;
  const title = w.branch || w.name || '工作树';
  const meta = [w.memberLabel ? `成员 ${w.memberLabel}` : '', w.name && w.name !== title ? w.name : ''].filter(Boolean).join(' · ');
  const stateText = locked ? `${reasons[0] || '受保护'}` : '干净闲置';
  const fullWhy = locked ? `受保护保留：${reasons.join('；') || '受保护'}` : '干净闲置，可安全清理';
  return `<li class="rc-wt${locked ? ' is-protected' : ''}">`
    + `<label class="rc-check"><input type="checkbox" data-rc-wt-path="${escapeHtml(w.worktreePath || '')}"${locked ? ' data-rc-locked' : ''} />`
    + `<span class="rc-item-text"><span class="rc-item-name">${escapeHtml(title)}</span>${meta ? `<span class="rc-item-desc">${escapeHtml(meta)}</span>` : ''}</span></label>`
    + `<span class="rc-wt-side"><span class="rc-item-size">${escapeHtml(formatCacheBytes(w.bytes))}</span>`
    + `<span class="rc-wt-state" title="${escapeHtml(fullWhy)}">${escapeHtml(stateText)}</span></span></li>`;
}

// 会话数据库构成条：旧 / mock 响应缺全部新字段时隐藏（返回 ''）；各段按占比伸缩，独有历史缺省取剩余量
const RC_DB_SEGMENTS = [
  { key: 'free', label: '可无损回收（WAL+空白页）' },
  { key: 'native', label: '可安全去重（本地会话副本）' },
  { key: 'archived', label: '已归档明细' },
  { key: 'fragment', label: '页内碎片' },
  { key: 'unique', label: '独有历史' },
];
function rcDbBreakdownHtml(data) {
  const conv = data?.areas?.conversations;
  if (!conv || typeof conv !== 'object') return '';
  const has = (v) => v !== undefined && v !== null && Number.isFinite(Number(v));
  const nm = data.nativeMirrors && typeof data.nativeMirrors === 'object' ? data.nativeMirrors : null;
  if (!nm && !['freeBytes', 'manualReclaimableBytes', 'fragmentBytes', 'uniqueHistoryBytes'].some((k) => has(conv[k]))) return '';
  const n = (v) => Math.max(0, Number(v) || 0);
  const at = data.archivedThreads;
  const denom = n(conv.bytes);
  if (!(denom > 0)) return '';
  // A WAL can still contain database pages not reflected in the main file's size.
  // Bound the estimated slices by the bytes actually present in this area.
  let remaining = denom;
  const take = (amount) => {
    const size = Math.min(remaining, n(amount));
    remaining -= size;
    return size;
  };
  const bytes = {
    free: take(conv.reclaimableBytes ?? (n(conv.walBytes) + n(conv.manualReclaimableBytes))),
    native: take(nm?.inspected ? nm.estimatedBytes : 0),
    archived: take(conv.archivedHistoryBytes ?? (at?.inspected ? at.estimatedBytes : 0)),
    fragment: take(conv.fragmentBytes),
    unique: take(conv.uniqueHistoryBytes ?? remaining),
  };
  const bar = RC_DB_SEGMENTS.filter((s) => bytes[s.key] > 0).map((s) => {
    const pct = Math.round((bytes[s.key] / denom) * 10000) / 100;
    return `<span class="rc-db-seg" data-seg="${s.key}" style="flex-grow:${pct}" title="${escapeHtml(`${s.label} ${formatCacheBytes(bytes[s.key])}`)}"></span>`;
  }).join('');
  const legend = RC_DB_SEGMENTS.map((s) => `<li class="rc-db-key${bytes[s.key] > 0 ? '' : ' is-zero'}" data-seg="${s.key}">`
    + `<span class="rc-db-dot" aria-hidden="true"></span><span class="rc-db-label">${escapeHtml(s.label)}</span>`
    + `<span class="rc-db-val">${escapeHtml(formatCacheBytes(bytes[s.key]))}</span></li>`).join('');
  return `<div class="rc-db-breakdown" role="group" aria-label="会话数据库构成">`
    + `<div class="rc-db-bar" aria-hidden="true">${bar}</div><ul class="rc-db-legend">${legend}</ul></div>`;
}

function rcRecommendItemHtml(attr, st, name, descs) {
  return `<div class="rc-rec-item${st.disabled ? ' is-disabled' : ''}">`
    + `<label class="rc-check"><input type="checkbox" ${attr}${st.disabled ? ' data-rc-locked' : ''} />`
    + `<span class="rc-item-text"><span class="rc-item-name">${name}</span>`
    + descs.filter(Boolean).map((d) => `<span class="rc-item-desc">${escapeHtml(d)}</span>`).join('') + '</span></label>'
    + (st.disabled ? `<p class="rc-lock-reason">${escapeHtml(st.reason)}</p>` : '')
    + '</div>';
}

function rcRecommendHtml(data, recState) {
  if (!recState.slim && !recState.deep) return '';
  const n = (v) => Number(v) || 0;
  let items = '';
  if (recState.slim) {
    const nm = data.nativeMirrors;
    const stat = nm.inspected
      ? `约 ${n(nm.threadCount)} 个已完结会话 · ${n(nm.itemCount)} 条工具 / 推理明细 · ${formatCacheBytes(nm.estimatedBytes)}`
      : '会话数据库未打开，执行时实时判定';
    const skipped = [n(nm.skippedMissingSource) ? `${n(nm.skippedMissingSource)} 个会话原件缺失或不可读，将保留库内副本` : '',
      n(nm.skippedActive) ? `${n(nm.skippedActive)} 个活跃会话自动跳过` : ''].filter(Boolean).join('；');
    items += rcRecommendItemHtml('data-rc-slim-native', recState.slim, '精简本地会话副本', [
      '原件仍在宿主本地，点开详情按需回读；只精简已完结会话的工具输出 / 入参与长推理，对话原话与工具标题完整保留。', stat, skipped]);
  }
  if (recState.deep) {
    const frag = n(data.areas?.conversations?.fragmentBytes);
    items += rcRecommendItemHtml('data-rc-deep-vacuum', recState.deep, '深度压缩会话数据库', [
      '项目空闲时完整重组并压缩数据库文件，需预留 2 倍库大小加 64 MiB 的磁盘空间；耗时略长，会话历史完整保留。',
      frag > 0 ? `页内碎片约 ${formatCacheBytes(frag)}` : '暂未检测到明显页内碎片']);
  }
  const open = Boolean(state.rcFoldOpen?.recommend);
  return `<details class="rc-fold rc-recommend-fold" data-rc-fold="recommend"${open ? ' open' : ''}><summary class="rc-fold-summary">进一步释放空间<span class="rc-tag">默认不选 · 执行后复位</span></summary><div class="rc-fold-body rc-recommend" role="group" aria-label="进一步释放空间">${items}</div></details>`;
}

function rcListHtml(sel, data, pick, purgeState, recState) {
  const items = RC_AREAS.map(({ key, label, desc }) => {
    const info = rcAreaInfo(data, key, pick);
    const empty = RC_FILE_AREAS.has(key) && info.known && info.reclaimableBytes <= 0;
    let extra = '';
    if (key === 'conversations') extra = rcDbBreakdownHtml(data);
    if (key === 'worktrees') {
      const total = pick.list.length;
      const open = rcWorktreeListOpen(sel, total);
      extra = `<button type="button" class="rc-wt-toggle" data-rc-wt-toggle aria-expanded="${open}" aria-controls="runtime-cache-wt-list"${total ? '' : ' disabled'}>`
        + `${pick.cleanable.length} 可清 / ${total - pick.cleanable.length} 受保护<span class="rc-caret" aria-hidden="true">▾</span></button>`
        + `<ul class="rc-wt-list" id="runtime-cache-wt-list"${open && total ? '' : ' hidden'}>${pick.list.map(rcWorktreeItemHtml).join('')}</ul>`;
    }
    return `<li class="rc-area${empty ? ' is-empty' : ''}" data-area="${key}">`
      + `<label class="rc-check"><input type="checkbox" data-rc-area="${key}" />`
      + `<span class="rc-item-text"><span class="rc-item-name">${label}${empty ? '<span class="rc-tag">无可清理</span>' : ''}</span>`
      + `<span class="rc-item-desc">${escapeHtml(desc)}</span></span></label>`
      + `<span class="rc-item-size">${escapeHtml(rcAreaMetaText(key, info))}</span>${extra}</li>`;
  }).join('');
  let danger = '';
  if (purgeState) {
    const at = data.archivedThreads;
    const stat = at.inspected
      ? `约 ${Number(at.threadCount) || 0} 个已归档会话 · ${formatCacheBytes(at.estimatedBytes)}（不计入上方可回收）`
      : '会话数据库未打开，执行时实时判定';
    const dangerOpen = Boolean(state.rcFoldOpen?.danger);
    danger = `<details class="rc-fold rc-danger-fold" data-rc-fold="danger"${dangerOpen ? ' open' : ''}><summary class="rc-fold-summary">危险操作<span class="rc-tag is-danger">二次确认 · 不可撤销</span></summary><div class="rc-fold-body"><div class="rc-danger${purgeState.disabled ? ' is-disabled' : ''}">`
      + `<label class="rc-check"><input type="checkbox" data-rc-purge-archived${purgeState.disabled ? ' data-rc-locked' : ''} />`
      + `<span class="rc-item-text"><span class="rc-item-name">删除已归档成员的过程明细</span>`
      + `<span class="rc-item-desc">删除已归档成员的重型工具过程与普通旧运行明细；默认保留看板历史发言与工区记录。</span>`
      + `<span class="rc-item-desc">${escapeHtml(stat)}</span></span></label>`
      + (purgeState.disabled ? `<p class="rc-danger-reason">${escapeHtml(purgeState.reason)}</p>` : '')
      + '</div></div></details>';
  }
  return '<div class="rc-quickbar">'
    + '<button type="button" class="set-text-btn" data-rc-select-safe>全选安全项</button>'
    + '<button type="button" class="set-text-btn" data-rc-select-none>清空</button>'
    + '<span id="runtime-cache-selected-summary" class="rc-selected-summary" role="status" aria-live="polite"></span></div>'
    + '<p class="rc-tier-title">安全清理项（默认勾选，保留会话历史）</p>'
    + `<ul class="rc-areas">${items}</ul>${rcRecommendHtml(data, recState)}${danger}`;
}

function rcSelectedSummaryText(sel, data, pick, params) {
  const areas = params.areas || RC_AREA_KEYS;
  if (!areas.length) return '未选择任何清理项';
  let bytes = 0;
  if (!params.areas && !data?.areas) {
    bytes = Number(data?.reclaimableBytes) || 0;
  } else {
    for (const key of areas) {
      bytes += key === 'worktrees'
        ? pick.picked.reduce((s, w) => s + (Number(w.bytes) || 0), 0)
        : rcAreaInfo(data, key, pick).reclaimableBytes;
    }
  }
  if (params.areas && !data?.areas) return '当前守护进程仅支持一键安全清理';
  const purge = params.purgeArchivedThreads ? (data?.archivedThreads?.inspected
    ? ` · 另清已归档明细约 ${formatCacheBytes(data.archivedThreads.estimatedBytes)}` : ' · 归档明细大小待检查') : '';
  const nm = data?.nativeMirrors;
  const slim = params.slimNativeMirrors ? (nm?.inspected ? ` · 另精简本地会话副本约 ${formatCacheBytes(nm.estimatedBytes)}` : ' · 本地会话副本待检查') : '';
  const frag = Number(data?.areas?.conversations?.fragmentBytes) || 0;
  const deep = params.deepVacuum ? (frag > 0 ? ` · 深度压缩回收碎片约 ${formatCacheBytes(frag)}` : ' · 深度压缩会话数据库') : '';
  return `已选 ${areas.length}/${RC_AREA_KEYS.length} 类 · 预计可回收 ${formatCacheBytes(bytes)}${slim}${deep}${purge}`;
}

function renderRuntimeCacheList(sel, data, params, busy) {
  const list = document.getElementById('runtime-cache-list');
  if (!list) return;
  const pick = rcWorktreePick(sel, data);
  const purgeState = data ? rcPurgeState(data) : null;
  const html = data ? rcListHtml(sel, data, pick, purgeState, rcRecommendState(data)) : '';
  // 渲染签名不含勾选态：勾选只同步属性，数据 / 展开态变化才重建 DOM
  if (list._rcSig !== html) {
    const refocusToggle = Boolean(list.contains?.(document.activeElement) && document.activeElement.hasAttribute?.('data-rc-wt-toggle'));
    list._rcSig = html;
    list.innerHTML = html;
    if (refocusToggle) list.querySelector('[data-rc-wt-toggle]')?.focus();
  }
  list.hidden = !data;
  if (data) setText('runtime-cache-selected-summary', rcSelectedSummaryText(sel, data, pick, params));
  if (typeof list.querySelectorAll !== 'function') return;
  const pickedKeys = new Set(pick.picked.map(rcWorktreeKey));
  for (const input of list.querySelectorAll('input[type="checkbox"]')) {
    input.disabled = busy || input.hasAttribute('data-rc-locked');
    const area = input.getAttribute('data-rc-area');
    const wtPath = input.getAttribute('data-rc-wt-path');
    let checked = false;
    let mixed = false;
    if (area === 'worktrees') {
      checked = pick.on && pick.picked.length === pick.cleanable.length;
      mixed = pick.partial;
    } else if (area) {
      checked = sel.areas.has(area);
    } else if (wtPath !== null) {
      checked = !input.hasAttribute('data-rc-locked') && pickedKeys.has(projectPathKey(wtPath));
    } else if (input.hasAttribute('data-rc-purge-archived')) {
      checked = sel.purge;
    } else if (input.hasAttribute('data-rc-slim-native')) {
      checked = sel.slimNative;
    } else if (input.hasAttribute('data-rc-deep-vacuum')) {
      checked = sel.deepVacuum;
    }
    if (input.checked !== checked) input.checked = checked;
    if (input.indeterminate !== mixed) input.indeterminate = mixed;
  }
  for (const btn of list.querySelectorAll('[data-rc-select-safe], [data-rc-select-none]')) btn.disabled = busy;
}

export function renderRuntimeCacheSection() {
  const summary = document.getElementById('runtime-cache-summary');
  if (!summary) return;
  const rc = state.runtimeCache;
  const data = rc.data;
  let html;
  if (data) {
    const prot = Math.max(Number(data.protectedWorktreeCount) || 0, protectedCacheWorktrees().length);
    html = `当前项目运行缓存 ${escapeHtml(formatCacheBytes(data.totalBytes))}（含 ${Number(data.idleWorktreeCount) || 0} 个闲置工作树）`
      + (Number(data.reclaimableBytes) > 0 ? ` <span class="rc-sub">· 可回收 ${escapeHtml(formatCacheBytes(data.reclaimableBytes))}</span>` : '')
      + (prot ? ` <span class="rc-sub">· ${prot} 个受保护保留</span>` : '');
  } else if (rc.error) {
    html = '当前项目运行缓存 <span class="rc-sub">统计失败</span>';
  } else {
    html = '当前项目运行缓存 <span class="rc-sub">统计中…</span>';
  }
  if (summary.innerHTML !== html) summary.innerHTML = html;

  const sel = rcSelection();
  const purgeState = data ? rcPurgeState(data) : null;
  if (sel.purge && (!purgeState || purgeState.disabled)) sel.purge = false;
  const recState = rcRecommendState(data);
  if (sel.slimNative && (!recState.slim || recState.slim.disabled)) sel.slimNative = false;
  if (sel.deepVacuum && (!recState.deep || recState.deep.disabled)) sel.deepVacuum = false;
  const params = runtimeCacheCleanParams(sel, data);
  const busy = rc.cleaning || rc.loading;
  const nothing = Boolean(params.areas && !params.areas.length);
  const armed = Boolean(params.purgeArchivedThreads) && (state.pendingConfirms.get(`rc-purge:${rcSelectionSig(params)}`) || 0) > Date.now();
  const cleanBtn = document.getElementById('btn-clean-runtime-cache');
  if (cleanBtn) {
    cleanBtn.disabled = busy || nothing || Boolean(params.areas && !data?.areas);
    cleanBtn.title = params.purgeArchivedThreads ? '清理选中项及已归档会话明细，此操作不可撤销'
      : params.slimNativeMirrors || params.deepVacuum ? '清理选中的安全项并执行推荐瘦身，保留会话历史' : '清理选中的安全项，保留会话历史';
    cleanBtn.setAttribute('aria-busy', String(rc.cleaning));
    const label = rc.cleaning ? '清理中…'
      : nothing ? '请选择清理项'
        : armed ? '确认清理并删除？'
          : params.areas ? '清理选中项' : '一键安全清理';
    if (cleanBtn.textContent !== label) cleanBtn.textContent = label;
    cleanBtn.classList.toggle('is-danger-armed', armed);
  }
  const refreshBtn = document.getElementById('btn-refresh-runtime-cache');
  if (refreshBtn) refreshBtn.disabled = busy;
  renderRuntimeCacheList(sel, data, params, rc.cleaning);

  const hint = document.getElementById('runtime-cache-protected-hint');
  if (!hint) return;
  const kept = protectedCacheWorktrees();
  let text = '';
  if (rc.error && !data) {
    text = `统计失败：${rc.error}`;
  } else if (kept.length) {
    const shown = kept.slice(0, 3).map((w) => {
      const why = (Array.isArray(w.reasons) ? w.reasons : []).map((r) => r?.label).filter(Boolean).join('、');
      return `${w.name || w.branch || w.worktreeId || '工作树'}${why ? `（${why}）` : ''}`;
    });
    text = `已保护保留 ${kept.length} 个工作树：${shown.join('；')}${kept.length > shown.length ? ` 等` : ''}`;
  }
  hint.classList.toggle('is-error', Boolean(rc.error && !data));
  if (hint.textContent !== text) hint.textContent = text;
  hint.hidden = !text;
}

/* ========================================================================
 * 11. 项目规范（Spec）：[插件自带] / [业务规范] / [工程红线] 三组常亮只读清单 + 单条懒加载只读预览（免手动初始化、不做在线编辑器、零定时轮询）
 * ======================================================================== */
// 与运行缓存共用作用域键（会话 | 工作区）：切换后丢弃在途旧响应并重拉
function resetProjectSpecsData(ps) {
  ps.data = null;
  ps.error = '';
  ps.openKey = '';
  ps.bodies = {};
  ps.bodyLoading = '';
  ps.bodyError = '';
}

function ensureProjectSpecsLoaded() {
  const ps = state.projectSpecs;
  if (state.activeView !== 'settings' || state.settingsPane !== 'project_spec' || !hasBoundProject()) return;
  const key = runtimeCacheScopeKey();
  if (ps.loading || ps.initializing || ps.loadedForWorkspace === key) return;
  void refreshProjectSpecs({ silent: true });
}

export async function refreshProjectSpecs({ silent = false } = {}) {
  const ps = state.projectSpecs;
  if (ps.loading) return ps.data;
  const key = runtimeCacheScopeKey();
  if (ps.loadedForWorkspace !== key) resetProjectSpecsData(ps);
  ps.loading = true;
  ps.loadedForWorkspace = key;
  ps.error = '';
  renderProjectSpecsSection();
  try {
    const data = await rpcCall('listProjectSpecs', {});
    // 请求期间切换了会话 / 工作区：丢弃旧结果，并在旧请求收尾后重新拉取新范围。
    if (runtimeCacheScopeKey() === key) {
      ps.data = data && typeof data === 'object' ? data : null;
      // v0.2.11：列表回执顺带当前项目规范维护快照（listProjectSpecs.curation）
      if (ps.data?.curation) applySpecCurationPayload(ps.data.curation);
      // v0.3.0：列表顶层 specEnabled / archive 快照同步进当前项目规范状态
      absorbSpecListState(ps.data);
      // 列表刷新后只保留仍存在条目的正文缓存与展开态
      const alive = new Set(allProjectSpecs(ps.data).map((s) => s.key));
      for (const k of Object.keys(ps.bodies)) if (!alive.has(k)) delete ps.bodies[k];
      if (ps.openKey && !alive.has(ps.openKey)) ps.openKey = '';
      return ps.data;
    }
    return null;
  } catch (err) {
    if (runtimeCacheScopeKey() === key) {
      ps.error = describeRpcError(err);
      if (!silent) showToast(`项目规范读取失败：${ps.error}`, 'error');
    }
    return null;
  } finally {
    const stale = runtimeCacheScopeKey() !== key;
    ps.loading = false;
    if (stale) {
      ps.loadedForWorkspace = '';
      resetProjectSpecsData(ps);
    }
    renderProjectSpecsSection();
    if (stale) ensureProjectSpecsLoaded();
    else if (state.settingsPane === 'project_spec' && !ps.data?.curation) ensureSpecCurationStatus();
  }
}

/** 手动 ↻：清空正文缓存后重读（磁盘上的规范可能已被编辑）。 */
export function reloadProjectSpecs() {
  const ps = state.projectSpecs;
  if (ps.loading || ps.initializing) return;
  ps.bodies = {};
  ps.bodyLoading = '';
  ps.bodyError = '';
  void refreshProjectSpecs({ silent: false }).then(() => {
    if (ps.openKey) void loadProjectSpecBody(ps.openKey);
  });
}

/** v0.3.0：listProjectSpecs 顶层 specEnabled / archive 并入当前项目规范快照（不改写 status 补拉标记）。 */
function absorbSpecListState(data) {
  if (!data || typeof data !== 'object' || state.conversationUnbound) return;
  const patch = {};
  if (typeof data.specEnabled === 'boolean') patch.specEnabled = data.specEnabled;
  if (data.archive && typeof data.archive === 'object') patch.archive = normalizeSpecArchive(data.archive);
  if (!Object.keys(patch).length) return;
  const cur = currentSpecCuration();
  state.specCuration = { ...cur, workspace: cur.workspace || normalizeProjectPath(data.workspace || '') || specCurationWorkspace(), ...patch };
}

async function runProjectSpecsInitialization(globalSync) {
  const ps = state.projectSpecs;
  if (ps.initializing || ps.loading) return;
  const currentData = ps.loadedForWorkspace === runtimeCacheScopeKey() ? ps.data : null;
  if (globalSync && (state.conversationUnbound || (!getEffectiveCwd() && !currentData?.workspace))) {
    showToast('当前未绑定项目目录，无法同步插件规范模板', 'info');
    return false;
  }
  if (!isProjectSpecEnabled()) {
    showToast(SPEC_CURATION_ERRORS.SPEC_DISABLED_FOR_PROJECT, 'info');
    return false;
  }
  const key = runtimeCacheScopeKey();
  ps.initializing = true;
  renderProjectSpecsSection();
  try {
    const res = await rpcCall('initProjectSpecs', {});
    if (runtimeCacheScopeKey() === key) {
      const n = (v) => (Array.isArray(v) ? v.length : 0);
      const parts = [`新建 ${n(res?.createdPaths)} 项`];
      if (n(res?.refreshedPaths)) parts.push(`同步 ${n(res.refreshedPaths)} 项插件镜像`);
      if (n(res?.preservedPaths)) parts.push(`保留已有 ${n(res.preservedPaths)} 项`);
      showToast(globalSync ? `插件规范模板同步完成：${parts.join('，')}` : `项目规范骨架已就绪：${parts.join('，')}`, 'success');
    }
  } catch (err) {
    if (runtimeCacheScopeKey() === key) showToast(globalSync ? `插件规范模板同步失败：${describeSpecCurationError(err)}` : `项目规范初始化失败：${describeSpecCurationError(err)}`, 'error');
  } finally {
    ps.initializing = false;
    renderProjectSpecsSection();
  }
  await refreshProjectSpecs({ silent: true });
}

export function handleInitProjectSpecs() {
  return runProjectSpecsInitialization(false);
}

export function handleSyncPluginSpecTemplates() {
  return runProjectSpecsInitialization(true);
}

export async function openProjectSpecInEditor(relPath, baseDir = '') {
  const rawPath = String(relPath || '').trim();
  const normalized = rawPath.replace(/\\/g, '/');
  if (/(^|\/)(?:\.agent-tower\/spec\/)?00-plugin(?:\/|$)/.test(normalized)) {
    showToast('内置规范模板为只读，不可直接编辑；如需更新请点「模板与归档 → 更新内置规范模板」', 'info');
    return false;
  }
  if (!rawPath || normalized.split('/').includes('..') || /^[a-zA-Z]:\//.test(normalized) || normalized.startsWith('/') || rawPath.startsWith('file://')) {
    showToast('规范路径为空、越界或使用绝对路径，已拒绝打开', 'info');
    return false;
  }
  const fullPath = baseDir
    ? `${String(baseDir).replace(/[\\/]+$/, '')}/${rawPath.replace(/^(\.[\\/])+/, '').replace(/^[\\/]+/, '')}`
    : rawPath;
  if (globalThis.window?.sidecar?.ui?.toggleAuxPane) {
    try {
      await globalThis.window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: pathToFileUri(fullPath) });
      showToast(`已在宿主编辑器打开 ${shortenPath(rawPath)}（保存后可点 ↻ 刷新）`, 'success');
      return true;
    } catch (err) {
      showToast(`宿主编辑器打开失败：${describeRpcError(err)}`, 'error');
      return false;
    }
  }
  const ok = await copyPlainText(fullPath);
  showToast(ok ? `独立浏览器模式：已复制规范路径 ${fullPath}` : `独立浏览器模式：复制失败，规范路径 ${fullPath}`, ok ? 'success' : 'error');
  return ok;
}

/** 点开 / 收起单条规范；首次展开时懒加载只读正文（listProjectSpecs + includeBody）。 */
export function toggleProjectSpec(specKey) {
  const ps = state.projectSpecs;
  if (!specKey) return;
  ps.openKey = ps.openKey === specKey ? '' : specKey;
  ps.bodyError = '';
  renderProjectSpecsSection();
  if (ps.openKey) void loadProjectSpecBody(specKey);
}

async function loadProjectSpecBody(specKey) {
  const ps = state.projectSpecs;
  if (ps.bodies[specKey] || ps.bodyLoading === specKey) return;
  const key = runtimeCacheScopeKey();
  const bodies = ps.bodies;
  ps.bodyLoading = specKey;
  renderProjectSpecsSection();
  try {
    const res = await rpcCall('listProjectSpecs', { specId: specKey, includeBody: true });
    if (bodies === ps.bodies && runtimeCacheScopeKey() === key) {
      // 插件自带条目由 res.pluginSpecs 返回；后端暂未带 body 时详情回退为内存模板说明
      const found = allProjectSpecs(res).find((s) => s.key === specKey);
      if (found) ps.bodies[specKey] = found;
      else if (ps.openKey === specKey) ps.bodyError = describeRpcError({ code: 'SPEC_NOT_FOUND' });
    }
  } catch (err) {
    if (bodies === ps.bodies && runtimeCacheScopeKey() === key && ps.openKey === specKey) ps.bodyError = describeRpcError(err);
  } finally {
    if (bodies === ps.bodies && ps.bodyLoading === specKey) ps.bodyLoading = '';
    renderProjectSpecsSection();
  }
}

function projectSpecList(data) {
  return (Array.isArray(data?.specs) ? data.specs : []).filter((s) => s && typeof s === 'object' && s.key);
}

const PLUGIN_SPEC_DIR = '.agent-tower/spec/00-plugin';

function pluginSpecList(data) {
  return (Array.isArray(data?.pluginSpecs) ? data.pluginSpecs : [])
    .filter((s) => s && typeof s === 'object' && s.key)
    .map((s) => ({ ...s, kind: 'plugin', relPath: s.relPath || `${PLUGIN_SPEC_DIR}/${s.id || String(s.key).replace(/^plugin\//, '')}.md` }));
}

function allProjectSpecs(data) {
  return [...pluginSpecList(data), ...projectSpecList(data)];
}

function specKindLabel(kind) {
  return kind === 'plugin' ? '插件自带' : SPEC_KIND_LABELS[kind] || kind || '规范';
}

function specScopesText(spec, limit = 2) {
  const scopes = Array.isArray(spec.scopes) ? spec.scopes.map(String).filter(Boolean) : [];
  if (!scopes.length) return '';
  return scopes.slice(0, limit).join(', ') + (scopes.length > limit ? ` +${scopes.length - limit}` : '');
}

function renderSpecWarningsHtml(warnings, cls = 'spec-warn-list') {
  const list = (Array.isArray(warnings) ? warnings : []).filter((w) => w && typeof w === 'object');
  if (!list.length) return '';
  return `<ul class="${cls}" role="alert">${list.map((w) => `<li><strong>${escapeHtml(SPEC_WARNING_LABELS[w.code] || w.code || '告警')}</strong>${w.key ? ` <code>${escapeHtml(w.key)}</code>` : ''}${w.message ? `：${escapeHtml(w.message)}` : ''}</li>`).join('')}</ul>`;
}

function renderProjectSpecRowHtml(spec, open) {
  const key = String(spec.key);
  const kind = specKindLabel(spec.kind);
  const warnCount = Array.isArray(spec.warnings) ? spec.warnings.length : 0;
  const scopes = specScopesText(spec);
  return `<button type="button" class="ps-row-btn" data-spec-open="${escapeHtml(key)}" data-fk="ps:${escapeHtml(key)}" aria-expanded="${open}" title="${escapeHtml(spec.relPath || key)}">
      <span class="spec-kind-tag" data-kind="${escapeHtml(spec.kind)}">${escapeHtml(kind)}</span>
      <span class="ps-row-name">${escapeHtml(spec.title || spec.id || key)}</span>
      ${spec.required ? '<span class="spec-req-tag">必读</span>' : ''}
      ${scopes ? `<span class="ps-row-scope">${escapeHtml(scopes)}</span>` : ''}
      <span class="spec-meta-faint">${escapeHtml(formatSpecBytes(spec.bytes))}</span>
      ${warnCount ? `<span class="spec-tier-tag is-danger">${warnCount} 条提示</span>` : ''}
    </button>`;
}

function renderProjectSpecDetailHtml(spec) {
  const ps = state.projectSpecs;
  const full = ps.bodies[spec.key] || spec;
  const chips = (arr) => (Array.isArray(arr) ? arr : []).map(String).filter(Boolean).map((x) => `<code class="ps-chip">${escapeHtml(x)}</code>`).join('');
  const scopes = chips(full.scopes);
  const tags = chips(full.tags);
  const plugin = spec.kind === 'plugin';
  let bodyHtml = '';
  if (typeof full.body === 'string') {
    bodyHtml = full.body.trim() ? `<pre class="ps-body-pre">${escapeHtml(full.body)}</pre>` : '<p class="ps-muted">正文为空</p>';
  } else if (ps.bodyLoading === spec.key) {
    bodyHtml = '<p class="ps-muted">正文加载中…</p>';
  } else if (plugin) {
    // 后端未随 pluginSpecs 返回 body 时的回退说明（不报错）
    bodyHtml = `<p class="ps-muted">路径: ${escapeHtml(full.relPath || spec.relPath)} · 由插件内存模板实时装配注入</p>`;
  } else if (ps.bodyError && ps.openKey === spec.key) {
    bodyHtml = `<p class="ps-muted is-error">正文加载失败：${escapeHtml(ps.bodyError)}</p>`;
  }
  const scopeHint = plugin ? '按角色自动注入塔台外部子 Agent' : '未限定（仅点名 / 关键词命中）';
  const relPath = full.relPath || spec.relPath || '';
  const baseDir = ps.data?.workspace || getEffectiveCwd() || '';
  const hasHostEditor = Boolean(globalThis.window?.sidecar?.ui?.toggleAuxPane);
  const toolbar = plugin
    ? '<div class="ps-detail-toolbar is-readonly" data-spec-readonly="plugin"><span class="ps-lock-badge">只读模板</span><span class="ps-lock-hint">内置只读模板</span></div>'
    : `<div class="ps-detail-toolbar" data-spec-actions="${escapeHtml(spec.key)}"><button type="button" class="ghost-xs-btn ps-open-editor-btn" data-spec-open-editor="${escapeHtml(relPath)}" data-base-dir="${escapeHtml(baseDir)}" data-fk="ps-edit:${escapeHtml(spec.key)}">${hasHostEditor ? '在编辑器中打开' : '复制规范路径'}</button><span class="ps-lock-hint">保存后点 ↻ 刷新</span></div>`;
  return `<div class="ps-detail">
      ${full.summary ? `<p class="ps-summary-text">${escapeHtml(full.summary)}</p>` : ''}
      <dl class="ps-kv">
        <dt>路径</dt><dd><code>${escapeHtml(full.relPath || spec.relPath || spec.key)}</code></dd>
        <dt>范围</dt><dd>${scopes || `<span class="ps-muted">${scopeHint}</span>`}</dd>
        ${tags ? `<dt>标签</dt><dd>${tags}</dd>` : ''}
      </dl>
      ${toolbar}
      ${renderSpecWarningsHtml(full.warnings)}
      ${bodyHtml}
    </div>`;
}

/** 全局「插件角色底线模板」底部轻量状态行。 */
export function renderPluginSpecTemplateSection() {
  const summary = document.getElementById('plugin-spec-template-summary');
  if (!summary) return;
  const ps = state.projectSpecs;
  const data = ps.loadedForWorkspace === runtimeCacheScopeKey() ? ps.data : null;
  const n = pluginSpecList(data).length || 5;
  const text = `内置 ${n} 项标准角色规范模板（只读，自动生效）`;
  if (summary.textContent !== text) summary.textContent = text;
}

/** 「模板与归档」中的更新内置规范模板按钮：仅本项目接入规范时可用。 */
function renderPluginMirrorSyncButton(data, unbound, specOn) {
  const syncBtn = document.getElementById('btn-sync-plugin-spec-templates');
  if (!syncBtn) return;
  const ps = state.projectSpecs;
  syncBtn.hidden = !specOn;
  syncBtn.disabled = unbound || !specOn || ps.loading || ps.initializing;
  syncBtn.setAttribute('aria-busy', String(ps.initializing));
  const label = ps.initializing ? '更新中…' : '更新内置规范模板';
  if (syncBtn.textContent !== label) syncBtn.textContent = label;
  syncBtn.title = unbound
    ? '当前未绑定项目目录'
    : data?.pluginMirrorUpToDate === true
      ? '内置规范模板已是最新（再次更新不会改动业务与编码规范）'
      : '将最新内置角色规范模板更新到本项目 00-plugin/；已有业务与编码规范保留不动';
}

/** 本项目规范接入总开关：只改属性与类名，不覆盖轨道节点。 */
function renderSpecEnabledSwitch(specOn, unbound) {
  const sw = document.getElementById('btn-project-spec-enabled');
  if (!sw) return;
  const busy = state.specCurationUi.busy === 'enable';
  sw.setAttribute('aria-checked', String(specOn));
  sw.classList.toggle('is-on', specOn);
  sw.disabled = unbound || Boolean(state.specCurationUi.busy);
  sw.setAttribute('aria-busy', String(busy));
  sw.title = unbound ? '当前未绑定项目目录' : specOn ? '本项目已接入项目规范（点击停用：仅停止注入与维护，不搬动任何文件）' : '本项目未接入项目规范（点击开启）';
}

/** 停用横幅 + 归档 / 恢复按钮（二次确认文案随 armed 态切换）。 */
function renderSpecArchiveRow(data, specOn, unbound) {
  const row = document.getElementById('project-specs-state-row');
  if (!row) return;
  const cur = currentSpecCuration();
  const archive = cur.archive || {};
  const ui = state.specCurationUi;
  const busy = Boolean(ui.busy);
  const hasSpecs = projectSpecList(data).some((s) => s.kind === 'business' || s.kind === 'coding');
  const canArchive = !unbound && !archive.exists && (specOn ? hasSpecs || archive.hasActiveSpecs : archive.hasActiveSpecs || hasSpecs);
  const canRestore = !unbound && archive.exists;
  const setBtn = (id, show, idleLabel, busyKey, confirmKey) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    const armed = (state.pendingConfirms.get(confirmKey) || 0) > Date.now();
    btn.hidden = !show;
    btn.disabled = busy;
    btn.classList.toggle('is-armed', armed);
    btn.setAttribute('aria-busy', String(ui.busy === busyKey));
    const label = ui.busy === busyKey ? '处理中…' : armed ? `确认${idleLabel}？` : idleLabel;
    if (btn.textContent !== label) btn.textContent = label;
  };
  setBtn('btn-archive-project-specs', canArchive, '归档', 'archive', 'spec-archive');
  setBtn('btn-restore-project-specs', canRestore, '恢复归档', 'restore', 'spec-restore');
  setBtn('btn-restore-enable-project-specs', canRestore && !specOn, '恢复并开启', 'restore-enable', 'spec-restore-enable');
  const banner = document.getElementById('project-specs-disabled-banner');
  if (banner) banner.hidden = specOn || unbound;
  const hint = document.getElementById('project-specs-archive-hint');
  let hintText = '';
  if (!unbound && archive.exists) {
    hintText = `已归档 ${archive.fileCount || 0} 篇至 .agent-tower/spec-archive/${archive.archivedAt ? ` · ${formatTimeShort(archive.archivedAt)}` : ''}`;
    if (archive.conflictPaths?.length) hintText += ` · ${archive.conflictPaths.length} 处同名冲突需先处理后再恢复`;
  }
  if (hint) {
    if (hint.textContent !== hintText) hint.textContent = hintText;
    hint.hidden = !hintText;
  }
  row.classList.toggle('is-disabled', !specOn && !unbound);
  row.hidden = (banner ? banner.hidden : true) && (hint ? hint.hidden : true);
}

export function renderProjectSpecsSection() {
  const ps = state.projectSpecs;
  const current = ps.loadedForWorkspace === runtimeCacheScopeKey();
  const data = current ? ps.data : null;
  const unbound = specCurationUnbound();
  const specOn = isProjectSpecEnabled();
  renderPluginSpecTemplateSection();
  renderSpecEnabledSwitch(specOn, unbound);
  renderPluginMirrorSyncButton(data, unbound, specOn);
  renderSpecArchiveRow(data, specOn, unbound);
  // 本项目未接入：折叠自动维护 / ✨ 维护规范 / 配额栏 / 规范清单
  const autoWrap = document.getElementById('spec-curation-auto-wrap');
  if (autoWrap) autoWrap.hidden = !specOn;
  const trigBtn = document.getElementById('btn-spec-curation-trigger');
  if (trigBtn) trigBtn.hidden = !specOn;
  const quota = document.getElementById('project-specs-quota-bar');
  if (quota) quota.hidden = false;
  const summary = document.getElementById('project-specs-summary');
  if (!summary) return;
  const counts = data?.counts || {};
  const num = (v) => Math.max(0, Number(v) || 0);
  const warnings = Array.isArray(data?.warnings) ? data.warnings : [];
  const plugins = pluginSpecList(data);
  let html;
  if (!specOn && !unbound) {
    html = `项目规范 <span class="rc-sub">未接入 · 仅生效 ${num(counts.plugin ?? plugins.length) || 5} 套内置角色底线</span>`;
  } else if (data) {
    html = `插件自带 ${num(counts.plugin ?? plugins.length)} · 业务 ${num(counts.business)} · 编码 ${num(counts.coding)}`
      + (warnings.length ? ` <span class="ps-warn-count">· ${warnings.length} 条告警</span>` : '');
  } else if (current && ps.error) {
    html = '项目规范 <span class="rc-sub">读取失败</span>';
  } else {
    html = '项目规范 <span class="rc-sub">读取中…</span>';
  }
  if (summary.innerHTML !== html) summary.innerHTML = html;

  const busy = ps.loading || ps.initializing;
  const refreshBtn = document.getElementById('btn-refresh-project-specs');
  if (refreshBtn) refreshBtn.disabled = busy;
  // 免手动初始化：业务规范由主会话从用户拍板结论沉淀，不再引导生成空壳示例
  const initBtn = document.getElementById('btn-init-project-specs');
  if (initBtn) initBtn.hidden = true;
  renderSpecCurationSection();

  const body = document.getElementById('project-specs-body');
  if (!body) return;
  let inner = '';
  if (!specOn) {
    inner = '';
  } else if (current && ps.error && !data) {
    inner = `<p class="rc-hint is-error">读取失败：${escapeHtml(ps.error)}</p>`;
  } else if (data) {
    const warnHtml = renderSpecWarningsHtml(warnings, 'spec-warn-list ps-global-warn');
    const specs = projectSpecList(data);
    const groups = [
      { label: '[插件自带]', items: plugins, empty: '' },
      { label: '[业务规范]', items: specs.filter((s) => s.kind === 'business'), empty: '对话中拍板的业务规则由专职规范维护官只读提案、经你确认后沉淀至 01-business/' },
      { label: '[工程红线]', items: specs.filter((s) => s.kind === 'coding'), empty: '工程红线置于 02-coding/' },
    ];
    const open = groups.flatMap((g) => g.items).find((s) => s.key === ps.openKey) || null;
    // 窄栏：明细紧跟所在行原位展开；宽屏由右侧只读预览栏呈现（CSS 隐藏行内副本）
    const rowHtml = (s) => {
      const isOpen = open?.key === s.key;
      return `<li class="ps-item${isOpen ? ' is-open' : ''}">${renderProjectSpecRowHtml(s, isOpen)}${isOpen ? `<div class="ps-inline-detail">${renderProjectSpecDetailHtml(s)}</div>` : ''}</li>`;
    };
    const rows = groups.map((g) => `<li class="ps-group-head">${escapeHtml(g.label)}<span class="spec-meta-faint">${g.items.length}</span></li>`
      + (g.items.length ? g.items.map(rowHtml).join('') : g.empty ? `<li class="ps-group-empty">${escapeHtml(g.empty)}</li>` : '')).join('');
    const preview = open
      ? `<div class="ps-preview-head"><span class="spec-kind-tag" data-kind="${escapeHtml(open.kind)}">${escapeHtml(specKindLabel(open.kind))}</span><span class="ps-row-name">${escapeHtml(open.title || open.id || open.key)}</span></div>${renderProjectSpecDetailHtml(open)}`
      : '<p class="ps-muted ps-preview-empty">点击左侧规范查看摘要、适用范围与只读正文</p>';
    inner = `${warnHtml}<div class="ps-layout"><ul class="ps-list">${rows}</ul><aside class="ps-preview" aria-label="规范只读预览">${preview}</aside></div>`;
  }
  setHtmlKeepingFocus(body, inner);
  body.hidden = !inner;
}

/* ----- v0.3.0 可插拔项目规范：总开关与双向手动归档 / 恢复（全部经 Studio 专用 specCuration RPC） ----- */
/** 回执优先采用服务端 curation 快照；未回传时按动作结果做最小乐观合并（含 specEnabled / archive）。 */
function absorbSpecToggleReply(res, patch) {
  if (res?.curation && applySpecCurationPayload(res.curation)) {
    absorbSpecListState(res);
    return;
  }
  const next = { ...patch };
  if (typeof res?.specEnabled === 'boolean') next.specEnabled = res.specEnabled;
  if (res?.archive && typeof res.archive === 'object') next.archive = res.archive;
  if (typeof res?.autoTrigger === 'boolean') next.autoTrigger = res.autoTrigger;
  applySpecCurationPayload({ ...currentSpecCuration(), workspace: res?.workspace || currentSpecCuration().workspace || specCurationWorkspace(), ...next });
}

/** 切换后统一刷新：列表 / 配额 / 阵容页维护组与成员页提醒。 */
async function afterSpecStateChange() {
  const ps = state.projectSpecs;
  ps.bodies = {};
  ps.openKey = '';
  await refreshProjectSpecs({ silent: true });
}

export async function toggleProjectSpecEnabled() {
  const ui = state.specCurationUi;
  if (ui.busy) return false;
  if (specCurationUnbound()) {
    showToast('当前未绑定项目目录，无法切换本项目规范', 'info');
    return false;
  }
  const next = !isProjectSpecEnabled();
  ui.busy = 'enable';
  ui.triggerOpen = false;
  rerenderSpecCuration();
  try {
    const res = await rpcCall('specCuration', { action: 'setEnabled', ...specCurationParams(), enabled: next });
    // 停用时服务端同步关闭自动维护并中断在途维护官
    absorbSpecToggleReply(res, next ? { specEnabled: true } : { specEnabled: false, autoTrigger: false, running: false, activeThreadId: null, activeRunId: null });
    showToast(next
      ? '已接入本项目规范：子 Agent 按需注入 .agent-tower/spec/ 业务与编码红线'
      : '已停用本项目规范：仅注入插件角色底线，零读写 .agent-tower/spec/（磁盘文件原样保留，可随时重新开启或归档）', 'success');
    await afterSpecStateChange();
    return true;
  } catch (err) {
    showToast(describeSpecCurationError(err), 'error');
    return false;
  } finally {
    ui.busy = '';
    state.pendingSettingsFocus = { keys: ['spec:enabled'] };
    rerenderSpecCuration();
  }
}

async function runSpecArchiveAction(kind) {
  const ui = state.specCurationUi;
  if (ui.busy) return false;
  if (specCurationUnbound()) {
    showToast('当前未绑定项目目录，无法归档 / 恢复项目规范', 'info');
    return false;
  }
  const archive = kind === 'archive';
  const enable = kind === 'restore-enable';
  const confirmKey = archive ? 'spec-archive' : enable ? 'spec-restore-enable' : 'spec-restore';
  const prompt = archive
    ? '再次点击确认归档：01-business/、02-coding/ 与 INDEX.md 将移入 .agent-tower/spec-archive/ 并停用本项目规范（可随时恢复）'
    : enable
      ? '再次点击确认：从 .agent-tower/spec-archive/ 恢复规范并重新接入本项目规范'
      : '再次点击确认：从 .agent-tower/spec-archive/ 恢复规范（保持当前开关状态）';
  if (!armOrConfirm(confirmKey, prompt)) {
    renderProjectSpecsSection();
    return false;
  }
  ui.busy = kind;
  rerenderSpecCuration();
  try {
    const params = archive
      ? { action: 'archive', ...specCurationParams() }
      : { action: 'restore', ...specCurationParams(), enableAfterRestore: enable };
    const res = await rpcCall('specCuration', params);
    const patch = archive
      ? { specEnabled: false, autoTrigger: false, archive: { exists: true, fileCount: Number(res?.fileCount ?? res?.archivedCount) || 0, archivedAt: Date.now(), hasActiveSpecs: false, conflictPaths: [] } }
      : { archive: { exists: false, fileCount: 0, archivedAt: 0, hasActiveSpecs: true, conflictPaths: [] }, ...(enable ? { specEnabled: true } : {}) };
    absorbSpecToggleReply(res, patch);
    showToast(archive
      ? '已归档本项目规范至 .agent-tower/spec-archive/（可随 Git 提交，随时可恢复），本项目规范已停用'
      : enable ? '已恢复归档并重新接入本项目规范' : '已恢复归档至 .agent-tower/spec/（开关状态保持不变）', 'success');
    await afterSpecStateChange();
    return true;
  } catch (err) {
    showToast(describeSpecCurationError(err), 'error');
    if (['SPEC_ARCHIVE_ALREADY_EXISTS', 'SPEC_ARCHIVE_NOT_FOUND', 'SPEC_RESTORE_CONFLICT', 'SPEC_ARCHIVE_EMPTY'].includes(err?.code)) void refreshSpecCurationStatus({ silent: true });
    return false;
  } finally {
    ui.busy = '';
    rerenderSpecCuration();
  }
}
export function handleArchiveProjectSpecs() {
  return runSpecArchiveAction('archive');
}
export function handleRestoreProjectSpecs(enableAfterRestore = false) {
  return runSpecArchiveAction(enableAfterRestore ? 'restore-enable' : 'restore');
}

/* ========================================================================
 * 12. v0.2.11 专职规范维护官：按项目双向联动自动开关、手动只读梳理与整组提案确认卡
 *     全部写操作只经 Studio 专用 specCuration RPC（不进 MCP 工具集）；本区严禁 <textarea>，单行输入一律 <input type="text">。
 * ======================================================================== */
const SPEC_CURATION_ERRORS = {
  CURATOR_ROSTER_EMPTY: '请在「成员与分工 → 规范维护官」勾选至少 1 名维护官',
  CURATOR_ALREADY_RUNNING: '本项目已有维护官在梳理中，请等待其完成后再试',
  SPEC_PROPOSAL_CONFLICT: '提案生成后规范文件已被外部修改（基线校验不一致），本提案已标记冲突、未写入任何文件；请重新发起维护',
  CURATOR_FEEDBACK_REQUIRED: '请先填写打回修改意见',
  INVALID_SPEC_LIMITS: '规范上限无效：单篇需为 1～8 KB 整数，总上限需为 8～128 KB 整数且不低于单篇的 2 倍',
  INVALID_SPEC_CURATION_ACTION: '规范维护操作无效（守护进程版本可能过旧，请升级后重试）',
  SPEC_DISABLED_FOR_PROJECT: '本项目未开启项目规范（Spec）：请先在「项目规范」打开「接入项目规范」开关',
  SPEC_ARCHIVE_PENDING_PROPOSAL: '本项目还有待确认的规范维护提案：请先确认或放弃提案后再归档',
  SPEC_ARCHIVE_ALREADY_EXISTS: '本项目已有归档（.agent-tower/spec-archive/），请先恢复或手动清理旧归档后再归档',
  SPEC_ARCHIVE_EMPTY: '本项目暂无可归档的业务 / 编码规范',
  SPEC_ARCHIVE_BUSY: '规范文件正被其他程序占用（已重试 3 次），请关闭占用的编辑器或进程后重试',
  SPEC_ARCHIVE_NOT_FOUND: '未找到本项目规范归档（.agent-tower/spec-archive/），可能已被恢复或删除',
  SPEC_ARCHIVE_CORRUPTED: '归档校验失败（manifest.json 摘要不一致），为安全起见未恢复任何文件，请检查归档目录',
  SPEC_RESTORE_CONFLICT: '恢复冲突：.agent-tower/spec/ 下已存在同名规范文件，为避免覆盖未恢复任何文件，请先处理冲突文件',
};
const SPEC_CURATION_SOURCES = { manual: '手动触发', auto: '自动维护', delegate: '主会话代调', host_main: '主会话提案' };

function extractCurationHostPrompt(res) {
  const list = Array.isArray(res?.hostActions) ? res.hostActions : [];
  const prompts = list
    .map((item) => (typeof item === 'string' ? item : String(item?.hostPrompt || item?.prompt || '').trim()))
    .filter(Boolean);
  if (prompts.length) return prompts.join('\n\n');
  return String(res?.hostAction?.hostPrompt || res?.hostPrompt || '').trim();
}

async function relayCurationHostActions(res, kind = 'trigger') {
  const prompt = extractCurationHostPrompt(res);
  if (!prompt) {
    showToast(kind === 'revise' ? '已生成宿主重拟票据，请在当前主对话执行维护指令' : '已生成宿主维护票据，请在当前主对话执行维护指令', 'info');
    return 'failed';
  }
  const delivered = await relayToHostConversation(prompt);
  if (delivered === 'sent') {
    showToast(kind === 'revise' ? '已将修改意见发送至当前主对话重拟提案' : '已发送至当前主对话启动只读梳理，完成后提案会出现在本卡片待你确认', 'success');
  } else if (delivered === 'copied') {
    showToast(kind === 'revise' ? '已复制重拟维护指令，请粘贴到主对话执行' : '已复制维护指令，请粘贴到主对话执行', 'info');
  } else {
    showToast('未能自动发送维护指令至主对话，请手动在主对话触发规范维护', 'error');
  }
  return delivered;
}

export function describeSpecCurationError(err) {
  return SPEC_CURATION_ERRORS[err?.code] || describeRpcError(err);
}

function specCurationParams() {
  const workspace = specCurationWorkspace();
  return { cwd: getEffectiveCwd() || workspace || undefined, workspace: workspace || undefined };
}

function specCurationUnbound() {
  return state.conversationUnbound || !specCurationWorkspace();
}

/** 回执优先采用服务端 curation 快照；旧守护进程未回传时按动作结果做最小乐观合并。 */
function absorbSpecCurationReply(res, patch = null) {
  if (res?.curation && applySpecCurationPayload(res.curation)) return;
  if (patch) applySpecCurationPayload({ ...currentSpecCuration(), workspace: res?.workspace || currentSpecCuration().workspace, ...patch });
}

function rerenderSpecCuration() {
  renderSpecCurationSection();
  scheduleRender();
}

/** 复杂阵容页打开时补拉一次当前项目快照（Bootstrap / 项目规范列表已下发则跳过；旧守护进程不支持时静默）。 */
export function ensureSpecCurationStatus() {
  const ui = state.specCurationUi;
  const ws = specCurationWorkspace();
  const wsKey = projectPathKey(ws);
  if (!wsKey || state.conversationUnbound || ui.statusLoading || ui.statusLoadedFor === wsKey) return;
  void refreshSpecCurationStatus({ silent: true });
}

export async function refreshSpecCurationStatus({ silent = true } = {}) {
  const ui = state.specCurationUi;
  const ws = specCurationWorkspace();
  const wsKey = projectPathKey(ws);
  if (!wsKey || ui.statusLoading) return null;
  ui.statusLoading = true;
  try {
    const res = await rpcCall('specCuration', { action: 'status', ...specCurationParams() });
    if (projectPathKey(specCurationWorkspace()) === wsKey) absorbSpecCurationReply(res);
    return res;
  } catch (err) {
    if (!silent) showToast(`规范维护状态读取失败：${describeSpecCurationError(err)}`, 'error');
    return null;
  } finally {
    ui.statusLoading = false;
    // 无论成功与否本工作区只补拉一次，避免旧守护进程反复报错
    if (projectPathKey(specCurationWorkspace()) === wsKey) ui.statusLoadedFor = wsKey;
    rerenderSpecCuration();
  }
}

/**
 * 自动维护开关只在项目规范页提供。
 * 读写同一项目级 currentSpecCuration().autoTrigger（不进 toggleModeStage、不改 modeProfiles、不递增 presetRevision）。
 */
export async function toggleSpecCurationAuto() {
  const ui = state.specCurationUi;
  if (ui.busy) return;
  if (specCurationUnbound()) {
    showToast('当前未绑定项目目录，无法设置本项目自动维护', 'info');
    return;
  }
  if (!isProjectSpecEnabled()) {
    showToast(SPEC_CURATION_ERRORS.SPEC_DISABLED_FOR_PROJECT, 'info');
    return;
  }
  const on = currentSpecCuration().autoTrigger;
  if (!on && !preferredCuratorMember()) {
    showToast(SPEC_CURATION_ERRORS.CURATOR_ROSTER_EMPTY, 'error');
    return;
  }
  ui.busy = 'auto';
  rerenderSpecCuration();
  try {
    // 开启前确保阵容勾选已落盘（服务端以已保存的 enabledKeys 判定 CURATOR_ROSTER_EMPTY）
    const scope = runtimeCacheScopeKey();
    if (!on && (!(await ensurePresetsSaved()) || runtimeCacheScopeKey() !== scope)) return;
    const res = await rpcCall('specCuration', { action: 'setAuto', ...specCurationParams(), autoTrigger: !on });
    absorbSpecCurationReply(res, { autoTrigger: typeof res?.autoTrigger === 'boolean' ? res.autoTrigger : !on });
    showToast(!on ? '已开启本项目自动维护：宿主收口后有新改动时自动只读梳理' : '已关闭本项目自动维护（仍可手动点击「生成更新建议」）', 'success');
  } catch (err) {
    showToast(describeSpecCurationError(err), 'error');
  } finally {
    ui.busy = '';
    state.pendingSettingsFocus = { keys: ['curation:auto'] };
    rerenderSpecCuration();
  }
}

function syncSpecLimitInputs(cur = currentSpecCuration(), unbound = specCurationUnbound(), force = false) {
  const ui = state.specCurationUi;
  const singleEl = document.getElementById('inp-spec-single-kb');
  const totalEl = document.getElementById('inp-spec-total-kb');
  const usedEl = document.getElementById('spec-quota-used');
  const progressEl = document.getElementById('spec-quota-progress');
  if (singleEl) {
    singleEl.disabled = unbound || ui.busy === 'limits' || cur.specEnabled === false;
    if (force || document.activeElement !== singleEl) singleEl.value = String(cur.singleMaxKb);
  }
  if (totalEl) {
    totalEl.disabled = unbound || ui.busy === 'limits' || cur.specEnabled === false;
    if (force || document.activeElement !== totalEl) totalEl.value = String(cur.totalMaxKb);
  }
  if (usedEl) {
    const ps = state.projectSpecs;
    const data = ps.loadedForWorkspace && !unbound ? ps.data : null;
    if (data) {
      const usedBytes = Number.isFinite(Number(data.totalProjectBytes))
        ? Math.max(0, Number(data.totalProjectBytes))
        : (Array.isArray(data.specs) ? data.specs : [])
            .filter((s) => s && (s.kind === 'business' || s.kind === 'coding'))
            .reduce((sum, s) => sum + Math.max(0, Number(s.bytes) || 0), 0);
      const kbText = (usedBytes / 1024).toFixed(1).replace(/\.0$/, '');
      const text = `已用 ${kbText} KB`;
      if (usedEl.textContent !== text) usedEl.textContent = text;
      usedEl.classList.toggle('is-over', usedBytes > cur.totalMaxKb * 1024);
      usedEl.hidden = false;
      if (progressEl) {
        const pct = Math.min(100, Math.max(0, Math.round((usedBytes / (cur.totalMaxKb * 1024)) * 100)));
        progressEl.value = pct;
        progressEl.setAttribute('value', String(pct));
      }
    } else {
      usedEl.textContent = '';
      usedEl.classList.remove('is-over');
      usedEl.hidden = true;
      if (progressEl) {
        progressEl.value = 0;
        progressEl.setAttribute('value', '0');
      }
    }
  }
}

/** 按项目独立保存单篇规范上限（1～8 KB）与总存量上限（8～128 KB，至少为单篇的 2 倍）。 */
export async function saveSpecCurationLimits(changedField = '', rawSingle, rawTotal) {
  const ui = state.specCurationUi;
  if (ui.busy) return false;
  if (specCurationUnbound()) {
    showToast('当前未绑定项目目录，无法设置本项目规范上限', 'info');
    syncSpecLimitInputs(currentSpecCuration(), true, true);
    return false;
  }
  if (!isProjectSpecEnabled()) {
    showToast(SPEC_CURATION_ERRORS.SPEC_DISABLED_FOR_PROJECT, 'info');
    return false;
  }
  const cur = currentSpecCuration();
  const sStr = String(rawSingle ?? document.getElementById('inp-spec-single-kb')?.value ?? '').trim();
  const tStr = String(rawTotal ?? document.getElementById('inp-spec-total-kb')?.value ?? '').trim();
  const single = Number(sStr);
  let total = Number(tStr);
  if (!sStr || !Number.isInteger(single) || single < 1 || single > 8) {
    showToast('单篇规范上限需为 1～8 KB 的整数', 'error');
    syncSpecLimitInputs(cur, false, true);
    return false;
  }
  if (!tStr || !Number.isInteger(total) || total < 8 || total > 128) {
    showToast('项目规范总上限需为 8～128 KB 的整数', 'error');
    syncSpecLimitInputs(cur, false, true);
    return false;
  }
  if (total < single * 2) {
    if (changedField === 'single') {
      total = Math.min(128, Math.max(8, single * 2));
    } else {
      showToast(`项目规范总上限（${total} KB）至少需为单篇上限（${single} KB）的 2 倍`, 'error');
      syncSpecLimitInputs(cur, false, true);
      return false;
    }
  }
  if (single === cur.singleMaxKb && total === cur.totalMaxKb) {
    syncSpecLimitInputs(cur, false, true);
    return false;
  }
  ui.busy = 'limits';
  syncSpecLimitInputs(cur, false, false);
  try {
    const res = await rpcCall('specCuration', { action: 'setLimits', ...specCurationParams(), singleMaxKb: single, totalMaxKb: total });
    absorbSpecCurationReply(res, { singleMaxKb: single, totalMaxKb: total });
    syncSpecLimitInputs(currentSpecCuration(), false, true);
    await refreshProjectSpecs({ silent: true });
    showToast(`已更新本项目规范上限：单篇 ${single} KB · 总上限 ${total} KB`, 'success');
    return true;
  } catch (err) {
    showToast(describeSpecCurationError(err), 'error');
    syncSpecLimitInputs(currentSpecCuration(), false, true);
    return false;
  } finally {
    ui.busy = '';
    rerenderSpecCuration();
  }
}

export function toggleSpecCurationTriggerBar(force) {
  const ui = state.specCurationUi;
  const cur = currentSpecCuration();
  if (cur.running || ui.busy === 'trigger') return;
  if (!isProjectSpecEnabled()) {
    ui.triggerOpen = false;
    showToast(SPEC_CURATION_ERRORS.SPEC_DISABLED_FOR_PROJECT, 'info');
    rerenderSpecCuration();
    return;
  }
  ui.triggerOpen = typeof force === 'boolean' ? force : !ui.triggerOpen;
  if (ui.triggerOpen) state.pendingSettingsFocus = { keys: ['curation:note'] };
  rerenderSpecCuration();
}

/** 单行输入只写状态仓（输入框聚焦期间配置页暂停重绘，失焦后补渲染时以 state 回填 value）。 */
export function updateSpecCurationDraft(field, value) {
  const ui = state.specCurationUi;
  if (field === 'note') ui.note = String(value ?? '').slice(0, 300);
  else if (field === 'feedback') ui.feedback = String(value ?? '').slice(0, 500);
}

function releaseCurationFocus() {
  const ae = document.activeElement;
  if (ae && ae.closest?.('#spec-curation-panel')) ae.blur();
}

/** 启动只读梳理：direct / relay / complex 任一模式均可（服务端豁免派发总闸，走 resolveCuratorTarget）。 */
export async function submitSpecCurationTrigger() {
  const ui = state.specCurationUi;
  const cur = currentSpecCuration();
  if (ui.busy || cur.running) return false;
  if (specCurationUnbound()) {
    showToast('当前未绑定项目目录，无法发起规范维护', 'info');
    return false;
  }
  if (!isProjectSpecEnabled()) {
    showToast(SPEC_CURATION_ERRORS.SPEC_DISABLED_FOR_PROJECT, 'info');
    return false;
  }
  const curator = preferredCuratorMember();
  if (!curator) {
    showToast(SPEC_CURATION_ERRORS.CURATOR_ROSTER_EMPTY, 'error');
    return false;
  }
  releaseCurationFocus();
  ui.busy = 'trigger';
  rerenderSpecCuration();
  try {
    const scope = runtimeCacheScopeKey();
    if (!(await ensurePresetsSaved()) || runtimeCacheScopeKey() !== scope) return false;
    const note = ui.note.trim();
    const res = await rpcCall('specCuration', { action: 'trigger', ...specCurationParams(), conversationId: getEffectiveConversationId() || undefined, note: note || undefined });
    const hasHostActions = Array.isArray(res?.hostActions) && res.hostActions.length > 0;
    const awaitingHost = res?.status === 'waiting_host_dispatch' || hasHostActions;
    absorbSpecCurationReply(res, {
      running: true,
      awaitingHost,
      activeHandoffId: res?.handoffId || null,
      activeExecutorKind: awaitingHost ? 'antigravity_subagent' : null,
      activeThreadId: res?.threadId || null,
      activeRunId: res?.runId || null,
    });
    ui.note = '';
    ui.watchRun = '';
    ui.triggerOpen = false;
    if (hasHostActions) {
      await relayCurationHostActions(res, 'trigger');
    } else {
      showToast(`已启动只读梳理（${curator.label || curator.key}），完成后提案会出现在本卡片待你确认`, 'success');
    }
    return true;
  } catch (err) {
    showToast(describeSpecCurationError(err), 'error');
    if (err?.code === 'CURATOR_ALREADY_RUNNING') void refreshSpecCurationStatus({ silent: true });
    return false;
  } finally {
    ui.busy = '';
    rerenderSpecCuration();
  }
}

function actionableProposalById(proposalId) {
  const p = actionableSpecProposal(currentSpecCuration());
  return p && p.id === proposalId ? p : null;
}

/** 整组确认落盘（预检未通过或冲突时禁用）：服务端 CAS 基线校验后原子写入并刷新 INDEX.md / 00-plugin 镜像。 */
export async function confirmSpecProposal(proposalId) {
  const ui = state.specCurationUi;
  const proposal = actionableProposalById(proposalId);
  if (!proposal || ui.busy) return false;
  if (proposal.status !== 'pending' || !proposal.preflightOk) {
    showToast(proposal.status === 'conflict' ? SPEC_CURATION_ERRORS.SPEC_PROPOSAL_CONFLICT : '提案预检未通过，不能确认落盘：请打回修改或放弃', 'error');
    return false;
  }
  ui.busy = 'confirm';
  rerenderSpecCuration();
  try {
    const res = await rpcCall('specCuration', { action: 'confirm', proposalId, ...specCurationParams() });
    absorbSpecCurationReply(res, { pendingProposal: null, recentProposals: [] });
    showToast(`已确认更新 ${proposal.changes.length} 处项目规范，INDEX.md 已同步刷新`, 'success');
    const ps = state.projectSpecs;
    ps.bodies = {};
    await refreshProjectSpecs({ silent: true });
    return true;
  } catch (err) {
    showToast(describeSpecCurationError(err), 'error');
    if (err?.code === 'SPEC_PROPOSAL_CONFLICT') void refreshSpecCurationStatus({ silent: true });
    return false;
  } finally {
    ui.busy = '';
    rerenderSpecCuration();
  }
}

export function toggleSpecProposalRevise(force) {
  const ui = state.specCurationUi;
  if (ui.busy) return;
  ui.reviseOpen = typeof force === 'boolean' ? force : !ui.reviseOpen;
  if (ui.reviseOpen) state.pendingSettingsFocus = { keys: ['curation:feedback'] };
  else {
    ui.feedback = '';
    releaseCurationFocus();
  }
  rerenderSpecCuration();
}

/** 带修改意见打回：旧卡标 superseded，服务端续聊原维护官重拟（新提案到达前显示梳理中）。 */
export async function submitSpecProposalRevise(proposalId) {
  const ui = state.specCurationUi;
  const proposal = actionableProposalById(proposalId);
  if (!proposal || ui.busy) return false;
  const feedback = ui.feedback.trim();
  if (!feedback) {
    showToast(SPEC_CURATION_ERRORS.CURATOR_FEEDBACK_REQUIRED, 'error');
    state.pendingSettingsFocus = { keys: ['curation:feedback'] };
    rerenderSpecCuration();
    return false;
  }
  releaseCurationFocus();
  ui.busy = 'revise';
  rerenderSpecCuration();
  try {
    const res = await rpcCall('specCuration', { action: 'revise', proposalId, feedback, ...specCurationParams() });
    const hasHostActions = Array.isArray(res?.hostActions) && res.hostActions.length > 0;
    const awaitingHost = res?.status === 'waiting_host_dispatch' || hasHostActions;
    absorbSpecCurationReply(res, {
      pendingProposal: null,
      recentProposals: [],
      running: true,
      awaitingHost,
      activeHandoffId: res?.handoffId || null,
      activeExecutorKind: awaitingHost ? (res?.activeExecutorKind || 'antigravity_subagent') : null,
      activeThreadId: res?.threadId || (awaitingHost ? null : proposal.threadId || null),
      activeRunId: res?.runId || null,
    });
    ui.feedback = '';
    ui.watchRun = '';
    ui.reviseOpen = false;
    if (hasHostActions) {
      await relayCurationHostActions(res, 'revise');
    } else {
      showToast('已打回修改意见，原维护官正在按意见重拟提案', 'success');
    }
    return true;
  } catch (err) {
    showToast(describeSpecCurationError(err), 'error');
    return false;
  } finally {
    ui.busy = '';
    rerenderSpecCuration();
  }
}

/** 整组放弃（二次确认）：零 Token 结单，不调用模型。 */
export async function dismissSpecProposal(proposalId) {
  const ui = state.specCurationUi;
  const proposal = actionableProposalById(proposalId);
  if (!proposal || ui.busy) return false;
  if (!armOrConfirm(`spec-proposal-dismiss:${proposalId}`, '再次点击「确认放弃」整组丢弃本提案（不写入任何规范文件）')) {
    renderSpecCurationSection();
    return false;
  }
  ui.busy = 'dismiss';
  rerenderSpecCuration();
  try {
    const res = await rpcCall('specCuration', { action: 'dismiss', proposalId, ...specCurationParams() });
    absorbSpecCurationReply(res, { pendingProposal: null, recentProposals: [] });
    showToast('已放弃本次规范维护提案（未写入任何文件）', 'success');
    return true;
  } catch (err) {
    showToast(describeSpecCurationError(err), 'error');
    return false;
  } finally {
    ui.busy = '';
    rerenderSpecCuration();
  }
}

/** 取消未认领的宿主原生维护票据（或未提交的主会话维护锁），释放等待态。 */
export async function cancelSpecCurationTicket() {
  const ui = state.specCurationUi;
  const cur = currentSpecCuration();
  if (ui.busy || !(cur.awaitingHost || cur.running && cur.activeExecutorKind === 'host_main')) return false;
  if (specCurationUnbound()) {
    showToast('当前未绑定项目目录，无法取消维护等待', 'info');
    return false;
  }
  ui.busy = 'cancel-ticket';
  rerenderSpecCuration();
  try {
    const res = await rpcCall('specCuration', { action: 'cancelTicket', ...specCurationParams(), runId: cur.activeRunId || undefined });
    if (res?.cancelled === false) {
      absorbSpecCurationReply(res);
      showToast('维护状态已变化，请查看当前进度', 'info');
      return false;
    }
    absorbSpecCurationReply(res, {
      running: false,
      awaitingHost: false,
      activeHandoffId: null,
      activeExecutorKind: null,
      activeRunId: null,
    });
    showToast('已取消宿主规范维护等待', 'success');
    return true;
  } catch (err) {
    showToast(describeSpecCurationError(err), 'error');
    return false;
  } finally {
    ui.busy = '';
    rerenderSpecCuration();
  }
}

export function setSpecCurationDetailOpen(key, open) {
  const set = state.specCurationUi.openDetails;
  if (!key) return;
  if (open) set.add(key);
  else set.delete(key);
}

/** 待办提醒「前往确认」：切到配置页「项目规范与缓存」并把规范维护提案区滚入视野（等 setActiveView 的置顶复位之后）。 */
export function revealSpecCurationPanel() {
  const scrollIn = () => document.getElementById('spec-curation-panel')?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  requestAnimationFrame(() => requestAnimationFrame(scrollIn));
}

/**
 * 自愈兜底（零定时轮询）：维护官线程已完结而快照仍显示梳理中（例如 spec_curation_updated 事件丢失）时，
 * 按 activeRunId / threadId 各补拉一次 status。
 */
function selfHealSpecCurationRunning(cur) {
  const ui = state.specCurationUi;
  if (!cur.running || !cur.activeThreadId || ui.statusLoading) return;
  const t = state.threadsMap.get(cur.activeThreadId);
  if (!t || isStatusActive(t.status)) return;
  const mark = `${cur.activeThreadId}:${cur.activeRunId || ''}:${Number(t.updatedAt) || 0}`;
  if (ui.watchRun === mark) return;
  ui.watchRun = mark;
  void refreshSpecCurationStatus({ silent: true });
}

function curationTextBlock(label, text) {
  const v = String(text || '').trim();
  return `<dt>${escapeHtml(label)}</dt><dd>${v ? escapeHtml(v) : '<span class="ps-muted">（未说明）</span>'}</dd>`;
}

function curationDetailsHtml(key, summary, body) {
  const open = state.specCurationUi.openDetails.has(key);
  return `<details class="ps-curation-details" data-curation-details="${escapeHtml(key)}"${open ? ' open' : ''}><summary>${escapeHtml(summary)}</summary><pre class="ps-curation-pre">${escapeHtml(body)}</pre></details>`;
}

function renderCurationChangeHtml(c, i) {
  const op = SPEC_CURATION_CHANGE_LABELS[c.action] || c.action;
  const bytes = c.bodyBytes == null ? '' : `<span class="spec-meta-faint">正文 ${escapeHtml(formatSpecBytes(c.bodyBytes))}</span>`;
  const issues = c.preflightIssues.length
    ? `<ul class="spec-warn-list ps-curation-issues" role="alert">${c.preflightIssues.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>`
    : '';
  const diff = c.diffPreview ? curationDetailsHtml(`diff:${i}`, '查看 Diff', c.diffPreview) : '';
  const content = c.action !== 'delete' && c.content ? curationDetailsHtml(`content:${i}`, '查看完整新内容', c.content) : '';
  return `<li class="ps-curation-change" data-curation-change="${escapeHtml(c.action)}">
      <div class="ps-curation-change-head">
        <span class="ps-curation-op is-${escapeHtml(c.action)}">${escapeHtml(op)}</span>
        <code class="ps-curation-path" title="${escapeHtml(c.path)}">${escapeHtml(c.path || '（缺少路径）')}</code>
        ${bytes}
        ${c.preflightOk ? '' : '<span class="spec-tier-tag is-danger">预检未通过</span>'}
      </div>
      ${c.title ? `<p class="ps-curation-change-title">${escapeHtml(c.title)}</p>` : ''}
      <dl class="ps-curation-kv">
        ${curationTextBlock('为什么改', c.why)}
        ${curationTextBlock('具体改了什么', c.changeSummary)}
        ${curationTextBlock('合并或删减的原内容', c.mergedOrRemoved)}
        ${curationTextBlock('影响模块与守护测试', c.impactAndTests)}
      </dl>
      ${issues}${diff}${content}
    </li>`;
}

function renderSpecProposalCardHtml(p) {
  const ui = state.specCurationUi;
  const id = escapeHtml(p.id);
  const busy = Boolean(ui.busy);
  const isConflict = p.status === 'conflict';
  const specOn = isProjectSpecEnabled();
  const canConfirm = specOn && p.status === 'pending' && p.preflightOk;
  const issues = [
    ...(isConflict ? ['目标规范文件自提案生成后已被外部修改，请打回重拟或放弃'] : []),
    ...(p.parseError ? [`解析失败：${p.parseError}`] : []),
    ...p.preflightIssues,
  ];
  if (!p.changes.length && !p.parseError) issues.push('提案未包含任何规范变更');
  const badgeState = isConflict ? 'conflict' : p.preflightOk ? 'ok' : 'bad';
  const badgeText = isConflict ? '基线冲突' : p.preflightOk ? '预检通过' : '预检未通过';
  const confirmTitle = canConfirm
    ? '整组原子写入并刷新 INDEX.md（写入前校验文件未被外部改动）'
    : !specOn ? '本项目未开启项目规范，不能确认落盘（可放弃本提案）' : isConflict ? '文件已被外部修改，不能确认落盘' : '预检未通过，不能确认落盘';
  const armed = (state.pendingConfirms.get(`spec-proposal-dismiss:${p.id}`) || 0) > Date.now();
  const feedbackInputId = `inp-curation-feedback-${id}`;
  const revise = specOn
    ? `<div class="ps-curation-inline" data-curation-revise-bar>
        <label class="pool-field-lbl" for="${feedbackInputId}">修改建议</label>
        <input type="text" class="text-input ps-curation-input" data-curation-input="feedback" id="${feedbackInputId}" name="curation-feedback" data-fk="curation:feedback" data-at-draft value="${escapeHtml(ui.feedback)}" maxlength="500" autocomplete="off" placeholder="可选：哪里不满意或怎么改（如：删掉第 2 条、措辞再短些）" aria-label="打回修改意见"${busy ? ' disabled' : ''} />
      </div>`
    : '';
  return `<div class="ps-curation-card" data-spec-proposal="${id}" role="region" aria-label="规范维护提案待确认">
      <div class="ps-curation-card-head">
        <span class="ps-curation-title">规范维护提案 · 待确认</span>
        <span class="ps-curation-badge ${canConfirm ? 'is-ok' : 'is-bad'}" data-curation-preflight="${badgeState}">${badgeText}</span>
        <span class="spec-meta-faint">${p.changes.length} 处变更 · ${escapeHtml(SPEC_CURATION_SOURCES[p.triggerSource] || p.triggerSource)}${p.createdAt ? ` · ${escapeHtml(formatTimeShort(p.createdAt))}` : ''}</span>
      </div>
      ${p.summary ? `<p class="ps-curation-summary">${escapeHtml(p.summary)}</p>` : ''}
      ${issues.length ? `<ul class="spec-warn-list ps-curation-issues" role="alert">${issues.map((x) => `<li>${escapeHtml(x)}</li>`).join('')}</ul>` : ''}
      ${p.changes.length ? `<ol class="ps-curation-changes">${p.changes.map(renderCurationChangeHtml).join('')}</ol>` : ''}
      ${revise}
      <div class="ps-curation-actions">
        <button type="button" class="ghost-xs-btn is-accent" data-curation-confirm="${id}" data-fk="curation:confirm"${canConfirm && !busy ? '' : ' disabled'} title="${escapeHtml(confirmTitle)}">${ui.busy === 'confirm' ? '写入中…' : '确认写入'}</button>
        <button type="button" class="ghost-xs-btn" data-curation-revise-submit="${id}" data-fk="curation:revise-submit"${busy || !specOn ? ' disabled' : ''} title="${specOn ? '按上方填写的修改建议打回给维护官重新拟定' : '本项目未开启项目规范，不能打回重拟'}">${ui.busy === 'revise' ? '提交中…' : '按意见修改'}</button>
        <button type="button" class="ghost-xs-btn${armed ? ' is-armed danger-txt' : ''}" data-curation-dismiss="${id}" data-fk="curation:dismiss"${busy ? ' disabled' : ''}>${ui.busy === 'dismiss' ? '放弃中…' : armed ? '确认放弃？' : '放弃'}</button>
      </div>
    </div>`;
}

/** 项目规范顶部维护开关与提案确认区。 */
export function renderSpecCurationSection() {
  const ui = state.specCurationUi;
  const cur = currentSpecCuration();
  const activeProposal = actionableSpecProposal(cur);
  const unbound = specCurationUnbound();
  const awaitingHost = cur.awaitingHost === true;
  const running = cur.running || awaitingHost || ui.busy === 'trigger';
  const autoBtn = document.getElementById('btn-spec-curation-auto');
  if (autoBtn) {
    autoBtn.setAttribute('aria-checked', String(cur.autoTrigger));
    autoBtn.classList.toggle('is-on', cur.autoTrigger);
    autoBtn.disabled = unbound || ui.busy === 'auto' || !cur.specEnabled;
    autoBtn.setAttribute('aria-busy', String(ui.busy === 'auto'));
    autoBtn.title = unbound ? '当前未绑定项目目录' : cur.autoTrigger ? '本项目自动维护已开启（点击关闭）' : '本项目自动维护已关闭（点击开启）';
  }
  const trigBtn = document.getElementById('btn-spec-curation-trigger');
  if (trigBtn) {
    trigBtn.disabled = unbound || running || !cur.specEnabled;
    trigBtn.setAttribute('aria-busy', String(running));
    trigBtn.setAttribute('aria-expanded', String(ui.triggerOpen && !running));
    const label = awaitingHost ? '等待宿主…' : running ? '梳理中…' : '生成更新建议';
    if (trigBtn.textContent !== label) trigBtn.textContent = label;
  }
  syncSpecLimitInputs(cur, unbound, false);
  const panel = document.getElementById('spec-curation-panel');
  if (!panel) return;
  selfHealSpecCurationRunning(cur);
  const parts = [];
  const specOn = isProjectSpecEnabled();
  if (ui.triggerOpen && !running && !unbound && specOn) {
    parts.push(`<div class="ps-curation-inline" data-curation-trigger-bar>
        <input type="text" class="text-input ps-curation-input" data-curation-input="note" name="curation-note" data-fk="curation:note" data-at-draft value="${escapeHtml(ui.note)}" maxlength="300" autocomplete="off" placeholder="可选：补充本次想沉淀或删改的规范方向" aria-label="规范维护补充说明（可选）" />
        <button type="button" class="ghost-xs-btn is-accent" data-curation-trigger-submit data-fk="curation:trigger-submit"${ui.busy ? ' disabled' : ''}>启动只读梳理</button>
        <button type="button" class="ghost-xs-btn" data-curation-trigger-cancel data-fk="curation:trigger-cancel">取消</button>
      </div>`);
  }
  if (specOn && (awaitingHost || cur.running && cur.activeExecutorKind === 'host_main')) {
    parts.push(`<div class="ps-curation-status ps-curation-status--row" role="status" ${awaitingHost ? 'data-curation-awaiting-host' : 'data-curation-running'}>
        <span>${awaitingHost ? '等待宿主执行维护票据…' : '正在梳理规范，等待提交提案…'}</span>
        <button type="button" class="ghost-xs-btn" data-curation-cancel-ticket data-fk="curation:cancel-ticket"${ui.busy === 'cancel-ticket' ? ' disabled' : ''}>${ui.busy === 'cancel-ticket' ? '取消中…' : awaitingHost ? '取消等待' : '取消梳理'}</button>
      </div>`);
  } else if (running && specOn) {
    parts.push('<p class="ps-curation-status" role="status" data-curation-running>规范维护官只读梳理中…完成后提案会显示在这里，确认前不会改动任何规范文件</p>');
  } else if (!activeProposal && cur.lastNoChange && specOn) {
    parts.push(`<p class="ps-curation-status is-muted" role="status" data-curation-nochange>上次梳理结论：无需改动${cur.lastNoChange.reason ? ` · ${escapeHtml(cur.lastNoChange.reason)}` : ''}</p>`);
  }
  if (activeProposal) parts.push(renderSpecProposalCardHtml(activeProposal));
  const html = parts.join('');
  setHtmlKeepingFocus(panel, html);
  panel.hidden = !html;
}
