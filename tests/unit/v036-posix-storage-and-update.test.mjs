import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { startCoreDaemon } from "../../core/daemon.mjs";
import { isPidAlive } from "../../core/daemon-client.mjs";
import { openOrchestratorDb } from "../../core/db.mjs";
import { inspectSpecPath } from "../../core/spec-context.mjs";
import { canonicalFsPath, fsPathKey, inspectProjectRoot, isMainModule, isOsMetadataJunk, studioDir } from "../../core/storage-paths.mjs";
import { installedRuntime, RUNTIME_WHITELIST, runtimeTreeHash, updatePath, validateUpdateTarget, writeUpdateRecord } from "../../core/updater.mjs";
import { getRepoRoot, runGit } from "../../core/worktree.mjs";
import { stage, validatePublishPaths } from "../../scripts/publish-plugin.mjs";
import { offlineCatalog, project } from "../helpers/fixtures.mjs";
import { repoRoot, withProjectSandbox } from "../helpers/sandbox.mjs";

const win = process.platform === "win32";
const linkDirectory = (target, link) => fs.symlinkSync(target, link, win ? "junction" : "dir");
const unlinkDirectory = link => win ? fs.rmdirSync(link) : fs.unlinkSync(link);
const mode = file => fs.statSync(file).mode & 0o777;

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
    const lease = path.join(control, "daemon-lease.json");
    fs.writeFileSync(lease, "{}");
    fs.chmodSync(lease, 0o644);
    const settings = path.join(control, "global-settings.json");
    fs.writeFileSync(settings, "{}");
    fs.chmodSync(settings, 0o644);
    const dbPath = path.join(conversations, "tower.sqlite");
    fs.closeSync(fs.openSync(dbPath, "w"));
    fs.chmodSync(dbPath, 0o644);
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

test("Git ignores inherited repository and index overrides and respects an explicitly supplied index", () =>
  withProjectSandbox("posix-git-env", async dir => {
    const repo = project(dir, "repo");
    const unrelated = project(dir, "other");
    const overrides = {
      GIT_DIR: path.join(unrelated, ".git"),
      GIT_WORK_TREE: unrelated,
      GIT_INDEX_FILE: path.join(dir, "other.index"),
    };
    const prior = new Map(Object.keys(overrides).map(key => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    const index = path.join(dir, "shadow.index");
    try {
      assert.equal(await getRepoRoot(repo), canonicalFsPath(repo));
      fs.writeFileSync(path.join(repo, "local.txt"), "local");
      await runGit(["add", "local.txt"], { cwd: repo, env: { GIT_INDEX_FILE: index } });
      assert.equal(fs.existsSync(index), true);
      assert.equal(fs.existsSync(overrides.GIT_INDEX_FILE), false);
      assert.equal((await runGit(["--no-optional-locks", "diff", "--cached", "--name-only"], { cwd: repo })).stdout.trim(), "");
      assert.equal((await runGit(["--no-optional-locks", "diff", "--cached", "--name-only"], {
        cwd: repo, env: { GIT_INDEX_FILE: index },
      })).stdout.trim(), "local.txt");
    } finally {
      for (const [key, value] of prior) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }));

test("installed runtime ignores exact OS metadata without accepting unknown dotfiles", () =>
  withProjectSandbox("posix-runtime-junk", dir => {
    const runtime = path.join(dir, "runtime");
    const control = path.join(dir, "control");
    fs.mkdirSync(runtime);
    const version = "1.2.3";
    const inventory = new Map();
    for (const name of RUNTIME_WHITELIST) {
      const contents = name === "plugin.json" ? JSON.stringify({ version }) : name;
      fs.writeFileSync(path.join(runtime, name), contents);
      inventory.set(name, createHash("sha256").update(contents).digest("hex"));
    }
    writeUpdateRecord(control, "install.json", { version, treeHash: runtimeTreeHash(inventory), origin: "zip", targetDir: runtime });
    for (const name of [".DS_Store", "._plugin.json", "Thumbs.db", "desktop.ini"]) {
      assert.equal(isOsMetadataJunk(name), true, name);
      fs.writeFileSync(path.join(runtime, name), "ignored");
    }
    fs.mkdirSync(path.join(runtime, "__MACOSX"));
    assert.equal(isOsMetadataJunk("__MACOSX"), true);
    assert.equal(installedRuntime(control, version).targetDir, runtime);
    for (const name of [".secret", ".DS_Store.bak", "Thumbs.db.bak", "desktop.INI", "nested/.DS_Store"]) {
      assert.equal(isOsMetadataJunk(name), false, name);
    }
    fs.writeFileSync(path.join(runtime, ".secret"), "unknown");
    assert.throws(() => installedRuntime(control, version), { code: "UPDATE_TARGET_MODIFIED" });
  }));

test("main module detection executes the publisher through a linked path", () =>
  withProjectSandbox("posix-main-link", dir => {
    const alias = path.join(dir, "repo alias");
    linkDirectory(repoRoot, alias);
    try {
      const entry = path.join(alias, "scripts", "publish-plugin.mjs");
      assert.equal(isMainModule(new URL("../../scripts/publish-plugin.mjs", import.meta.url), entry), true);
      assert.equal(isMainModule(import.meta.url, entry), false);
      const result = spawnSync(process.execPath, [entry, "--invalid"], { encoding: "utf8", timeout: 15_000 });
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Invalid publish options/);
    } finally { unlinkDirectory(alias); }
  }));

test("publisher reclaims dead publishing locks and copies to a same-volume temporary file on EXDEV", t =>
  withProjectSandbox("posix-publish-lock", dir => {
    const control = path.join(dir, "plugin_data", "agent-tower");
    const target = path.join(dir, "plugins", "agent-tower");
    const source = path.join(dir, "source");
    fs.mkdirSync(source);
    for (const name of RUNTIME_WHITELIST) {
      fs.cpSync(path.join(repoRoot, name), path.join(source, name), { recursive: true });
    }
    const options = { source, project: dir, target, control };
    const owner = spawnSync(process.execPath, ["-e", ""], { timeout: 15_000 });
    assert.equal(owner.status, 0);
    assert.equal(isPidAlive(owner.pid), false);
    writeUpdateRecord(control, "apply.lock", { id: "old", phase: "publishing", pid: owner.pid });
    writeUpdateRecord(control, "apply.lock.reclaim", { id: "old-guard", pid: owner.pid });
    const lockFile = updatePath(control, "apply.lock");
    const dest = path.join(target, "README.md");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(dest, "previous bytes");
    fs.writeFileSync(path.join(target, ".DS_Store"), "ignored");
    const rename = fs.renameSync;
    let movedFromTarget = false;
    const renameMock = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === dest && path.dirname(from) !== target) throw Object.assign(new Error("cross-volume"), { code: "EXDEV" });
      if (to === dest) {
        assert.equal(fs.readFileSync(dest, "utf8"), "previous bytes");
        assert.match(path.basename(from), /\.tmp$/);
        movedFromTarget = true;
      }
      return rename(from, to);
    });
    try { assert.equal(stage(options).status, "STAGED"); }
    finally { renameMock.mock.restore(); }
    assert.equal(movedFromTarget, true);
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(fs.readFileSync(path.join(target, ".DS_Store"), "utf8"), "ignored");
    const unknown = path.join(target, "core", ".secret");
    fs.writeFileSync(unknown, "preserve");
    assert.throws(() => stage(options), /Unsupported runtime file/);
    assert.equal(fs.readFileSync(unknown, "utf8"), "preserve");
    fs.unlinkSync(unknown);
    writeUpdateRecord(control, "apply.lock", { id: "live", phase: "publishing", pid: process.pid });
    assert.throws(() => stage(options), { code: "UPDATE_IN_PROGRESS" });
    assert.equal(JSON.parse(fs.readFileSync(lockFile, "utf8")).id, "live");
  }));
