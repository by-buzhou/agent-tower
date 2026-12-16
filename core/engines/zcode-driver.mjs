import { randomUUID } from "node:crypto";
import { isInheritedEffort, normalizeEffortForTarget, permissionTierOf } from "../catalog.mjs";
import { resolveSessionPrompt } from "../spec-context.mjs";
import { ensureMainRoot, nativePath } from "../storage-paths.mjs";
import {
  createHeartbeatEmitter,
  buildCleanChildEnv, classifyEngineError, extensionEnvOptions, gracefulCancelWithEscalation,
  isEngineAuthenticationError, isExtensionDefaultModel, isMethodNotFoundError, isMissingSessionError,
  buildElicitationContent, normalizeApprovalDecision, mapAcpPermissionOutcome, normalizeTokenLimit, resolveZCodeBinary, safeCatalogText, safeEngineError, settleTurnWithClose, startRpcProcess,
} from "./proc-utils.mjs";

const modesByTier = { plan: "plan", ask: "build", edits: "edit", auto: "guarded", full: "yolo" };
const capabilities = { sessionCapabilities: { resume: true, delete: false } };
const workspaceFor = cwd => ({ workspacePath: cwd, workspaceKey: cwd });
const snapshotOf = response => response?.ok === false ? response : response?.snapshot ?? response;
const sessionIdOf = snapshot => snapshot?.session?.sessionId ?? snapshot?.sessionId;
const currentModelOf = snapshot => snapshot?.session?.model ?? snapshot?.settings?.model?.current;
const currentLevelOf = snapshot => snapshot?.settings?.model?.current?.options?.reasoningLevel
  ?? snapshot?.session?.model?.options?.reasoningLevel ?? snapshot?.settings?.thoughtLevel?.current;
const modelSlug = ref => ref?.providerId && ref?.modelId ? ref.providerId + "/" + ref.modelId : ref?.modelId || "";
const sameModel = (left, right) => !!left?.modelId && left.modelId === right?.modelId && left.providerId === right?.providerId;
const modelEntries = snapshot => Array.isArray(snapshot?.settings?.model?.available) ? snapshot.settings.model.available : [];
const modelContextWindow = entry => normalizeTokenLimit(entry?.contextWindow ?? entry?.maxContextTokens ?? entry?.limits?.contextWindow);
const valuesOf = options => Array.isArray(options)
  ? options.map(option => safeCatalogText(option?.value ?? option?.id ?? option)).filter(Boolean) : [];

function reasoningLevels(entry, currentLevels) {
  const levels = entry?.reasoning?.levels ?? currentLevels;
  if (Array.isArray(levels)) return valuesOf(levels);
  const fallback = safeCatalogText(entry?.reasoning?.defaultLevel);
  return fallback ? [fallback] : undefined;
}

function modelsOf(snapshot, provider) {
  return modelEntries(snapshot).flatMap(entry => {
    const slug = safeCatalogText(modelSlug(entry?.ref));
    if (!slug) return [];
    const contextWindow = modelContextWindow(entry);
    const maxOutputTokens = normalizeTokenLimit(entry.maxOutputTokens ?? entry.limits?.maxOutputTokens);
    const group = safeCatalogText(entry.providerLabel ?? entry.ref?.providerId);
    const isDefault = sameModel(entry.ref, currentModelOf(snapshot));
    const efforts = reasoningLevels(entry, isDefault ? snapshot.settings?.thoughtLevel?.available : undefined);
    return [{
      id: slug, slug, provider, name: safeCatalogText(entry.label) || slug,
      description: safeCatalogText(entry.description),
      ...(group ? { group } : {}),
      contextWindow,
      ...(maxOutputTokens > 0 ? { maxOutputTokens } : {}),
      enabled: !entry.disabledReason, locked: false,
      isDefault,
      ...(efforts ? { efforts } : {}), defaultEffort: safeCatalogText(entry.reasoning?.defaultLevel),
    }];
  });
}

function modelReference(snapshot, model) {
  const entries = modelEntries(snapshot).filter(entry => !entry.disabledReason);
  const exact = entries.find(entry => modelSlug(entry.ref) === model);
  const matches = entries.filter(entry => entry.ref?.modelId === model || entry.label === model);
  if (!exact && matches.length > 1) throw new Error("模型名有歧义，请指定 providerId/modelId。");
  const ref = (exact ?? matches[0])?.ref;
  if (!ref?.providerId) throw new Error("当前会话没有可用的指定模型。");
  return { providerId: ref.providerId, modelId: ref.modelId };
}

async function configureModel(rpc, sessionId, snapshot, provider, model, effort, cancelled) {
  const current = currentModelOf(snapshot);
  const explicit = !isExtensionDefaultModel(provider, model);
  const ref = explicit ? modelReference(snapshot, String(model))
    : { providerId: current?.providerId, modelId: current?.modelId };
  const findEntry = state => modelEntries(state).find(entry => sameModel(entry.ref, ref));
  let entry = findEntry(snapshot);
  if (entry?.disabledReason) throw new Error("当前模型已禁用。");
  const same = sameModel(ref, current);
  const levels = reasoningLevels(entry, same ? snapshot.settings?.thoughtLevel?.available : undefined) ?? [];
  const requested = effort && !isInheritedEffort(effort);
  const previous = same ? currentLevelOf(snapshot) : undefined;
  const level = levels.length && requested ? normalizeEffortForTarget(provider, modelSlug(ref), effort, levels)
    : [previous, entry?.reasoning?.defaultLevel, levels[0]].find(value => levels.includes(value));
  const base = { sessionId, persistAsWorkspaceLastUsed: false };
  const setModel = async withLevel => {
    const target = withLevel ? { ...ref, options: { reasoningLevel: level } } : ref;
    return snapshotOf(await rpc.request("session/setModel", { ...base, model: target }, 5000));
  };
  const verify = (state, requireModel, expectedLevel) => {
    const actual = currentModelOf(state);
    const settingsRef = state?.settings?.model?.current;
    if (state?.ok === false || (requireModel || actual) && !sameModel(ref, actual) ||
        settingsRef?.modelId && !sameModel(ref, settingsRef)) {
      throw new Error("模型切换结果与请求不一致。");
    }
    const reported = currentLevelOf(state);
    if (expectedLevel && reported !== expectedLevel) throw new Error("思考档位与请求不一致。");
  };
  const setLevel = async () => snapshotOf(await rpc.request("session/setThoughtLevel", { ...base, thoughtLevel: level }, 5000));
  // Some versions put the rejected field only in error.data. Never include that payload in diagnostics.
  const rejectsField = (err, pattern) => pattern.test(err.message) || pattern.test(JSON.stringify(err.rpcData));
  if (explicit) {
    let changed;
    try { changed = await setModel(Boolean(level)); }
    catch (err) {
      if (!level || cancelled() || Number(err.rpcCode) !== -32602 ||
          rejectsField(err, /required|persistAsWorkspaceLastUsed|HTTP\s+400/i)) throw err;
      changed = await setModel(false);
    }
    verify(changed, true);
    entry = findEntry(changed) ?? entry;
    if (level && currentLevelOf(changed) !== level && !cancelled()) verify(await setLevel(), false, level);
  } else if (requested && level && previous !== level) {
    let changed, fallback = false;
    try {
      changed = await setLevel();
      if (changed?.ok === false) throw new Error("ZCode 拒绝设置思考档位。");
    } catch (err) {
      if (cancelled() || !ref.providerId || !ref.modelId || ![-32601, -32602].includes(Number(err.rpcCode)) ||
          rejectsField(err, /persistAsWorkspaceLastUsed|HTTP\s+400/i)) throw err;
      fallback = true;
      changed = await setModel(true);
    }
    verify(changed, fallback, level);
    if (fallback && currentLevelOf(changed) !== level) throw new Error("ZCode 未确认目标思考档位。");
  }
  return { selectedModelEntry: entry, effectiveModel: safeCatalogText(modelSlug(ref)) || undefined };
}

function startZCode(config, cwd) {
  const bin = resolveZCodeBinary(config.candidatePaths ?? config.extraCandidatePaths, config.command);
  if (!bin.available) throw new Error("未找到 ZCode CLI 或桌面安装包。");
  const args = config.args ?? ["app-server", "--stdio"];
  const argv = Array.isArray(args) ? args.map(String) : String(args).trim().split(/\s+/).filter(Boolean);
  const env = buildCleanChildEnv(config.env, { ...extensionEnvOptions("zcode", config), protectedEnv: bin.env });
  let stderr = "";
  const onStderr = chunk => {
    stderr += chunk;
    if (stderr.length > 8192) stderr = stderr.slice(-8192).replace(/^[^\n]*\n(?=[\s\S]*\S)/, "");
  };
  return {
    ...startRpcProcess(bin.command, [...bin.prefixArgs, ...argv], { cwd, env, onStderr, omitJsonRpcVersion: true }),
    binaryPath: bin.resolvedPath, binarySource: bin.source, onStderr, diagnostic: () => stderr,
  };
}

function zcodeError(err, diagnostic) {
  const detail = safeEngineError(err);
  const stderr = safeEngineError(diagnostic, "");
  if (err?.code === "ZCODE_MODEL_SWITCH_FAILED") {
    return { error: detail, code: err.code, category: "validation_error", isRetryable: false };
  }
  if (isEngineAuthenticationError(detail) || isEngineAuthenticationError(stderr) || /not signed in|sign.in required/i.test(detail)) {
    return { error: "ZCode 需要登录。请在终端运行 zcode 完成认证后重试。", code: "ZCODE_AUTH_REQUIRED", category: "permission_error", isRetryable: false };
  }
  const error = /stdout closed|process exited|RPC timeout/i.test(detail) && stderr ? stderr : detail;
  return { error, ...classifyEngineError(error, err?.rpcCode) };
}

export async function probeZCodeProvider({ id = "zcode", cwd, timeoutMs = 8000, ...config } = {}) {
  cwd = nativePath(cwd || process.env.AGENT_TOWER_DEFAULT_ROOT || ensureMainRoot());
  let child, sessionId;
  try {
    child = startZCode(config, cwd);
    const snapshot = snapshotOf(await child.rpc.request("session/create", {
      workspace: workspaceFor(cwd), mode: "plan", persistence: "deferred", titleGenerationEnabled: false,
    }, Math.max(8000, Number(timeoutMs) || 0)));
    sessionId = sessionIdOf(snapshot);
    if (!sessionId) throw new Error("ZCode 未返回有效的 sessionId。");
    return {
      ok: true, protocol: "zcode", binaryPath: child.binaryPath, binarySource: child.binarySource, capabilities,
      agentInfo: { name: "ZCode", version: safeCatalogText(String(snapshot.protocol?.version ?? "detected")) },
      defaultModel: safeCatalogText(modelSlug(currentModelOf(snapshot))), models: modelsOf(snapshot, id),
      modes: valuesOf(snapshot.settings?.mode?.available).length
        ? valuesOf(snapshot.settings.mode.available) : Object.values(modesByTier),
      efforts: valuesOf(snapshot.settings?.thoughtLevel?.available),
    };
  } catch (err) {
    return { ok: false, protocol: "zcode", binaryPath: child?.binaryPath || null, binarySource: child?.binarySource, ...zcodeError(err, child?.diagnostic()) };
  } finally {
    if (sessionId) await child.rpc.request("session/close", { sessionId }, 1500).catch(() => {});
    await child?.close();
  }
}

export function runZCodeTurn({
  runId, threadId, provider = "zcode", providerConfig = {}, model, effort, permissionMode = "auto",
  interactionMode = "default", cwd, nativeSessionId, prompt = "", freshSessionPrompt, ephemeral = false,
  asyncTeardown = true, heartbeatIntervalMs = 5000, onEvent, onPermissionRequest, onQuestionRequest,
} = {}) {
  cwd = nativePath(cwd || process.env.AGENT_TOWER_DEFAULT_ROOT || ensureMainRoot());
  const requestedTier = permissionTierOf(permissionMode);
  const full = /^(?:full-access|yolo|danger-full-access)$/i.test(String(permissionMode).trim());
  const tier = String(interactionMode).trim().toLowerCase() === "plan"
    ? "plan" : requestedTier === "full" && !full ? "auto" : requestedTier;
  const mode = Object.hasOwn(modesByTier, tier) ? modesByTier[tier] : "build";
  const workspace = workspaceFor(cwd);
  const inputId = randomUUID();
  const pending = new Map(), tools = new Map();
  const resumeId = ephemeral ? undefined : nativeSessionId;
  let child, rpc, sessionId, effectiveModel, selectedModelEntry, usage, turnId, observedPlanEnabled;
  let assistantText = "", reasoningText = "";
  let cancelled = false, settled = false, sending = false;
  const terminal = Promise.withResolvers();
  const emit = event => {
    try { onEvent?.({ runId, threadId, provider, timestamp: Date.now(), ...event }); } catch {}
  };
  const emitHeartbeat = createHeartbeatEmitter(emit, heartbeatIntervalMs);
  const interrupt = () => ({ status: "interrupted", stopReason: "cancelled" });
  const pendingByLogicalKey = new Map();
  const sessionApprovedTools = new Set();
  const clearRequests = () => { for (const entry of pending.values()) entry.finish(null); };

  function respond(id, kind, answer) {
    const entry = pending.get(id);
    if (cancelled || settled || entry?.kind !== kind) return false;
    entry.finish(answer);
    return true;
  }

  function ask(rpcId, payload, callback) {
    if (!callback) return null;
    const key = payload.kind + ":" + payload.logicalKey;
    const existing = pendingByLogicalKey.get(key);
    if (existing) return new Promise(resolve => existing.waiters.push(resolve));
    const requestId = "zcode_" + (runId || provider) + "_" + rpcId + "_" + randomUUID().slice(0, 8);
    return new Promise(resolve => {
      const waiters = [resolve];
      const finish = answer => {
        if (pending.get(requestId)?.finish !== finish) return;
        pending.delete(requestId);
        pendingByLogicalKey.delete(key);
        for (const reply of waiters) reply(answer);
      };
      const entry = { kind: payload.kind, waiters, finish };
      pending.set(requestId, entry);
      pendingByLogicalKey.set(key, entry);
      try {
        const direct = callback({ requestId, runId, threadId, provider, ...payload });
        if (direct !== undefined) Promise.resolve(direct).then(answer => {
          if (answer !== undefined) finish(answer);
        }, () => finish(null));
      } catch { finish(null); }
    });
  }

  async function onServerRequest(method, params, rpcId) {
    const logicalKey = String(params?.requestId ?? params?.toolCallId ?? rpcId);
    const active = sending && !settled && !cancelled && params?.sessionId === sessionId;
    if (method === "interaction/requestPermission") {
      if (!active || mode === "plan") return { decision: "deny" };
      const options = Array.isArray(params.options) ? params.options.map(option => ({
        ...option, optionId: option.optionId ?? option.kind,
      })) : [];
      if (mode === "yolo" && !options.length) return { decision: "allow" };
      const direct = mode === "yolo" || sessionApprovedTools.has(params.toolName);
      const decision = direct ? "once" : await ask(rpcId, {
        kind: "permission", logicalKey, title: params.toolName || "ZCode Permission Request", toolCallId: params.toolCallId,
        options: options.map(({ optionId, kind, name }) => ({ optionId, kind, name })), preview: params.input,
      }, onPermissionRequest);
      const selection = mapAcpPermissionOutcome(decision, options);
      if (selection.outcome !== "selected") return { decision: "deny" };
      const matches = options.filter(item => item.optionId === selection.optionId);
      if (matches.length !== 1) return { decision: "deny" };
      const [option] = matches;
      const scope = normalizeApprovalDecision(option?.kind ?? option?.optionId);
      if (cancelled || settled || scope === "deny") return { decision: "deny" };
      if (selection.sessionScopeFallback && params.toolName) sessionApprovedTools.add(params.toolName);
      if (scope !== "always" && (option.response?.permissionUpdates ||
          [option.response?.decision, option.response?.scope].some(value => normalizeApprovalDecision(value) === "always"))) {
        return { decision: "allow" };
      }
      return option.response ?? { decision: "allow" };
    }
    if (method === "interaction/requestUserInput") {
      const schema = params.requestedSchema ?? params.schema;
      if (!active || schema?.interaction === "plan_approval" || params.schema?.interaction === "plan_approval") return { action: "decline" };
      const answers = await ask(rpcId, {
        kind: "question", logicalKey, toolCallId: params.toolCallId, message: params.message || "", questions: params.questions, schema,
      }, onQuestionRequest);
      if (!answers || answers.cancelled || cancelled || settled) return { action: "decline" };
      const content = schema?.properties ? buildElicitationContent(answers, schema)
        : answers.content ?? { answers: answers.answers ?? answers };
      return content ? { action: "accept", content } : { action: "decline" };
    }
    // This includes credential-header and browser requests. Undefined yields -32601.
    return undefined;
  }

  function publishTool(update) {
    const id = update?.toolCallId;
    if (!id) return;
    const toolName = update.toolName || tools.get(id)?.toolName || "tool";
    const status = update.kind === "error" || update.isError ? "failed"
      : update.kind === "result" ? "completed" : "in_progress";
    const tool = { ...tools.get(id), type: "tool_call", id, toolCallId: id, toolName, name: toolName, status };
    if (update.input !== undefined) tool.input = update.input;
    const output = update.output ?? update.result ?? update.stderrTail ?? update.stdoutTail;
    if (output !== undefined) tool.output = output;
    tools.set(id, tool);
    emit(tool);
  }

  function onNotification(method, params) {
    if (!settled && method === "session/event" && params?.sessionId === sessionId &&
        typeof params?.payload?.planEnabled === "boolean") {
      observedPlanEnabled = params.payload.planEnabled;
    }
    if (!sending || settled) return;
    const payload = params?.payload ?? {};
    const eventTurnId = params?.turnId ?? payload.turnId;
    const otherTurn = turnId && eventTurnId && turnId !== eventTurnId;
    const eventInputId = params?.inputId ?? payload.inputId;
    const foreign = method !== "session/event" || params?.sessionId !== sessionId ||
      otherTurn || (eventInputId && eventInputId !== inputId);
    const type = params?.type ?? payload.type;
    emitHeartbeat(type || method, foreign);
    if (foreign) return;
    if (type === "turn.started") turnId ??= eventTurnId;
    if (type === "model.streaming" && typeof payload.delta === "string") {
      if (payload.kind === "text_delta") {
        assistantText += payload.delta;
        emit({ type: "message_delta", text: payload.delta, delta: payload.delta, phase: "final_answer" });
      } else if (payload.kind === "reasoning_delta") {
        reasoningText += payload.delta;
        emit({ type: "reasoning_delta", text: payload.delta, delta: payload.delta });
      }
    } else if (type === "tool.updated" || type === "model.streaming" && payload.kind === "tool_call") {
      if (payload.kind === "batch" && Array.isArray(payload.results)) payload.results.forEach(publishTool);
      else publishTool(payload);
    } else if (type === "turn.completed" || type === "turn.failed" || type === "turn.cancelled" || type === "turn.canceled") {
      terminal.resolve({ type, payload });
    } else if (type === "session.titleUpdated" && safeCatalogText(payload.title)) {
      emit({ type: "title_updated", title: safeCatalogText(payload.title) });
    }
  }

  const rawResult = (async () => {
    try {
      child = startZCode(providerConfig, cwd);
      rpc = child.rpc;
      rpc.setHandlers({ onNotification, onServerRequest, onStderr: child.onStderr });
      let snapshot, resumed = false;
      if (resumeId) {
        try {
          snapshot = snapshotOf(await rpc.request("session/resume", { sessionId: resumeId, workspace }, 15000));
          resumed = Boolean(sessionIdOf(snapshot));
        } catch (err) {
          if (err.rpcCode !== -32004 && !isMethodNotFoundError(err) && !isMissingSessionError(err)) throw err;
        }
      }
      if (!resumed && !cancelled) {
        snapshot = snapshotOf(await rpc.request("session/create", { workspace, mode: mode === "plan" ? "build" : mode, persistence: "deferred" }, 15000));
      }
      sessionId = sessionIdOf(snapshot);
      if (cancelled) return interrupt();
      if (!sessionId) throw new Error("ZCode 未返回有效的 sessionId。");
      emit({ type: "session_bound", nativeSessionId: ephemeral ? undefined : sessionId,
        sessionId: ephemeral ? undefined : sessionId, resumed });
      await rpc.request("session/subscribe", { sessionId, deliveryKind: "desktop-continuous" }, 10000);
      if (cancelled) return interrupt();
      observedPlanEnabled = undefined;
      let modeResult = snapshotOf(await rpc.request("session/setMode", { sessionId, mode }, 5000));
      const readModeState = state => {
        const reportedMode = state?.settings?.mode?.current ?? state?.session?.mode;
        const planEnabled = state?.session?.planEnabled ?? observedPlanEnabled;
        const confirmed = mode === "plan" ? planEnabled === true || (planEnabled == null && reportedMode === "plan")
          : planEnabled !== true && reportedMode === mode;
        return { reportedMode, planEnabled, confirmed };
      };
      let { confirmed } = readModeState(modeResult);
      // Real ZCode suppresses session/event when plan→plan is already active on a resumed session; toggle build→plan to confirm.
      if (mode === "plan" && resumed && !confirmed && modeResult?.ok !== false &&
          modeResult?.session?.planEnabled !== false && !cancelled) {
        observedPlanEnabled = undefined;
        await rpc.request("session/setMode", { sessionId, mode: "build" }, 5000);
        observedPlanEnabled = undefined;
        modeResult = snapshotOf(await rpc.request("session/setMode", { sessionId, mode: "plan" }, 5000));
        ({ confirmed } = readModeState(modeResult));
      }
      if (modeResult?.ok === false || !confirmed) {
        throw new Error("ZCode 引擎未能切换到指定权限模式。");
      }
      try {
        ({ selectedModelEntry, effectiveModel } = await configureModel(rpc, sessionId, snapshot, provider, model, effort, () => cancelled));
      } catch (err) {
        const reason = safeEngineError(err);
        const upgrade = /persistAsWorkspaceLastUsed/i.test(reason) ? "请升级 ZCode 后重试。" : "";
        throw Object.assign(new Error("ZCode 引擎未能切换到指定模型或档位。" + reason + upgrade), { code: "ZCODE_MODEL_SWITCH_FAILED" });
      }
      if (cancelled) return interrupt();
      if (effectiveModel) emit({ type: "effective_model", effectiveModel });
      if (cancelled) return interrupt();
      sending = true;
      const sent = await rpc.request("session/send", {
        sessionId, inputId, content: resolveSessionPrompt(prompt, freshSessionPrompt, resumed),
      }, 15000);
      if (sent?.accepted === false) throw new Error("ZCode 拒绝了本轮任务。");
      const end = await Promise.race([terminal.promise, child.exited.then(() => null)]);
      if (!assistantText.trim()) {
        assistantText = ["response", "text", "assistantText", "message"].map(key => end?.payload?.[key])
          .find(value => typeof value === "string" && value.trim()) || "";
        if (assistantText) emit({ type: "message_delta", text: assistantText, delta: assistantText, phase: "final_answer" });
      }
      if (cancelled || end?.type === "turn.cancelled" || end?.type === "turn.canceled" ||
          [end?.payload?.stopReason, end?.payload?.resultType, end?.payload?.status].some(value =>
        /^(?:cancel(?:led|ed)?|interrupt(?:ed)?|abort(?:ed)?)$/i.test(value))) return interrupt();
      if (!end) throw new Error("ZCode process exited before the turn completed");
      if (end.type === "turn.failed") throw Object.assign(new Error(end.payload?.error?.message || "ZCode turn failed"), {
        rpcCode: end.payload?.error?.code,
      });
      usage = end.payload?.usage;
      if (usage) {
        const contextLimit = normalizeTokenLimit(usage.contextLimit) || modelContextWindow(selectedModelEntry);
        if (contextLimit || usage.contextLimit !== undefined) usage = { ...usage, contextLimit };
      }
      if (usage) emit({ type: "usage_updated", usage });
      return { status: "completed", stopReason: end.payload?.stopReason || "end_turn" };
    } catch (err) {
      if (cancelled) return interrupt();
      const classification = zcodeError(err, child?.diagnostic());
      emit({ type: "error", message: classification.error, ...classification });
      return { status: "failed", stopReason: "error", ...classification };
    } finally {
      settled = true;
    }
  })().then(value => ({ ...value, nativeSessionId: ephemeral ? undefined : sessionId, effectiveModel, assistantText, reasoningText, usage }));

  const { result, closed } = settleTurnWithClose(rawResult, async () => {
    clearRequests();
    try {
      if (sessionId) await rpc.request("session/close", { sessionId }, 1500).catch(() => {});
    } finally { await child?.close(); }
  }, emit, asyncTeardown);

  return {
    result, closed,
    async cancel() {
      if (settled || cancelled) return;
      cancelled = true;
      clearRequests();
      await gracefulCancelWithEscalation(child?.proc, () => {
        if (sending) return rpc.request("session/stop", { sessionId }, 1000);
      }, () => settled, 2000, child?.kill);
    },
    async forceKill() { cancelled = true; clearRequests(); await child?.kill(); },
    async steer() { return { supported: false }; },
    async respondPermission(id, decision) { return respond(id, "permission", decision); },
    async respondQuestion(id, answers) { return respond(id, "question", answers); },
  };
}
