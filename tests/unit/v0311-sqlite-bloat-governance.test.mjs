import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MANUAL_COMPACT_MIN_FREE_BYTES, manualCompactReserveBytes, openOrchestratorDb } from "../../core/db.mjs";
import { readNativeTranscriptItemDetail, readNativeTranscriptSnapshot, resolveTranscriptPath } from "../../core/engines/agy-native.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { offlineCatalog, project } from "../helpers/fixtures.mjs";
import { withProjectSandbox } from "../helpers/sandbox.mjs";

const MiB = 1024 ** 2;
const dbFile = root => path.join(root, ".agent-tower", "conversations", "tower.sqlite");
const hostId = suffix => `12345678-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
const threadId = convId => `thr_native_${convId}`;
const toolId = (convId, step = 2, index = 0) => `agy_tc_${convId}_${step}_${index}`;
const thinkingId = convId => `agy_think_${convId}_2`;
const writeTranscript = (appDataDir, convId, steps) => {
  fs.mkdirSync(appDataDir, { recursive: true });
  const file = resolveTranscriptPath(convId, appDataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, steps.map(step => JSON.stringify(step)).join("\n") + "\n");
  return file;
};

function open(dir, root) {
  return createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: root,
    catalogLoader: offlineCatalog, recoverStaleState: false });
}

function sourceSteps({ output, thinking, args, user = "用户原话", answer = "最终完整回复" }) {
  return [
    { type: "USER_INPUT", step_index: 1, content: user },
    { type: "PLANNER_RESPONSE", step_index: 2, status: "DONE", thinking, tool_calls: [{ name: "run_command", args }] },
    { type: "GENERIC", step_index: 3, status: "DONE", content: output },
    { type: "PLANNER_RESPONSE", step_index: 4, status: "DONE", content: answer },
  ];
}

test("默认手动清理识别 8 MiB 阈值、保留动态缓冲和未打开库页头零写入", () =>
  withProjectSandbox("v0311-manual", async dir => {
    const root = project(dir, "project");
    const defaultRoot = project(dir, "default");
    openOrchestratorDb(dbFile(root)).close();
    const raw = new DatabaseSync(dbFile(root));
    try {
      raw.exec("CREATE TABLE filler(value BLOB); INSERT INTO filler VALUES (zeroblob(10500000));");
      raw.exec("DROP TABLE filler; PRAGMA wal_checkpoint(TRUNCATE);");
    } finally { raw.close(); }
    const dirs = fs.readdirSync(path.join(root, ".agent-tower"), { recursive: true }).sort();
    const contents = fs.readFileSync(dbFile(root));
    const o = open(dir, defaultRoot);
    try {
      const status = await o.getRuntimeCacheStatus({ workspace: root });
      assert.equal(status.sqlite.source, "header");
      assert.deepEqual(status.nativeMirrors, { inspected: false, threadCount: 0, itemCount: 0, estimatedBytes: 0,
        skippedMissingSource: 0, skippedActive: 0 });
      const area = status.areas.conversations;
      assert.ok(area.freeBytes >= MANUAL_COMPACT_MIN_FREE_BYTES);
      assert.equal(area.manualReclaimableBytes, area.freeBytes - manualCompactReserveBytes(status.sqlite.totalBytes));
      assert.equal(area.fragmentBytes, 0);
      assert.equal(status.reclaimableBytes, Object.values(status.areas).reduce((sum, value) => sum + value.reclaimableBytes, 0));
      assert.deepEqual(fs.readdirSync(path.join(root, ".agent-tower"), { recursive: true }).sort(), dirs);
      assert.deepEqual(fs.readFileSync(dbFile(root)), contents);
      const result = await o.cleanRuntimeCache({ workspace: root, areas: ["conversations"] });
      assert.equal(result.sqliteCompaction.vacuumMode, "incremental");
      assert.ok(result.sqliteCompaction.physicalFreedBytes > 8 * MiB);
      assert.equal(result.sqliteCompaction.after.freelistCount, Math.ceil(manualCompactReserveBytes(status.sqlite.totalBytes) / status.sqlite.pageSize));
    } finally { await o.shutdown(); }
  }));

test("深度重建受空闲与磁盘门禁约束，并回收低水位库的页内碎片", () =>
  withProjectSandbox("v0311-deep", async dir => {
    const root = project(dir, "project");
    const o = open(dir, root);
    try {
      o.db.upsertThread({ id: "history", workspace: root, status: "completed" });
      const raw = new DatabaseSync(dbFile(root));
      try {
        raw.exec(`WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM rows WHERE i < 300)
          INSERT INTO turn_items(id, thread_id, type, text, created_at, updated_at)
          SELECT 'history-' || i, 'history', 'assistant_message', printf('%2800s', i), 1, 1 FROM rows;
          UPDATE turn_items SET text = printf('%120s', id);
          PRAGMA wal_checkpoint(TRUNCATE);`);
        const status = await o.getRuntimeCacheStatus({ workspace: root });
        assert.equal(status.areas.conversations.overWatermark, false);
        const unselected = await o.cleanRuntimeCache({ workspace: root, areas: [], deepVacuum: true, slimNativeMirrors: true });
        assert.equal(unselected.sqliteCompaction, null);
        assert.equal(unselected.nativeMirrorsSlimmed, null);
        const low = o.db.compactProjectDb(root, { deepVacuum: true, isIdle: true, allowPhysicalVacuum: true, availableDiskBytes: 1 });
        assert.equal(low.vacuumSkippedReason, "low_disk_space");
        assert.equal(low.requiredDiskBytes, status.sqlite.totalBytes * 2 + 64 * MiB);
        const opts = { workspace: root, areas: ["conversations"], deepVacuum: true };
        raw.exec("CREATE TABLE integrity_fixture(n INTEGER CHECK (n > 0)); PRAGMA ignore_check_constraints=ON; INSERT INTO integrity_fixture VALUES (0); PRAGMA ignore_check_constraints=OFF;");
        const invalid = (await o.cleanRuntimeCache(opts)).sqliteCompaction;
        assert.equal(invalid.vacuumed, false);
        assert.equal(invalid.vacuumSkippedReason, "integrity_check_failed");
        raw.exec("DROP TABLE integrity_fixture");
        o.db.upsertRuntimeRequest({ id: "approval", threadId: "history", status: "pending" });
        assert.equal((await o.cleanRuntimeCache(opts)).sqliteCompaction.vacuumSkippedReason, "active_tasks");
        o.db.upsertRuntimeRequest({ id: "approval", threadId: "history", status: "resolved" });
        const tempBefore = fs.readdirSync(process.env.TEMP).sort();
        const result = await o.cleanRuntimeCache(opts);
        const c = result.sqliteCompaction;
        assert.equal(c.vacuumMode, "full_vacuum");
        assert.equal(c.checkpointedAfterVacuum, true);
        assert.ok(c.physicalFreedBytes > 512 * 1024);
        if (status.areas.conversations.fragmentBytes) {
          assert.ok(result.status.areas.conversations.fragmentBytes < status.areas.conversations.fragmentBytes);
        }
        assert.equal(raw.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
        assert.equal(raw.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 2);
        assert.equal(raw.prepare("SELECT count(*) AS count FROM turn_items").get().count, 300);
        assert.deepEqual(fs.readdirSync(process.env.TEMP).sort(), tempBefore);
      } finally { raw.close(); }
    } finally { await o.shutdown(); }
  }));

test("原生存量只精简可核对的已完结镜像，立即回收新增空页并支持原件回读", () =>
  withProjectSandbox("v0311-legacy-mirrors", async dir => {
    const root = project(dir, "project");
    const appDataDir = path.join(dir, "host");
    const [good, missing, busy, mismatch, empty, linked] = [1, 2, 3, 4, 5, 8].map(hostId);
    const output = "历史原件\n".repeat(100_000);
    const thinking = "💭".repeat(700);
    const args = { command: "c".repeat(600), hidden: "完整参数" };
    const source = writeTranscript(appDataDir, good, sourceSteps({ output, thinking, args }));
    writeTranscript(appDataDir, busy, sourceSteps({ output: "b".repeat(3000), args }));
    writeTranscript(appDataDir, mismatch, sourceSteps({ output: "原件已被替换", args }));
    fs.truncateSync(writeTranscript(appDataDir, empty, []), 0);
    const linkedLogs = path.dirname(resolveTranscriptPath(linked, appDataDir));
    fs.mkdirSync(path.dirname(linkedLogs), { recursive: true });
    fs.symlinkSync(path.dirname(source), linkedLogs, process.platform === "win32" ? "junction" : "dir");
    const o = open(dir, root);
    try {
      await o.updateHostContext({ appDataDir });
      for (const conv of [good, missing, busy, mismatch, empty, linked]) {
        o.db.upsertThread({ id: threadId(conv), provider: "antigravity", hostConversationId: conv, workspace: root,
          status: conv === busy ? "waiting_approval" : "completed", meta: { nativeTranscriptOffset: 123 } });
        o.db.upsertTurnItem({ id: toolId(conv), threadId: threadId(conv), type: "command_execution",
          output: conv === good ? output.trim() : "b".repeat(3000), rawInput: args, title: "运行命令",
          command: args.command, filePath: "keep", error: "keep error" });
      }
      const id = threadId(good);
      o.db.upsertRun({ id: "native-run", threadId: id, status: "completed", provider: "antigravity", assistantText: "keep run" });
      o.db.upsertRun({ id: "external-run", threadId: id, status: "completed", provider: "codex" });
      o.db.upsertTurnItem({ id: toolId(good, 2, 1), threadId: id, runId: "external-run", type: "tool_call", output: output.trim() });
      o.db.upsertTurnItem({ id: thinkingId(good), threadId: id, type: "reasoning", text: thinking });
      o.db.upsertTurnItem({ id: "user", threadId: id, type: "user_message", text: thinking });
      o.db.upsertTurnItem({ id: "answer", threadId: id, type: "assistant_message", text: thinking });
      const raw = new DatabaseSync(dbFile(root));
      try { raw.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { raw.close(); }
      const status = await o.getRuntimeCacheStatus({ workspace: root });
      assert.equal(status.nativeMirrors.inspected, true);
      assert.equal(status.nativeMirrors.skippedMissingSource, 3);
      assert.equal(status.nativeMirrors.skippedActive, 1);
      assert.equal(status.areas.conversations.overWatermark, false);
      const opts = { workspace: root, areas: ["conversations"], slimNativeMirrors: true };
      const first = await o.cleanRuntimeCache(opts);
      assert.equal(first.errors, undefined);
      const receipt = first.nativeMirrorsSlimmed;
      assert.deepEqual([receipt.committed, receipt.affectedThreads, receipt.slimmedItems, receipt.skippedMissingSource, receipt.skippedActive],
        [true, 1, 2, 4, 1]);
      assert.ok(receipt.deltaFreePages > 0);
      assert.ok(first.sqliteCompaction.physicalFreedBytes > 1 * MiB);
      const itemId = toolId(good);
      const saved = o.db.getTurnItem(itemId);
      assert.deepEqual(saved.rawInput, { command: args.command.slice(0, 512) });
      assert.equal(saved.output, output.slice(0, 1024));
      assert.deepEqual([saved.title, saved.command, saved.filePath, saved.error], ["运行命令", args.command, "keep", "keep error"]);
      assert.equal(o.db.getThread(id).meta.nativeTranscriptOffset, 123);
      assert.equal(o.db.getRun("native-run").assistantText, "keep run");
      for (const messageId of ["user", "answer"]) assert.equal(o.db.getTurnItem(messageId).text, thinking);
      assert.equal(o.db.getTurnItem(toolId(good, 2, 1)).output, output.trim());
      for (const conv of [missing, busy, mismatch, empty, linked]) assert.equal(o.db.getTurnItem(toolId(conv)).output.length, 3000);
      assert.deepEqual(await readNativeTranscriptItemDetail({ appDataDir, conversationId: linked,
        toolCallId: toolId(linked), itemType: "tool_call" }), { found: false });
      const item = (await o.readThread({ threadId: id, itemId, textOffset: 1024, maxCharsPerItem: 2000 })).item;
      assert.equal(item.totalLength, output.trim().length);
      assert.equal(item.output, output.slice(1024, 3024));
      assert.equal(item.nextTextOffset, 3024);
      assert.deepEqual(item.rawInput, args);
      assert.equal((await o.readThread({ threadId: id, itemId: thinkingId(good) })).item.text, thinking);
      fs.unlinkSync(source);
      assert.equal((await o.readThread({ threadId: id, itemId })).item.output, saved.output);
      assert.equal((await o.cleanRuntimeCache(opts)).nativeMirrorsSlimmed.slimmedItems, 0);
    } finally { await o.shutdown(); }
  }));

test("宿主同步的存储与事件只写预览，解析与详情仍可读取完整正文", () =>
  withProjectSandbox("v0311-source-mirror", async dir => {
    const root = project(dir, "project");
    const appDataDir = path.join(dir, "host");
    const conv = hostId(6);
    const output = "完整工具输出".repeat(1900);
    const thinking = "完整推理".repeat(600);
    const user = "用户消息".repeat(600);
    const answer = "助手消息".repeat(600);
    const args = { CommandLine: "x".repeat(700), TargetFile: "p".repeat(700), toolSummary: "标题".repeat(300), hidden: output };
    const steps = sourceSteps({ output, thinking, args, user, answer });
    writeTranscript(appDataDir, conv, steps);
    const parser = await readNativeTranscriptSnapshot({ conversationId: conv, appDataDir });
    assert.equal(parser.events.findLast(event => event.type === "tool_call").output, output);
    assert.deepEqual(parser.events.findLast(event => event.type === "tool_call").rawInput, args);
    const o = open(dir, root);
    const events = [];
    const stop = o.subscribe(event => events.push(event));
    try {
      await o.setConversationPolicy({ conversationId: conv, workspace: root, orchestrationMode: "relay" });
      await o.getBootstrap({ conversationId: conv, workspace: root, appDataDir });
      const saved = o.db.getTurnItem(toolId(conv));
      const { sourceHash, ...locator } = saved.meta.nativeMirror;
      assert.match(sourceHash, /^[a-f0-9]{64}$/);
      assert.deepEqual(locator, { slimmed: true, convId: conv, stepIndex: 2, toolIndex: 0,
        outputTruncated: true, inputTruncated: true, sourceOffset: Buffer.byteLength(JSON.stringify(steps[0])) + 1 });
      assert.equal(saved.output, output.slice(0, 1024));
      assert.equal(saved.command, args.CommandLine);
      assert.equal(saved.filePath, args.TargetFile);
      assert.equal(saved.title, args.toolSummary);
      assert.equal(saved.rawInput.CommandLine.length, 512);
      assert.equal(saved.rawInput.hidden, undefined);
      assert.equal(o.db.getTurnItem(thinkingId(conv)).text, thinking.slice(0, 1024));
      assert.equal(o.db.getTurnItem(`agy_user_${conv}_1`).text, user);
      assert.equal(o.db.getTurnItem(`agy_msg_${conv}_4`).text, answer);
      assert.equal(events.findLast(event => event.type === "tool_call").output, saved.output);
      assert.deepEqual(events.findLast(event => event.type === "tool_call").input, saved.rawInput);
      assert.equal(events.findLast(event => event.type === "reasoning_delta").delta, thinking.slice(0, 1024));
      const { item: detail } = await o.handleRpc("readThread", { threadId: threadId(conv), itemId: toolId(conv) });
      assert.deepEqual(detail.rawInput, args);
      assert.equal(detail.output, output);
    } finally { stop(); await o.shutdown(); }
  }));

test("维护官从超过 600 条消息的宿主会话抓取最近四条用户原话", () =>
  withProjectSandbox("v0311-curator-tail", async dir => {
    const root = project(dir, "project");
    const o = open(dir, root);
    const conv = hostId(7);
    let call;
    o.engineManager.runTurn = options => {
      call = options;
      return { result: Promise.resolve({ status: "completed", assistantText: "test\n\n```agent-tower-spec-proposal\n{\"status\":\"no_change\",\"reason\":\"无改动\"}\n```" }),
        cancel: async () => {}, forceKill: async () => {} };
    };
    try {
      o.db.saveSettings({ defaultSpecEnabled: true, defaultProjectEnabled: true });
      o.db.upsertThread({ id: threadId(conv), workspace: root, provider: "antigravity", hostConversationId: conv,
        status: "completed", role: "commander", rootConversationId: conv });
      for (let i = 1; i <= 606; i++) {
        o.db.upsertTurnItem({ id: `message-${i}`, threadId: threadId(conv), type: "user_message", text: `用户原话-${i}` });
      }
      o.db.upsertTurnItem({ id: "machine-message", threadId: threadId(conv), type: "user_message",
        text: "[AgentTower Curation Ticket] 自动维护消息" });
      for (let i = 0; i < 205; i++) {
        o.db.upsertTurnItem({ id: `reply-${i}`, threadId: threadId(conv), type: "assistant_message", text: "助手回复" });
      }
      await o.specCuration({ action: "trigger", cwd: root, conversationId: conv, mode: "wait" });
      assert.deepEqual(call.prompt.match(/用户原话-\d+/g), ["用户原话-603", "用户原话-604", "用户原话-605", "用户原话-606"]);
    } finally { await o.shutdown(); }
  }));

test("增量读取无 step_index 的长原生工具结果，末尾的子会话与唤醒时间仍可提取", () =>
  withProjectSandbox("v0311-native-offset-detail", async dir => {
    const conv = "legacy.session-9";
    const child = hostId(10);
    const wakeTime = "2026-12-03T09:10:11.000Z";
    writeTranscript(dir, child, []);
    const file = writeTranscript(dir, conv, [{ type: "USER_INPUT", content: "测试" }]);
    const start = fs.statSync(file).size;
    const steps = [
      { type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "invoke_subagent", args: { Prompt: "保留" } }] },
      { type: "GENERIC", content: "x".repeat(9000) + " " + child },
      { type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "swarm_wait" }] },
      { type: "GENERIC", content: `${"y".repeat(9000)} <SYSTEM_MESSAGE>[swarm] new board message timestamp=${wakeTime}</SYSTEM_MESSAGE>` },
    ];
    fs.appendFileSync(file, steps.map(step => JSON.stringify(step)).join("\r\n") + "\r\n");
    const snap = await readNativeTranscriptSnapshot({ conversationId: conv, appDataDir: dir, fromByteOffset: start });
    assert.equal(snap.discoveredSubagents[0].childConversationId, child);
    assert.equal(snap.turnStartedAt, Date.parse(wakeTime));
    const tool = snap.events.find(event => event.type === "tool_call");
    assert.equal(tool.sourceOffset, start);
    const detail = await readNativeTranscriptItemDetail({ conversationId: conv, appDataDir: dir,
      toolCallId: tool.toolCallId, itemType: "tool_call", sourceOffset: tool.sourceOffset });
    assert.equal(detail.found, true);
    assert.ok(detail.output === steps[1].content);
    assert.deepEqual(detail.rawInput, { Prompt: "保留" });
    // A byte hint alone cannot assign an unrelated indexed ID to this unindexed line.
    assert.deepEqual(await readNativeTranscriptItemDetail({ conversationId: conv, appDataDir: dir,
      toolCallId: toolId(conv, 55), itemType: "tool_call", sourceOffset: start }), { found: false });
    const nextStart = fs.statSync(file).size;
    fs.appendFileSync(file, steps.map(step => JSON.stringify(step)).join("\n") + "\n");
    const next = await readNativeTranscriptSnapshot({ conversationId: conv, appDataDir: dir, fromByteOffset: nextStart });
    assert.notEqual(next.events.find(event => event.type === "tool_call").toolCallId, tool.toolCallId);
  }));

test("去重提交前项目转忙、短字段与原件不同或原件被移走，均保留完整副本", () =>
  withProjectSandbox("v0311-mirror-race", async dir => {
    const root = project(dir, "project");
    const conv = hostId(11);
    const id = threadId(conv);
    const output = "x".repeat(16000);
    const args = { command: "original" };
    const source = writeTranscript(dir, conv, sourceSteps({ output, args }));
    const o = open(dir, root);
    try {
      await o.updateHostContext({ appDataDir: dir });
      o.db.upsertThread({ id, provider: "antigravity", hostConversationId: conv, status: "completed", workspace: root });
      const itemId = toolId(conv);
      o.db.upsertTurnItem({ id: itemId, threadId: id, type: "tool_call", output, rawInput: { command: "different" } });
      const clean = () => o.cleanRuntimeCache({ workspace: root, areas: ["conversations"], slimNativeMirrors: true });
      assert.equal((await clean()).nativeMirrorsSlimmed.skippedMissingSource, 1);
      assert.equal(o.db.getTurnItem(itemId).output, output);
      o.db.upsertTurnItem({ id: itemId, rawInput: args });
      const batch = o.db.slimProjectNativeMirrorBatch;
      o.db.slimProjectNativeMirrorBatch = (...params) => {
        o.db.upsertRuntimeRequest({ id: "approval", threadId: id, status: "pending" });
        return batch(...params);
      };
      assert.equal((await clean()).nativeMirrorsSlimmed.skippedReason, "active_tasks");
      assert.equal(o.db.getTurnItem(itemId).output, output);
      o.db.upsertRuntimeRequest({ id: "approval", threadId: id, status: "resolved" });
      o.db.slimProjectNativeMirrorBatch = (...params) => {
        o.db.upsertTurnItem({ id: itemId, type: "assistant_message", updatedAt: o.db.getTurnItem(itemId).updatedAt });
        return batch(...params);
      };
      assert.equal((await clean()).nativeMirrorsSlimmed.slimmedItems, 0);
      assert.equal(o.db.getTurnItem(itemId).output, output);
      o.db.upsertTurnItem({ id: itemId, type: "tool_call" });
      o.db.slimProjectNativeMirrorBatch = (ws, threads, opts) => {
        let checked = 0;
        return batch(ws, threads, { ...opts, validateSource(thread) {
          if (++checked === 2) fs.unlinkSync(source);
          return opts.validateSource(thread);
        } });
      };
      const receipt = (await clean()).nativeMirrorsSlimmed;
      assert.deepEqual([receipt.committed, receipt.skippedMissingSource], [false, 1]);
      assert.equal(o.db.getTurnItem(itemId).output, output);
    } finally { await o.shutdown(); }
  }));

const slimOpts = root => ({ workspace: root, areas: ["conversations"], slimNativeMirrors: true });
const crlfLines = steps => steps.map(step => JSON.stringify(step) + "\r\n").join("");

test("重复 step_index 跳过前面失配行、命中与库内一致的较后行，记录字节偏移并精准回读该行", () =>
  withProjectSandbox("v0311-duplicate-step", async dir => {
    const root = project(dir, "project");
    const conv = hostId(12);
    const id = threadId(conv);
    const args = { command: "replay" };
    // Same 1 KiB preview on both lines: only the byte offset tells the replayed line apart on readback.
    const prefix = "共同前缀".repeat(400);
    const [oldOut, newOut, oldThink, newThink] = [`${prefix}旧输出`, `${prefix}新输出`, `${prefix}旧推理`, `${prefix}新推理`];
    const original = sourceSteps({ output: oldOut, thinking: oldThink, args });
    const replay = sourceSteps({ output: newOut, thinking: newThink, args }).slice(1, 3);
    const steps = [...original.slice(0, 3), ...replay, original[3]];
    const file = writeTranscript(dir, conv, []);
    fs.writeFileSync(file, crlfLines(steps));
    const replayOffset = Buffer.byteLength(crlfLines(steps.slice(0, 3)));
    const snap = await readNativeTranscriptSnapshot({ conversationId: conv, appDataDir: dir });
    assert.deepEqual([...new Set(snap.events.filter(event => event.type === "tool_call").map(event => event.sourceOffset))],
      [Buffer.byteLength(crlfLines(steps.slice(0, 1))), replayOffset]);
    assert.equal((await readNativeTranscriptItemDetail({ appDataDir: dir, conversationId: conv,
      toolCallId: toolId(conv), itemType: "tool_call" })).output, newOut);
    const o = open(dir, root);
    try {
      await o.updateHostContext({ appDataDir: dir });
      o.db.upsertThread({ id, provider: "antigravity", hostConversationId: conv, status: "completed", workspace: root });
      o.db.upsertTurnItem({ id: toolId(conv), threadId: id, type: "tool_call", output: newOut, rawInput: args });
      o.db.upsertTurnItem({ id: thinkingId(conv), threadId: id, type: "reasoning", text: newThink });
      const receipt = (await o.cleanRuntimeCache(slimOpts(root))).nativeMirrorsSlimmed;
      assert.deepEqual([receipt.slimmedItems, receipt.skippedMissingSource], [2, 0]);
      for (const itemId of [toolId(conv), thinkingId(conv)]) {
        assert.equal(o.db.getTurnItem(itemId).meta.nativeMirror.sourceOffset, replayOffset);
      }
      assert.equal(o.db.getTurnItem(toolId(conv)).output, newOut.slice(0, 1024));
      assert.equal((await o.readThread({ threadId: id, itemId: toolId(conv) })).item.output, newOut);
      assert.equal((await o.readThread({ threadId: id, itemId: thinkingId(conv) })).item.text, newThink);
      // After a rewrite the saved offset points at the other replay with the very same preview.
      fs.writeFileSync(file, crlfLines([steps[0], ...replay, ...original.slice(1, 3), original[3]]));
      assert.equal((await o.readThread({ threadId: id, itemId: toolId(conv) })).item.output, newOut);
      assert.equal((await o.readThread({ threadId: id, itemId: thinkingId(conv) })).item.text, newThink);
      fs.writeFileSync(file, crlfLines(original));
      assert.equal((await o.readThread({ threadId: id, itemId: thinkingId(conv) })).item.text, newThink.slice(0, 1024));
      // Old rows have only a preview. An ambiguous replay must not substitute another full output.
      const itemId = toolId(conv);
      const { sourceOffset, sourceHash, ...legacy } = o.db.getTurnItem(itemId).meta.nativeMirror;
      o.db.upsertTurnItem({ id: itemId, meta: { nativeMirror: legacy } });
      fs.writeFileSync(file, crlfLines(steps));
      assert.equal((await o.readThread({ threadId: id, itemId })).item.output, newOut.slice(0, 1024));
    } finally { await o.shutdown(); }
  }));

test("无编号步骤跨 64 KiB 读取，跳过损坏行仍按字节定位，转录移动后能凭原件回读", () =>
  withProjectSandbox("v0311-byte-offset", async dir => {
    const root = project(dir, "project");
    const conv = hostId(17);
    const id = threadId(conv);
    const thinking = "先看字节🌱".repeat(12000);
    const prefix = Buffer.concat([Buffer.from([0xff, 13, 10]),
      Buffer.from(JSON.stringify({ type: "USER_INPUT", content: "开始" }) + "\n")]);
    const planner = JSON.stringify({ type: "PLANNER_RESPONSE", thinking }) + "\r\n";
    const file = writeTranscript(dir, conv, []);
    fs.writeFileSync(file, Buffer.concat([prefix, Buffer.from(planner)]));
    const snap = await readNativeTranscriptSnapshot({ conversationId: conv, appDataDir: dir });
    const event = snap.events.find(e => e.type === "reasoning_delta");
    assert.equal(event.sourceOffset, prefix.length);
    const o = open(dir, root);
    try {
      await o.updateHostContext({ appDataDir: dir });
      o.db.upsertThread({ id, provider: "antigravity", hostConversationId: conv, status: "waiting", workspace: root });
      const itemId = event.item.id;
      o.db.upsertTurnItem({ id: itemId, threadId: id, type: "reasoning", text: thinking });
      assert.equal((await o.cleanRuntimeCache(slimOpts(root))).nativeMirrorsSlimmed.slimmedItems, 1);
      assert.equal(o.db.getTurnItem(itemId).meta.nativeMirror.sourceOffset, prefix.length);
      fs.writeFileSync(file, "\n" + planner);
      const result = await o.readThread({ threadId: id, itemId, textOffset: thinking.length - 15 });
      assert.equal(result.item.text, thinking.slice(-15));
    } finally { await o.shutdown(); }
  }));

test("历史遗留状态可逐条精简，运行中及提交前重新运行的主会话仍保护在途条目", () =>
  withProjectSandbox("v0311-mirror-states", async dir => {
    const root = project(dir, "project");
    const conv = hostId(16);
    const id = threadId(conv);
    const states = ["running", "streaming", "in_progress", "pending"];
    const args = { command: "old" };
    const output = "历史输出".repeat(500);
    writeTranscript(dir, conv, [
      { type: "PLANNER_RESPONSE", step_index: 2, tool_calls: states.map(() => ({ name: "run_command", args })) },
      ...states.map(() => ({ type: "GENERIC", content: output })),
    ]);
    const o = open(dir, root);
    try {
      await o.updateHostContext({ appDataDir: dir });
      o.db.upsertThread({ id, provider: "antigravity", hostConversationId: conv, status: "running", workspace: root });
      for (const [i, status] of states.entries()) o.db.upsertTurnItem({
        id: toolId(conv, 2, i), threadId: id, type: "tool_call", status, output, rawInput: args,
      });
      assert.equal((await o.getRuntimeCacheStatus({ workspace: root })).nativeMirrors.itemCount, 0);
      for (const status of ["completed", "interrupted", "waiting"]) {
        o.db.upsertThread({ id, status });
        assert.equal((await o.getRuntimeCacheStatus({ workspace: root })).nativeMirrors.itemCount, 4, status);
      }
      const batch = o.db.slimProjectNativeMirrorBatch;
      o.db.slimProjectNativeMirrorBatch = (...params) => {
        o.db.upsertThread({ id, status: "running" });
        return batch(...params);
      };
      assert.equal((await o.cleanRuntimeCache(slimOpts(root))).nativeMirrorsSlimmed.slimmedItems, 0);
      for (const i of states.keys()) assert.equal(o.db.getTurnItem(toolId(conv, 2, i)).output, output);
      o.db.slimProjectNativeMirrorBatch = batch;
      o.db.upsertThread({ id, status: "waiting" });
      assert.equal((await o.cleanRuntimeCache(slimOpts(root))).nativeMirrorsSlimmed.slimmedItems, 4);
      for (const i of states.keys()) {
        const itemId = toolId(conv, 2, i);
        assert.equal(o.db.getTurnItem(itemId).meta.nativeMirror.sourceOffset, 0);
        assert.equal((await o.readThread({ threadId: id, itemId })).item.output, output);
      }
    } finally { await o.shutdown(); }
  }));

test("同会话部分条目与原件失配时，一致条目照常精简、失配条目保住库内全文", () =>
  withProjectSandbox("v0311-partial-mirror", async dir => {
    const root = project(dir, "project");
    const conv = hostId(13);
    const id = threadId(conv);
    const [argsA, argsB] = [{ command: "a" }, { command: "b" }];
    const [outA, outB, thinking] = ["甲".repeat(3000), "乙".repeat(3000), "思".repeat(2000)];
    const file = writeTranscript(dir, conv, [
      { type: "USER_INPUT", step_index: 1, content: "开始" },
      { type: "PLANNER_RESPONSE", step_index: 2, status: "DONE", thinking,
        tool_calls: [{ name: "run_command", args: argsA }, { name: "run_command", args: argsB }] },
      { type: "GENERIC", step_index: 3, content: outA },
      { type: "GENERIC", step_index: 4, content: outB },
      { type: "PLANNER_RESPONSE", step_index: 5, status: "DONE", content: "完成" },
    ]);
    const o = open(dir, root);
    try {
      await o.updateHostContext({ appDataDir: dir });
      o.db.upsertThread({ id, provider: "antigravity", hostConversationId: conv, status: "completed", workspace: root });
      const tampered = "篡改".repeat(1500);
      o.db.upsertTurnItem({ id: toolId(conv, 2, 0), threadId: id, type: "tool_call", output: outA, rawInput: argsA });
      o.db.upsertTurnItem({ id: toolId(conv, 2, 1), threadId: id, type: "tool_call", output: tampered, rawInput: argsB });
      o.db.upsertTurnItem({ id: thinkingId(conv), threadId: id, type: "reasoning", text: thinking });
      const batch = o.db.slimProjectNativeMirrorBatch;
      o.db.slimProjectNativeMirrorBatch = (...params) => {
        fs.appendFileSync(file, "\n");
        return batch(...params);
      };
      const changed = (await o.cleanRuntimeCache(slimOpts(root))).nativeMirrorsSlimmed;
      assert.deepEqual([changed.slimmedItems, changed.skippedMissingSource], [0, 1]);
      assert.equal(o.db.getTurnItem(toolId(conv, 2, 0)).output, outA);
      o.db.slimProjectNativeMirrorBatch = batch;
      const receipt = (await o.cleanRuntimeCache(slimOpts(root))).nativeMirrorsSlimmed;
      assert.deepEqual([receipt.committed, receipt.affectedThreads, receipt.slimmedItems, receipt.skippedMissingSource], [true, 1, 2, 1]);
      assert.equal(o.db.getTurnItem(toolId(conv, 2, 0)).output, outA.slice(0, 1024));
      assert.equal(o.db.getTurnItem(thinkingId(conv)).text, thinking.slice(0, 1024));
      const kept = o.db.getTurnItem(toolId(conv, 2, 1));
      assert.equal(kept.output, tampered);
      assert.equal(kept.meta?.nativeMirror, undefined);
      assert.equal((await o.readThread({ threadId: id, itemId: toolId(conv, 2, 0) })).item.output, outA);
      assert.equal((await o.readThread({ threadId: id, itemId: toolId(conv, 2, 1) })).item.output, tampered);
    } finally { await o.shutdown(); }
  }));

test("被动顶层主对话 running 时精简已完结条目，流式条目、待审批主对话与活跃原生子成员仍受保护", () =>
  withProjectSandbox("v0311-passive-host", async dir => {
    const root = project(dir, "project");
    const [host, member] = [hostId(14), hostId(15)];
    const output = "历史".repeat(3000);
    const thinking = "推理".repeat(1000);
    const args = { command: "done" };
    for (const conv of [host, member]) writeTranscript(dir, conv, sourceSteps({ output, thinking, args }));
    const o = open(dir, root);
    try {
      await o.updateHostContext({ appDataDir: dir });
      o.db.upsertThread({ id: threadId(host), provider: "antigravity", hostConversationId: host, status: "running", workspace: root });
      o.db.upsertThread({ id: "native-member", provider: "antigravity", hostConversationId: member, status: "running",
        parentThreadId: threadId(host), workspace: root, meta: { memberName: "执行员" } });
      assert.equal(o.db.getThread(threadId(host)).activeRunId, "");
      o.db.upsertTurnItem({ id: toolId(host), threadId: threadId(host), type: "tool_call", status: "completed", output, rawInput: args });
      o.db.upsertTurnItem({ id: thinkingId(host), threadId: threadId(host), type: "reasoning", status: "streaming", text: thinking });
      o.db.upsertTurnItem({ id: toolId(member), threadId: "native-member", type: "tool_call", status: "completed", output, rawInput: args });
      const status = await o.getRuntimeCacheStatus({ workspace: root });
      assert.deepEqual([status.nativeMirrors.itemCount, status.nativeMirrors.skippedActive], [1, 1]);
      // A working member keeps the whole project busy; nothing is touched.
      const blocked = (await o.cleanRuntimeCache(slimOpts(root))).nativeMirrorsSlimmed;
      assert.deepEqual([blocked.skippedReason, blocked.slimmedItems], ["active_tasks", 0]);
      assert.equal(o.db.getTurnItem(toolId(host)).output, output);
      o.db.upsertThread({ id: "native-member", status: "completed" });
      const receipt = (await o.cleanRuntimeCache(slimOpts(root))).nativeMirrorsSlimmed;
      assert.deepEqual([receipt.affectedThreads, receipt.slimmedItems, receipt.skippedActive], [2, 2, 0]);
      assert.equal(o.db.getTurnItem(toolId(host)).output, output.slice(0, 1024));
      assert.equal(o.db.getTurnItem(thinkingId(host)).text, thinking);
      assert.equal(o.db.getTurnItem(toolId(member)).output, output.slice(0, 1024));
      assert.equal((await o.readThread({ threadId: threadId(host), itemId: toolId(host) })).item.output, output);
      o.db.upsertThread({ id: threadId(host), status: "waiting_approval" });
      o.db.upsertTurnItem({ id: thinkingId(host), status: "completed" });
      assert.equal((await o.cleanRuntimeCache(slimOpts(root))).nativeMirrorsSlimmed.skippedActive, 1);
      assert.equal(o.db.getTurnItem(thinkingId(host)).text, thinking);
    } finally { await o.shutdown(); }
  }));
