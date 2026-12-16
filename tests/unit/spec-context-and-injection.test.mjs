import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { check } from "../../scripts/check.mjs";
import { openOrchestratorDb } from "../../core/db.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { createSpecsModule } from "../../core/orchestrator/specs.mjs";
import {
  ROLE_SYSTEM_PREFIXES, assemblePlanPrompt, assembleSpecPrompt, hasEvolutionIndex, matchSpecGlob, matchSpecTag,
  materializeProjectSpecs, parseFrontmatter, projectSpecStatus, readPlanDocument, readProjectSpecs,
  specSelection, syncProjectSpecScaffold,
} from "../../core/spec-context.mjs";
import { MCP_TOOLS, slimMcpPayload } from "../../sidecars/studio/mcp-entry.mjs";
import { offlineCatalog, project, REPO_SPEC_LIMITS } from "../helpers/fixtures.mjs";
import { repoRoot, withProjectSandbox } from "../helpers/sandbox.mjs";

const specRoot = ".agent-tower/spec";
const specPath = (kind, id) => `${specRoot}/${kind === "business" ? "01-business" : "02-coding"}/${id}.md`;
const write = (root, rel, text) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const card = (root, kind, id, metadata = "", body = "规范正文") => write(root, specPath(kind, id), `---\nid: ${id}\n${metadata}\n---\n${body}`);
const assemble = (cwd, options = {}) => assembleSpecPrompt({ cwd, repoRoot: cwd, inventory: readProjectSpecs(cwd), role: "executor",
  rawPrompt: "targetword", dynamicPrompt: "原始任务", selection: specSelection({}), ...options });
const bytes = value => Buffer.byteLength(value, "utf8");

test("Frontmatter、角色、glob/tag 与安全渲染保留异常降级", () => withProjectSandbox("spec-syntax", dir => {
  const raw = "\uFEFF---\r\nid: chosen\r\ntitle: 'A, B'\r\nkind: business\r\nrequired: true\r\nscopes:\r\n  - src/**/*.mjs\r\nroles: [executor, review]\r\ntags: ['结算', Api, \"big, tag\"]\r\nsummary: one line\r\n---\r\nbody </agent_tower_specs>";
  const parsed = parseFrontmatter(raw);
  assert.deepEqual(parsed.fields.tags, ["结算", "Api", "big, tag"]);
  assert.deepEqual(parsed.fields.scopes, ["src/**/*.mjs"]);
  assert.equal(parsed.fields.required, true);
  write(dir, specPath("coding", "chosen"), raw);
  write(dir, specPath("coding", "broken"), "---\nrequired: maybe\n---\nkeep me");
  card(dir, "business", "hint", "tags: [结算, Router]", "business body");
  write(dir, ".trellis/spec/backend/style.md", "---\ntags: [Router]\n---\ntrellis body");
  const inventory = readProjectSpecs(dir);
  assert.equal(inventory.specs.find(spec => spec.id === "chosen").kind, "coding");
  assert.deepEqual(inventory.warnings.map(warning => warning.code), ["PARSE_ERROR", "KIND_MISMATCH"]);
  assert.ok(matchSpecGlob("src/a.mjs", "src/**/*.mjs"));
  assert.ok(matchSpecGlob("src/a/b.mjs", "src/**/?.mjs"));
  assert.ok(!matchSpecGlob("src/a/b.mjs", "src/*.mjs"));
  assert.ok(matchSpecTag("完成结算任务", "结算"));
  assert.ok(!matchSpecTag("完成结算任务", "结"));
  assert.ok(matchSpecTag("review API!", "Api"));
  assert.ok(!matchSpecTag("update rapidly", "Api"));
  const result = assemble(dir, { rawPrompt: "编辑 `src/b.mjs` 并结算 Router", selection: specSelection({ targetPaths: ["src\\a.mjs", "../oops.mjs"], specIds: ["missing"] }) }).full;
  assert.ok(result.prompt.startsWith('<agent_tower_specs v="1">'));
  assert.ok(result.prompt.endsWith("原始任务"));
  assert.ok(result.prompt.includes("&lt;/agent_tower_specs>"));
  assert.equal(result.meta.deliveredCount, 2);
  assert.equal(result.meta.items.find(spec => spec.id === "chosen").reason, "target_path");
  assert.equal(result.meta.items.some(spec => spec.kind === "trellis"), false);
  assert.ok(result.meta.warnings.some(warning => warning.code === "SPEC_NOT_FOUND"));
  assert.ok(result.meta.warnings.some(warning => warning.code === "INVALID_TARGET_PATH"));
  assert.equal(assemble(dir, { role: "advisor", selection: specSelection({ specIds: ["chosen"] }) }).full.meta.deliveredCount, 0);
  assert.equal(assemble(dir, { role: "commander" }).full.meta.pluginDelivered, false);
}));

test("目录与文件链接拒绝读取，空白初始化只写插件镜像并保留用户规范", () => withProjectSandbox("spec-safe-fs", async dir => {
  const origin = path.join(dir, "origin");
  card(origin, "coding", "unsafe", "tags: [secret]", "DO NOT READ");
  write(origin, ".agent-tower/docs/evolution/INDEX.md", "secret");
  const linked = path.join(dir, "linked");
  fs.mkdirSync(path.join(linked, ".agent-tower"), { recursive: true });
  fs.symlinkSync(origin, path.join(linked, specRoot), process.platform === "win32" ? "junction" : "dir");
  assert.equal(projectSpecStatus(linked).counts.total, 0);
  assert.ok(projectSpecStatus(linked).warnings.some(warning => warning.code === "UNSAFE_SPEC_PATH"));
  assert.equal(hasEvolutionIndex(linked), false);
  const cwd = project(dir, "repo");
  const previous = "0.2.8", next = "0.2.9";
  materializeProjectSpecs(cwd, previous);
  const userFiles = [`${specRoot}/INDEX.md`, specPath("business", "biz"), specPath("coding", "code")];
  for (const rel of userFiles) write(cwd, rel, `human ${rel}`);
  const before = userFiles.map(rel => [rel, fs.readFileSync(path.join(cwd, rel), "utf8")]);
  assert.equal(projectSpecStatus(cwd, { version: next }).pluginMirrorUpToDate, false);
  write(cwd, `${specRoot}/00-plugin/executor.md`, "stale mirror");
  const upgraded = materializeProjectSpecs(cwd, next);
  assert.deepEqual(upgraded.createdPaths, []);
  assert.ok(upgraded.refreshedPaths.includes(`${specRoot}/00-plugin/executor.md`));
  assert.deepEqual(userFiles.map(rel => [rel, fs.readFileSync(path.join(cwd, rel), "utf8")]), before);
  assert.equal(projectSpecStatus(cwd, { version: next }).pluginMirrorUpToDate, true);
  const blank = project(dir, "blank");
  const o = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog });
  try {
    const status = await o.handleRpc("listProjectSpecs", { cwd: blank });
    assert.equal(status.initialized, false);
    assert.equal(fs.existsSync(path.join(blank, ".agent-tower")), false);
    await assert.rejects(o.handleRpc("initProjectSpecs", { cwd: blank }), { code: "SPEC_DISABLED_FOR_PROJECT" });
    await o.handleRpc("specCuration", { action: "setEnabled", cwd: blank, enabled: true });
    assert.equal(fs.existsSync(path.join(blank, ".agent-tower")), false);
    assert.equal((await o.handleRpc("initProjectSpecs", { cwd: blank })).status.pluginMirrorUpToDate, true);
  } finally { await o.shutdown(); }
}));

test("预算降级、readPaths 强弱命中与快测精确词干", () => withProjectSandbox("spec-navigation", dir => {
  const cwd = project(dir, "repo");
  card(cwd, "coding", "reference", "scopes: [src/ref.mjs]", "REFERENCE_BODY");
  card(cwd, "coding", "strong", "scopes: [src/main.mjs]", "STRONG_BODY");
  card(cwd, "coding", "weak", "required: true\ntags: [touchpoint]", "WEAK_BODY");
  card(cwd, "coding", "large-a", "required: true\nsummary: budget", "规".repeat(2500));
  card(cwd, "coding", "large-b", "required: true\nsummary: budget", "规".repeat(2500));
  card(cwd, "coding", "oversize", "required: true\nsummary: budget", "规".repeat(5462));
  const outside = write(dir, "outside/ref.mjs", "outside");
  fs.symlinkSync(path.dirname(outside), path.join(cwd, "linked"), process.platform === "win32" ? "junction" : "dir");
  const selectionInput = { targetPaths: ["src/main.mjs"], readPaths: ["./src\\ref.mjs", "src/ref.mjs", "linked/ref.mjs", ".agent-tower/councils/secret.md", outside] };
  const selection = specSelection(selectionInput, { cwd });
  assert.deepEqual(selection.readPaths, ["src/ref.mjs"]);
  const result = assemble(cwd, { rawPrompt: "查看 src/ref.mjs，检查 touchpoint", selection: selectionInput, review: { changedPaths: ["src/main.mjs"] } }).full;
  assert.match(result.prompt, /\[READ-ONLY REFERENCES\] "src\/ref\.mjs"/);
  assert.equal(result.meta.items.find(item => item.id === "reference").tier, "summary");
  assert.equal(result.meta.items.find(item => item.id === "strong").tier, "inline");
  assert.equal(result.meta.items.find(item => item.id === "weak").tier, "summary");
  assert.ok(result.meta.warnings.some(warning => warning.code === "INVALID_READ_PATH"));
  const budget = assemble(cwd, { selection: specSelection({ specIds: ["large-a", "large-b", "oversize"] }), transport: "argv" }).full;
  assert.equal(budget.meta.degradedRequiredCount, 3);
  assert.ok(budget.meta.warnings.some(warning => warning.code === "REQUIRED_BUDGET_DEGRADED"));
  write(cwd, "scripts/test.mjs", "");
  write(cwd, "tests/unit/router.test.mjs", "");
  write(cwd, "tests/integration/router-extra.test.mjs", "");
  write(cwd, "tests/unit/z-priority.test.mjs", "");
  write(cwd, "tests/unit/a-low.test.mjs", "");
  card(cwd, "coding", "tests", 'required: true\nscopes: ["src/**"]\ntests: ["z-priority", "a-low"]', "红线");
  const quick = assemble(cwd, { selection: { targetPaths: ["src/router.mjs"] } }).full;
  assert.match(quick.prompt, /关联快测：node scripts\/test\.mjs router z-priority a-low/);
  assert.doesNotMatch(quick.prompt, /router-extra/);
  assert.doesNotMatch(assemble(cwd, { role: "advisor", selection: { targetPaths: ["src/router.mjs"] } }).full.prompt, /关联快测/);
}));

test("演进召回保留新旧指针，relay 仅在显式目标命中时发 120B 紧凑行", () => withProjectSandbox("evolution-recall", dir => {
  const index = write(dir, ".agent-tower/docs/evolution/INDEX.md", [
    "| Version | Topic | Keywords | Archive |", "| --- | --- | --- | --- |",
    `| v1.1 | 修订${"安全".repeat(70)} | widget | [新案](./new.md) |`,
    "| v1.0 | 旧案 | widget | [旧案](./old.md) |",
  ].join("\n"));
  const rows = (options = {}) => assemble(dir, { rawPrompt: "widget", ...options }).full.prompt.split("\n").filter(line => line.startsWith("|"));
  const both = rows();
  assert.equal(both.length, 2);
  assert.ok(bytes(both.join("\n")) + 1 <= 500);
  assert.match(both[0], /v1\.1.*….*\.\/new\.md/);
  assert.match(rows({ rawPrompt: "v1.0" })[0], /v1\.0.*\.\/old\.md/);
  const relay = rows({ orchestrationMode: "relay", selection: { targetPaths: ["src/widget.js"] } });
  assert.equal(relay.length, 1);
  assert.ok(bytes(relay[0]) + 1 <= 120);
  assert.doesNotMatch(relay[0], /�/u);
  assert.equal(rows({ orchestrationMode: "relay", selection: { readPaths: ["src/widget.js"] } }).length, 0);
  assert.ok(fs.existsSync(index));
}));

test("规范账本仅确认真实消费，更新、废止、跨引擎与孤儿回收不串账", () => withProjectSandbox("spec-ledger", async dir => {
  const cwd = project(dir, "repo");
  const file = card(cwd, "coding", "route", "scopes: [src/**]", "original rule");
  const o = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog });
  o.db.saveSettings({ defaultOrchestrationMode: "complex", defaultProjectEnabled: true, defaultExternalSessionVisible: true });
  const prompts = [];
  let session = "session-a";
  o.engineManager.runTurn = options => {
    const id = options.nativeSessionId || session;
    options.onEvent({ type: "session_bound", nativeSessionId: id, resumed: Boolean(options.nativeSessionId) });
    prompts.push(String(options.prompt));
    return { result: Promise.resolve({ status: "completed", assistantText: "done", nativeSessionId: id }) };
  };
  const ledger = provider => {
    const db = new DatabaseSync(path.join(cwd, ".agent-tower/conversations/tower.sqlite"), { readOnly: true });
    try { return db.prepare("SELECT spec_key, tier FROM spec_ledger WHERE provider=? ORDER BY spec_key").all(provider); }
    finally { db.close(); }
  };
  try {
    await o.setConversationPolicy({ conversationId: "root", workspace: cwd, orchestrationMode: "complex" });
    const first = await o.delegateTask({ cwd, conversationId: "root", task: "原始任务", targetPaths: ["src/app.mjs"], presetKey: "executor_codex", mode: "wait" });
    assert.equal(first.status, "completed", JSON.stringify(first));
    assert.match(prompts[0], /original rule/);
    assert.equal(o.db.getRun(first.runId).prompt, "原始任务");
    assert.equal(o.db.listTurnItems({ threadId: first.threadId, runId: first.runId }).find(item => item.type === "user_message").text, "原始任务");
    assert.equal(o.db.getRun(first.runId).meta.injectedSpecs.ledgerState, "acknowledged");
    assert.deepEqual(ledger("codex").map(row => row.spec_key), ["coding/route", "plugin/executor"]);
    const duplicate = await o.sendToThread({ threadId: first.threadId, message: "duplicate", specIds: ["route"], wait: true });
    assert.equal(prompts.at(-1), "duplicate");
    assert.equal(o.db.getRun(duplicate.runId).meta.injectedSpecs.reusedCount, 1);
    write(cwd, specPath("coding", "route"), "---\nid: route\nscopes: [src/**]\n---\nchanged rule");
    await o.sendToThread({ threadId: first.threadId, message: "changed", specIds: ["route"], wait: true });
    assert.match(prompts.at(-1), /changed rule/);
    session = "session-b";
    await o.sendToThread({ threadId: first.threadId, message: "cross engine", presetKey: "executor_claude", specIds: ["route"], wait: true });
    assert.equal(ledger("claude-code").length, 2);
    fs.unlinkSync(file);
    await o.sendToThread({ threadId: first.threadId, message: "revoke", specIds: ["route"], wait: true });
    assert.match(prompts.at(-1), /【规范已废止】coding\/route/);
    assert.equal(ledger("claude-code").find(row => row.spec_key === "coding/route").tier, "revoked");
    await o.sendToThread({ threadId: first.threadId, message: "after revoke", specIds: ["route"], wait: true });
    assert.doesNotMatch(prompts.at(-1), /【规范已废止】/);
    const db = openOrchestratorDb(path.join(cwd, ".agent-tower/conversations/tower.sqlite"));
    try {
      db.specLedger.acknowledge({ provider: "codex", sessionId: "orphan", runId: first.runId, threadId: first.threadId, injectedSpecs: {}, delivered: [{ key: "coding/orphan", sha256: "s", tier: "inline" }] });
      const sql = new DatabaseSync(path.join(cwd, ".agent-tower/conversations/tower.sqlite"));
      sql.prepare("UPDATE spec_ledger SET updated_at=? WHERE native_session_id='orphan'").run(Date.now() - 25 * 60 * 60 * 1000);
      sql.close();
      db.checkpoint();
      assert.equal(db.specLedger.read("codex", "orphan").size, 0);
    } finally { db.close(); }
  } finally { await o.shutdown(); }
}));

test("主会话目录卡有界且只读，压缩后重发而空白项目零写盘", () => withProjectSandbox("direct-context", async dir => {
  const cwd = project(dir, "repo"), blank = project(dir, "blank");
  card(cwd, "business", "multi", "title: 对账红线\nrequired: true\nscopes: [a.mjs, b.mjs, c.mjs, d.mjs]\nsummary: PRIVATE_SUMMARY", "PRIVATE_BODY");
  write(cwd, ".agent-tower/docs/ROADMAP.md", "ROADMAP_SECRET");
  write(cwd, ".agent-tower/docs/evolution/INDEX.md", "EVOLUTION_SECRET");
  const o = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog });
  try {
    const sync = (params = {}) => o.getConversationPolicy({ conversationId: "root", workspace: cwd, syncHostPlaybook: true, ...params }).playbookInject;
    const first = sync({ initialNumSteps: 5 });
    assert.match(first, /^<agent_tower_project_context sha="[0-9a-f]+">/);
    assert.match(first, /business\/multi/);
    assert.match(first, /docs\/ROADMAP\.md[\s\S]+docs\/evolution\/INDEX\.md/);
    assert.doesNotMatch(first, /PRIVATE_|_SECRET|agent_tower_mode/);
    assert.ok(bytes(first) <= 1536);
    assert.equal(sync({ initialNumSteps: 5 }), null);
    assert.match(sync({ initialNumSteps: 1 }), /business\/multi/);
    card(cwd, "business", "multi", "title: 对账红线\nrequired: true\nscopes: [a.mjs]", "new body");
    assert.match(sync({ initialNumSteps: 6 }), /business\/multi/);
    assert.equal(sync({ conversationId: "blank", workspace: blank }), null);
    assert.equal(fs.existsSync(path.join(blank, ".agent-tower")), false);
    assert.equal(fs.existsSync(path.join(cwd, `${specRoot}/INDEX.md`)), false);
  } finally { await o.shutdown(); }
}));

test("规划快照一次读取，续聊只跳过已确认正文且 argv 超预算降级", () => withProjectSandbox("plan-budget", dir => {
  const cwd = project(dir, "repo");
  const planPath = ".agent-tower/plans/task.md";
  const file = write(cwd, planPath, "PLAN_BODY\n- [ ] checklist");
  const planDoc = readPlanDocument({ cwd, planPath });
  assert.throws(() => assemblePlanPrompt({ cwd, planPath: "../outside.md" }), { code: "PLAN_PATH_REJECTED" });
  const db = openOrchestratorDb(path.join(dir, "spec.sqlite"));
  try {
    db.upsertThread({ id: "thread", workspace: cwd, role: "executor", provider: "codex" });
    const run = { id: "run", threadId: "thread", provider: "codex", prompt: "RAW_TASK", meta: { planPath } };
    db.upsertRun(run);
    db.specLedger.acknowledge({ provider: "codex", sessionId: "old", runId: "run", threadId: "thread", injectedSpecs: {}, delivered: [{ key: "plan/task", sha256: planDoc.sha256, tier: "inline" }] });
    const turn = createSpecsModule({ db: { ...db, isProjectSpecEnabled: () => true, getProjectSpec: () => ({}) } }).prepareTurn({ thread: db.getThread("thread"), run, cwd, expectedSessionId: "old" });
    assert.doesNotMatch(turn.deltaPrompt, /PLAN_BODY/);
    assert.match(turn.freshSessionPrompt, /PLAN_BODY/);
    assert.equal(turn.sessionPrompt.forSession(false), turn.freshSessionPrompt);
  } finally { db.close(); }
  write(cwd, planPath, `- [ ] ${"大".repeat(470)}\n最后一条检查`);
  const degraded = createSpecsModule({ db: { isProjectSpecEnabled: () => true, getProjectSpec: () => ({}), upsertRun() {}, upsertTurnItem() {} } }).prepareTurn({
    thread: { id: "thread", workspace: cwd, role: "executor" }, run: { id: "run2", prompt: "RAW_TASK", meta: { planPath } }, cwd, transport: "argv",
  });
  assert.ok(degraded.deltaPrompt.includes(file));
  assert.doesNotMatch(degraded.deltaPrompt, /最后一条检查|<agent_tower_plan/);
}));

test("脚手架快路跳过镜像正文，删除后自愈且保持快测与静态 check", t => withProjectSandbox("scaffold-check", async dir => {
  const cwd = project(dir, "repo");
  card(cwd, "coding", "style", "title: 示例规范");
  syncProjectSpecScaffold(cwd, "0.3.0");
  const mirror = path.join(cwd, `${specRoot}/00-plugin/executor.md`);
  const index = path.join(cwd, `${specRoot}/INDEX.md`);
  for (const file of [mirror, index]) {
    fs.unlinkSync(file);
    syncProjectSpecScaffold(cwd, "0.3.0");
    assert.equal(fs.existsSync(file), true);
  }
  assert.match(fs.readFileSync(index, "utf8"), /style\.md/);
  write(dir, "package.json", JSON.stringify({ type: "commonjs" }));
  write(dir, "valid.mjs", "export const answer = 42;\n");
  write(dir, "preload.js", "module.exports = { loaded: true };\n");
  assert.equal(check(dir), 2);
  const broken = write(dir, "broken.mjs", "const = ;\n");
  assert.throws(() => check(dir), /broken\.mjs/);
  assert.ok(fs.existsSync(broken));
  fs.unlinkSync(broken);
  const legacyTest = write(dir, "tests/unit/v099-legacy.test.mjs", "export {};\n");
  assert.throws(() => check(dir), /禁止新建版本号命名测试文件/);
  fs.unlinkSync(legacyTest);
  if (fs.existsSync(path.join(repoRoot, specRoot))) {
    const status = projectSpecStatus(repoRoot, { specLimits: REPO_SPEC_LIMITS });
    assert.deepEqual(status.warnings, []);
    for (const spec of status.specs) assert.ok(spec.bytes <= REPO_SPEC_LIMITS.singleMaxKb * 1024);
  }
  for (const prefix of Object.values(ROLE_SYSTEM_PREFIXES)) assert.doesNotMatch(prefix, /v011-studio-responsive-theme|预挂载/);
}));

test("MCP Schema 预算、plan/readPaths 字段与 thread_read 瘦身", () => {
  assert.equal(MCP_TOOLS.length, 17);
  const tool = name => MCP_TOOLS.find(item => item.name === name);
  const delegate = tool("delegate_task").inputSchema.properties;
  for (const key of ["planPath", "readPaths", "continueSession", "includeReport"]) assert.ok(delegate[key], key);
  assert.equal(delegate.continueSession.default, false);
  assert.equal(delegate.includeReport.default, true);
  assert.deepEqual(tool("spec_curation").inputSchema.required, ["action", "cwd"]);
  assert.deepEqual(tool("spec_curation").inputSchema.properties.action.enum, ["begin", "submit"]);
  assert.deepEqual(tool("thread_queue").inputSchema.properties.action.enum, ["list", "read", "enqueue", "edit", "cancel", "reorder", "promote_to_steer", "clear"]);
  assert.ok(bytes(JSON.stringify(MCP_TOOLS)) <= 16500);
  const hotBytes = ["delegate_task", "delegate_parallel_batch", "review_code"].reduce((sum, name) => sum + bytes(JSON.stringify(tool(name))), 0);
  assert.ok(hotBytes <= 10500);
  const big = "长".repeat(3000);
  const slim = slimMcpPayload("thread_read", { recentRuns: Array.from({ length: 9 }, (_, i) => ({ id: `r${i}`, prompt: big, assistantText: big, meta: { big } })),
    queue: [{ id: "q", text: big, queuePosition: 1 }], thread: { queue: [{ id: "q", text: big }], currentRun: { prompt: big } }, memberPool: {} });
  assert.equal(slim.recentRuns.length, 5);
  assert.ok(slim.recentRuns.every(run => !("prompt" in run) && !("meta" in run)));
  assert.ok(bytes(JSON.stringify(slim)) < 8192);
  assert.equal(slim.thread.queue, undefined);
  assert.equal(slim.thread.queueCount, 1);
  assert.equal(slim.thread.currentRun.prompt, undefined);
  assert.equal(slim.memberPool, undefined);
});
