import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { createWorktreesModule } from "../../core/orchestrator/worktrees.mjs";
import { createIsolatedWorktree } from "../../core/worktree.mjs";
import { git, offlineCatalog, project } from "../helpers/fixtures.mjs";
import { withProjectSandbox } from "../helpers/sandbox.mjs";

// v0.3.10 工区动态与履历：run.meta.worktree 零新表快照，合入 / 清理 / 运行缓存回收后「本对话做过的活」仍可见，
// 归档闲置分身不丢历史，跨会话严格隔离，列表与履历零补丁正文。
const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const opts = { includeHistory: true, includeFiles: true, includeTemp: true };
const noPatch = files => files.every(f => !("diff" in f) && !("patch" in f));

test("非空会话无法解析根时在查询数据库或 Git 前返回空列表", async () => {
  const module = createWorktreesModule({ scopePolicy: {
    explicitExecutionRoot() {},
    resolveEffectiveRootConversationId({ conversationId }) {
      assert.equal(conversationId, "unmapped");
      return "";
    },
  } });
  assert.deepEqual(await module.listWorktrees({ conversationId: "unmapped", ...opts }), { worktrees: [], history: [] });
});

test("v0.3.10 工区履历：自动合入清理 / 先合入后清理 / 丢弃清理 / 缓存回收均留档，归档分身不丢历史且跨会话隔离", () =>
  withProjectSandbox("v0310-worktree-activity", async (dir) => {
    const root = project(dir, "project");
    write(path.join(root, "README.md"), "base\n");
    git(root, "add", "README.md");
    git(root, "-c", "user.name=T", "-c", "user.email=t@invalid.local", "commit", "-m", "readme");
    const o = createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot: root, catalogLoader: offlineCatalog, recoverStaleState: false });
    try {
      const trees = {};
      const seed = async (slug, conv, { status = "completed", reply = "", snapshot = true } = {}) => {
        const wt = trees[slug] = await createIsolatedWorktree({ cwd: root, taskSlug: slug });
        o.db.upsertThread({ id: `t-${slug}`, title: `任务 ${slug}`, meta: { memberName: `成员-${slug}` }, workspace: root, cwd: wt.worktreePath,
          worktreePath: wt.worktreePath, worktreeId: wt.worktreeId, branch: wt.branch, rootConversationId: conv, status });
        o.db.upsertRun({ id: `r-${slug}`, threadId: `t-${slug}`, status: status === "running" ? "running" : "completed", assistantText: reply,
          startedAt: 1000, completedAt: status === "running" ? null : 4000,
          meta: { ...(snapshot ? { worktree: { id: wt.worktreeId, branch: wt.branch, worktreePath: wt.worktreePath, repoRoot: root } } : {}),
            // 运行中成员由另一存活进程持有，手动缓存清理不会把它当孤儿回收
            ...(status === "running" ? { ownerPid: process.ppid } : {}) } });
        return wt;
      };
      await seed("auto", "conv-a", { reply: "我会先核对相关文件。\n\n## 结论\n已完成 **登录页** 修复，补齐边界测试。\n\n```js\nconsole.log(1)\n```" });
      await seed("later", "conv-a", { reply: "登录页样式已修正。" });
      await seed("discard", "conv-a", { snapshot: false });
      await seed("idle", "conv-a");
      await seed("empty", "conv-a");
      await seed("live", "conv-a", { status: "running" });
      await seed("other", "conv-b");
      write(path.join(trees.auto.worktreePath, "feature.txt"), "feature\n");
      write(path.join(trees.later.worktreePath, "later.txt"), "later\n");
      write(path.join(trees.discard.worktreePath, "scratch.txt"), "scratch\n");
      for (let i = 0; i < 31; i++) write(path.join(trees.discard.worktreePath, `z-${i}.txt`), "line\n");
      write(path.join(trees.live.worktreePath, "wip.txt"), "wip\n");
      write(path.join(trees.other.worktreePath, "b.txt"), "b\n"); // 脏分支：运行缓存回收不动 B 会话的活体
      o.db.upsertThread({ id: "t-live", activeRunId: "r-live" });
      o.db.upsertTurnItem({ id: "it-live", threadId: "t-live", runId: "r-live", type: "command_execution", status: "running", command: "npm test" });
      for (let i = 0; i < 13; i++) o.db.upsertTurnItem({
        id: `chat-${i}`, threadId: "t-live", runId: "r-live", type: "assistant_message", text: "继续",
      });

      // 1. 自动合入并清理（cleanupAfter: true）：结局 integrated，文件统计有界且零补丁
      const auto = await o.integrateWorktree({ threadId: "t-auto", strategy: "apply_unstaged", cleanupAfter: true, forceCleanup: true });
      assert.equal(auto.cleanedUp, true);
      assert.deepEqual(auto.files, [{ path: "feature.txt", status: "added", additions: 1, deletions: 0 }]);
      assert.equal(auto.filesCount, 1);
      const empty = await o.integrateWorktree({ threadId: "t-empty", cleanupAfter: true });
      assert.deepEqual([empty.noChanges, empty.cleanedUp, empty.filesCount], [true, true, 0]);
      assert.ok(!fs.existsSync(trees.auto.worktreePath));
      for (let i = 0; i < 41; i++) o.db.upsertRun({ id: `follow-${i}`, threadId: "t-auto", status: "completed" });

      // 2. 先合入不清理：仍在活体区并带 integratedAt；随后丢弃清理不得覆盖 integrated 结局
      await o.integrateWorktree({ threadId: "t-later", strategy: "apply_unstaged", cleanupAfter: false });
      let a = await o.listWorktrees({ conversationId: "conv-a", ...opts });
      const later = a.worktrees.find(w => w.threadId === "t-later");
      assert.ok(later?.integratedAt > 0, "合入未清理的分支显示已合入待清理");
      await o.cleanupWorktree({ threadId: "t-later", force: true });

      // 3. 未合入直接丢弃清理：清理前冻结轻量文件列表；之后归档闲置分身
      await assert.rejects(o.cleanupWorktree({ threadId: "t-discard" }), /未提交改动/);
      assert.ok(fs.existsSync(trees.discard.worktreePath));
      assert.equal(o.db.getRun("r-discard").meta.worktree, undefined);
      await o.cleanupWorktree({ threadId: "t-discard", force: true });
      o.db.upsertThread({ id: "t-discard", archived: true });

      // 4. 运行缓存回收：干净闲置工作树标记 cache_cleaned（运行中的 live 受四重锁保护）
      const cache = await o.cleanRuntimeCache({ workspace: root });
      assert.ok(cache.removedWorktrees.some(w => w.worktreePath && path.basename(w.worktreePath) === path.basename(trees.idle.worktreePath)));
      assert.ok(fs.existsSync(trees.live.worktreePath));

      a = await o.listWorktrees({ conversationId: "conv-a", ...opts });
      assert.deepEqual(a.worktrees.map(w => w.threadId), ["t-live"], "活体区只含磁盘未清理分支");
      const live = a.worktrees[0];
      assert.deepEqual([live.memberLabel, live.liveStep, live.rootConversationId], ["成员-live", "$ npm test", "conv-a"]);
      assert.deepEqual(live.files.map(f => f.path), ["wip.txt"]);
      assert.ok(noPatch(live.files), "活体文件列表零补丁正文");

      const byThread = Object.fromEntries(a.history.map(h => [h.threadId, h]));
      assert.deepEqual(Object.keys(byThread).sort(), ["t-auto", "t-discard", "t-empty", "t-idle", "t-later"]);
      assert.deepEqual([byThread["t-empty"].outcome, byThread["t-empty"].files], ["no_changes", []]);
      assert.deepEqual([byThread["t-auto"].outcome, byThread["t-later"].outcome, byThread["t-discard"].outcome, byThread["t-idle"].outcome],
        ["integrated", "integrated", "cleaned", "cache_cleaned"]);
      assert.equal(byThread["t-auto"].summary, "结论 已完成 登录页 修复，补齐边界测试。", "跳过开场白、剥离 Markdown 与代码块");
      assert.equal(byThread["t-later"].summary, "登录页样式已修正。");
      assert.deepEqual(byThread["t-discard"].files[0], { path: "scratch.txt", status: "added", additions: 1, deletions: 0 });
      const frozen = o.db.getRun("r-discard").meta.worktree;
      assert.deepEqual([frozen.files.length, frozen.filesCount, frozen.additions, noPatch(frozen.files)], [30, 32, 32, true]);
      assert.equal(byThread["t-discard"].threadArchived, true, "归档闲置分身后历史仍保留");
      assert.equal(byThread["t-auto"].memberLabel, "成员-auto");
      assert.equal(byThread["t-auto"].durationMs, 3000);
      assert.ok(a.history.every(h => h.rootConversationId === "conv-a" && h.repoRoot && noPatch(h.files)));
      assert.ok(a.history.length <= 20);

      // 5. 跨会话隔离：B 只看到自己的活体分支，零 A 履历
      const b = await o.listWorktrees({ conversationId: "conv-b", ...opts });
      assert.deepEqual([b.worktrees.map(w => w.threadId), b.history], [["t-other"], []]);
      const scoped = await o.listWorktrees({ conversationId: "conv-a", includeTemp: true });
      assert.deepEqual(scoped.history, a.history);
      // 看板 Bootstrap / MCP listOnly 显式只取活体。
      const slim = await o.listWorktrees({ conversationId: "conv-a", includeHistory: false, includeTemp: true });
      assert.deepEqual(slim.history, []);
      assert.ok(slim.worktrees.every(w => !("files" in w)));
    } finally {
      await o.shutdown();
    }
  }));
