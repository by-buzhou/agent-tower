import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as fsp from "node:fs/promises";
import { constants, existsSync, rmdirSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import * as path from "node:path";
import { matchSpecGlob, normalizeTargetPath } from "../spec-context.mjs";
import { canonicalFsPath, child, inside } from "../storage-paths.mjs";
import {
  inspectNativeTranscriptSource, nativeMirrorPreview, nativeTranscriptDetailHash, nativeTranscriptItemLocator, nativeTranscriptSourceUnchanged,
  resolveDefaultAppDataDir, resolveTranscriptPath, visitNativeTranscriptItemDetails,
} from "../engines/agy-native.mjs";
import {
  cleanupWorktree as gitCleanupWorktree,
  getRepoRoot,
  getRepoStatus,
  getWorktreeDiff as gitGetWorktreeDiff,
  inspectWorktreeSafety,
  integrateWorktree as gitIntegrateWorktree,
  lightDiffFiles,
  listWorktrees as gitListWorktrees,
  pruneStaleWorktrees,
  runGit,
} from "../worktree.mjs";
import {
  normalizeProjectPath,
  projectPathKey,
  isTempTestPath,
  isTestRunPath,
  deriveProjectName,
  isThreadBusyStatus,
  deriveCleanMemberName,
} from "./helpers.mjs";

const HISTORY_LIMIT = 20;
const SETTLED_OUTCOMES = new Set(["integrated", "no_changes"]);
// Transitional openers ("我会先核对…", "Let me…") that precede the real conclusion in a final reply.
const OPENER_RE = /^(?:我(?:会|将|先|来|需要|准备|这就)|先(?:核对|梳理|看|读|检查|只读)|只读梳理|让我|首先|好的|收到|明白|OK\b|I(?:'ll| will| am going)|Let me)/i;

// Later snapshots win, except that a plain cleanup never erases an earlier integration result.
function mergeWorktreeSnapshot(prev, patch = {}) {
  const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  if (!prev) return clean;
  const next = { ...prev, ...clean };
  if (SETTLED_OUTCOMES.has(prev.outcome) && !SETTLED_OUTCOMES.has(clean.outcome)) {
    next.outcome = prev.outcome;
    if (prev.strategy) next.strategy = prev.strategy;
    if (prev.integratedAt) next.integratedAt = prev.integratedAt;
  }
  return next;
}

/** Plain-text completion summary (<= max chars) that skips a leading "I'll first check..." style opener. */
export function extractCompletionSummary(text, max = 200) {
  const body = String(text || "").replace(/\r\n?/g, "\n").replace(/```[\s\S]*?(?:```|$)/g, "\n");
  const paras = body.split(/\n\s*\n/).map(p => p.split("\n")
    .map(line => line.replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\*\*|__|~~|`/g, "").trim())
    .filter(Boolean).join(" ").replace(/\s+/g, " ").trim()).filter(Boolean);
  if (!paras.length) return "";
  let pick = paras[0];
  if (paras.length > 1 && OPENER_RE.test(paras[0])) {
    pick = [...paras].reverse().find(p => !OPENER_RE.test(p) && p.length >= 6) || paras.at(-1);
  }
  return pick.length > max ? `${pick.slice(0, max - 1)}…` : pick;
}

export function createWorktreesModule(ctx) {
  const cacheWorktreeId = wtPath => `wt_${createHash("sha1").update(projectPathKey(wtPath)).digest("hex").slice(0, 12)}`;
  async function resolveWorktreeTargetPath(params = {}) {
    const { worktreeId, threadId, worktreePath, path: altPath, cwd, workspace } = params;
    // Explicit / recorded directories are fail-closed: never diff or review a different project by fallback.
    if (worktreePath || altPath) return ctx.scopePolicy.assertUsableRoot(worktreePath || altPath, "worktreePath");
    if (!worktreeId && (cwd || workspace)) return ctx.scopePolicy.executionRoot(params);
    if (threadId) {
      const t = ctx.db.getThread(threadId, { includeQueue: false });
      if (t?.worktreePath) return ctx.scopePolicy.assertUsableRoot(t.worktreePath, "工作树目录");
      if (t?.cwd) return ctx.scopePolicy.assertUsableRoot(t.cwd, "线程工作目录");
    }
    if (worktreeId) {
      const wts = await gitListWorktrees({ workspace: workspace || cwd || ctx.db.defaultStudioRoot, includeMain: true });
      const match = wts.find((w) => w.id === worktreeId || w.worktreeId === worktreeId);
      if (match) return match.worktreePath;
      // Also check threads table in case worktree was recorded by id
      const threads = ctx.db.listThreads({ includeSubagents: true, limit: 300 });
      const tMatch = threads.find((t) => t.worktreeId === worktreeId && t.worktreePath);
      if (tMatch) return ctx.scopePolicy.assertUsableRoot(tMatch.worktreePath, "工作树目录");
    }
    return ctx.scopePolicy.executionRoot(params);
  }

  function memberLabelOf(t) {
    if (!t) return "";
    const name = t.memberName || t.meta?.memberName || deriveCleanMemberName(t);
    const label = t.meta?.memberLabel || t.meta?.presetLabel;
    if (!label) return name;
    const suffix = String(name).match(/^(.+)-(\d+)$/);
    return suffix && suffix[1] === (t.meta?.baseMemberName || t.presetKey) ? `${label} #${suffix[2]}` : label;
  }
  const snapshotKey = snap => String(snap?.id || "") || projectPathKey(snap?.worktreePath || "");

  // Most recent non-chat tool / command / file step of a thread's in-flight run, for the "实时进展" line.
  function liveStepOf(thread) {
    const runId = ctx.activeRunByThread.get(thread.id) || thread.activeRunId;
    if (!runId || !(ctx.activeRunByThread.has(thread.id) || isThreadBusyStatus(thread.status))) return "";
    const [item] = ctx.db.listTurnItems({ threadId: thread.id, runId, view: "worktree_step", limit: 1, tail: true });
    if (!item) return "";
    const text = item.command ? `$ ${item.command}` : [item.title, item.filePath].filter(Boolean).join(" ");
    const line = text.replace(/\s+/g, " ").trim();
    return line.length > 80 ? `${line.slice(0, 79)}…` : line;
  }

  // Follow-up runs without a snapshot must not hide an earlier integration.
  function threadWorktreeSnapshot(thread, pathKey) {
    let snapshot = null;
    const runs = ctx.db.listRuns({ threadId: thread.id, worktreeOnly: true, limit: -1 });
    for (const run of runs) {
      const snap = run.meta?.worktree;
      if (snap && (projectPathKey(snap.worktreePath || "") === pathKey || (snap.id && snap.id === thread.worktreeId))) {
        snapshot = mergeWorktreeSnapshot(snapshot, snap);
      }
    }
    return snapshot;
  }

  async function lightWorktreeFiles(worktreePath) {
    try {
      const diff = await gitGetWorktreeDiff({ worktreePath, includePatch: false });
      return { files: lightDiffFiles(diff.files), additions: diff.additions, deletions: diff.deletions, filesCount: diff.changedFilesCount };
    } catch {
      return { files: [] };
    }
  }

  // "本对话做过的活": worktree snapshots of this conversation's threads (archived included) whose directory is gone.
  function listWorktreeHistory(rootConvId, liveWorktrees, params, wsKey) {
    const liveKeys = new Set(liveWorktrees.flatMap(w => [w.id, projectPathKey(w.worktreePath || w.path || "")]).filter(Boolean));
    const byKey = new Map();
    const groups = new Map();
    for (const run of ctx.db.listRuns({ rootConversationId: rootConvId, worktreeOnly: true, limit: Number.MAX_SAFE_INTEGER })) {
      const snap = run.meta?.worktree;
      if (!snap?.worktreePath && !snap?.id) continue;
      const key = snapshotKey(snap);
      const groupKey = JSON.stringify([run.threadId, key]);
      const group = groups.get(groupKey) || { key, snapshot: null, firstOrdinal: run.ordinal };
      group.snapshot = mergeWorktreeSnapshot(group.snapshot, snap);
      group.run = run;
      groups.set(groupKey, group);
    }
    for (const { key, snapshot, run, firstOrdinal } of groups.values()) {
      const pathKey = projectPathKey(snapshot.worktreePath || "");
      if (liveKeys.has(key) || (pathKey && liveKeys.has(pathKey))) continue;
      if (wsKey && wsKey !== projectPathKey(snapshot.repoRoot)) continue;
      if (isTestRunPath(snapshot.repoRoot) || isTestRunPath(snapshot.worktreePath)) continue;
      if (!params.includeTemp && (isTempTestPath(snapshot.repoRoot) || isTempTestPath(snapshot.worktreePath))) continue;
      const thread = ctx.db.getThread(run.threadId, { includeQueue: false });
      if (!thread || (thread.rootConversationId && thread.rootConversationId.toLowerCase() !== rootConvId.toLowerCase())) continue;
      const span = run.ordinal === firstOrdinal ? [run] : ctx.db.listRuns({
        threadId: run.threadId, rootConversationId: rootConvId, fromOrdinal: firstOrdinal, limit: run.ordinal - firstOrdinal + 1,
      }).filter(r => r.ordinal <= run.ordinal);
      const reply = [...span].reverse().find(r => String(r.assistantText || "").trim())?.assistantText || thread.summary || "";
      const completedAt = Number(snapshot.cleanedAt || snapshot.integratedAt || run.completedAt || run.updatedAt || thread.updatedAt) || 0;
      const entry = {
        id: key,
        threadId: thread.id,
        runId: run.id,
        rootConversationId: rootConvId,
        title: thread.title || run.meta?.title || snapshot.branch || "",
        memberLabel: memberLabelOf(thread),
        provider: run.provider || thread.provider || "",
        model: run.model || thread.model || "",
        branch: snapshot.branch || "",
        repoRoot: snapshot.repoRoot || thread.projectRoot || "",
        threadArchived: Boolean(thread.archived),
        outcome: snapshot.outcome || "removed",
        strategy: snapshot.strategy || "",
        files: Array.isArray(snapshot.files) ? snapshot.files : [],
        additions: Number(snapshot.additions) || 0,
        deletions: Number(snapshot.deletions) || 0,
        filesCount: Number(snapshot.filesCount ?? snapshot.files?.length) || 0,
        durationMs: span.reduce((sum, r) => sum + (Number(r.durationMs) || 0), 0),
        completedAt,
        summary: extractCompletionSummary(reply),
      };
      const prev = byKey.get(key);
      if (!prev || prev.completedAt < entry.completedAt) byKey.set(key, entry);
    }
    return [...byKey.values()].sort((a, b) => b.completedAt - a.completedAt).slice(0, HISTORY_LIMIT);
  }

  async function listWorktrees(params = {}) {
    ctx.scopePolicy.explicitExecutionRoot(params);
    const rawConvId = String(params.conversationId || "").trim();
    const rootConvId = rawConvId
      ? ctx.scopePolicy.resolveEffectiveRootConversationId({
          conversationId: rawConvId,
          appDataDir: params.appDataDir || "",
          allowInfer: false,
        })
      : "";
    // A conversation that does not map to a root never falls back to scanning every repository.
    if (rawConvId && !rootConvId) return { worktrees: [], history: [] };

    // Enrich worktrees with bound thread metadata & projectRoot if any
    const rawThreads = ctx.db.listThreads({ rootConversationId: rootConvId, worktreeBindings: true, includeArchived: true, includeQueue: false, limit: 1000 });
    const enrichedThreads = await ctx.queries.enrichThreadsWithProjects(rawThreads, params.workspace || params.cwd || "");
    const scopedThreads = rootConvId ? ctx.queries.filterThreadsByConversation(enrichedThreads, rootConvId) : enrichedThreads;
    const wsKey = params.workspace ? projectPathKey(await ctx.queries.resolveRepoRootCached(params.workspace)) : "";
    const withHistory = worktrees => ({
      worktrees,
      history: rootConvId && params.includeHistory !== false ? listWorktreeHistory(rootConvId, worktrees, params, wsKey) : [],
    });

    let rawList = [];
    if (rootConvId) {
      const repoRootsMap = new Map();
      const addCandidateRoot = (p) => {
        const norm = normalizeProjectPath(p || "");
        if (!norm) return;
        const key = projectPathKey(norm);
        if (key && !repoRootsMap.has(key)) repoRootsMap.set(key, norm);
      };
      for (const t of scopedThreads) {
        addCandidateRoot(t.projectRoot || t.workspace || t.cwd || t.worktreePath);
      }
      if (params.workspace) addCandidateRoot(params.workspace);
      if (params.cwd) addCandidateRoot(params.cwd);
      if (repoRootsMap.size === 0) {
        return withHistory([]);
      }

      const seenWtKeys = new Set();
      for (const rootPath of repoRootsMap.values()) {
        const part = await gitListWorktrees({
          cwd: rootPath,
          workspace: rootPath,
          includeMain: Boolean(params.includeMain),
        }).catch(() => []);
        for (const wt of part) {
          const wtKey = projectPathKey(wt.worktreePath || "") || String(wt.id || "");
          if (wtKey && seenWtKeys.has(wtKey)) continue;
          if (wtKey) seenWtKeys.add(wtKey);
          rawList.push(wt);
        }
      }
    } else {
      rawList = await gitListWorktrees({
        cwd: params.cwd,
        workspace: params.workspace,
        includeMain: Boolean(params.includeMain),
      });
    }

    const scopedThreadIds = new Set(scopedThreads.map((t) => t.id));
    const scopedWorktreeIds = new Set(scopedThreads.map((t) => t.worktreeId).filter(Boolean));
    const scopedWorktreePaths = new Set(
      scopedThreads.map((t) => (t.worktreePath ? projectPathKey(t.worktreePath) : "")).filter(Boolean)
    );

    const boundThreads = new Map();
    const worktrees = rawList
      .map((wt) => {
        const boundThread = scopedThreads.find(
          (t) =>
            t.worktreeId === wt.id ||
            (t.worktreePath && projectPathKey(t.worktreePath) === projectPathKey(wt.worktreePath))
        );
        if (boundThread) boundThreads.set(wt.id, boundThread);
        const normRepoRoot = normalizeProjectPath(wt.repoRoot || boundThread?.projectRoot || "");
        return {
          ...wt,
          repoRoot: normRepoRoot || wt.repoRoot,
          projectRoot: boundThread?.projectRoot || normRepoRoot || "",
          projectName: boundThread?.projectName || deriveProjectName(normRepoRoot),
          ...(rootConvId ? { rootConversationId: rootConvId } : {}),
          threadId: boundThread?.id || null,
          threadTitle: boundThread?.title || null,
          threadStatus: boundThread?.status || null,
          provider: boundThread?.provider || null,
          model: boundThread?.model || null,
        };
      })
      .filter((wt) => {
        if (isTestRunPath(wt.repoRoot) || isTestRunPath(wt.worktreePath)) return false;
        if (!params.includeTemp && (isTempTestPath(wt.repoRoot) || isTempTestPath(wt.worktreePath))) {
          return false;
        }
        if (rootConvId) {
          const matchesScoped =
            (wt.threadId && scopedThreadIds.has(wt.threadId)) ||
            (wt.id && scopedWorktreeIds.has(wt.id)) ||
            (wt.worktreePath && scopedWorktreePaths.has(projectPathKey(wt.worktreePath)));
          if (!matchesScoped) return false;
        }
        if (wsKey) {
          const wtKey = projectPathKey(wt.projectRoot || wt.repoRoot || "");
          return !wtKey || wtKey === wsKey;
        }
        return true;
      });

    await Promise.all(worktrees.map(async (wt) => {
      const thread = boundThreads.get(wt.id);
      if (thread) {
        const snapshot = threadWorktreeSnapshot(thread, projectPathKey(wt.worktreePath || ""));
        Object.assign(wt, {
          memberLabel: memberLabelOf(thread),
          liveStep: liveStepOf(thread),
          threadCreatedAt: thread.createdAt || null,
          threadUpdatedAt: thread.updatedAt || null,
          ...(snapshot?.integratedAt && SETTLED_OUTCOMES.has(snapshot.outcome) ? { integratedAt: snapshot.integratedAt } : {}),
        });
      }
      // Opt-in (Studio only) patch-free per-file statistics; MCP / bootstrap listings stay slim.
      if (params.includeFiles === true) Object.assign(wt, await lightWorktreeFiles(wt.worktreePath));
    }));

    return withHistory(worktrees);
  }

  async function getWorktreeDiff(params = {}) {
    ctx.scopePolicy.explicitExecutionRoot(params);
    const requestedThread = params.threadId ? ctx.db.getThread(params.threadId, { includeQueue: false }) : null;
    const targetPath = await resolveWorktreeTargetPath({
      ...params, worktreePath: params.worktreePath || params.path || requestedThread?.worktreePath,
    });
    const { changedPaths, ...diff } = await gitGetWorktreeDiff({
      worktreePath: targetPath,
      mode: params.mode || "working_tree",
      baseRef: params.baseRef,
      filePath: params.filePath,
      includePatch: params.includePatch,
    });
    let targetPaths = params.expectedTargetPaths;
    if ((!Array.isArray(targetPaths) || !targetPaths.length) && changedPaths.length) {
      const thread = requestedThread && sameKey(requestedThread.worktreePath || requestedThread.cwd, targetPath)
        ? requestedThread
        : ctx.db.listThreads({ workspace: diff.worktreePath, includeArchived: true, includeQueue: false, limit: 500 })
          .find(t => t.worktreeId === diff.worktreeId || sameKey(t.worktreePath, diff.worktreePath));
      if (thread) {
        // Older delegations stored their declared paths on the original run only.
        const originalRun = thread.meta?.targetPaths === undefined && thread.taskId
          ? ctx.db.listRuns({ threadId: thread.id, taskId: thread.taskId, limit: 1 })[0] : null;
        targetPaths = thread.meta?.targetPaths ?? originalRun?.meta?.targetPaths;
      }
    }
    const paths = changedPaths.map(file => file.replaceAll("\\", "/"));
    const touchesSpec = paths.some(file => /^\.agent-tower\/spec(?:-archive)?(?:\/|$)/i.test(file));
    let outsideTargetPaths = [];
    if (Array.isArray(targetPaths) && targetPaths.length) {
      const patterns = targetPaths.map(target => normalizeTargetPath(diff.worktreePath, target, { allowRoot: true }) ??
        normalizeTargetPath(diff.repoRoot, target, { allowRoot: true })).filter(Boolean);
      outsideTargetPaths = paths.filter(file => {
        // Keep durable project documents in the check even when they live in the control directory.
        if (/^\.agent-tower\/(?:conversations|logs|test-runs|tmp|worktrees)(?:\/|$)/i.test(file)) return false;
        return !patterns.some(pattern => pattern === "." || matchSpecGlob(file, pattern) ||
          (!/[*?]/.test(pattern) && matchSpecGlob(file, `${pattern}/**`)));
      });
    }
    return { ...diff, touchesSpec, outsideTargetPaths };
  }

  // Threads bound to a worktree path (any state) and whether one of them is still executing there.
  function threadsOnWorktree(targetPath, projectRoot) {
    const opts = { boundPath: targetPath, includeSubagents: true, includeArchived: true, includeQueue: false };
    if (projectRoot) return ctx.db.listProjectThreads(projectRoot, { ...opts, boundWorktreeId: cacheWorktreeId(targetPath) });
    const contains = candidate => candidate && (projectPathKey(candidate) === projectPathKey(targetPath) ||
      inside(targetPath, canonicalFsPath(candidate)));
    return ctx.db.listThreads({ ...opts, limit: 1000 })
      .filter(t => contains(t.worktreePath) || contains(t.cwd));
  }

  function assertWorktreeIdle(targetPath, action) {
    const busy = threadsOnWorktree(targetPath).filter(t => ctx.activeRunByThread.has(t.id) || ctx.pendingTurnStartLocks.has(t.id) ||
      (isThreadBusyStatus(t.status) && String(t.status).toLowerCase() !== "queued"));
    if (busy.length) {
      const names = busy.map(t => t.title || t.id).join("、");
      throw Object.assign(new Error(`工作树仍有运行中的回合（${names}），请先停止或等待完成后再${action}。`),
        { code: "WORKTREE_BUSY", threadIds: busy.map(t => t.id) });
    }
  }

  async function withWorktreeOperation(targetPath, action, operation, projectRoot) {
    if (projectRoot) child(projectRoot, path.relative(projectRoot, targetPath));
    const real = ctx.scopePolicy.assertUsableRoot(targetPath, "worktreePath");
    if ([...ctx.worktreeOperations.keys()].some(root => projectPathKey(root) === projectPathKey(real))) {
      throw Object.assign(new Error("工作树已有合入或清理正在进行。"), { code: "WORKTREE_BUSY" });
    }
    if (!projectRoot) assertWorktreeIdle(real, action);
    ctx.worktreeOperations.set(real, action);
    try {
      await ctx.engineManager?.waitForPathClosed?.(real);
      return await operation(real);
    } finally { ctx.worktreeOperations.delete(real); }
  }

  function worktreeEventScopes(targetPath, params = {}, projectRoot) {
    const roots = new Map();
    const threads = threadsOnWorktree(targetPath, projectRoot);
    for (const thread of threads) {
      const rootConversationId = ctx.scopePolicy.threadPolicyRoot(thread);
      if (!rootConversationId) continue;
      const key = rootConversationId.toLowerCase();
      if (!roots.has(key) || thread.id === params.threadId) {
        roots.set(key, { threadId: thread.id, rootConversationId });
      }
    }
    if (roots.size) return [...roots.values()];
    const rootConversationId = params.conversationId ? ctx.scopePolicy.policyRoot({ conversationId: params.conversationId }) : "";
    const threadId = params.threadId || threads[0]?.id;
    return [{ ...(threadId ? { threadId } : {}), ...(rootConversationId ? { rootConversationId } : {}) }];
  }

  // After a worktree is removed, rebind its threads to their primary project so a later follow-up never starts in a
  // directory that no longer exists.
  function detachCleanedWorktree(targetPath, repoRoot, projectRoot) {
    const targetKey = projectPathKey(targetPath);
    const updatedIds = [];
    for (const t of threadsOnWorktree(targetPath, projectRoot)) {
      const workspace = t.workspace && projectPathKey(t.workspace) !== targetKey ? t.workspace : "";
      const outside = candidate => candidate && projectPathKey(candidate) !== targetKey && !inside(targetPath, candidate);
      const primary = [t.meta?.projectRoot, workspace, repoRoot].find(outside);
      const updated = ctx.db.upsertThread({ id: t.id, worktreePath: null, worktreeId: null,
        ...(primary ? { cwd: primary, ...(!outside(t.workspace) ? { workspace: primary } : {}),
          ...(!outside(t.meta?.projectRoot) ? { projectRoot: primary } : {}) } : {}),
        meta: { worktreeCleaned: true, cleanedWorktreePath: targetPath, cleanedAt: Date.now() } });
      updatedIds.push(t.id);
      ctx.context.emitEvent({ type: "thread_updated", threadId: t.id, workspace: updated.workspace || updated.cwd, thread: updated });
    }
    return updatedIds;
  }

  // Runs that will carry this worktree's frozen outcome: the latest run of every thread still bound to it.
  function boundWorktreeRuns(targetPath, projectRoot) {
    const key = projectPathKey(targetPath);
    const out = [];
    for (const thread of threadsOnWorktree(targetPath, projectRoot)) {
      if (projectPathKey(thread.worktreePath) !== key && !(projectRoot && thread.worktreeId === cacheWorktreeId(targetPath))) continue;
      const [run] = ctx.db.listRuns({ threadId: thread.id, limit: 1, tail: true });
      if (run) out.push({ thread, run, snapshot: threadWorktreeSnapshot(thread, key) });
    }
    return out;
  }

  function recordWorktreeOutcome({ thread, run, snapshot }, patch) {
    const base = mergeWorktreeSnapshot({ id: thread.worktreeId || "", branch: thread.branch || "", worktreePath: thread.worktreePath,
      repoRoot: thread.meta?.projectRoot || thread.workspace || "" }, snapshot || {});
    try {
      ctx.db.upsertRun({ id: run.id, threadId: run.threadId, meta: { worktree: mergeWorktreeSnapshot(base, patch) } });
    } catch (err) {
      return `写入工区履历失败（${run.id}）：${err.message}`;
    }
  }

  // Cleanup without a prior integration freezes a patch-free file list first (the directory is about to vanish).
  async function recordCleanupOutcome(bound, targetPath, outcome) {
    const needsFiles = bound.some(b => !Array.isArray(b.snapshot?.files));
    const files = needsFiles && targetPath ? await lightWorktreeFiles(targetPath) : { files: [] };
    return extra => {
      const patch = { ...extra, outcome, cleaned: true, cleanedAt: Date.now() };
      return bound.map(b => recordWorktreeOutcome(b, Array.isArray(b.snapshot?.files) ? patch : { ...files, ...patch })).filter(Boolean).join("；");
    };
  }

  async function hasUnintegratedWorktree(threads, workspace) {
    const candidates = new Map(threads.filter(thread => thread.worktreePath)
      .map(({ worktreePath }) => [projectPathKey(worktreePath), worktreePath]));
    if (!candidates.size) return false;
    const operationInFlight = () => [...ctx.worktreeOperations.keys()].some(root => candidates.has(projectPathKey(root)));
    if (operationInFlight()) return true;

    let registered;
    let mainPath;
    try {
      // The UI listing drops prunable entries and hides Git errors.
      const { stdout } = await runGit(["--no-optional-locks", "worktree", "list", "--porcelain", "-z"], { cwd: workspace });
      registered = new Map();
      for (const record of stdout.split("\0\0")) {
        const [location, ...fields] = record.split("\0");
        if (!location.startsWith("worktree ")) continue;
        mainPath ??= location.slice(9);
        registered.set(projectPathKey(location.slice(9)), fields);
      }
    } catch {}

    for (const [key, worktreePath] of candidates) {
      const fields = registered?.get(key);
      if (sameKey(mainPath, worktreePath) || fields?.some(field => /^(bare|locked)( |$)/.test(field))) return true;
      try {
        if (!fields || fields.some(field => /^prunable(?: |$)/.test(field))) {
          const stat = await fsp.lstat(worktreePath).catch(error => {
            if (error.code !== "ENOENT") throw error;
          });
          if (!stat) continue;
          if (!mainPath || !stat.isDirectory()) return true;
          const files = await fsp.readdir(worktreePath, { withFileTypes: true });
          if (files.some(file => file.name !== ".agent-tower" || !file.isDirectory())) return true;
          continue;
        }
        const status = await getRepoStatus(worktreePath);
        if (!sameKey(status.worktreeRoot, worktreePath) || !status.headSha || status.dirty) return true;
        await runGit(["--no-optional-locks", "merge-base", "--is-ancestor", status.headSha, "HEAD"], { cwd: mainPath });
      } catch { return true; }
    }
    return operationInFlight();
  }

  async function integrateWorktree(params = {}, { allowSpecChanges = false } = {}) {
    ctx.scopePolicy.explicitExecutionRoot(params);
    let targetPath = params.worktreePath || params.path;
    if (params.threadId) {
      const thread = ctx.db.getThread(params.threadId, { includeQueue: false });
      if (!thread?.worktreePath) throw new Error("该线程没有独立工作树，拒绝从普通项目目录合并");
      if (targetPath && projectPathKey(targetPath) !== projectPathKey(thread.worktreePath)) {
        throw new Error("工作树路径与线程不匹配");
      }
      targetPath = thread.worktreePath;
    } else if (!targetPath && params.worktreeId) {
      const entries = await gitListWorktrees({ workspace: params.workspace || params.cwd, includeMain: false });
      targetPath = entries.find((w) => w.id === params.worktreeId || w.worktreeId === params.worktreeId)?.worktreePath;
    }
    if (!targetPath) throw new Error("合并需要明确的独立工作树，不能使用 cwd 替代");
    return withWorktreeOperation(targetPath, "合入", async targetPath => {
      if (!allowSpecChanges) {
        const repoRoot = await getRepoRoot(targetPath);
        if (!repoRoot || projectPathKey(repoRoot) === projectPathKey(targetPath)) throw new Error("合并需要明确的独立工作树");
        const git = (...args) => runGit(["--no-optional-locks", ...args], { cwd: targetPath }).then(result => result.stdout);
        const mainHead = (await runGit(["--no-optional-locks", "rev-parse", "HEAD"], { cwd: repoRoot })).stdout.trim();
        const base = (await git("merge-base", "HEAD", mainHead)).trim();
        const spec = ["spec", "spec-archive"].map(dir => `:(top,icase).agent-tower/${dir}/`);
        const changes = await Promise.all([
          git("diff", "--name-only", "--no-renames", "-z", base, "--", ...spec),
          git("diff", "--cached", "--name-only", "--no-renames", "-z", "HEAD", "--", ...spec),
          git("ls-files", "--others", "--exclude-standard", "-z", "--", ...spec),
        ]);
        if (changes.some(Boolean)) {
          throw Object.assign(new Error("工作树含项目规范改动，须经规范维护提案确认落盘"), { code: "SPEC_WRITE_FORBIDDEN_IN_WORKTREE" });
        }
      }
      const bound = boundWorktreeRuns(targetPath);
      const res = await gitIntegrateWorktree({
        worktreePath: targetPath,
        workspace: params.workspace,
        cwd: params.cwd,
        strategy: params.strategy || "apply_unstaged",
        commitMessage: params.commitMessage,
        cleanupAfter: Boolean(params.cleanupAfter),
        forceCleanup: params.forceCleanup === true || params.force === true,
        deleteBranch: Boolean(params.deleteBranch),
      });

      const integratedAt = Date.now();
      const historyError = bound.map(row => recordWorktreeOutcome(row, {
        outcome: res.noChanges ? "no_changes" : "integrated", strategy: res.strategy, integratedAt,
        cleaned: Boolean(res.cleanedUp), ...(res.cleanedUp ? { cleanedAt: integratedAt } : {}), repoRoot: res.repoRoot, branch: res.branch,
        files: Array.isArray(res.files) ? res.files : [], additions: res.additions || 0, deletions: res.deletions || 0,
        filesCount: res.filesCount ?? res.filesChanged ?? 0,
      })).filter(Boolean).join("；");
      if (historyError) res.historyError = historyError;
      const scopes = worktreeEventScopes(targetPath, params);
      const detachedThreadIds = res.cleanedUp ? detachCleanedWorktree(targetPath, res.repoRoot) : [];

      for (const scope of scopes) ctx.context.emitEvent({
        type: "worktree_updated",
        ...scope,
        workspace: res.repoRoot || params.workspace || targetPath,
        integrated: true,
        ...(res.cleanedUp ? { cleaned: true, worktreePath: targetPath } : {}),
        result: res,
      });
      for (const scope of scopes) ctx.specs.scheduleAuto(scope.rootConversationId, res.repoRoot);
      return { ...res, ...(detachedThreadIds.length ? { detachedThreadIds } : {}) };
    });
  }

  async function cleanupWorktree(params = {}) {
    ctx.scopePolicy.explicitExecutionRoot(params);
    let targetPath = params.worktreePath || params.path;
    if (params.threadId) {
      const thread = ctx.db.getThread(params.threadId, { includeQueue: false });
      if (!thread?.worktreePath) throw new Error("该线程没有独立工作树，拒绝清理普通项目目录");
      if (targetPath && projectPathKey(targetPath) !== projectPathKey(thread.worktreePath)) throw new Error("工作树路径与线程不匹配");
      targetPath = thread.worktreePath;
    } else if (!targetPath && params.worktreeId) {
      const entries = await gitListWorktrees({ workspace: params.workspace || params.cwd, includeMain: false });
      targetPath = entries.find(w => w.id === params.worktreeId || w.worktreeId === params.worktreeId)?.worktreePath;
    }
    if (!targetPath) throw new Error("清理需要明确的独立工作树，不能使用 cwd 替代");
    return withWorktreeOperation(targetPath, "清理", async targetPath => {
      const record = await recordCleanupOutcome(boundWorktreeRuns(targetPath), targetPath, "cleaned");
      const res = await gitCleanupWorktree({
        worktreePath: targetPath,
        workspace: params.workspace,
        cwd: params.cwd,
        force: params.force === true,
        deleteBranch: Boolean(params.deleteBranch),
      });
      const historyError = record({ repoRoot: res.repoRoot, branch: res.branch });
      if (historyError) res.historyError = historyError;

      const scopes = worktreeEventScopes(targetPath, params);
      const detachedThreadIds = detachCleanedWorktree(targetPath, res.repoRoot);

      for (const scope of scopes) ctx.context.emitEvent({
        type: "worktree_updated",
        ...scope,
        workspace: res.repoRoot || params.workspace || params.cwd || targetPath,
        cleaned: true,
        worktreePath: targetPath,
      });
      return { ...res, ...(detachedThreadIds.length ? { detachedThreadIds } : {}) };
    });
  }

  /* ---------- v0.1.2 运行缓存统计与四重安全锁清理 ---------- */
  // Only these five runtime areas are measured or cleaned; spec/, spec-archive/, councils/ and plans/ are permanent documents.
  const CACHE_AREAS = [["tmp", "tmp"], ["testRuns", "test-runs"], ["logs", "logs"], ["conversations", "conversations"], ["worktrees", "worktrees"]];
  const cacheCleanLocks = new Set();
  const idleCompactLocks = new Set();
  const lastIdleCompactAt = new Map();
  const LOG_RECLAIM_TRUNCATE = ["daemon.log", "tower.log"];
  const LOG_RECLAIM_DELETE = ["daemon.log.1", "tower.log.1"];
  const LOG_PRESERVE = new Set(["publish-stage.json", "publish-receipt.json"]);
  const sameKey = (a, b) => Boolean(a && b) && projectPathKey(a) === projectPathKey(b);
  const containsOrEqual = (dir, target) => Boolean(dir && target) && (sameKey(dir, target) || inside(dir, target));
  const lstatOrNull = p => fsp.lstat(p).catch(() => null);
  const readEntries = dir => fsp.readdir(dir, { withFileTypes: true }).catch(() => []);

  const protectedCacheEntry = p => {
    const name = path.basename(p).toLowerCase();
    return name === ".gitignore" || LOG_PRESERVE.has(name) ||
      (["spec", "spec-archive", "councils", "plans", "docs"].includes(name) && path.basename(path.dirname(p)).toLowerCase() === ".agent-tower");
  };

  // Recursive byte count over lstat: links / NTFS junctions are never followed nor counted.
  async function treeBytes(p, onLink, onProtected) {
    const st = await lstatOrNull(p);
    if (!st) return 0;
    if (st.isSymbolicLink()) {
      onLink?.();
      return 0;
    }
    if (protectedCacheEntry(p)) {
      onProtected?.(p);
      return 0;
    }
    if (!st.isDirectory()) return st.isFile() ? st.size : 0;
    let total = 0;
    for (const e of await readEntries(p)) {
      total += await treeBytes(path.join(p, e.name), onLink, onProtected);
    }
    return total;
  }

  async function safeRemove(projectRoot, p) {
    if (protectedCacheEntry(p)) return false;
    const st = await lstatOrNull(p);
    if (!st) return true;
    if (st.isSymbolicLink()) return false;
    child(projectRoot, path.relative(projectRoot, p));
    if (!st.isDirectory()) {
      await fsp.unlink(p);
      return true;
    }
    let empty = true;
    for (const name of await fsp.readdir(p)) {
      if (!await safeRemove(projectRoot, path.join(p, name))) empty = false;
    }
    if (empty) await fsp.rmdir(child(projectRoot, path.relative(projectRoot, p)));
    return empty;
  }

  // A leftover unregistered shell may only hold real, empty, unprotected directories (bounded walk).
  // Any file, link / junction, protected name or unreadable entry fails closed.
  async function emptyDirTree(p, budget = { entries: 4096 }) {
    const st = await lstatOrNull(p);
    if (!st?.isDirectory() || st.isSymbolicLink() || protectedCacheEntry(p)) return false;
    let names;
    try { names = await fsp.readdir(p); } catch { return false; }
    for (const name of names) {
      if (--budget.entries < 0 || !await emptyDirTree(path.join(p, name), budget)) return false;
    }
    budget.directories?.push(p);
    return true;
  }

  // Real (non-link) directory under `<projectRoot>/.agent-tower`, or "" when absent / linked.
  async function cacheDir(projectRoot, ...parts) {
    let dir;
    try { dir = child(projectRoot, ".agent-tower", ...parts); } catch { return ""; }
    const st = await lstatOrNull(dir);
    return st?.isDirectory() && !st.isSymbolicLink() ? dir : "";
  }

  async function resolveCacheProjectRoot(params = {}) {
    let root;
    if (params.cwd !== undefined || params.workspace !== undefined) {
      root = ctx.scopePolicy.explicitExecutionRoot(params);
    } else {
      const thread = (params.threadId && ctx.db.getIndexedThread(params.threadId)) ||
        (params.conversationId && (ctx.db.getConversationThread(params.conversationId) ||
          ctx.db.getIndexedThread(`thr_native_${params.conversationId}`) ||
          ctx.db.getIndexedThread(params.conversationId))) || null;
      const candidate = thread?.meta?.projectRoot || thread?.workspace || thread?.cwd ||
        ctx.db.defaultStudioRoot;
      root = ctx.scopePolicy.assertUsableRoot(candidate, "workspace");
    }
    // A linked worktree root shares its primary project's runtime storage.
    try {
      const top = (await runGit(["--no-optional-locks", "rev-parse", "--show-toplevel"], { cwd: root })).stdout.trim();
      const main = await getRepoRoot(root);
      if (top && main && sameKey(top, root) && !sameKey(main, root)) root = ctx.scopePolicy.assertUsableRoot(main, "workspace");
    } catch (err) {
      if (err?.code === "CWD_REJECTED") throw err;
      // Not a Git checkout: keep the validated root.
    }
    return root;
  }

  function lockedThreadIds() {
    return [...new Set([...ctx.activeRunByThread.keys(), ...ctx.pendingTurnStartLocks,
      ...Array.from(ctx.activeRuns.values(), entry => entry?.threadId).filter(Boolean)])];
  }

  // Lock ①: unlike merging, a queued thread also protects its worktree.
  function worktreeBusy(projectRoot, wtPath, { ignoreOperations = false } = {}) {
    const busy = ctx.db.isProjectStoreBusy(projectRoot, { boundPath: wtPath, boundWorktreeId: cacheWorktreeId(wtPath), lockedThreadIds: lockedThreadIds() });
    return busy || [...ctx.worktreeOperations.keys()].some(root =>
      !(ignoreOperations && sameKey(root, wtPath)) && (containsOrEqual(root, wtPath) || containsOrEqual(wtPath, root)));
  }

  async function evaluateCacheWorktree(entry, projectRoot, repoRoot, opts = {}) {
    const reasons = [];
    child(projectRoot, path.relative(projectRoot, entry.worktreePath));
    if (worktreeBusy(projectRoot, entry.worktreePath, opts)) reasons.push({ code: "active_thread", label: "存在活跃/排队/待审批任务" });
    let hasLinks = false;
    let hasProtectedFiles = false;
    let hasPlans = false;
    let runtimeIgnore = "";
    const archiveCopies = [];
    const bytes = await treeBytes(entry.worktreePath, () => { hasLinks = true; }, p => {
      const name = path.basename(p).toLowerCase();
      const rel = path.relative(entry.worktreePath, p).split(path.sep).join("/");
      if (name === "plans") hasPlans = true;
      else if (/^\.agent-tower\/(spec|spec-archive|docs)$/i.test(rel)) archiveCopies.push(rel);
      else if (rel.toLowerCase() === ".agent-tower/.gitignore") runtimeIgnore = p;
      else if (name !== ".gitignore" || rel.toLowerCase().split("/").includes(".agent-tower")) {
        hasProtectedFiles = true;
      }
    });
    const safety = repoRoot ? await inspectWorktreeSafety({ worktreePath: entry.worktreePath, repoRoot }) : null;
    const registered = Boolean(safety?.registered);
    const empty = !registered && await emptyDirTree(entry.worktreePath);
    if (safety?.isGitRepo) {
      if (runtimeIgnore) {
        const opts = { encoding: "utf8", flag: constants.O_RDONLY | (constants.O_NOFOLLOW || 0) };
        try {
          const local = await fsp.readFile(child(projectRoot, path.relative(projectRoot, runtimeIgnore)), opts);
          // v0.1.2 worktrees may have the old "*" marker or a copy of the project's managed rules.
          if (local.trim() !== "*") hasProtectedFiles ||= local !== await fsp.readFile(child(projectRoot, ".agent-tower", ".gitignore"), opts);
        } catch { hasProtectedFiles = true; }
      }
      if (archiveCopies.length) {
        // A committed checkout copy can be recreated. Include ignored files when checking for local-only content.
        const listing = await runGit(["--no-optional-locks", "ls-files", "-t", "--stage", "--cached", "--others", "-z", "--", ...archiveCopies],
          { cwd: entry.worktreePath }).then(result => result.stdout, () => "");
        const entries = listing.split("\0").filter(Boolean);
        hasLinks ||= entries.some(line => /^\w 120000 /.test(line));
        hasProtectedFiles ||= entries.some(line => line.startsWith("? ")) ||
          archiveCopies.some(dir => !entries.some(line => line.includes("\t" + dir + "/")));
      }
      if (safety.hasCouncilArchive) reasons.push({ code: "council_archive", label: "包含军师会审归档" });
      if (hasPlans) {
        reasons.push({ code: "plan_archive", label: "包含定稿施工规划" });
      }
      if (hasProtectedFiles && !safety.hasCouncilArchive) {
        reasons.push({ code: "protected_files", label: "包含项目规范、文档或发布回执" });
      }
      if (safety.stagedCount > 0 || safety.unstagedCount > 0) reasons.push({ code: "dirty_changes", label: "存在未提交修改" });
      if (safety.untrackedCount > 0 || safety.ignoredCount > 0) reasons.push({ code: "untracked_files", label: "存在未跟踪新文件" });
      if (!safety.unverified && safety.aheadCount > 0) reasons.push({ code: "unmerged_commits", label: `分支含 ${safety.aheadCount} 个未合入基线的提交` });
    }
    // Fail closed: only a verified registered tree, or an unregistered shell of empty directories, may be removed.
    if (registered ? safety.unverified : !empty) {
      reasons.push({ code: "unverified_git_state", label: registered ? "Git 工作树状态无法核验" : "目录未在 Git 工作树注册且非空" });
    }
    if (hasLinks) reasons.push({ code: "linked_files", label: "包含符号链接或目录联接" });
    const memberLabel = memberLabelOf(threadsOnWorktree(entry.worktreePath, projectRoot)[0]);
    return {
      ...entry,
      worktreeId: safety?.worktreeId || entry.worktreeId || "",
      branch: safety?.branch || entry.branch || "",
      registered,
      aheadCount: safety?.aheadCount || 0,
      cleanable: reasons.length === 0,
      reasons,
      bytes,
      ...(memberLabel ? { memberLabel } : {}),
    };
  }

  // test-runs children, except anything holding the target project, the live test sandbox or this process' cwd.
  async function testRunItems(dir, projectRoot) {
    if (!dir) return [];
    const guards = [projectRoot, process.env.AGENT_TOWER_TEST_ROOT, process.cwd()].filter(Boolean);
    return (await readEntries(dir))
      .filter(e => !e.isSymbolicLink())
      .map(e => path.join(dir, e.name))
      .filter(item => !protectedCacheEntry(item))
      .filter(item => !guards.some(g => containsOrEqual(item, g)));
  }

  // Only rotating logs and stray *.tmp are reclaimable; publish receipts are kept.
  async function logReclaimFiles(dir) {
    if (!dir) return [];
    return (await readEntries(dir))
      .filter(e => e.isFile() && !LOG_PRESERVE.has(e.name) && (LOG_RECLAIM_TRUNCATE.includes(e.name) ||
        LOG_RECLAIM_DELETE.includes(e.name) || e.name.toLowerCase().endsWith(".tmp")))
      .map(e => path.join(dir, e.name));
  }

  async function liveCacheWorktrees(repoRoot, managedDir) {
    const paths = new Map();
    const add = wtPath => {
      const key = projectPathKey(wtPath);
      if (!paths.has(key)) paths.set(key, { path: wtPath, key, id: cacheWorktreeId(wtPath) });
    };
    if (managedDir) for (const e of await readEntries(managedDir)) {
      if (e.isDirectory() && !e.isSymbolicLink()) add(path.join(managedDir, e.name));
    }
    if (repoRoot) {
      const listing = await runGit(["--no-optional-locks", "worktree", "list", "--porcelain", "-z"], { cwd: repoRoot })
        .then(result => result.stdout, () => "");
      for (const field of listing.split("\0")) {
        if (field.startsWith("worktree ") && !sameKey(field.slice(9), repoRoot)) add(field.slice(9));
      }
    }
    return [...paths.values()];
  }

  async function scanRuntimeCache(projectRoot, sqliteOpts = {}) {
    const scannedAt = Date.now();
    const bytesByArea = { tmp: 0, testRuns: 0, logs: 0, conversations: 0, worktrees: 0 };
    const areas = {
      tmp: { bytes: 0, reclaimableBytes: 0, itemCount: 0, busy: projectWorktreeOperation(projectRoot) },
      testRuns: { bytes: 0, reclaimableBytes: 0, itemCount: 0, cleanableCount: 0, protectedCount: 0 },
      logs: { bytes: 0, reclaimableBytes: 0, itemCount: 0, preservedCount: 0 },
      conversations: { bytes: 0, reclaimableBytes: 0, walBytes: 0, sqliteFreeBytes: 0, overWatermark: false,
        freeBytes: 0, manualReclaimableBytes: 0, fragmentBytes: 0, uniqueHistoryBytes: 0 },
      worktrees: { bytes: 0, reclaimableBytes: 0, totalCount: 0, cleanableCount: 0, protectedCount: 0 },
    };
    const scan = { projectRoot, scannedAt, areas, bytesByArea, exists: false, totalBytes: 0, reclaimableBytes: 0,
      worktrees: [], liveWorktrees: [], gitRoot: "", dirs: {}, sqlite: null };
    scan.exists = Boolean(await cacheDir(projectRoot));
    for (const [key, area] of CACHE_AREAS) {
      scan.dirs[key] = await cacheDir(projectRoot, area);
      areas[key].bytes = bytesByArea[key] = scan.dirs[key] ? await treeBytes(scan.dirs[key]) : 0;
    }
    const { dirs } = scan;
    if (dirs.tmp) {
      areas.tmp.itemCount = (await readEntries(dirs.tmp)).length;
      if (!areas.tmp.busy) areas.tmp.reclaimableBytes = bytesByArea.tmp;
    }
    if (dirs.testRuns) {
      const items = await testRunItems(dirs.testRuns, projectRoot);
      areas.testRuns.itemCount = (await readEntries(dirs.testRuns)).length;
      areas.testRuns.cleanableCount = items.length;
      areas.testRuns.protectedCount = Math.max(0, areas.testRuns.itemCount - items.length);
      for (const item of items) areas.testRuns.reclaimableBytes += await treeBytes(item);
    }
    if (dirs.logs) {
      const files = await logReclaimFiles(dirs.logs);
      areas.logs.itemCount = (await readEntries(dirs.logs)).length;
      areas.logs.preservedCount = Math.max(0, areas.logs.itemCount - files.length);
      for (const file of files) {
        const stat = await lstatOrNull(file);
        if (stat?.isFile()) areas.logs.reclaimableBytes += stat.size;
      }
    }
    // Probe the header even on a new project so callers can distinguish an unopened database.
    scan.sqlite = ctx.db.inspectProjectDb(projectRoot, { ...sqliteOpts, includeFragments: true });
    if (dirs.conversations) {
      const dbFile = await lstatOrNull(path.join(dirs.conversations, "tower.sqlite"));
      scan.sqliteFileBytes = dbFile?.isFile() ? dbFile.size : 0;
      const wal = await lstatOrNull(path.join(dirs.conversations, "tower.sqlite-wal"));
      // Read-only probe (PRAGMA on an open store, 100-byte header otherwise): dead pages count only past both watermarks.
      // An un-checkpointed WAL and the freelist can overlap; never report more than the area physically occupies.
      const walBytes = wal?.isFile() ? wal.size : 0;
      Object.assign(areas.conversations, { walBytes, sqliteFreeBytes: scan.sqlite?.freeBytes || 0,
        freeBytes: scan.sqlite?.freeBytes || 0, manualReclaimableBytes: scan.sqlite?.reclaimableBytes || 0,
        fragmentBytes: scan.sqlite?.fragmentBytes || 0,
        overWatermark: Boolean(scan.sqlite?.overWatermark),
        reclaimableBytes: Math.min(bytesByArea.conversations, walBytes + (scan.sqlite?.reclaimableBytes || 0)) });
    }
    const repoRoot = scan.exists ? await getRepoRoot(projectRoot) : "";
    scan.gitRoot = repoRoot && sameKey(repoRoot, projectRoot) ? repoRoot : "";
    scan.liveWorktrees = await liveCacheWorktrees(scan.gitRoot, dirs.worktrees);
    areas.tmp.busy = projectWorktreeOperation(projectRoot, scan.liveWorktrees);
    if (areas.tmp.busy) areas.tmp.reclaimableBytes = 0;
    if (dirs.worktrees) {
      for (const { path: wtPath } of scan.liveWorktrees) {
        if (!inside(dirs.worktrees, wtPath)) continue;
        try { child(projectRoot, path.relative(projectRoot, wtPath)); } catch { continue; }
        if (!(await lstatOrNull(wtPath))?.isDirectory()) continue;
        const entry = await evaluateCacheWorktree({ worktreePath: wtPath, name: path.basename(wtPath) }, projectRoot, scan.gitRoot);
        if (entry.cleanable) {
          areas.worktrees.reclaimableBytes += entry.bytes;
          areas.worktrees.cleanableCount++;
        } else {
          areas.worktrees.protectedCount++;
        }
        scan.worktrees.push(entry);
      }
    }
    areas.worktrees.totalCount = scan.worktrees.length;
    scan.totalBytes = Object.values(bytesByArea).reduce((a, b) => a + b, 0);
    scan.reclaimableBytes = Object.values(areas).reduce((total, area) => total + area.reclaimableBytes, 0);
    return scan;
  }

  function publicCacheStatus(scan) {
    const worktrees = scan.worktrees.map(w => ({
      worktreeId: w.worktreeId, worktreePath: w.worktreePath, name: w.name, branch: w.branch, bytes: w.bytes || 0,
      cleanable: w.cleanable, reasons: w.reasons, registered: w.registered, aheadCount: w.aheadCount,
      ...(w.memberLabel ? { memberLabel: w.memberLabel } : {}),
    }));
    const idle = worktrees.filter(w => w.cleanable).length;
    const archiveOpts = {
      archivedBefore: scan.scannedAt, lockedThreadIds: lockedThreadIds(), liveWorktrees: scan.liveWorktrees,
    };
    const archivedThreads = ctx.db.inspectProjectArchivedHistory(scan.projectRoot, archiveOpts);
    const { nativeMirrors, archivedOverlapBytes } = inspectNativeMirrors(scan.projectRoot, archiveOpts, archivedThreads.threadCount);
    const conversations = scan.areas.conversations;
    conversations.archivedHistoryBytes = Math.max(0, archivedThreads.estimatedBytes - archivedOverlapBytes);
    conversations.uniqueHistoryBytes = Math.max(0, conversations.bytes - conversations.reclaimableBytes -
      conversations.fragmentBytes - conversations.archivedHistoryBytes - nativeMirrors.estimatedBytes);
    return {
      ok: true,
      projectRoot: scan.projectRoot,
      exists: scan.exists,
      totalBytes: scan.totalBytes,
      reclaimableBytes: scan.reclaimableBytes,
      bytesByArea: { ...scan.bytesByArea },
      worktreeCount: worktrees.length,
      idleWorktreeCount: idle,
      protectedWorktreeCount: worktrees.length - idle,
      worktrees,
      sqlite: scan.sqlite,
      scannedAt: scan.scannedAt,
      areas: scan.areas,
      projectIdle: isProjectIdle(scan.projectRoot, scan.liveWorktrees),
      archivedThreads,
      nativeMirrors,
    };
  }

  // Only the compaction thresholds may be tuned from RPC params (tests use tiny values); nothing else passes through.
  function sqliteThresholds(params = {}) {
    const raw = params._sqliteCompactOptions || params.sqliteCompactOptions;
    if (!raw || typeof raw !== "object") return { manual: true };
    const out = {};
    for (const key of ["minFreeBytes", "minFreeRatio", "reserveFreeBytes"]) {
      const value = Number(raw[key]);
      if (raw[key] !== undefined && Number.isFinite(value) && value >= 0) out[key] = value;
    }
    return out;
  }

  function projectWorktreeOperation(projectRoot, liveWorktrees = []) {
    const managed = path.join(projectRoot, ".agent-tower", "worktrees");
    // 后台压实不跑 git worktree list，外置工作树须从当前项目库核对绑定。
    return [...ctx.worktreeOperations.keys()].some(root => containsOrEqual(managed, root) ||
      liveWorktrees.some(w => sameKey(w.path, root)) ||
      ctx.db.listProjectThreads(projectRoot, { boundPath: root, boundWorktreeId: cacheWorktreeId(root),
        includeArchived: true, includeQueue: false, limit: 1 }).length > 0);
  }

  function isProjectIdle(projectRoot, liveWorktrees) {
    return !projectWorktreeOperation(projectRoot, liveWorktrees) &&
      !ctx.db.isProjectStoreBusy(projectRoot, { lockedThreadIds: lockedThreadIds() });
  }

  function backgroundCompactThresholds(options = {}) {
    const out = {};
    for (const key of ["minFreeBytes", "minFreeRatio", "reserveFreeBytes", "availableDiskBytes"]) {
      const value = Number(options[key]);
      if (options[key] !== undefined && Number.isFinite(value) && value >= 0) out[key] = value;
    }
    return out;
  }

  // Background-only non-rebuilding compaction: already-open stores, per-project lock, idle + autoVacuum=2 + dual watermark.
  function compactIdleProjects(options = {}) {
    const rawCooldown = Number(options.cooldownMs);
    const cooldownMs = Number.isFinite(rawCooldown) && rawCooldown >= 0 ? rawCooldown : 5 * 60 * 1000;
    const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
    const thresholds = backgroundCompactThresholds(options);
    const receipts = [];
    for (const root of ctx.db.listOpenedProjectRoots()) {
      const key = projectPathKey(root);
      const base = { root, attempted: false, skippedReason: "", vacuumed: false, vacuumMode: "", freedBytes: 0, physicalFreedBytes: 0 };
      if (ctx.flags.shuttingDown || ctx.flags.dbClosed) {
        receipts.push({ ...base, skippedReason: "shutting_down" });
        continue;
      }
      if (idleCompactLocks.has(key) || cacheCleanLocks.has(key)) {
        receipts.push({ ...base, skippedReason: "clean_lock" });
        continue;
      }
      if (cooldownMs > 0 && now - (lastIdleCompactAt.get(key) || 0) < cooldownMs) {
        receipts.push({ ...base, skippedReason: "cooldown" });
        continue;
      }
      if (!isProjectIdle(root, [])) {
        receipts.push({ ...base, skippedReason: "active_tasks" });
        continue;
      }
      const inspectGate = () => {
        const storage = ctx.db.inspectProjectDb(root, thresholds);
        if (!storage || storage.autoVacuum !== 2) return { skip: "auto_vacuum" };
        if (storage.overWatermark !== true) return { skip: "below_watermark" };
        return { storage };
      };
      const initialGate = inspectGate();
      if (initialGate.skip) {
        receipts.push({ ...base, skippedReason: initialGate.skip });
        continue;
      }
      idleCompactLocks.add(key);
      try {
        if (!isProjectIdle(root, []) || cacheCleanLocks.has(key)) {
          receipts.push({ ...base, skippedReason: "active_tasks" });
          continue;
        }
        const lockedGate = inspectGate();
        if (lockedGate.skip) {
          receipts.push({ ...base, skippedReason: lockedGate.skip });
          continue;
        }
        lastIdleCompactAt.set(key, now);
        const result = ctx.db.compactProjectDb(root, { ...thresholds, allowPhysicalVacuum: true, isIdle: true });
        receipts.push({
          ...base,
          attempted: true,
          skippedReason: result.vacuumSkippedReason || "",
          vacuumed: Boolean(result.vacuumed),
          vacuumMode: result.vacuumMode || "",
          freedBytes: result.freedBytes || 0,
          physicalFreedBytes: result.physicalFreedBytes || 0,
          freelistBefore: lockedGate.storage.freelistCount,
          freelistAfter: result.after?.freelistCount ?? lockedGate.storage.freelistCount,
        });
      } finally {
        idleCompactLocks.delete(key);
      }
    }
    return receipts;
  }

  const mirrorAppDataDir = () => resolveDefaultAppDataDir(ctx.hostContext.appDataDir, ctx.hostSync.buildHostEnvForDriver());

  function nativeMirrorCandidate(conversationId, item) {
    const meta = JSON.parse(item.metaJson);
    const indices = nativeTranscriptItemLocator(conversationId, { ...item, meta });
    if (!indices) return null;
    let rawInput;
    try { rawInput = JSON.parse(item.rawInputJson); } catch { return null; }
    const preview = nativeMirrorPreview({ conversationId, ...indices,
      ...(item.type === "reasoning" ? { text: item.text } : { output: item.output, rawInput }) });
    const bytes = preview.text !== undefined
      ? Buffer.byteLength(item.text) - Buffer.byteLength(preview.text)
      : Buffer.byteLength(item.output) - Buffer.byteLength(preview.output) +
        Buffer.byteLength(item.rawInputJson || "") - Buffer.byteLength(preview.rawInput === null ? "" : JSON.stringify(preview.rawInput));
    return bytes > 0 ? { item, preview, rawInput, bytes, ...indices } : null;
  }

  function inspectNativeMirrors(projectRoot, archiveOpts, archiveCount) {
    const threads = ctx.db.listProjectNativeMirrorThreads(projectRoot, lockedThreadIds());
    const result = { inspected: Boolean(threads), threadCount: 0, itemCount: 0, estimatedBytes: 0, skippedMissingSource: 0, skippedActive: 0 };
    let archivedOverlapBytes = 0;
    let archivedIds;
    if (!threads?.length) return { nativeMirrors: result, archivedOverlapBytes };
    const appDataDir = mirrorAppDataDir();
    for (const thread of threads) {
      if (thread.busy) { result.skippedActive++; continue; }
      if (!inspectNativeTranscriptSource(thread.conversationId, appDataDir)) { result.skippedMissingSource++; continue; }
      let itemCount = 0;
      if (archiveCount && thread.archivedAt && !archivedIds) {
        archivedIds = new Set(ctx.db.planProjectArchivedHistory(projectRoot, archiveOpts).threadIds);
      }
      for (const item of ctx.db.listProjectNativeMirrorItems(projectRoot, thread.id)) {
        const candidate = nativeMirrorCandidate(thread.conversationId, item);
        if (!candidate) continue;
        itemCount++;
        result.estimatedBytes += candidate.bytes;
        if (archivedIds?.has(thread.id)) archivedOverlapBytes += candidate.bytes;
      }
      if (itemCount) result.threadCount++;
      result.itemCount += itemCount;
    }
    return { nativeMirrors: result, archivedOverlapBytes };
  }

  async function slimNativeMirrors(projectRoot, receipt, idle) {
    const threads = ctx.db.listProjectNativeMirrorThreads(projectRoot, lockedThreadIds()) || [];
    const appDataDir = mirrorAppDataDir();
    const validateSource = thread => nativeTranscriptSourceUnchanged(thread.source, thread.conversationId, appDataDir);
    const freeBefore = ctx.db.inspectProjectDb(projectRoot)?.freelistCount ?? 0;
    try {
      for (let offset = 0; offset < threads.length; offset += 20) {
        if (!idle()) { receipt.skippedReason = "active_tasks"; break; }
        const batch = [];
        for (const thread of threads.slice(offset, offset + 20)) {
          if (thread.busy) { receipt.skippedActive++; continue; }
          const source = inspectNativeTranscriptSource(thread.conversationId, appDataDir);
          if (!source) { receipt.skippedMissingSource++; continue; }
          const { conversationId } = thread;
          const candidates = ctx.db.listProjectNativeMirrorItems(projectRoot, thread.id)
            .map(item => nativeMirrorCandidate(conversationId, item)).filter(Boolean);
          const items = [];
          const lookups = candidates.map(candidate => ({ type: candidate.item.type,
            stepIndex: candidate.stepIndex, toolIndex: candidate.toolIndex, candidate }));
          // Accept item by item: a repeated step_index keeps scanning until the line that matches the stored copy,
          // and the few items without a matching original keep their full copy without vetoing the rest.
          const read = await visitNativeTranscriptItemDetails({ conversationId, appDataDir, items: lookups, expectedSource: source }, ({ candidate }, detail) => {
            const { item, rawInput, preview } = candidate;
            const matched = item.type === "reasoning" ? item.text === detail.text
              : (rawInput === null || isDeepStrictEqual(rawInput, detail.rawInput)) &&
                (!item.output || item.output === detail.output || item.output === detail.output.slice(0, 8000));
            if (matched) {
              Object.assign(preview.nativeMirror, { sourceOffset: detail.sourceOffset, sourceHash: nativeTranscriptDetailHash(detail) });
              items.push(candidate);
            }
            return matched;
          });
          if (read && items.length) batch.push({ ...thread, source, items, partial: items.length < candidates.length });
          else if (!read || candidates.length) receipt.skippedMissingSource++;
        }
        if (!batch.length) continue;
        if (!idle()) { receipt.skippedReason = "active_tasks"; break; }
        const result = ctx.db.slimProjectNativeMirrorBatch(projectRoot, batch, { lockedThreadIds: lockedThreadIds(), validateSource });
        if (result.skippedReason) { receipt.skippedReason = result.skippedReason; break; }
        for (const [field, value] of Object.entries(result)) receipt[field] += value;
        receipt.committed ||= result.affectedThreads > 0;
        if (offset + 20 < threads.length) await setImmediate();
      }
    } finally {
      const netFreePages = (ctx.db.inspectProjectDb(projectRoot)?.freelistCount ?? freeBefore) - freeBefore;
      receipt.deltaFreePages = Math.max(0, Math.min(receipt.deltaFreePages, netFreePages));
    }
  }

  // Manual-cleanup-only reaping of busy rows that can never settle, so they stop pinning the idle gate:
  // - native rows whose host transcript does not exist at all (e.g. fixture rows leaked by a bare `node --test`);
  // - external rows this daemon holds no handle for and no live foreign owner (reuses the cancellation orphan path).
  async function reconcileStaleBusyThreads(projectRoot) {
    const busy = ctx.db.listProjectThreads(projectRoot, { busyOnly: true });
    const appDataDir = resolveDefaultAppDataDir(ctx.hostContext.appDataDir, ctx.hostSync.buildHostEnvForDriver());
    // Only trust "missing transcript" when the host data root itself resolves; otherwise reap nothing native.
    const hostRootKnown = Boolean(appDataDir) && existsSync(path.join(appDataDir, "brain"));
    const reaped = { phantomNative: [], orphanExternal: [] };
    for (const t of busy) {
      if (t.isNativeHost) {
        const convId = String(t.hostConversationId || "").trim();
        if (!hostRootKnown || !convId || ctx.nativeWatchers.has(convId)) continue;
        if (existsSync(resolveTranscriptPath(convId, appDataDir))) continue;
        ctx.db.withProjectStoreReads(projectRoot, () => {
          const archived = ctx.db.upsertThread({ id: t.id, status: "interrupted", archived: true,
            meta: { ...t.meta, archivedMissingTranscript: true } });
          ctx.context.emitEvent({ type: "thread_archived", threadId: t.id, workspace: archived.workspace || archived.cwd, thread: archived });
        });
        reaped.phantomNative.push(t.id);
        continue;
      }
      if (ctx.activeRunByThread.has(t.id) || ctx.pendingTurnStartLocks.has(t.id)) continue;
      if ([...ctx.activeRuns.values()].some(entry => entry?.threadId === t.id)) continue;
      const outcome = await ctx.db.withProjectStoreReads(projectRoot, () => {
        // The orphan path reuses cancellation's foreign-owner checks and has no asynchronous writes.
        if (ctx.db.listQueuedRuns(t.id).length || ctx.cancellation.computeCancelCapability(t) !== "reconcilable_orphan") return null;
        return ctx.cancellation.stopThreadExecution(t, { keepQueue: true });
      });
      if (outcome?.reconciledOrphan) reaped.orphanExternal.push(t.id);
    }
    return reaped;
  }

  // Strictly read-only: no directory creation, no file writes and no `git worktree prune`.
  async function getRuntimeCacheStatus(params = {}) {
    return publicCacheStatus(await scanRuntimeCache(await resolveCacheProjectRoot(params), sqliteThresholds(params)));
  }

  async function cleanRuntimeCache(params = {}) {
    const startedAt = Date.now();
    const allowedAreas = CACHE_AREAS.map(([key]) => key);
    const hasSelection = ["areas", "worktreePaths", "purgeArchivedThreads", "archivedBefore"].some(key => params[key] !== undefined);
    if (hasSelection && (!Array.isArray(params.areas) || params.areas.some(area => !allowedAreas.includes(area)))) {
      throw Object.assign(new Error("请选择有效的运行缓存分类。"), { code: "INVALID_PARAMS" });
    }
    if (params.worktreePaths !== undefined && (!params.areas?.includes("worktrees") ||
      !Array.isArray(params.worktreePaths) || params.worktreePaths.some(p => typeof p !== "string" || !path.isAbsolute(p)))) {
      throw Object.assign(new Error("工作树路径须为绝对路径，并与 worktrees 分类一起选择。"), { code: "INVALID_PARAMS" });
    }
    if (params.archivedBefore !== undefined && !Number.isFinite(params.archivedBefore)) {
      throw Object.assign(new Error("归档水位须为数字时间戳。"), { code: "INVALID_PARAMS" });
    }
    const selectedAreas = [...new Set(params.areas ?? allowedAreas)];
    const projectRoot = await resolveCacheProjectRoot(params);
    const key = projectPathKey(projectRoot);
    if (cacheCleanLocks.has(key)) {
      throw Object.assign(new Error("当前项目已有运行缓存清理正在进行。"), { code: "RUNTIME_CACHE_CLEAN_BUSY" });
    }
    cacheCleanLocks.add(key);
    try {
      return await cleanSelectedCache(projectRoot, selectedAreas, params, startedAt);
    } finally {
      cacheCleanLocks.delete(key);
    }
  }

  async function cleanSelectedCache(projectRoot, selectedAreas, params, startedAt) {
    const selected = new Set(selectedAreas);
    const selectedPaths = params.worktreePaths && new Map(params.worktreePaths.map(p => [projectPathKey(p), p]));
    const sqliteOpts = sqliteThresholds(params);
    const purge = selected.has("conversations") && params.purgeArchivedThreads === true;
    const explicitConversations = params.areas?.includes("conversations");
    const slim = explicitConversations && params.slimNativeMirrors === true;
    const deepVacuum = explicitConversations && params.deepVacuum === true;
    const nativeMirrorsSlimmed = slim ? { committed: false, affectedThreads: 0, slimmedItems: 0,
      skippedMissingSource: 0, skippedActive: 0, deltaFreePages: 0, skippedReason: null } : null;
    const archivedThreadsPurged = purge ? { committed: false, affectedThreads: 0, deletedRuns: 0,
      deletedTurnItems: 0, deletedRequests: 0, deletedIncidents: 0, deletedEvents: 0, skippedThreads: 0,
      preservedBoardThreads: 0, preservedWorktreeRuns: 0, deltaFreePages: 0, skippedReason: null } : null;
    const archiveOpts = { archivedBefore: params.archivedBefore ?? startedAt };
    const before = await scanRuntimeCache(projectRoot, sqliteOpts);
    const notFoundWorktreePaths = selectedPaths && [...selectedPaths].filter(([key]) =>
      !before.worktrees.some(w => projectPathKey(w.worktreePath) === key)).map(([, p]) => p);
    const selection = { selectedAreas, archivedThreadsPurged, nativeMirrorsSlimmed, ...(selectedPaths ? { notFoundWorktreePaths } : {}) };
    if (!before.exists && slim) nativeMirrorsSlimmed.skippedReason = "missing";
    if (!before.exists) return { ok: true, projectRoot, beforeBytes: 0, afterBytes: 0, freedBytes: 0, removedWorktrees: [],
      skippedWorktrees: [], sqliteCompaction: null, ...selection, status: publicCacheStatus(before) };
    const { dirs } = before;
    archiveOpts.liveWorktrees = before.liveWorktrees;
    const errors = [];
    const attempt = async (label, fn) => {
      try { await fn(); } catch (err) { errors.push(`${label}: ${err?.message || err}`); }
    };

    // tmp/ holds shadow indexes and patches of in-flight merges: only swept while no worktree operation runs.
    if (selected.has("tmp") && dirs.tmp && !projectWorktreeOperation(projectRoot, before.liveWorktrees)) {
      for (const e of await readEntries(dirs.tmp)) {
        if (!e.isSymbolicLink()) await attempt(`tmp/${e.name}`, () => safeRemove(projectRoot, path.join(dirs.tmp, e.name)));
      }
    }
    if (selected.has("testRuns")) for (const item of await testRunItems(dirs.testRuns, projectRoot)) {
      await attempt(`test-runs/${path.basename(item)}`, () => safeRemove(projectRoot, item));
    }

    const removedWorktrees = [];
    const skippedWorktrees = [];
    const skip = (w, reasons) => skippedWorktrees.push({ worktreeId: w.worktreeId, worktreePath: w.worktreePath, name: w.name, branch: w.branch, reasons });
    const removedWorktreesByRoot = new Map();
    const worktrees = selected.has("worktrees")
      ? before.worktrees.filter(w => !selectedPaths || selectedPaths.has(projectPathKey(w.worktreePath))) : [];
    const worktreeStoreReason = worktrees.length ? ctx.db.openExistingProjectDb(projectRoot) : null;
    for (const w of worktrees) {
      const key = projectPathKey(w.worktreePath);
      if (worktreeStoreReason && worktreeStoreReason !== "missing") {
        skip(w, [{ code: "unverified_project_store", label: "无法核验项目库中的工作树任务" }]);
        continue;
      }
      if (!w.cleanable && !selectedPaths) { skip(w, w.reasons); continue; }
      try {
        await withWorktreeOperation(w.worktreePath, "清理", async real => {
          // Re-check all four locks while holding the operation slot (TOCTOU guard against a racing dispatch).
          const recheck = await evaluateCacheWorktree({ worktreePath: real, name: w.name, branch: w.branch, worktreeId: w.worktreeId },
            projectRoot, before.gitRoot, { ignoreOperations: true });
          if (!recheck.cleanable || recheck.registered !== w.registered) {
            skip(w, recheck.reasons.length ? recheck.reasons : [{ code: "unverified_git_state", label: "复检时工作树状态已变化" }]);
            return;
          }
          const bound = ctx.db.withProjectStoreReads(projectRoot, () => boundWorktreeRuns(real, projectRoot));
          const record = await recordCleanupOutcome(bound, recheck.registered ? real : "", "cache_cleaned");
          const directories = [];
          if (!recheck.registered && !await emptyDirTree(real, { entries: 4096, directories })) {
            throw Object.assign(new Error("空目录壳复检失败：内容已变化"), { code: "WORKTREE_SHELL_CHANGED" });
          }
          if (worktreeBusy(projectRoot, real, { ignoreOperations: true })) {
            skip(w, [{ code: "active_thread", label: "存在活跃/排队/待审批任务" }]);
            return;
          }
          child(projectRoot, path.relative(projectRoot, real));
          let res = {};
          if (recheck.registered) {
            res = await gitCleanupWorktree({ worktreePath: real, repoRoot: projectRoot, force: false, deleteBranch: true });
          } else {
            // Commit the verified paths bottom-up without yielding to another dispatch. rmdir rejects new content.
            for (const dir of directories) rmdirSync(child(projectRoot, path.relative(projectRoot, dir)));
          }
          const historyError = ctx.db.withProjectStoreReads(projectRoot, () => record({ repoRoot: res.repoRoot || projectRoot,
            worktreePath: real, branch: res.branch }));
          if (historyError) errors.push(historyError);
          const [scopes, detachedThreadIds] = ctx.db.withProjectStoreReads(projectRoot, () => [
            worktreeEventScopes(real, {}, projectRoot),
            detachCleanedWorktree(real, res.repoRoot || projectRoot, projectRoot),
          ]);
          for (const scope of scopes) {
            const key = String(scope.rootConversationId || "").toLowerCase();
            if (!removedWorktreesByRoot.has(key)) removedWorktreesByRoot.set(key, { ...scope, worktreePaths: [] });
            removedWorktreesByRoot.get(key).worktreePaths.push(real);
          }
          removedWorktrees.push({ worktreeId: w.worktreeId, worktreePath: real, name: w.name, branch: res.branch || w.branch, bytes: w.bytes,
            branchDeleted: Boolean(res.branchDeleted), ...(detachedThreadIds.length ? { detachedThreadIds } : {}) });
        }, projectRoot);
      } catch (err) {
        if (selectedPaths && !await lstatOrNull(w.worktreePath)) {
          notFoundWorktreePaths.push(selectedPaths.get(key));
          continue;
        }
        skip(w, [err?.code === "WORKTREE_BUSY"
          ? { code: "active_thread", label: "存在活跃/排队/待审批任务" }
          : { code: "cleanup_failed", label: err?.message || String(err) }]);
      }
    }
    if (selected.has("worktrees") && before.gitRoot) await pruneStaleWorktrees(before.gitRoot);
    ctx.db.withProjectStoreReads(projectRoot, () => {
      for (const scope of removedWorktreesByRoot.values()) {
        ctx.context.emitEvent({ type: "worktree_updated", workspace: projectRoot, cleaned: true, runtimeCache: true, ...scope });
      }
    });
    // Database and logs go last: worktree rebinding and events above still write to both
    // (and opening a project database appends to tower.log). Physical reclaim only on this manual path, and only when idle.
    let sqliteCompaction = null;
    let reconciledThreads = null;
    if (selected.has("conversations")) {
      const storeReason = ctx.db.openExistingProjectDb(projectRoot);
      await attempt("conversations", async () => {
        reconciledThreads = await reconcileStaleBusyThreads(projectRoot);
      });
      const idle = () => isProjectIdle(projectRoot, archiveOpts.liveWorktrees);
      const initialFreePages = purge || slim ? ctx.db.inspectProjectDb(projectRoot)?.freelistCount ?? 0 : 0;
      if (purge) {
        const excluded = [...(reconciledThreads?.phantomNative || []), ...(reconciledThreads?.orphanExternal || []),
          ...removedWorktrees.flatMap(w => w.detachedThreadIds || [])];
        const locks = () => [...lockedThreadIds(), ...excluded];
        let freeBefore;
        let remaining = 0;
        try {
          if (storeReason) archivedThreadsPurged.skippedReason = storeReason;
          else if (!idle()) archivedThreadsPurged.skippedReason = "active_tasks";
          else {
            const { threadIds, skippedThreads } = ctx.db.planProjectArchivedHistory(projectRoot, { ...archiveOpts, lockedThreadIds: locks() });
            archivedThreadsPurged.skippedThreads = skippedThreads;
            remaining = threadIds.length;
            freeBefore = ctx.db.inspectProjectDb(projectRoot)?.freelistCount;
            for (let offset = 0; offset < threadIds.length; offset += 20) {
              if (offset) await setImmediate();
              // A path/ID-only binding may have appeared since the scan or the previous commit.
              archiveOpts.liveWorktrees = await liveCacheWorktrees(before.gitRoot, await cacheDir(projectRoot, "worktrees"));
              if (!idle()) {
                archivedThreadsPurged.skippedReason = "active_tasks";
                break;
              }
              const batch = ctx.db.purgeProjectArchivedHistory(projectRoot, {
                ...archiveOpts, threadIds: threadIds.slice(offset, offset + 20), lockedThreadIds: locks(),
              });
              if (batch.skippedReason) {
                archivedThreadsPurged.skippedReason = batch.skippedReason;
                break;
              }
              for (const [field, value] of Object.entries(batch)) archivedThreadsPurged[field] += value;
              remaining -= batch.affectedThreads + batch.skippedThreads;
              archivedThreadsPurged.committed = true;
            }
          }
        } catch (err) {
          archivedThreadsPurged.skippedReason = "purge_failed";
          errors.push(`archivedThreads: ${err?.message || err}`);
        }
        archivedThreadsPurged.skippedThreads += remaining;
        // Pages used by another writer between batches no longer belong to the reclaim budget.
        const netFreePages = freeBefore === undefined ? 0 : (ctx.db.inspectProjectDb(projectRoot)?.freelistCount ?? freeBefore) - freeBefore;
        archivedThreadsPurged.deltaFreePages = Math.max(0, Math.min(archivedThreadsPurged.deltaFreePages, netFreePages));
      }
      if (slim) {
        try {
          if (storeReason) nativeMirrorsSlimmed.skippedReason = storeReason;
          else if (!idle()) nativeMirrorsSlimmed.skippedReason = "active_tasks";
          else await slimNativeMirrors(projectRoot, nativeMirrorsSlimmed, idle);
          if (!nativeMirrorsSlimmed.committed && nativeMirrorsSlimmed.skippedActive && !nativeMirrorsSlimmed.skippedReason) {
            nativeMirrorsSlimmed.skippedReason = "active_tasks";
          }
        } catch (err) {
          nativeMirrorsSlimmed.skippedReason = "slim_failed";
          errors.push(`nativeMirrors: ${err?.message || err}`);
        }
      }
      await attempt("conversations", async () => {
        const delta = (archivedThreadsPurged?.deltaFreePages ?? 0) + (nativeMirrorsSlimmed?.deltaFreePages ?? 0);
        const netFreePages = purge || slim ? (ctx.db.inspectProjectDb(projectRoot)?.freelistCount ?? 0) - initialFreePages : 0;
        sqliteCompaction = ctx.db.compactProjectDb(projectRoot, { ...sqliteOpts, allowPhysicalVacuum: true, isIdle: idle(), deepVacuum,
          ...(purge || slim ? { reclaimDeltaPages: Math.max(0, Math.min(delta, netFreePages)) } : {}) });
      });
    }
    if (selected.has("logs")) for (const file of await logReclaimFiles(dirs.logs)) {
      const name = path.basename(file);
      await attempt(`logs/${name}`, async () => {
        child(projectRoot, path.relative(projectRoot, file));
        if (!(await lstatOrNull(file))?.isFile()) return;
        if (!LOG_RECLAIM_TRUNCATE.includes(name)) return fsp.unlink(file);
        const handle = await fsp.open(file, constants.O_WRONLY | (constants.O_NOFOLLOW || 0));
        try { await handle.truncate(0); } finally { await handle.close(); }
      });
    }

    const after = await scanRuntimeCache(projectRoot, sqliteOpts);
    const status = publicCacheStatus(after);
    if (sqliteCompaction) {
      // Committing a purge can checkpoint the WAL before compactStorage even starts.
      sqliteCompaction.fileBytesBefore = before.sqliteFileBytes ?? 0;
      sqliteCompaction.fileBytesAfter = after.sqliteFileBytes ?? 0;
      sqliteCompaction.physicalFreedBytes = sqliteCompaction.fileBytesBefore - sqliteCompaction.fileBytesAfter;
    }
    return {
      ok: true,
      projectRoot,
      beforeBytes: before.totalBytes,
      afterBytes: status.totalBytes,
      freedBytes: Math.max(0, before.totalBytes - status.totalBytes),
      removedWorktrees,
      skippedWorktrees,
      sqliteCompaction,
      ...selection,
      ...(reconciledThreads && (reconciledThreads.phantomNative.length || reconciledThreads.orphanExternal.length) ? { reconciledThreads } : {}),
      ...(errors.length ? { errors } : {}),
      status,
    };
  }

  return {
    cleanRuntimeCache,
    cleanupWorktree,
    getRuntimeCacheStatus,
    getWorktreeDiff,
    integrateWorktree,
    compactIdleProjects,
    hasUnintegratedWorktree,
    listWorktrees,
    resolveWorktreeTargetPath,
  };
}
