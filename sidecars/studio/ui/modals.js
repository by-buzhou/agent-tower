/**
 * AgentTower Studio — 重试弹窗与扩展引擎向导弹窗 (`ui/modals.js`)
 */
import { getEffectiveCwd, recomputeScopedStats, state } from './state.js';
import { scheduleRender } from './render.js';
import { describeRpcError, relayHostActions, requiresHostDispatch, rpcCall, showToast } from './net.js';
import { extensionArgsText, normalizeModelTokenLimit } from './normalize.js';
import { populateLinkedSelectTrio } from './options.js';
import { ensureDispatchAllowedInteractive } from './stream.js';
import { applyExtensionSave, dshProfileHint, extensionProbeSummary, parseArgsInput, parseEnvInput, parseModelsTextarea, retainModelChoices } from './config-view.js';
import { showDispatchBypassedToast } from './composer.js';
import { ensurePresetsSaved } from './presets.js';

async function ensurePresetsReadyForDispatch() {
  const epoch = state.conversationEpoch;
  if (!state.bootstrapLoaded && state.bootstrapPromise) {
    await Promise.race([state.bootstrapPromise, new Promise(r => setTimeout(r, 1500))]).catch(() => {});
  }
  return epoch === state.conversationEpoch && ensurePresetsSaved();
}

function normalizeWizardExtProtocol(rawProto, driverKind) {
  const p = String(rawProto || '').trim().toLowerCase();
  if (p === 'zcode' || p === 'cli' || p === 'acp') return p;
  if (driverKind === 'zcode') return 'zcode';
  if (driverKind === 'generic-cli') return 'cli';
  return 'acp';
}

function wizardExtDriverKind(protocol) {
  if (protocol === 'zcode') return 'zcode';
  if (protocol === 'cli') return 'generic-cli';
  return 'generic-acp';
}

function cacheWizardModelMeta(wizard, id, models, defaultModel) {
  wizard.id = id;
  wizard.defaultModel = defaultModel || '';
  wizard.models.clear();
  for (const m of Array.isArray(models) ? models : []) {
    if (!m || typeof m !== 'object') continue;
    const mid = String(m.id || m.slug || m.value || '').trim();
    if (!mid) continue;
    const maxOut = normalizeModelTokenLimit(m.maxOutputTokens);
    wizard.models.set(mid, {
      ...(m.group ? { group: String(m.group) } : {}),
      ...(m.description ? { description: String(m.description) } : {}),
      contextWindow: normalizeModelTokenLimit(m.contextWindow ?? m.maxContextTokens),
      ...(maxOut ? { maxOutputTokens: maxOut } : {}),
      ...(Array.isArray(m.efforts) ? { efforts: m.efforts.map(String) } : {}),
      ...(m.enabled === false ? { enabled: false } : {}),
      ...(m.defaultEffort ? { defaultEffort: String(m.defaultEffort) } : {}),
      ...(m.isDefault !== undefined ? { isDefault: Boolean(m.isDefault) } : {}),
    });
  }
}

export function openExtensionWizard(extId = '') {
  const backdrop = document.getElementById('ext-modal-backdrop');
  const titleEl = document.getElementById('ext-modal-title');
  const idEl = document.getElementById('ext-id');
  const nameEl = document.getElementById('ext-name');
  const protoEl = document.getElementById('ext-protocol');
  const envPolicyEl = document.getElementById('ext-env-policy');
  const enabledEl = document.getElementById('ext-enabled');
  const cmdEl = document.getElementById('ext-command');
  const argsEl = document.getElementById('ext-args');
  const modelsEl = document.getElementById('ext-models');
  const effortsEl = document.getElementById('ext-efforts');
  const envEl = document.getElementById('ext-env');
  const probeBox = document.getElementById('ext-probe-result');
  const removeBtn = document.getElementById('btn-ext-remove');
  if (!backdrop) return;

  if (protoEl && !protoEl.dataset.atProtoBound) {
    protoEl.dataset.atProtoBound = '1';
    protoEl.addEventListener('change', () => {
      const argsInput = document.getElementById('ext-args');
      if (!argsInput) return;
      const val = String(argsInput.value || '').trim();
      if (protoEl.value === 'zcode' && (!val || val === 'acp')) {
        argsInput.value = 'app-server --stdio';
      } else if (protoEl.value === 'acp' && (!val || val === 'app-server --stdio')) {
        argsInput.value = 'acp';
      }
    });
  }

  state.editingExtId = extId || '';
  const wizard = state.extensionWizard = { id: extId, models: new Map(), defaultModel: '' };
  const probeBtn = document.getElementById('btn-ext-probe');
  if (probeBtn) probeBtn.disabled = false;
  if (probeBox) {
    probeBox.hidden = true;
    probeBox.textContent = '';
  }

  const custom = state.customProviders.find((c) => c.id === extId);
  const tpl = state.extensionTemplates.find((t) => t.id === extId);
  const src = custom || tpl;

  if (src) {
    if (titleEl) titleEl.textContent = `配置扩展引擎：${src.name || src.id}`;
    if (idEl) {
      idEl.value = src.id;
      idEl.readOnly = Boolean(custom || tpl);
    }
    if (nameEl) nameEl.value = src.name || src.id;
    if (protoEl) protoEl.value = normalizeWizardExtProtocol(src.protocol, src.driverKind);
    if (envPolicyEl) envPolicyEl.value = src.envPolicy === 'minimal' ? 'minimal' : 'inherit';
    if (enabledEl) enabledEl.checked = custom ? custom.enabled !== false : true;
    if (cmdEl) cmdEl.value = src.command || src.id;
    if (argsEl) argsEl.value = extensionArgsText(src);
    const mList = src.models || src.defaultModels || [];
    cacheWizardModelMeta(wizard, extId, mList, src.defaultModel);
    if (modelsEl) {
      modelsEl.value = mList.map(m => {
        const id = m.id || m.slug;
        return m.name && m.name !== id ? `${id} | ${m.name}` : id;
      }).join('\n');
    }
    if (effortsEl) effortsEl.value = (src.efforts || ['low', 'medium', 'high']).join(', ');
    if (envEl) envEl.value = Array.isArray(src.envKeys) && src.envKeys.length ? src.envKeys.map((k) => `${k}=`).join('\n') : '';
    if (removeBtn) removeBtn.hidden = !custom;
  } else {
    if (titleEl) titleEl.textContent = '接入自定义 Agent 引擎（ACP / ZCode / CLI）';
    if (idEl) {
      idEl.value = '';
      idEl.readOnly = false;
    }
    if (nameEl) nameEl.value = '';
    if (protoEl) protoEl.value = 'acp';
    if (envPolicyEl) envPolicyEl.value = 'inherit';
    if (enabledEl) enabledEl.checked = true;
    if (cmdEl) cmdEl.value = '';
    if (argsEl) argsEl.value = 'acp';
    if (modelsEl) modelsEl.value = 'default | 默认旗舰模型';
    if (effortsEl) effortsEl.value = 'low, medium, high';
    if (envEl) envEl.value = '';
    if (removeBtn) removeBtn.hidden = true;
  }

  backdrop.hidden = false;
}

export async function probeWizardExtension() {
  const idEl = document.getElementById('ext-id');
  const id = idEl?.value.trim() || '';
  const wizard = state.extensionWizard;
  const protocol = normalizeWizardExtProtocol(document.getElementById('ext-protocol')?.value);
  const envPolicy = document.getElementById('ext-env-policy')?.value === 'minimal' ? 'minimal' : 'inherit';
  const command = document.getElementById('ext-command')?.value.trim() || '';
  const argsRaw = document.getElementById('ext-args')?.value.trim() || '';
  const envText = document.getElementById('ext-env')?.value || '';
  const envObj = parseEnvInput(envText);
  const probeBox = document.getElementById('ext-probe-result');
  const modelsEl = document.getElementById('ext-models');
  const effortsEl = document.getElementById('ext-efforts');
  const probeBtn = document.getElementById('btn-ext-probe');

  const isCurrent = () => {
    if (state.extensionWizard !== wizard || idEl?.value.trim() !== id) return false;
    if (command === document.getElementById('ext-command')?.value.trim() &&
        argsRaw === document.getElementById('ext-args')?.value.trim() &&
        protocol === normalizeWizardExtProtocol(document.getElementById('ext-protocol')?.value) &&
        envPolicy === (document.getElementById('ext-env-policy')?.value === 'minimal' ? 'minimal' : 'inherit') &&
        envText === (document.getElementById('ext-env')?.value || '')) return true;
    if (probeBox) probeBox.textContent = '配置已变更，请重新探测。';
    return false;
  };
  const details = res => [
    extensionProbeSummary({ ...res, id, protocol, command, args: parseArgsInput(argsRaw), argsTemplate: argsRaw }),
    dshProfileHint(id),
  ].filter(Boolean).join('\n');
  if (!command) {
    showToast('请先填写可执行命令或路径', 'error');
    return;
  }
  if (probeBtn) probeBtn.disabled = true;
  if (probeBox) {
    probeBox.hidden = false;
    probeBox.textContent = `正在启动 ${command} 执行 ${protocol.toUpperCase()} 协议握手探测...`;
  }

  try {
    const res = await rpcCall('probeExtensionProvider', {
      id: id || 'probe-agent',
      protocol,
      driverKind: wizardExtDriverKind(protocol),
      envPolicy,
      command,
      args: parseArgsInput(argsRaw),
      argsTemplate: protocol === 'cli' ? argsRaw : undefined,
      env: envObj,
      cwd: getEffectiveCwd() || undefined,
      force: true,
    }).then(result => retainModelChoices(id, result));

    if (!isCurrent()) return;
    const ok = res?.ok !== false && res?.reachable !== false && res?.available !== false && !res?.error;
    const models = ok && Array.isArray(res?.models) ? res.models : [];
    if (ok && models.length > 0) {
      cacheWizardModelMeta(wizard, id, models, res?.defaultModel);
    }
    if (models.length > 0 && modelsEl) {
      modelsEl.value = models
        .map((m) => {
          if (typeof m === 'string') return m;
          const mid = m.id || m.slug || m.value || '';
          const mname = m.name || m.displayName || '';
          return mname && mname !== mid ? `${mid} | ${mname}` : mid;
        })
        .filter(Boolean)
        .join('\n');
    }
    if (ok && Array.isArray(res?.efforts) && res.efforts.length > 0 && effortsEl) {
      effortsEl.value = res.efforts.join(', ');
    }
    const agentLabel = res?.agentInfo?.name
      ? `${res.agentInfo.name} ${res.agentInfo.version || ''}`
      : res?.binaryPath || command;
    if (probeBox) {
      if (ok) wizard.ephemeralSupport = { id, value: res.ephemeralSupport };
      probeBox.textContent = ok
        ? `✅ 握手探测成功！引擎: ${agentLabel}\n发现模型数: ${models.length}${models.length ? '（已自动填入下方模型列表）' : ''}`
        : `⚠️ 探测返回提示: ${res?.error || res?.message || '未检测到有效响应，请核对路径或参数'}`;
      probeBox.textContent += '\n' + details(res);
    }
    if (ok) showToast(`⚡ 握手成功，拉取到 ${models.length} 款模型`, 'success');
  } catch (err) {
    if (!isCurrent()) return;
    if (probeBox) probeBox.textContent = `❌ 握手探测失败: ${err.message}\n${details()}`;
    showToast(describeRpcError(err), 'error');
  } finally {
    if (probeBtn && state.extensionWizard === wizard) probeBtn.disabled = false;
  }
}

export async function saveWizardExtension() {
  const rawId = document.getElementById('ext-id')?.value.trim() || '';
  const id = rawId.replace(/[^a-zA-Z0-9._-]/g, '-').toLowerCase();
  const name = document.getElementById('ext-name')?.value.trim() || id;
  const protocol = normalizeWizardExtProtocol(document.getElementById('ext-protocol')?.value);
  const envPolicy = document.getElementById('ext-env-policy')?.value === 'minimal' ? 'minimal' : 'inherit';
  const enabled = Boolean(document.getElementById('ext-enabled')?.checked);
  const command = document.getElementById('ext-command')?.value.trim() || '';
  const argsRaw = document.getElementById('ext-args')?.value.trim() || '';
  const efforts = String(document.getElementById('ext-efforts')?.value || 'low, medium, high')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const effectiveEfforts = efforts.length > 0 ? efforts : ['low', 'medium', 'high'];
  const parsedModels = parseModelsTextarea(document.getElementById('ext-models')?.value || '', effectiveEfforts);
  const wizard = state.extensionWizard;
  const sameProvider = wizard?.id === rawId;
  const models = parsedModels.map((m) => {
    const meta = sameProvider && wizard.models.get(m.id);
    if (!meta) return m;
    return {
      ...meta,
      id: m.id,
      name: m.name,
      efforts: meta.efforts ?? m.efforts,
    };
  });
  const defaultModel = sameProvider && models.some((m) => m.id === wizard.defaultModel)
    ? wizard.defaultModel
    : undefined;
  const env = parseEnvInput(document.getElementById('ext-env')?.value || '');

  if (!id || !command) {
    showToast('平台标识 ID 与可执行命令不能为空', 'error');
    return;
  }

  try {
    const args = parseArgsInput(argsRaw);
    const saved = await rpcCall('saveExtensionProvider', {
      id,
      name,
      displayName: name,
      protocol,
      driverKind: wizardExtDriverKind(protocol),
      envPolicy,
      command,
      args,
      argsTemplate: protocol === 'cli' ? argsRaw : args.join(' '),
      models,
      ...(defaultModel ? { defaultModel } : {}),
      ...(wizard?.ephemeralSupport?.id === rawId ? { ephemeralSupport: wizard.ephemeralSupport.value } : {}),
      efforts: effectiveEfforts,
      env: Object.keys(env).length > 0 ? env : undefined,
      enabled,
    });
    if (state.extensionWizard === wizard) document.getElementById('ext-modal-backdrop').hidden = true;
    await applyExtensionSave(saved);
    showToast(`扩展引擎「${name}」已保存，可直接在任务中选择使用`, 'success');
  } catch (err) {
    showToast(describeRpcError(err), 'error');
  }
}

export function openRetryModal(threadId) {
  const t = state.threadsMap.get(threadId);
  if (!t) return;
  state.retryContext = { threadId, provider: t.provider, model: t.model, effort: t.effort };
  populateLinkedSelectTrio(
    document.getElementById('retry-provider'),
    document.getElementById('retry-model'),
    document.getElementById('retry-effort'),
    state.retryContext
  );
  document.getElementById('retry-modal-backdrop').hidden = false;
}

export async function executeRetry(threadId, overrideCfg = null) {
  if (!ensureDispatchAllowedInteractive()) return;
  const epoch = state.conversationEpoch;
  if (!(await ensurePresetsReadyForDispatch()) || epoch !== state.conversationEpoch) return;
  const t = state.threadsMap.get(threadId);
  if (!t) return;
  try {
    const payload = { threadId };
    if (overrideCfg) {
      payload.provider = overrideCfg.provider;
      payload.model = overrideCfg.model;
      payload.effort = overrideCfg.effort;
    }
    const res = await rpcCall('retryRun', payload);
    if (epoch !== state.conversationEpoch) return;
    if (res?.bypassed) {
      showDispatchBypassedToast(res);
      return;
    }
    if (requiresHostDispatch(res)) {
      await relayHostActions(res);
      return;
    }
    if (overrideCfg) {
      t.provider = overrideCfg.provider;
      t.model = overrideCfg.model;
      t.effort = overrideCfg.effort;
    }
    t.status = 'running';
    t.error = '';
    t.startedAt = Date.now();
    recomputeScopedStats();
    scheduleRender();
    showToast('🔄 已重新发起执行', 'success');
  } catch (err) {
    showToast(describeRpcError(err), 'error');
  }
}
