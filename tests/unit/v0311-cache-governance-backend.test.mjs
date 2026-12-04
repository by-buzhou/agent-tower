import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openOrchestratorDb, DEFAULT_COMPACT_RESERVE_FREE_BYTES } from "../../core/db.mjs";
import { resolveTranscriptPath } from "../../core/engines/agy-native.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { createIsolatedWorktree } from "../../core/worktree.mjs";
import { offlineCatalog, project } from "../helpers/fixtures.mjs";
import { withProjectSandbox } from "../helpers/sandbox.mjs";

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

test("C01 缓存统计未打开库只读页头，五区守恒且无跨库打开", () =>
  withProjectSandbox("v0311-stat", async dir => {
    const root = project(dir, "default");
    const other = project(dir, "other");
    const o = orchestrator(dir, root);
    try {
      for (const workspace of [root, other]) {
        const seed = openOrchestratorDb(dbFile(workspace));
        try { archive(seed, workspace, `archived-${path.basename(workspace)}`); } finally { seed.close(); }
      }
      const before = [root, other].map(workspace => fs.readdirSync(tower(workspace), { recursive: true }).sort());
      const status = await o.getRuntimeCacheStatus({ workspace: other });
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
    } finally { await o.shutdown(); }
  }));

test("C02 仅清选区和指定工作树，保护脏树、链接及持久文件，同项目拒绝并发", () =>
  withProjectSandbox("v0311-select", async dir => {
    const root = project(dir, "project");
    const o = orchestrator(dir, root);
    try {
      const a = await createIsolatedWorktree({ cwd: root, taskSlug: "a" });
      const b = await createIsolatedWorktree({ cwd: root, taskSlug: "b" });
      const dirty = await createIsolatedWorktree({ cwd: root, taskSlug: "dirty" });
      o.db.upsertThread({ id: "member", workspace: root, cwd: a.worktreePath, worktreePath: a.worktreePath,
        meta: { memberName: "执行员甲" } });
      write(path.join(dirty.worktreePath, "dirty.txt"), "keep");
      o.db.upsertThread({ id: "bound-by-id", workspace: root, worktreeId: dirty.worktreeId });
      o.db.upsertRun({ id: "queued", threadId: "bound-by-id", status: "queued" });
      const tmp = tower(root, "tmp", "discard");
      const log = tower(root, "logs", "stale.tmp");
      const testRun = tower(root, "test-runs", "old", "discard");
      const spec = tower(root, "tmp", "nested", ".agent-tower", "spec", "keep.md");
      const gitignore = tower(root, "tmp", ".gitignore");
      for (const file of [tmp, log, testRun, spec, gitignore]) write(file, "data");
      const link = tower(root, "tmp", "link");
      fs.symlinkSync(path.dirname(spec), link, process.platform === "win32" ? "junction" : "dir");
      const before = await o.getRuntimeCacheStatus({ workspace: root });
      assert.equal(before.worktrees.find(w => w.worktreeId === a.worktreeId).memberLabel, "执行员甲");
      assert.equal(before.areas.tmp.reclaimableBytes, 4);
      await assert.rejects(o.cleanRuntimeCache({ workspace: root, purgeArchivedThreads: true }), { code: "INVALID_PARAMS" });
      const outcomes = await Promise.allSettled(Array.from({ length: 2 }, () =>
        o.cleanRuntimeCache({ workspace: root, areas: ["tmp"] })));
      assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 1);
      assert.equal(outcomes.find(outcome => outcome.status === "rejected").reason.code, "RUNTIME_CACHE_CLEAN_BUSY");
      assert.ok(!fs.existsSync(tmp));
      for (const file of [log, testRun, spec, gitignore, a.worktreePath, b.worktreePath]) assert.ok(fs.existsSync(file), file);
      assert.ok(fs.lstatSync(link).isSymbolicLink());
      const missing = tower(root, "worktrees", "missing");
      const chosen = await o.cleanRuntimeCache({ workspace: root, areas: ["worktrees"], worktreePaths: [a.worktreePath, dirty.worktreePath, missing] });
      assert.deepEqual(chosen.selectedAreas, ["worktrees"]);
      assert.deepEqual(chosen.notFoundWorktreePaths, [missing]);
      assert.deepEqual(chosen.removedWorktrees.map(w => w.worktreeId), [a.worktreeId]);
      assert.deepEqual(chosen.skippedWorktrees.map(w => w.worktreeId), [dirty.worktreeId]);
      assert.deepEqual(chosen.skippedWorktrees[0].reasons.map(reason => reason.code), ["active_thread", "untracked_files"]);
      assert.equal(chosen.sqliteCompaction, null);
      assert.ok(fs.existsSync(b.worktreePath));
      const durable = tower(b.worktreePath, "tmp", "nested", ".agent-tower", "docs", "history.md");
      write(durable, "keep");
      const protectedTree = await o.cleanRuntimeCache({ workspace: root, areas: ["worktrees"], worktreePaths: [b.worktreePath] });
      assert.ok(protectedTree.skippedWorktrees[0].reasons.some(r => r.code === "protected_files"));
      assert.equal(fs.readFileSync(durable, "utf8"), "keep");
      fs.unlinkSync(durable);
      for (let dir = path.dirname(durable); dir !== b.worktreePath; dir = path.dirname(dir)) fs.rmdirSync(dir);
      const customRules = tower(b.worktreePath, ".gitignore");
      write(customRules, "*\n# local-only rules\n");
      const custom = await o.cleanRuntimeCache({ workspace: root, areas: ["worktrees"], worktreePaths: [b.worktreePath] });
      assert.ok(custom.skippedWorktrees[0].reasons.some(r => r.code === "protected_files"));
      assert.ok(fs.existsSync(customRules));
      fs.unlinkSync(customRules);
      fs.rmdirSync(path.dirname(customRules));
      const legacy = await o.cleanRuntimeCache({});
      assert.deepEqual(legacy.selectedAreas, ["tmp", "testRuns", "logs", "conversations", "worktrees"]);
      assert.equal(legacy.archivedThreadsPurged, null);
      assert.ok(!fs.existsSync(b.worktreePath) && !fs.existsSync(log) && !fs.existsSync(testRun));
    } finally { await o.shutdown(); }
  }));

test("C03 墓碑与方案 A 保留项，归档水位、原生同步、UTF-8 统计与重启 SSE 游标", () =>
  withProjectSandbox("v0311-purge", async dir => {
    const root = project(dir, "project");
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

test("C04 忙碌门禁、嵌套项目隔离与真实增量回收，保留已有空闲页", () =>
  withProjectSandbox("v0311-delta", async dir => {
    const root = project(dir, "project");
    const nested = project(root, "nested");
    const o = orchestrator(dir, root);
    try {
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
      o.db.upsertTurnItem({ id: "heavy", threadId: "parent-archive", type: "tool_call", output: "明".repeat(900_000) });
      const raw = new DatabaseSync(dbFile(root));
      try {
        raw.exec("CREATE TABLE previous_free_pages(value BLOB); INSERT INTO previous_free_pages VALUES (zeroblob(73400320));");
        raw.exec("DROP TABLE previous_free_pages; PRAGMA wal_checkpoint(TRUNCATE);");
      } finally { raw.close(); }
      const bytesBefore = fs.statSync(dbFile(root)).size;
      const oldFree = o.db.inspectProjectDb(root).freelistCount;
      const { sqliteCompaction: compaction, archivedThreadsPurged: receipt, errors } =
        await o.cleanRuntimeCache({ workspace: root, ...conversations });
      assert.equal(errors, undefined);
      assert.ok(receipt.deltaFreePages > 0);
      assert.equal(compaction.vacuumMode, "incremental");
      assert.equal(compaction.reclaimedPages, receipt.deltaFreePages);
      assert.equal(compaction.after.freelistCount, oldFree);
      assert.ok(compaction.after.freeBytes >= DEFAULT_COMPACT_RESERVE_FREE_BYTES);
      assert.equal(compaction.checkpointedAfterVacuum, true);
      assert.equal(compaction.fileBytesBefore, bytesBefore);
      assert.equal(compaction.fileBytesAfter, fs.statSync(dbFile(root)).size);
      assert.equal(compaction.physicalFreedBytes, bytesBefore - compaction.fileBytesAfter);
      assert.ok(compaction.physicalFreedBytes > 2 * 1024 * 1024);
    } finally { await o.shutdown(); }
  }));

test("低于生产和手动水位的小库在归档清除后立即缩小", () =>
  withProjectSandbox("v0311-small-delta", async dir => {
    const root = project(dir, "project");
    const o = orchestrator(dir, root);
    try {
      archive(o.db, root, "old");
      o.db.upsertTurnItem({ id: "heavy", threadId: "old", type: "tool_call", output: "明".repeat(900_000) });
      const raw = new DatabaseSync(dbFile(root));
      try { raw.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { raw.close(); }
      const before = fs.statSync(dbFile(root)).size;
      const status = await o.getRuntimeCacheStatus({ workspace: root });
      assert.equal(status.areas.conversations.overWatermark, false);
      assert.ok(status.areas.conversations.freeBytes < 1024 * 1024);
      const result = await o.cleanRuntimeCache({ workspace: root, ...conversations });
      assert.ok(result.archivedThreadsPurged.deltaFreePages > 0);
      assert.equal(result.sqliteCompaction.vacuumMode, "incremental");
      assert.equal(result.sqliteCompaction.reclaimedPages, result.archivedThreadsPurged.deltaFreePages);
      assert.equal(result.sqliteCompaction.fileBytesBefore, before);
      assert.equal(result.sqliteCompaction.fileBytesAfter, fs.statSync(dbFile(root)).size);
      assert.ok(result.sqliteCompaction.physicalFreedBytes > 2 * 1024 * 1024);
    } finally { await o.shutdown(); }
  }));

test("归档清除每批至多 20 条，失败批次回滚且后续可重试", () =>
  withProjectSandbox("v0311-retry", async dir => {
    const root = project(dir, "project");
    const o = orchestrator(dir, root);
    try {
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
    } finally { await o.shutdown(); }
  }));

test("waiting 运行仍在途，工作树和归档明细均受保护", () =>
  withProjectSandbox("v0311-waiting", async dir => {
    const root = project(dir, "project");
    const o = orchestrator(dir, root);
    try {
      const tree = await createIsolatedWorktree({ cwd: root, taskSlug: "waiting" });
      archive(o.db, root, "old");
      o.db.upsertThread({ id: "member", workspace: root, worktreeId: tree.worktreeId, status: "waiting" });
      o.db.upsertRun({ id: "waiting", threadId: "member", status: "waiting" });
      const status = await o.handleRpc("getRuntimeCacheStatus", { workspace: root });
      const result = await o.handleRpc("cleanRuntimeCache", { workspace: root, ...conversations, areas: ["conversations", "worktrees"] });
      assert.deepEqual([status.projectIdle, status.worktrees[0].cleanable, result.archivedThreadsPurged.skippedReason,
        fs.existsSync(tree.worktreePath), Boolean(o.db.getTurnItem("item-old"))], [false, false, "active_tasks", true, true]);
    } finally { await o.shutdown(); }
  }));

test("目标项目在另一个连接上创建的忙线程只在原库收尾", () =>
  withProjectSandbox("v0311-late-row", async dir => {
    const root = project(dir, "default");
    const other = project(dir, "other");
    const o = orchestrator(dir, root);
    try {
      o.db.upsertThread({ id: "existing", workspace: other });
      const observerProject = project(dir, "observer");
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
    } finally { await o.shutdown(); }
  }));

test("清除事务自身触发 WAL 写回时，物理净变化按整次清理前后取值", () =>
  withProjectSandbox("v0311-wal-size", async dir => {
    const root = project(dir, "project");
    const o = orchestrator(dir, root);
    try {
      archive(o.db, root, "old");
      const raw = new DatabaseSync(dbFile(root));
      try {
        raw.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0;");
        raw.exec("UPDATE turn_items SET output=zeroblob(6291456)");
        const before = fs.statSync(dbFile(root)).size;
        const purge = o.db.purgeProjectArchivedHistory;
        let afterPurge;
        o.db.purgeProjectArchivedHistory = (...args) => {
          const batch = purge(...args);
          afterPurge = fs.statSync(dbFile(root)).size;
          return batch;
        };
        const result = await o.cleanRuntimeCache({ workspace: root, ...conversations });
        const after = fs.statSync(dbFile(root)).size;
        assert.ok(afterPurge > before, "WAL 在删除事务提交时扩大主文件");
        assert.ok(after < afterPurge, "增量回收立即回收本次新释放页");
        const c = result.sqliteCompaction;
        assert.deepEqual([c.fileBytesBefore, c.fileBytesAfter, c.physicalFreedBytes], [before, after, before - after]);
      } finally { raw.close(); }
    } finally { await o.shutdown(); }
  }));

test("批间新出现的工作树和事务开始前入队的任务，均能拦住剩余删除", () =>
  withProjectSandbox("v0311-batch-gate", async dir => {
    const root = project(dir, "project");
    const o = orchestrator(dir, root);
    try {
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
    } finally { await o.shutdown(); }
  }));

test("未注册的嵌套纯空目录壳可识别并清理，含任一文件或链接的未注册目录仍锁死", () =>
  withProjectSandbox("v0311-empty-shell", async dir => {
    const root = project(dir, "project");
    const o = orchestrator(dir, root);
    try {
      const shell = tower(root, "worktrees", "track-a-shell");
      fs.mkdirSync(path.join(shell, ".agent-tower", "test-runs", "empty-dir"), { recursive: true });
      fs.mkdirSync(path.join(shell, "sibling"));
      const withFile = tower(root, "worktrees", "track-b-file");
      const zeroByte = path.join(withFile, ".agent-tower", "test-runs", "empty-dir", "zero.txt");
      write(zeroByte, "");
      const withLink = tower(root, "worktrees", "track-c-link");
      const outside = path.join(dir, "outside");
      fs.mkdirSync(outside);
      const withDocs = tower(root, "worktrees", "track-d-docs");
      const docs = path.join(withDocs, ".agent-tower", "docs");
      fs.mkdirSync(docs, { recursive: true });
      fs.mkdirSync(path.join(withLink, "nested"), { recursive: true });
      const link = path.join(withLink, "nested", "link");
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
      const status = await o.getRuntimeCacheStatus({ workspace: root });
      const byName = name => status.worktrees.find(w => path.basename(w.worktreePath) === name);
      assert.equal(byName("track-a-shell").cleanable, true);
      assert.equal(byName("track-a-shell").bytes, 0);
      for (const name of ["track-b-file", "track-c-link", "track-d-docs"]) {
        assert.equal(byName(name).cleanable, false);
        assert.ok(byName(name).reasons.some(r => r.code === "unverified_git_state" && r.label === "目录未在 Git 工作树注册且非空"), name);
      }
      assert.ok(byName("track-c-link").reasons.some(r => r.code === "linked_files"));
      // Explicit selection still goes through the in-lock re-check.
      const forced = await o.cleanRuntimeCache({ workspace: root, areas: ["worktrees"], worktreePaths: [withFile, withLink, withDocs] });
      assert.deepEqual(forced.removedWorktrees, []);
      assert.equal(forced.skippedWorktrees.length, 3);
      const cleaned = await o.cleanRuntimeCache({ workspace: root, areas: ["worktrees"] });
      assert.deepEqual(cleaned.removedWorktrees.map(w => path.basename(w.worktreePath)), ["track-a-shell"]);
      assert.ok(!fs.existsSync(shell));
      assert.equal(fs.readFileSync(zeroByte, "utf8"), "");
      assert.ok(fs.lstatSync(link).isSymbolicLink());
      assert.ok(fs.existsSync(outside));
      assert.ok(fs.statSync(docs).isDirectory());
    } finally { await o.shutdown(); }
  }));

test("空壳复检后新增的目录不加入删除清单", () =>
  withProjectSandbox("v0311-shell-recheck", async dir => {
    const root = project(dir, "project");
    const shell = tower(root, "worktrees", "empty-shell");
    const arrived = path.join(shell, "arrived");
    fs.mkdirSync(shell, { recursive: true });
    const o = orchestrator(dir, root);
    try {
      let locked = false;
      o.engineManager.waitForPathClosed = async () => { locked = true; };
      const isBusy = o.db.isProjectStoreBusy;
      let checks = 0;
      o.db.isProjectStoreBusy = (projectRoot, opts) => {
        // The second check under the worktree lock is the final pre-delete idle check.
        if (locked && opts?.boundPath === shell && ++checks === 2) fs.mkdirSync(arrived);
        return isBusy(projectRoot, opts);
      };
      const result = await o.cleanRuntimeCache({ workspace: root, areas: ["worktrees"], worktreePaths: [shell] });
      assert.deepEqual(result.removedWorktrees, []);
      assert.ok(fs.statSync(arrived).isDirectory());
    } finally { await o.shutdown(); }
  }));
