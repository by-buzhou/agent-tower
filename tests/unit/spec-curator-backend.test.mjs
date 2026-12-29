import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { isMainThread, workerData } from "node:worker_threads";
import { buildInitialRosterFromProbe, mergeActivePresets } from "../../core/catalog.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { preflight } from "../../core/orchestrator/specs.mjs";
import {
  ROLE_SYSTEM_PREFIXES, assembleSpecPrompt, pluginSpec, readProjectSpecs,
} from "../../core/spec-context.mjs";
import { offlineCatalog, project, REPO_SPEC_LIMITS } from "../helpers/fixtures.mjs";
import { runTestWorker, within } from "../helpers/process.mjs";
import { runsRoot, withProjectSandbox } from "../helpers/sandbox.mjs";

const specRoot = ".agent-tower/spec";
const business = `${specRoot}/01-business/rule.md`;
const coding = `${specRoot}/02-coding/check.md`;
const markdown = (id, body, extra = "") => `---\nid: ${id}\ntitle: ${id}\n${extra}---\n${body}\n`;
const write = (root, rel, contents) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
};
const report = data => `梳理结果\n\n\`\`\`agent-tower-spec-proposal\n${JSON.stringify(data)}\n\`\`\`\n`;
const none = report({ status: "no_change", reason: "无需改动" });
const draft = (...changes) => report({ status: "propose", summary: "规则更新", changes });
const document = (action, rel, content) => ({ action, path: rel, why: "长期规则", changeSummary: "调整", mergedOrRemoved: "合并旧文", impactAndTests: "验证", content });
const completed = assistantText => ({ status: "completed", assistantText, nativeSessionId: "curator-fixture-session" });
const cases = [];
const specTest = (name, fn) => cases.push({ name, fn });
function plainProject(base, name) {
  const target = path.join(base, name);
  fs.mkdirSync(target, { recursive: true });
  return target;
}
function open(dir, root) {
  const tower = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: root, catalogLoader: offlineCatalog });
  tower.db.saveSettings({ defaultSpecEnabled: true, defaultProjectEnabled: true });
  return tower;
}
function driver(o, result) {
  const calls = [];
  o.engineManager.runTurn = options => {
    calls.push(options);
    return { result: Promise.resolve().then(() => result(options)), cancel: async () => {}, forceKill: async () => {} };
  };
  return calls;
}
function nextAutoCuration(o, workspace) {
  return new Promise(resolve => {
    const stop = o.subscribe(event => {
      if (event.type === "spec_curation_updated" && event.curation.lastNoChange?.triggerSource === "auto" &&
          (!workspace || path.resolve(event.workspace) === path.resolve(workspace))) {
        stop();
        resolve(event);
      }
    });
  });
}

specTest("维护官角色卡独家注入、预填阵容与窄 argv 预算", () => withProjectSandbox("c-card", dir => {
  write(dir, business, markdown("rule", "PROJECT_SPEC_ONLY", "roles: [curator]\nscopes: ['**']\n"));
  write(dir, ".trellis/spec/rule.md", markdown("rule", "TRELLIS_ONLY", "roles: [curator]\n"));
  const card = pluginSpec("curator", { withEvolution: true });
  assert.ok(bytes(ROLE_SYSTEM_PREFIXES.curator) <= 1350);
  assert.ok(card.bytes <= 1536);
  assert.match(card.body, /【盲测四问】[\s\S]*【容量置换】[\s\S]*One-In-One-Out/);
  assert.doesNotMatch(card.body, /councils|HYGIENE|ROADMAP ISOLATION|GOVERNANCE BOUNDARY/);
  const options = { cwd: dir, inventory: readProjectSpecs(dir), role: "curator", rawPrompt: "rule", dynamicPrompt: "task", selection: { specIds: ["rule"], targetPaths: [business] } };
  const { full } = assembleSpecPrompt(options);
  assert.deepEqual(full.meta.items.map(item => item.key), ["plugin/curator"]);
  assert.doesNotMatch(full.prompt, /PROJECT_SPEC_ONLY|TRELLIS_ONLY|冷启动建规指南/);
  write(dir, ".agent-tower/docs/evolution/INDEX.md", "| 版本 | 关键模块与检索关键词 |\n| --- | --- |\n| v1.0.0 | rule |");
  const withIndex = assembleSpecPrompt(options).full.prompt;
  assert.equal(withIndex.match(/^\[EVOLUTION INDEX\]$/gm)?.length, 1);
  assert.doesNotMatch(withIndex, /\[EVOLUTION MATCHES\]/);
  const argv = assembleSpecPrompt({ ...options, transport: "argv" }).full;
  assert.ok(bytes(argv.prompt) <= 2048);
  const exactTask = options.dynamicPrompt + "x".repeat(2048 - bytes(argv.prompt));
  assert.equal(bytes(assembleSpecPrompt({ ...options, transport: "argv", dynamicPrompt: exactTask }).full.prompt), 2048);
  assert.throws(() => assembleSpecPrompt({ ...options, transport: "argv", dynamicPrompt: exactTask + "x" }), { code: "CURATOR_ARGV_BUDGET_EXCEEDED" });
  const available = { command: "fixture", resolvedPath: "fixture" };
  const { presets, modeProfiles } = buildInitialRosterFromProbe({ binaries: { codex: available, "claude-code": available, "kimi-code": available, antigravity: available } });
  assert.deepEqual(modeProfiles.complex.curator.enabledKeys.sort(), ["curator_claude", "curator_codex", "curator_kimi"]);
  assert.equal(presets.curator_codex.permissionMode, "read-only");
  assert.equal(presets.curator_claude.permissionMode, "plan");
  assert.deepEqual(Object.values(mergeActivePresets({ curator_agy: { group: "curator", provider: "antigravity" } }).curator_agy).length > 0, true);
}));
function bytes(value) { return Buffer.byteLength(value, "utf8"); }

specTest("预检识别提案态、待办、失效与越界链接，同批变更可安全确认", () => withProjectSandbox("c-preflight", async dir => {
  const root = project(dir, "root");
  write(root, "docs/guide.md", "# section");
  write(root, coding, markdown("check", "old"));
  const good = [
    document("create", business, markdown("rule", "[指南](../../../docs/guide.md#section) [同批](../02-coding/check.md)")),
    document("update", coding, markdown("check", "[业务](../01-business/rule.md)")),
  ];
  assert.deepEqual(preflight(root, good, REPO_SPEC_LIMITS).flatMap(change => change.preflightIssues), []);
  const bad = [document("create", business, markdown("rule", "## Migration Plan\n- [ ] 待办\n[缺失](missing.md)\n[越界](../../../../outside.md)\n[同批删除](../02-coding/check.md)")), document("delete", coding)];
  const checked = preflight(root, bad, REPO_SPEC_LIMITS);
  assert.equal(checked[0].preflightOk, false);
  assert.match(checked[0].preflightIssues.join("\n"), /提案态 H2 标题[\s\S]*未勾选的任务项[\s\S]*失效的相对链接[\s\S]*相对链接越界/);
  assert.ok(checked[0].preflightIssues.some(issue => issue.includes("同批删除目标")));
  if (fs.existsSync(path.join(runsRoot(), "..", "..", specRoot))) {
    const repo = path.resolve(runsRoot(), "..", "..");
    const current = ["01-business", "02-coding"].flatMap(category => fs.readdirSync(path.join(repo, specRoot, category), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith(".md"))
      .map(entry => document("update", `${specRoot}/${category}/${entry.name}`, fs.readFileSync(path.join(repo, specRoot, category, entry.name), "utf8"))));
    assert.deepEqual(preflight(repo, current, REPO_SPEC_LIMITS).flatMap(change => change.preflightIssues), []);
  }
}));

specTest("提案跨重启保留，CAS 整组冲突、重拟与确认落盘", () => withProjectSandbox("c-cas", async dir => {
  const root = project(dir, "root"), args = { cwd: root, conversationId: "curator-proposals" };
  const previous = markdown("rule", "old");
  write(root, business, previous);
  write(root, "tests/unit/existing.test.mjs", "");
  let o = open(dir, root);
  try {
    driver(o, () => completed(draft(document("update", business, markdown("rule", "new", "tests: [existing]\n")), document("create", coding, markdown("check", "first")))));
    const { curation } = await o.specCuration({ ...args, action: "trigger", mode: "wait" });
    const first = curation.pendingProposal;
    assert.equal(first.status, "pending");
    assert.equal(first.changes[0].oldContent, previous);
    assert.match(first.changes[0].diffPreview, /-old[\s\S]*\+new/);
    assert.equal(first.changes[0].baseSha256.length, 64);
    await o.shutdown();
    o = open(dir, root);
    assert.equal((await o.specCuration({ ...args, action: "status" })).curation.pendingProposal.id, first.id);
    write(root, business, markdown("rule", "external edit"));
    await assert.rejects(o.specCuration({ ...args, action: "confirm", proposalId: first.id }), { code: "SPEC_PROPOSAL_CONFLICT" });
    assert.equal(fs.existsSync(path.join(root, coding)), false);
    assert.match(fs.readFileSync(path.join(root, business), "utf8"), /external edit/);
    const calls = driver(o, () => completed(draft(document("delete", business), document("create", coding, markdown("check", "final")))));
    const revised = await o.specCuration({ ...args, action: "revise", proposalId: first.id, feedback: "合并到工程规范" });
    assert.equal(revised.threadId, first.threadId);
    assert.equal(calls[0].nativeSessionId, undefined);
    assert.equal(calls[0].ephemeral, true);
    assert.match(calls[0].prompt, /\[Local Continuation Context\][\s\S]*Latest Conclusion/);
    const current = (await o.specCuration({ ...args, action: "status" })).curation;
    assert.equal(current.recentProposals.find(item => item.id === first.id).status, "superseded");
    assert.equal((await o.specCuration({ ...args, action: "confirm", proposalId: current.pendingProposal.id })).status, "applied");
    assert.equal(fs.existsSync(path.join(root, business)), false);
    assert.match(fs.readFileSync(path.join(root, `${specRoot}/INDEX.md`), "utf8"), /02-coding\/check\.md/);
    driver(o, () => completed(draft(document("create", business, markdown("rule", "x".repeat(2049), "roles: [curator, ghost_role]\ntests: [missing]\n")))));
    const invalid = (await o.specCuration({ ...args, action: "trigger", mode: "wait" })).curation.recentProposals[0];
    assert.equal(invalid.status, "invalid");
    assert.match(invalid.changes[0].preflightIssues.join(" "), /2048 B.*curator.*ghost_role.*missing/);
    assert.equal((await o.specCuration({ ...args, action: "dismiss", proposalId: invalid.id })).proposal.status, "dismissed");
  } finally { await o.shutdown(); }
}));

specTest("整组写入失败恢复原文，原提案可重试", () => withProjectSandbox("c-rollback", async dir => {
  const root = project(dir, "root"), o = open(dir, root);
  const original = markdown("rule", "old");
  write(root, business, original);
  write(root, coding, markdown("check", "old check"));
  driver(o, () => completed(draft(document("update", business, markdown("rule", "new")), document("update", coding, markdown("check", "new check")))));
  try {
    const launched = await o.specCuration({ cwd: root, action: "trigger", mode: "wait" });
    const proposalId = launched.curation.pendingProposal.id;
    const confirm = { cwd: root, action: "confirm", proposalId };
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => { if (to === path.join(root, coding)) throw new Error("injected rename failure"); return rename(from, to); };
    try { await assert.rejects(o.specCuration(confirm), /injected rename failure/); }
    finally { fs.renameSync = rename; }
    assert.equal(fs.readFileSync(path.join(root, business), "utf8"), original);
    assert.deepEqual(fs.readdirSync(path.join(root, `${specRoot}/01-business`)), ["rule.md"]);
    assert.equal((await o.specCuration({ cwd: root, action: "status" })).curation.pendingProposal.id, proposalId);
    assert.equal((await o.specCuration(confirm)).proposal.status, "applied");
  } finally { await o.shutdown(); }
}));

specTest("规范归档拒绝链接，恢复校验摘要与冲突且不覆盖活动文件", () => withProjectSandbox("c-archive", async dir => {
  const root = project(dir, "root"), o = open(dir, root);
  const act = action => o.specCuration({ action, workspace: root });
  const original = markdown("check", "original");
  const active = write(root, coding, original);
  const archived = path.join(root, ".agent-tower", "spec-archive", "02-coding", "check.md");
  const link = path.join(path.dirname(active), "link");
  try {
    fs.symlinkSync(plainProject(dir, "outside"), link, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(act("archive"), /Linked path refused/);
    assert.equal(fs.readFileSync(active, "utf8"), original);
    if (process.platform === "win32") fs.rmdirSync(link);
    else fs.unlinkSync(link);
    assert.equal((await act("archive")).curation.specEnabled, false);
    fs.writeFileSync(archived, "tampered");
    await assert.rejects(act("restore"), { code: "SPEC_ARCHIVE_CORRUPTED" });
    assert.ok(!fs.existsSync(active));
    fs.writeFileSync(archived, original);
    write(root, coding, "newer");
    await assert.rejects(act("restore"), { code: "SPEC_RESTORE_CONFLICT" });
    assert.equal(fs.readFileSync(active, "utf8"), "newer");
    fs.unlinkSync(active);
    assert.equal((await act("restore")).curation.specEnabled, false);
    assert.equal(fs.readFileSync(active, "utf8"), original);
    assert.ok(!fs.existsSync(archived));
  } finally { await o.shutdown(); }
}));

specTest("原生宿主未 isSettled 阻断，收尾后触发且不串轮次", () => withProjectSandbox("c-host-settled", async dir => {
  const root = project(dir, "root"), appDataDir = plainProject(dir, "host"), o = open(dir, root);
  const conversationId = "11111111-1111-4111-8111-111111111111";
  const params = { cwd: root, workspace: root, appDataDir, conversationId };
  const transcript = `brain/${conversationId}/.system_generated/logs/transcript.jsonl`;
  const step = (type, step_index, extra) => JSON.stringify({ type, step_index, created_at: new Date().toISOString(), ...extra }) + "\n";
  write(appDataDir, transcript, step("USER_INPUT", 1, { content: "work" }) + step("PLANNER_RESPONSE", 2, { status: "DONE", tool_calls: [{ name: "read_file", args: { path: "a" } }] }));
  const calls = driver(o, options => completed(options.prompt.includes("[ROLE: SPEC CURATOR]") ? none : "done"));
  try {
    await o.setConversationPolicy({ ...params, orchestrationMode: "complex" });
    o.db.saveSettings({ scope: "project", workspace: root, modeProfiles: { complex: { curator: { preferredKey: null } } } });
    await o.specCuration({ ...params, action: "setAuto", autoTrigger: true });
    await o.getBootstrap(params);
    await o.delegateTask({ ...params, presetKey: "executor_codex", task: "inspect", mode: "wait" });
    assert.equal(calls.length, 1);
    fs.appendFileSync(path.join(appDataDir, transcript), step("GENERIC", 3, { status: "DONE", content: "read" }) + step("PLANNER_RESPONSE", 4, { status: "DONE", content: "finished", tool_calls: [] }));
    const auto = nextAutoCuration(o);
    await o.getBootstrap(params);
    await within(auto, 3000, "settled host auto-curation");
    assert.equal(calls.length, 2);
    assert.match(calls[1].prompt, /SPEC CURATOR/);
    assert.equal(o.db.getSettings(root).modeProfiles.complex.curator.preferredKey, null);
    await o.getConversationPolicy({ ...params, syncHostPlaybook: true });
    await o.delegateTask({ ...params, presetKey: "executor_codex", task: "second turn", mode: "wait" });
    await o.getBootstrap(params);
    assert.equal(calls.length, 3, "上一轮已完结转录不得提前放行新一轮");
    const next = nextAutoCuration(o);
    fs.appendFileSync(path.join(appDataDir, transcript), step("USER_INPUT", 5, { content: "again" }) + step("PLANNER_RESPONSE", 6, { status: "DONE", content: "finished again", tool_calls: [] }));
    await o.getBootstrap(params);
    await within(next, 3000, "fresh transcript settles second turn");
    assert.match(calls[3].prompt, /SPEC CURATOR/);
  } finally { await o.shutdown(); }
}));

specTest("驻留 Swarm 成员按新黑板水位结算，旧回复不串票", () => withProjectSandbox("c-native-swarm", async dir => {
  const cwd = plainProject(dir, "root"), appDataDir = plainProject(dir, "host");
  const o = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog,
    hostWakeSender: async () => ({ ok: true }) });
  o.db.saveSettings({ defaultSpecEnabled: true, defaultProjectEnabled: true });
  const conversationId = "de300000-1111-4111-8111-111111111111", child = "de400000-1111-4111-8111-111111111111";
  const args = { cwd, workspace: cwd, conversationId, appDataDir };
  const systemDir = `brain/${conversationId}/.system_generated`;
  const putRoster = (name, wake_mode) => write(appDataDir, `${systemDir}/swarm/members.json`, JSON.stringify({ members: {
    coordinator: { role: "coordinator", conversation_id: conversationId }, [name]: { role: "worker", conversation_id: child, wake_mode, applied_model: "gemini-4-argon" },
  } }));
  const board = (seq, name, status) => JSON.stringify({ seq, agent: name, time: new Date().toISOString(), text: `@coordinator [done] ${status}` }) + "\n";
  const curate = (action, extra = {}) => o.specCuration({ ...args, action, ...extra });
  write(appDataDir, `${systemDir}/logs/transcript.jsonl`, stepLine("USER_INPUT", 1, "work") + stepLine("PLANNER_RESPONSE", 2, "completed"));
  o.updateHostContext({ appDataDir });
  try {
    await o.saveSettings({ presets: { curator_agy: { group: "curator", provider: "antigravity", model: "gemini-4-argon" } }, modeProfiles: { complex: { curator: { enabledKeys: ["curator_agy"] } } } });
    await o.getBootstrap(args);
    const started = await curate("trigger", { _standalone: true });
    assert.equal(started.hostAction.tool, "swarm");
    const gate = { ...args, hostToolName: "swarm", hostToolArgs: started.hostAction.args };
    assert.equal(o.getConversationPolicy(gate).curationTicketAllowed, true);
    const name = started.hostAction.args.name;
    putRoster(name, "manual");
    await o.getBootstrap(args);
    assert.equal((await curate("status")).curation.awaitingHost, false);
    putRoster(name, "mentions");
    const boardPath = `${systemDir}/swarm/board.jsonl`;
    const first = board(1, name, draft(document("create", business, markdown("rule", "swarm"))));
    write(appDataDir, boardPath, first);
    await o.getBootstrap(args);
    const proposal = (await curate("status")).curation.pendingProposal;
    assert.ok(proposal, JSON.stringify(o.db.getThread(`thr_native_${child}`)));
    assert.equal(proposal.runId, started.runId);
    const revision = await curate("revise", { proposalId: proposal.id, feedback: "按新要求核验" });
    assert.equal(revision.hostAction.tool, "post_message");
    await o.getBootstrap(args);
    write(appDataDir, boardPath, first + board(2, name, none));
    await o.getBootstrap(args);
    const state = (await curate("status")).curation;
    assert.equal(state.running, false);
    assert.equal(state.pendingProposal, null);
    assert.equal(state.lastNoChange.runId, revision.runId);
    await curate("setEnabled", { enabled: false });
    assert.equal(o.getConversationPolicy({ ...args, conversationId: child, syncHostPlaybook: true }).playbookInject, null);
    await curate("setEnabled", { enabled: true });
    assert.equal((await curate("trigger")).hostAction.tool, "post_message");
    putRoster(name, "manual");
    await o.getBootstrap(args);
    write(appDataDir, `${systemDir}/swarm/members.json`, JSON.stringify({ members: { coordinator: { role: "coordinator", conversation_id: conversationId } } }));
    await o.getBootstrap(args);
    assert.equal((await curate("status")).curation.running, false);
    assert.equal(fs.existsSync(path.join(dir, "control", "active-native-curators.json")), false);
  } finally { await o.shutdown(); }
}));
function stepLine(type, step_index, content) { return JSON.stringify({ type, step_index, content, status: "DONE", created_at: new Date().toISOString() }) + "\n"; }

if (isMainThread) {
  test("维护官后端领域契约", { concurrency: true }, async t => {
    await Promise.all(cases.map(({ name }, index) => t.test(name, () => runTestWorker(import.meta.url, index))));
  });
} else {
  await cases[workerData].fn();
}
