import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { resolveConversationRoot, resolveTranscriptPath } from "../../core/engines/agy-native.mjs";
import { createOrchestrator } from "../../core/orchestrator.mjs";
import { offlineCatalog, project } from "../helpers/fixtures.mjs";
import { repoRoot, withProjectSandbox } from "../helpers/sandbox.mjs";

function open(dir, defaultStudioRoot) {
  return createOrchestrator({ dataDir: path.join(dir, "control"), defaultStudioRoot, catalogLoader: offlineCatalog });
}

test("大转录不阻断新会话读写，派发门禁仍严格检查不完整的父会话证据", () => withProjectSandbox("v028-large-parent", async dir => {
  const workspace = project(dir, "workspace");
  const appDataDir = path.join(dir, "host");
  const oldRoot = "old-root";
  const parent = "known-parent";
  const child = "known-child";
  const fresh = "fresh-conversation";
  fs.mkdirSync(appDataDir);
  const oldTranscript = resolveTranscriptPath(oldRoot, appDataDir);
  fs.mkdirSync(path.dirname(oldTranscript), { recursive: true });
  const filler = JSON.stringify({ type: "PLANNER_RESPONSE", content: "x".repeat(4096) }) + "\n";
  fs.writeFileSync(oldTranscript, filler.repeat(1600));
  const parentTranscript = resolveTranscriptPath(parent, appDataDir);
  fs.mkdirSync(path.dirname(parentTranscript), { recursive: true });
  fs.writeFileSync(parentTranscript, [
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent" }] },
    { type: "GENERIC", content: child },
  ].map(step => JSON.stringify(step)).join("\n") + "\n");

  const tower = open(dir, workspace);
  tower.updateHostContext({ appDataDir });
  try {
    assert.equal(resolveConversationRoot(fresh, appDataDir), null);
    assert.equal(resolveConversationRoot(fresh, appDataDir, { strictIncomplete: false }), fresh);
    assert.equal(resolveConversationRoot(child, appDataDir), null);
    assert.equal(resolveConversationRoot(child, appDataDir, { strictIncomplete: false }), parent);

    await tower.setConversationPolicy({ conversationId: oldRoot, workspace, orchestrationMode: "relay", defaultOrchestrationMode: "relay" });
    tower.db.upsertThread({ id: "old-thread", rootConversationId: oldRoot, workspace, status: "completed" });
    tower.db.appendEvent({ type: "marker", threadId: "old-thread" });
    const params = { conversationId: fresh, workspace, appDataDir };
    const bootstrap = await tower.getBootstrap(params);
    assert.equal(bootstrap.rootConversationId, fresh);
    assert.deepEqual(bootstrap.threads, []);
    const page = await tower.getEvents(params);
    assert.equal(page.rootConversationId, fresh);
    assert.deepEqual(page.threadDigest, []);
    assert.ok(!page.events.some(event => event.threadId === "old-thread"));
    assert.deepEqual((await tower.listThreads(params)).threads, []);

    const updated = await tower.setConversationPolicy({ ...params, orchestrationMode: "relay" });
    assert.equal(updated.conversationPolicy.rootConversationId, fresh);
    assert.equal(tower.getConversationPolicy(params).rootConversationId, fresh);
    const unknown = { ...params, conversationId: "unknown-caller" };
    assert.equal(tower.getConversationPolicy({ ...unknown, hostToolName: "invoke_subagent" }).hostToolAllowed, false);
    assert.equal((await tower.delegateTask({ ...unknown, task: "guarded" })).code, "host_direct_only");
    // A passive host row records the UI's best-effort binding. It cannot establish parentage for a gate.
    tower.db.upsertThread({ id: "thr_native_" + fresh, hostConversationId: fresh, workspace,
      meta: { isNativeHost: true, rootConversationId: fresh } });
    assert.equal(tower.getConversationPolicy({ ...params, hostToolName: "swarm" }).hostToolAllowed, false);
    assert.equal((await tower.delegateTask({ ...params, task: "guarded" })).code, "host_direct_only");
    assert.equal(tower.getConversationPolicy({ ...params, hostToolArgs: {} }).dispatchEnabled, false);
    const recent = resolveTranscriptPath(fresh, appDataDir);
    fs.mkdirSync(path.dirname(recent), { recursive: true });
    fs.writeFileSync(recent, JSON.stringify({ type: "USER_INPUT", content: "delegate_task" }) + "\n");
    assert.equal((await tower.delegateTask({ cwd: workspace, appDataDir, task: "guarded" })).code, "host_direct_only");
    const hookDecision = JSON.parse(execFileSync(process.execPath, [path.join(repoRoot, "core/hooks/pre-tool-gate.mjs")], {
      windowsHide: true, encoding: "utf8", timeout: 5000,
      input: JSON.stringify({ conversationId: fresh, workspacePaths: [workspace], toolCall: { name: "swarm" } }),
      env: { ...process.env, AGENT_TOWER_DATA_DIR: path.join(dir, "control"), ANTIGRAVITY_APP_DATA_DIR: appDataDir },
    }));
    assert.equal(hookDecision.decision, "deny");
  } finally {
    await tower.shutdown();
  }
}));

test("传入无法映射的会话时查询返回空，独立查询仍可读历史", () => withProjectSandbox("v028-unresolved-query", async dir => {
  const workspace = project(dir, "workspace");
  const tower = open(dir, workspace);
  try {
    tower.db.upsertThread({ id: "unmapped-thread", rootConversationId: "", workspace, status: "completed" });
    tower.db.upsertThread({ id: "other-thread", rootConversationId: "other-root", workspace, status: "completed" });
    tower.db.appendEvent({ type: "marker", threadId: "other-thread" });
    const params = { conversationId: "unmapped-thread", appDataDir: dir };
    const bootstrap = await tower.getBootstrap(params);
    assert.equal(bootstrap.rootConversationId, null);
    assert.deepEqual(bootstrap.threads, []);
    assert.deepEqual(bootstrap.boardMessages, []);
    const page = await tower.getEvents(params);
    assert.equal(page.rootConversationId, null);
    assert.deepEqual(page.threadDigest, []);
    assert.deepEqual(page.events, []);
    assert.deepEqual(page.boardMessages, []);
    const repeat = await tower.getEvents({ ...params, boardSig: page.boardSig, threadId: "other-thread" });
    assert.deepEqual(repeat.boardMessages, []);
    assert.deepEqual(repeat.collaborationEdges, []);
    assert.deepEqual(repeat.events, []);
    assert.deepEqual((await tower.listThreads({ ...params, query: "other" })).threads, []);
    assert.deepEqual((await tower.listThreads({ ...params, workspace })).threads, []);

    assert.ok((await tower.listThreads()).threads.some(thread => thread.id === "other-thread"));
    assert.ok((await tower.getEvents()).events.some(event => event.threadId === "other-thread"));
  } finally {
    await tower.shutdown();
  }
}));
