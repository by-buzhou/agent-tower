import { resolveSessionPrompt } from "../spec-context.mjs";
import { PLUGIN_VERSION } from "../daemon-client.mjs";
import { nativePath, ensureMainRoot } from "../storage-paths.mjs";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as crypto from "node:crypto";
import * as readline from "node:readline";
import { isInheritedEffort, isInheritedModel, normalizeEffortForTarget, normalizePermissionModeForProvider } from "../catalog.mjs";
import {
  spawnNoWindow,
  captureNoWindow,
  buildCleanChildEnv,
  classifyErrorCategory,
  binaryFingerprint,
  normalizeApprovalDecision,
  createHeartbeatEmitter,
  settleTurnWithClose,
  startRpcProcess,
  forceKillProcessTree,
  gracefulCancelWithEscalation,
  resolveCodexBinary,
  safeCatalogText,
  safeEngineError,
  isMissingSessionError,
} from "./proc-utils.mjs";

const HEARTBEAT_INTERVAL_MS = 5000;
const compactionEvent = /(?:^|[/._-])(?:context[/._-]?)?compact(?:ion|ed|(?=[/._-]))/i;
const subagentEvent = /(?:^|[/._-])(?:collabAgentToolCall|sub[/._-]?agent)/i;
const backgroundStarted = /(?:start|started|begin|began)$/i;
const backgroundFinished = /(?:end|ended|completed|finished|failed|cancelled|canceled|compacted)$/i;

// Match TOML paths without splitting on dots or comments inside quoted keys.
const tomlKey = /"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+/g;
const tomlStringsAndComments = /#[^\r\n]*|"""(?:\\[\s\S]|"(?!"")|[^"\\])*"""{1,3}|'''[\s\S]*?'''|"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'/g;
const tomlStatement = /^[ \t]*(?:\[{1,2}((?:[^\]"'\r\n]|"(?:[^"\\]|\\.)*"|'[^']*')+)\]{1,2}|((?:[\w.-]|[ \t]|"(?:[^"\\]|\\.)*"|'[^']*')+)[ \t]*=([^\r\n]*))/gm;

function decodeTomlKey(key) {
  if (key.startsWith("'")) return key.slice(1, -1);
  if (!key.startsWith('"')) return key;
  return JSON.parse(key.replace(/(\\\\)|\\U([0-9a-f]{8})/gi, (match, escaped, code) =>
    escaped || JSON.stringify(String.fromCodePoint(parseInt(code, 16))).slice(1, -1)));
}

function readCodexMcpKeys(file) {
  let text;
  try { text = readFileSync(file, "utf8"); }
  catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) return [];
    throw error;
  }
  const names = new Set();
  let table = [];
  let nesting = 0;
  const structuralTokens = new RegExp(tomlStringsAndComments.source + "|[{}\\[\\]]|\\r?\\n", "g");
  const statements = text.replace(structuralTokens, token => {
    if (token.startsWith("#")) return "";
    if (token.startsWith('"""') || token.startsWith("'''")) return '""';
    if (token === "[" || token === "{") nesting++;
    if (token === "]" || token === "}") nesting--;
    return nesting && token.endsWith("\n") ? " " : token;
  });
  for (const [, header, assignment, value] of statements.matchAll(tomlStatement)) {
    const keys = Array.from((header ?? assignment).matchAll(tomlKey), match => decodeTomlKey(match[0]));
    if (header !== undefined) table = keys;
    const fullKey = header === undefined ? [...table, ...keys] : table;
    if (fullKey[0] !== "mcp_servers") continue;
    if (fullKey.length >= 2) names.add(fullKey[1]);
    else if (value?.trimStart().startsWith("{")) {
      // Inline server tables can contain their own nested tables, arrays, and quoted separators.
      let depth = 0;
      let pendingKey;
      for (const [token] of value.matchAll(/"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+|[{}\[\]=,#]/g)) {
        if (token === "#") break;
        if (token === "{" || token === "[") depth++;
        else if (token === "}" || token === "]") depth--;
        else if (depth === 1 && token === ",") pendingKey = undefined;
        else if (depth === 1 && token === "=" && pendingKey !== undefined) names.add(decodeTomlKey(pendingKey));
        else if (depth === 1) pendingKey ??= token;
      }
    }
  }
  return [...names].sort();
}

function codexMcpIsolation(cwd, env, inheritHostMcp) {
  const home = path.resolve(cwd, env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  if (inheritHostMcp === true) return { globalKeys: [], allKeys: [], eligible: true, key: JSON.stringify([home, "inherit"]) };
  const globalKeys = readCodexMcpKeys(path.resolve(cwd, home, "config.toml"));
  const projectKeys = readCodexMcpKeys(path.join(cwd, ".codex", "config.toml"));
  const allKeys = [...new Set([...globalKeys, ...projectKeys])];
  return { globalKeys, allKeys, eligible: allKeys.length === globalKeys.length, key: JSON.stringify([home, globalKeys]) };
}

function codexMcpArgs(keys) {
  if (keys.some(key => !/^[A-Za-z0-9_-]+$/.test(key))) {
    // Codex splits the CLI override path on every dot, even inside quotes.
    // Quoted keys in the TOML value retain their identity during config merging.
    const entries = keys.map(key => JSON.stringify(key).replaceAll("\x7f", "\\u007f") + "={enabled=false}");
    return ["-c", "mcp_servers={" + entries.join(",") + "}"];
  }
  return keys.flatMap(key => ["-c", `mcp_servers.${key}.enabled=false`]);
}

async function initializeCodex(rpc) {
  await rpc.request("initialize", {
    clientInfo: { name: "agent-tower", version: PLUGIN_VERSION },
    capabilities: { experimentalApi: true },
  }, 20000);
  if (!rpc.notify("initialized", {})) throw new Error("Codex app-server closed during initialization");
}

/**
 * Map a requested permission to Codex's native sandbox + approval policy:
 * read-only (or plan interaction) -> read-only/never; on-request -> workspace-write/on-request (panel approvals);
 * auto -> workspace-write/on-request reviewed by Codex's auto reviewer; full-access -> danger-full-access/never.
 */
export function resolveCodexSandboxAndApproval(permissionMode, interactionMode) {
  const inter = String(interactionMode || "").trim().toLowerCase();
  const perm = normalizePermissionModeForProvider("codex", permissionMode, { fallback: "on-request" });

  if (inter === "plan" || perm === "read-only") {
    return { sandbox: "read-only", approvalPolicy: "never" };
  }
  if (perm === "full-access") {
    return { sandbox: "danger-full-access", approvalPolicy: "never" };
  }
  if (perm === "auto") {
    return { sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review" };
  }
  return { sandbox: "workspace-write", approvalPolicy: "on-request" };
}

function mapDecisionToCodexApproval(decision) {
  const scope = normalizeApprovalDecision(decision);
  return scope === "session" || scope === "always" ? "acceptForSession" : scope === "once" ? "accept" : "decline";
}

function mapCodexThreadItemToToolEvent(item, overrideStatus, extra = {}) {
  if (!item || typeof item !== "object") return null;

  if (item.type === "commandExecution") {
    const rawStatus = overrideStatus || item.status || "inProgress";
    const status =
      rawStatus === "completed"
        ? "completed"
        : rawStatus === "failed" || rawStatus === "declined"
          ? "failed"
          : "in_progress";
    return {
      type: "tool_call",
      toolCallId: item.id,
      id: item.id,
      toolName: "command_execution",
      name: "command_execution",
      kind: "execute",
      title: item.command || "Shell Command",
      status,
      input: { command: item.command, cwd: item.cwd },
      rawInput: { command: item.command, cwd: item.cwd },
      output: item.aggregatedOutput ?? extra.accumulatedOutput ?? "",
      rawOutput: item.aggregatedOutput ?? extra.accumulatedOutput ?? "",
      exitCode: item.exitCode ?? null,
      durationMs: item.durationMs ?? null,
      ...extra,
    };
  }

  if (item.type === "fileChange") {
    const rawStatus = overrideStatus || item.status || "inProgress";
    const status =
      rawStatus === "completed"
        ? "completed"
        : rawStatus === "failed" || rawStatus === "declined"
          ? "failed"
          : "in_progress";
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const locations = changes.filter((c) => c?.path).map((c) => ({ path: c.path }));
    const combinedDiff = changes.map((c) => c?.diff || "").filter(Boolean).join("\n");
    return {
      type: "tool_call",
      toolCallId: item.id,
      id: item.id,
      toolName: "file_change",
      name: "file_change",
      kind: "edit",
      title: changes.length === 1 ? `Edit ${changes[0].path}` : `Edit ${changes.length} file(s)`,
      status,
      input: { changes: changes.map((c) => ({ path: c.path, kind: c.kind })) },
      output: combinedDiff,
      changes,
      locations,
      diff: combinedDiff,
      ...extra,
    };
  }

  if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
    const rawStatus = overrideStatus || item.status || "inProgress";
    const status =
      rawStatus === "completed"
        ? "completed"
        : rawStatus === "failed" || item.error
          ? "failed"
          : "in_progress";
    const toolLabel = item.server ? `${item.server}.${item.tool}` : item.tool || "tool";
    const outObj = item.result ?? item.contentItems ?? item.error ?? "";
    const outStr = typeof outObj === "string" ? outObj : JSON.stringify(outObj);
    return {
      type: "tool_call",
      toolCallId: item.id,
      id: item.id,
      toolName: toolLabel,
      name: toolLabel,
      kind: "other",
      title: toolLabel,
      status,
      input: item.arguments,
      rawInput: item.arguments,
      output: outStr,
      durationMs: item.durationMs ?? null,
      ...extra,
    };
  }

  if (item.type === "webSearch") {
    return {
      type: "tool_call",
      toolCallId: item.id,
      id: item.id,
      toolName: "web_search",
      name: "web_search",
      kind: "fetch",
      title: item.query ? `Search: ${item.query}` : "Web Search",
      status: overrideStatus || "completed",
      input: { query: item.query },
      output: "",
      ...extra,
    };
  }

  return null;
}

/**
 * Execute one Codex turn via `codex app-server --listen stdio://` with full streaming deltas,
 * session resume (`thread/resume`), live `turn/steer`, and surgical `turn/interrupt`.
 */
export function runCodexTurn({
  runId,
  threadId,
  model,
  effort,
  permissionMode = "on-request",
  interactionMode = "default",
  cwd,
  nativeSessionId,
  resolveBinary = resolveCodexBinary,
  prompt,
  freshSessionPrompt,
  ephemeral = false,
  asyncTeardown = true,
  inheritHostMcp = false,
  warmPool,
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  onEvent,
  onPermissionRequest,
  onQuestionRequest,
}) {
  cwd = nativePath(cwd || process.env.AGENT_TOWER_DEFAULT_ROOT || ensureMainRoot());
  const bin = resolveBinary();
  const env = buildCleanChildEnv(bin.env);
  if (ephemeral) nativeSessionId = undefined;
  const mcp = codexMcpIsolation(cwd, env, inheritHostMcp);
  // Keep relative CODEX_HOME stable when the process starts in the neutral directory.
  if (env.CODEX_HOME) env.CODEX_HOME = path.resolve(cwd, env.CODEX_HOME);
  const start = (directory, keys) => startRpcProcess(bin.command,
    [...(bin.prefixArgs || []), ...codexMcpArgs(keys), "app-server", "--listen", "stdio://"],
    { cwd: directory, env });
  const spare = warmPool?.acquire("codex", binaryFingerprint(bin), mcp.key,
    directory => start(directory, mcp.globalKeys), initializeCodex, mcp.eligible);
  const { proc, rpc, close, kill } = spare || start(cwd, mcp.allKeys);
  let initHandshakeMs = spare?.initHandshakeMs;
  const timing = () => ({ warmHit: Boolean(spare), ...(initHandshakeMs === undefined ? {} : { initHandshakeMs }) });

  let settled = false;
  let cancelRequested = false;
  let activeThreadId = nativeSessionId || "";
  let activeTurnId = "";
  // Undefined before turn/start, an ordered queue during the RPC, null after its reply.
  let turnStartNotifications;
  let assistantText = "";
  let reasoningText = "";
  let usage = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    contextUsed: 0,
    contextLimit: 475000,
  };

  const streamedMessageItemIds = new Set();
  const streamedReasoningItemIds = new Set();
  const commandOutputs = new Map();
  const backgroundWork = new Set();
  const subagentTools = new Map();
  const pendingPermissions = new Map();
  const pendingQuestions = new Map();

  let resolveTurnCompleted;
  let rejectTurnCompleted;
  const turnCompletedPromise = new Promise((res, rej) => {
    resolveTurnCompleted = res;
    rejectTurnCompleted = rej;
  });
  // Prevent unhandled rejection before `await turnCompletedPromise`
  turnCompletedPromise.catch(() => {});

  const emit = (evt) => {
    try {
      onEvent?.({
        runId,
        threadId,
        provider: "codex",
        timestamp: Date.now(),
        ...evt,
      });
    } catch {}
  };

  const emitHeartbeat = createHeartbeatEmitter(emit, heartbeatIntervalMs);

  function updateBackgroundWork(key, started) {
    if (started) backgroundWork.add(key);
    else backgroundWork.delete(key);
    emit({ type: "background_work", activeCount: backgroundWork.size });
  }

  function belongsToActiveThread(params) {
    const eventThreadId = params?.threadId ?? params?.thread?.id;
    return !eventThreadId || !activeThreadId || eventThreadId === activeThreadId;
  }

  function belongsToActiveTurn(params) {
    const turnId = params?.turnId ?? params?.turn?.id;
    return belongsToActiveThread(params) && (!turnId || turnId === activeTurnId || (!activeTurnId && turnStartNotifications === null));
  }

  function trackBackgroundItem(params, started) {
    const item = params?.item;
    if (compactionEvent.test(item?.type)) {
      // Both item and standalone notifications can describe the same compaction.
      updateBackgroundWork("compaction", started);
    } else if (subagentEvent.test(item?.type)) {
      const id = item.id;
      if (!id) return false;
      const previous = subagentTools.get(id);
      const toolName = item.tool || previous?.toolName || "subagent";
      let status = "completed";
      if (started) status = "in_progress";
      else if (/^(failed|error|declined|rejected)$/i.test(item.status)) status = "failed";
      else if (/^(cancelled|canceled|interrupted)$/i.test(item.status)) status = "cancelled";
      const event = { type: "tool_call", id, toolCallId: id, toolName, name: toolName, kind: "other", status };
      if (started) subagentTools.set(id, event);
      else subagentTools.delete(id);
      emit(event);
    } else {
      return false;
    }
    return true;
  }

  const { sandbox, approvalPolicy, approvalsReviewer } = resolveCodexSandboxAndApproval(permissionMode, interactionMode);
  const autoApprove = sandbox === "danger-full-access";
  const reviewerOverride = approvalsReviewer ? { approvalsReviewer } : {};

  const handlers = {
    onNotification(method, params) {
      if (settled) return;
      // Account notification payloads can contain PII.
      if (!method || method.startsWith("account/")) return;
      if (turnStartNotifications) {
        turnStartNotifications.push([method, params]);
        return;
      }
      const activeTurn = belongsToActiveTurn(params);
      emitHeartbeat(method, !activeTurn);
      if (!activeTurn) return;

      switch (method) {
        case "thread/name/updated": {
          const title = params?.threadName ?? params?.name;
          if (title) emit({ type: "title_updated", title });
          break;
        }
        case "turn/started": {
          const turnId = params?.turnId ?? params?.turn?.id;
          if (!activeTurnId && turnId) activeTurnId = turnId;
          break;
        }
        case "item/reasoning/summaryTextDelta":
        case "item/reasoning/textDelta": {
          const delta = params?.delta ?? "";
          if (delta) {
            if (params?.itemId) streamedReasoningItemIds.add(params.itemId);
            reasoningText += delta;
            emit({ type: "reasoning_delta", delta, text: delta, itemId: params?.itemId });
          }
          break;
        }
        case "item/agentMessage/delta": {
          const delta = params?.delta ?? "";
          if (delta) {
            if (params?.itemId) streamedMessageItemIds.add(params.itemId);
            assistantText += delta;
            emit({
              type: "message_delta",
              delta,
              text: delta,
              itemId: params?.itemId,
            });
          }
          break;
        }
        case "item/commandExecution/outputDelta": {
          const itemId = params?.itemId;
          const delta = params?.delta ?? "";
          if (itemId && delta) {
            const prevOut = commandOutputs.get(itemId) || "";
            const nextOut = prevOut + delta;
            commandOutputs.set(itemId, nextOut);
            emit({
              type: "tool_call",
              toolCallId: itemId,
              id: itemId,
              toolName: "command_execution",
              name: "command_execution",
              kind: "execute",
              status: "in_progress",
              outputDelta: delta,
              output: nextOut,
            });
          }
          break;
        }
        case "item/fileChange/patchUpdated": {
          const itemId = params?.itemId;
          const changes = Array.isArray(params?.changes) ? params.changes : [];
          if (itemId) {
            const diffStr = changes.map((c) => c?.diff || "").filter(Boolean).join("\n");
            emit({
              type: "tool_call",
              toolCallId: itemId,
              id: itemId,
              toolName: "file_change",
              name: "file_change",
              kind: "edit",
              status: "in_progress",
              changes,
              diff: diffStr,
              output: diffStr,
            });
          }
          break;
        }
        case "turn/plan/updated": {
          const planSteps = Array.isArray(params?.plan) ? params.plan : [];
          emit({
            type: "todo_list",
            entries: planSteps.map((s) => ({
              content: s.step || s.content || "",
              status: s.status || "pending",
            })),
            items: planSteps,
          });
          break;
        }
        case "item/started": {
          if (trackBackgroundItem(params, true)) break;
          const toolEvt = mapCodexThreadItemToToolEvent(params?.item, "in_progress");
          if (toolEvt) emit(toolEvt);
          break;
        }
        case "item/completed": {
          const item = params?.item;
          if (!item) break;
          if (trackBackgroundItem(params, false)) break;

          if (item.type === "reasoning" && !streamedReasoningItemIds.has(item.id)) {
            const summaryStr = Array.isArray(item.summary) ? item.summary.join("\n") : "";
            const contentStr = Array.isArray(item.content) ? item.content.join("\n") : "";
            const combined = contentStr || summaryStr;
            if (combined) {
              reasoningText += (reasoningText ? "\n" : "") + combined;
              emit({ type: "reasoning_delta", delta: combined, text: combined, itemId: item.id });
            }
          } else if (item.type === "agentMessage") {
            if (!streamedMessageItemIds.has(item.id) && item.text) {
              assistantText += (assistantText ? "\n" : "") + item.text;
              emit({
                type: "message_delta",
                delta: item.text,
                text: item.text,
                phase: item.phase || "final_answer",
                itemId: item.id,
              });
            } else if (item.phase === "commentary") {
              // Ensure newline separator between commentary and final_answer chunks
              assistantText += "\n";
            }
          } else {
            const accOut = commandOutputs.get(item.id);
            const toolEvt = mapCodexThreadItemToToolEvent(item, undefined, accOut ? { accumulatedOutput: accOut } : {});
            if (toolEvt) emit(toolEvt);
            commandOutputs.delete(item.id);
          }
          break;
        }
        case "thread/tokenUsage/updated": {
          const tu = params?.tokenUsage;
          if (tu) {
            const tot = tu.total || {};
            const last = tu.last || {};
            const windowSize = Number(tu.modelContextWindow) || 475000;
            usage = {
              inputTokens: Number(tot.inputTokens) || 0,
              outputTokens: Number(tot.outputTokens) || 0,
              cachedInputTokens: Number(tot.cachedInputTokens) || 0,
              reasoningOutputTokens: Number(tot.reasoningOutputTokens) || 0,
              totalTokens: Number(tot.totalTokens) || 0,
              contextUsed: Number(last.totalTokens) || Number(tot.totalTokens) || 0,
              contextLimit: windowSize,
            };
            emit({
              type: "usage_updated",
              usage: { ...usage },
              contextUsed: usage.contextUsed,
              contextLimit: windowSize,
            });
          }
          break;
        }
        case "error": {
          const errMsg = safeEngineError(params?.error?.message || params?.message, "Codex turn error");
          if (!params?.willRetry) {
            emit({
              type: "error",
              message: errMsg,
              error: errMsg,
              category: classifyErrorCategory(errMsg),
            });
          }
          break;
        }
        case "turn/completed": {
          resolveTurnCompleted(params?.turn || { status: "completed" });
          break;
        }
        default: {
          const started = backgroundStarted.test(method);
          if (!started && !backgroundFinished.test(method)) break;
          if (compactionEvent.test(method)) {
            updateBackgroundWork("compaction", started);
          } else if (subagentEvent.test(method)) {
            const id = params?.itemId ?? params?.toolCallId ?? params?.agentId ?? params?.id;
            updateBackgroundWork("subagent:" + (id ?? ""), started);
          }
          break;
        }
      }
    },
    async onServerRequest(method, params, rpcId) {
      const legacy = method === "execCommandApproval" || method === "applyPatchApproval";
      const approval = legacy || method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval";
      if (!approval && method !== "item/tool/requestUserInput") return undefined;
      const requestThread = params?.threadId ?? (legacy ? params?.conversationId : undefined);
      if (settled || cancelRequested || !activeThreadId || !activeTurnId || requestThread !== activeThreadId ||
          ((!legacy || params?.turnId != null) && params?.turnId !== activeTurnId)) {
        return method === "item/tool/requestUserInput" ? { answers: {} } : { decision: "decline" };
      }
      if (approval) {
        if (autoApprove) return { decision: "accept" };
        if (approvalPolicy === "never" || !onPermissionRequest) return { decision: "decline" };
        const reqId = `perm_${runId || "codex"}_${rpcId}_${crypto.randomUUID().slice(0, 8)}`;
        const isFile = method.toLowerCase().includes("file") || method.toLowerCase().includes("patch");
        return new Promise((resolve) => {
          pendingPermissions.set(reqId, (decision) => {
            pendingPermissions.delete(reqId);
            resolve({ decision: mapDecisionToCodexApproval(decision) });
          });

          Promise.resolve(
            onPermissionRequest({
              requestId: reqId,
              runId,
              threadId,
              provider: "codex",
              kind: isFile ? "file-change" : "command",
              title: params?.command || params?.reason || (isFile ? "Approve File Change" : "Approve Command"),
              toolCallId: params?.itemId || params?.callId,
              command: params?.command,
              cwd: params?.cwd,
              options: [
                { optionId: "approve_once", name: "批准本次", kind: "allow_once" },
                { optionId: "approve_session", name: "本会话放行", kind: "allow_session" },
                { optionId: "reject", name: "拒绝", kind: "reject_once" },
              ],
              preview: params,
            })
          )
            .then((direct) => {
              if (direct !== undefined && pendingPermissions.has(reqId)) {
                pendingPermissions.get(reqId)(direct);
              }
            })
            .catch(() => {
              if (pendingPermissions.has(reqId)) {
                pendingPermissions.get(reqId)("reject");
              }
            });
        });
      }

      if (method === "item/tool/requestUserInput") {
        if (!onQuestionRequest) {
          return { answers: {} };
        }
        const reqId = `ques_${runId || "codex"}_${rpcId}_${crypto.randomUUID().slice(0, 8)}`;
        return new Promise((resolve) => {
          pendingQuestions.set(reqId, (answers) => {
            pendingQuestions.delete(reqId);
            if (!answers || answers.cancelled) {
              resolve({ answers: {} });
            } else {
              resolve({ answers: answers.answers || answers });
            }
          });

          Promise.resolve(
            onQuestionRequest({
              requestId: reqId,
              runId,
              threadId,
              provider: "codex",
              questions: params?.questions || [],
              toolCallId: params?.itemId,
            })
          )
            .then((direct) => {
              if (direct !== undefined && pendingQuestions.has(reqId)) {
                pendingQuestions.get(reqId)(direct);
              }
            })
            .catch(() => {
              if (pendingQuestions.has(reqId)) {
                pendingQuestions.get(reqId)({});
              }
            });
        });
      }

      return undefined;
    },
  };
  rpc.setHandlers(handlers);

  proc.stdout.once("end", () => rejectTurnCompleted(new Error("Codex app-server stdout closed before turn completed")));
  proc.once("exit", (code, signal) => {
    rejectTurnCompleted(
      new Error(`Codex app-server exited before turn completed (code=${code ?? "null"}, signal=${signal ?? "null"})`)
    );
  });

  const rawResult = (async () => {
    try {
      if (!spare) {
        const started = performance.now();
        await initializeCodex(rpc);
        initHandshakeMs = Math.round(performance.now() - started);
      }

      const modelOverride = model && !isInheritedModel(model) ? { model } : {};
      const effortOverride = effort && !isInheritedEffort(effort)
        ? { effort: normalizeEffortForTarget("codex", model, effort) } : {};
      let effectiveModel;

      let resumed = false;
      if (nativeSessionId) {
        try {
          const resumeRes = await rpc.request(
            "thread/resume",
            {
              threadId: nativeSessionId,
              ...modelOverride,
              cwd,
              sandbox,
              approvalPolicy,
              ...reviewerOverride,
              excludeTurns: true,
            },
            15000
          );
          activeThreadId = resumeRes?.thread?.id || nativeSessionId;
          effectiveModel = safeCatalogText(resumeRes?.thread?.model);
          resumed = true;
        } catch (err) {
          if (!isMissingSessionError(err)) throw err;
        }
      }

      if (!resumed) {
        const startRes = await rpc.request(
          "thread/start",
          {
            ...modelOverride,
            cwd,
            sandbox,
            approvalPolicy,
            ...reviewerOverride,
            ephemeral: Boolean(ephemeral),
          },
          15000
        );
        activeThreadId = startRes?.thread?.id;
        effectiveModel = safeCatalogText(startRes?.thread?.model);
      }

      emit({
        type: "session_bound",
        ...timing(),
        nativeSessionId: activeThreadId,
        sessionId: activeThreadId,
        resumed: resumed && activeThreadId === nativeSessionId,
        ...(effectiveModel ? { effectiveModel } : {}),
      });

      if (cancelRequested) {
        settled = true;
        return {
          status: "interrupted",
          stopReason: "cancelled",
          nativeSessionId: activeThreadId,
          assistantText: assistantText.trim(),
          reasoningText,
          usage,
        };
      }

      const turnPrompt = resolveSessionPrompt(prompt, freshSessionPrompt, resumed && activeThreadId === nativeSessionId);
      const effectivePrompt =
        String(interactionMode || "").toLowerCase() === "plan"
          ? `[PLAN MODE: Analyze thoroughly in read-only mode and present a structured implementation plan without modifying files.]\n\n${turnPrompt}`
          : turnPrompt;

      turnStartNotifications = [];
      const turnStartRes = await rpc.request("turn/start", {
        threadId: activeThreadId,
        ...modelOverride,
        ...effortOverride,
        summary: "detailed",
        input: [{ type: "text", text: effectivePrompt }],
      });

      if (turnStartRes?.turn?.id) {
        activeTurnId = turnStartRes.turn.id;
      }
      const earlyNotifications = turnStartNotifications;
      turnStartNotifications = null;
      for (const [method, params] of earlyNotifications) handlers.onNotification(method, params);

      const finalTurn = await turnCompletedPromise;
      settled = true;

      // Fallback: if finalTurn carries summary items and assistantText was empty
      if (!assistantText.trim() && Array.isArray(finalTurn?.items)) {
        const fallbackMsgs = finalTurn.items
          .filter((it) => it?.type === "agentMessage" && it.text)
          .map((it) => it.text);
        if (fallbackMsgs.length > 0) {
          assistantText = fallbackMsgs.join("\n");
        }
      }

      const turnStatus = String(finalTurn?.status || "completed");
      if (cancelRequested || turnStatus === "interrupted") {
        return {
          status: "interrupted",
          stopReason: "cancelled",
          nativeSessionId: activeThreadId,
          assistantText: assistantText.trim(),
          reasoningText,
          usage,
        };
      }

      if (turnStatus === "failed" || finalTurn?.error) {
        const errMsg = safeEngineError(finalTurn?.error, "Codex turn failed");
        return {
          status: "failed",
          stopReason: "error",
          nativeSessionId: activeThreadId,
          assistantText: assistantText.trim(),
          reasoningText,
          usage,
          error: errMsg,
        };
      }

      return {
        status: "completed",
        stopReason: "end_turn",
        nativeSessionId: activeThreadId,
        assistantText: assistantText.trim(),
        reasoningText,
        usage,
      };
    } catch (err) {
      settled = true;

      if (cancelRequested) {
        return {
          status: "interrupted",
          stopReason: "cancelled",
          nativeSessionId: activeThreadId || undefined,
          assistantText: assistantText.trim(),
          reasoningText,
          usage,
        };
      }

      const activeWriter = /already has an active writer/i.test(String(err?.message || ""));
      const errMsg = activeWriter
        ? "该 Codex 会话仍被另一个进程占用。请等待原回合结束或在原客户端停止后重试；未开启新会话。"
        : safeEngineError(err);
      emit({
        type: "error",
        message: errMsg,
        error: errMsg,
        category: classifyErrorCategory(errMsg, err?.rpcCode),
      });

      return {
        status: "failed",
        stopReason: "error",
        nativeSessionId: activeThreadId || nativeSessionId || undefined,
        assistantText: assistantText.trim(),
        reasoningText,
        usage,
        error: errMsg,
        ...(activeWriter ? { code: "CODEX_ACTIVE_WRITER" } : {}),
      };
    } finally {
      turnStartNotifications = null;
      for (const event of subagentTools.values()) emit({ ...event, status: "cancelled" });
      subagentTools.clear();
      if (backgroundWork.size) {
        backgroundWork.clear();
        emit({ type: "background_work", activeCount: 0 });
      }
    }
  })().then(value => ({ ...value, ...(ephemeral ? { nativeSessionId: undefined } : {}), ...timing() }));
  const { result, closed } = settleTurnWithClose(rawResult, async () => {
    for (const resolve of pendingPermissions.values()) resolve("cancel");
    for (const resolve of pendingQuestions.values()) resolve({ cancelled: true });
    await close();
  }, emit, asyncTeardown);

  return {
    async cancel() {
      cancelRequested = true;
      await gracefulCancelWithEscalation(
        proc,
        async () => {
          if (activeThreadId && activeTurnId) {
            await rpc.request(
              "turn/interrupt",
              { threadId: activeThreadId, turnId: activeTurnId },
              1800
            );
          }
        },
        () => settled,
        2000,
        kill
      );
    },
    async forceKill() {
      cancelRequested = true;
      for (const [, res] of pendingPermissions) res("cancel");
      pendingPermissions.clear();
      for (const [, res] of pendingQuestions) res({ cancelled: true });
      pendingQuestions.clear();
      await kill();
    },
    async steer(text) {
      if (settled || !activeThreadId || !activeTurnId) {
        return { supported: false };
      }
      try {
        await rpc.request(
          "turn/steer",
          {
            threadId: activeThreadId,
            expectedTurnId: activeTurnId,
            input: [{ type: "text", text: String(text ?? "") }],
          },
          5000
        );
        return { supported: true };
      } catch {
        return { supported: false };
      }
    },
    async respondPermission(reqId, decision) {
      const resolver = pendingPermissions.get(reqId);
      if (settled || cancelRequested || !resolver) return false;
      resolver(decision);
      return true;
    },
    async respondQuestion(reqId, answers) {
      const resolver = pendingQuestions.get(reqId);
      if (settled || cancelRequested || !resolver) return false;
      resolver(answers);
      return true;
    },
    result,
    closed,
  };
}

function parseReviewFindings(reviewText) {
  if (!reviewText) return [];
  const findings = [];
  const regex = /^-\s*\[(P[0-3])\]\s*(.+?)(?:\s+[—-]\s+([^\n]+))?$/gm;
  let match;
  while ((match = regex.exec(reviewText)) !== null) {
    findings.push({
      priority: match[1],
      title: match[2].trim(),
      location: match[3]?.trim() || null,
    });
  }
  return findings;
}

/**
 * Run non-interactive defect-first code review via `codex exec review --json`
 * (Default model: `gpt-6-astra`).
 */
export function runCodexReview({
  cwd,
  scope = "uncommitted",
  baseBranch,
  commitSha,
  model,
  effort,
  prompt,
  ephemeral = true,
  asyncTeardown = true,
  inheritHostMcp = false,
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  onEvent,
  resolveBinary = resolveCodexBinary,
} = {}) {
  cwd = nativePath(cwd || process.env.AGENT_TOWER_DEFAULT_ROOT || ensureMainRoot());
  const bin = resolveBinary();
  const args = [
    ...(bin.prefixArgs || []),
    "exec", "--sandbox", "read-only",
    "review",
    "--json",
    ...(ephemeral ? ["--ephemeral"] : []),
    ...(model && !isInheritedModel(model) ? ["-m", model] : []),
    ...(effort && !isInheritedEffort(effort)
      ? ["-c", `model_reasoning_effort=${JSON.stringify(normalizeEffortForTarget("codex", model, effort))}`] : []),
  ];

  // Note: clap makes --uncommitted, --base, --commit, and positional [PROMPT] mutually exclusive.
  // When both a target flag and custom prompt are supplied, pass custom instructions via -c developer_instructions.
  const normScope = String(scope || "uncommitted").trim().toLowerCase();
  let usedTargetFlag = false;

  if (commitSha || normScope === "commit") {
    args.push("--commit", commitSha || "HEAD");
    usedTargetFlag = true;
  } else if (baseBranch || normScope === "base" || normScope === "branch") {
    args.push("--base", baseBranch || "main");
    usedTargetFlag = true;
  } else if (normScope === "custom" && prompt) {
    args.push(String(prompt));
  } else {
    args.push("--uncommitted");
    usedTargetFlag = true;
  }

  if (usedTargetFlag && prompt && String(prompt).trim()) {
    args.push("-c", `developer_instructions=${JSON.stringify(String(prompt).trim())}`);
  }

  // Must ignore stdin so `codex exec` never blocks waiting for piped stdin EOF!
  const env = buildCleanChildEnv(bin.env);
  const mcp = codexMcpIsolation(cwd, env, inheritHostMcp);
  args.splice((bin.prefixArgs || []).length, 0, ...codexMcpArgs(mcp.allKeys));
  const processGroup = process.platform !== "win32";
  const proc = spawnNoWindow(bin.command, args, {
    cwd,
    detached: processGroup,
    stdio: ["ignore", "pipe", "pipe"],

    env,
  });

  let settled = false;
  let cancelRequested = false;
  let reviewText = "";
  let streamErrorMsg = "";
  let stderrTail = "";
  const exit = new Promise((resolve, reject) => {
    proc.once("error", reject);
    proc.once("exit", (code) => resolve(code ?? 1));
  });
  exit.catch(() => {});
  let usage = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
  };

  const emit = (evt) => {
    try {
      onEvent?.({
        provider: "codex",
        timestamp: Date.now(),
        ...evt,
      });
    } catch {}
  };
  const emitHeartbeat = createHeartbeatEmitter(emit, heartbeatIntervalMs);

  proc.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString("utf-8")).slice(-2000);
  });

  const rawReviewResult = (async () => {
    try {
      const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let evt;
        try {
          evt = JSON.parse(trimmed);
        } catch {
          continue;
        }
        emitHeartbeat(evt?.type);
        if (!evt || typeof evt !== "object") continue;

        if (evt.type === "thread.started" && evt.thread_id) {
          emit({ type: "session_bound", nativeSessionId: evt.thread_id, sessionId: evt.thread_id, resumed: false });
        } else if (evt.type === "item.started" && evt.item?.type === "command_execution") {
          emit({
            type: "tool_call",
            toolCallId: evt.item.id,
            id: evt.item.id,
            toolName: "command_execution",
            name: "command_execution",
            kind: "execute",
            title: evt.item.command || "Review Check",
            status: "in_progress",
            input: { command: evt.item.command },
          });
        } else if (evt.type === "item.completed" && evt.item) {
          const it = evt.item;
          if (it.type === "reasoning" && it.text) {
            emit({ type: "reasoning_delta", delta: it.text, text: it.text });
          } else if (it.type === "command_execution") {
            emit({
              type: "tool_call",
              toolCallId: it.id,
              id: it.id,
              toolName: "command_execution",
              name: "command_execution",
              kind: "execute",
              title: it.command || "Review Check",
              status: it.status === "failed" ? "failed" : "completed",
              input: { command: it.command },
              output: it.aggregated_output || "",
              exitCode: it.exit_code ?? 0,
            });
          } else if (it.type === "agent_message" && it.text) {
            reviewText = reviewText ? `${reviewText}\n\n${it.text}` : it.text;
            emit({ type: "message_delta", delta: it.text, text: it.text, phase: "final_answer" });
          }
        } else if (evt.type === "turn.failed" || evt.type === "error") {
          streamErrorMsg = safeEngineError(evt.error?.message || evt.message || evt.error, `Codex review: ${evt.type}`);
        } else if (evt.type === "turn.completed" && evt.usage) {
          usage = {
            inputTokens: Number(evt.usage.input_tokens) || 0,
            outputTokens: Number(evt.usage.output_tokens) || 0,
            cachedInputTokens: Number(evt.usage.cached_input_tokens) || 0,
            reasoningOutputTokens: Number(evt.usage.reasoning_output_tokens) || 0,
            totalTokens: (Number(evt.usage.input_tokens) || 0) + (Number(evt.usage.output_tokens) || 0),
          };
          emit({ type: "usage_updated", usage: { ...usage } });
        }
      }

      const exitCode = await exit;

      settled = true;
      if (cancelRequested) {
        return {
          status: "interrupted",
          reviewText,
          findings: parseReviewFindings(reviewText),
          usage,
        };
      }

      if (streamErrorMsg || exitCode !== 0) {
        const errMsg = streamErrorMsg || safeEngineError(stderrTail.trim(), `codex exec review exited with code ${exitCode}`);
        emit({ type: "error", message: errMsg, error: errMsg, category: classifyErrorCategory(errMsg) });
        return {
          status: "failed",
          reviewText,
          findings: [],
          usage,
          error: errMsg,
        };
      }

      return {
        status: "completed",
        reviewText,
        findings: parseReviewFindings(reviewText),
        usage,
      };
    } catch (err) {
      settled = true;
      if (cancelRequested) {
        return { status: "interrupted", reviewText, findings: parseReviewFindings(reviewText), usage };
      }
      const errMsg = safeEngineError(err);
      emit({ type: "error", message: errMsg, error: errMsg, category: classifyErrorCategory(errMsg) });
      return { status: "failed", reviewText, findings: [], usage, error: errMsg };
    }
  })();

  const { result, closed } = settleTurnWithClose(rawReviewResult, async () => {
    await forceKillProcessTree(proc, { processGroup });
    await exit.catch(() => {});
    proc.stdout.destroy();
    proc.stderr.destroy();
  }, emit, asyncTeardown);

  return {
    async cancel() {
      if (settled) return;
      cancelRequested = true;
      await gracefulCancelWithEscalation(proc, () => {
        if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
        if (processGroup) process.kill(-proc.pid, "SIGINT");
        // Node's SIGINT on Windows kills immediately. Try closing the tree before the forced fallback.
        else return captureNoWindow("taskkill.exe", ["/PID", String(proc.pid), "/T"], { timeoutMs: 1000 });
      }, () => settled, 2000, () => forceKillProcessTree(proc, { processGroup }));
    },
    async forceKill() {
      cancelRequested = true;
      await forceKillProcessTree(proc, { processGroup });
    },
    result,
    closed,
  };
}
