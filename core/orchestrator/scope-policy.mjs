import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { inside, inspectProjectRoot } from "../storage-paths.mjs";
import { projectEnabled as projectTakeoverEnabled, resolveProjectRootSync } from "../global-settings.mjs";
import {
  assembleSpecPrompt, hasActiveProjectSpecs, hasCouncilsIndex, hasPlansIndex, inspectSpecPath, projectSpecFileStamps,
  readOnlyGit, readPlanDocument, readProjectSpecs, resolveEvolutionIndexPath, resolveRoadmapDocPath, specSelection,
} from "../spec-context.mjs";
import {
  inferCallingHostConversation,
  readNativeSwarmSnapshot,
  readTranscriptCompactionWatermark,
  resolveConversationRoot,
  resolveDefaultAppDataDir,
} from "../engines/agy-native.mjs";
import {
  ACTIVE_RUN_STATUSES,
  ROOT_REJECTION_TEXT,
  isIsolatedWorktreePath,
  isTestRunPath,
  normalizeProjectPath,
  projectPathKey,
} from "./helpers.mjs";
import {
  MODE_PLAYBOOK_REVISION,
  buildModePlaybook,
  dispatchEnabledForMode,
  normalizeMemberPool,
  normalizeModeProfiles,
  normalizeOrchestrationMode,
  nativeHostToolIdentity,
  swarmMemberName,
} from "../catalog.mjs";

const PROJECT_CONTEXT_LIMIT = 1536;
const guardedHostTools = new Set(["invoke_subagent", "define_subagent", "run_workflow", "swarm"]);
const SPEC_INDEX_LINK = ".agent-tower/spec/INDEX.md";
const SPEC_MAINTENANCE = "【规范维护】主会话与干活成员只读消费项目规范，由专职规范维护官提案，经用户确认后落盘。";
const singleLine = text => text.replace(/[<>]/g, char => char === "<" ? "&lt;" : "&gt;").replace(/[\r\n\t]+/g, " ");

const DIRECT_DOC_PATHS = [".agent-tower/docs/ROADMAP.md", ".agent-tower/docs/evolution/INDEX.md"];
const RELAY_DOC_PATHS = [".agent-tower/docs/ROADMAP.md", ".agent-tower/plans/INDEX.md"];
const COMPLEX_DOC_PATHS = [...RELAY_DOC_PATHS, ".agent-tower/docs/evolution/INDEX.md", ".agent-tower/councils/INDEX.md"];

function fileStamp(file) {
  try {
    const stat = inspectSpecPath(file);
    return stat?.isFile() ? [stat.mtimeMs, stat.size, stat.ctimeMs, stat.ino] : null;
  } catch { return null; }
}

function readHostProjectContext(root, specEnabled, orchestrationMode) {
  const empty = { projectContextBlock: "", contextHash: "" };
  if (!root) return empty;
  const specs = specEnabled ? readProjectSpecs(root).specs : [];
  const roadmap = resolveRoadmapDocPath(root);
  const evolution = orchestrationMode !== "relay" ? resolveEvolutionIndexPath(root) : "";
  const councils = orchestrationMode === "complex" && hasCouncilsIndex(root);
  const plans = orchestrationMode !== "direct" && hasPlansIndex(root);
  if (!specs.length && !roadmap && !evolution && !councils && !plans) return empty;

  // Include spec revisions and titles in the fingerprint even when their visible path has not changed.
  const contextHash = createHash("sha256").update(JSON.stringify([root, specEnabled, roadmap, evolution, councils, plans,
    specs.map(({ key, title, relPath, sha256 }) => [key, title, relPath, sha256])])).digest("hex");
  const start = `<agent_tower_project_context sha="${contextHash.slice(0, 12)}">`;
  const end = "</agent_tower_project_context>";
  const footer = [
    ...(roadmap ? [`- ${roadmap} · 路线图入口，执行阶段按需隔离。`] : []),
    ...(evolution ? [`- ${evolution} · 历史演进与曾否决方案索引。`] : []),
    ...(councils ? ["- .agent-tower/councils/INDEX.md · 军师会审纪要索引（续议同题可查阅，新会审按四段式归档）。"] : []),
    ...(plans ? ["- .agent-tower/plans/INDEX.md · 定稿施工规划索引（派工与终审对照 Checklist）。"] : []),
    ...(specEnabled ? [SPEC_MAINTENANCE] : []), end,
  ];
  const lines = [];
  const render = (more = []) => [start, ...lines, ...more, ...footer].join("\n");
  const overflow = count => `- 另有 ${count} 份规范，查阅 ${SPEC_INDEX_LINK}。`;
  for (const [index, spec] of specs.entries()) {
    const rawTitle = spec.title && spec.title !== spec.id ? spec.title.trim() : "";
    const shortTitle = rawTitle ? ` · ${rawTitle.length > 26 ? `${rawTitle.slice(0, 25)}…` : rawTitle}` : "";
    const shortScopes = spec.scopes.length ? ` · scopes: ${spec.scopes.slice(0, 3).join(", ")}${spec.scopes.length > 3 ? ", …" : ""}` : "";
    const line = singleLine(`- ${spec.key}${spec.required ? " [必读]" : ""}${shortScopes}${shortTitle} (${spec.relPath})`);
    const remaining = specs.length - index - 1;
    const preview = render(remaining ? [line, overflow(remaining)] : [line]);
    if (Buffer.byteLength(preview) > PROJECT_CONTEXT_LIMIT) {
      lines.push(overflow(remaining + 1));
      break;
    }
    lines.push(line);
  }
  return { projectContextBlock: render(), contextHash };
}

export function createScopePolicyModule(ctx) {
  // Explicit host workspace hints take precedence over an implicit binding to the default DB.
  const policyWorkspaces = new Map();
  const pendingPlaybookCommits = new Map();
  const recentProjectHosts = new Map();
  let lastActiveHost = { rootConversationId: "", workspace: "", updatedAt: 0 };
  const lastActiveHostTtlMs = 30 * 60 * 1000;

  function inspectHostProjectRoot(candidate) {
    if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return {};
    try {
      // Check the original path before inspectProjectRoot can resolve links.
      inspectSpecPath(path.resolve(candidate));
      const result = inspectProjectRoot(candidate, ctx.dataDir);
      return isTestRunPath(result.root) ? {} : result;
    } catch { return {}; }
  }

  function normalizeHostWorkspace(candidate) {
    const root = inspectHostProjectRoot(candidate).root;
    if (!root || !isIsolatedWorktreePath(root)) return root || "";
    const marker = [...root.matchAll(/[\\/]\.agent-tower[\\/]worktrees[\\/]/gi)].at(-1);
    return marker ? inspectHostProjectRoot(root.slice(0, marker.index)).root || "" : root;
  }

  function isUmbrellaContainer(dir) {
    const root = inspectHostProjectRoot(dir).root;
    if (!root) return false;
    return !inspectSpecPath(path.join(root, ".git")) && !ctx.db.isProjectSpecEnabled(root) && !hasActiveProjectSpecs(root);
  }

  function uniqueInnerConversationWorkspace(root, umbrella) {
    if (!root || !umbrella || !isUmbrellaContainer(umbrella)) return "";
    const key = String(root).trim().toLowerCase();
    const matches = new Map();
    for (const thread of ctx.db.listThreads({ rootConversationId: root, includeSubagents: true, includeQueue: false, limit: 500 })) {
      if (thread.isNativeHost || String(threadPolicyRoot(thread) || "").toLowerCase() !== key) continue;
      const candidate = normalizeHostWorkspace(thread.meta?.projectRoot || thread.workspace || (!isIsolatedWorktreePath(thread.cwd) ? thread.cwd : ""));
      if (!candidate || !inside(umbrella, candidate) || isUmbrellaContainer(candidate)) continue;
      matches.set(projectPathKey(candidate), candidate);
      if (matches.size > 1) return "";
    }
    return matches.size === 1 ? [...matches.values()][0] : "";
  }

  function refineUmbrellaWorkspace(root, candidate) {
    const norm = normalizeHostWorkspace(candidate);
    const cleanRoot = String(root || "").trim();
    if (!cleanRoot || !norm) return norm;
    const rawBound = policyWorkspaces.get(cleanRoot.toLowerCase()) || ctx.db.getConversationPolicyRecord(cleanRoot)?.workspace;
    const normBound = normalizeHostWorkspace(rawBound);
    if (normBound && normBound !== norm && inside(norm, normBound) && isUmbrellaContainer(norm) && !isUmbrellaContainer(normBound)) {
      return normBound;
    }
    return uniqueInnerConversationWorkspace(cleanRoot, norm) || norm;
  }

  function promoteUmbrellaWorkspace(root, targetWorkspace) {
    const cleanRoot = String(root || "").trim();
    const inner = normalizeHostWorkspace(targetWorkspace);
    if (!cleanRoot || !inner || isUmbrellaContainer(inner)) return "";
    const key = cleanRoot.toLowerCase();
    const currentBound = normalizeHostWorkspace(policyWorkspaces.get(key) || ctx.db.getConversationPolicyRecord(cleanRoot)?.workspace);
    const recentWs = lastActiveHost.rootConversationId.toLowerCase() === key ? normalizeHostWorkspace(lastActiveHost.workspace) : "";
    const hostThread = ctx.hostSync?.findThreadByHostConversationId?.(cleanRoot);
    const hostWs = normalizeHostWorkspace(hostThread?.meta?.projectRoot || hostThread?.workspace || hostThread?.cwd);
    const umbrella = [currentBound, recentWs, hostWs].find(cand => cand && inside(cand, inner) && isUmbrellaContainer(cand));
    if (!umbrella) return "";
    for (const thread of ctx.db.listThreads({ rootConversationId: cleanRoot, includeSubagents: true, includeQueue: false, limit: 500 })) {
      if (thread.isNativeHost || String(threadPolicyRoot(thread) || "").toLowerCase() !== key) continue;
      const other = normalizeHostWorkspace(thread.meta?.projectRoot || thread.workspace || (!isIsolatedWorktreePath(thread.cwd) ? thread.cwd : ""));
      if (other && inside(umbrella, other) && !isUmbrellaContainer(other) && projectPathKey(other) !== projectPathKey(inner)) return "";
    }
    if (!currentBound || projectPathKey(currentBound) === projectPathKey(umbrella)) {
      rememberPolicyWorkspace(key, inner);
      const existingPolicy = ctx.db.getConversationPolicyRecord(cleanRoot);
      if (existingPolicy && projectPathKey(existingPolicy.workspace) !== projectPathKey(inner)) {
        ctx.db.setConversationPolicyRecord({
          conversationId: cleanRoot,
          orchestrationMode: existingPolicy.orchestrationMode,
          dispatchEnabled: existingPolicy.dispatchEnabled,
          source: existingPolicy.source || "explicit",
          workspace: inner,
        });
      }
    }
    if (recentWs && projectPathKey(recentWs) === projectPathKey(umbrella)) {
      lastActiveHost = { ...lastActiveHost, workspace: inner };
    }
    if (hostThread?.isNativeHost && hostWs && projectPathKey(hostWs) === projectPathKey(umbrella)) {
      ctx.db.upsertThread({
        id: hostThread.id,
        workspace: inner,
        cwd: hostThread.worktreePath ? hostThread.cwd : inner,
        meta: { ...(hostThread.meta || {}), workspace: inner, projectRoot: inner },
      });
    }
    return inner;
  }

  function getBoundPolicyWorkspace(root) {
    const cleanRoot = String(root || "").trim();
    if (!cleanRoot) return undefined;
    const raw = policyWorkspaces.get(cleanRoot.toLowerCase()) || ctx.db.getConversationPolicyRecord(cleanRoot)?.workspace;
    return raw ? refineUmbrellaWorkspace(cleanRoot, raw) || raw : undefined;
  }

  function rememberPolicyWorkspace(key, workspace) {
    policyWorkspaces.delete(key);
    policyWorkspaces.set(key, workspace);
    if (policyWorkspaces.size > 256) policyWorkspaces.delete(policyWorkspaces.keys().next().value);
  }

  function recordActiveHost(root, params = {}, workspace) {
    if (params._standalone || !root || ctx.db.isManagedChildSession(root) || ctx.db.isManagedChildSession(params.conversationId)) return;
    const key = root.toLowerCase();
    const caller = String(params.conversationId || "").trim().toLowerCase();
    if (params.syncHostPlaybook && caller && caller !== key) return;
    const resolved = normalizeHostWorkspace(workspace === undefined ? hostProjectRoot(root, params) : workspace);
    const refined = refineUmbrellaWorkspace(root, resolved) || resolved;
    if (refined) rememberPolicyWorkspace(key, refined);
    lastActiveHost = {
      rootConversationId: root,
      workspace: refined,
      updatedAt: Date.now(),
    };
    if (refined) {
      const project = projectPathKey(resolveSyncWorkspace(refined));
      recentProjectHosts.delete(project);
      recentProjectHosts.set(project, lastActiveHost);
      if (recentProjectHosts.size > 256) recentProjectHosts.delete(recentProjectHosts.keys().next().value);
    }
  }

  function getLastActiveHost() {
    return lastActiveHost.rootConversationId && Date.now() - lastActiveHost.updatedAt < lastActiveHostTtlMs
      ? { ...lastActiveHost } : null;
  }

  function getSuggestedConversation({ workspace = "", availableConversations = [] } = {}) {
    const recent = getLastActiveHost();
    const recentKey = projectPathKey(recent?.workspace);
    const recentProject = ctx.repoRootCache.get(recentKey) || recent?.workspace;
    if (recent && (!workspace || projectPathKey(recentProject) === projectPathKey(workspace) || inside(workspace, recentProject))) {
      const id = recent.rootConversationId.toLowerCase();
      if (availableConversations.some(c => c.rootConversationId.toLowerCase() === id)) return recent.rootConversationId;
    }
    return availableConversations.length === 1 ? availableConversations[0].rootConversationId : null;
  }

  function hostProjectRoot(root, params) {
    const record = ctx.db.getConversationPolicyRecord(root);
    const thread = ctx.db.getConversationThread(root) || ctx.db.getThread(root, { includeQueue: false });
    const reported = [...(Array.isArray(params.workspacePaths) ? params.workspacePaths : []), params.workspace, params.cwd];
    const bound = [policyWorkspaces.get(root.toLowerCase()), thread?.meta?.projectRoot, thread?.workspace, thread?.cwd,
      record?.workspace !== ctx.db.defaultStudioRoot ? record?.workspace : undefined];
    const candidates = params.syncHostPlaybook ? [...reported, ...bound] : [...bound, ...reported];
    for (const candidate of candidates) {
      const workspace = normalizeHostWorkspace(candidate);
      if (workspace) return refineUmbrellaWorkspace(root, workspace) || workspace;
    }
    return undefined;
  }

  function resolveSyncWorkspace(candidate) {
    if (!candidate) return "";
    const cached = ctx.repoRootCache?.get(projectPathKey(candidate));
    if (cached) return cached;
    const resolved = resolveProjectRootSync(candidate, ctx.db.getSettings()?.projectProfiles);
    return (resolved && inspectHostProjectRoot(resolved).root) || candidate;
  }

  function configWorkspace(params = {}, root = policyRoot(params)) {
    const explicit = normalizeHostWorkspace(params.workspace || params.cwd);
    if (explicit) {
      const resolved = resolveSyncWorkspace(explicit);
      return root ? refineUmbrellaWorkspace(root, resolved) || resolved : resolved;
    }
    const thread = ctx.db.getThread(params.threadId || params.parentThreadId || params.taskId || params.id, { includeQueue: false });
    const fallback = normalizeHostWorkspace(thread?.meta?.projectRoot || thread?.workspace || thread?.cwd) ||
      (root && (hostProjectRoot(root, params) || normalizeHostWorkspace(getBoundPolicyWorkspace(root)) ||
        (lastActiveHost.rootConversationId.toLowerCase() === root.toLowerCase() ? normalizeHostWorkspace(lastActiveHost.workspace) : ""))) || "";
    const resolved = fallback ? resolveSyncWorkspace(fallback) : "";
    return root && resolved ? refineUmbrellaWorkspace(root, resolved) || resolved : resolved;
  }

  async function resolveConfigWorkspace(params) {
    const workspace = configWorkspace(params);
    return workspace ? normalizeHostWorkspace(await ctx.queries.resolveRepoRootCached(workspace)) : "";
  }

  // Explicit directories are fail-closed: a missing, non-directory or sensitive path is rejected instead of silently
  // running in the default root (which would cross-contaminate another project). Only an absent cwd uses defaults.
  function assertUsableRoot(candidate, label = "cwd") {
    const { root, reason } = inspectProjectRoot(candidate, ctx.dataDir);
    if (root) return root;
    throw Object.assign(new Error(`${label} 不可用（${ROOT_REJECTION_TEXT[reason] || reason}），已拒绝执行。`),
      { code: "CWD_REJECTED", reason, details: { reason } });
  }

  function explicitExecutionRoot(params = {}) {
    const cwd = params.cwd === undefined ? null : assertUsableRoot(params.cwd, "cwd");
    const workspace = params.workspace === undefined ? null : assertUsableRoot(params.workspace, "workspace");
    return cwd || workspace;
  }

  function executionRoot(params = {}) {
    const explicit = explicitExecutionRoot(params);
    if (explicit) return explicit;
    const parent = ctx.db.getThread(params.parentThreadId || params.threadId) ||
      ctx.hostSync.findThreadByHostConversationId(params.parentConversationId || params.conversationId);
    return ctx.db.resolveRoot(parent?.meta?.projectRoot || parent?.workspace || parent?.cwd || configWorkspace(params));
  }

  function resolveEffectiveRootConversationId({
    conversationId = "",
    parentConversationId = "",
    parentThreadId = "",
    cwd = "",
    appDataDir = "",
    allowInfer = false,
    strictIncomplete = false,
  } = {}) {
    const appDir = resolveDefaultAppDataDir(appDataDir || ctx.hostContext.appDataDir, ctx.hostSync.buildHostEnvForDriver());

    if (parentThreadId) {
      const pThread = ctx.db.getThread(parentThreadId, { includeQueue: false });
      const pRoot = pThread?.rootConversationId || pThread?.meta?.rootConversationId || pThread?.hostConversationId || "";
      if (pRoot) {
        const resolvedParent = resolveConversationRoot(pRoot, appDir, { strictIncomplete });
        // Only overwrite pRoot with Swarm coordinator root if pRoot wasn't already an isolated synthetic conversation
        if (resolvedParent && resolvedParent !== pRoot) return resolvedParent;
        return pRoot;
      }
    }

    const rawConv = String(parentConversationId || conversationId || "").trim();
    if (rawConv) {
      return resolveConversationRoot(rawConv, appDir, { strictIncomplete });
    }

    if (allowInfer) {
      return inferCallingHostConversation({ appDataDir: appDir, cwd, maxAgeMs: 60000, strictIncomplete });
    }

    return "";
  }

  function threadPolicyRoot(thread) {
    if (!thread) return "";
    const directRoot = thread.rootConversationId || thread.meta?.rootConversationId;
    if (directRoot) return directRoot;
    const seen = new Set();
    let hostId = "";
    while (thread && !seen.has(thread.id)) {
      seen.add(thread.id);
      if (thread.meta?.rootConversationId) return thread.meta.rootConversationId;
      hostId = thread.hostConversationId || hostId;
      thread = thread.parentThreadId && ctx.db.getThread(thread.parentThreadId, { includeQueue: false });
    }
    return hostId;
  }

  function policyRoot(params = {}, { strictIncomplete = false } = {}) {
    for (const id of [params.conversationId, params.parentConversationId, params.parentThreadId, params.threadId, params.taskId, params.id]) {
      if (!id) continue;
      const thread = ctx.db.getThread(id, { includeQueue: false }) || ctx.db.getConversationThread(id);
      const mapped = threadPolicyRoot(thread);
      // A self-binding can be created by passive UI sync while a parent transcript is incomplete.
      const conversationKey = id === params.conversationId || id === params.parentConversationId;
      if (strictIncomplete && mapped && (mapped.toLowerCase() === String(id).toLowerCase() ||
          (thread.isNativeHost && !thread.parentThreadId && mapped.toLowerCase() === thread.hostConversationId.toLowerCase()))) {
        return resolveEffectiveRootConversationId({ conversationId: mapped, appDataDir: params.appDataDir, strictIncomplete });
      }
      if (mapped) return mapped;
      if (conversationKey && !thread) {
        return resolveEffectiveRootConversationId({ conversationId: id, appDataDir: params.appDataDir, strictIncomplete });
      }
      if (conversationKey && strictIncomplete) return null;
    }
    return "";
  }

  function withDispatchConversation(params) {
    if (params.conversationId || params.parentConversationId || params.parentThreadId || params.threadId || params._skipInferConversation) return params;
    if (params._agentTowerSurface === "mcp" && (params.cwd || params.workspace)) {
      const workspace = configWorkspace({ cwd: params.cwd || params.workspace });
      return inferProjectConversation(params, workspace);
    }
    const conversationId = resolveEffectiveRootConversationId({ cwd: executionRoot(params), appDataDir: params.appDataDir, allowInfer: true });
    return conversationId ? { ...params, conversationId } : params;
  }

  function resolveCapabilitiesConversation(params = {}, workspace = "") {
    if (params._agentTowerSurface !== "mcp" || !workspace) return params;
    if (params.conversationId || params.parentConversationId || params.parentThreadId || params.threadId) {
      const bound = getBoundPolicyWorkspace(policyRoot(params));
      return bound && projectPathKey(resolveSyncWorkspace(bound)) !== projectPathKey(workspace) ? { workspace } : params;
    }
    return inferProjectConversation(params, workspace, "orchestrator_capabilities");
  }

  function inferProjectConversation(params, workspace, toolName) {
    if (!workspace) return params;
    const projectKey = projectPathKey(workspace);
    const sameProject = candidate => Boolean(candidate && projectPathKey(resolveSyncWorkspace(candidate)) === projectKey);
    const recent = recentProjectHosts.get(projectKey);
    const fallback = recent && Date.now() - recent.updatedAt < lastActiveHostTtlMs &&
      sameProject(getBoundPolicyWorkspace(recent.rootConversationId)) ? recent.rootConversationId : "";
    const appDataDir = resolveDefaultAppDataDir(params.appDataDir || ctx.hostContext.appDataDir, ctx.hostSync.buildHostEnvForDriver());
    const inferred = inferCallingHostConversation({
      appDataDir, cwd: params.cwd || workspace, toolName, strictIncomplete: false,
      acceptCandidate(root, { projectCall }) {
        if (fallback && !projectCall) return false;
        const bound = getBoundPolicyWorkspace(root) || hostProjectRoot(root, {});
        return bound ? sameProject(bound) : projectCall;
      },
    });
    const conversationId = inferred || fallback;
    return conversationId ? { ...params, conversationId } : params;
  }

  function readConversationPolicy(rootConversationId, settings = ctx.db.getSettings(), workspace = configWorkspace({}, rootConversationId), externalDispatch = false) {
    const defaultOrchestrationMode = normalizeOrchestrationMode(
      settings.defaultOrchestrationMode,
      settings.defaultDispatchEnabled ? "relay" : "direct",
      settings.customPipelines,
    );
    const defaultDispatchEnabled = dispatchEnabledForMode(defaultOrchestrationMode);
    const record = rootConversationId ? ctx.db.getConversationPolicyRecord(rootConversationId) : null;
    const projectEnabled = projectTakeoverEnabled(settings, workspace);
    const useDispatchDefault = externalDispatch && defaultDispatchEnabled &&
      settings.projectProfiles?.[projectPathKey(resolveProjectRootSync(workspace, settings.projectProfiles))]?.enabled !== false;
    const orchestrationMode = normalizeOrchestrationMode(
      record?.orchestrationMode,
      rootConversationId === null ? "direct" : defaultOrchestrationMode,
      settings.customPipelines,
    );
    return {
      conversationId: rootConversationId, rootConversationId,
      orchestrationMode,
      lastDispatchMode: record?.lastDispatchMode ?? (dispatchEnabledForMode(orchestrationMode) ? orchestrationMode : "relay"),
      projectEnabled, nativePassthrough: !projectEnabled || (rootConversationId !== null && orchestrationMode === "passthrough"),
      dispatchEnabled: (projectEnabled || useDispatchDefault) && dispatchEnabledForMode(orchestrationMode) && record?.dispatchEnabled !== false,
      defaultOrchestrationMode,
      defaultDispatchEnabled,
      policyRevision: record?.policyRevision ?? 0,
      source: record?.source ?? "default",
      updatedAt: record?.updatedAt ?? null,
    };
  }

  function dispatchBypass(params, targetThread) {
    const thread = targetThread || (params.threadId && ctx.db.getThread(params.threadId, { includeQueue: false }));
    const fromMcp = params._agentTowerSurface === "mcp";
    const manualCuration = !fromMcp && thread?.role === "curator" &&
      (params._manualCurationBypass === true || thread.meta?.triggerSource === "manual");
    const strict = { strictIncomplete: true };
    const root = policyRoot(params, strict);
    const related = [
      root,
      threadPolicyRoot(targetThread),
      params.parentThreadId && policyRoot({ parentThreadId: params.parentThreadId }),
      params.parentConversationId && policyRoot({ conversationId: params.parentConversationId, appDataDir: params.appDataDir }, strict),
    ].filter(id => id || id === null);
    for (const id of new Set(related.length ? related : [root])) {
      const workspace = configWorkspace({
        ...params,
        workspace: thread?.meta?.projectRoot || thread?.workspace || params.workspace,
        cwd: thread?.cwd || params.cwd,
      }, id);
      const settings = ctx.db.getSettings(workspace);
      const policy = readConversationPolicy(id, settings, workspace, !fromMcp);
      const activeMode = () => getActiveModeSummary(id ?? "", { policy, settings });
      if (!policy.projectEnabled && !policy.dispatchEnabled) {
        return {
          ok: true, bypassed: true, code: "project_disabled", mode: "project_disabled",
          projectEnabled: false, nativePassthrough: true, dispatchEnabled: false, sideEffects: false,
          summary: "本项目未启用 AgentTower 接管。",
          instruction: "请直接在宿主会话中继续，使用宿主原生能力。",
          activeMode: activeMode(),
        };
      }
      if (!policy.dispatchEnabled && (!manualCuration || id === null)) {
        if (policy.orchestrationMode === "passthrough") {
          return {
            ok: true, bypassed: true, code: "host_passthrough", mode: "passthrough",
            orchestrationMode: "passthrough", projectEnabled: policy.projectEnabled, nativePassthrough: true,
            dispatchEnabled: false, sideEffects: false,
            conversationId: id, policyRevision: policy.policyRevision, status: "bypassed_by_policy",
            summary: "当前对话处于 🍃 原生透传模式（零注入），已跳过 AgentTower 派单。",
            instruction: "当前对话处于原生透传模式，请直接在宿主会话中使用原生能力（含原生子 Agent），勿调 agent-tower_orchestrator。",
            activeMode: activeMode(),
          };
        }
        return {
          ok: true, bypassed: true, code: "host_direct_only", mode: "host_direct_only",
          orchestrationMode: "direct", dispatchEnabled: false, sideEffects: false,
          conversationId: id, policyRevision: policy.policyRevision, status: "bypassed_by_policy",
          summary: "当前对话已关闭AgentTower子 Agent 派发开关（主会话直出模式）。",
          instruction: "当前对话已关闭编程编排派发，请勿重试派单。宿主内置功能型子 Agent 仍可使用。",
          activeMode: activeMode(),
        };
      }
    }
    return null;
  }

  const SWARM_KILL_ALIVE_WINDOW_MS = 600_000;

  /** Refuses `swarm({ action: "kill" })` on a member that is still working with activity in the last 10 minutes. */
  function swarmKillRefusal(root, args, params) {
    const target = String(args.name || args.member || args.memberName || "").trim().toLowerCase();
    if (!root || !target) return null;
    let snapshot = null;
    try {
      snapshot = readNativeSwarmSnapshot({ conversationId: root,
        appDataDir: resolveDefaultAppDataDir(params.appDataDir || ctx.hostContext.appDataDir, ctx.hostSync.buildHostEnvForDriver()) });
    } catch { snapshot = null; }
    if (snapshot?.found) ctx.latestSwarmSnapshots.set(snapshot.rootConversationId, snapshot);
    else snapshot = ctx.latestSwarmSnapshots.get(root) || ctx.latestSwarmSnapshots.get(root.toLowerCase());
    const member = (snapshot?.members || []).find(item => String(item.name || "").toLowerCase() === target ||
      String(item.conversation_id || "").toLowerCase() === target);
    if (!member || member.killed || String(member.state || "").toLowerCase() !== "working") return null;
    const lastActivityAt = Math.max(Number(member.lastStepAt) || 0, Math.round(Number(member.transcriptMtime) || 0));
    if (!lastActivityAt) return null;
    const idleMs = Math.max(0, Date.now() - lastActivityAt);
    if (idleMs >= SWARM_KILL_ALIVE_WINDOW_MS) return null;
    const idleSeconds = Math.round(idleMs / 1000);
    return { hostToolAllowed: false, swarmKillRefused: true,
      nativePulse: { memberName: member.name, state: "working", stepCount: Number(member.steps) || 0, idleSeconds },
      hostToolReason: `原生成员 ${member.name} 仍在工作（已执行 ${Number(member.steps) || 0} 步，${idleSeconds}s 前有活动），已拒绝 swarm kill。` +
        "慢思考成员请继续等待（task_status wait / 看板回帖）；仅在用户明确要求或其静默超过 10 分钟后再终止。" };
  }

  function hostToolGate(root, params, settings, policy, readActiveMode, workspace) {
    const toolName = params.hostToolName;
    if (!toolName && params.hostToolArgs === undefined) return {};
    if (toolName && !guardedHostTools.has(toolName)) return {};
    const args = params.hostToolArgs || {};
    const caller = String(params.conversationId || "").toLowerCase();
    const nativeKind = toolName === "swarm" ? "swarm" : "subagent";
    const curationTicket = root && ctx.dispatch?.findNativeHandoff({ rootConversationId: root, nativeKind, role: "curator",
      unboundWorkspace: workspace, includeClaimed: true, requireUnique: true,
      matchesToolArgs: action => action.tool === toolName && Object.entries(action.args).every(([key, value]) => args[key] === value) });
    if (curationTicket) {
      if (caller === root.toLowerCase() && !curationTicket.admittedAt &&
          readConversationPolicy(root, settings, resolveSyncWorkspace(curationTicket.repoRoot || workspace)).projectEnabled &&
          ctx.specs.admitNativeCuration(curationTicket, root)) {
        return { hostToolAllowed: true, curationTicketAllowed: true, handoffId: curationTicket.handoffId };
      }
      return { hostToolAllowed: false, curationTicketRequired: true, hostToolReason: "规范维护票据仅可由对应主会话执行一次。" };
    }
    const { name, presetKey, curator, builtin } = nativeHostToolIdentity(toolName, args, settings.presets);
    if (curator) {
      return { hostToolAllowed: false, curationTicketRequired: true, hostToolReason: "规范维护需要有效的原生派遣票据。" };
    }
    if (!toolName) return {};
    if (policy.nativePassthrough) return { hostToolAllowed: true };
    if (toolName === "swarm" && String(args.action || "").toLowerCase() === "kill") {
      // Killing is not dispatch: only a visibly alive working member is protected; idle / stale / unknown members pass.
      return swarmKillRefusal(root, args, params) || { hostToolAllowed: true, swarmKillAllowed: true };
    }
    if (!policy.dispatchEnabled) {
      if (builtin) {
        return { hostToolAllowed: true, builtinSubagentAllowed: true };
      }
      return { hostToolAllowed: false, hostToolReason: "当前对话已关闭编程编排派发。请勿重试此工具，请在当前会话中继续。" };
    }
    if (!presetKey) return { hostToolAllowed: true };
    const active = readActiveMode();
    const enabled = Object.values(active.groups).some(group => group.enabledKeys.includes(presetKey));
    const ticket = ctx.dispatch?.findNativeHandoff({ rootConversationId: root, presetKey, swarmName: name, nativeKind: "swarm" });
    if (enabled || ticket) return { hostToolAllowed: true, ...(ticket ? { handoffId: ticket.handoffId } : {}) };
    return { hostToolAllowed: false,
      hostToolReason: `宿主原生成员 ${name} 对应已配置但当前模式未启用的预设 ${presetKey}，且没有有效待认领 handoffId；已拒绝 swarm add。请先在塔台启用该成员或通过统一派发入口生成本轮票据。` };
  }

  function conversationWorkCounts(root) {
    const counts = { runningCount: 0, queuedCount: 0 };
    for (const row of ctx.db.listWorkCountsByThread()) {
      const thread = ctx.db.getThread(row.threadId, { includeQueue: false });
      if (String(threadPolicyRoot(thread) || "").toLowerCase() !== String(root || "").toLowerCase()) continue;
      const handle = ctx.activeRuns.get(thread.activeRunId)?.handle;
      if (!(handle ? handle.passiveHost : thread.isNativeHost)) counts.runningCount += row.runningCount;
      counts.queuedCount += row.queuedCount;
    }
    return counts;
  }

  function commitPlaybookFingerprint(key, next, deliveredToken) {
    // Once delivery is acknowledged, older replies for this caller cannot replace its fingerprint.
    if (deliveredToken !== undefined) {
      for (const [token, pending] of pendingPlaybookCommits) {
        if (pending.key === key) pendingPlaybookCommits.delete(token);
        if (token === deliveredToken) break;
      }
    }
    ctx.playbookFingerprints.delete(key);
    ctx.playbookFingerprints.set(key, next);
    while (ctx.playbookFingerprints.size > 256) ctx.playbookFingerprints.delete(ctx.playbookFingerprints.keys().next().value);
  }

  function playbookResponse({ base, root, key, next, playbookInject, params }) {
    if (!playbookInject) {
      commitPlaybookFingerprint(key, next);
      return { ...base, playbookInject: null };
    }
    if (params.deferPlaybookCommit !== true) {
      commitPlaybookFingerprint(key, next, null);
      return { ...base, playbookInject };
    }
    const playbookCommitToken = `pbt_${randomUUID()}`;
    pendingPlaybookCommits.set(playbookCommitToken, { key, root, next, expiresAt: Date.now() + 10000 });
    while (pendingPlaybookCommits.size > 256) pendingPlaybookCommits.delete(pendingPlaybookCommits.keys().next().value);
    return { ...base, playbookInject, playbookCommitToken };
  }

  function detectHostCompaction(conversationId, previous, lastInitialNumSteps, params = {}) {
    const compactionWatermark = readTranscriptCompactionWatermark(conversationId, params.appDataDir || ctx.hostContext?.appDataDir);
    const stepShrank = previous?.lastInitialNumSteps != null && typeof lastInitialNumSteps === "number" &&
      lastInitialNumSteps < previous.lastInitialNumSteps;
    const watermarkAdvanced = Boolean(previous && compactionWatermark && (
      previous.compactionWatermark != null
        ? compactionWatermark !== previous.compactionWatermark
        : !compactionWatermark.startsWith("0:0:")
    ));
    return {
      compacted: stepShrank || watermarkAdvanced,
      compactionWatermark: compactionWatermark ?? previous?.compactionWatermark ?? null,
    };
  }

  function nativeChildPlaybook({ base, root, caller, params }) {
    const thread = ctx.hostSync.findThreadByHostConversationId(caller);
    const snapshot = ctx.latestSwarmSnapshots.get(root) || ctx.latestSwarmSnapshots.get(root.toLowerCase());
    let member = snapshot?.members?.find(item => String(item.conversation_id || "").toLowerCase() === caller);
    if (!member) {
      const live = readNativeSwarmSnapshot({
        conversationId: root,
        appDataDir: resolveDefaultAppDataDir(params.appDataDir || ctx.hostContext.appDataDir, ctx.hostSync.buildHostEnvForDriver()),
      });
      if (live?.found) {
        ctx.latestSwarmSnapshots.set(live.rootConversationId, live);
        member = live.members.find(item => String(item.conversation_id || "").toLowerCase() === caller);
      }
    }
    const isSwarm = Boolean(member || thread?.meta?.isSwarmMember || thread?.isSwarmMember);
    const presets = ctx.db.getProjectRoster(configWorkspace(params, root)).presets;
    const swarmName = member?.name || (isSwarm ? thread?.meta?.memberName || "" : "");
    const canonical = value => String(value || "").replace(/-/g, "_").toLowerCase();
    const matchedPresetKey = thread?.presetKey || (swarmName ? Object.keys(presets).find(key =>
      presets[key].provider === "antigravity" &&
      ([key, swarmMemberName(key)].some(v => canonical(v) === canonical(swarmName)) ||
        (swarmName.length === 24 && canonical(key.slice(0, 24)) === canonical(swarmName)))) || "" : "");
    const ticket = !isSwarm || matchedPresetKey || swarmName
      ? ctx.dispatch?.claimNativeHandoff({ rootConversationId: root, presetKey: matchedPresetKey, swarmName,
        nativeKind: isSwarm ? "swarm" : "subagent", conversationId: caller, invocation: true }) : null;
    if (!thread && !member && !ticket) return { ...base, playbookInject: null };
    const workspace = inspectHostProjectRoot(ticket?.cwd || ticket?.repoRoot).root || hostProjectRoot(root, params);
    if (!workspace) return { ...base, playbookInject: null };
    const rootPolicy = readConversationPolicy(root, undefined, resolveSyncWorkspace(workspace));
    if (!rootPolicy.projectEnabled || (rootPolicy.nativePassthrough && ticket?.role !== "curator")) {
      return { ...base, playbookInject: null };
    }
    const [gitTop, gitCommon] = (readOnlyGit(workspace, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]) || "")
      .trim().split(/\r?\n/);
    const hasOwnSpec = Boolean(inspectSpecPath(path.join(workspace, ".agent-tower/spec")));
    const commonRoot = gitCommon && path.basename(gitCommon).toLowerCase() === ".git" ? inspectHostProjectRoot(path.dirname(gitCommon)).root : "";
    const parentRoot = inspectHostProjectRoot(ticket?.repoRoot).root || commonRoot;
    const checkout = hasOwnSpec ? workspace : ((gitTop && inspectHostProjectRoot(gitTop).root) || workspace);
    const repoRoot = hasOwnSpec
      ? (isIsolatedWorktreePath(checkout) && commonRoot ? commonRoot : normalizeHostWorkspace(checkout) || checkout)
      : (parentRoot || normalizeHostWorkspace(checkout) || checkout);
    const explicitRepoSpec = ctx.db.getSettings().projectProfiles?.[projectPathKey(repoRoot)]?.spec;
    const specEnabled = typeof explicitRepoSpec?.enabled === "boolean"
      ? explicitRepoSpec.enabled
      : (parentRoot && parentRoot !== repoRoot && ctx.db.getSettings().projectProfiles?.[projectPathKey(parentRoot)]?.spec?.enabled === false
        ? false
        : ctx.db.isProjectSpecEnabled(repoRoot));
    const rosterRoot = ctx.db.getProjectRoster(repoRoot).customized ? repoRoot : (parentRoot || repoRoot);
    const matchedPreset = matchedPresetKey ? ctx.db.getProjectRoster(rosterRoot).presets[matchedPresetKey] : null;
    const rawRole = ticket?.role || matchedPreset?.group || thread?.role || "executor";
    const role = rawRole === "reviewer" ? "review" : rawRole;
    if (role === "curator" && !specEnabled) return { ...base, playbookInject: null };
    const selection = specSelection(ticket || thread?.meta || {});
    const inventory = specEnabled ? readProjectSpecs(checkout, repoRoot) : undefined;
    let planDoc;
    let planWarning = "";
    try { planDoc = readPlanDocument({ cwd: checkout, repoRoot, planPath: selection.planPath }); }
    catch (error) { planWarning = `【规划读取告警】${error.code || "PLAN_READ_FAILED"}：${singleLine(error.message)}`; }
    // Legacy tickets may still include a plan block in their brief. Match on the task alone.
    const rawPrompt = ticket?.rawTask || (ticket?.brief || "").replace(/<agent_tower_plan\b[^>]*>[\s\S]*?<\/agent_tower_plan>/gi, "").trim() ||
      thread?.title || member?.name || "";
    const specs = assembleSpecPrompt({ inventory, cwd: checkout, repoRoot, role, rawPrompt,
      dynamicPrompt: [ticket?.reviewFilesBlock, planWarning].filter(Boolean).join("\n\n"), selection, planDoc,
      review: ticket?.reviewSpec, specEnabled, controlDir: ctx.dataDir,
      orchestrationMode: base?.orchestrationMode || readConversationPolicy(root).orchestrationMode,
      specLimits: specEnabled ? (ctx.specs?.projectSpecLimits?.(repoRoot) ?? ctx.db.getProjectSpec?.(repoRoot)) : undefined,
      ...(role === "curator" && specEnabled ? ctx.specs?.curatorPromptContext?.(repoRoot, root) : {}) });
    const planKey = specs.full.meta.items.find(item => item.kind === "plan")?.key;
    const budgetWarning = specs.full.meta.warnings.find(({ key }) => key === planKey);
    const playbookInject = [specs.full.prompt.trim(), budgetWarning && `【规划投递告警】${budgetWarning.code}：${singleLine(budgetWarning.message)}`]
      .filter(Boolean).join("\n\n") || null;
    const contextHash = createHash("sha256").update(JSON.stringify([ticket?.handoffId || "", playbookInject])).digest("hex");
    const key = caller.toLowerCase();
    const previous = ctx.playbookFingerprints.get(key);
    const childSteps = typeof params.initialNumSteps === "number" ? params.initialNumSteps : previous?.lastInitialNumSteps;
    const { compacted, compactionWatermark } = detectHostCompaction(caller, previous, childSteps, params);
    const next = { fingerprint: `native-child:${contextHash}`, modeFingerprint: "native-child", contextHash,
      lastInitialNumSteps: childSteps, compactionWatermark };
    return playbookResponse({ base, root, key, next,
      playbookInject: previous && !compacted && previous.contextHash === contextHash ? null : playbookInject, params });
  }

  function getConversationPolicy(params = {}) {
    const guardedTool = guardedHostTools.has(params?.hostToolName) || (!params?.hostToolName && params?.hostToolArgs !== undefined);
    const root = typeof params === "string" ? params : policyRoot(params, { strictIncomplete: guardedTool });
    const syncHostPlaybook = params?.syncHostPlaybook === true;
    const scopeParams = typeof params === "string" ? {} : params;
    const hostWorkspaceId = (params?.syncHostPlaybook === true || guardedTool) && (root || params.conversationId);
    const candidate = hostWorkspaceId ? hostProjectRoot(hostWorkspaceId, scopeParams) : configWorkspace(scopeParams, root);
    const workspace = normalizeProjectPath(resolveSyncWorkspace(candidate));
    const settings = ctx.db.getSettings(workspace);
    const policy = readConversationPolicy(root, settings, workspace);
    const projectDisabled = syncHostPlaybook && !policy.projectEnabled;
    const counts = projectDisabled ? { runningCount: 0, queuedCount: 0 } : conversationWorkCounts(root);
    let activeMode;
    const readActiveMode = () => activeMode ??= getActiveModeSummary(root, { policy, settings, counts });
    const responseBase = () => ({ ...policy, ...counts, ...hostToolGate(root, params || {}, settings, policy, readActiveMode, workspace), activeMode: readActiveMode() });
    if (!syncHostPlaybook) return responseBase();
    if (projectDisabled) {
      recordActiveHost(root, params, workspace || null);
      if (root) ctx.playbookFingerprints.delete(root.toLowerCase());
      return { ...responseBase(), playbookInject: null };
    }
    if (params.confirmPlaybookToken) {
      const token = String(params.confirmPlaybookToken);
      const pending = pendingPlaybookCommits.get(token);
      const confirmed = Boolean(pending && pending.expiresAt >= Date.now() && pending.root === root);
      if (confirmed) {
        commitPlaybookFingerprint(pending.key, pending.next, token);
      }
      return { ...responseBase(), playbookInject: null, playbookCommitConfirmed: confirmed };
    }
    const caller = String(params.conversationId || "").trim().toLowerCase();
    if (!root || ctx.db.isManagedChildSession(params.conversationId)) return { ...responseBase(), playbookInject: null };
    if (caller && caller !== root.toLowerCase()) {
      const childPlaybook = () => nativeChildPlaybook({ base: responseBase(), root, caller, params });
      // The first child hook may beat the watcher to the parent's invoke_subagent receipt.
      if (params.deferPlaybookCommit && ctx.dispatch.findNativeHandoff({ rootConversationId: root, nativeKind: "subagent", role: "curator" })) {
        return ctx.hostSync.syncNativeHostConversation(root, { workspace, appDataDir: params.appDataDir }).then(childPlaybook);
      }
      return childPlaybook();
    }

    if (caller === root.toLowerCase() && policy.orchestrationMode === "complex") {
      ctx.specs?.onHostInvocation?.(root, params.hookStartedAt);
    }
    recordActiveHost(root, params, workspace || null);
    const key = root.toLowerCase();
    const previous = ctx.playbookFingerprints.get(key);
    const lastInitialNumSteps = typeof params.initialNumSteps === "number" ? params.initialNumSteps : previous?.lastInitialNumSteps;
    const { orchestrationMode } = policy;
    if (orchestrationMode === "passthrough") {
      const base = responseBase();
      const needsRevocation = previous?.modeFingerprint && previous.hasInjected !== false &&
        (!previous.modeFingerprint.startsWith("passthrough") || Boolean(previous.contextHash));
      if (!needsRevocation) return { ...base, playbookInject: null };
      return playbookResponse({ base, root, key, params,
        next: { fingerprint: "passthrough:", modeFingerprint: "passthrough", contextHash: "", lastInitialNumSteps },
        playbookInject: buildModePlaybook({ orchestrationMode }),
      });
    }
    const { compacted, compactionWatermark } = detectHostCompaction(root, previous, lastInitialNumSteps, params);
    const specEnabled = Boolean(workspace && ctx.db.isProjectSpecEnabled(workspace));
    const direct = orchestrationMode === "direct";
    const docPaths = direct ? DIRECT_DOC_PATHS : orchestrationMode === "relay" ? RELAY_DOC_PATHS : COMPLEX_DOC_PATHS;
    const globalSettingsStamp = ctx.dataDir ? fileStamp(path.join(ctx.dataDir, "global-settings.json")) : null;
    const fastSig = JSON.stringify([orchestrationMode, policy.policyRevision, MODE_PLAYBOOK_REVISION,
      settings.presetRevision || 0, specEnabled, globalSettingsStamp, workspace,
      settings.backgroundExternalWait === true,
      specEnabled ? projectSpecFileStamps(workspace) : [],
      workspace ? docPaths.map(rel => fileStamp(path.join(workspace, rel))) : []]);
    if (!compacted && previous?.fastSig === fastSig) {
      previous.lastInitialNumSteps = lastInitialNumSteps;
      if (compactionWatermark != null) previous.compactionWatermark = compactionWatermark;
      activeMode = structuredClone(previous.activeMode);
      activeMode.queueFrozen = !policy.dispatchEnabled && counts.queuedCount > 0;
      return { ...responseBase(), playbookInject: null };
    }
    const renderPlaybook = () => buildModePlaybook({
      orchestrationMode,
      presetRevision: settings.presetRevision || 0,
      presets: settings.presets || settings.rolePresets,
      memberPool: settings.memberPool,
      modeProfiles: settings.modeProfiles,
      relayTargetPresetKey: settings.relayTargetPresetKey,
      customPipelines: settings.customPipelines,
      specEnabled,
      backgroundExternalWait: settings.backgroundExternalWait === true,
    });
    // Hash the rendered playbook so wording or roster model changes re-inject even without a preset revision bump.
    const candidateModeBlock = direct ? "" : renderPlaybook();
    const playbookHash = direct ? "" : createHash("sha256").update(candidateModeBlock).digest("hex").slice(0, 12);
    const modeFingerprint = direct
      ? `direct:${specEnabled}`
      : `${MODE_PLAYBOOK_REVISION}:${orchestrationMode}:${policy.policyRevision || 0}:${settings.presetRevision || 0}:${specEnabled}:${playbookHash}`;
    const { projectContextBlock, contextHash } = readHostProjectContext(workspace, specEnabled, orchestrationMode);
    const needMode = direct
      ? Boolean(previous && previous.modeFingerprint.split(":")[0] !== "direct")
      : previous?.modeFingerprint !== modeFingerprint || compacted;
    const needContext = Boolean(contextHash) && (!previous || previous.contextHash !== contextHash || compacted);
    const next = {
      fingerprint: `${modeFingerprint}:${contextHash}`,
      modeFingerprint,
      contextHash,
      lastInitialNumSteps,
      compactionWatermark,
      hasInjected: Boolean(needMode || needContext || previous?.hasInjected),
      fastSig,
      activeMode: structuredClone(readActiveMode()),
    };
    const modeBlock = needMode ? (candidateModeBlock || renderPlaybook()) : "";
    const playbookInject = [modeBlock, needContext ? projectContextBlock : ""].filter(Boolean).join("\n\n") || null;
    return playbookResponse({ base: responseBase(), root, key, next, playbookInject, params });
  }

  function getActiveModeSummary(paramsOrRoot = {}, state) {
    const root = typeof paramsOrRoot === "string" ? paramsOrRoot : policyRoot(paramsOrRoot || {});
    const workspace = state?.settings ? "" : configWorkspace(typeof paramsOrRoot === "string" ? {} : paramsOrRoot, root);
    const settings = state?.settings ?? ctx.db.getSettings(workspace);
    const policy = state?.policy ?? readConversationPolicy(root, settings, workspace, state?.externalDispatch);
    const activePresets = settings.presets || settings.rolePresets || {};
    const modeProfiles = normalizeModeProfiles(settings.modeProfiles, activePresets, {
      memberPool: settings.memberPool,
      relayTargetPresetKey: settings.relayTargetPresetKey,
    });
    const counts = state?.counts ?? conversationWorkCounts(root);
    const emptyGroup = (group, stageEnabled = false) => ({
      stageEnabled,
      ...(group === "reviewer" ? { defaultKey: null, preferredKey: null } : {}),
      enabledKeys: [],
    });
    const profileGroup = (group, config, stageEnabled = true) => ({
      stageEnabled,
      ...(group === "executor" || group === "reviewer" ? { defaultKey: config?.preferredKey || null, preferredKey: config?.preferredKey || null } : {}),
      enabledKeys: stageEnabled ? [...(config?.enabledKeys || [])] : [],
    });
    let stages = { advisor: false, executor: false, reviewer: false };
    let groups = {
      advisor: emptyGroup("advisor"),
      executor: emptyGroup("executor"),
      reviewer: emptyGroup("reviewer"),
    };
    if (policy.dispatchEnabled && policy.orchestrationMode === "relay") {
      stages = { advisor: false, executor: true, reviewer: false };
      groups = {
        advisor: emptyGroup("advisor", false),
        executor: profileGroup("executor", modeProfiles.relay.executor, true),
        reviewer: emptyGroup("reviewer", false),
      };
    } else if (policy.dispatchEnabled && policy.orchestrationMode === "complex") {
      stages = {
        advisor: Boolean(modeProfiles.complex.advisor.stageEnabled),
        executor: true,
        reviewer: Boolean(modeProfiles.complex.reviewer.stageEnabled),
      };
      groups = {
        advisor: profileGroup("advisor", modeProfiles.complex.advisor, stages.advisor),
        executor: profileGroup("executor", modeProfiles.complex.executor, true),
        reviewer: profileGroup("reviewer", modeProfiles.complex.reviewer, stages.reviewer),
      };
    }
    return {
      orchestrationMode: policy.orchestrationMode,
      dispatchEnabled: policy.dispatchEnabled,
      policyRevision: policy.policyRevision,
      rosterRevision: settings.presetRevision || 0,
      queueFrozen: !policy.dispatchEnabled && counts.queuedCount > 0,
      relayTarget: modeProfiles.relay.executor.preferredKey,
      modeProfiles,
      stages,
      groups,
    };
  }

  async function setConversationPolicy(params = {}) {
    const root = policyRoot(params);
    const currentSettings = ctx.db.getSettings();
    const hasConversationChange = params.orchestrationMode !== undefined || typeof params.dispatchEnabled === "boolean";
    const hasProjectChange = typeof params.projectEnabled === "boolean";
    if (root && (hasProjectChange || hasConversationChange) && inspectProjectRoot(params.workspace, ctx.dataDir).reason === "missing") {
      const liveWorkspace = hostProjectRoot(root, {});
      if (liveWorkspace) params = { ...params, workspace: liveWorkspace };
    }
    const explicitWorkspace = (hasProjectChange || hasConversationChange) && explicitExecutionRoot(params);
    if (hasProjectChange && !explicitWorkspace) assertUsableRoot(undefined, "workspace");
    const workspace = hasProjectChange || hasConversationChange ? await resolveConfigWorkspace(params) : "";
    if (hasProjectChange && !workspace) assertUsableRoot(undefined, "workspace");
    const disableProject = params.projectEnabled === false;
    if (hasConversationChange && !disableProject && !root) throw new Error("需要提供 conversationId");
    const previous = readConversationPolicy(root, currentSettings, workspace || undefined);
    const requestedMode = params.orchestrationMode !== undefined
      ? normalizeOrchestrationMode(params.orchestrationMode, "direct", currentSettings.customPipelines)
      : typeof params.dispatchEnabled === "boolean"
        ? (params.dispatchEnabled ? previous.lastDispatchMode : "direct")
        : undefined;
    const requestedDispatch = requestedMode !== undefined ? dispatchEnabledForMode(requestedMode) : undefined;
    if (params.orchestrationMode !== undefined && typeof params.dispatchEnabled === "boolean" && requestedDispatch !== params.dispatchEnabled) {
      throw Object.assign(new Error("编排模式与派发开关语义冲突"), { code: "ORCHESTRATION_POLICY_CONFLICT" });
    }
    const changeProject = hasProjectChange || Boolean(explicitWorkspace && workspace && requestedMode !== "passthrough");
    const previousDefaultMode = currentSettings.defaultOrchestrationMode;
    const previousDefaultDispatch = currentSettings.defaultDispatchEnabled;
    const hasDefaultChange = params.defaultOrchestrationMode !== undefined || typeof params.defaultDispatchEnabled === "boolean";
    if (hasDefaultChange) {
      const nextDefaultMode = params.defaultOrchestrationMode !== undefined
        ? normalizeOrchestrationMode(params.defaultOrchestrationMode, "direct", currentSettings.customPipelines)
        : (params.defaultDispatchEnabled ? "relay" : "direct");
      ctx.db.saveSettings({
        ...(params.defaultOrchestrationMode !== undefined ? { defaultOrchestrationMode: nextDefaultMode } : {}),
        ...(typeof params.defaultDispatchEnabled === "boolean" ? { defaultDispatchEnabled: params.defaultDispatchEnabled } : {}),
      });
    }
    if (hasConversationChange && !disableProject &&
        (requestedMode !== "passthrough" || previous.projectEnabled || params.projectEnabled === true)) {
      const thread = ctx.db.getConversationThread(root);
      ctx.db.setConversationPolicyRecord({
        conversationId: root,
        orchestrationMode: requestedMode,
        lastDispatchMode: previous.lastDispatchMode,
        dispatchEnabled: requestedDispatch,
        expectedPolicyRevision: params.expectedPolicyRevision,
        source: "explicit",
        workspace,
        threadId: thread?.id,
      });
    }
    if (changeProject) ctx.db.setProjectEnabled(workspace, !disableProject);
    if (root && workspace) rememberPolicyWorkspace(root.toLowerCase(), workspace);
    recordActiveHost(root, params, workspace || undefined);
    const nextSettings = ctx.db.getSettings();
    if (changeProject) ctx.context.emitEvent({ type: "project_config_updated", scope: "project", workspace,
      ...ctx.catalogSettings.configPayload(workspace, nextSettings) });
    if (hasDefaultChange && (previousDefaultMode !== nextSettings.defaultOrchestrationMode || previousDefaultDispatch !== nextSettings.defaultDispatchEnabled)) {
      ctx.context.emitEvent({ type: "settings_updated", scope: "global", ...ctx.catalogSettings.configPayload("", nextSettings) });
    }
    if (disableProject) await ctx.engineManager?.drainWarmPool?.();
    let cancelledCount = 0;
    let reconciledCount = 0;
    if ((disableProject || requestedDispatch === false) && params.cancelRunning === true) {
      // Same stop + orphan reaping path as cancelTask, but the frozen queue is preserved for when dispatch resumes.
      const inScope = thread => thread && !thread.isNativeHost && !thread.meta?.isNativeHost &&
        (disableProject
          ? projectPathKey(resolveSyncWorkspace(thread.meta?.projectRoot || thread.workspace || thread.cwd)) === projectPathKey(workspace)
          : String(threadPolicyRoot(thread)).toLowerCase() === String(root).toLowerCase());
      const live = [...ctx.activeRuns.values()].filter(entry => !entry.handle?.passiveHost && !entry.cancelRequested &&
        inScope(ctx.db.getThread(entry.threadId, { includeQueue: false })));
      const liveThreadIds = new Set([...live.map(entry => entry.threadId), ...ctx.pendingTurnStartLocks]);
      const starting = [...ctx.pendingTurnStartLocks].map(id => ctx.db.getThread(id, { includeQueue: false }))
        .filter(inScope);
      const orphans = ctx.db.listThreads({ statuses: ACTIVE_RUN_STATUSES, includeSubagents: true, limit: 500 })
        .filter(t => !liveThreadIds.has(t.id) && inScope(t) && ctx.cancellation.computeCancelCapability(t) === "reconcilable_orphan");
      const targets = [...new Map([...live.map(entry => ctx.db.getThread(entry.threadId, { includeQueue: false })), ...starting, ...orphans]
        .filter(Boolean).map(t => [t.id, t])).values()];
      const results = await Promise.allSettled(targets.map(t => ctx.cancellation.stopThreadExecution(t, { keepQueue: true })));
      for (const r of results) {
        if (r.status !== "fulfilled" || !r.value?.cancelled) continue;
        cancelledCount++;
        if (r.value.reconciledOrphan) reconciledCount++;
      }
    }
    const current = readConversationPolicy(root, undefined, workspace || undefined);
    const switchedToEnabled = root && !previous.dispatchEnabled && current.dispatchEnabled;
    if (switchedToEnabled) {
      for (const threadId of ctx.db.listThreadsWithQueuedRuns()) {
        const threadRoot = threadPolicyRoot(ctx.db.getThread(threadId, { includeQueue: false }));
        if (String(threadRoot || "").toLowerCase() === String(root || "").toLowerCase()) ctx.execution.drainNextQueuedRun(threadId);
      }
    }
    const conversationPolicy = getConversationPolicy({ conversationId: root, workspace });
    const { activeMode } = conversationPolicy;
    if (root) ctx.context.emitEvent({ type: "conversation_policy_updated", rootConversationId: root, workspace: workspace || params.workspace,
      conversationPolicy, activeMode, cancelledCount, reconciledCount });
    return { ok: true, conversationPolicy, activeMode, cancelledCount, reconciledCount,
      ...(changeProject ? { projectConfig: ctx.catalogSettings.configPayload(workspace, nextSettings).projectConfig } : {}),
      defaultOrchestrationMode: conversationPolicy.defaultOrchestrationMode,
      defaultDispatchEnabled: conversationPolicy.defaultDispatchEnabled };
  }

  return {
    assertUsableRoot,
    conversationWorkCounts,
    dispatchBypass,
    executionRoot,
    explicitExecutionRoot,
    getBoundPolicyWorkspace,
    getLastActiveHost,
    getSuggestedConversation,
    normalizeHostWorkspace,
    configWorkspace,
    resolveConfigWorkspace,
    recordActiveHost,
    getConversationPolicy,
    getActiveModeSummary,
    policyRoot,
    promoteUmbrellaWorkspace,
    readConversationPolicy,
    refineUmbrellaWorkspace,
    resolveCapabilitiesConversation,
    resolveEffectiveRootConversationId,
    setConversationPolicy,
    threadPolicyRoot,
    withDispatchConversation,
  };
}
