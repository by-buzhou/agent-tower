import fs from 'node:fs';
import path from 'node:path';
import { readDaemonLease, resolveSharedDataDir, verifyDaemonLeaseOwner } from '../daemon-client.mjs';

const CONTROL_DIR = resolveSharedDataDir();
const guardedTools = new Set(['invoke_subagent', 'define_subagent', 'run_workflow', 'swarm']);
const writeTools = new Set(['write_file', 'edit_file']);
const specPath = /(?:^|[\\/])\.agent-tower[\\/]spec(?:-archive)?(?:[\\/]|$)/i;
const allow = { decision: 'allow' };
const deny = {
  decision: 'deny',
  reason: '当前对话已关闭编程编排派发，请勿重试此工具。宿主内置功能型子 Agent 仍可使用。',
};

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function daemonPolicy(params) {
  try {
    const lease = readDaemonLease(CONTROL_DIR);
    if (!lease || !await verifyDaemonLeaseOwner(lease, 500)) return;
    const res = await fetch(new URL('/rpc', 'http://127.0.0.1:' + lease.port), {
      method: 'POST', signal: AbortSignal.timeout(800),
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Daemon-Token': lease.token },
      body: JSON.stringify({ method: 'getConversationPolicy', params }),
    });
    if (!res.ok) return;
    const { ok, result } = await res.json();
    if (ok && typeof result?.dispatchEnabled === 'boolean') return result;
  } catch {
    // Stale lease or offline daemon. Continue using the saved state.
  }
}

async function offlinePolicy(conversationId, workspaces, hostToolName, hostToolArgs) {
  const [{ DatabaseSync }, { pathToFileURL }, { resolveConversationRoot }, { dispatchEnabledForMode, normalizeOrchestrationMode, nativeHostToolIdentity }, { projectPathKey }, { projectEnabled, resolveProjectRootSync }, { safeRoot, child }] = await Promise.all([
    import('node:sqlite'),
    import('node:url'),
    import('../engines/agy-native.mjs'),
    import('../catalog.mjs'),
    import('../orchestrator/helpers.mjs'),
    import('../global-settings.mjs'),
    import('../storage-paths.mjs'),
  ]);
  const settings = readJson(path.join(CONTROL_DIR, 'global-settings.json')) || {};
  const workspace = workspaces.map(seed => safeRoot(seed, '', CONTROL_DIR)).find(Boolean) || '';
  const defaultMode = normalizeOrchestrationMode(settings.defaultOrchestrationMode,
    settings.defaultDispatchEnabled === true ? 'relay' : 'direct', settings.customPipelines);
  const defaultDispatch = dispatchEnabledForMode(defaultMode);
  const withGate = (dispatchEnabled, mode, matchedRoot = '') => {
    const resolved = resolveProjectRootSync(matchedRoot || workspace, settings.projectProfiles);
    const profile = settings.projectProfiles?.[projectPathKey(resolved)];
    const enabled = projectEnabled(settings, resolved);
    const passthrough = !enabled || mode === 'passthrough';
    const result = { dispatchEnabled: !passthrough && dispatchEnabled, projectEnabled: enabled, nativePassthrough: passthrough };
    const rejectCuration = { ...result, hostToolAllowed: false, curationTicketRequired: true, hostToolReason: 'Daemon 离线，无法核验规范维护票据。' };
    const roster = profile?.roster || settings;
    const presets = roster.presets || roster.rolePresets || {};
    const { name, presetKey: key, curator, builtin } = nativeHostToolIdentity(hostToolName, hostToolArgs, presets);
    if (curator) return rejectCuration;
    if (result.nativePassthrough) return result;
    if (!result.dispatchEnabled && builtin) return { ...result, builtinSubagentAllowed: true };
    if (!key) return result;
    const modeProfile = roster.modeProfiles?.[mode] || {};
    const memberEnabled = result.dispatchEnabled && Object.entries(modeProfile).some(([group, value]) =>
      group !== 'curator' && (mode !== 'relay' || group === 'executor') && value?.stageEnabled !== false && value?.enabledKeys?.includes(key));
    if (!memberEnabled) return { ...result, hostToolAllowed: false,
      hostToolReason: `宿主原生成员 ${name} 对应未启用预设 ${key}；Daemon 离线时无法核验待认领 handoffId，已拒绝 swarm add。` };
    return result;
  };
  if (!conversationId) return withGate(defaultDispatch, defaultMode);
  const known = Array.isArray(settings.knownProjects) ? settings.knownProjects : [];
  const files = new Set();
  for (const seed of [workspace, settings.defaultStudioRoot, ...known]) {
    const root = safeRoot(resolveProjectRootSync(seed, settings.projectProfiles), '', CONTROL_DIR);
    if (root) {
      const file = child(root, '.agent-tower', 'conversations', 'tower.sqlite');
      if (fs.existsSync(file)) files.add(file);
    }
  }
  const stores = [];
  try {
    for (const file of files) {
      // A cleanly closed WAL database can be read without creating WAL side files.
      // If a writer already has the side files open, use normal SQLite read locking.
      const hasWalSideFiles = fs.existsSync(file + '-wal') && fs.existsSync(file + '-shm');
      const location = hasWalSideFiles ? file : pathToFileURL(file).href + '?immutable=1';
      let db;
      try {
        db = new DatabaseSync(location, { readOnly: true, timeout: 0 });
        const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
        stores.push({ db, tables, root: path.resolve(file, '..', '..', '..') });
      } catch { db?.close(); } // One unavailable project must not mask another project's policy.
    }
    let root = conversationId;
    let threadRoot = '';
    for (const { db, tables, root: storeRoot } of stores) {
      if (!tables.has('threads')) continue;
      const hasRootColumn = db.prepare('PRAGMA table_info(threads)').all().some(column => column.name === 'root_conversation_id');
      const query = db.prepare(`SELECT id, parent_thread_id, host_conversation_id,
        COALESCE(${hasRootColumn ? "NULLIF(root_conversation_id, ''), " : ''}json_extract(meta_json, '$.rootConversationId'), '') AS root
        FROM threads WHERE id=? OR host_conversation_id=? COLLATE NOCASE OR native_session_id=? COLLATE NOCASE
        ORDER BY (id=?) DESC, (substr(id, 1, 11)='thr_native_') DESC LIMIT 1`);
      const seen = new Set();
      let id = conversationId;
      let mapped;
      while (id && !seen.has(id)) {
        seen.add(id);
        const row = query.get(id, id, id, id);
        if (!row) break;
        threadRoot ||= storeRoot;
        mapped = row.root || row.host_conversation_id || mapped;
        if (row.root) break;
        id = row.parent_thread_id;
      }
      if (mapped && mapped.toLowerCase() !== conversationId.toLowerCase()) { root = mapped; break; }
    }
    if (root === conversationId) root = resolveConversationRoot(conversationId);
    if (root === null) return withGate(false, 'direct', threadRoot);
    let policy, policyRoot;
    for (const { db, tables, root: storeRoot } of stores) {
      if (!tables.has('conversation_policies')) continue;
      const row = db.prepare('SELECT * FROM conversation_policies WHERE conversation_id=? COLLATE NOCASE ORDER BY policy_revision DESC LIMIT 1').get(root);
      if (row && (!policy || row.policy_revision > policy.policy_revision)) {
        policy = row;
        policyRoot = storeRoot;
      }
    }
    return policy
      ? withGate(policy.orchestration_mode !== 'direct' && policy.dispatch_enabled !== 0,
        policy.orchestration_mode, threadRoot || policyRoot)
      : withGate(defaultDispatch, defaultMode, threadRoot);
  } finally {
    for (const { db } of stores) db.close();
  }
}

function protectedTarget(target, base) {
  const normalized = path.resolve(base, target);
  if (specPath.test(normalized)) return true;
  // New files may sit below a junction. Resolve the closest existing parent and reattach the missing suffix.
  let existing = normalized;
  while (true) {
    try {
      return specPath.test(path.join(fs.realpathSync.native(existing), path.relative(existing, normalized)));
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return true;
      const parent = path.dirname(existing);
      if (parent === existing) return false;
      existing = parent;
    }
  }
}

function mutationDecision(toolName, args, conversationId, cwd, workspacePaths) {
  if (writeTools.has(toolName)) {
    const targets = Object.entries(args).filter(([key]) =>
      /^(?:target|file|paths?|(?:target|file|destination|absolute|relative)_?paths?|(?:target|destination)_?file|filename)$/i.test(key))
      .flatMap(([, value]) => Array.isArray(value) ? value : [value]);
    for (const target of targets) {
      if (typeof target !== 'string') continue;
      const segments = target.replaceAll('\\', '/').split('/');
      const normalized = (process.platform === 'win32' ? segments.map(piece => piece.replace(/[ .]+$/, '') || piece) : segments).join('/');
      const bases = path.isAbsolute(normalized) ? [process.cwd()] : [...new Set([cwd, ...workspacePaths].filter(Boolean))];
      if (specPath.test(path.posix.normalize(normalized)) || (bases.length ? bases : [process.cwd()]).some(base => protectedTarget(normalized, base))) {
        return { decision: 'deny', reason: '项目规范只可经提案预检及 Studio 确认后写入。' };
      }
    }
  }
  if (writeTools.has(toolName) || toolName === 'run_command') {
    const guardPath = path.join(CONTROL_DIR, 'active-native-curators.json');
    if (fs.existsSync(guardPath)) {
      try {
        const state = readJson(guardPath);
        if (Array.isArray(state?.conversationIds) && conversationId &&
            !state.conversationIds.some(id => id.toLowerCase() === conversationId.toLowerCase())) return allow;
      } catch { /* Active guard state is unreadable. Deny mutations until it can be read. */ }
      return { decision: 'deny', reason: '原生规范维护官仅可读取，不可写文件或运行命令。' };
    }
  }
  return allow;
}

const unreadable = { decision: 'deny', reason: '工具请求未能完整读取，无法核验写入或派遣权限。' };
let decision = unreadable;
try {
  // Limit both waiting and input size, including when a host leaves stdin open.
  const chunks = [];
  let size = 0;
  let timedOut = false;
  const stdinDeadline = setTimeout(() => { timedOut = true; process.stdin.destroy(); }, 1000);
  try {
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 1024 * 1024) throw new Error('Hook input too large');
      chunks.push(chunk);
    }
  } finally {
    clearTimeout(stdinDeadline);
  }
  if (timedOut) throw new Error('Hook input timed out');
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Malformed hook payload');
  const toolName = input.toolCall?.name ?? input.toolCall?.toolName ?? input.toolCall?.function?.name;
  const conversationId = typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  const workspacePaths = Array.isArray(input.workspacePaths) ? input.workspacePaths.filter(p => typeof p === 'string') : [];
  const rawArgs = input.toolCall?.input ?? input.toolCall?.args ?? input.toolCall?.arguments ?? input.toolCall?.params ??
    input.toolCall?.function?.arguments ?? {};
  let hostToolArgs = rawArgs;
  if (typeof rawArgs === 'string') {
    try { hostToolArgs = JSON.parse(rawArgs) || {}; }
    catch { hostToolArgs = {}; }
  }
  let nextDecision = allow;
  // The matcher also handles hosts that omit the tool name from the payload.
  if (!toolName || writeTools.has(toolName) || toolName === 'run_command') {
    nextDecision = mutationDecision(toolName || 'write_file', hostToolArgs, conversationId, input.cwd, workspacePaths);
  }
  if (nextDecision === allow && (!toolName || guardedTools.has(toolName))) {
    const swarmKill = toolName === 'swarm' && String(hostToolArgs?.action || '').toLowerCase() === 'kill';
    const online = await daemonPolicy({ conversationId, workspacePaths, workspace: workspacePaths[0] || input.cwd, cwd: input.cwd, hostToolName: toolName, hostToolArgs });
    // Offline daemon: member liveness cannot be verified, so a swarm kill is never blocked by the alive guard.
    const policy = online ?? (swarmKill ? { dispatchEnabled: true, swarmKillAllowed: true } :
      await offlinePolicy(conversationId, [...workspacePaths, input.cwd].filter(Boolean), toolName, hostToolArgs).catch(() => false));
    const enabled = typeof policy === 'object' ? policy.dispatchEnabled : policy;
    const managed = process.env.AGENT_TOWER_MANAGED_AGY_ACP === '1' && policy && !policy.curationTicketRequired;
    if (!managed && policy?.hostToolAllowed === false) nextDecision = { decision: 'deny', reason: policy.hostToolReason };
    else if (!managed && !enabled && !policy?.nativePassthrough && !policy?.builtinSubagentAllowed && !policy?.curationTicketAllowed && !policy?.swarmKillAllowed) nextDecision = deny;
  }
  decision = nextDecision;
} catch {
  decision = unreadable;
}
process.stdout.write(JSON.stringify(decision) + '\n');
