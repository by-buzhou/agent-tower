import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import {
  DEFAULT_ROLE_PRESETS, INLINE_PLAIN_REPORT_RULE, MODE_PLAYBOOK_REVISION,
  buildInitialRosterFromProbe, buildModePlaybook, modeRosterSummary,
} from "../../core/catalog.mjs";
import { ROLE_SYSTEM_PREFIXES, projectSpecStatus, readProjectSpecs } from "../../core/spec-context.mjs";
import { offlineCatalog, project } from "../helpers/fixtures.mjs";
import { repoRoot, runsRoot, withProjectSandbox } from "../helpers/sandbox.mjs";

// v0.2.4：主会话意图前置判定、阵容客观摘要与逐点内联白话汇报。
process.env.AGENT_TOWER_TEST_ROOT ??= runsRoot();
const OLD_REPORT_RULES = [/再附一段「白话解读」/, /双层汇报/, /专业说明 \+ (附通俗)?白话解读/, /专业说明与白话解读/, /合并把关 \+ 白话解读/];
const assertNoOldReportRule = (text, label) => {
  for (const pattern of OLD_REPORT_RULES) assert.doesNotMatch(text, pattern, `${label} 仍含旧段末白话解读指令：${pattern}`);
};

function tenMemberRoster() {
  const presets = { ...DEFAULT_ROLE_PRESETS,
    executor_extra: { group: "executor", provider: "codex", model: "gpt-6.2-sol", effort: "high", label: "额外执行", description: "负责脚本与数据迁移" },
    advisor_extra: { group: "advisor", provider: "kimi-code", model: "kimi-code/k3.1-pro", effort: "max", label: "额外军师" },
  };
  const group = name => Object.entries(presets).filter(([, p]) => p.group === name).map(([key]) => key);
  const modeProfiles = {
    relay: { executor: { enabledKeys: group("executor"), preferredKey: "executor_claude" } },
    complex: {
      advisor: { stageEnabled: true, enabledKeys: group("advisor") },
      executor: { enabledKeys: group("executor"), preferredKey: "executor_claude" },
      reviewer: { stageEnabled: true, enabledKeys: group("reviewer"), preferredKey: "reviewer" },
    },
  };
  const total = ["advisor", "executor", "reviewer"].reduce((sum, name) => sum + group(name).length, 0);
  return { presets, modeProfiles, total };
}

test("v0.2.4 三档 Playbook：自然融合白话取代段末白话解读，意图前置分流与上限池选人", () => {
  const { presets, modeProfiles, total } = tenMemberRoster();
  assert.equal(total, 10);
  assert.equal(MODE_PLAYBOOK_REVISION, 9);
  assert.match(INLINE_PLAIN_REPORT_RULE, /自然融合白话汇报/);
  const render = (orchestrationMode, profiles = modeProfiles, specEnabled) => buildModePlaybook({ orchestrationMode, presets, modeProfiles: profiles, presetRevision: 7, specEnabled });
  const direct = render("direct");
  const relay = render("relay");
  const complex = render("complex");
  for (const [mode, text] of Object.entries({ direct, relay, complex })) {
    assert.match(text, new RegExp(`^<agent_tower_mode mode="${mode}" rev="7">`));
    assert.match(text, /自然融合白话汇报/);
    assert.match(text, /取代/);
    assert.ok(text.includes(INLINE_PLAIN_REPORT_RULE), `${mode} 未内联汇报规则`);
    assertNoOldReportRule(text, mode);
  }
  // direct：保留 1~3 条硬拦截与队列冻结，放行内置功能型子 Agent，第 4 条为汇报规则。
  assert.match(direct, /1\. (?:严禁|请勿)调用 delegate_task.*内置 browser/);
  assert.match(direct, /2\. 即使用户在对话中点名某成员/);
  assert.match(direct, /3\. 当前会话待出队队列已冻结/);
  assert.match(direct, /\n4\. 自然融合白话汇报/);
  const closed = render("complex", { ...modeProfiles, complex: { ...modeProfiles.complex,
    advisor: { ...modeProfiles.complex.advisor, stageEnabled: false }, reviewer: { ...modeProfiles.complex.reviewer, stageEnabled: false } } });
  assert.match(relay, /L0 .*<=4核心文件\(不含单测\)0派直答、跑快检快测/);
  assert.match(relay, /L1 单域强耦合1人shared，禁拆源码与单测/);
  assert.doesNotMatch(relay, /<=2简单文件微调/);
  for (const text of [complex, closed]) {
    assert.match(text, /L0 .*<=2简单文件微调\(不含单测\)0派直答、跑快检快测/);
    assert.match(text, /L1 状态机\/跨模块或单域强耦合1人shared，禁拆源码与单测/);
    assert.doesNotMatch(text, /<=4核心文件/);
  }
  for (const text of [relay, complex, closed]) {
    assert.match(text, /可用上限池/);
    assert.match(text, /L2 .*低耦合.*agent-tower-plan.*Worktree.*worktree_diff.*worktree_integrate绕开★宿主原生成员.*hostActions \+ workspace: "share"/);
    assert.doesNotMatch(text, />=6文件/);
    assert.match(text, /点名→★\(单兵\/并派主力\)/);
    assert.match(text, /余轨按专长\/空闲复用/);
    assert.match(text, /新单干净会话.*thread_send.*finalReport.*itemId\+nextTextOffset/);
    assert.doesNotMatch(text, /空闲对口线程→模型\/专长→★/);
    assert.doesNotMatch(text, /spec_curation|targetPaths|readPaths/);
    assert.ok(text.includes(INLINE_PLAIN_REPORT_RULE));
  }
  assert.match(relay, /executionIntent:"read"/);
  assert.match(relay, /禁军师与评审/);
  assert.match(complex, /agent-tower-council盲评.*\.agent-tower\/councils\/禁投子Agent/);
  assert.match(complex, /review_code默认审改一体、异步回taskId\(task_status查结算\)，只读传readOnly:true，纯讨论跳过/);
  assert.match(closed, /军师关闭.*\n评审关闭，主会话自审/);
  assert.doesNotMatch(closed, /advisor_kimi|reviewer[: ·]|agent-tower-council|review_code|readOnly:true/);
  for (const key of Object.values(modeProfiles.complex).flatMap(g => g.enabledKeys)) {
    assert.ok(complex.includes(key), `10 人预算内仍须保留成员 ${key}`);
  }
  assert.match(complex, /swarm:executor_hydrogen\/gemini-4-hydrogen-high/);
  assert.match(complex, /codex\/gpt-6.2-sol\(high\)/);
  const withSpec = [render("complex", modeProfiles, true), render("relay", modeProfiles, true)];
  for (const text of withSpec) assert.match(text, /spec\/按用户要求派curator或spec_curation，targetPaths写审\/readPaths只读/);
  for (const text of [direct, relay, complex, closed, ...withSpec]) assert.ok(Buffer.byteLength(text) <= 1400, `${Buffer.byteLength(text)} B`);
  const long = { ...presets, executor_extra: { ...presets.executor_extra, model: "model".repeat(400) } };
  const large = buildModePlaybook({ orchestrationMode: "complex", presets: long, modeProfiles });
  assert.ok(Buffer.byteLength(large) <= 1400, `${Buffer.byteLength(large)} B`);
  assert.match(large, /orchestrator_capabilities.*activeMode.groups.executor.enabledKeys/);
  assert.ok(large.includes(INLINE_PLAIN_REPORT_RULE));
});

test("v0.2.4 modeRosterSummary：外部引擎输出 key · provider/model(effort)，前缀去重、专长截断、无描述零空壳", () => {
  const presets = {
    executor_kimi: { provider: "kimi-code", model: "kimi-code/k3.1-pro", effort: "high", label: "Kimi 执行",
      description: "  负责[跨文件]｜联动\n\t开发与协议胶水层实现以及更多冗长说明 " },
    executor_upper: { provider: "kimi-code", model: "Kimi-Code/k3.1-pro", effort: "max", label: "大写前缀" },
    executor_codex: { provider: "codex", model: "gpt-6.2-sol", label: "Codex 执行", description: "" },
    executor_hydrogen: { provider: "antigravity", model: "gemini-4-hydrogen", effort: "high", label: "Hydrogen", description: "负责前端" },
    executor_agy_bare: { provider: "antigravity", model: "gemini-4-hydrogen", effort: "high", label: "AGY 裸" },
  };
  const profile = { enabledKeys: Object.keys(presets).concat("executor_ghost"), preferredKey: "executor_codex" };
  const parts = modeRosterSummary(profile, presets, { preferred: true }).split("、");
  const shortDesc = "负责 跨文件 联动 开发与协议胶水层实现";
  assert.equal(parts[0], `Kimi 执行[executor_kimi · kimi-code/k3.1-pro(high)｜${shortDesc}]`);
  assert.ok(shortDesc.length <= 20);
  const unicode = modeRosterSummary({ enabledKeys: ["member"] }, { member: { provider: "codex", model: "m", effort: "  ", description: "字".repeat(19) + "😀后" } });
  assert.ok(unicode.endsWith(`(inherit)｜${"字".repeat(19)}😀]`));
  assert.equal(parts[1], "大写前缀[executor_upper · Kimi-Code/k3.1-pro(max)]");
  assert.equal(parts[2], "★Codex 执行[executor_codex · codex/gpt-6.2-sol(inherit)]");
  assert.equal(parts[3], "Hydrogen[swarm:executor_hydrogen/gemini-4-hydrogen-high｜负责前端]");
  assert.equal(parts[4], "AGY 裸[swarm:executor_agy_bare/gemini-4-hydrogen-high]");
  assert.equal(parts[5], "executor_ghost[executor_ghost]");
  assert.doesNotMatch(parts.join("、"), /kimi-code\/kimi-code|｜\]|\(\)|\[\]/i);
  assert.equal(modeRosterSummary(profile, presets), parts.join("、").replace("★", ""));
  assert.equal(modeRosterSummary({ enabledKeys: [] }, presets), "无可用成员");

  const available = { command: "x", resolvedPath: "x", available: true };
  const probe = buildInitialRosterFromProbe({ binaries: { "claude-code": available, codex: available, "kimi-code": available, agy: available } });
  const executorKeys = Object.keys(probe.presets).filter(key => probe.presets[key].group === "executor");
  const summary = modeRosterSummary({ enabledKeys: executorKeys }, probe.presets);
  assert.match(summary, /executor_codex · codex\/[^()\s]+\(high\)\]/);
  assert.match(summary, /executor_kimi · kimi-code\/k3\.1-pro\(high\)\]/);
  assert.match(summary, /\[swarm:executor_agy\/gemini-4-hydrogen-high\]/);
  assert.doesNotMatch(summary, /｜|\(\)|\[\]|kimi-code\/kimi-code/);
});

async function withOrchestrator(dir, cwd, action) {
  const o = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: cwd, catalogLoader: offlineCatalog });
  const appDataDir = path.join(dir, "host");
  fs.mkdirSync(appDataDir);
  o.updateHostContext({ appDataDir });
  try { await action(o); }
  finally { await o.shutdown(); }
}

test("v0.2.4 modeFingerprint：Playbook 内容变化即单次重注，direct 零 <agent_tower_mode> 注入", () => withProjectSandbox("v024-fingerprint", async dir => {
  const blank = project(dir, "blank");
  const withSpec = project(dir, "with-spec");
  const card = path.join(withSpec, ".agent-tower", "spec", "01-business", "rule.md");
  fs.mkdirSync(path.dirname(card), { recursive: true });
  fs.writeFileSync(card, "---\nid: rule\n---\n规范正文");
  await withOrchestrator(dir, blank, async o => {
    const sync = (conversationId, workspace) => o.getConversationPolicy({ conversationId, workspace, syncHostPlaybook: true, initialNumSteps: 3 }).playbookInject;
    o.db.saveSettings({
      presets: { executor_v024: { group: "executor", provider: "kimi-code", model: "k3.1-pro", effort: "high", label: "V024 执行", description: "初版专长" } },
      modeProfiles: { relay: { executor: { enabledKeys: ["executor_v024"], preferredKey: "executor_v024" } } },
    });

    // direct：空白或关闭 Spec 的项目零注入；开启 Spec 的项目仅发超薄目录卡、零 <agent_tower_mode> 注入。
    assert.equal(sync("direct-blank", blank), null);
    const directSpec = sync("direct-spec", withSpec);
    assert.match(directSpec, /^<agent_tower_project_context sha="[0-9a-f]+">[\s\S]*business\/rule/);
    assert.doesNotMatch(directSpec, /agent_tower_mode/);
    o.db.setProjectSpecEnabled(withSpec, false);
    assert.equal(sync("direct-spec-off", withSpec), null);

    await o.setConversationPolicy({ conversationId: "relay-conv", workspace: blank, orchestrationMode: "relay" });
    const first = sync("relay-conv", blank);
    assert.match(first, /^<agent_tower_mode mode="relay"/);
    assert.match(first, /★V024 执行\[executor_v024 · kimi-code\/k3\.1-pro\(high\)｜初版专长\]/);
    assert.match(first, /自然融合白话汇报/);
    assert.equal(sync("RELAY-CONV", blank), null);

    // 绕过 presetRevision 直接改盘上成员描述：旧版 mode:presetRevision 指纹不会变化，新版按内容哈希单次重注。
    const revision = o.db.getSettings().presetRevision;
    const file = path.join(dir, "control", "global-settings.json");
    const stored = JSON.parse(fs.readFileSync(file, "utf8"));
    stored.presets.executor_v024.description = "改版专长";
    fs.writeFileSync(file, JSON.stringify(stored, null, 2));
    assert.equal(o.db.getSettings().presetRevision, revision);
    const changed = sync("relay-conv", blank);
    assert.match(changed, /^<agent_tower_mode mode="relay"/);
    assert.match(changed, /｜改版专长\]/);
    assert.equal(sync("relay-conv", blank), null);

    // 切回 direct 时单次下发 direct 模式块，随后保持静默。
    await o.setConversationPolicy({ conversationId: "relay-conv", orchestrationMode: "direct" });
    assert.match(sync("relay-conv", blank), /^<agent_tower_mode mode="direct"[\s\S]+自然融合白话汇报/);
    assert.equal(sync("relay-conv", blank), null);
  });
}));

test("v0.2.4 随包规则、README、配置页与本仓业务规范同步自然融合白话口径，子 Agent 前缀不含白话要求", () => {
  const read = rel => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const hasRepoSpecs = fs.existsSync(path.join(repoRoot, ".agent-tower", "spec"));
  for (const rel of ["rules/AGENTS.md", "skills/agent-tower/SKILL.md", "README.md",
    ...(hasRepoSpecs ? [".agent-tower/spec/01-business/studio-and-reporting.md"] : [])]) {
    const text = read(rel);
    assert.match(text, /自然融合白话/, `${rel} 缺少自然融合白话口径`);
    assert.doesNotMatch(text, /紧接一句[「“]通俗点讲就是/, `${rel} 仍残留生硬口头禅要求`);
    assertNoOldReportRule(text, rel);
  }
  for (const rel of ["rules/AGENTS.md", "skills/agent-tower/SKILL.md", "README.md"]) assert.match(read(rel), /AgentTower v0\.(?:2\.(?:[4-9]|\d{2,})|[3-9]\.\d+)/);
  for (const rel of ["skills/agent-tower/SKILL.md"]) {
    const text = read(rel);
    assert.match(text, /可用上限池[\s\S]*0 派直答/);
    assert.doesNotMatch(text, /未点名时优先该组 ★/);
    assert.match(text, /按点名 → ★ 首选（单兵默认选 ★；多路并派主力轨必含 ★，其余并发轨再按专长\/空闲复用补位）选人/);
    assert.match(text, /多路拆单.*严禁为图外部 `worktree_integrate` 合入省事而绕开已标 ★ 的宿主原生成员[\s\S]*`hostActions` \+ `workspace: "share"`/);
    assert.doesNotMatch(text, /按点名、空闲线程、专长、★|按点名 → 空闲线程复用 → 专长 → ★/);
  }
  const agentsDoc = read("rules/AGENTS.md");
  const agentsBytes = Buffer.byteLength(agentsDoc);
  assert.ok(agentsBytes <= 1100, `rules/AGENTS.md 超过 1100 字节红线（当前 ${agentsBytes} B）`);
  assert.match(agentsDoc, /^# AgentTower v[\d.]+ 编排准则\n/);
  assert.match(agentsDoc, /未收 .*agent_tower_mode.*未接管.*project_disabled.*原生作答.*勿调 `agent-tower_orchestrator`/);
  assert.match(agentsDoc, /direct.*仅关编程编排.*browser.*research.*image-generator.*firestore-rules-author.*host_direct_only.*PreToolUse.*拒勿重试/);
  assert.match(agentsDoc, /cwd.*conversationId.*antigravity.*hostActions.*post_message.*invoke_subagent.*官方 Swarm 链接/);
  assert.ok(agentsDoc.includes("[AgentTower](sidecar://agent-tower/studio/)"));
  assert.match(agentsDoc, /审批交用户.*凭据脱敏.*非法 .*cwd.*拒.*tmp\/.*并清.*spec\/.*禁直写删/);
  assert.match(agentsDoc, /先说效果再带机制与风险.*禁段末白话与口头禅.*简答\/子 Agent 豁免/);
  assert.doesNotMatch(agentsDoc, /agent-tower-plan|agent-tower-council|worktree_integrate|review_code|finalReport|spec_curation/);
  const towerSkill = read("skills/agent-tower/SKILL.md");
  assert.match(towerSkill, /常驻规则 rules\/AGENTS\.md 已生效时免读/);
  assert.match(towerSkill, /默认 `mode: "async"` 立即返回 `taskId` 后台执行[\s\S]*`task_status`[\s\S]*`mode: "wait"`[\s\S]*`timeoutMs`/);
  assert.match(towerSkill, /`relay` 核心源码 `<= 4` 个文件明确改动、`complex` 简单文件微调 `<= 2` 个走 0 派直答[\s\S]*单领域强耦合改动（及 `complex` 下状态机、跨模块逻辑）[\s\S]*严禁把源码与单测或强耦合样式劈进隔离 Worktree 盲写[\s\S]*每轨自带本层单测/);
  assert.doesNotMatch(towerSkill, /跨模块 `>= 6` 个文件/);
  const planSkill = read("skills/agent-tower-plan/SKILL.md");
  const bundledSkillDirs = fs.readdirSync(path.join(repoRoot, "skills"), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  assert.ok(bundledSkillDirs.length <= 4, `随包顶层技能数量不得超过 4 个（当前 ${bundledSkillDirs.length}）`);
  let totalSkillFrontmatterBytes = 0;
  for (const dirName of bundledSkillDirs) {
    const rawSkill = read(`skills/${dirName}/SKILL.md`);
    const skillBytes = Buffer.byteLength(rawSkill);
    assert.ok(skillBytes <= 3200, `skills/${dirName}/SKILL.md 超过 3200 B（当前 ${skillBytes} B）`);
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(rawSkill);
    assert.ok(fmMatch, `skills/${dirName}/SKILL.md 缺少 YAML Frontmatter`);
    totalSkillFrontmatterBytes += Buffer.byteLength(fmMatch[0]);
    const description = /^description:([^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*)/m.exec(fmMatch[1])?.[1] ?? "";
    assert.match(description, /未接管[\s\S]*passthrough[\s\S]*direct[\s\S]*免读/, `skills/${dirName}/SKILL.md 描述需声明未接管/passthrough/direct 免读`);
    assert.match(description, /<agent_tower_mode\b/, `skills/${dirName}/SKILL.md 描述需声明 <agent_tower_mode> 激活门禁`);
    if (dirName === "agent-tower-council") assert.match(description, /complex[\s\S]*分歧/);
  }
  assert.ok(totalSkillFrontmatterBytes <= 1024, `随包技能 Frontmatter 总目录税超过 1024 B（当前 ${totalSkillFrontmatterBytes} B）`);
  assert.match(planSkill, /按耦合度拆轨/);
  assert.match(planSkill, /`relay` 核心源码 `<= 4` 文件明确改动 \/ `complex` `<= 2` 简单文件微调/);
  assert.match(planSkill, /单兵执行[\s\S]*单领域强耦合（及 `complex` 状态机\/跨模块逻辑）[\s\S]*未点名时默认选 ★ 首选[\s\S]*严禁把源码与单测、HTML\/JS 与 CSS 硬劈成隔离 Worktree 盲写/);
  assert.match(planSkill, /仅当任务天然包含 2 个及以上接口边界清晰、彼此低耦合的独立模块[\s\S]*每轨自带本层单测（严禁把单测单拆成一条隔离轨）/);
  assert.match(planSkill, /默认异步返回 `taskId`[\s\S]*`task_status`/);
  assert.doesNotMatch(planSkill, /当改动涉及 >= 6 个文件|强制拆成 2～3 路并发执行轨/);
  assert.match(planSkill, /按点名 → `★` 首选（单兵默认选 `★`；多路并派主力轨必含 `★`，其余并发轨再按专长\/空闲复用补位）挑选/);
  assert.match(planSkill, /多路拆单时严禁为图外部 `worktree_integrate` 合入省事而绕开已标 `★` 的宿主原生成员[\s\S]*`hostActions` \+ `workspace: "share"`/);
  assert.doesNotMatch(planSkill, /按点名 → 空闲线程复用 → 专长 → `★`/);
  const mcpEntry = read("sidecars/studio/mcp-entry.mjs");
  assert.match(mcpEntry, /按用户点名 → ★ 首选（单兵默认选 ★；多路并派主力轨必含 ★，其余并发轨再按专长\/空闲复用补位）选人，多路拆单严禁绕开已标 ★ 的宿主原生成员/);
  assert.doesNotMatch(mcpEntry, /按用户点名、同会话同项目空闲对口线程、模型专长、★/);
  if (hasRepoSpecs) {
    const modes = read(".agent-tower/spec/01-business/orchestration-modes.md");
    assertNoOldReportRule(modes, "orchestration-modes.md");
    assert.match(modes, /可用上限池/);
    assert.match(modes, /L0 (?:免派)?直答/);

    assert.deepEqual(readProjectSpecs(repoRoot).warnings, []);
    assert.equal(projectSpecStatus(repoRoot, { specLimits: { totalMaxKb: 24 } }).warnings.length, 0);
  }
  for (const [role, prefix] of Object.entries(ROLE_SYSTEM_PREFIXES)) {
    assert.doesNotMatch(prefix, /白话|通俗点讲/, `${role} 子 Agent 前缀不应要求白话`);
  }
});
