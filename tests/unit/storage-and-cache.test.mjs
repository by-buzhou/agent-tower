import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_COMPACT_MIN_FREE_BYTES, DEFAULT_COMPACT_MIN_FREE_RATIO,
  DEFAULT_COMPACT_RESERVE_FREE_BYTES, MANUAL_COMPACT_MIN_FREE_BYTES, inspectSqliteHeaderFile,
  manualCompactReserveBytes, openOrchestratorDb } from "../../core/db.mjs";
import { openProjectStore } from "../../core/project-store.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { getRepoRoot, runGit } from "../../core/worktree.mjs";
import { git, offlineCatalog, project } from "../helpers/fixtures.mjs";
import { within } from "../helpers/process.mjs";
import { runsRoot, withProjectSandbox } from "../helpers/sandbox.mjs";
import { DEFAULT_ROLE_PRESETS } from "../../core/catalog.mjs";
import { canonicalFsPath, child, ensureStorageIgnoreRules, fsPathKey, inspectProjectRoot, rotateLog,
  safeRoot, studioDir } from "../../core/storage-paths.mjs";
import { startCoreDaemon } from "../../core/daemon.mjs";
import { inspectSpecPath } from "../../core/spec-context.mjs";
import { updatePath, validateUpdateTarget, writeUpdateRecord } from "../../core/updater.mjs";
import { validatePublishPaths } from "../../scripts/publish-plugin.mjs";
import { clean } from "../../scripts/clean-sandbox.mjs";
import { syncBuiltinESMExports } from "node:module";
import { ingestNativeConversation, readNativeTranscriptItemDetail, readNativeTranscriptSnapshot,
  resolveNativeSwarmLocation, resolveTranscriptPath } from "../../core/engines/agy-native.mjs";

// Pure storage fixtures have no repository. Keep ambient Git out of read-only cache scans.
const gitPath = process.env.PATH;
test.before(() => { process.env.PATH = process.env.TEMP; });
test.after(() => { process.env.PATH = gitPath; });

const MiB = 1024 ** 2;
const small = { minFreeBytes: 64 * 1024, minFreeRatio: 0.5, reserveFreeBytes: 16384 };
function workspace(dir, name = "project") {
  const root = path.join(dir, name);
  fs.mkdirSync(root);
  return root;
}
function sql(file, action) {
  const db = new DatabaseSync(file);
  try { return action(db); } finally { db.close(); }
}
function freePages(file) {
  sql(file, db => {
    db.exec("CREATE TABLE filler(data BLOB)");
    db.prepare("INSERT INTO filler VALUES (?)").run(Buffer.alloc(512 * 1024));
    db.exec("DROP TABLE filler; PRAGMA wal_checkpoint(TRUNCATE)");
  });
}
const tower = (root, ...parts) => path.join(root, ".agent-tower", ...parts);
const dbFile = root => tower(root, "conversations", "tower.sqlite");
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const orchestrator = (dir, root) => createOrchestrator({
  dataDir: path.join(dir, "control"), defaultStudioRoot: root, catalogLoader: offlineCatalog, recoverStaleState: false,
});
const conversations = { areas: ["conversations"], purgeArchivedThreads: true };

function archive(db, root, id, patch = {}) {
  db.upsertThread({ id, workspace: root, cwd: root, status: "completed", archivedAt: 100, ...patch });
  db.upsertRun({ id: `run-${id}`, threadId: id, status: "completed", meta: { taskId: `task-${id}` } });
  db.upsertTurnItem({ id: `item-${id}`, threadId: id, runId: `run-${id}`, type: "assistant_message", text: `发言 ${id}` });
}

const win = process.platform === "win32";
const linkDirectory = (target, link) => fs.symlinkSync(target, link, win ? "junction" : "dir");
const unlinkDirectory = link => win ? fs.rmdirSync(link) : fs.unlinkSync(link);
const mode = file => fs.statSync(file).mode & 0o777;
test("沙盒成功回收，失败仅留最近三份，日志轮转并拒绝目录逃逸", () => withProjectSandbox("retention", async dir => {
  for (const role of ["executor_kimi", "executor_codex", "executor_hydrogen"]) assert.equal(DEFAULT_ROLE_PRESETS[role].isolation, "shared");
  const base = workspace(dir, "cases");
  await withProjectSandbox("pass", () => {}, base);
  assert.deepEqual(fs.readdirSync(base), []);
  for (let i = 0; i < 5; i++) {
    await assert.rejects(withProjectSandbox("case" + i, () => { throw Error("fixture"); }, base), /fixture/);
    const mark = path.join(base, fs.readdirSync(base).find(n => n.startsWith("case" + i)), ".failed");
    fs.utimesSync(mark, i + 1, i + 1);
  }
  assert.deepEqual(fs.readdirSync(base).map(n => n.slice(0, 5)).sort(), ["case2", "case3", "case4"]);
  assert.throws(() => child(runsRoot(), "..", "outside"));
  const log = tower(dir, "logs", "tower.log");
  rotateLog(dir, "tower.log", "first");
  fs.truncateSync(log, 5 * MiB);
  rotateLog(dir, "tower.log", "next");
  assert.equal(fs.statSync(log + ".1").size, 5 * MiB);
  assert.match(fs.readFileSync(log, "utf8"), /next/);
  assert.equal(safeRoot(process.env.TEMP, dir), dir);
}));

test("physical sandbox and project boundaries accept linked ancestors and reject storage links", () =>
  withProjectSandbox("posix-ancestor", dir => {
    const physical = path.join(dir, "private", "var");
    const sandbox = path.join(physical, "folders");
    const alias = path.join(dir, "var");
    const root = path.join(sandbox, "Project");
    fs.mkdirSync(path.join(root, ".agent-tower", "spec"), { recursive: true });
    linkDirectory(physical, alias);
    const priorSandbox = process.env.AGENT_TOWER_TEST_ROOT;
    process.env.AGENT_TOWER_TEST_ROOT = path.join(alias, "folders");
    const external = path.join(sandbox, "external");
    fs.mkdirSync(external);
    const internalLinks = [
      path.join(root, ".agent-tower", "spec", "linked"),
      path.join(root, "linked"),
      path.join(sandbox, "LinkedProject"),
    ];
    try {
      const throughAlias = path.join(alias, "folders", "Project");
      assert.equal(inspectProjectRoot(throughAlias).root, canonicalFsPath(root));
      assert.equal(inspectProjectRoot(root).root, canonicalFsPath(root));
      assert.equal(inspectProjectRoot(path.join(alias, "folders", "missing")).reason, "missing");
      process.env.AGENT_TOWER_TEST_ROOT = sandbox;
      assert.equal(inspectProjectRoot(path.join(alias, "folders", "missing")).reason, "missing");
      assert.equal(studioDir(throughAlias, "conversations"), canonicalFsPath(path.join(root, ".agent-tower", "conversations")));
      assert.equal(inspectSpecPath(path.join(throughAlias, ".agent-tower", "spec")).isDirectory(), true);
      for (const link of internalLinks) linkDirectory(external, link);
      assert.equal(inspectProjectRoot(internalLinks[2]).reason, "restricted");
      assert.throws(() => inspectSpecPath(path.join(internalLinks[2], ".agent-tower", "spec")), /Linked path refused/);
      assert.throws(() => inspectSpecPath(path.join(internalLinks[0], "INDEX.md")), /Linked path refused/);
      assert.throws(() => inspectSpecPath(path.join(internalLinks[1], "sample"), root), /Linked path refused/);
      const control = path.join(sandbox, "plugin_data", "agent-tower");
      const target = path.join(sandbox, "mount", "agent-tower");
      const aliasControl = path.join(alias, "folders", "plugin_data", "agent-tower");
      const aliasTarget = path.join(alias, "folders", "mount", "agent-tower");
      assert.equal(validateUpdateTarget(aliasControl, aliasTarget), target);
      assert.deepEqual(validatePublishPaths({ project: throughAlias, control: aliasControl, target: aliasTarget }),
        { project: root, control, target });
      writeUpdateRecord(aliasControl, "state.json", { ready: true });
      assert.equal(updatePath(aliasControl, "state.json"), path.join(control, "updates", "state.json"));
      assert.throws(() => updatePath(aliasControl, "..", "global-settings.json"), /escaped/);
      const linkedUpdate = path.join(control, "updates", "staging");
      linkDirectory(external, linkedUpdate);
      try { assert.throws(() => updatePath(aliasControl, "staging", "runtime"), /Linked storage path refused/); }
      finally { unlinkDirectory(linkedUpdate); }
    } finally {
      process.env.AGENT_TOWER_TEST_ROOT = priorSandbox;
      for (const link of internalLinks) if (fs.lstatSync(link, { throwIfNoEntry: false })) unlinkDirectory(link);
      unlinkDirectory(alias);
    }
  }));

test("POSIX system roots are restricted, and existing control, conversation and SQLite modes are tightened",
  { skip: win }, () => withProjectSandbox("posix-permissions", async dir => {
    for (const system of ["/private/etc", "/Library", "/System", "/Applications", "/Volumes", "/etc",
      "/usr", "/bin", "/sbin", "/dev", "/proc", "/sys", "/root", "/var/root"]) {
      assert.equal(inspectProjectRoot(system).reason, "restricted", system);
    }
    const root = path.join(dir, "workspace");
    const control = path.join(dir, "control");
    const conversations = path.join(root, ".agent-tower", "conversations");
    fs.mkdirSync(conversations, { recursive: true });
    fs.mkdirSync(control);
    for (const directory of [control, conversations]) fs.chmodSync(directory, 0o755);
    const lease = path.join(control, "daemon-lease.json"), settings = path.join(control, "global-settings.json");
    const dbPath = path.join(conversations, "tower.sqlite");
    for (const file of [lease, settings, dbPath]) {
      fs.writeFileSync(file, file === dbPath ? "" : "{}");
      fs.chmodSync(file, 0o644);
    }
    const daemon = await startCoreDaemon({ dataDir: control, defaultStudioRoot: root, catalogLoader: offlineCatalog });
    try {
      const db = openOrchestratorDb(path.join(studioDir(root, "conversations"), "tower.sqlite"));
      try {
        assert.equal(mode(dbPath), 0o600);
        for (const suffix of ["-shm", "-wal"]) assert.equal(mode(dbPath + suffix), 0o600);
      } finally { db.close(); }
      assert.equal(mode(control), 0o700);
      assert.equal(mode(conversations), 0o700);
      assert.equal(mode(lease), 0o600);
      assert.equal(mode(settings), 0o600);
    } finally { await daemon.shutdown(); }
  }));

test("workspace migration and queries preserve literal boundaries and POSIX case", () =>
  withProjectSandbox("case-sensitive-keys", dir => {
    // Absent descendants keep distinct POSIX spellings even on case-insensitive APFS.
    const a = path.join(dir, "Repo_%");
    const b = path.join(dir, win ? "Other" : "repo_%", "child");
    const c = path.join(dir, "Repo_X", "child");
    assert.equal(fsPathKey(a) === fsPathKey(path.join(dir, "repo_%")), win);
    const file = path.join(dir, "tower.sqlite");
    const initial = openOrchestratorDb(file);
    for (const [id, workspace] of [["a", a], ["b", b], ["c", c]]) {
      initial.upsertThread({ id, workspace, title: "test" });
      initial.appendEvent({ type: id, workspace });
      initial.upsertRuntimeRequest({ id, threadId: id, status: "pending" });
    }
    initial.close();
    const legacy = new DatabaseSync(file);
    legacy.exec("DELETE FROM settings WHERE key = 'physical_workspace_keys_v1'");
    for (const table of ["threads", "events"]) {
      legacy.exec("UPDATE " + table + " SET workspace_key = " + (win ? "'legacy-path'" : "lower(workspace_key)"));
    }
    legacy.close();
    const migrated = openOrchestratorDb(file);
    try {
      assert.deepEqual(migrated.listThreads({ workspace: a }).map(thread => thread.id), ["a"]);
      assert.deepEqual(migrated.searchThreads("test", { workspace: a }).map(thread => thread.id), ["a"]);
      assert.deepEqual(migrated.listEvents({ workspace: a }).map(event => event.type), ["a"]);
      assert.deepEqual(migrated.listPendingRequests({ workspace: a }).map(request => request.id), ["a"]);
    } finally { migrated.close(); }
  }));

test("事件批裁剪仅保留 1500 条，正文与游标无损，空项目查询零写入", () => withProjectSandbox("window", dir => {
  const root = workspace(dir), blank = workspace(dir, "blank"), file = dbFile(root);
  const db = openProjectStore(path.join(dir, "control"), root);
  try {
    assert.equal(db.hasProjectDb(root), false);
    assert.deepEqual(db.listRoleThreads(blank, "executor", "conv"), []);
    assert.equal(db.hasProjectDb(blank), false);
    assert.deepEqual(fs.readdirSync(blank), []);
    db.upsertThread({ id: "t", workspace: root });
    const text = "历史".repeat(40000);
    db.upsertTurnItem({ id: "i", threadId: "t", type: "assistant_message", text });
    sql(file, raw => raw.exec(`WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows WHERE i<1501)
      INSERT INTO events(type,payload_json,created_at) SELECT 'delta','{}',i FROM rows`));
    const raw = openOrchestratorDb(file);
    try {
      for (let i = 1; i <= 200; i++) {
        raw.appendEvent({ type: "delta" }, 1501 + i);
        if (i >= 199) assert.equal(raw.shouldTrimEvents(), i === 200);
      }
      raw.trimEvents();
      assert.equal(raw.shouldTrimEvents(), false);
      assert.equal(raw.listEvents({ limit: 2000 }).length, 1500);
      assert.deepEqual(raw.listEvents({ sinceSeq: 1699 }).map(e => e.seq), [1700, 1701]);
      assert.equal(raw.listTurnItems({ threadId: "t" })[0].text, text);
    } finally { raw.close(); }
  } finally { db.close(); }
}));

test("只读页头区分手动水位含等号和自动水位严格大于", () => withProjectSandbox("header", dir => {
  // 只给只读探针构造 100 字节页头。下面的物理回收仍使用真实 SQLite。
  const file = path.join(dir, "header");
  const header = Buffer.alloc(100);
  header.write("SQLite format 3\0");
  header.writeUInt16BE(4096, 16);
  header.writeUInt32BE(1, 52);
  header.writeUInt32BE(1, 64);
  const inspect = (total, free, manual) => {
    header.writeUInt32BE(total / 4096, 28);
    header.writeUInt32BE(free / 4096, 36);
    fs.writeFileSync(file, header);
    return inspectSqliteHeaderFile(file, { manual });
  };
  assert.equal(inspect(16 * MiB, 8 * MiB - 4096, true).overWatermark, false);
  assert.equal(inspect(16 * MiB, 8 * MiB, true).reclaimableBytes, 8 * MiB - manualCompactReserveBytes(16 * MiB));
  assert.equal(inspect(96 * MiB, 64 * MiB, false).overWatermark, false);
  assert.equal(inspect(160 * MiB, 80 * MiB, false).overWatermark, false);
  assert.equal(inspect(160 * MiB, 80 * MiB + 4096, false).reclaimableBytes, 52 * MiB + 4096);
}));

test("双水位、旧库无损升级、精确保留空页及磁盘门禁", () => withProjectSandbox("compact", dir => {
  assert.deepEqual([DEFAULT_COMPACT_MIN_FREE_BYTES, DEFAULT_COMPACT_MIN_FREE_RATIO, DEFAULT_COMPACT_RESERVE_FREE_BYTES,
    MANUAL_COMPACT_MIN_FREE_BYTES, manualCompactReserveBytes(100 * MiB)], [64 * MiB, .5, 28 * MiB, 8 * MiB, 8 * MiB]);
  for (const legacy of [true, false]) {
    const file = path.join(dir, legacy ? "legacy.sqlite" : "fresh.sqlite");
    if (legacy) sql(file, raw => raw.exec("PRAGMA auto_vacuum=NONE; CREATE TABLE legacy(x)"));
    const db = openOrchestratorDb(file);
    try {
      db.upsertThread({ id: "t", workspace: dir, title: "keep" });
      db.upsertTurnItem({ id: "i", threadId: "t", type: "assistant_message", text: "完整" });
      freePages(file);
      const before = db.inspectStorage(small), header = inspectSqliteHeaderFile(file, small);
      for (const key of ["pageSize", "pageCount", "freelistCount", "autoVacuum", "reclaimableBytes"]) assert.equal(header[key], before[key]);
      assert.equal(before.autoVacuum, legacy ? 0 : 2);
      assert.equal(before.reclaimableBytes, before.freeBytes - (legacy ? 0 : small.reserveFreeBytes));
      for (const opts of [{}, { ...small, minFreeRatio: 1 }, { ...small, minFreeBytes: before.freeBytes + 1 }])
        assert.equal(db.compactStorage(opts).vacuumSkippedReason, "below_watermark");
      assert.equal(db.compactStorage({ ...small, availableDiskBytes: 1 }).vacuumSkippedReason, "low_disk_space");
      const res = db.compactStorage({ ...small, availableDiskBytes: 1024 * MiB });
      assert.equal(res.vacuumMode, legacy ? "upgrade_incremental" : "incremental");
      assert.equal(res.after.autoVacuum, 2);
      assert.equal(res.after.freelistCount, legacy ? 0 : Math.ceil(small.reserveFreeBytes / before.pageSize));
      assert.ok(res.freedBytes > 0 && fs.statSync(file).size < before.totalBytes);
      assert.equal(db.getThread("t").title, "keep");
      assert.equal(db.listTurnItems({ threadId: "t" })[0].text, "完整");
      db.appendEvent({ type: "done" }, 1);
      assert.ok(fs.existsSync(file + "-wal"));
      assert.equal(db.compactStorage(small).vacuumSkippedReason, "below_watermark");
    } finally { db.close(); }
  }
}));

test("深度重建受空闲与磁盘门禁约束，并回收低水位库的页内碎片", () =>
  withOrchestrator("deep", async (o, root, dir) => {

    o.db.upsertThread({ id: "history", workspace: root, status: "completed" });
    const raw = new DatabaseSync(dbFile(root));
    try {
      raw.exec(`WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM rows WHERE i < 48)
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

      const result = await o.cleanRuntimeCache(opts);
      const c = result.sqliteCompaction;
      assert.equal(c.vacuumMode, "full_vacuum");
      assert.equal(c.checkpointedAfterVacuum, true);
      assert.ok(c.physicalFreedBytes > 32 * 1024);
      if (status.areas.conversations.fragmentBytes) {
        assert.ok(result.status.areas.conversations.fragmentBytes < status.areas.conversations.fragmentBytes);
      }
      assert.equal(raw.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
      assert.equal(raw.prepare("PRAGMA auto_vacuum").get().auto_vacuum, 2);
      assert.equal(raw.prepare("SELECT count(*) AS count FROM turn_items").get().count, 48);

    } finally { raw.close(); }
  }));

test("tool_call 信号有界写入 events 而 turn_items 完整保留输出与输入", () => withProjectSandbox("tool-signal", async dir => {
  const repo = project(dir, "repo");
  const o = orchestrator(dir, repo);
  const conv = "tool-signal-root";
  const bigOutput = "O".repeat(180_000);
  const bigDiff = "+".repeat(12_000);
  const bigInput = { command: "run --payload=" + '\\"'.repeat(6000) };
  const bigDelta = "D".repeat(4095) + "🚀" + "尾".repeat(4903);
  let streamDeltas = "", streamFullSum = 0, streamExpectedFull = "";
  try {
    o.db.saveSettings({ defaultProjectEnabled: true, defaultOrchestrationMode: "complex" });
    await o.setConversationPolicy({ conversationId: conv, workspace: repo, orchestrationMode: "complex" });
    const sawDriver = Promise.withResolvers();
    o.engineManager.runTurn = (options) => {
      const emit = options.onEvent;
      let cumulative = "";
      for (let i = 0; i < 40; i++) {
        const delta = `chunk-${i}:` + "x".repeat(4000);
        cumulative += delta;
        streamDeltas += delta;
        streamFullSum += cumulative.length;
        emit({ type: "tool_call", toolCallId: "stream_tc", kind: "execute", title: "npm build", status: "in_progress", outputDelta: delta, output: cumulative });
      }
      streamExpectedFull = cumulative;
      emit({ type: "tool_call", toolCallId: "big_delta_tc", status: "in_progress", outputDelta: bigDelta, output: bigDelta });
      for (const outputDelta of ["首帧", "续帧"]) emit({ type: "tool_call", toolCallId: "only_delta", outputDelta });
      emit({ type: "tool_call", toolCallId: "final_tc", kind: "edit", status: "completed", output: bigOutput, diff: bigDiff, input: bigInput });
      emit({ type: "tool_call", toolCallId: "exact_tc", status: "completed", output: "y".repeat(4096), diff: "z".repeat(4096), input: { path: "a.txt" } });
      emit({ type: "tool_call", toolCallId: "small_tc", status: "completed", output: "short out", diff: "small diff", input: { command: "ls" } });
      sawDriver.resolve();
      return { result: Promise.resolve({ status: "completed", assistantText: "工具全部完成" }) };
    };
    const delegated = await o.delegateTask({
      conversationId: conv, cwd: repo, workspace: repo, presetKey: "executor_codex", task: "触发大工具输出", mode: "async",
    });
    assert.ok(delegated.runId, JSON.stringify(delegated));
    await sawDriver.promise;
    await o.getTaskStatus({ taskId: delegated.taskId, wait: true, timeoutMs: 5000 });
    assert.equal(o.db.getRun(delegated.runId).status, "completed");

    const items = o.db.listTurnItems({ threadId: delegated.threadId, runId: delegated.runId, limit: 200 });
    const itemByTool = rawId => items.find(it => it.id.endsWith(`_${rawId}`));
    assert.equal(itemByTool("stream_tc").output, streamExpectedFull);
    assert.equal(itemByTool("final_tc").output, bigOutput);
    assert.equal(itemByTool("final_tc").diff, bigDiff);
    assert.deepEqual(itemByTool("final_tc").rawInput, bigInput);
    assert.equal(itemByTool("big_delta_tc").output, bigDelta);
    assert.equal(itemByTool("only_delta").output, "首帧续帧");

    const toolEvents = o.db.listEvents({ sinceSeq: 0, threadId: delegated.threadId, limit: 2000 }).filter(e => e.type === "tool_call");
    const byTool = rawId => toolEvents.filter(e => e.toolCallId === rawId);
    const streamEvents = byTool("stream_tc");
    assert.equal(streamEvents.length, 40);
    for (const e of streamEvents) {
      assert.equal("output" in e, false, "携带 outputDelta 的信号不得重复携带累计 output");
      assert.ok(typeof e.outputDelta === "string" && e.outputDelta.length <= 4096);
    }
    assert.equal(streamEvents.map(e => e.outputDelta).join(""), streamDeltas);
    const chunks = byTool("big_delta_tc");
    assert.ok(chunks.every(e => !("output" in e) && e.outputDelta.length <= 4096 && e.outputDelta.isWellFormed()));
    assert.equal(chunks.map(e => e.outputDelta).join("").length, bigDelta.length);
    assert.equal(chunks.map(e => e.outputDelta).join(""), bigDelta);
    assert.deepEqual(chunks.map(e => e.outputOffset), [0, 4095, 8191]);

    const finalEvt = byTool("final_tc")[0];
    assert.equal(finalEvt.output.length, 4096);
    assert.equal(finalEvt.outputTruncated, true);
    assert.equal(finalEvt.diff.length, 4096);
    assert.equal(finalEvt.diffTruncated, true);
    assert.equal(finalEvt.input.inputTruncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(finalEvt.input), "utf8") <= 4096);
    assert.notDeepEqual(finalEvt.input, bigInput);

    const exactEvt = byTool("exact_tc")[0];
    assert.equal(exactEvt.output, "y".repeat(4096));
    assert.equal(exactEvt.diff, "z".repeat(4096));
    assert.equal(exactEvt.outputTruncated, undefined);
    assert.equal(exactEvt.diffTruncated, undefined);
    assert.deepEqual(exactEvt.input, { path: "a.txt" });
    const smallEvt = byTool("small_tc")[0];
    assert.equal(smallEvt.output, "short out");
    assert.equal(smallEvt.diff, "small diff");
    assert.deepEqual(smallEvt.input, { command: "ls" });

    const totalEventBytes = toolEvents.reduce((sum, e) => sum + Buffer.byteLength(JSON.stringify(e)), 0);
    assert.ok(streamFullSum > 2_000_000, `累计全量帧应产生二次方级体量，实际 ${streamFullSum}`);
    assert.ok(totalEventBytes < streamFullSum / 10, `events 信号必须有界，累计 ${totalEventBytes} vs ${streamFullSum}`);
  } finally { await o.shutdown(); }
}));

test("后台空闲增量压实守双高水位、忙碌跳过、忽略 autoVacuum=0 且不打开未接管库", () =>
  withProjectSandbox("bg-compact", async dir => {
    const home = workspace(dir, "home"), o = orchestrator(dir, home);
    const idleRoot = workspace(dir, "idle-over"), belowRoot = workspace(dir, "below-wm");
    const busyRoot = workspace(dir, "busy-queued"), legacyRoot = workspace(dir, "legacy-av0");
    const unopenedRoot = workspace(dir, "unopened-proj");
    try {
      for (const [root, id] of [[idleRoot, "t-idle"], [belowRoot, "t-below"], [busyRoot, "t-busy"], [legacyRoot, "t-legacy"]]) {
        if (root === legacyRoot) {
          fs.mkdirSync(path.dirname(dbFile(root)), { recursive: true });
          sql(dbFile(root), raw => raw.exec("PRAGMA auto_vacuum=NONE; CREATE TABLE legacy_marker(x)"));
        }
        o.db.upsertThread({ id, workspace: root, status: "completed" });
      }
      for (const root of [idleRoot, busyRoot, legacyRoot]) freePages(dbFile(root));
      o.db.upsertRun({ id: "run-queued", threadId: "t-busy", status: "queued" });

      // 磁盘上已有库但本进程从未打开：后台巡检绝不触碰。
      const otherStore = openProjectStore(path.join(dir, "other-control"), unopenedRoot);
      otherStore.upsertThread({ id: "t-other", workspace: unopenedRoot, status: "completed" });
      otherStore.close();
      freePages(dbFile(unopenedRoot));
      const unopenedFile = dbFile(unopenedRoot);
      const unopenedSizeBefore = fs.statSync(unopenedFile).size;
      const unopenedMtimeBefore = fs.statSync(unopenedFile).mtimeMs;

      assert.ok(o.db.inspectProjectDb(idleRoot, small).overWatermark);
      assert.equal(o.db.inspectProjectDb(idleRoot, small).autoVacuum, 2);
      assert.ok(o.db.inspectProjectDb(busyRoot, small).overWatermark, "忙碌库前置同样超双高水位，验证是空闲门禁拦截");
      assert.equal(o.db.inspectProjectDb(legacyRoot, small).autoVacuum, 0);
      assert.ok(o.db.inspectProjectDb(legacyRoot, small).overWatermark, "遗留库前置同样超水位，验证是 autoVacuum 门禁拦截");
      assert.equal(o.db.listOpenedProjectRoots().some(r => fsPathKey(r) === fsPathKey(unopenedRoot)), false);

      const opts = { ...small, availableDiskBytes: 1024 * MiB, cooldownMs: 0 };
      const forRoot = (list, root) => list.find(r => fsPathKey(r.root) === fsPathKey(root));
      assert.equal(forRoot(o.compactIdleProjects(), idleRoot).skippedReason, "below_watermark");
      // Git 工作树也可以位于项目目录以外。合入持锁时，关联项目不能被判定为空闲。
      const linked = workspace(dir, "external-worktree");
      o.db.upsertThread({ id: "t-idle", workspace: idleRoot, worktreePath: linked });
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const waitForPathClosed = o.engineManager.waitForPathClosed;
      o.engineManager.waitForPathClosed = () => { entered.resolve(); return release.promise; };
      const merging = assert.rejects(o.integrateWorktree({ threadId: "t-idle", workspace: idleRoot }), /stop fixture/);
      try {
        await within(entered.promise, 2000, "worktree operation lock");
        assert.equal(forRoot(o.compactIdleProjects(opts), idleRoot).skippedReason, "active_tasks");
      } finally {
        release.reject(Error("stop fixture"));
        o.engineManager.waitForPathClosed = waitForPathClosed;
        await merging;
      }
      const lowDisk = forRoot(o.compactIdleProjects({ ...opts, availableDiskBytes: 1 }), idleRoot);
      assert.equal(lowDisk.skippedReason, "low_disk_space");
      assert.equal(lowDisk.vacuumed, false);
      const receipts = o.compactIdleProjects(opts);

      const idleRec = forRoot(receipts, idleRoot);
      assert.equal(idleRec.attempted, true);
      assert.equal(idleRec.vacuumed, true, JSON.stringify(idleRec));
      assert.equal(idleRec.vacuumMode, "incremental");
      assert.equal(idleRec.skippedReason, "");
      assert.ok(idleRec.freelistAfter < idleRec.freelistBefore && idleRec.freedBytes > 0);
      assert.equal(o.db.getThread("t-idle").id, "t-idle");
      const expectedReservePages = Math.ceil(small.reserveFreeBytes / o.db.inspectProjectDb(idleRoot).pageSize);
      assert.ok(o.db.inspectProjectDb(idleRoot).freelistCount <= expectedReservePages + 2);

      assert.equal(forRoot(receipts, belowRoot).skippedReason, "below_watermark");
      assert.equal(forRoot(receipts, belowRoot).attempted, false);
      assert.equal(forRoot(receipts, busyRoot).skippedReason, "active_tasks");
      assert.equal(forRoot(receipts, busyRoot).attempted, false);
      assert.equal(forRoot(receipts, legacyRoot).skippedReason, "auto_vacuum");
      assert.equal(forRoot(receipts, legacyRoot).attempted, false);
      assert.equal(o.db.inspectProjectDb(legacyRoot).autoVacuum, 0, "autoVacuum=0 遗留库不得被后台重建升级");

      assert.equal(forRoot(receipts, unopenedRoot), undefined);
      assert.equal(o.db.listOpenedProjectRoots().some(r => fsPathKey(r) === fsPathKey(unopenedRoot)), false);
      assert.equal(fs.statSync(unopenedFile).size, unopenedSizeBefore);
      assert.equal(fs.statSync(unopenedFile).mtimeMs, unopenedMtimeBefore);

      // 每项目冷却：刚压实过的项目在冷却期内跳过。
      const cooled = o.compactIdleProjects({ ...opts, cooldownMs: 5 * 60 * 1000 });
      assert.equal(forRoot(cooled, idleRoot).skippedReason, "cooldown");
      assert.equal(forRoot(cooled, idleRoot).attempted, false);

      // 排队解除后恢复空闲，可在冷却外安全增量回收。
      o.db.upsertRun({ id: "run-queued", threadId: "t-busy", status: "cancelled" });
      const afterIdle = o.compactIdleProjects(opts);
      const busyAfter = forRoot(afterIdle, busyRoot);
      assert.equal(busyAfter.attempted, true, JSON.stringify(busyAfter));
      assert.equal(busyAfter.vacuumed, true);
      assert.equal(busyAfter.vacuumMode, "incremental");
      assert.ok(busyAfter.freelistAfter < busyAfter.freelistBefore);
      assert.equal(o.db.inspectProjectDb(legacyRoot).autoVacuum, 0);
    } finally { await o.shutdown(); }
  }));

const workspaceKey = root => fsPathKey(root).replaceAll("\\", "/");
// Remove only the columns and indexes added by the migration, keeping the real table constraints.
function seedLegacyDatabase(file, workspace) {
  openOrchestratorDb(file).close();
  sql(file, raw => {
    raw.exec(`DROP INDEX idx_threads_root_conv; DROP INDEX idx_threads_ws_role_root;
    DROP INDEX idx_runs_root_conv; DROP INDEX idx_events_root_seq;
    ALTER TABLE threads DROP COLUMN root_conversation_id;
    ALTER TABLE runs DROP COLUMN root_conversation_id;
    ALTER TABLE events DROP COLUMN root_conversation_id;`);
    const insertThread = raw.prepare(`INSERT INTO threads
    (id, parent_thread_id, host_conversation_id, workspace_key, role, meta_json, created_at, started_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1)`);
    for (const row of [
    ["host", null, "Root-Host", "commander", { isNativeHost: true }],
    ["parent", "host", "", "executor", {}],
    ["child", "parent", "", "executor", {}],
    ["meta-root", null, "", "executor", { rootConversationId: "Root-Meta" }],
    ["meta-parent", null, "", "executor", { parentConversationId: "Root-Parent" }],
    ["cycle-a", "cycle-b", "", "executor", {}],
    ["cycle-b", "cycle-a", "", "executor", {}],
    ]) insertThread.run(row[0], row[1], row[2], workspaceKey(workspace), row[3], JSON.stringify(row[4]));
    const insertRun = raw.prepare("INSERT INTO runs (id, thread_id, meta_json, created_at, updated_at) VALUES (?, ?, ?, 1, 1)");
    insertRun.run("run-child", "child", "{}");
    insertRun.run("run-meta", "meta-root", "{}");
    insertRun.run("run-own", "missing", JSON.stringify({ rootConversationId: "Root-Run" }));
    const insertEvent = raw.prepare("INSERT INTO events (type, thread_id, payload_json, created_at) VALUES (?, ?, ?, 1)");
    insertEvent.run("legacy", "", JSON.stringify({ rootConversationId: "Root-Event" }));
    insertEvent.run("legacy", "", JSON.stringify({ swarm: { rootConversationId: "Root-Swarm" } }));
    insertEvent.run("legacy", "child", "{}");
    insertEvent.run("legacy", "", "{}");
  });
}
function rootRows(file, table, key = "id") {
  return sql(file, raw => raw.prepare(`SELECT ${key} AS key, root_conversation_id AS root FROM ${table} ORDER BY ${key}`)
    .all().map(row => [row.key, row.root]));
}

function queryPlan(raw, sql, ...params) {
  return raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail).join(" | ");
}

function withOrchestrator(name, action) {
  return withProjectSandbox(name, async dir => {
    const cwd = workspace(dir), o = orchestrator(dir, cwd);
    try { await action(o, cwd, dir); } finally { await o.shutdown(); }
  });
}
test("旧三表同事务补列回填、四个物理索引命中、写入继承与重开幂等", () =>
  withProjectSandbox("migration", dir => {
    const file = path.join(dir, "legacy.sqlite");
    seedLegacyDatabase(file, dir);
    let store = openOrchestratorDb(file);
    try {
      const raw = new DatabaseSync(file, { readOnly: true });
      try {
        for (const table of ["threads", "runs", "events"]) {
          assert.ok(raw.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === "root_conversation_id"), table);
        }
        assert.equal(raw.prepare("PRAGMA table_info(conversation_policies)").all().length, 6, "conversation_policies 保持六列");
        assert.match(queryPlan(raw, "SELECT * FROM threads WHERE root_conversation_id=? COLLATE NOCASE ORDER BY updated_at DESC", "Root-Host"), /idx_threads_root_conv/);
        assert.match(queryPlan(raw, "SELECT * FROM threads WHERE workspace_key=? AND role=? AND archived_at IS NULL AND root_conversation_id=? COLLATE NOCASE", workspaceKey(dir), "executor", "Root-Host"), /idx_threads_ws_role_root/);
        assert.match(queryPlan(raw, "SELECT * FROM runs WHERE root_conversation_id=? COLLATE NOCASE ORDER BY created_at DESC", "Root-Host"), /idx_runs_root_conv/);
        assert.match(queryPlan(raw, "SELECT * FROM events WHERE root_conversation_id=? COLLATE NOCASE AND seq>0 ORDER BY seq ASC", "Root-Host"), /idx_events_root_seq/);
      } finally {
        raw.close();
      }
      assert.deepEqual(rootRows(file, "threads"), [
        ["child", "Root-Host"], ["cycle-a", ""], ["cycle-b", ""], ["host", "Root-Host"],
        ["meta-parent", "Root-Parent"], ["meta-root", "Root-Meta"], ["parent", "Root-Host"],
      ]);
      assert.deepEqual(rootRows(file, "runs"), [["run-child", "Root-Host"], ["run-meta", "Root-Meta"], ["run-own", "Root-Run"]]);
      assert.deepEqual(rootRows(file, "events", "seq"), [[1, "Root-Event"], [2, "Root-Swarm"], [3, "Root-Host"], [4, ""]]);
    } finally {
      store.close();
    }

    const before = {
      threads: rootRows(file, "threads"), runs: rootRows(file, "runs"), events: rootRows(file, "events", "seq"),
    };
    store = openOrchestratorDb(file);
    try {
      assert.deepEqual({ threads: rootRows(file, "threads"), runs: rootRows(file, "runs"), events: rootRows(file, "events", "seq") }, before, "重复启动不重复改写历史归属");
      const child = store.upsertThread({ id: "new-child", parentThreadId: "child", workspace: dir, role: "executor" });
      assert.equal(child.rootConversationId, "Root-Host");
      assert.equal(child.meta.rootConversationId, "Root-Host");
      const run = store.upsertRun({ id: "new-run", threadId: child.id, status: "completed" });
      assert.equal(run.rootConversationId, "Root-Host");
      store.appendEvent({ type: "new_event", threadId: child.id }, 100);
      assert.deepEqual(store.listRuns({ rootConversationId: "root-host" }).map(row => row.id), ["run-child", "new-run"]);
      assert.ok(store.listThreads({ rootConversationId: "ROOT-HOST" }).some(row => row.id === child.id));
      assert.deepEqual(store.listEvents({ rootConversationId: "root-host" }).map(row => row.seq), [3, 100]);

      const raw = new DatabaseSync(file);
      try {
        assert.equal(raw.prepare("SELECT root_conversation_id AS root FROM events WHERE seq=100").get().root, "Root-Host");
        raw.prepare("UPDATE threads SET meta_json='{}' WHERE id=?").run(child.id);
      } finally {
        raw.close();
      }
      assert.deepEqual(store.listRoleThreads(dir, "executor", "ROOT-HOST").map(row => row.id), ["child", "parent", child.id], "花名册不再依赖 meta_json");
    } finally {
      store.close();
    }
  }));

test("会话 B 51 条事件不挤丢会话 A 单页，空页游标仍单调推进", () =>
  withOrchestrator("events", async (orchestrator, cwd) => {
    for (const [id, root] of [["thread-a", "conv-a"], ["thread-b", "conv-b"]]) {
      orchestrator.db.upsertThread({ id, workspace: cwd, cwd, role: "executor", meta: { rootConversationId: root, projectRoot: cwd } });
    }
    const first = orchestrator.db.appendEvent({ type: "marker", threadId: "thread-a", marker: "a" });
    for (let i = 0; i < 51; i++) orchestrator.db.appendEvent({ type: "marker", threadId: "thread-b", marker: `b-${i}` });
    const page = await orchestrator.getEvents({ conversationId: "conv-a", sinceSeq: 0, limit: 50 });
    assert.deepEqual(page.events.map(event => event.marker), ["a"]);
    assert.equal(page.nextSeq, page.latestSeq, "不相关的会话尾事件只推进游标，不进入本会话事件列表");
    assert.ok(page.nextSeq > first.seq);

    const latest = orchestrator.db.getLatestSeq();
    const empty = await orchestrator.getEvents({ conversationId: "conv-a", sinceSeq: latest, limit: 50 });
    assert.deepEqual(empty.events, []);
    assert.equal(empty.nextSeq, latest);
  }));

test("单会话归档跳过被动宿主、拒绝不可停在途成员且不误伤同库会话 B", () =>
  withOrchestrator("archive", async (orchestrator, cwd) => {
    const convA = "conv-a";
    const convB = "conv-b";
    const hostId = "thr_native_conv-a";
    orchestrator.db.upsertThread({
      id: hostId, provider: "antigravity", role: "commander", status: "running", workspace: cwd, cwd,
      hostConversationId: convA, nativeSessionId: convA,
      meta: { isNativeHost: true, memberName: "coordinator", projectRoot: cwd },
    });
    for (const [id, status] of [["a-blocked", "running"], ["a-done", "completed"]]) {
      orchestrator.db.upsertThread({ id, parentThreadId: hostId, role: "executor", status, workspace: cwd, cwd,
        activeRunId: id === "a-blocked" ? "run-a" : "", meta: { projectRoot: cwd } });
    }
    orchestrator.db.upsertRun({ id: "run-a", threadId: "a-blocked", status: "running", meta: { ownerPid: process.ppid } });
    orchestrator.db.upsertThread({ id: "b-running", role: "executor", status: "running", workspace: cwd, cwd,
      activeRunId: "run-b", meta: { rootConversationId: convB, projectRoot: cwd } });
    orchestrator.db.upsertRun({ id: "run-b", threadId: "b-running", status: "running", meta: { ownerPid: process.ppid } });

    await assert.rejects(orchestrator.deleteThread({ conversationId: convA, archiveConversation: true }), error => {
      assert.equal(error.code, "THREAD_STILL_RUNNING");
      return true;
    });
    for (const id of [hostId, "a-blocked", "a-done", "b-running"]) assert.equal(orchestrator.db.getThread(id).archived, false, id);
    assert.equal(orchestrator.db.getRun("run-b").status, "running");

    orchestrator.db.upsertRun({ id: "run-a", status: "completed" });
    orchestrator.db.upsertThread({ id: "a-blocked", status: "completed", activeRunId: null });
    const result = await orchestrator.deleteThread({ conversationId: convA, archiveConversation: true });
    assert.equal(result.deleted, true);
    assert.equal(result.rootConversationId, convA);
    assert.deepEqual(result.deletedIds.sort(), ["a-blocked", "a-done"]);
    assert.equal(orchestrator.db.getThread(hostId).archived, false, "被动顶层宿主不归档");
    assert.equal(orchestrator.db.getThread(hostId).status, "running", "被动顶层宿主不停止");
    assert.equal(orchestrator.db.getThread("b-running").archived, false);
    assert.equal(orchestrator.db.getThread("b-running").status, "running");
    assert.equal(orchestrator.db.getRun("run-b").status, "running");
  }));

test("存量空 meta 与空事件载荷从物理列恢复根会话", () =>
  withProjectSandbox("physical-fallback", async dir => {
    const cwd = workspace(dir, "workspace");
    const file = dbFile(cwd);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    seedLegacyDatabase(file, cwd);
    const o = orchestrator(dir, cwd);
    try {
      const page = await o.getEvents({ conversationId: "root-host", sinceSeq: 0 });
      const legacy = page.events.find(event => event.seq === 3);
      assert.ok(legacy, "payload_json='{}' 的存量回填事件不得被二次过滤丢弃");
      assert.equal(legacy.rootConversationId, "Root-Host");
      const policy = await o.getConversationPolicy({ threadId: "child" });
      assert.equal(policy.rootConversationId, "Root-Host", "meta_json='{}' 时从线程物理列还原根会话");
    } finally {
      await o.shutdown();
    }
  }));

test("强制归档等待异步收尾且不误伤同库会话 B", () =>
  withOrchestrator("archive-settling", async (orchestrator, cwd) => {
    const handles = [];
    const started = Promise.withResolvers();
    orchestrator.engineManager.runTurn = () => {
      let resolve;
      const handle = {
        result: new Promise(r => { resolve = r; }),
        cancels: 0,
        resolve: value => resolve(value),
        async cancel() { this.cancels++; resolve({ status: "interrupted" }); },
        async forceKill() { this.cancels++; setTimeout(() => resolve({ status: "interrupted" }), 15); },
        async respondPermission() {},
      };
      handles.push(handle);
      if (handles.length === 2) started.resolve();
      return handle;
    };
    await orchestrator.setConversationPolicy({ conversationId: "conv-a", orchestrationMode: "relay", workspace: cwd });
    await orchestrator.setConversationPolicy({ conversationId: "conv-b", orchestrationMode: "relay", workspace: cwd });
    const taskA = await orchestrator.delegateTask({ conversationId: "conv-a", cwd, workspace: cwd, presetKey: "executor_codex", task: "会话 A" });
    const taskB = await orchestrator.delegateTask({ conversationId: "conv-b", cwd, workspace: cwd, presetKey: "executor_codex", task: "会话 B" });
    await within(started.promise, 4000, "both runs started");

    const result = await orchestrator.deleteThread({ conversationId: "conv-a", archiveConversation: true, force: true });
    assert.deepEqual(result.deletedIds, [taskA.threadId]);
    assert.equal(handles[0].cancels, 1);
    assert.equal(orchestrator.db.getRun(taskA.runId).status, "interrupted");
    assert.equal(orchestrator.db.getThread(taskA.threadId).archived, true);
    assert.equal(handles[1].cancels, 0);
    assert.equal(orchestrator.db.getRun(taskB.runId).status, "running");
    assert.equal(orchestrator.db.getThread(taskB.threadId).archived, false);

    handles[1].resolve({ status: "completed" });
    for (let i = 0; i < 200 && orchestrator.db.getRun(taskB.runId)?.status === "running"; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(orchestrator.db.getRun(taskB.runId).status, "completed");
  }));

test("缓存统计未打开库只读页头，五区守恒且无跨库打开", () =>
  withOrchestrator("stat", async (o, root, dir) => {
    const other = workspace(dir, "other");

    for (const workspace of [root, other]) {
      const seed = openOrchestratorDb(dbFile(workspace));
      try { archive(seed, workspace, `archived-${path.basename(workspace)}`); } finally { seed.close(); }
    }
    freePages(dbFile(other));
    const before = [root, other].map(workspace => fs.readdirSync(tower(workspace), { recursive: true }).sort());
    const status = await o.getRuntimeCacheStatus({ workspace: other, _sqliteCompactOptions: small });
    assert.ok(status.sqlite.overWatermark && status.sqlite.reclaimableBytes > 0);
    assert.equal((await o.getRuntimeCacheStatus({ workspace: other })).sqlite.reclaimableBytes, 0);
    assert.equal(status.sqlite.source, "header");
    assert.equal(typeof status.scannedAt, "number");
    assert.equal(status.projectIdle, true);
    assert.deepEqual(status.archivedThreads, { inspected: false, threadCount: 0, skippedCount: 0, runCount: 0,
      turnItemCount: 0, estimatedBytes: 0, preservedBoardThreads: 0, preservedWorktreeRuns: 0 });
    assert.deepEqual(Object.keys(status.areas), ["tmp", "testRuns", "logs", "conversations", "worktrees"]);
    assert.equal(Object.values(status.areas).reduce((sum, area) => sum + area.reclaimableBytes, 0), status.reclaimableBytes);
    await o.getRuntimeCacheStatus({ threadId: "unknown", conversationId: "unknown" });
    assert.deepEqual([root, other].map(workspace => fs.readdirSync(tower(workspace), { recursive: true }).sort()), before);
    o.db.upsertThread({ id: "orphan", workspace: other, status: "running", activeRunId: "missing-run" });
    const cleaned = await o.cleanRuntimeCache({ workspace: other, ...conversations });
    assert.deepEqual(cleaned.reconciledThreads.orphanExternal, ["orphan"]);
    assert.equal(cleaned.archivedThreadsPurged.affectedThreads, 1);
    assert.deepEqual(fs.readdirSync(tower(root), { recursive: true }).sort(), before[0]);
  }));

test("归档墓碑与保留项，归档水位、原生同步、UTF-8 统计与重启 SSE 游标", () =>
  withProjectSandbox("purge", async dir => {
    const root = workspace(dir, "project");
    const appDataDir = path.join(dir, "host");
    const host = "12345678-0000-4000-8000-123456789abc";
    const native = "23456789-0000-4000-8000-123456789abc";
    const phantom = "34567890-0000-4000-8000-123456789abc";
    const hostThread = `thr_native_${host}`;
    const nativeThread = `thr_native_${native}`;
    const phantomThread = `thr_native_${phantom}`;
    fs.mkdirSync(path.join(appDataDir, "brain"), { recursive: true });
    for (const id of [host, native]) write(resolveTranscriptPath(id, appDataDir), "");
    const o = orchestrator(dir, root);
    let maxSeq;
    try {
      await o.updateHostContext({ appDataDir });
      archive(o.db, root, hostThread, { hostConversationId: host, role: "commander" });
      archive(o.db, root, nativeThread, { hostConversationId: native, parentThreadId: hostThread, role: "executor" });
      archive(o.db, root, "board", { parentThreadId: hostThread, meta: { keepBoardHistory: true }, nativeSessionId: "managed-board" });
      archive(o.db, root, "work", { parentThreadId: hostThread });
      archive(o.db, root, "proposal");
      archive(o.db, root, "plain");
      const live = tower(root, "worktrees", "live");
      fs.mkdirSync(live, { recursive: true });
      archive(o.db, root, "bound", { worktreePath: live });
      archive(o.db, root, phantomThread, { hostConversationId: phantom, parentThreadId: hostThread, status: "running", archivedAt: null });
      o.db.upsertRun({ id: "run-work", threadId: "work", meta: { worktree: { id: "old-worktree", branch: "merged",
        repoRoot: root, outcome: "integrated", worktreePath: tower(root, "worktrees", "gone") } } });
      o.db.putSpecProposal(root, { id: "proposal", runId: "run-proposal", rootConversationId: host, status: "approved", createdAt: 1 });
      o.db.upsertRuntimeRequest({ id: "resolved", threadId: "plain", status: "resolved" });
      o.db.upsertHealthIncident({ id: "incident", threadId: "plain", kind: "failed", detail: "旧故障" });
      o.db.appendEvent({ type: "old", threadId: "plain" });
      o.db.appendEvent({ type: "latest", threadId: "plain" });
      const status = await o.getRuntimeCacheStatus({ workspace: root });
      assert.deepEqual([status.archivedThreads.threadCount, status.archivedThreads.skippedCount,
        status.archivedThreads.runCount, status.archivedThreads.turnItemCount, status.archivedThreads.preservedBoardThreads,
        status.archivedThreads.preservedWorktreeRuns], [5, 2, 5, 5, 1, 1]);
      assert.ok(status.archivedThreads.estimatedBytes >= Buffer.byteLength("发言 plain"));
      archive(o.db, root, "new", { archivedAt: status.scannedAt + 1 });
      const cleaned = await o.cleanRuntimeCache({ workspace: root, ...conversations, archivedBefore: status.scannedAt });
      assert.equal(cleaned.errors, undefined);
      const receipt = cleaned.archivedThreadsPurged;
      assert.deepEqual([receipt.committed, receipt.affectedThreads, receipt.deletedRuns, receipt.deletedTurnItems, receipt.deletedRequests,
        receipt.deletedIncidents, receipt.preservedBoardThreads, receipt.preservedWorktreeRuns], [true, 5, 2, 5, 1, 1, 1, 1], JSON.stringify(receipt));
      for (const id of ["board", "work", "proposal"]) assert.equal(o.db.getRun(`run-${id}`).assistantText, `发言 ${id}`);
      for (const id of [nativeThread, "board", "work", "proposal", "plain"]) {
        assert.ok(o.db.getThread(id).meta.historyPurgedAt);
        assert.deepEqual(o.db.listTurnItems({ threadId: id }), []);
      }
      for (const id of [hostThread, phantomThread, "new", "bound"]) assert.ok(o.db.getTurnItem(`item-${id}`, id));
      assert.ok(o.db.getThread(phantomThread).archived);
      assert.equal(o.db.getThread(nativeThread).parentThreadId, hostThread);
      assert.equal(o.db.getRun("run-plain"), null);
      assert.equal(o.db.getTaskRun("task-plain"), null);
      assert.equal(o.db.getRuntimeRequest("resolved"), null);
      assert.equal(o.db.getHealthIncident("incident"), null);
      assert.ok(o.db.isManagedChildSession("managed-board"));
      await o.getBootstrap({ conversationId: native, appDataDir, workspace: root });
      const board = await o.getBootstrap({ conversationId: host, appDataDir, workspace: root });
      assert.equal(board.boardMessages.find(message => message.runId === "run-board")?.text, "发言 board");
      const { history } = await o.listWorktrees({ conversationId: host, workspace: root });
      assert.equal(history.find(entry => entry.runId === "run-work")?.summary, "发言 work");
      assert.equal(o.db.getConversationThread(native).archived, true);
      assert.ok(o.db.getThread(nativeThread).meta.historyPurgedAt);
      assert.equal(o.db.upsertThread({ id: nativeThread, archived: false }).archived, true);
      assert.ok(o.db.getThread(nativeThread).meta.historyPurgedAt);
      // Put the newest seq on a purged thread and verify the sole retained event survives a daemon restart.
      maxSeq = o.db.appendEvent({ type: "latest", threadId: "plain" }).seq;
      o.db.upsertTurnItem({ id: "late-item", threadId: "plain", type: "reasoning", text: "旧明细" });
      await o.cleanRuntimeCache({ workspace: root, ...conversations });
      assert.deepEqual(o.db.listEvents({ threadId: "plain" }).map(event => event.seq), [maxSeq]);
      assert.equal((await o.getRuntimeCacheStatus({ workspace: root })).archivedThreads.threadCount, 0);
    } finally { await o.shutdown(); }
    const reopened = orchestrator(dir, root);
    try {
      assert.equal(reopened.db.getLatestSeq(), maxSeq);
      assert.ok(reopened.db.appendEvent({ type: "after_restart", threadId: "plain" }).seq > maxSeq);
      assert.equal(reopened.db.getConversationThread(native).archived, true);
      assert.ok(reopened.db.isManagedChildSession("managed-board"));
    } finally { await reopened.shutdown(); }
  }));

test("忙碌门禁、嵌套项目隔离与真实增量回收，保留已有空闲页", () =>
  withOrchestrator("delta", async (o, root, dir) => {
    const nested = workspace(root, "nested");

    archive(o.db, root, "parent-archive");
    archive(o.db, nested, "nested-archive");
    o.db.upsertRuntimeRequest({ id: "pending", threadId: "parent-archive" });
    const busy = await o.cleanRuntimeCache({ workspace: root, ...conversations });
    assert.equal(busy.archivedThreadsPurged.skippedReason, "active_tasks");
    assert.equal(busy.sqliteCompaction.vacuumSkippedReason, "active_tasks");
    assert.ok(o.db.getTurnItem("item-parent-archive"));
    const nestedResult = await o.cleanRuntimeCache({ workspace: nested, ...conversations });
    assert.equal(nestedResult.archivedThreadsPurged.affectedThreads, 1);
    assert.ok(o.db.getTurnItem("item-parent-archive"));
    assert.equal(o.db.getTurnItem("item-nested-archive"), null);
    o.db.upsertRuntimeRequest({ id: "pending", threadId: "parent-archive", status: "resolved" });
    o.db.upsertTurnItem({ id: "heavy", threadId: "parent-archive", type: "tool_call", output: "明".repeat(24000) });
    freePages(dbFile(root));
    const bytesBefore = fs.statSync(dbFile(root)).size;
    const oldFree = o.db.inspectProjectDb(root).freelistCount;
    const { sqliteCompaction: compaction, archivedThreadsPurged: receipt, errors } =
      await o.cleanRuntimeCache({ workspace: root, ...conversations });
    assert.equal(errors, undefined);
    assert.ok(receipt.deltaFreePages > 0);
    assert.equal(compaction.vacuumMode, "incremental");
    assert.equal(compaction.reclaimedPages, receipt.deltaFreePages);
    assert.equal(compaction.after.freelistCount, oldFree);
    assert.ok(oldFree > 0);
    assert.equal(compaction.checkpointedAfterVacuum, true);
    assert.equal(compaction.fileBytesBefore, bytesBefore);
    assert.equal(compaction.fileBytesAfter, fs.statSync(dbFile(root)).size);
    assert.equal(compaction.physicalFreedBytes, bytesBefore - compaction.fileBytesAfter);
    assert.ok(compaction.physicalFreedBytes > 16384);
  }));

test("归档清除每批至多 20 条，失败批次回滚且后续可重试", () =>
  withOrchestrator("retry", async (o, root, dir) => {

    for (let i = 0; i < 21; i++) archive(o.db, root, `batch-${i}`);
    const raw = new DatabaseSync(dbFile(root));
    try {
      raw.exec(`CREATE TRIGGER abort_second_batch BEFORE UPDATE OF meta_json ON threads
        WHEN (SELECT count(*) FROM threads WHERE json_extract(meta_json, '$.historyPurgedAt') IS NOT NULL) = 20
        BEGIN SELECT RAISE(ABORT, 'test rollback'); END`);
      const first = await o.cleanRuntimeCache({ workspace: root, ...conversations });
      assert.equal(first.archivedThreadsPurged.committed, true);
      assert.equal(first.archivedThreadsPurged.affectedThreads, 20);
      assert.equal(first.archivedThreadsPurged.skippedThreads, 1);
      assert.equal(first.archivedThreadsPurged.deletedTurnItems, 20);
      assert.equal(first.archivedThreadsPurged.skippedReason, "purge_failed");
      const remaining = o.db.listProjectThreads(root, { includeArchived: true }).filter(t => !t.meta.historyPurgedAt);
      assert.equal(remaining.length, 1);
      assert.ok(o.db.getTaskRun(`task-${remaining[0].id}`));
      assert.ok(o.db.getTurnItem(`item-${remaining[0].id}`));
      raw.exec("DROP TRIGGER abort_second_batch");
      const retry = await o.cleanRuntimeCache({ workspace: root, ...conversations });
      assert.equal(retry.archivedThreadsPurged.affectedThreads, 1);
      assert.equal(retry.status.archivedThreads.threadCount, 0);
    } finally { raw.close(); }
  }));

test("目标项目在另一个连接上创建的忙线程只在原库收尾", () =>
  withOrchestrator("late-row", async (o, root, dir) => {
    const other = workspace(dir, "other");

    o.db.upsertThread({ id: "existing", workspace: other });
    const observerProject = workspace(dir, "observer");
    o.db.upsertThread({ id: "observed", workspace: observerProject, status: "completed" });
    let observed;
    o.subscribe(event => {
      if (event.threadId === "late") observed = o.db.getThread("observed")?.status;
    });
    const writer = openOrchestratorDb(dbFile(other));
    try { writer.upsertThread({ id: "late", workspace: other, status: "running" }); } finally { writer.close(); }
    const res = await o.cleanRuntimeCache({ workspace: other, ...conversations });
    assert.deepEqual(res.reconciledThreads?.orphanExternal, ["late"]);
    assert.equal(o.db.listProjectThreads(other).find(t => t.id === "late").status, "interrupted");
    assert.equal(fs.existsSync(dbFile(root)), false);
    assert.equal(observed, "completed", "独立订阅者仍能读取自己的项目");
  }));

test("批间新出现的工作树和事务开始前入队的任务，均能拦住剩余删除", () =>
  withOrchestrator("batch-gate", async (o, root, dir) => {

    const shell = tower(root, "worktrees", "new");
    for (let i = 0; i < 21; i++) archive(o.db, root, `thread-${i}`, { cwd: shell });
    const purge = o.db.purgeProjectArchivedHistory;
    let batches = 0;
    o.db.purgeProjectArchivedHistory = (...args) => {
      const result = purge(...args);
      if (++batches === 1) fs.mkdirSync(shell, { recursive: true });
      return result;
    };
    const first = await o.cleanRuntimeCache({ workspace: root, ...conversations });
    assert.equal(first.archivedThreadsPurged.affectedThreads, 20);
    assert.equal(first.archivedThreadsPurged.skippedThreads, 1);

    fs.rmdirSync(shell);
    o.db.purgeProjectArchivedHistory = (...args) => {
      o.db.upsertThread({ id: "other-task", workspace: root });
      o.db.upsertRuntimeRequest({ id: "new-request", threadId: "other-task" });
      return purge(...args);
    };
    const second = await o.cleanRuntimeCache({ workspace: root, ...conversations });
    assert.equal(second.archivedThreadsPurged.skippedReason, "active_tasks");
    assert.equal(second.archivedThreadsPurged.committed, false);
    assert.equal(second.status.archivedThreads.threadCount, 1);
  }));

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

function sourceSteps({ output, thinking, args, user = "用户原话", answer = "最终完整回复" }) {
  return [
    { type: "USER_INPUT", step_index: 1, content: user },
    { type: "PLANNER_RESPONSE", step_index: 2, status: "DONE", thinking, tool_calls: [{ name: "run_command", args }] },
    { type: "GENERIC", step_index: 3, status: "DONE", content: output },
    { type: "PLANNER_RESPONSE", step_index: 4, status: "DONE", content: answer },
  ];
}

test("宿主同步的存储与事件只写预览，解析与详情仍可读取完整正文", () =>
  withProjectSandbox("source-mirror", async dir => {
    const root = workspace(dir, "project");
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
    const o = orchestrator(dir, root);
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

test("去重提交前项目转忙、短字段与原件不同或原件被移走，均保留完整副本", () =>
  withOrchestrator("mirror-race", async (o, root, dir) => {
    const conv = hostId(11);
    const id = threadId(conv);
    const output = "x".repeat(16000);
    const args = { command: "original" };
    const source = writeTranscript(dir, conv, sourceSteps({ output, args }));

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
  }));

const slimOpts = root => ({ workspace: root, areas: ["conversations"], slimNativeMirrors: true });
const crlfLines = steps => steps.map(step => JSON.stringify(step) + "\r\n").join("");

test("重复 step_index 跳过前面失配行、命中与库内一致的较后行，记录字节偏移并精准回读该行", () =>
  withOrchestrator("duplicate-step", async (o, root, dir) => {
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
  }));

test("无编号步骤跨 64 KiB 读取，跳过损坏行仍按字节定位，转录移动后能凭原件回读", () =>
  withOrchestrator("byte-offset", async (o, root, dir) => {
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

    await o.updateHostContext({ appDataDir: dir });
    o.db.upsertThread({ id, provider: "antigravity", hostConversationId: conv, status: "waiting", workspace: root });
    const itemId = event.item.id;
    o.db.upsertTurnItem({ id: itemId, threadId: id, type: "reasoning", text: thinking });
    assert.equal((await o.cleanRuntimeCache(slimOpts(root))).nativeMirrorsSlimmed.slimmedItems, 1);
    assert.equal(o.db.getTurnItem(itemId).meta.nativeMirror.sourceOffset, prefix.length);
    fs.writeFileSync(file, "\n" + planner);
    const result = await o.readThread({ threadId: id, itemId, textOffset: thinking.length - 15 });
    assert.equal(result.item.text, thinking.slice(-15));
  }));

test("被动顶层主对话 running 时精简已完结条目，流式条目、待审批主对话与活跃原生子成员仍受保护", () =>
  withOrchestrator("passive-host", async (o, root, dir) => {
    const [host, member] = [hostId(14), hostId(15)];
    const output = "历史".repeat(3000);
    const thinking = "推理".repeat(1000);
    const args = { command: "done" };
    for (const conv of [host, member]) writeTranscript(dir, conv, sourceSteps({ output, thinking, args }));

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
  }));
function iso(ms) {
  return new Date(ms).toISOString();
}

function appendTranscript(appDataDir, conversationId, steps) {
  fs.appendFileSync(resolveTranscriptPath(conversationId, appDataDir), steps.map(step => JSON.stringify(step)).join("\n") + "\n");
}

function writeRoster(appDataDir, root, worker) {
  const swarmDir = path.join(appDataDir, "brain", root, ".system_generated", "swarm");
  fs.mkdirSync(swarmDir, { recursive: true });
  const membersFile = path.join(swarmDir, "members.json");
  fs.writeFileSync(membersFile, JSON.stringify({ title: "roster", members: {
    coordinator: { role: "coordinator", conversation_id: root },
    worker: { role: "worker", conversation_id: worker, wake_mode: "mentions", applied_model: "gemini-4-argon-high" },
  } }));
  return { swarmDir, membersFile };
}

function historyEventCount(tower, worker) {
  return tower.db.listEvents({ limit: 2000 }).filter(event =>
    event.threadId === `thr_native_${worker}` && ["tool_call", "message_delta"].includes(event.type)).length;
}

test("看板轻量事件、转录重启续读和截断恢复", () => withProjectSandbox("transcript", async dir => {
  const cwd = workspace(dir), appDataDir = workspace(dir, "host");
  const root = hostId(21), worker = hostId(22), id = threadId(worker);
  const { swarmDir } = writeRoster(appDataDir, root, worker);
  writeTranscript(appDataDir, root, []);
  const t0 = Date.parse("2026-11-23T09:00:00Z");
  const step = (step_index, content) => ({ type: "PLANNER_RESPONSE", step_index,
    created_at: iso(t0 + step_index * 1000), status: "DONE", content, tool_calls: [] });
  writeTranscript(appDataDir, worker, [
    { type: "USER_INPUT", step_index: 1, created_at: iso(t0), content: "历史任务" },
    { ...step(2, ""), tool_calls: [{ name: "read_file", args: { path: "a.txt" } }] },
    { type: "GENERIC", step_index: 3, created_at: iso(t0 + 3000), status: "DONE", content: "旧输出" },
    step(4, "历史完成"),
  ]);
  const board = Array.from({ length: 24 }, (_, i) => ({ seq: i + 1, agent: i % 2 ? "worker" : "coordinator",
    text: (i % 2 ? "@coordinator " : "@worker ") + "消息".repeat(80), time: iso(t0 + i * 1000) }));
  write(path.join(swarmDir, "board.jsonl"), crlfLines(board));
  const params = { conversationId: root, appDataDir, workspace: cwd };
  const checkpoint = o => {
    const { completedAt, durationMs, meta } = o.db.getThread(id);
    return { completedAt, durationMs, offset: meta.nativeTranscriptOffset, count: historyEventCount(o, worker) };
  };
  let first, o = orchestrator(dir, cwd);
  try {
    await o.setConversationPolicy({ conversationId: root, workspace: cwd, orchestrationMode: "relay" });
    const payload = await o.getEvents(params);
    const event = o.db.listEvents({ limit: 2000 }).findLast(e => e.type === "swarm_snapshot");
    assert.equal(payload.boardMessages.length, board.length);
    assert.ok(payload.collaborationEdges.length > 0);
    assert.deepEqual([event.swarm.messageCount, event.swarm.edgeCount], [board.length, payload.collaborationEdges.length]);
    assert.ok(Buffer.byteLength(JSON.stringify(event)) < 2048 && !("messages" in event.swarm) && !("edges" in event.swarm));
    first = checkpoint(o);
    assert.ok(Object.values(first).every(n => n > 0));
  } finally { await o.shutdown(); }
  o = orchestrator(dir, cwd);
  try {
    await o.getEvents(params);
    assert.deepEqual(checkpoint(o), first);
    appendTranscript(appDataDir, worker, [step(5, "新消息")]);
    await o.getEvents(params);
    assert.equal(checkpoint(o).count, first.count + 1);
    assert.ok(checkpoint(o).offset > first.offset);
  } finally { await o.shutdown(); }
  const file = writeTranscript(appDataDir, worker, [step(1, "重建后消息")]);
  const opts = { appDataDir, conversationId: worker, fromByteOffset: first.offset };
  const snap = await readNativeTranscriptSnapshot({ ...opts, initialUsage: { inputTokens: 999 },
    initialPendingTools: [{ toolCallId: "stale" }], initialOpenReasoning: { stepIdx: 99, text: "stale" } });
  assert.deepEqual([snap.nextByteOffset, snap.pendingTools, snap.openReasoning, snap.usage.inputTokens], [fs.statSync(file).size, [], null, 0]);
  assert.ok(!snap.events.some(e => ["tool_call", "reasoning_delta"].includes(e.type)));
  const replayed = [];
  const watcher = ingestNativeConversation({ ...opts, followSubagents: false, watch: false, onEvent: e => replayed.push(e) });
  try {
    await watcher.initialSyncPromise;
    assert.equal(watcher.getOffset(), snap.nextByteOffset);
    assert.ok(replayed.some(e => e.type === "message_delta" && e.text.includes("重建后消息")));
  } finally { watcher.stop(); }
}));

test("花名册索引不重复解析，子 watcher 不重复轮询，空闲三级退避并在新消息时恢复", () => withProjectSandbox("poll-cache", async dir => {
  const appDataDir = path.join(dir, "host");
  fs.mkdirSync(appDataDir, { recursive: true });
  const root = "56789012-0000-4000-8000-123456789abc";
  const worker = "67890123-0000-4000-8000-123456789abc";
  const plain = "78901234-0000-4000-8000-123456789abc";
  const t0 = Date.parse("2026-11-23T10:00:00.000Z");
  writeTranscript(appDataDir, root, []);
  writeTranscript(appDataDir, worker, [
    { type: "PLANNER_RESPONSE", step_index: 1, created_at: iso(t0), status: "DONE", content: "等待", tool_calls: [] },
  ]);
  writeTranscript(appDataDir, plain, [
    { type: "PLANNER_RESPONSE", step_index: 1, created_at: iso(t0), status: "DONE", content: "空闲", tool_calls: [] },
  ]);
  const { membersFile } = writeRoster(appDataDir, root, worker);
  const originalReadFileSync = fs.readFileSync;
  let rosterReads = 0;
  fs.readFileSync = function (file, ...args) {
    if (path.resolve(String(file)) === path.resolve(membersFile)) rosterReads++;
    return originalReadFileSync.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  let rootWatcher;
  let watcher;
  try {
    assert.equal(resolveNativeSwarmLocation(plain, appDataDir), null);
    assert.equal(resolveNativeSwarmLocation(plain, appDataDir), null);
    assert.equal(resolveNativeSwarmLocation(worker, appDataDir)?.rootConversationId, root);
    assert.equal(resolveNativeSwarmLocation(worker, appDataDir)?.rootConversationId, root);
    assert.equal(rosterReads, 1, "未命中与正向命中均复用指纹索引，不重复解析");

    rootWatcher = ingestNativeConversation({ appDataDir, conversationId: root, watch: false, pollIntervalMs: 800 });
    await rootWatcher.initialSyncPromise;
    const beforeRootSync = rosterReads;
    await rootWatcher.syncNow();
    assert.equal(rosterReads - beforeRootSync, 1, "根 watcher 同步一拍只读取一次花名册，子 watcher 不重复轮询");
    rootWatcher.stop();
    rootWatcher = null;

    watcher = ingestNativeConversation({
      appDataDir,
      conversationId: plain,
      followSubagents: false,
      watch: true,
      pollIntervalMs: 800,
    });
    await watcher.initialSyncPromise;
    assert.equal(watcher.getPollDelayMs(), 800);
    for (let idle = 1; idle <= 8; idle++) {
      await watcher.syncNow({ resetIdle: false });
      assert.equal(watcher.getPollDelayMs(), idle >= 8 ? 10000 : idle >= 2 ? 3000 : 800);
    }
    await watcher.syncNow();
    assert.equal(watcher.getPollDelayMs(), 800, "显式 syncNow 立即恢复活跃轮询");
    appendTranscript(appDataDir, plain, [
      { type: "PLANNER_RESPONSE", step_index: 2, created_at: iso(t0 + 1000), status: "DONE", content: "新消息", tool_calls: [] },
    ]);
    await watcher.syncNow({ resetIdle: false });
    assert.equal(watcher.getPollDelayMs(), 800, "新字节写入立即恢复活跃轮询");
  } finally {
    watcher?.stop();
    rootWatcher?.stop();
    fs.readFileSync = originalReadFileSync;
    syncBuiltinESMExports();
  }
}));

test("只清选区、拒绝并发，保护链接与嵌套规范", () => withOrchestrator("areas", async (o, root) => {
  const tmp = tower(root, "tmp", "discard");
  const log = tower(root, "logs", "stale.tmp");
  const testRun = tower(root, "test-runs", "old", "discard");
  const spec = tower(root, "tmp", "nested", ".agent-tower", "spec", "keep.md");
  const gitignore = tower(root, "tmp", ".gitignore");
  for (const file of [tmp, log, testRun, spec, gitignore]) write(file, "data");
  const link = tower(root, "tmp", "link");
  fs.symlinkSync(path.dirname(spec), link, process.platform === "win32" ? "junction" : "dir");
  const before = await o.getRuntimeCacheStatus({ workspace: root });
  assert.equal(before.areas.tmp.reclaimableBytes, 4);
  await assert.rejects(o.cleanRuntimeCache({ workspace: root, purgeArchivedThreads: true }), { code: "INVALID_PARAMS" });
  const outcomes = await Promise.allSettled(Array.from({ length: 2 }, () =>
    o.cleanRuntimeCache({ workspace: root, areas: ["tmp"] })));
  assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 1);
  assert.equal(outcomes.find(outcome => outcome.status === "rejected").reason.code, "RUNTIME_CACHE_CLEAN_BUSY");
  assert.ok(!fs.existsSync(tmp));
  for (const file of [log, testRun, spec, gitignore]) assert.ok(fs.existsSync(file), file);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  unlinkDirectory(link);
}));

// All Git checks share one real repository and one initial commit.
test("Git 隔离、忽略规则迁移、脏树保护与维护清理", () => withProjectSandbox("git", async dir => {
  process.env.PATH = gitPath;
  const root = project(dir, "repo"), control = path.join(dir, "control");
  const ignore = path.join(root, ".gitignore");
  fs.writeFileSync(ignore, "user/\r\n.agent-tower/\r\n");
  write(tower(root, ".gitignore"), "*\n");
  ensureStorageIgnoreRules(root);
  const stamp = fs.statSync(ignore).mtimeMs;
  ensureStorageIgnoreRules(root);
  assert.equal(fs.statSync(ignore).mtimeMs, stamp);
  assert.ok(fs.readFileSync(ignore, "utf8").includes("user/\r\n"));
  const paths = ["spec/INDEX.md", "spec/01-business/a.md", "spec/02-coding/b.md", "logs/x", "tmp/t", "conversations/db", "spec/other.md"];
  const files = paths.map(p => ".agent-tower/" + p);
  assert.deepEqual(git(root, "check-ignore", "--no-index", ...files).split("\n"), files.slice(3));
  const index = path.join(dir, "alternate.index");
  const prior = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE };
  try {
    Object.assign(process.env, { GIT_DIR: dir, GIT_WORK_TREE: dir, GIT_INDEX_FILE: index + ".other" });
    assert.equal(await getRepoRoot(root), canonicalFsPath(root));
    await runGit(["add", ".gitignore"], { cwd: root, env: { GIT_INDEX_FILE: index } });
    assert.ok(fs.existsSync(index) && !fs.existsSync(index + ".other"));
    assert.equal((await runGit(["diff", "--cached", "--name-only"], { cwd: root })).stdout.trim(), "");
  } finally {
    for (const [k, v] of Object.entries(prior)) if (v == null) delete process.env[k]; else process.env[k] = v;
  }
  const addTree = name => {
    const worktreePath = tower(root, "worktrees", name), branch = "tower/" + name;
    git(root, "worktree", "add", "-q", "-b", branch, worktreePath);
    return { worktreePath, branch };
  };
  const a = addTree("a"), dirty = addTree("dirty");
  const o = orchestrator(dir, root);
  try {
    o.db.upsertThread({ id: "member", workspace: root, cwd: a.worktreePath, worktreePath: a.worktreePath,
      meta: { memberName: "执行员甲" } });
    write(path.join(dirty.worktreePath, "dirty.txt"), "keep");
    o.db.upsertThread({ id: "bound-by-id", workspace: root, worktreePath: dirty.worktreePath });
    o.db.upsertRun({ id: "queued", threadId: "bound-by-id", status: "queued" });
    const durable = tower(dirty.worktreePath, "docs", "history.md");
    write(durable, "keep");
    const missing = tower(root, "worktrees", "missing");
    const chosen = await o.cleanRuntimeCache({ workspace: root, areas: ["worktrees"], worktreePaths: [a.worktreePath, dirty.worktreePath, missing] });
    assert.deepEqual(chosen.selectedAreas, ["worktrees"]);
    assert.deepEqual(chosen.notFoundWorktreePaths, [missing]);
    assert.deepEqual(chosen.removedWorktrees.map(w => w.worktreePath), [a.worktreePath]);
    assert.deepEqual(chosen.skippedWorktrees.map(w => w.worktreePath), [dirty.worktreePath]);
    const reasons = chosen.skippedWorktrees[0].reasons.map(r => r.code);
    for (const code of ["active_thread", "untracked_files", "protected_files"]) assert.ok(reasons.includes(code), reasons.join());
    assert.equal(chosen.sqliteCompaction, null);
    assert.equal(fs.readFileSync(durable, "utf8"), "keep");
  } finally { await o.shutdown(); }
  const b = addTree("b");
  write(tower(root, "logs", "tower.log"), "log");
  const old = new Date(Date.now() - 8 * 86400000);
  for (const tree of [b, dirty]) fs.utimesSync(tree.worktreePath, old, old);
  sql(dbFile(root), db => {
    db.exec(`WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows WHERE i<1501)
      INSERT INTO events(type,payload_json,created_at) SELECT 'update','{}',i FROM rows`);
    const result = clean(control, root, true);
    assert.deepEqual([result.removedWorktrees, result.databases], [1, 1]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM events").get().n, 1500);
    assert.equal(fs.statSync(dbFile(root) + "-wal").size, 0);
  });
  assert.ok(!fs.existsSync(b.worktreePath) && fs.existsSync(dirty.worktreePath));
  const branches = git(root, "branch", "--list");
  for (const branch of [b.branch, dirty.branch]) assert.ok(branches.includes(branch));
  assert.equal(fs.statSync(tower(root, "logs", "tower.log")).size, 0);
}));
