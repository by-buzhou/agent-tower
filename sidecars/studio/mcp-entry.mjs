/**
 * @fileoverview AgentTower v0.2.0 — MCP Stdio JSON-RPC 2.0 服务入口 (`mcp-entry.mjs`)。
 *
 * 核心特性：
 * 1. 纯净 stdout 协议层防护：启动首行即将 `console.log/info/debug/warn` 重定向至 `stderr`，
 *    并静默过滤 Node 24 实验特性提示，确保 `stdout` 100% 仅输出合法 JSON-RPC 2.0 协议帧；
 * 2. 双模帧自动探测与兼容：无缝支持换行分隔 JSON（NDJSON）与 LSP `Content-Length` 头帧格式；
 * 3. 完整注册 **17 个** 跨平台多 Agent 编排、线程操控、代码终审、Git Worktree 闭环与
 *    开放平台扩展中心（`manage_providers`）MCP 工具，底层统一委托给单实例常驻 `Core Daemon`。
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// 0. Stdout 纯净度硬隔离（必须在加载任何业务模块前执行）
// ---------------------------------------------------------------------------
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
const writeStderrLine = (...args) => {
  try {
    const text = args
      .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
      .join(' ');
    process.stderr.write(`[agent-tower-mcp] ${text}\n`);
  } catch {
    // 忽略 stderr 写入异常
  }
};
console.log = writeStderrLine;
console.info = writeStderrLine;
console.debug = writeStderrLine;
console.warn = writeStderrLine;

const origEmitWarning = process.emitWarning;
if (typeof origEmitWarning === 'function') {
  process.emitWarning = function filteredWarning(warning, ...rest) {
    const msg = typeof warning === 'string' ? warning : String(warning?.message || '');
    if (/SQLite is an experimental feature/i.test(msg)) return;
    return origEmitWarning.call(this, warning, ...rest);
  };
}

const STUDIO_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = dirname(dirname(STUDIO_DIR));
const PLUGIN_MANIFEST_PATH = join(PLUGIN_ROOT, 'plugin.json');
export const SIDECAR_PILL_MARKDOWN = '[AgentTower](sidecar://agent-tower/studio/)';

const SUPPORTED_MCP_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_MCP_VERSION = '2025-03-26';

let daemonClientModPromise = null;
function getDaemonClientModule() {
  if (!daemonClientModPromise) {
    daemonClientModPromise = import('../../core/daemon-client.mjs');
  }
  return daemonClientModPromise;
}

export function readPluginVersion() {
  try {
    if (existsSync(PLUGIN_MANIFEST_PATH)) {
      const parsed = JSON.parse(readFileSync(PLUGIN_MANIFEST_PATH, 'utf8'));
      if (typeof parsed?.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch {}
  return '0.0.0';
}

// ---------------------------------------------------------------------------
// 1. 核心编排与扩展中心 MCP 工具 Schema
// ---------------------------------------------------------------------------

const SPEC_SELECTION_PROPERTIES = {
  specIds: { type: 'array', items: { type: 'string' }, description: '规范 ID 或 kind/id。' },
  targetPaths: { type: 'array', items: { type: 'string' }, description: '仓库内目标路径，匹配规范范围。' },
  planPath: { type: 'string', description: '.agent-tower/plans/*.md，正文按会话去重。' },
  readPaths: { type: 'array', items: { type: 'string' }, description: '只读参考路径。' },
};

const SESSION_REPORT_PROPERTIES = {
  inheritHostMcp: { type: "boolean", description: "继承宿主 MCP，默认关。" },
  continueSession: { type: 'boolean', default: false, description: '返工续接上一单传 true。' },
  includeReport: {
    type: 'boolean',
    default: true,
    description: '结算附 finalReport（军师 6,000 / 执行 4,000 / 批量合计 12,000 字），超长用 itemId + nextTextOffset 经 thread_read 续读。',
  },
};

const EXECUTION_INTENT_DESCRIPTION = 'relay 模式下本轮执行意图：省略时默认可写 write，仅显式传 read 才启用只读约束。';
// Non-canonical copies drop descriptions: field semantics are documented once on delegate_task.
const bare = props => Object.fromEntries(Object.entries(props).map(([key, { description, ...fields }]) => [key, fields]));
const BARE_SPEC_SELECTION = bare(SPEC_SELECTION_PROPERTIES);
const BARE_SESSION_REPORT = bare(SESSION_REPORT_PROPERTIES);

const DELEGATE_TASK_PROPERTIES = {
  ...SPEC_SELECTION_PROPERTIES,
  ...SESSION_REPORT_PROPERTIES,
  task: { type: 'string', description: '任务指令，含背景、范围与验收标准。' },
  title: { type: 'string' },
  cwd: { type: 'string', description: '项目根目录绝对路径。' },
  conversationId: { type: 'string', description: '当前 <user_information> 的 Conversation ID。' },
  createNewThread: { type: 'boolean', description: '强制新建，默认复用空闲成员。' },
  presetKey: {
    type: 'string',
    description:
      '选当前启用成员，全成员同权。按用户点名 → ★ 首选（单兵默认选 ★；多路并派主力轨必含 ★，其余并发轨再按专长/空闲复用补位）选人，多路拆单严禁绕开已标 ★ 的宿主原生成员。与 provider/model/effort/permissionMode/interactionMode/target 互斥。',
  },
  role: {
    type: 'string',
    enum: ['implementation', 'research', 'review', 'design', 'test', 'general', 'curator'],
  },
  provider: { type: 'string' },
  model: { type: 'string', description: '"__default__" 跟随客户端。' },
  effort: { type: 'string', description: '"inherit" 跟随客户端。' },
  permissionMode: { type: 'string', description: '原生权限，禁跨引擎提权。' },
  interactionMode: {
    type: 'string',
    enum: ['default', 'plan', 'inherit'],
    description: '与 presetKey 并传报 PRESET_TARGET_CONFLICT。',
  },
  isolation: { type: 'string', enum: ['shared', 'worktree'], description: '外部多轨并行改代码用 worktree。' },
  mode: { type: 'string', enum: ['async', 'wait'], description: 'async 回 taskId，wait 等结算。' },
  executionIntent: { type: 'string', enum: ['read', 'write'], description: EXECUTION_INTENT_DESCRIPTION },
  allowDisabledPreset: { type: 'boolean', description: '本轮临时点名已停用成员。' },
  target: {
    type: 'object',
    properties: {
      provider: { type: 'string' },
      driverKind: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      options: { type: 'object' },
    },
  },
  timeoutMs: { type: 'number', description: 'wait 超时毫秒，超时用 task_status。' },
  ephemeral: { type: 'boolean' },
  parentThreadId: { type: 'string' },
  clientRequestId: { type: 'string' },
};

// Batch items reuse the delegate_task schema without repeating its descriptions.
const BATCH_TASK_PROPERTIES = bare(DELEGATE_TASK_PROPERTIES);
BATCH_TASK_PROPERTIES.taskSuffix = { type: 'string', description: '追加到 task 或 sharedTask 的补充指令。' };

export const MCP_TOOLS = Object.freeze([
  {
    name: 'spec_curation',
    description: '仅用户明确要求维护项目规范时调用：begin 取只读准则，submit 送 Studio 预检待用户确认。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['begin', 'submit'] },
        cwd: { type: 'string' },
        conversationId: { type: 'string' },
        sessionId: { type: 'string' },
        note: { type: 'string' },
        status: { type: 'string', enum: ['propose', 'no_change'] },
        summary: { type: 'string' },
        reason: { type: 'string' },
        changes: { type: 'array', items: { type: 'object' } },
        rawText: { type: 'string' },
      },
      required: ['action', 'cwd'],
      additionalProperties: false,
    },
  },
  {
    name: 'orchestrator_capabilities',
    description: '查阵容与引擎摘要，scope="full" 看完整目录。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '附带该项目只读规范摘要。' },
        conversationId: { type: 'string' },
        scope: { type: 'string', enum: ['roster', 'full'], default: 'roster' },
        search: { type: 'string' },
        refresh: { type: 'boolean', description: '强制重新探测本机引擎目录（不启动 agy acp）。' },
      },
    },
  },
  {
    name: 'delegate_task',
    description:
      '派发单个子 Agent 任务。Antigravity 按预设返回 swarm / invoke_subagent 的 hostActions 供宿主派遣，严禁调用 agentapi new-conversation。',
    inputSchema: {
      type: 'object',
      properties: DELEGATE_TASK_PROPERTIES,
      required: ['task'],
    },
  },
  {
    name: 'delegate_parallel_batch',
    description:
      '并行派发，子项沿用 delegate_task 字段与选人规则。军师会审请保持用户原话同题派发，用 sharedTask 原样传入。混合批次直接启动外部任务，原生派遣卡见 hostActions。',
    inputSchema: {
      type: 'object',
      properties: {
        allowLargeBatch: { type: 'boolean', default: false, description: '允许单批超过 6 项。' },
        cwd: { type: 'string' },
        conversationId: { type: 'string' },
        planPath: BARE_SPEC_SELECTION.planPath,
        readPaths: BARE_SPEC_SELECTION.readPaths,
        continueSession: BARE_SESSION_REPORT.continueSession,
        includeReport: BARE_SESSION_REPORT.includeReport,
        mode: { type: 'string', enum: ['async', 'wait_all', 'wait'], description: 'wait_all 等整批结算。' },
        timeoutMs: { type: 'number' },
        parentThreadId: { type: 'string' },
        sharedTask: { type: 'string', description: '子项省略 task 时继承的正文。' },
        tasks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: BATCH_TASK_PROPERTIES,
          },
        },
      },
      required: ['tasks'],
    },
  },
  {
    name: 'task_status',
    description: '查子任务或原生 handoffId 状态、nativePulse 脉搏、用量与总结。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        threadId: { type: 'string' },
        wait: { type: 'boolean', description: '运行中则阻塞至结算。' },
        timeoutMs: { type: 'number' },
        includeReport: BARE_SESSION_REPORT.includeReport,
      },
      required: ['taskId'],
    },
  },
  {
    name: 'task_cancel',
    description: '中断子任务及进程树，超时升级强杀。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        threadId: { type: 'string' },
        force: { type: 'boolean', description: '立即强杀进程树。' },
        expectedRunId: { type: 'string', description: '只中断该回合，已换回合报 stale_run。' },
        reason: { type: 'string' },
        clientRequestId: { type: 'string' },
        userRequested: { type: 'boolean' },
      },
    },
  },
  {
    name: 'thread_launch',
    description: '创建顶层独立线程，可绑 Worktree。',
    inputSchema: {
      type: 'object',
      properties: {
        ...BARE_SPEC_SELECTION,
        title: { type: 'string' },
        message: { type: 'string' },
        cwd: { type: 'string' },
        conversationId: { type: 'string' },
        presetKey: { type: 'string' },
        role: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        permissionMode: { type: 'string' },
        interactionMode: { type: 'string', enum: ['default', 'plan'] },
        isolation: { type: 'string', enum: ['shared', 'worktree'] },
        workspaceStrategy: { type: 'object', description: '{ type: "root"|"existing_worktree"|"worktree", worktreePath?, baseRef?, branch? }' },
        mode: { type: 'string', enum: ['async', 'wait'] },
        ephemeral: { type: 'boolean', description: 'true 不在外部客户端留存历史。' },
      },
      required: ['title'],
    },
  },
  {
    name: 'thread_list',
    description: '列出或检索主/子线程。',
    inputSchema: {
      type: 'object',
      properties: {
        statuses: { type: 'array', items: { type: 'string' } },
        status: { type: 'string' },
        conversationId: { type: 'string', description: '仅列当前对话看板线程。' },
        workspace: { type: 'string' },
        includeSubagents: { type: 'boolean' },
        query: { type: 'string' },
        limit: { type: 'number', description: '默认 50。' },
        cursor: { type: 'number' },
      },
    },
  },
  {
    name: 'thread_read',
    description: '分页读线程：messages 仅结论，activity 含推理、命令与 Diff。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        view: { type: 'string', enum: ['messages', 'activity', 'full'] },
        afterPosition: { type: 'number', description: '增量正序起始序号。' },
        limit: { type: 'number', description: '默认最近 20 条。' },
        maxCharsPerItem: { type: 'number', description: '默认 8000。' },
        itemId: { type: 'string', description: '切片读单条超长条目。' },
        textOffset: { type: 'number', description: '配合 itemId 的字符偏移。' },
      },
      required: ['threadId'],
    },
  },
  {
    name: 'thread_send',
    description: '向子线程续发指令，运行中可 Steer、排队或重启。',
    inputSchema: {
      type: 'object',
      properties: {
        ...BARE_SPEC_SELECTION,
        threadId: { type: 'string' },
        presetKey: { type: 'string' },
        message: { type: 'string' },
        mode: {
          type: 'string',
          enum: ['auto', 'steer', 'queue', 'restart'],
          description: 'auto 空闲续聊、运行中优先 Steer 否则入队；restart 中断重跑。',
        },
        wait: { type: 'boolean', description: '同步等待本轮回复。' },
        timeoutMs: { type: 'number' },
        freshContext: { type: 'boolean', description: '开干净新会话，默认保留记忆。' },
        provider: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        executionIntent: { type: 'string', enum: ['read', 'write'], description: EXECUTION_INTENT_DESCRIPTION },
        allowDisabledPreset: { type: 'boolean' },
        userRequested: { type: 'boolean' },
      },
      required: ['threadId', 'message'],
    },
  },
  {
    name: 'thread_queue',
    description: '管理线程排队消息，promote_to_steer 插队。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        action: { type: 'string', enum: ['list', 'read', 'enqueue', 'edit', 'cancel', 'reorder', 'promote_to_steer', 'clear'] },
        queueId: { type: 'string' },
        queuedRunId: { type: 'string' },
        text: { type: 'string' },
        beforeRunId: { type: 'string', description: '插到该项前，空则末尾。' },
        position: { type: 'number' },
      },
      required: ['threadId', 'action'],
    },
  },
  {
    name: 'thread_configure',
    description: '改线程引擎、模型、档位或权限，省略保持原值。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        title: { type: 'string' },
        presetKey: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        permissionMode: { type: 'string' },
        interactionMode: { type: 'string', enum: ['default', 'plan'] },
      },
      required: ['threadId'],
    },
  },
  {
    name: 'review_code',
    description:
      '默认审查、修复并自测，无缺陷报 PASS。只读仅诊断。relay 禁止外审，complex 依审核阶段开关与阵容执行。',
    inputSchema: {
      type: 'object',
      properties: {
        ...BARE_SPEC_SELECTION,
        cwd: { type: 'string', description: '被审 Git 仓库或 Worktree 绝对路径。' },
        conversationId: { type: 'string' },
        threadId: { type: 'string' },
        worktreeId: { type: 'string' },
        reviewMode: {
          type: 'string', enum: ['review_and_fix', 'read_only', 'ephemeral', 'persistent'], default: 'review_and_fix',
          description: 'ephemeral 为单次无痕。',
        },
        readOnly: { type: 'boolean', default: false, description: '强制只读沙盒，仅 Codex 支持。' },
        presetKey: { type: 'string', description: '已启用评审成员，缺省取 ★。' },
        degradeToHostSelfReview: { type: 'boolean', description: '评审组为空时降级主会话自审。' },
        allowModeOverride: { type: 'boolean' },
        allowDisabledPreset: { type: 'boolean' },
        provider: { type: 'string' },
        permissionMode: { type: 'string', description: 'read-only 强制只读。' },
        ephemeral: { type: 'boolean', default: false },
        scope: { type: 'string', enum: ['uncommitted', 'branch', 'commit'] },
        baseBranch: { type: 'string' },
        commitSha: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        prompt: { type: 'string' },
        mode: { type: 'string', enum: ['async', 'wait'], default: 'async', description: 'async 回 taskId 经 task_status 查结算。' },
        timeoutMs: { type: 'number' },
        ...BARE_SESSION_REPORT,
      },
    },
  },
  {
    name: 'worktree_diff',
    description: '查变更文件、增删行数、规范触碰与越界路径。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        worktreeId: { type: 'string' },
        worktreePath: { type: 'string' },
        cwd: { type: 'string', description: '主仓库路径（listOnly 过滤）。' },
        filePath: { type: 'string', description: '仅看该相对路径单文件 Diff。' },
        includePatch: { type: 'boolean', default: false, description: 'true 或传 filePath 时附 Unified Diff。' },
        expectedTargetPaths: { type: 'array', items: { type: 'string' }, description: '越界检测路径，缺省用线程声明。' },
        listOnly: { type: 'boolean' },
      },
    },
  },
  {
    name: 'worktree_integrate',
    description: '预检冲突后把 Worktree 改动合入主工作区。',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string' },
        worktreeId: { type: 'string' },
        worktreePath: { type: 'string' },
        cwd: { type: 'string' },
        strategy: {
          type: 'string',
          enum: ['apply_unstaged', 'squash_merge', 'merge_noff', 'cherry_pick', 'cleanup_only'],
          description: '默认 apply_unstaged 不切分支应用补丁。',
        },
        targetBranch: { type: 'string' },
        commitMessage: { type: 'string' },
        cleanupAfter: { type: 'boolean', description: '合入后清理 Worktree，默认 false。' },
        forceCleanup: { type: 'boolean', description: 'cleanup_only 时强删含未合入改动的 Worktree。' },
      },
    },
  },
  {
    name: 'studio_status',
    description: '查守护进程健康、编排模式、阵容与 studioUrl。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        workspace: { type: 'string' },
      },
    },
  },
  {
    name: 'manage_providers',
    description: '扩展平台：list_templates 列模板，probe 拉模型，save 保存启用，remove 移除。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list_templates', 'probe', 'save', 'remove'] },
        id: { type: 'string' },
        name: { type: 'string' },
        protocol: { type: 'string', enum: ['acp', 'cli', 'zcode'], description: 'cli 走参数模板，其余走 stdio 协议。' },
        envPolicy: { type: 'string', enum: ['minimal', 'inherit'], description: 'minimal 仅透传基础环境与本平台密钥。' },
        command: { type: 'string' },
        args: { type: 'array', items: { type: 'string' } },
        argsTemplate: { type: 'array', items: { type: 'string' }, description: 'CLI 参数模板，占位符 {{model}} {{effort}} {{prompt}} {{cwd}}。' },
        env: { type: 'object', description: '自定义环境变量，仅回显脱敏键名。' },
        cwd: { type: 'string' },
        models: { type: 'array', items: { type: 'object' } },
        defaultModel: { type: 'string' },
        enabled: { type: 'boolean' },
        timeoutMs: { type: 'number', description: 'probe 超时，默认 6000。' },
        config: { type: 'object' },
      },
      required: ['action'],
    },
  },
]);

// ---------------------------------------------------------------------------
// 2. 工具调用路由分发（MCP Tool -> Core Daemon RPC）
// ---------------------------------------------------------------------------

function withHostContext(rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { ...rawArgs } : {};
  const hostAppData = process.env.ANTIGRAVITY_APP_DATA_DIR || '';
  const hostAgentApiExe = process.env.ANTIGRAVITY_AGENTAPI_EXE || '';
  const hostProjectId = process.env.ANTIGRAVITY_PROJECT_ID || '';

  // 注意：不可用 process.env.ANTIGRAVITY_CONVERSATION_ID 去覆盖未传 conversationId 的 MCP 调用，
  // 否则全局复用进程会把新窗口调用误绑到首个启动对话上；由 orchestrator.mjs 自动溯源或接收显式 conversationId。
  if (args.conversationId && !args.parentConversationId) {
    args.parentConversationId = args.conversationId;
  }
  if (hostAppData && !args.appDataDir) {
    args.appDataDir = hostAppData;
  }
  if (hostAgentApiExe && !args.agentApiExe) {
    args.agentApiExe = hostAgentApiExe;
  }
  if (hostProjectId && !args.projectId) {
    args.projectId = hostProjectId;
  }
  return args;
}

// High-frequency action tools only need the mode gate, not the whole roster (that stays on capabilities / studio_status).
const SLIM_ACTIVE_MODE_TOOLS = new Set(['delegate_task', 'delegate_parallel_batch', 'task_status', 'thread_send',
  'thread_read', 'thread_launch', 'review_code']);

function slimActiveMode(activeMode) {
  if (!activeMode || typeof activeMode !== 'object') return activeMode;
  const { orchestrationMode, dispatchEnabled, policyRevision, rosterRevision, stages, queueFrozen } = activeMode;
  return { orchestrationMode, dispatchEnabled, policyRevision, rosterRevision, stages, ...(queueFrozen ? { queueFrozen } : {}) };
}

// A native dispatch card already carries tool + args; the host-facing prompt must not repeat the whole brief again.
function slimHostAction(action) {
  if (!action || typeof action !== 'object' || !action.handoffId || !action.tool) return action;
  const prefix = action.role === 'curator' ? `[AgentTower Curation Ticket #${action.handoffId}]\n` : '';
  return { ...action, hostPrompt: `${prefix}请执行宿主原生派遣票据 #${action.handoffId}：按 args 调用 ${action.tool}。严禁调用 agentapi new-conversation 或 agy acp。` };
}

function slimDispatchResult(result, { keepCards = true } = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const out = { ...result };
  if ('activeMode' in out) out.activeMode = slimActiveMode(out.activeMode);
  if (out.code === 'HOST_DISPATCH_REQUIRED' || Array.isArray(out.hostActions)) {
    const cards = (out.hostActions || []).map(slimHostAction);
    if (out.hostAction && cards.some(card => card?.handoffId === out.hostAction.handoffId)) delete out.hostAction;
    else if (out.hostAction) out.hostAction = slimHostAction(out.hostAction);
    if (keepCards) out.hostActions = cards;
    else delete out.hostActions;
  }
  return out;
}

// Each model lists its option descriptors at the top level and again under capabilities; MCP only needs one copy.
function dropNestedOptionDescriptors(value) {
  if (Array.isArray(value)) return value.map(dropNestedOptionDescriptors);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) out[key] = dropNestedOptionDescriptors(child);
  if (out.optionDescriptors && out.capabilities && typeof out.capabilities === 'object' && 'optionDescriptors' in out.capabilities) {
    const { optionDescriptors, ...restCaps } = out.capabilities;
    if (Object.keys(restCaps).length) out.capabilities = restCaps;
    else delete out.capabilities;
  }
  return out;
}

function capabilitiesRoster(payload) {
  const { version, studioUrl, projectConfig, activeMode, presets = {}, providers = [],
    customProviders = [], projectSpecs = [] } = payload;
  const { modeProfiles, ...rosterMode } = activeMode ?? {};
  const enabledKeys = new Set(Object.values(rosterMode.groups ?? {}).flatMap(group => group.enabledKeys ?? []));
  const enabledPresets = Object.fromEntries(Object.entries(presets).filter(([key]) => enabledKeys.has(key)));
  const providersSummary = providers.map(provider => ({
    id: provider.id,
    displayName: provider.displayName || provider.id,
    available: provider.available ?? (provider.installed === true && provider.enabled !== false),
    defaultModel: provider.defaultModel || provider.configDefaultModel || provider.models?.find(model => model.isDefault)?.id || null,
    modelCount: provider.models?.length ?? 0,
  }));
  return { version, studioUrl, projectConfig, activeMode: activeMode ? rosterMode : activeMode,
    presets: enabledPresets, providersSummary, customProvidersCount: customProviders.length, projectSpecs };
}

// thread_read keeps only the newest run summaries and queue previews (Studio readThread stays full).
const slimRecentRuns = runs => runs.slice(-5).map(run => ({ id: run.id, status: run.status, inputIntent: run.inputIntent || '',
  createdAt: run.createdAt ?? null, startedAt: run.startedAt ?? null, completedAt: run.completedAt ?? null,
  durationMs: run.durationMs ?? null, stopReason: run.stopReason || '' }));

function slimQueueEntry(entry) {
  if (!entry || typeof entry !== 'object' || 'preview' in entry) return entry;
  const text = String(entry.text ?? entry.message ?? '');
  return { id: entry.id, queuePosition: entry.queuePosition ?? null, createdAt: entry.createdAt ?? null,
    preview: text.length > 160 ? text.slice(0, 160) + '…' : text, chars: text.length };
}

export function slimMcpPayload(toolName, payload, { scope, search, includePatch = true } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  if (toolName === 'orchestrator_capabilities') {
    return scope === 'roster' && !String(search ?? '').trim() ? capabilitiesRoster(payload) : dropNestedOptionDescriptors(payload);
  }
  if (toolName === 'studio_status') {
    const { memberPool, modeProfiles, ...out } = payload;
    if (out.conversationPolicy && typeof out.conversationPolicy === 'object') {
      const { activeMode, ...policy } = out.conversationPolicy;
      out.conversationPolicy = policy;
    }
    return out;
  }
  if (toolName === 'worktree_diff') {
    const out = { ...payload };
    if (!includePatch) delete out.diff;
    if (Array.isArray(out.files)) out.files = out.files.map(({ diff, ...file }) => file);
    return out;
  }
  if (!SLIM_ACTIVE_MODE_TOOLS.has(toolName)) return payload;
  const out = slimDispatchResult(payload);
  if (Array.isArray(out.tasks)) out.tasks = out.tasks.map(task => slimDispatchResult(task, { keepCards: false }));
  if (toolName === 'thread_read') {
    delete out.memberPool;
    delete out.modeProfiles;
    if (Array.isArray(out.recentRuns)) out.recentRuns = slimRecentRuns(out.recentRuns);
    if (Array.isArray(out.queue)) out.queue = out.queue.map(slimQueueEntry);
    if (out.thread && typeof out.thread === 'object') {
      const { queue, currentRun, ...thread } = out.thread;
      out.thread = { ...thread, ...(Array.isArray(queue) ? { queueCount: queue.length } : {}) };
      if (currentRun && typeof currentRun === 'object') {
        const { prompt, timings, ...run } = currentRun;
        out.thread.currentRun = prompt === undefined ? run : { ...run, promptChars: String(prompt).length };
      } else if (currentRun !== undefined) out.thread.currentRun = currentRun;
    }
  }
  return out;
}

export function formatToolSuccess(payload, toolName = '', options) {
  return {
    content: [
      {
        type: 'text',
        text: typeof payload === 'string' ? payload : JSON.stringify(slimMcpPayload(toolName, payload, options)),
      },
    ],
  };
}

/** MCP thread_read default: newest 20 conversation messages, oldest-first; explicit cursors and itemId reads untouched. */
export function threadReadArgs(args = {}) {
  if (args.itemId) return args;
  const next = { ...args };
  if (next.view === undefined) next.view = 'messages';
  if (next.limit === undefined) next.limit = 20;
  if (next.maxCharsPerItem === undefined) next.maxCharsPerItem = 8000;
  if (next.afterPosition === undefined && next.afterOrdinal === undefined && next.tail === undefined) next.tail = true;
  return next;
}

function formatMcpToolError(message) {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `Error: ${message}`,
      },
    ],
  };
}

const CHILD_RECURSIVE_BLOCKED_TOOLS = new Set([
  'delegate_task',
  'delegate_parallel_batch',
  'thread_launch',
  'thread_send',
  'review_code',
]);

export async function executeMcpToolCall(toolName, rawArgs = {}) {
  const dispatchesQueue = toolName === 'thread_queue' && ['enqueue', 'promote_to_steer'].includes(String(rawArgs?.action || '').trim().toLowerCase());
  if (process.env.AGENT_TOWER_CHILD_PROCESS === '1' && (CHILD_RECURSIVE_BLOCKED_TOOLS.has(toolName) || dispatchesQueue)) {
    return formatMcpToolError(`CHILD_RECURSIVE_DISPATCH_FORBIDDEN: 外部子进程禁止递归调用编排派发工具 (${toolName})`);
  }
  const client = await getDaemonClientModule();
  const { ensureDaemon } = client;
  const daemonRpc = (method, params) => client.daemonRpc(method, { ...params, _agentTowerSurface: 'mcp' });
  const args = withHostContext(rawArgs);
  const formatMcpToolSuccess = (payload, options) => formatToolSuccess(payload, toolName, options);

  switch (toolName) {
    case 'spec_curation': {
      if (!['begin', 'submit'].includes(args.action) || typeof args.cwd !== 'string' || !args.cwd.trim()) {
        return formatMcpToolError('spec_curation 需要 begin 或 submit 及项目 cwd');
      }
      const { port, token } = await ensureDaemon();
      const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json', 'X-Daemon-Token': token, 'X-Agent-Tower-Surface': 'mcp' },
        body: JSON.stringify({ method: 'specCuration', params: args }),
      });
      const payload = await response.json();
      if (!response.ok || !payload.ok) {
        return formatMcpToolError([payload.code, payload.error || `HTTP ${response.status}`].filter(Boolean).join(': '));
      }
      return formatMcpToolSuccess(payload.result);
    }
    case 'orchestrator_capabilities': {
      const res = await daemonRpc('getCapabilities', args);
      return formatMcpToolSuccess(res, { scope: args.scope ?? 'roster', search: args.search });
    }

    case 'delegate_task': {
      const res = await daemonRpc('delegateTask', args);
      if (res?.bypassed) return formatMcpToolSuccess(res);
      return formatMcpToolSuccess({
        ...(res && typeof res === 'object' ? res : { result: res }),
        sidecarPill: SIDECAR_PILL_MARKDOWN,
      });
    }

    case 'delegate_parallel_batch': {
      // Keep sharedTask and taskSuffix intact for the backend to assemble each task.
      const topConv = args.conversationId || args.parentConversationId || '';
      const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
      const tasks = rawTasks.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        const t = { ...item };
        if (topConv && !t.conversationId) t.conversationId = topConv;
        if (topConv && !t.parentConversationId) {
          t.parentConversationId = topConv;
        }
        return t;
      });
      const normalizedMode = args.mode === 'wait' ? 'wait_all' : args.mode;
      const res = await daemonRpc('delegateParallelBatch', {
        ...args,
        ...(normalizedMode ? { mode: normalizedMode } : {}),
        tasks,
      });
      if (res?.bypassed) return formatMcpToolSuccess(res);
      return formatMcpToolSuccess({
        ...(res && typeof res === 'object' ? res : { result: res }),
        sidecarPill: SIDECAR_PILL_MARKDOWN,
      });
    }

    case 'task_status': {
      const res = await daemonRpc('getTaskStatus', args);
      return formatMcpToolSuccess(res);
    }

    case 'task_cancel': {
      const res = await daemonRpc('cancelTask', args);
      return formatMcpToolSuccess(res);
    }

    case 'thread_launch': {
      if (args.workspace && !args.cwd) args.cwd = args.workspace;
      if (args.message && !args.prompt) args.prompt = args.message;
      if (args.prompt && !args.message) args.message = args.prompt;
      const res = await daemonRpc('launchThread', args);
      if (res?.bypassed) return formatMcpToolSuccess(res);
      return formatMcpToolSuccess({
        ...(res && typeof res === 'object' ? res : { result: res }),
        sidecarPill: SIDECAR_PILL_MARKDOWN,
      });
    }

    case 'thread_list': {
      if (args.cwd && !args.workspace) args.workspace = args.cwd;
      const res = await daemonRpc('listThreads', args);
      return formatMcpToolSuccess(res);
    }

    case 'thread_read': {
      const res = await daemonRpc('readThread', threadReadArgs(args));
      return formatMcpToolSuccess(res);
    }

    case 'thread_send': {
      if (!args.message && (args.prompt || args.text)) {
        args.message = args.prompt || args.text;
      }
      const res = await daemonRpc('sendToThread', args);
      return formatMcpToolSuccess(res);
    }

    case 'thread_queue': {
      if (args.queuedRunId && !args.queueId) args.queueId = args.queuedRunId;
      if (args.queueId && !args.queuedRunId) args.queuedRunId = args.queueId;
      if (args.message && !args.text) args.text = args.message;
      const res = await daemonRpc('manageQueue', args);
      return formatMcpToolSuccess(res);
    }

    case 'thread_configure': {
      const res = await daemonRpc('configureThread', args);
      return formatMcpToolSuccess(res);
    }

    case 'review_code': {
      if (args.workspace && !args.cwd) args.cwd = args.workspace;
      const reviewArgs = (args.mode === undefined && args.wait === undefined)
        ? { ...args, mode: 'async' }
        : args;
      const res = await daemonRpc('runCodeReview', reviewArgs);
      if (res?.bypassed) return formatMcpToolSuccess(res);
      return formatMcpToolSuccess({
        ...(res && typeof res === 'object' ? res : { result: res }),
        sidecarPill: SIDECAR_PILL_MARKDOWN,
      });
    }

    case 'worktree_diff': {
      if (args.listOnly) {
        const listRes = await daemonRpc('listWorktrees', { ...args, includeHistory: false });
        return formatMcpToolSuccess({ worktrees: listRes.worktrees });
      }
      const includePatch = args.includePatch === true || Boolean(args.filePath);
      const res = await daemonRpc('getWorktreeDiff', { ...args, includePatch });
      return formatMcpToolSuccess(res, { includePatch });
    }

    case 'worktree_integrate': {
      if (args.strategy === 'cleanup_only') {
        const cleanRes = await daemonRpc('cleanupWorktree', {
          ...args,
          force: Boolean(args.forceCleanup ?? args.force),
        });
        return formatMcpToolSuccess(cleanRes);
      }
      const res = await daemonRpc('integrateWorktree', args);
      return formatMcpToolSuccess(res);
    }

    case 'studio_status': {
      const daemon = await ensureDaemon();
      const boot = await daemonRpc('getBootstrap', {
        workspace: args.workspace || args.cwd || '',
        conversationId: args.conversationId || args.parentConversationId || '',
        appDataDir: args.appDataDir || '',
        agentApiExe: args.agentApiExe || '',
        projectId: args.projectId || '',
      });
      const launch = await daemonRpc('studioStatus', {
        conversationId: boot?.rootConversationId || args.conversationId || args.parentConversationId || '',
        workspace: boot?.workspace || args.workspace || args.cwd || '',
      });
      const studioUrl = new URL(launch.launchUrl || launch.studioUrl);
      // Older daemons may return the legacy auth URL even on a successful RPC.
      studioUrl.searchParams.delete('auth');
      const activeRuns = Array.isArray(boot?.activeRuns) ? boot.activeRuns : [];
      const threads = Array.isArray(boot?.threads) ? boot.threads : [];
      const worktrees = Array.isArray(boot?.worktrees) ? boot.worktrees : [];
      const pendingRequests = Array.isArray(boot?.pendingRequests) ? boot.pendingRequests : [];
      const customProviders = Array.isArray(boot?.customProviders) ? boot.customProviders : [];
      return formatMcpToolSuccess({
        ok: true,
        plugin: 'agent-tower',
        version: boot?.version || readPluginVersion(),
        studioUrl: studioUrl.href,
        sidecarPill: SIDECAR_PILL_MARKDOWN,
        customizationLink: '[AgentTower](customization://agent-tower)',
        daemon: {
          host: daemon.host,
          port: daemon.port,
          pid: daemon.pid,
        },
        conversationPolicy: boot?.conversationPolicy,
        activeMode: boot?.activeMode,
        presetRevision: boot?.presetRevision,
        openIncidentsCount: boot?.healthIncidents?.length ?? 0,
        customProvidersCount: customProviders.length,
        stats: boot?.stats || {
          activeRuns: activeRuns.length,
          threads: threads.length,
          worktrees: worktrees.length,
          pendingRequests: pendingRequests.length,
        },
        activeRuns: activeRuns.slice(0, 12).map((r) => ({
          runId: r.id || r.runId,
          threadId: r.threadId,
          title: r.title,
          provider: r.provider,
          model: r.model,
          effort: r.effort,
          status: r.status,
        })),
      });
    }

    case 'manage_providers': {
      const action = String(args.action || '').trim();
      if (action === 'list_templates' || action === 'list') {
        const res = await daemonRpc('listExtensionProviders', {
          cwd: args.cwd || args.workspace || '',
        });
        return formatMcpToolSuccess(res);
      }
      if (action === 'probe') {
        const res = await daemonRpc('probeExtensionProvider', {
          id: args.id,
          protocol: args.protocol,
          envPolicy: args.envPolicy,
          command: args.command,
          args: args.args,
          argsTemplate: args.argsTemplate,
          env: args.env,
          cwd: args.cwd,
          workspace: args.workspace,
          timeoutMs: args.timeoutMs,
          force: args.force,
        });
        return formatMcpToolSuccess(res);
      }
      if (action === 'save') {
        const mergedConfig = {
          ...(args.config && typeof args.config === 'object' ? args.config : {}),
          ...args,
        };
        delete mergedConfig.action;
        delete mergedConfig.config;
        delete mergedConfig.parentConversationId;
        delete mergedConfig.appDataDir;
        delete mergedConfig.agentApiExe;
        delete mergedConfig.projectId;
        if (mergedConfig.enabled === undefined) {
          mergedConfig.enabled = true;
        }
        const res = await daemonRpc('saveExtensionProvider', mergedConfig);
        return formatMcpToolSuccess(res);
      }
      if (action === 'remove') {
        const targetId = String(args.id || args.providerId || '').trim();
        if (!targetId) {
          return formatMcpToolError('manage_providers(action="remove") requires "id"');
        }
        const res = await daemonRpc('removeExtensionProvider', { id: targetId });
        return formatMcpToolSuccess(res);
      }
      return formatMcpToolError(
        `Unsupported manage_providers action "${action}". Expected "list_templates" | "probe" | "save" | "remove".`
      );
    }

    default:
      return formatMcpToolError(`Unknown tool: ${toolName}`);
  }
}

// ---------------------------------------------------------------------------
// 3. JSON-RPC 2.0 协议分发与双帧（Line / Content-Length）流解析器
// ---------------------------------------------------------------------------

export async function handleMcpJsonRpcMessage(msg, serverVersion = readPluginVersion()) {
  if (!msg || typeof msg !== 'object') return null;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  if (!hasId) {
    // JSON-RPC Notification（如 notifications/initialized、notifications/cancelled）无需响应帧
    return null;
  }

  const id = msg.id;
  const method = String(msg.method || '');

  if (method === 'initialize') {
    const requested = String(msg.params?.protocolVersion || '').trim();
    const protocolVersion = SUPPORTED_MCP_VERSIONS.has(requested)
      ? requested
      : DEFAULT_MCP_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'agent-tower',
          version: serverVersion,
        },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: MCP_TOOLS,
      },
    };
  }

  if (method === 'tools/call') {
    const toolName = String(msg.params?.name || '').trim();
    if (!toolName) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Missing required parameter: name' },
      };
    }
    try {
      const result = await executeMcpToolCall(toolName, msg.params?.arguments || {});
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: formatMcpToolError(err?.message || String(err)),
      };
    }
  }

  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: [] } };
  }

  if (method === 'resources/templates/list') {
    return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
  }

  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: [] } };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  };
}

export function startMcpStdioServer() {
  const serverVersion = readPluginVersion();
  let framingMode = 'line';
  let rawBuffer = Buffer.alloc(0);
  let shuttingDown = false;

  // 异步后台预热 Core Daemon（失败不阻塞 initialize 与 tools/list 握手）
  getDaemonClientModule()
    .then((mod) => mod.ensureDaemon?.())
    .catch((err) => {
      writeStderrLine(`daemon background prewarm skipped: ${err?.message || err}`);
    });

  function writeJsonRpcPayload(payload, mode) {
    const serialized = JSON.stringify(payload);
    if (mode === 'lsp') {
      const byteLen = Buffer.byteLength(serialized, 'utf8');
      rawStdoutWrite(`Content-Length: ${byteLen}\r\n\r\n${serialized}`);
    } else {
      rawStdoutWrite(`${serialized}\n`);
    }
  }

  async function dispatchParsedPayload(parsed, mode) {
    try {
      if (Array.isArray(parsed)) {
        const batchResults = (
          await Promise.all(parsed.map((item) => handleMcpJsonRpcMessage(item, serverVersion)))
        ).filter(Boolean);
        if (batchResults.length > 0) {
          writeJsonRpcPayload(batchResults, mode);
        }
        return;
      }
      const single = await handleMcpJsonRpcMessage(parsed, serverVersion);
      if (single) {
        writeJsonRpcPayload(single, mode);
      }
    } catch (err) {
      writeStderrLine(`dispatch error: ${err?.message || err}`);
    }
  }

  function drainInputBuffer() {
    while (rawBuffer.length > 0) {
      const preview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString('utf8');
      if (/^Content-Length:/i.test(preview.trimStart())) {
        framingMode = 'lsp';
        const sepCrlf = rawBuffer.indexOf('\r\n\r\n');
        const sepLf = sepCrlf < 0 ? rawBuffer.indexOf('\n\n') : -1;
        const headerEnd = sepCrlf >= 0 ? sepCrlf : sepLf;
        const sepLen = sepCrlf >= 0 ? 4 : 2;
        if (headerEnd < 0) return;

        const headerStr = rawBuffer.subarray(0, headerEnd).toString('utf8');
        const lenMatch = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) {
          rawBuffer = rawBuffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLen = Number(lenMatch[1]);
        const totalFrameLen = headerEnd + sepLen + contentLen;
        if (rawBuffer.length < totalFrameLen) return;

        const bodyStr = rawBuffer.subarray(headerEnd + sepLen, totalFrameLen).toString('utf8');
        rawBuffer = rawBuffer.subarray(totalFrameLen);
        try {
          void dispatchParsedPayload(JSON.parse(bodyStr), 'lsp');
        } catch (err) {
          writeStderrLine(`invalid LSP JSON frame: ${err?.message || err}`);
        }
        continue;
      }

      const nlIdx = rawBuffer.indexOf(0x0a);
      if (nlIdx < 0) return;
      const lineStr = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
      rawBuffer = rawBuffer.subarray(nlIdx + 1);
      if (!lineStr) continue;
      try {
        void dispatchParsedPayload(JSON.parse(lineStr), framingMode);
      } catch (err) {
        writeStderrLine(`invalid NDJSON line: ${err?.message || err}`);
      }
    }
  }

  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exit(0);
  }

  process.stdin.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    rawBuffer = rawBuffer.length === 0 ? buf : Buffer.concat([rawBuffer, buf]);
    drainInputBuffer();
  });

  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.stdin.resume();
}

const realOrResolved = file => {
  try { return realpathSync.native(file); } catch { return resolve(file); }
};
const invokedPath = process.argv[1] ? realOrResolved(process.argv[1]) : '';
const modulePath = realOrResolved(fileURLToPath(import.meta.url));
if (invokedPath && (process.platform === 'win32'
  ? invokedPath.toLowerCase() === modulePath.toLowerCase()
  : invokedPath === modulePath)) {
  startMcpStdioServer();
}
