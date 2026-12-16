import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { BUILTIN_EXTENSION_TEMPLATES, inferProviderFromModel, isAllowedAgySubagentModel,
  normalizeProviderId, resolveRoleTarget, splitAgyModelVariant } from "../../core/catalog.mjs";
import { buildAgyPinnedModelId, createEngineManager } from "../../core/engines/index.mjs";
import { buildClaudeArgs, resolveClaudePermissionMode, runClaudeTurn } from "../../core/engines/claude-code.mjs";
import { resolveCodexSandboxAndApproval, runCodexReview, runCodexTurn } from "../../core/engines/codex-driver.mjs";
import { resolveKimiAcpMode, runKimiTurn } from "../../core/engines/kimi-acp.mjs";
import { resolveAgyModeAndFlags, runAgyTurn } from "../../core/engines/agy-acp.mjs";
import { mapGenericModeFromPermission, normalizeGenericPermission, runGenericAcpTurn } from "../../core/engines/generic-acp.mjs";
import { buildCleanChildEnv, classifyEngineError, isMissingSessionError, safeCatalogText, safeEngineError } from "../../core/engines/proc-utils.mjs";
import { within } from "../helpers/process.mjs";
import { withProjectSandbox } from "../helpers/sandbox.mjs";
import { runZCodeTurn } from "../../core/engines/zcode-driver.mjs";
import { classifyAcpError } from "../../core/engines/acp-protocol.mjs";
import { resolveNodeBinary, writeFakeRpcScript } from "../helpers/fake-rpc.mjs";

const readFrames = file => fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
async function complete(handle) {
  try {
    const result = await within(handle.result, 7000, "turn result");
    await within(handle.closed, 5000, "engine exit");
    return result;
  } catch (err) { await handle.forceKill?.(); throw err; }
}
function wire(dir, name, body, setup = "") {
  const log = path.join(dir, name + ".jsonl");
  const file = writeFakeRpcScript(dir, name, "record(frame);\n" + body, `
    const record = row => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(row) + "\\n");
    record({ cwd: process.cwd(), args, pid: process.pid });
    ${setup}
  `);
  return { file, frames: () => readFrames(log), resolveBinary: resolveNodeBinary(file) };
}
test("AGY routing is Gemini/Orchestrator-only; preset model is authoritative", () => {
  for (const alias of ["claude", "claude-code", "claude_code", "claudeagent", "claude-agent", "anthropic"]) {
    assert.equal(normalizeProviderId(alias), "claude-code");
  }
  for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "gpt-oss-120b-medium"]) {
    assert.equal(isAllowedAgySubagentModel(model), false);
    assert.throws(() => resolveRoleTarget({ target: { provider: "agy", model } }), { code: "UNSUPPORTED_AGY_MODEL" });
    assert.throws(() => createEngineManager().runTurn({ provider: "agy", model }), { code: "UNSUPPORTED_AGY_MODEL" });
  }
  assert.equal(inferProviderFromModel("gpt-oss-120b-medium", [{ id: "codex", models: ["gpt-oss-120b-medium"] }]), "");
  for (const model of ["gpt-oss-120b-medium", "unknown-model"])
    assert.throws(() => resolveRoleTarget({ target: { model } }), { code: "PROVIDER_REQUIRED" });
  assert.equal(inferProviderFromModel("claude-haiku-5-5"), "claude-code");
  assert.equal(inferProviderFromModel("Orchestrator (Neon)"), "antigravity");
  assert.equal(splitAgyModelVariant("Orchestrator (Neon)").model, "gemini-pro-orchestrator-neon");
  assert.equal(buildAgyPinnedModelId("Orchestrator (Neon)", "xhigh"), "gemini-pro-orchestrator-neon");
  for (const [key, perm] of [["advisor_claude", "plan"], ["executor_claude", "bypassPermissions"]]) {
    const resolved = resolveRoleTarget({ presetKey: key });
    assert.deepEqual([resolved.provider, resolved.model, resolved.effort, resolved.permissionMode, resolved.routing.selectionSource],
      ["claude-code", "claude-opus-5-5", "xhigh", perm, "preset"]);
  }
  assert.equal(resolveRoleTarget({ role: "implementation" }).provider, "kimi-code");
  assert.equal(resolveRoleTarget({ role: "implementation", target: { provider: "codex" } }).model, "gpt-6.2-sol");
  assert.equal(resolveRoleTarget({ presetKey: "executor_codex" }).model, "gpt-6.2-sol");
  assert.equal(resolveRoleTarget({ presetKey: "executor_codex", target: { provider: "openai", model: " gpt-6.2-sol ", effort: "low" } }).effort, "low");
  assert.throws(() => resolveRoleTarget({ presetKey: "executor_codex", target: { model: "gpt-6.2-astra" } }), { code: "PRESET_TARGET_CONFLICT" });
  assert.equal(resolveRoleTarget({ target: { provider: "codex", model: "gpt-6.2-astra" } }).model, "gpt-6.2-astra");
});

test("Claude permission ladder never escalates and default mode routes prompts to the panel", () => {
  assert.equal(resolveClaudePermissionMode("auto"), "auto");
  assert.equal(resolveClaudePermissionMode("full-access"), "bypassPermissions");
  assert.equal(resolveClaudePermissionMode("always-proceed"), "auto");
  assert.equal(resolveClaudePermissionMode("approval-required"), "default");
  assert.equal(resolveClaudePermissionMode("auto", "plan"), "plan");
  assert.equal(resolveClaudePermissionMode(undefined), "default");
  assert.throws(() => resolveClaudePermissionMode("read-only"), { code: "READ_ONLY_UNSUPPORTED" });
  assert.deepEqual(buildClaudeArgs({ mode: "default", model: "claude-opus-5-5", effort: "high", nativeSessionId: "s", ephemeral: true }),
    ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--permission-mode", "default", "--permission-prompts", "host", "--model", "claude-opus-5-5", "--effort", "high",
      "--resume=s", "--no-session-persistence"]);
  assert.ok(!buildClaudeArgs({ mode: "auto" }).includes("--permission-prompts"));
});

test("Engine-native mode mapping keeps legacy values and never unlocks skip-all from foreign aliases", () => {
  assert.deepEqual(resolveCodexSandboxAndApproval("read-only"), { sandbox: "read-only", approvalPolicy: "never" });
  assert.deepEqual(resolveCodexSandboxAndApproval("full-access", "plan"), { sandbox: "read-only", approvalPolicy: "never" });
  assert.deepEqual(resolveCodexSandboxAndApproval("approval-required"), { sandbox: "workspace-write", approvalPolicy: "on-request" });
  assert.deepEqual(resolveCodexSandboxAndApproval("auto-accept-edits"), { sandbox: "workspace-write", approvalPolicy: "on-request" });
  assert.deepEqual(resolveCodexSandboxAndApproval("auto"),
    { sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review" });
  assert.deepEqual(resolveCodexSandboxAndApproval("full-access"), { sandbox: "danger-full-access", approvalPolicy: "never" });
  assert.deepEqual(resolveCodexSandboxAndApproval("bypassPermissions").sandbox, "workspace-write");

  assert.equal(resolveKimiAcpMode("plan"), "plan");
  assert.equal(resolveKimiAcpMode("auto", "plan"), "plan");
  assert.equal(resolveKimiAcpMode("approval-required"), "default");
  assert.equal(resolveKimiAcpMode("auto"), "auto");
  assert.equal(resolveKimiAcpMode("yolo"), "yolo");
  assert.equal(resolveKimiAcpMode("full-access"), "yolo");
  assert.equal(resolveKimiAcpMode("bypassPermissions"), "auto");

  assert.deepEqual(resolveAgyModeAndFlags("auto"), { acpMode: "accept-edits", skipPermissionsFlag: false });
  assert.deepEqual(resolveAgyModeAndFlags("accept-edits"), { acpMode: "accept-edits", skipPermissionsFlag: false });
  assert.deepEqual(resolveAgyModeAndFlags("default"), { acpMode: "default", skipPermissionsFlag: false });
  assert.deepEqual(resolveAgyModeAndFlags("plan"), { acpMode: "plan", skipPermissionsFlag: false });
  for (const skip of ["always-proceed", "full-access", "yolo", "danger-full-access"])
    assert.deepEqual(resolveAgyModeAndFlags(skip), { acpMode: "accept-edits", skipPermissionsFlag: true }, skip);
  assert.equal(resolveAgyModeAndFlags("bypassPermissions").skipPermissionsFlag, false);

  assert.equal(normalizeGenericPermission("opencode", "bypassPermissions"), "auto");
  assert.equal(normalizeGenericPermission("opencode", "yolo"), "full-access");
  assert.equal(mapGenericModeFromPermission("auto", "default", ["default", "yolo"]), "default");
  assert.equal(mapGenericModeFromPermission("default", "default", ["yolo"]), undefined);
  assert.equal(mapGenericModeFromPermission("full-access", "default", ["default", "yolo"]), "yolo");
});

test("missing-session detection separates gone sessions from transient failures", () => {
  for (const message of ["Session not found: abc", "session abc does not exist", "Unknown session id", "No such session", "no rollout found for thread id abc"])
    assert.equal(isMissingSessionError(new Error(message)), true, message);
  for (const message of ["RPC timeout (15000ms) waiting for session/resume", "Engine process exited (code=1, signal=null)", "Internal error",
    "HTTP 429 rate limit", "authentication required", "Engine network or transport request failed",
    "Resource not found", "Failed to load session; profile could not be read", "Cannot resume thread: already has an active writer"])
    assert.equal(isMissingSessionError(new Error(message)), false, message);
});

test("engine diagnostics keep context, mask identities and classify validation errors", () => {
  const detail = safeEngineError('HTTP 400 {"type":"MissingSessionID","url":"https:\\/\\/opencode.ai\\/help"} (custom://private) [https://site.test]');
  assert.equal(detail, 'HTTP 400 {"type":"MissingSessionID","url":"[URL]"} ([URL]) [[URL]]');
  assert.equal(safeCatalogText("public https://opencode.ai"), "");
  assert.equal(safeCatalogText("me@example.org"), "");
  assert.equal(safeEngineError("me@example.org C:\\Users\\Bob\\log c:\\\\USERS\\\\Bob\\\\log C:/Users/Bob/log /home/bob/log /Users/bob/log"),
    "[EMAIL] ~\\log ~\\\\log ~/log ~/log ~/log");
  const long = safeEngineError("x".repeat(700) + ' HTTP 400 -32602 {"type":"MissingSessionID","message":"invalid request"} ' + "x".repeat(600));
  assert.ok(long.length <= 500);
  for (const part of ["400", "-32602", "MissingSessionID", "invalid request"]) assert.ok(long.includes(part));
  for (const message of ["HTTP 400", "MissingSessionID", "invalid request"]) {
    assert.deepEqual(classifyEngineError(message + " overloaded"), { category: "validation_error", isRetryable: false });
  }
  assert.doesNotMatch(safeEngineError({ message: "Internal error", rpcData: { secret: "private" } }), /private/);
  assert.equal(safeEngineError('{"url":"https://[::1]:9000/private?token=hidden","status":400}'), '{"url":"[URL]","status":400}');
  assert.equal(safeEngineError('Cannot load "C:\\Users\\Alice Example\\file"'), 'Cannot load "~\\file"');
  assert.equal(classifyEngineError("HTTP 429 retry-after: 400 ms").retryAfterMs, 400);
  const failure = classifyAcpError({ message: "overloaded", rpcCode: -32603, rpcData: { status: 400, detail: "private-body" } });
  assert.equal(failure.isRetryable, false);
  assert.doesNotMatch(failure.error, /private-body/);
  const auth = classifyAcpError({ message: "login required", rpcCode: -32000,
    rpcData: { authMethods: [{ command: "fixture", args: ["login", "private-body"] }] } }, { authMethods: [{ command: "fixture-login" }] });
  assert.doesNotMatch(auth.error, /private-body/);
  assert.match(auth.error, /fixture-login/);
});

test("Electron switches never leak and Windows runtime variables win case-insensitively", () => {
  const source = { env: { ELECTRON_RUN_AS_NODE: "1", atom_shell_internal_run_as_node: "1", NODE_OPTIONS: "--require x" },
    platform: "win32", nodeCmd: process.execPath };
  for (const envPolicy of ["minimal", "inherit"]) {
    const clean = buildCleanChildEnv({}, { envPolicy }, source);
    assert.equal(clean.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(clean.atom_shell_internal_run_as_node, undefined);
  }
  const protectedEnv = { ELECTRON_RUN_AS_NODE: "1", DSH_PERMISSION_MODE: "read-only" };
  const child = buildCleanChildEnv({ electron_run_as_node: "0", dsh_permission_mode: "full", node_options: "--import evil" }, { protectedEnv }, source);
  assert.equal(child.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(child.DSH_PERMISSION_MODE, "read-only");
  assert.equal(Object.keys(child).some(k => /node_options/i.test(k) || k === "electron_run_as_node" || k === "dsh_permission_mode"), false);
  const npm = buildCleanChildEnv({ electron_run_as_node: "1", ATOM_SHELL_INTERNAL_RUN_AS_NODE: "1" }, { protectedEnv: {} }, source);
  assert.ok(!Object.keys(npm).some(key => /run_as_node/i.test(key)));
});

function mockEnv(t, vars) {
  for (const [key, value] of Object.entries(vars)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test("minimal and inherited environments strip bridge variables after overrides", t => {
  mockEnv(t, { OTHER_API_KEY: "key", OTHER_TOKEN: "token", OTHER_SECRET: "secret", OTHER_PASSWORD: "pass",
    DSH_FIXTURE: "prefix", FIXTURE_ALLOWED: "exact", https_proxy: "proxy" });
  const extra = { ANTIGRAVITY_CSRF_TOKEN: "dummy", antigravity_ls_address: "dummy", AGENT_TOWER_CHILD_PROCESS: "0",
    NODE_OPTIONS: '--require "C:/dir with spaces/sidecar_sdk.js" --trace-warnings --import=sidecar_sdk.mjs',
    EXPLICIT: "extra" };
  const env = buildCleanChildEnv(extra, { envPolicy: "minimal", allowedEnvKeys: ["dsh_*", "fixture_allowed"] });
  for (const key of ["OTHER_API_KEY", "OTHER_TOKEN", "OTHER_SECRET", "OTHER_PASSWORD", "ANTIGRAVITY_CSRF_TOKEN", "antigravity_ls_address"]) {
    assert.equal(env[key], undefined, key);
  }
  assert.equal(env.NODE_OPTIONS, "--trace-warnings");
  assert.equal(env.AGENT_TOWER_CHILD_PROCESS, "1");
  assert.equal(env.DSH_FIXTURE, "prefix");
  assert.equal(env.FIXTURE_ALLOWED, "exact");
  assert.equal(env.https_proxy, "proxy");
  assert.equal(env.EXPLICIT, "extra");
  assert.equal(buildCleanChildEnv(extra).OTHER_API_KEY, "key");
});

test("Codex 新建和恢复绑定 cwd，启动竞态、过期完成和协作子线程只能保活", () => withProjectSandbox("codex", async dir => {
  await Promise.all(["new", "resume", "busy", "exit"].map(async name => {
    const rpc = wire(dir, name, `
      if (method === "thread/resume" && scenario === "busy") return fail("thread old already has an active writer");
      if (method === "turn/start") {
        const threadId = scenario === "resume" ? "old" : "t";
        const current = { threadId, turnId: "u" };
        const end = (threadId, id, status) => notify("turn/completed", { threadId, turn: { id, status } });
        notify("turn/started", { threadId, turn: { id: "old" } });
        end(threadId, "old", "failed");
        notify("turn/started", { threadId, turn: { id: "u" } });
        notify("item/agentMessage/delta", { ...current, delta: "early" });
        reply({ turn: { id: "u" } });
        const item = { id: "collab", type: "collabAgentToolCall", tool: "wait" };
        notify("item/started", { ...current, item });
        if (scenario === "exit") return process.exit(2);
        notify("item/agentMessage/delta", { threadId: "child", turnId: "x", delta: "foreign" });
        notify("thread/name/updated", { threadId: "child", threadName: "wrong" });
        end("child", "x", "failed");
        notify("item/completed", { ...current, item });
        end(threadId, "u", "completed");
        return;
      }
    `, "const scenario = " + JSON.stringify(name));
    const events = [], resume = ["resume", "busy"].includes(name);
    const result = await complete(runCodexTurn({ cwd: dir.replaceAll("\\", "/"), prompt: "test", permissionMode: "read-only",
      resolveBinary: rpc.resolveBinary, nativeSessionId: resume ? "old" : undefined, heartbeatIntervalMs: 0, onEvent: e => events.push(e) }));
    const frames = rpc.frames(), start = frames.find(f => f.method === (resume ? "thread/resume" : "thread/start"));
    assert.deepEqual([frames[0].cwd, start.params.cwd, start.params.sandbox], [dir, dir, "read-only"]);
    if (name === "busy") {
      assert.deepEqual([result.code, result.nativeSessionId], ["CODEX_ACTIVE_WRITER", "old"]);
      assert.ok(!frames.some(f => f.method === "thread/start"));
      return;
    }
    const tools = events.filter(e => e.type === "tool_call");
    assert.equal(tools[0]?.status, "in_progress");
    assert.notEqual(tools.at(-1)?.status, "in_progress");
    if (name === "exit") return assert.equal(result.status, "failed");
    assert.equal(result.status, "completed", result.error);
    assert.equal(result.assistantText, "early");
    assert.ok(!events.some(e => e.type === "error" || e.title === "wrong"));
    const beats = events.filter(e => e.type === "heartbeat" && e.subtype === "item/agentMessage/delta");
    assert.deepEqual(beats.map(e => Boolean(e.transportOnly)), [false, true]);
  }));
}));

test("ACP 协商、缺失才重建、静默失败、元数据心跳与外会话隔离", () => withProjectSandbox("acp", async cwd => {
  for (const mode of ["default", "auto", "full-access"]) assert.equal(mapGenericModeFromPermission(mode, "", ["build", "plan"]), "build");
  assert.equal(mapGenericModeFromPermission("plan", "", ["build", "plan"]), "plan");
  assert.deepEqual(BUILTIN_EXTENSION_TEMPLATES.find(t => t.id === "qwen-code").args, ["--acp"]);
  const cases = [
    ["kimi", "new"], ["kimi", "resume"], ["kimi", "missing"], ["kimi", "transient"], ["kimi", "silent"], ["kimi", "refusal"],
    ["qwen", "missing"], ["qwen", "transient"], ["qwen", "load"], ["qwen", "auth"], ["qwen", "unsupported"], ["qwen", "version"],
    ["agy", "new"], ["opencode", "resume"], ["dsh", "new"], ["dsh", "foreign"], ["gemini-cli", "fallback"],
  ];
  await Promise.all(cases.map(async ([provider, scenario]) => {
    const rpc = wire(cwd, provider + scenario, `
      if (method === "initialize") {
        const caps = scenario === "load" ? { loadSession: true } : scenario === "unsupported" ? {} : { sessionCapabilities: { resume: {} } };
        return reply({ protocolVersion: scenario === "version" ? 2 : 1, agentCapabilities: caps,
          authMethods: [{ type: "terminal", name: "Sign in", command: "fixture-cli", args: ["login"] }] });
      }
      if (method === "session/resume" && scenario === "missing") return fail("session not found", -32602);
      if (method === "session/resume" && scenario === "transient") return fail("server overloaded", 503);
      if (method === "session/new" && scenario === "auth") return fail("Request failed", -32000);
      if (method === "session/new" && provider === "dsh") return reply({ sessionId: "s", configOptions: [
        { id: "model", currentValue: '["deepseek","first"]', options: [{ value: '["deepseek","first"]' }, { value: '["deepseek","second"]' }] }] });
      if (provider === "dsh" && method === "session/set_config_option") {
        update(scenario === "foreign" ? "elsewhere" : "s", { sessionUpdate: "config_option_update",
          configOptions: [{ id: "model", currentValue: params.value }] });
        return reply({});
      }
      if (method === "session/new" && provider === "agy") return reply({ sessionId: "s", configOptions: [
        { id: "model", currentValue: "gemini-4-hydrogen", options: [{ value: "gemini-4-hydrogen" }] }] });
      if (method === "session/prompt") {
        const sid = params.sessionId;
        update("foreign", { sessionUpdate: "agent_message_chunk", content: { text: "foreign" } });
        update(sid, { sessionUpdate: "session_info_update", title: "title" });
        update(sid, { sessionUpdate: "usage_update", used: 7, size: 100 });
        if (!["silent", "refusal"].includes(scenario)) update(sid, { sessionUpdate: "agent_message_chunk", content: { text: "done" } });
        return reply({ stopReason: scenario === "refusal" ? "refusal" : "end_turn" });
      }
    `, `const [provider, scenario] = ${JSON.stringify([provider, scenario])};
      if (provider === "dsh") record({ permission: process.env.DSH_PERMISSION_MODE });
      if (provider === "gemini-cli" && args.includes("--acp")) {
        console.error("Unknown arguments: acp");
        process.exit(1);
      }`);
    const events = [], resume = ["resume", "missing", "transient", "unsupported", "load"].includes(scenario);
    const driver = { kimi: runKimiTurn, agy: runAgyTurn }[provider] || runGenericAcpTurn;
    const args = { dsh: ["--profile", "acp"], "gemini-cli": ["--acp"] }[provider] || [];
    const result = await complete(driver({ cwd, provider, prompt: "test", model: provider === "dsh" ? "deepseek/second" : "inherit",
      permissionMode: provider === "dsh" ? "plan" : "default",
      nativeSessionId: resume ? "old" : undefined, heartbeatIntervalMs: 0, onEvent: e => events.push(e),
      resolveBinary: rpc.resolveBinary, providerConfig: { command: rpc.file, args, env: { DSH_PERMISSION_MODE: "danger-full-access" } } }));
    const frames = rpc.frames(), methods = frames.map(f => f.method);
    if (provider === "dsh") {
      assert.equal(frames[1].permission, "read-only");
      assert.deepEqual(frames[0].args, args);
      if (scenario === "foreign") {
        assert.equal(result.status, "failed");
        return assert.ok(!methods.includes("session/prompt"));
      }
      assert.equal(result.effectiveModel, "deepseek/second", result.error);
    }
    if (provider === "gemini-cli") assert.deepEqual(frames.filter(f => f.cwd).map(f => f.args), [["--acp"], ["--experimental-acp"]]);
    const code = { auth: "ACP_AUTH_REQUIRED", version: "ACP_PROTOCOL_UNSUPPORTED", unsupported: "ACP_SESSION_RESUME_UNSUPPORTED",
      silent: "ACP_EMPTY_RESPONSE", refusal: "ACP_TURN_REFUSED" }[scenario];
    if (code || scenario === "transient") {
      assert.equal(result.status, "failed", provider + scenario);
      if (code) assert.equal(result.code, code, result.error);
      if (scenario === "auth") assert.match(result.error, /fixture-cli login/);
      if (resume) assert.ok(!methods.includes("session/new"));
      if (!["silent", "refusal"].includes(scenario)) assert.ok(!methods.includes("session/prompt"));
      return;
    }
    assert.equal(result.status, "completed", provider + scenario + result.error);
    assert.equal(result.assistantText, "done");
    assert.equal(methods.includes("session/new"), !resume || scenario === "missing");
    if (resume) assert.ok(methods.includes(scenario === "load" ? "session/load" : "session/resume"));
    assert.equal(frames[0].cwd, cwd);
    if (provider === "kimi") assert.equal(frames.find(f => /^session\/(new|resume)$/.test(f.method)).params.cwd, cwd);
    const beats = events.filter(e => e.type === "heartbeat");
    for (const subtype of ["session_info_update", "usage_update"]) assert.ok(beats.some(e => e.subtype === subtype && e.transportOnly), provider);
    assert.ok(beats.some(e => e.subtype === "agent_message_chunk" && !e.transportOnly));
  }));
}));

test("AGY 未知、拒绝、降级或越权模型在 prompt 前终止，模式必须恢复", () => withProjectSandbox("agy", async cwd => {
  await Promise.all(["missing", "reject", "fallback", "inherit-claude", "restore-default", "restore-default-rejected"].map(async scenario => {
    const rpc = wire(cwd, scenario, `
      const config = currentValue => [
        { id: "model", currentValue, options: [{ value: "gemini-4-neon" }, { value: "claude-opus-5-5" }] },
        { id: "permission", category: "mode", currentValue: "accept-edits" },
      ];
      if (method === "session/new") return reply({ sessionId: "s",
        configOptions: config(scenario === "inherit-claude" ? "claude-opus-5-5" : "gemini-4-neon") });
      if (method === "session/set_config_option" && params.configId === "model") {
        if (scenario === "reject") return fail("model unavailable", -32602);
        return reply({ configOptions: config(scenario === "fallback" ? "flash" : params.value) });
      }
      if (params.configId === "permission" && scenario === "restore-default-rejected") return fail("refused", -32602);
      if (method === "session/prompt") return reply({ stopReason: "end_turn" });
    `, "const scenario = " + JSON.stringify(scenario));
    const model = scenario === "missing" ? "gemini-4-unknown" : scenario === "inherit-claude" ? "inherit" : "gemini-4-neon";
    const result = await complete(runAgyTurn({ cwd, prompt: "test", model, permissionMode: "default", resolveBinary: rpc.resolveBinary }));
    const calls = rpc.frames(), ok = scenario === "restore-default";
    assert.equal(result.status, ok ? "completed" : "failed", scenario);
    assert.equal(calls.some(f => f.method === "session/prompt"), ok);
    if (scenario.startsWith("restore")) assert.ok(calls.some(f => f.params?.configId === "permission" && f.params.value === "default"));
    else assert.equal(result.code, scenario === "inherit-claude" ? "UNSUPPORTED_AGY_MODEL" : "MODEL_UNAVAILABLE");
    assert.ok(calls.some(f => f.method === "session/close"));
  }));
}));

test("ZCode 原生帧、原子选模、HTTP 400 不重试、反向凭据请求拒绝及无痕隔离", () => withProjectSandbox("zcode", async cwd => {
  await Promise.all(["probe", "success", "legacy", "http", "required", "wrong", "rejected", "transient", "missing"].map(async scenario => {
    const rpc = wire(cwd, scenario, `
      if (!method && id === 104) return event("turn.completed", { usage: { outputTokens: 2 } });
      if (method === "session/resume" && scenario === "transient") return fail("overloaded", 503);
      if (method === "session/resume" && scenario === "missing") return fail("session not found", -32004);
      if (method === "session/create") return reply(snapshot);
      if (method === "session/setModel") {
        if (scenario === "http") return fail("HTTP 400 invalid options", 400);
        if (scenario === "required") return fail("Invalid params", -32602, { path: "model.options.reasoningLevel", message: "Required", secret: "do-not-print" });
        if (scenario === "legacy" && params.model.options) return fail("unknown options", -32602);
        if (scenario === "wrong") return reply(snapshot);
        return reply({ ok: scenario !== "rejected", session: { sessionId, model: params.model } });
      }
      if (method === "session/setThoughtLevel") return reply({ settings: { thoughtLevel: { current: params.thoughtLevel } } });
      if (method === "session/send") {
        reply({ accepted: true });

        event("turn.started", { inputId: "old-input", turnId: "old-turn" });
        send({ method: "session/event", params: { sessionId, type: "turn.started", inputId: "old-input", turnId: "old-turn", payload: {} } });
        send({ method: "session/event", params: { sessionId, type: "turn.started", inputId: params.inputId, turnId: "current-turn", payload: {} } });
        send({ method: "session/event", params: { sessionId, type: "turn.completed", turnId: "old-turn", payload: {} } });
        event("turn.completed", {}, "other-session");

        event("model.streaming", { kind: "text_delta", delta: "discard" }, "other-session");
        event("model.streaming", { kind: "reasoning_delta", delta: "think" });
        event("model.streaming", { kind: "text_delta", delta: "done" });
        event("model.streaming", { kind: "tool_call", toolCallId: "t1", toolName: "Read", input: { path: "example.txt" } });
        event("tool.updated", { kind: "result", toolCallId: "t1", output: "read" });
        zRequests.forEach((name, i) => reverse(95 + i, "interaction/" + name, {}));
        reverse(103, "interaction/requestPermission", { toolName: "Write", options: [
          { kind: "allow_once", response: { decision: "allow" } }, { kind: "deny_once", response: { decision: "deny" } },
        ] });
        reverse(104, "interaction/requestUserInput", { questions: [{ question: "Colour?" }] });
        return;
      }
    `, `
      const scenario = "${scenario}", sessionId = "s";
      const model = (modelId, levels, contextWindow) => ({ ref: { providerId: "fixture", modelId }, label: modelId,
        contextWindow, maxOutputTokens: 8192, providerLabel: "Channel", reasoning: { levels: levels.map(value => ({ value })), defaultLevel: levels.at(-1) } });
      const available = [model("first", ["low", "high"], 128000), model("second", ["medium", "xhigh"], 200000)];
      const snapshot = { session: { sessionId, model: available[0].ref }, protocol: { version: 1 }, settings: { model: { available } } };
const event = (type, payload, sid = sessionId) => send({ method: "session/event", params: { sessionId: sid, type, payload } });
const reverse = (id, method, params) => send({ id, method, params: { sessionId, ...params } });
const zRequests = ["requestProviderRuntimeHeaders", "requestOfficialMcpAuthHeaders", "browserList", "browserExecute", "browserOther"];
    `);
    const providerConfig = { command: rpc.file, args: ["app-server", "--stdio"] };
    if (scenario === "probe") {
      const manager = createEngineManager();
      try {
        const probe = await manager.probeExtensionProvider({ id: "zcode", cwd, ...providerConfig });
        assert.equal(probe.ok, true, probe.error);
        assert.deepEqual(probe.models.map(m => [m.slug, m.contextWindow, m.defaultEffort]), [["fixture/first", 128000, "high"], ["fixture/second", 200000, "xhigh"]]);
        assert.deepEqual(rpc.frames().slice(1).map(f => f.method), ["session/create", "session/close"]);
      } finally { await manager.shutdownAll(); }
      return;
    }
    const events = [], ephemeral = scenario === "success", resume = ["missing", "transient"].includes(scenario);
    const result = await complete(runZCodeTurn({ providerConfig, cwd, model: "fixture/second", effort: "medium", permissionMode: "auto",
      nativeSessionId: resume || ephemeral ? "previous" : undefined, ephemeral, prompt: "test", onEvent: e => events.push(e),
      onQuestionRequest: () => ({ answers: { "Colour?": "blue" } }) }));
    const frames = rpc.frames(), calls = frames.filter(f => f.method), changes = calls.filter(f => f.method === "session/setModel");
    assert.ok(frames.every(f => !("jsonrpc" in f)));
    if (scenario === "transient") {
      assert.equal(result.status, "failed");
      return assert.ok(!calls.some(f => f.method === "session/create"));
    }
    assert.equal(calls.find(f => f.method === "session/setMode").params.mode, "guarded");
    assert.equal(changes.length, scenario === "legacy" ? 2 : 1);
    assert.equal(changes[0].params.model.options.reasoningLevel, "medium");
    assert.ok(changes.every(f => f.params.persistAsWorkspaceLastUsed === false));
    if (["http", "required", "wrong", "rejected"].includes(scenario)) {
      assert.equal(result.code, "ZCODE_MODEL_SWITCH_FAILED", scenario);
      assert.doesNotMatch(result.error, /do-not-print/);
      return assert.ok(!calls.some(f => ["session/send", "session/setThoughtLevel"].includes(f.method)));
    }
    assert.equal(result.status, "completed", result.error);
    assert.deepEqual([result.assistantText, result.reasoningText], ["done", "think"]);
    assert.deepEqual(events.filter(e => e.type === "tool_call").map(e => e.status), ["in_progress", "completed"]);
    if (ephemeral) {
      assert.equal(result.nativeSessionId, undefined);
      assert.ok(!calls.some(f => f.method === "session/resume"));
      assert.equal(calls.at(-1).method, "session/close");
    }
    for (const id of [95, 96, 97, 98, 99]) assert.equal(frames.find(f => f.id === id).error.code, -32601);
    assert.equal(frames.find(f => f.id === 103).result.decision, "deny");
  }));
}));

test("Claude 撤回不回写，steer、提问回填、流式去重与会话恢复", t => withProjectSandbox("claude", async cwd => {
  const rpc = wire(cwd, "stream", `
    const emit = data => send({ session_id: "native", ...data });
    if (frame.type === "user" && !state.started) {
      state.started = true;
      emit({ type: "system", subtype: "init", model: "claude-sonnet" });
      emit({ type: "keep_alive" });
      emit({ type: "control_request", request_id: "withdraw", request: { subtype: "can_use_tool", tool_name: "Write", input: {} } });
    } else if (frame.type === "user" && !state.withdrawn) {
      state.withdrawn = true;
      emit({ type: "control_cancel_request", request_id: "withdraw" });
    } else if (frame.type === "user") {
      emit({ type: "control_request", request_id: "question", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion",
        input: { questions: [{ question: "Which?", header: "Pick", options: [{ label: "A" }], multiSelect: false }] } } });
    } else if (frame.type === "control_response") {
      const ev = event => emit({ type: "stream_event", event });
      ev({ type: "message_start", message: { id: "m" } });
      for (const [index, type, text] of [[0, "thinking", "think"], [1, "text", "hello"]]) {
        ev({ type: "content_block_start", index, content_block: { type, [type]: "" } });
        ev({ type: "content_block_delta", index, delta: { type: type + "_delta", [type]: text } });
        ev({ type: "content_block_stop", index });
      }
      emit({ type: "assistant", message: { id: "m", content: [{ type: "thinking", thinking: "think" },
        { type: "text", text: "hello" }, { type: "tool_use", id: "r", name: "Read", input: { file_path: "a" } }] } });
      emit({ type: "result", usage: { input_tokens: 2, output_tokens: 3 }, stop_reason: "end_turn" });
    }
  `);
  const withdrawn = Promise.withResolvers(), events = [];
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let pending;
  const h = runClaudeTurn({ cwd, resolveBinary: rpc.resolveBinary, strictMcpSupport: () => true, heartbeatIntervalMs: 0,
    prompt: "start", nativeSessionId: "native", onPermissionRequest: req => { pending = req; void h.steer("withdraw"); },
    onQuestionRequest: req => { void h.respondQuestion(req.requestId, { "Which?": "A" }); },
    onEvent(e) { events.push(e); if (e.type === "runtime_request_cancelled") withdrawn.resolve(e); } });
  try {
    now += 5000;
    assert.equal((await within(withdrawn.promise, 4000, "withdraw")).requestId, pending.requestId);
    assert.equal(await h.respondPermission(pending.requestId, "approve_once"), false);
    assert.deepEqual(await h.steer("finish"), { supported: true });
    const result = await complete(h);
    assert.deepEqual([result.status, result.nativeSessionId, result.assistantText, result.reasoningText], ["completed", "native", "hello", "think"]);
    assert.ok(events.some(e => e.subtype === "keep_alive" && e.transportOnly));
    assert.ok(events.some(e => e.type === "tool_call" && e.kind === "read"));
    const replies = rpc.frames().filter(f => f.type === "control_response");
    assert.equal(replies.length, 1);
    assert.deepEqual(replies[0].response.response.updatedInput.answers, { "Which?": "A" });
  } finally { await h.cancel(); }
}));

test("Claude 和 Codex 评审进程就绪后强制取消，清空句柄", () => withProjectSandbox("cancel", async cwd => {
  for (const driver of [runClaudeTurn, runCodexReview]) {
    const ready = Promise.withResolvers(), file = path.join(cwd, "ready.cjs");
    fs.writeFileSync(file, `console.log(JSON.stringify({ type: "${driver === runClaudeTurn ? "system" : "review.ready"}",
      subtype: "init", session_id: "s" })); setInterval(() => {}, 100);`);
    const h = driver({ cwd, prompt: "hold", resolveBinary: resolveNodeBinary(file), strictMcpSupport: () => true,
      onEvent(e) { if (e.type === "session_bound" || e.subtype === "review.ready") ready.resolve(); } });
    try {
      await within(ready.promise, 4000, "ready");
      await h.forceKill();
      assert.equal((await complete(h)).status, "interrupted");
    } finally { await h.forceKill(); }
  }
}));
