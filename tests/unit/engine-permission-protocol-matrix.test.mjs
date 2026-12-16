import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { withProjectSandbox } from "../helpers/sandbox.mjs";
import { within } from "../helpers/process.mjs";
import { normalizeApprovalDecision, mapAcpPermissionOutcome, buildElicitationContent } from "../../core/engines/proc-utils.mjs";
import { runKimiTurn, resolveKimiAcpMode } from "../../core/engines/kimi-acp.mjs";
import { runZCodeTurn } from "../../core/engines/zcode-driver.mjs";
import { runGenericAcpTurn, probeAcpProvider, mapGenericModeFromPermission } from "../../core/engines/generic-acp.mjs";
import { runCodexTurn, resolveCodexSandboxAndApproval } from "../../core/engines/codex-driver.mjs";
import { runClaudeTurn, resolveClaudePermissionMode } from "../../core/engines/claude-code.mjs";
import { runGenericCliTurn } from "../../core/engines/generic-cli.mjs";
import { runAgyTurn } from "../../core/engines/agy-acp.mjs";

test("approval aliases, scope limits, malformed approvals and schema values", () => {
  for (const [scope, aliases] of Object.entries({
    once: ["approve_once", "allow_once", "accept"], session: ["approve_session", "allow_session", "allowSession", "acceptForSession"],
    always: ["approve_always", "allow_always"], deny: [null, undefined, "", "cancel", "maybe", true, { cancelled: true, decision: "approve_once" }],
  })) for (const alias of aliases) assert.equal(normalizeApprovalDecision(alias), scope);
  const opts = ["allow_always", "allow_once"].map(kind => ({ kind, optionId: kind }));
  assert.deepEqual(mapAcpPermissionOutcome("approve_session", opts), { outcome: "selected", optionId: "allow_once", sessionScopeFallback: true });
  assert.deepEqual(mapAcpPermissionOutcome("session", opts.slice(0, 1)), { outcome: "cancelled" });
  assert.deepEqual(mapAcpPermissionOutcome("approve_session", [{ kind: "allow_once", optionId: "allow_always" }]), { outcome: "cancelled" });
  assert.equal(mapAcpPermissionOutcome({ decision: "approve_session", optionId: "selected" },
    [...opts, { kind: "allow_once", optionId: "selected" }]).optionId, "selected");
  assert.equal(mapAcpPermissionOutcome("session", [...opts, { kind: "allowSession", optionId: "s" }]).optionId, "s");
  assert.deepEqual(buildElicitationContent({ answers: [], response: "hello" }, { properties: { name: { type: "string" } } }), { name: "hello" });
  assert.deepEqual(buildElicitationContent({ colors: ["red", "blue"], ready: "false" }, { properties: {
    colors: { type: "array", items: { enum: ["red"] } }, ready: { type: "boolean" },
  } }), { colors: ["red"], ready: false });
  assert.deepEqual(buildElicitationContent({ answers: { qty: ["2"], ratio: ["1.5"], ready: ["false"] } },
    { properties: { qty: { type: "integer" }, ratio: { type: "number" }, ready: { type: "boolean" } } }),
    { qty: 2, ratio: 1.5, ready: false });
  assert.deepEqual(buildElicitationContent({ answers: { answer: ["typed"] }, response: "typed" },
    { properties: { answer: { type: "string" }, note: { type: "string" } } }), { answer: "typed" });
  assert.deepEqual(buildElicitationContent({ content: ["ok"], qty: ["3"] },
    { properties: { content: { type: "string" }, qty: { type: "integer" } } }), { content: "ok", qty: 3 });
  assert.deepEqual(buildElicitationContent({ text: ["hello"] }, { properties: { text: { type: "string" } } }), { text: "hello" });
  assert.equal(buildElicitationContent("2.3", { required: ["qty"], properties: { qty: { type: "integer" } } }), null);
  assert.deepEqual(buildElicitationContent({ answers: { ready: ["yes"] }, response: "yes" },
    { properties: { name: { type: "string" }, ready: { type: "boolean" } } }), { ready: true });
});

const engine = String.raw`
const fs = require("node:fs");
const [provider, scenario] = process.argv.slice(2);
const send = obj => console.log(JSON.stringify(obj));
const log = obj => fs.appendFileSync("wire", JSON.stringify(obj) + "\n");
const options = ["allow_once", "allow_session", "allow_always", "deny_once"].map(kind => ({
  kind, optionId: kind, response: { decision: "allow", scope: kind },
}));
let promptId, replies = 0;
function end() {
  if (provider === "claude") return send({ type: "result", result: "done", session_id: "s" });
  if (provider === "codex") return send({ method: "turn/completed", params: { threadId: "t", turn: { id: "u", status: "completed" } } });
  if (provider === "zcode") return send({ method: "session/event", params: { sessionId: "s", type: "turn.completed",
    payload: { resultType: scenario === "interrupt" ? "interrupted" : "success", assistantText: "done" } } });
  send({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { text: "done" } } } });
  send({ id: promptId, result: { stopReason: "end_turn" } });
}
function ask() {
  for (let i = 0; i < (provider === "codex" ? 8 : scenario === "yolo" ? 1 : 4); i++) {
    const id = "p" + i;
    if (provider === "claude") send({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: id, input: {} } });
    else if (provider === "codex") send({ id, method: "item/commandExecution/requestApproval", params: {
      threadId: i === 4 ? "other" : i === 6 ? undefined : "t", turnId: i === 5 ? "other" : i === 7 ? undefined : "u", command: id } });
    else send({ id, method: provider === "zcode" ? "interaction/requestPermission" : "session/request_permission",
      params: { sessionId: "s", toolName: id, options: scenario === "yolo" ? undefined :
        scenario === "no-session" ? options.filter(o => o.kind !== "allow_session") :
        scenario === "ambiguous" ? [{ kind: "allow_always", optionId: "same", response: { decision: "allow", permissionUpdates: ["persist"] } },
          { kind: "allow_once", optionId: "same" }] : options } });
  }
  if (provider === "acp") send({ id: "q", method: "elicitation/create", params: { sessionId: "s",
    requestedSchema: { properties: { name: { type: "string" } } } } });
}
if (provider === "aider") { log(process.argv.slice(3)); console.log("done"); }
else require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result, type, response } = JSON.parse(line);
  if (type === "user") return ask();
  if (!method) {
    log({ id: id ?? response.request_id, reply: result ?? response.response });
    if (++replies === (provider === "codex" ? 8 : provider === "acp" ? 5 : scenario === "yolo" ? 1 : 4)) end();
    return;
  }
  if (id == null) return;
  log({ method, params });
  let reply = {};
  const model = { id: "model", currentValue: "first", options: [{ value: "first" }, { value: "second" }] };
  if (method === "initialize") reply = { protocolVersion: 1, agentCapabilities: {} };
  if (method === "session/new") reply = { sessionId: "s", configOptions: [model,
    { id: "thinking", currentValue: "low", options: [{value:"low"},{value:"high"}] },
    { id: "mode", currentValue: "plan", options: [{ value: "default" }, { value: "plan" }] }] };
  if (provider === "agy" && method === "session/new") model.currentValue = "gemini-4-hydrogen";
  if (scenario.startsWith("legacy") && method === "session/new") reply = { sessionId: "s",
    modes: { currentModeId: "plan", availableModes: [{id:"plan"}, {id:"default"}] } };
  if (method === "session/set_mode" && scenario === "legacy-notify") send({ method: "session/update", params: {
    sessionId: "s", update: { sessionUpdate: "current_mode_update", currentModeId: params.modeId } } });
  if (method === "session/create") reply = { sessionId: "s" };
  if (method === "session/setMode" && scenario !== "empty") reply = { session: { mode: scenario === "wrong" ? "yolo" : params.mode } };
  if (method === "session/setMode" && scenario === "plan-off") reply.session.planEnabled = false;
  if (method === "session/set_config_option") {
    if (scenario === "already-suffix") return send({ id, error: { code: -32603, message: "Already in default mode but switch failed" } });
    if (scenario === "restore" && params.value === "first") return send({ id, error: { code: -32602, message: "restore failed https://private.invalid" } });
    if (scenario === "already" || scenario === "already-other") return send({ id, error: { code: -32000,
      message: scenario === "already" ? "Already in default mode" : "Already in plan mode" } });
    if (scenario !== "empty") reply = { configOptions: [{ id: params.configId, currentValue: scenario === "wrong" ? "old" : params.value }] };
    if (scenario === "reverted") reply.configOptions = [
      { ...model, currentValue: params.configId === "model" ? params.value : "first" },
      { id: "thinking", currentValue: params.configId === "thinking" ? params.value : "low", options: [{ value: "low" }, { value: "high" }] },
      { id: "mode", currentValue: params.configId === "mode" ? params.value : "plan", options: [{ value: "default" }, { value: "plan" }] },
    ];
  }
  if (method === "thread/start") reply.thread = { id: "t" };
  if (method === "turn/start") reply.turn = { id: "u" };
  if (method === "session/prompt") { promptId = id; return ask(); }
  send({ id, result: reply });
  if (method === "turn/start" || method === "session/send") setTimeout(ask, 15);
});
`;

const drivers = { zcode: runZCodeTurn, codex: runCodexTurn, claude: runClaudeTurn, kimi: runKimiTurn, acp: runGenericAcpTurn, aider: runGenericCliTurn, agy: runAgyTurn };
async function runPool(items, worker, limit = 6) {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) await worker(items[cursor++]);
  }));
}
const fixture = action => withProjectSandbox("protocol-matrix", async cwd => {
  const file = path.join(cwd, "engine.cjs");
  fs.writeFileSync(file, engine);
  let seq = 0;
  const run = async (provider, scenario, overrides = {}) => {
    const runCwd = path.join(cwd, `r-${++seq}`);
    fs.mkdirSync(runCwd);
    const wire = path.join(runCwd, "wire");
    fs.writeFileSync(wire, "");
    let asked = 0;
    const args = [provider, scenario];
    const { onLivePermission, ...rest } = overrides;
    const handle = drivers[provider]({ cwd: runCwd, provider, prompt: "test", permissionMode: "default",
      resolveBinary: () => ({ command: process.execPath, prefixArgs: [file, ...args] }), strictMcpSupport: () => true,
      providerConfig: { command: file, args }, onQuestionRequest: () => "custom",
      onPermissionRequest: req => onLivePermission ? onLivePermission(handle, req) :
        ["approve_once", "approve_session", "approve_always", "unknown"][asked++], ...rest });
    try {
      const result = await within(handle.result, 10000, provider + " " + scenario);
      await handle.closed;
      assert.equal(await handle.respondPermission("gone", "approve_once"), false);
      assert.equal(await handle.respondQuestion("gone", {}), false);
      const frames = fs.readFileSync(wire, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
      return { result, frames, asked, replies: Object.fromEntries(frames.filter(f => f.id).map(f => [f.id, f.reply])) };
    } finally { await handle.forceKill?.(); }
  };
  await action(run, cwd, file);
});

test("four decisions over real driver pipes and foreign Codex thread/turn isolation", () => fixture(async run => {
  await runPool(Object.entries({
    codex: ["accept", "acceptForSession", "acceptForSession", "decline", "decline", "decline", "decline", "decline"],
    claude: ["allow", "allow", "allow", "deny"], zcode: ["allow_once", "allow_session", "allow_always", "deny"],
    kimi: ["allow_once", "allow_session", "allow_always", "deny_once"], acp: ["allow_once", "allow_session", "allow_always", "deny_once"],
  }), async ([provider, expected]) => {
    const { result, replies, asked } = await run(provider, "ok");
    assert.equal(result.status, "completed", provider + " " + result.error);
    assert.equal(asked, 4);
    assert.deepEqual(expected.map((_, i) => {
      const reply = replies["p" + i];
      return reply.scope ?? reply.outcome?.optionId ?? reply.behavior ?? reply.decision;
    }), expected, provider);
    if (provider === "acp") assert.deepEqual(replies.q.content, { name: "custom" });
  });
}));

test("Antigravity ACP settles live approvals once and never leaks internal fallback metadata", () => fixture(async run => {
  const receipts = [];
  const { result, replies } = await run("agy", "no-session", { model: "inherit", effort: "inherit",
    onLivePermission: (handle, req) => { receipts.push(handle.respondPermission(req.requestId, "approve_session")); } });
  assert.equal(result.status, "completed", result.error);
  assert.deepEqual(await Promise.all(receipts), [true, true, true, true]);
  assert.deepEqual(replies.p0, { outcome: { outcome: "selected", optionId: "allow_once" } });
}));

test("mode ladder, terminal-only responses, CLI readonly gate and stale saved flags", () => fixture(async (run, cwd, command) => {
  const tasks = [
    ...[
      ["plan", "plan", "read-only", "plan", "plan"], ["default", "build", "workspace-write", "default", "default"],
      ["accept-edits", "edit", "workspace-write", "acceptEdits", "default"], ["auto", "guarded", "workspace-write", "auto", "auto"],
      ["full-access", "yolo", "danger-full-access", "bypassPermissions", "yolo"],
    ].map(([permissionMode, z, c, claude, kimi]) => async () => {
      const { frames, result, replies } = await run("zcode", z === "yolo" ? "yolo" : "interrupt", { permissionMode });
      assert.equal(frames.find(f => f.method === "session/setMode").params.mode, z);
      assert.equal(result.assistantText, "done");
      assert.equal(result.status, z === "yolo" ? "completed" : "interrupted");
      if (z === "yolo") assert.deepEqual(replies.p0, { decision: "allow" });
      assert.equal(resolveCodexSandboxAndApproval(permissionMode).sandbox, c);
      assert.equal(resolveClaudePermissionMode(permissionMode), claude);
      assert.equal(resolveKimiAcpMode(permissionMode), kimi);
      assert.equal(mapGenericModeFromPermission(permissionMode, "", ["plan", "default", "auto", "yolo"]), kimi);
    }),
    ...["auto", "full-access", "default"].map(permissionMode => async () => {
      const { frames } = await run("aider", "--yes-always", { permissionMode });
      assert.equal(frames[0].filter(a => a === "--yes-always").length, permissionMode === "default" ? 0 : 1);
    }),
    ...[{ permissionMode: "plan" }, { permissionMode: "read-only" }, { permissionMode: "auto", interactionMode: "plan" }].map(options => async () => {
      const { result, frames } = await run("aider", "--yes-always", options);
      assert.equal(result.code, "CLI_MODE_UNSUPPORTED");
      assert.deepEqual(frames, []);
    }),
    ...["plan", "read-only"].map(mode => async () => {
      const { result, frames } = await run("aider", "old-template", { permissionMode: mode, providerConfig: {
        command, argsTemplate: "aider --yes-always {{prompt}}", supportedPermissionModes: [mode], permissionFlags: { [mode]: ["--dry-run"] },
      } });
      assert.equal(result.code, "CLI_MODE_UNSUPPORTED");
      assert.deepEqual(frames, []);
    }),
    async () => {
      const unsafe = await run("aider", "unsafe", { permissionMode: "plan", providerConfig: {
        command, argsTemplate: "aider {{prompt}}", supportedPermissionModes: ["plan"],
      } });
      assert.equal(unsafe.result.code, "CLI_MODE_UNSUPPORTED");
      assert.deepEqual(unsafe.frames, []);
    },
    async () => { assert.equal((await run("zcode", "plan-off", { permissionMode: "plan" })).result.status, "failed"); },
    async () => { assert.deepEqual((await run("zcode", "ambiguous")).replies.p1, { decision: "deny" }); },
  ];
  await runPool(tasks, fn => fn());
}));

test("missing or incorrect switch confirmations block dispatch and failed probe restore is visible", () =>
  fixture(async (run, cwd, command) => {
    const tasks = [];
    for (const provider of ["kimi", "acp", "zcode"]) {
      for (const scenario of ["empty", "wrong"]) {
        for (const opts of provider === "zcode" ? [{}] : [{}, { model: "second" }, { effort: "high" }]) {
          tasks.push(async () => {
            const { result, frames } = await run(provider, scenario, opts);
            assert.equal(result.status, "failed", provider + " " + scenario);
            assert.ok(!frames.some(f => ["session/prompt", "session/send"].includes(f.method)));
          });
        }
      }
    }
    for (const [provider, scenario, status] of [["kimi", "already", "completed"], ["kimi", "already-other", "failed"],
      ["kimi", "already-suffix", "failed"], ["acp", "legacy-empty", "failed"], ["acp", "legacy-notify", "completed"]]) {
      tasks.push(async () => { assert.equal((await run(provider, scenario)).result.status, status, scenario); });
    }
    for (const [provider, opts] of [["kimi", { model: "second" }], ["kimi", { effort: "high" }], ["acp", { effort: "high" }]]) {
      tasks.push(async () => {
        const { result, frames } = await run(provider, "reverted", opts);
        assert.equal(result.status, "failed");
        assert.ok(!frames.some(frame => frame.method === "session/prompt"));
      });
    }
    tasks.push(async () => {
      const probeCwd = path.join(cwd, "probe-restore");
      fs.mkdirSync(probeCwd);
      const probe = await probeAcpProvider({ cwd: probeCwd, command, args: ["acp", "restore"] });
      assert.equal(probe.ok, false);
      assert.match(probe.error, /restore failed/);
      assert.doesNotMatch(probe.error, /private\.invalid/);
    });
    await runPool(tasks, fn => fn());
  }));
