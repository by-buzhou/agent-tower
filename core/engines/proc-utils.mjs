import { spawn, spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";

const require = createRequire(import.meta.url);

function runtimeHome(env) {
  return env.HOME || env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH ? env.HOMEDRIVE + env.HOMEPATH : os.homedir());
}

const privateEngineDir = /(?:^|[\\/])\.(?:dsh|zcode)(?:[\\/]|$)/i;

function runtimePath(env, platform) {
  const key = Object.keys(env).find(name => name.toUpperCase() === "PATH");
  return String(key ? env[key] || "" : "").split(platform === "win32" ? ";" : ":").filter(dir => dir && !privateEngineDir.test(dir));
}

function runtimeExecutable(file, platform) {
  try {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    if (platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

function nodeRuntime(command) {
  return { command, extraEnv: {}, isElectron: false };
}

function candidateNodeMajor(command, env) {
  const probeEnv = { ...env };
  delete probeEnv.NODE_OPTIONS;
  const result = spawnSync(command, ["--version"], {
    env: probeEnv, encoding: "utf8", timeout: 1500, windowsHide: true,
  });
  return result.status === 0 ? Number(/^v(\d+)\./.exec(result.stdout.trim())?.[1]) : 0;
}

function nvmNodeBinDirs(home, platform) {
  const root = path.join(home, ".nvm", "versions", "node");
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^v\d+\.\d+\.\d+/.test(entry.name))
      .map(entry => entry.name)
      .filter(version => Number(version.slice(1).split(".")[0]) >= 24)
      .sort((a, b) => compareSemverDesc(a.slice(1), b.slice(1)))
      .map(version => path.join(root, version, "bin"))
      .filter(dir => runtimeExecutable(path.join(dir, platform === "win32" ? "node.exe" : "node"), platform));
  } catch { return []; }
}

function versionManagerNodeDirs(home) {
  return [
    path.join(home, ".volta", "bin"),
    path.join(home, ".local", "share", "mise", "shims"),
    path.join(home, ".mise", "shims"),
    path.join(home, ".asdf", "shims"),
    path.join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    path.join(home, ".fnm", "aliases", "default", "bin"),
  ];
}

export function resolveStandaloneNodeRuntime({
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  versions = process.versions,
  systemNodeDirs,
  probeMajor = candidateNodeMajor,
} = {}) {
  const major = Number.parseInt(versions?.node, 10);
  if (!versions?.electron && major >= 24 && execPath && runtimeExecutable(execPath, platform)) {
    return nodeRuntime(execPath);
  }
  const home = runtimeHome(env);
  const executable = platform === "win32" ? "node.exe" : "node";
  const dirs = new Set(runtimePath(env, platform));
  if (platform !== "win32") {
    const fixed = systemNodeDirs || ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"];
    const versioned = nvmNodeBinDirs(home, platform);
    for (const dir of [...fixed, ...versionManagerNodeDirs(home), ...versioned]) {
      dirs.add(dir);
    }
  }
  if (platform === "win32") {
    for (const root of [env.ProgramFiles, env.PROGRAMFILES, "C:\\Program Files"]) {
      if (root) dirs.add(path.join(root, "nodejs"));
    }
  }
  for (const dir of dirs) {
    const candidate = path.resolve(dir, executable);
    if (runtimeExecutable(candidate, platform) && probeMajor(candidate, env) >= 24) return nodeRuntime(candidate);
  }
  if (versions?.electron && major >= 24) {
    return { command: execPath, extraEnv: { ELECTRON_RUN_AS_NODE: "1" }, isElectron: true };
  }
  throw Object.assign(new Error("AgentTower requires Node.js 24 or later"), { code: "NODE_RUNTIME_UNSUPPORTED" });
}

export function resolveSystemNodeExe() {
  const runtime = resolveStandaloneNodeRuntime();
  return { nodeCmd: runtime.command, extraEnv: runtime.extraEnv };
}

/**
 * Strip Sidecar loader hooks from `NODE_OPTIONS` so child CLI processes (Kimi/Codex/AGY)
 * run in a clean environment unpolluted by parent host loaders.
 */
const minimalEnvKey = /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|COMMONPROGRAMFILES(?:\(X86\))?|USERNAME|USER|LOGNAME|SHELL|TERM|COLORTERM|LANG|LC_.*|TZ|SSL_CERT_.*|NODE_EXTRA_CA_CERTS|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY|XDG_.*|NODE_NO_WARNINGS|NODE_OPTIONS)$/i;

export function appendNodeRuntimePath(env, nodeCmd, { platform = process.platform } = {}) {
  if (platform === "win32") return env;
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH") || "PATH";
  const original = String(env[pathKey] || "");
  const dirs = original.split(":").filter(Boolean);
  const nodeDir = nodeCmd && path.dirname(nodeCmd);
  if (nodeDir && path.basename(nodeCmd) === "node" && runtimeExecutable(nodeCmd, platform)) {
    const firstNode = dirs.find(dir => runtimeExecutable(path.join(dir, "node"), platform));
    if (firstNode && realCommandPath(path.join(firstNode, "node")) !== realCommandPath(nodeCmd)) {
      const index = dirs.indexOf(nodeDir);
      if (index !== -1) dirs.splice(index, 1);
      dirs.splice(dirs.indexOf(firstNode), 0, nodeDir);
    }
  }
  const seen = new Set(dirs.map(dir => path.resolve(dir)));
  for (const dir of [nodeDir, ...commandSearchDirs(env, platform)]) {
    if (!dir || !path.isAbsolute(dir) || seen.has(path.resolve(dir))) continue;
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    seen.add(path.resolve(dir));
    dirs.push(dir);
  }
  env[pathKey] = dirs.join(":");
  return env;
}

export function buildCleanChildEnv(
  extraEnv = {},
  { envPolicy = "inherit", allowedEnvKeys = [], protectedEnv } = {},
  { env: sourceEnv = process.env, platform = process.platform, nodeCmd } = {},
) {
  const allowed = Array.isArray(allowedEnvKeys) ? allowedEnvKeys.filter(key => typeof key === "string").map(key => key.toUpperCase()) : [];
  const env = Object.create(null);
  for (const [key, value] of Object.entries(sourceEnv)) {
    const upper = key.toUpperCase();
    if (upper === "ELECTRON_RUN_AS_NODE" || upper === "ATOM_SHELL_INTERNAL_RUN_AS_NODE") continue;
    if (envPolicy !== "minimal" || minimalEnvKey.test(key) ||
        allowed.some(pattern => pattern.endsWith("_*") ? upper.startsWith(pattern.slice(0, -1)) : upper === pattern)) {
      env[key] = value;
    }
  }
  // With a separately resolved runtime only its launcher may enable Electron's Node mode.
  const overrides = Object.entries(extraEnv || {}).filter(([key]) =>
    !protectedEnv || !/^(?:ELECTRON_RUN_AS_NODE|ATOM_SHELL_INTERNAL_RUN_AS_NODE)$/i.test(key));
  for (const [key, value] of [...overrides, ...Object.entries(protectedEnv || {})]) {
    if (platform === "win32") {
      for (const name of Object.keys(env)) if (name.toUpperCase() === key.toUpperCase()) delete env[name];
    }
    env[key] = value;
  }
  for (const key of Object.keys(env)) {
    if (env.ELECTRON_RUN_AS_NODE === "1" && key.toUpperCase() === "NODE_OPTIONS") delete env[key];
    if (/^(?:ANTIGRAVITY_(?:CSRF_TOKEN|LS_ADDRESS)|AGENT_TOWER_CHILD_PROCESS)$/i.test(key)) delete env[key];
    if (key.toUpperCase() !== "NODE_OPTIONS" || typeof env[key] !== "string" || !/sidecar_sdk/i.test(env[key])) continue;
    const args = env[key].match(/(?:[^\s"]|"(?:\\.|[^"\\])*")+/g) || [];
    const kept = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const flag = arg.replace(/^"|"$/g, "");
      if (/^(?:--import|--require|-r)$/.test(flag) && /sidecar_sdk/i.test(args[i + 1] || "")) i++;
      else if (!/sidecar_sdk/i.test(arg)) kept.push(arg);
    }
    const cleaned = kept.join(" ");
    if (cleaned) env[key] = cleaned;
    else delete env[key];
  }
  const runtime = nodeCmd ? { command: nodeCmd } : resolveStandaloneNodeRuntime({ env, platform });
  appendNodeRuntimePath(env, runtime.command, { platform });
  return { ...env, AGENT_TOWER_CHILD_PROCESS: "1" };
}

export function extensionEnvOptions(id, { envPolicy, credentialEnvKeys } = {}) {
  const providerKeys = {
    dsh: ["DSH_*", "DEEPSEEK_API_KEY"],
    zcode: ["ZCODE_*", "GLM_*", "ZAI_API_KEY", "ZHIPU_API_KEY"],
    opencode: ["OPENCODE_*", "OPENCODE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY",
      "DEEPSEEK_API_KEY", "GEMINI_API_KEY"],
  };
  return {
    envPolicy: envPolicy ?? (id === "dsh" || id === "zcode" ? "minimal" : "inherit"),
    allowedEnvKeys: [...(Object.hasOwn(providerKeys, id) ? providerKeys[id] : []),
      ...(Array.isArray(credentialEnvKeys) ? credentialEnvKeys : [])],
  };
}

export function isExtensionDefaultModel(provider, model) {
  const value = String(model || "").trim().toLowerCase();
  return ["", "__default__", "inherit", "router", "default"].includes(value) || value === String(provider).toLowerCase() + "/default";
}

const authenticationError = /\bauth(?:entication|orization)?\b|unauthenticated|credentials?|login|\b40[13]\b|\b(?:no|missing|invalid|requires?)\s+(?:an?\s+)?api[ _-]?key\b|\bapi[ _-]?key\s+(?:is\s+)?(?:missing|invalid|required|not (?:set|found|configured))\b|\bapi_key\b/i;

export function isEngineAuthenticationError(message) {
  return authenticationError.test(message || "");
}

export function redactSensitiveText(text) {
  return String(text ?? "")
    .replace(/\bFull diagnostics:[\s\S]*$/i, "")
    .replace(/(\b(?:[A-Z0-9_-]*[_-])?(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|Bearer\s+[A-Za-z0-9._~+/=-]+|[^\s,;}\]]+)/gi, "$1[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]")
    .replace(/\bsk[-_][\w-]+\b/gi, "[REDACTED]")
    .replace(/\b[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@");
}

// Public metadata may come from user-managed configuration or an untrusted child process.
const privateText = /(?:@|%40|:\/\/|\btoken\s*[:=]|\b(?:bearer|authorization|(?:x[-_ ])?api[-_ ]?key|[\w-]*[-_](?:api[-_]?key|token|password|secret)|password|secret|sk[-_][\w-]+)\b|\beyJ[\w-]*\.[\w-]+\.[\w-]+\b)/iu;

export function safeCatalogText(value) {
  return typeof value === "string" && value.length <= 4096 && !privateText.test(value)
    ? value.trim() : "";
}

export function normalizeTokenLimit(value) {
  const n = typeof value === "string" ? Number(value) : value;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export function safeEngineError(value, fallback = "Engine request failed") {
  const message = typeof value === "string" ? value : value?.message;
  // Mask the entire URL before token redaction can consume a closing JSON quote.
  const withoutUrls = String(message ?? "")
    .replace(/\\\//g, "/")
    .replace(/\b[a-z][a-z\d+.-]*:\/\/(?:\[[a-f\d:.]+\]|[^\s"'<>)\]}])+/gi, "[URL]");
  const sanitized = redactSensitiveText(withoutUrls).trim()
    .replace(/(?<![\w.%+-])[\w.%+-]+(?:@|%40)[\w.-]+\.[a-z]{2,}/gi, "[EMAIL]")
    .replace(/\b[a-z]:[\\/]+users[\\/]+[^\\/"'<>\r\n)\]}]+(?=[\\/])/gi, "~")
    .replace(/\b[a-z]:[\\/]+users[\\/]+[^\\/"'<>\s)\]}]+/gi, "~")
    .replace(/\/(?:home|Users)\/[^/"'<>\s)\]}]+|\/root(?=\/|\s|$)/g, "~");
  if (sanitized && !privateText.test(sanitized) && !/-----BEGIN [\w ]*PRIVATE KEY-----/i.test(sanitized)) {
    if (sanitized.length <= 500) return sanitized;
    const codes = sanitized.match(/\b(?:HTTP(?:\/[\d.]+)?\s*)?[45]\d\d\b|-\d{5}\b/gi) ?? [];
    const fields = [...sanitized.matchAll(/"(type|message)"\s*:\s*"(?:\\.|[^"\\])*/gi)];
    const key = ["type", "message"].map(name => fields.findLast(m => m[1].toLowerCase() === name)?.[0].slice(0, 120));
    const summary = [...new Set(codes.slice(0, 3)), ...key].filter(Boolean).join(" ").slice(0, 320);
    const head = (summary ? summary + " … " : "") + sanitized.slice(0, 88);
    return head + " … " + sanitized.slice(-(497 - head.length));
  }
  if (isEngineAuthenticationError(sanitized.replace(/[\w-]+\s*[:=]\s*\[REDACTED\]/g, ""))) {
    return /no api[ _-]?key|api[ _-]?key (?:is )?(?:missing|required|not (?:set|found|configured))/i.test(sanitized)
      ? "Engine authentication failed: no API key configured" : "Engine authentication or authorization failed";
  }
  if (/network|connection|timed? ?out|transport/i.test(sanitized)) return "Engine network or transport request failed";
  return fallback;
}

function compareSemverDesc(a, b) {
  const pa = String(a).split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pb[i] || 0) !== (pa[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
  }
  return String(b).localeCompare(String(a));
}

function isCommandFile(file) {
  try {
    if (privateEngineDir.test(file)) return false;
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    if (process.platform !== "win32" && !/\.(mjs|cjs|js|ps1)$/i.test(realCommandPath(file))) accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

export function safePathBinary(name) {
  try {
    const bin = resolveExternalCommand(name, []);
    return { command: bin.command, prefixArgs: bin.args, env: bin.env, resolvedPath: bin.resolvedPath || "", available: Boolean(bin.resolvedPath) };
  } catch {
    // A native executable may still be present later on PATH after an opaque batch shim.
    const command = process.platform === "win32" ? name + ".exe" : name;
    const resolvedPath = detectCommandOnSystem(command).binaryPath || "";
    return { command: resolvedPath || command, prefixArgs: [], env: {}, resolvedPath, available: Boolean(resolvedPath) };
  }
}

function globalNpmRoots(nodeCmd) {
  const home = runtimeHome(process.env);
  const roots = new Set([
    path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm", "node_modules"),
    path.join(home, ".npm-global", "lib", "node_modules"),
  ]);
  if (process.platform !== "win32") {
    roots.add("/opt/homebrew/lib/node_modules");
    roots.add("/usr/local/lib/node_modules");
    if (nodeCmd) roots.add(path.resolve(path.dirname(nodeCmd), "..", "lib", "node_modules"));
    if (process.env.npm_config_prefix) roots.add(path.resolve(process.env.npm_config_prefix, "lib/node_modules"));
  }
  return [...roots];
}

export function resolveKimiBinary() {
  const home = runtimeHome(process.env);
  const { nodeCmd, extraEnv } = resolveSystemNodeExe();

  // 1. Check ~/.agent-tower/tools/kimi-code/<ver>/npm/node_modules/@moonshot-ai/kimi-code/dist/main.mjs
  const towerToolsDir = path.join(home, ".agent-tower", "tools", "kimi-code");
  if (existsSync(towerToolsDir)) {
    try {
      const versions = readdirSync(towerToolsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort(compareSemverDesc);
      for (const ver of versions) {
        const candidate = path.join(
          towerToolsDir,
          ver,
          "npm",
          "node_modules",
          "@moonshot-ai",
          "kimi-code",
          "dist",
          "main.mjs"
        );
        if (isCommandFile(candidate)) {
          return {
            command: nodeCmd,
            prefixArgs: [candidate],
            env: extraEnv,
            versionHint: ver,
            resolvedPath: candidate,
          };
        }
      }
    } catch {
      // Fall through to global npm check
    }
  }

  // 2. Check global npm @moonshot-ai/kimi-code/dist/main.mjs
  for (const root of globalNpmRoots(nodeCmd)) {
    const npmMain = path.join(root, "@moonshot-ai", "kimi-code", "dist", "main.mjs");
    if (!isCommandFile(npmMain)) continue;
    return {
      command: nodeCmd,
      prefixArgs: [npmMain],
      env: extraEnv,
      versionHint: "npm-global",
      resolvedPath: npmMain,
    };
  }

  return safePathBinary("kimi");
}

/**
 * Locate the native Rust codex.exe binary directly (bypassing pwsh -> node -> codex.exe 3-layer wrapper).
 */
export function resolveCodexBinary() {
  const platform = process.platform;
  const arch = process.arch;
  const targetPlatform = { win32: "pc-windows-msvc", darwin: "apple-darwin", linux: "unknown-linux-musl" }[platform];
  const targetArch = { x64: "x86_64", arm64: "aarch64" }[arch];
  const target = targetPlatform && targetArch ? targetArch + "-" + targetPlatform : "";
  const executable = platform === "win32" ? "codex.exe" : "codex";
  const npmRoots = new Set(globalNpmRoots(resolveSystemNodeExe().nodeCmd));
  if (platform === "win32") {
    npmRoots.add(path.join(runtimeHome(process.env), ".npm-global", "node_modules"));
    for (const dir of commandSearchDirs()) npmRoots.add(path.join(dir, "node_modules"));
    if (process.env.npm_config_prefix) npmRoots.add(path.join(process.env.npm_config_prefix, "node_modules"));
  }
  const sourcePackageRoots = [...npmRoots].map(root => path.join(root, "@openai", "codex"));
  try {
    sourcePackageRoots.push(path.dirname(path.dirname(require.resolve("@openai/codex/bin/codex.js"))));
  } catch {}

  if (target) {
    const platformPackage = "codex-" + platform + "-" + arch;
    const nativePackageRoots = [
      ...sourcePackageRoots.map(root => path.join(root, "node_modules", "@openai", platformPackage)),
      ...[...npmRoots].map(root => path.join(root, "@openai", platformPackage)),
      ...sourcePackageRoots,
    ];
    try {
      nativePackageRoots.push(path.dirname(require.resolve("@openai/" + platformPackage + "/package.json")));
    } catch {}
    const packageRoot = sourcePackageRoots.find(root => isCommandFile(path.join(root, "bin", "codex.js")));
    for (const root of nativePackageRoots) {
      for (const layout of ["bin", "codex"]) {
        const candidate = path.join(root, "vendor", target, layout, executable);
        if (isCommandFile(candidate)) {
          return {
            command: candidate,
            prefixArgs: [],
            env: { CODEX_MANAGED_BY_NPM: "1", ...(packageRoot ? { CODEX_MANAGED_PACKAGE_ROOT: packageRoot } : {}) },
            resolvedPath: candidate,
          };
        }
      }
    }
  }

  const codexJs = sourcePackageRoots.map(root => path.join(root, "bin", "codex.js")).find(isCommandFile);
  if (codexJs) {
    const { nodeCmd, extraEnv } = resolveSystemNodeExe();
    return { command: nodeCmd, prefixArgs: [codexJs], env: extraEnv, resolvedPath: codexJs };
  }
  return safePathBinary("codex");
}

export function resolveClaudeBinary() {
  const home = runtimeHome(process.env);
  const name = process.platform === "win32" ? "claude.exe" : "claude";
  const npm = path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "npm");
  const { nodeCmd, extraEnv } = resolveSystemNodeExe();
  for (const root of globalNpmRoots(nodeCmd)) {
    const cli = path.join(root, "@anthropic-ai", "claude-code", "cli.js");
    if (isCommandFile(cli)) return { command: nodeCmd, prefixArgs: [cli], env: extraEnv, resolvedPath: cli };
  }
  const candidates = [path.join(home, ".local", "bin", name), path.join(npm, name),
    path.join(npm, "node_modules", "@anthropic-ai", "claude-code", "cli.js")];
  try {
    const bin = resolveExternalCommand("claude", [], candidates);
    if (bin.resolvedPath && !/\.ps1$/i.test(bin.resolvedPath)) {
      return { command: bin.command, prefixArgs: bin.args, env: bin.env, resolvedPath: bin.resolvedPath };
    }
  } catch { /* Do not execute opaque shell shims. */ }
  return { command: name, prefixArgs: [], resolvedPath: null };
}

export function flattenAcpOptions(options, inheritedGroup = "") {
  if (!Array.isArray(options)) return [];
  return options.flatMap(o => {
    if (Array.isArray(o?.options)) {
      const nextGroup = safeCatalogText(o.name || o.label || o.group) || inheritedGroup;
      return flattenAcpOptions(o.options, nextGroup);
    }
    if (o && typeof o === "object" && inheritedGroup && !safeCatalogText(o.group)) {
      return [{ ...o, group: inheritedGroup }];
    }
    return [o];
  });
}

export function normalizeApprovalDecision(raw) {
  if (raw?.cancelled || raw?.canceled) return "deny";
  const value = typeof raw === "string" ? raw : raw?.decision ?? raw?.action ?? raw?.optionId;
  if (typeof value !== "string") return "deny";
  const key = value.trim().toLowerCase().replaceAll("-", "_");
  if (["once", "approve_once", "allow_once", "accept", "approve", "allow"].includes(key)) return "once";
  if (["session", "approve_session", "allow_session", "allowsession", "acceptforsession"].includes(key)) return "session";
  if (["always", "approve_always", "allow_always"].includes(key)) return "always";
  return "deny";
}

export function mapAcpPermissionOutcome(decision, options = []) {
  const offered = Array.isArray(options) ? options.filter(o => typeof o?.optionId === "string" && o.optionId.trim()) : [];
  const reject = /^(?:reject|deny|decline)(?:[-_](?:once|always))?$/i;
  const kind = o => o.kind || o.optionId;
  const selected = o => ({ outcome: "selected", optionId: o.optionId });
  const rejections = offered.filter(o => reject.test(kind(o)) && normalizeApprovalDecision(o.optionId) === "deny");
  const rejection = rejections.find(o => !/always$/i.test(kind(o))) ?? rejections[0];
  const denied = rejection ? selected(rejection) : { outcome: "cancelled" };
  const scopeOf = o => {
    if (reject.test(o.optionId) || /^(cancel(led|ed)?|timeout|timed_out|rejected)$/i.test(o.optionId)) return "deny";
    const scope = normalizeApprovalDecision(kind(o));
    const idScope = normalizeApprovalDecision(o.optionId);
    return idScope !== "deny" && idScope !== scope ? "deny" : scope;
  };
  let scope = normalizeApprovalDecision(decision);
  if (decision?.cancelled || decision?.canceled) return denied;
  const id = decision?.optionId ?? (typeof decision === "string" && scope === "deny" ? decision : undefined);
  if (id) {
    const exact = offered.find(o => o.optionId === id);
    if (!exact) return denied;
    const requested = scopeOf(exact);
    if (typeof decision === "string" || (decision.decision == null && decision.action == null)) scope = requested;
    if (requested === scope && scope !== "deny") return selected(exact);
    if (scope === "session" && requested === "once") return { ...selected(exact), sessionScopeFallback: true };
    return denied;
  }
  if (scope === "deny") return denied;
  const option = offered.find(o => scopeOf(o) === scope) ?? offered.find(o => scopeOf(o) === "once");
  if (!option) return denied;
  return scope === "session" && scopeOf(option) === "once"
    ? { ...selected(option), sessionScopeFallback: true } : selected(option);
}

export function buildElicitationContent(answers, schema) {
  const fields = Object.entries(schema?.properties ?? {});
  const keyed = fields.some(([key]) => Object.hasOwn(answers ?? {}, key));
  const source = keyed ? answers : answers?.content ?? answers?.answers ?? answers;
  const text = typeof answers === "string" ? answers : keyed ? "" : answers?.response || answers?.text || "";
  if (!fields.length) return source && typeof source === "object" && !Array.isArray(source) ? source : { answers: source };
  const result = [];
  for (const [index, [key, field]] of fields.entries()) {
    let value = Object.hasOwn(source ?? {}, key) ? source[key] : undefined;
    if (Array.isArray(source) && fields.length > 1) value = source[index];
    if (value == null && fields.length > 1 && field?.type === "string" && !field.enum && text &&
        (typeof source === "string" || Array.isArray(source)) &&
        fields.filter(([, f]) => f?.type === "string" && !f.enum).length === 1) value = text;
    if (value == null && fields.length === 1) {
      value = Array.isArray(source) || typeof source !== "object" ? source : text || Object.values(source ?? {})[0];
    }
    value = value?.answers ?? value;
    const values = (Array.isArray(value) ? value : [value]).filter(v => v != null && v !== "");
    if (!values.length && text && fields.length === 1) values.push(text);
    if (!values.length) continue;
    const choices = field?.enum ?? field?.items?.enum;
    const allowed = Array.isArray(choices) ? values.map(v => choices.find(c => String(c) === String(v))).filter(v => v != null) : values;
    if (!allowed.length) continue;
    if (field?.type === "array") value = choices ? allowed : allowed.map(String);
    else if (field?.type === "integer" || field?.type === "number") {
      value = Number(allowed[0]);
      if (!String(allowed[0]).trim() || !Number.isFinite(value) || (field.type === "integer" && !Number.isInteger(value))) continue;
    } else if (field?.type === "boolean") {
      if (!/^(true|false|yes|no|1|0)$/i.test(String(allowed[0]))) continue;
      value = /^(true|yes|1)$/i.test(String(allowed[0]));
    } else value = choices ? allowed[0] : [...new Set([...allowed, ...(fields.length === 1 && text ? [text] : [])])].join("；");
    result.push([key, value]);
  }
  const content = Object.fromEntries(result);
  return Array.isArray(schema?.required) && schema.required.some(key => !Object.hasOwn(content, key)) ? null : content;
}

/**
 * Locate Antigravity CLI executable (`agy.exe`).
 */
export function resolveAgyBinary() {
  const home = runtimeHome(process.env);
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  const candidates = [
    path.join(localAppData, "agy", "bin", "agy.exe"),
    path.join(home, ".local", "bin", name),
    path.join(home, ".gemini", "antigravity", "bin", "agy"),
    "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
    path.join(home, "Applications", "Antigravity.app", "Contents", "Resources", "app", "bin", "agy"),
  ];
  const found = detectCommandOnSystem(name, candidates).binaryPath;
  return { command: found || name, prefixArgs: [], resolvedPath: found };
}

function agentApiResult(command, env) {
  return {
    available: Boolean(command && env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN),
    command,
    prefixArgs: command ? ["agentapi"] : [],
    env,
    resolvedPath: command,
  };
}

function expandShimPath(value, shim, home) {
  let expanded = String(value || "").trim();
  expanded = expanded.replace(/^~(?=[\\/])/, home)
    .replace(/\$\{HOME\}|\$HOME/g, home);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(path.dirname(shim), expanded);
}

export function resolveHostAgentApiBinary(hostEnv = {}) {
  const merged = { ...process.env, ...hostEnv };
  const home = runtimeHome(merged);
  const localAppData = merged.LOCALAPPDATA || path.join(home, "AppData", "Local");
  const explicitExe = merged.ANTIGRAVITY_AGENTAPI_EXE;
  if (explicitExe && isCommandFile(explicitExe)) return agentApiResult(explicitExe, merged);

  const candidates = [
    path.join(localAppData, "Programs", "antigravity", "resources", "bin", "language_server.exe"),
  ];
  for (const root of ["/Applications/Antigravity.app/Contents/Resources",
    path.join(home, "Applications", "Antigravity.app", "Contents", "Resources"), "/opt/Antigravity/resources"]) {
    candidates.push(path.join(root, "bin", "language_server"), path.join(root, "app", "bin", "language_server"));
  }
  for (const shim of [path.join(home, ".gemini", "antigravity", "bin", "agentapi.bat"),
    path.join(home, ".gemini", "antigravity", "bin", "agentapi")]) {
    if (!isCommandFile(shim) && !/\.bat$/i.test(shim)) continue;
    try {
      const text = readFileSync(shim, "utf8");
      const match = /["']([^"'\r\n]+language_server(?:\.exe)?)["']/i.exec(text) ||
        /((?:~|\.{0,2}\/|\/)[^\s"'\r\n]+language_server(?:\.exe)?)/i.exec(text);
      if (match?.[1]) candidates.unshift(expandShimPath(match[1], shim, home));
    } catch {}
  }

  for (const exe of candidates) {
    if (isCommandFile(exe)) return agentApiResult(exe, merged);
  }
  return agentApiResult(null, merged);
}

export function commandSearchDirs(env = process.env, platform = process.platform) {
  const home = runtimeHome(env);
  const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
  const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");

  return new Set([
    ...runtimePath(env, platform),
    ...(platform !== "win32" ? ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"] : []),
    ...(platform !== "win32" ? [...versionManagerNodeDirs(home), ...nvmNodeBinDirs(home, platform)] : []),
    path.join(appData, "npm"),
    path.join(home, ".opencode", "bin"),
    path.join(home, ".grok", "bin"),
    path.join(home, ".kiro", "bin"),
    path.join(home, ".qwen", "bin"),
    path.join(home, ".local", "bin"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(localAppData, "cursor-agent"),
    path.join(home, ".bun", "bin"),
    path.join(home, "scoop", "shims"),
    path.join(localAppData, "Microsoft", "WinGet", "Links"),
    path.join(localAppData, "pnpm"),
    path.join(home, ".local", "share", "pnpm"),
    path.join(home, "Library", "pnpm"),
    path.join(home, "go", "bin"),
  ]);
}

/**
 * Detect an executable or Node entrypoint without spawning a process.
 */
export function detectCommandOnSystem(commandName, extraCandidatePaths = []) {
  const candidate = extraCandidatePaths.find(p => p && isCommandFile(p));
  if (candidate) return { detected: true, binaryPath: path.resolve(candidate) };

  const trimmed = String(commandName || "").trim();
  if (!trimmed) return { detected: false, binaryPath: null };
  if (path.isAbsolute(trimmed) || trimmed.includes("/") || (process.platform === "win32" && trimmed.includes("\\"))) {
    return isCommandFile(trimmed)
      ? { detected: true, binaryPath: path.resolve(trimmed) }
      : { detected: false, binaryPath: null };
  }

  const exts = process.platform === "win32" && !/\.(?:exe|cmd|bat|ps1|mjs|cjs|js)$/i.test(trimmed)
    ? [".exe", ".cmd", ".bat", ".ps1", ""] : [""];
  for (const dir of commandSearchDirs()) {
    for (const ext of exts) {
      const full = path.join(dir, trimmed + ext);
      if (isCommandFile(full)) {
        return { detected: true, binaryPath: path.resolve(full) };
      }
    }
  }

  return { detected: false, binaryPath: null };
}

const nodeEntrypoint = /\.(?:cjs|mjs|js)$/i;
const unavailableBinary = () => ({ command: null, prefixArgs: [], env: {}, resolvedPath: null, available: false });
const realCommandPath = file => {
  try { return realpathSync(file); } catch { return file; }
};

function commandHeader(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const bytes = Buffer.alloc(8192);
    return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString("utf8");
  } catch { return ""; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function installedCommandCandidates(name) {
  const suffixes = process.platform === "win32"
    ? [".exe", ".cmd", ".bat", ".cjs", ".js", ".mjs", ""] : ["", ".cjs", ".js", ".mjs"];
  return [...commandSearchDirs()].flatMap(dir => suffixes.map(suffix => path.join(dir, name + suffix)));
}

function pluginBinary(file) {
  const target = realCommandPath(file);
  const resolved = resolveExternalCommand(nodeEntrypoint.test(target) ? target : file);
  return { command: resolved.command, prefixArgs: resolved.args, env: resolved.env, resolvedPath: resolved.resolvedPath, available: true };
}

const desktopZCodeEntrypoint = /[\\/]resources[\\/]glm[\\/]zcode\.cjs$/i;

const dshWrapper = /[\\/]resources[\\/]runtime[\\/]cli[\\/]bin[\\/]dsh(?:\.cmd)?$/i;
const dshEntry = "dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js";
const registryCache = new WeakMap();

function dshRegistryRoots(query, refresh) {
  if (refresh) registryCache.delete(query);
  const cached = registryCache.get(query);
  if (cached?.until > Date.now()) return cached.roots;
  const roots = new Set();
  const deadline = Date.now() + 2500;
  let failed = false;
  const reg = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
  const read = args => {
    const timeout = deadline - Date.now();
    if (timeout <= 0) { failed = true; return ""; }
    try {
      const result = query(reg, ["query", ...args], { encoding: "utf8", windowsHide: true, shell: false, timeout });
      if (!result.error && result.status === 0) return result.stdout;
    } catch {}
    failed = true;
    return "";
  };
  for (const base of ["HKCU\\Software", "HKLM\\Software", "HKLM\\Software\\WOW6432Node"]) {
    const key = base + "\\Microsoft\\Windows\\CurrentVersion\\Uninstall";
    const data = read([key, "/s", "/f", "DeepSeek Harness", "/d"]);
    for (let block of data.split(/(?=^HKEY_)/im)) {
      if (!/DeepSeek[ -]Harness/i.test(block)) continue;
      const subkey = /^HKEY_[^\r\n]+/im.exec(block)?.[0];
      if (subkey && !/^\s*InstallLocation\s+REG_/im.test(block)) block = read([subkey]) || block;
      const attribute = name => new RegExp("^\\s*" + name + "[ \\t]+REG_(?:EXPAND_)?SZ[ \\t]+([^\\r\\n]*)", "im")
        .exec(block)?.[1]?.trim().replace(/,\s*-?\d+$/, "").replace(/^"|"$/g, "");
      const location = attribute("InstallLocation");
      const icon = attribute("DisplayIcon");
      for (const root of [location, icon && path.dirname(icon)]) {
        if (root && path.isAbsolute(root)) roots.add(root);
      }
    }
  }
  registryCache.set(query, { roots, until: Date.now() + (failed || !roots.size ? 3000 : 60000) });
  return roots;
}

// Only interpret a direct invocation. Never execute a wrapper or pass through its arguments.
function desktopEntryFromWrapper(file, exe, archive) {
  const content = commandHeader(file);
  const match = /^\s*@?(?:exec\s+)?"([^"\r\n]+)"\s+--expose-internals\s+"([^"\r\n]+\.js)"(?:\s+(?:%\*|"\$@"))?\s*$/im.exec(content);
  if (!match) {
    if (/\b(?:cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh)(?:\s|")|--(?:require|import|eval)\b|[&|]\s*\w/i.test(content)) throw new Error("Unsafe DSH wrapper");
    return null;
  }
  // Unknown shell variables cannot be expanded safely. Use the fixed bundled entry instead.
  if (match.slice(1).some(value => /[$%]/.test(value.replace(/^%~dp0/i, "")))) return null;
  const expand = value => path.resolve(path.dirname(file), value.replace(/^%~dp0/i, "./").replace(/[\\/]/g, path.sep));
  const entry = expand(match[2]);
  const relative = path.relative(archive, entry);
  if (path.relative(exe, expand(match[1])) || !/^dsh[\\/](?:[@\w.-]+[\\/])*cli\.js$/i.test(relative) ||
      relative.split(/[\\/]/).includes("..") || path.isAbsolute(relative)) throw new Error("Unsafe DSH entry");
  return entry;
}

const desktopExecutables = { win32: "DeepSeek Harness.exe", darwin: "MacOS/DeepSeek Harness", linux: "deepseek-harness" };

export function dshDesktopBinary(candidate, platform = process.platform) {
  if (!candidate || privateEngineDir.test(candidate) || /\.AppImage$/i.test(candidate)) return null;
  try {
    const file = realpathSync(candidate);
    if (dshWrapper.test(candidate) && (!dshWrapper.test(file) ||
        realpathSync(path.resolve(candidate).replace(dshWrapper, "")) !== file.replace(dshWrapper, ""))) return null;
    const wrapper = dshWrapper.test(file);
    const executable = desktopExecutables[platform];
    const root = wrapper ? file.replace(dshWrapper, "") : statSync(file).isDirectory() ? file
      : path.resolve(path.dirname(file), platform === "darwin" ? ".." : ".");
    if (!statSync(root).isDirectory()) return null;
    const resources = path.join(root, platform === "darwin" ? "Resources" : "resources");
    const exe = path.join(root, executable);
    if (!wrapper && file !== root && path.relative(file, exe)) return null;
    const archive = path.join(resources, "app.asar");
    const inside = name => {
      const relative = path.relative(root, realpathSync(name));
      return !path.isAbsolute(relative) && !relative.startsWith(".." + path.sep) && statSync(name).isFile();
    };
    if (!inside(exe) || !inside(archive) || !runtimeExecutable(exe, platform)) return null;
    const shim = wrapper ? file : path.join(resources, "runtime/cli/bin", platform === "win32" ? "dsh.cmd" : "dsh");
    const hasShim = existsSync(shim);
    if (hasShim && !inside(shim)) return null;
    const entry = (hasShim && desktopEntryFromWrapper(shim, exe, archive)) || path.join(archive, dshEntry);
    return { available: true, source: "desktop", command: exe, prefixArgs: ["--expose-internals", entry],
      env: { ELECTRON_RUN_AS_NODE: "1" }, resolvedPath: hasShim ? shim : exe, fingerprintPaths: hasShim ? [shim, exe, archive] : [exe, archive] };
  } catch { return null; }
}

export function resolveDshBinary(extraCandidatePaths = [], customCommand = "", {
  platform = process.platform, refresh = false, queryRegistry = spawnSync,
} = {}) {
  const explicit = String(customCommand || "").trim();
  const custom = explicit && explicit !== "dsh";
  const missing = { ...unavailableBinary(), source: custom ? "custom" : "path", fingerprintPaths: [] };
  const fromFile = file => {
    if (!file || dshWrapper.test(file) || /\.AppImage$/i.test(file) || !isCommandFile(file)) return missing;
    const real = realCommandPath(file);
    if (dshWrapper.test(real) || /\.AppImage$/i.test(real)) return missing;
    const bin = pluginBinary(file);
    if (/^cmd(?:\.exe)?$/i.test(path.basename(realCommandPath(bin.command)))) return missing;
    const npm = /[\\/]@deepseek-ai[\\/]dsh[\\/]/i.test(bin.resolvedPath);
    return { ...bin, source: custom ? "custom" : npm ? "npm" : "path", fingerprintPaths: [...new Set([file, bin.resolvedPath])] };
  };
  if (custom) {
    const candidate = path.isAbsolute(explicit) || explicit.includes(path.sep) || explicit.includes("/")
      ? path.resolve(explicit) : detectCommandOnSystem(explicit).binaryPath;
    const desktop = dshDesktopBinary(candidate, platform);
    return desktop ? { ...desktop, source: "custom" } : fromFile(candidate);
  }
  const home = os.homedir();
  const roots = platform === "win32"
    ? [path.join(process.env.LOCALAPPDATA || path.join(home, "AppData/Local"), "Programs/DeepSeek Harness"),
       path.join(process.env.ProgramFiles || "C:\\Program Files", "DeepSeek Harness")]
    : platform === "darwin" ? ["/Applications/DeepSeek Harness.app/Contents", path.join(home, "Applications/DeepSeek Harness.app/Contents")]
    : ["/opt/DeepSeek Harness", "/opt/deepseek-harness", "/usr/lib/deepseek-harness"];
  const candidates = installedCommandCandidates("dsh");
  for (const file of [...extraCandidatePaths, ...roots, ...candidates.filter(file => existsSync(file))]) {
    const desktop = dshDesktopBinary(file, platform);
    if (desktop) return desktop;
  }
  if (platform === "win32") {
    for (const root of dshRegistryRoots(queryRegistry, refresh)) {
      const desktop = dshDesktopBinary(root, platform);
      if (desktop) return desktop;
    }
  }
  const prefixes = platform === "win32"
    ? [process.env.npm_config_prefix, process.env.APPDATA && path.join(process.env.APPDATA, "npm")]
    : [process.env.npm_config_prefix, path.join(home, ".npm-global"), "/opt/homebrew", "/usr/local"];
  const npmEntries = prefixes.filter(Boolean).map(prefix => path.join(prefix,
    platform === "win32" ? "node_modules" : "lib/node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"));
  for (const file of [...extraCandidatePaths, ...npmEntries, ...candidates]) {
    if (!file || /\.AppImage$/i.test(file) || !isCommandFile(file) || dshWrapper.test(file) ||
        dshWrapper.test(realCommandPath(file)) || /\.AppImage$/i.test(realCommandPath(file))) continue;
    if (platform === "linux" &&
        !/[\\/]@deepseek-ai[\\/]dsh[\\/]/i.test(file) &&
        !/[\\/]@deepseek-ai[\\/]dsh[\\/]/i.test(realCommandPath(file)) &&
        !/^#![\s\S]*@deepseek-ai\/dsh\/lib\/bin\.js\b/.test(commandHeader(file))) continue;
    try { return fromFile(file); } catch {}
  }
  return missing;
}

function zcodeDesktopBinary(file, discoveryOnly) {
  const sibling = { win32: "../../ZCode.exe", darwin: "../../MacOS/ZCode", linux: "../../zcode" }[process.platform];
  const bundled = sibling && path.resolve(path.dirname(file), sibling);
  const useBundled = !discoveryOnly && Number.parseInt(process.versions.node, 10) < 22 && bundled && isCommandFile(bundled);
  const bin = useBundled
    ? { command: bundled, prefixArgs: [file], env: { ELECTRON_RUN_AS_NODE: "1" }, resolvedPath: file, available: true }
    : pluginBinary(file);
  bin.fingerprintPaths = [file, bundled, path.resolve(path.dirname(file), "../app.asar")].filter(name => name && existsSync(name));
  if (discoveryOnly) return bin;
  const config = path.resolve(path.dirname(file), "../config/provider/zcode-builtin.json");
  try {
    if (!process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE && statSync(config, { throwIfNoEntry: false })?.isFile()) {
      bin.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = config;
    }
  } catch {}
  return bin;
}

export function resolveZCodeBinary(extraCandidatePaths = [], customCommand = "", discoveryOnly = false) {
  const explicit = String(customCommand || "").trim();
  const override = (explicit && !/^zcode(?:\.exe)?$/i.test(explicit) ? explicit : "") ||
    process.env.ZCODE_BINARY_PATH || process.env.ZCODE_BIN;
  const home = os.homedir();
  const windowsRoots = [
    path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Programs", "ZCode"),
    ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean).map(dir => path.join(dir, "ZCode")),
  ];
  const roots = {
    win32: windowsRoots,
    darwin: ["/Applications/ZCode.app/Contents", path.join(home, "Applications", "ZCode.app", "Contents")],
    linux: ["/opt/ZCode", "/opt/zcode", "/usr/lib/zcode", "/usr/share/zcode"],
  }[process.platform] || [];
  const candidates = override ? [detectCommandOnSystem(override).binaryPath] : [
    ...extraCandidatePaths, ...installedCommandCandidates("zcode"),
    ...roots.flatMap(root => ["resources", "Resources"].map(dir => path.join(root, dir, "glm", "zcode.cjs"))),
  ];
  for (const candidate of candidates) {
    if (!candidate || !isCommandFile(candidate)) continue;
    const file = path.resolve(realCommandPath(candidate));
    if (process.platform !== "win32" && !nodeEntrypoint.test(file) && !nodeEntrypoint.test(candidate)) {
      const header = commandHeader(file);
      if (!override && !header.startsWith("#!")) continue;
      if (!override && /(?:AppImage|electron|\/opt\/(?:zcode|ZCode)\/zcode)\b/i.test(header) &&
          !/zcode\.(?:cjs|mjs|js)\b/i.test(header)) continue;
      const bundled = header.match(/["'](\/[^"'\r\n]+\/resources\/glm\/zcode\.cjs)["']/i)?.[1];
      if (bundled && isCommandFile(bundled)) {
        const bin = zcodeDesktopBinary(bundled, discoveryOnly);
        if (bin.available) return { ...bin, source: override ? "custom" : "desktop", fingerprintPaths: [candidate, ...bin.fingerprintPaths] };
      }
    }
    try {
      let bin = desktopZCodeEntrypoint.test(file) ? zcodeDesktopBinary(file, discoveryOnly) : pluginBinary(candidate);
      if (!bin.fingerprintPaths && desktopZCodeEntrypoint.test(bin.resolvedPath)) {
        bin = zcodeDesktopBinary(bin.resolvedPath, discoveryOnly);
      }
      if (bin.available) return { ...bin, source: override ? "custom" : desktopZCodeEntrypoint.test(bin.resolvedPath) ? "desktop" : "path",
        fingerprintPaths: [...new Set([candidate, ...(bin.fingerprintPaths ?? [bin.resolvedPath])])] };
    } catch (err) {
      if (override) throw err;
    }
  }
  return unavailableBinary();
}

/**
 * Resolve any external CLI/ACP command on Windows/POSIX so `spawn()` works reliably
 * without ENOENT on `.cmd`/`.mjs`/`.js` shims and without shell injection.
 */
export function resolveExternalCommand(command, args = [], extraCandidatePaths = []) {
  const rawCmd = String(command || "").trim();
  const cleanArgs = Array.isArray(args) ? args.map(String) : [];
  const { nodeCmd, extraEnv } = resolveSystemNodeExe();

  if (/\.(mjs|cjs|js)$/i.test(rawCmd) && isCommandFile(rawCmd)) {
    const script = path.resolve(rawCmd);
    return { command: nodeCmd, args: [script, ...cleanArgs], env: extraEnv, resolvedPath: script };
  }

  const found = detectCommandOnSystem(rawCmd, extraCandidatePaths);
  const target = found.binaryPath || rawCmd;
  const realTarget = found.binaryPath ? realCommandPath(target) : target;
  const lower = realTarget.toLowerCase();

  if (/\.(mjs|cjs|js)$/i.test(lower) && found.detected) {
    return { command: nodeCmd, args: [realTarget, ...cleanArgs], env: extraEnv, resolvedPath: realTarget };
  }

  // Unwrap standard npm `.cmd` wrappers directly to `node.exe <script.js>` when possible!
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    try {
      const content = readFileSync(target, "utf-8");
      const invocation = /(?:^|[\s@])"(?:(%~dp0|%dp0%|%USERPROFILE%)[\\/]*)?([^"\r\n]+\.(?:mjs|cjs|js|exe))"(?=\s|$)/gim;
      for (const match of content.matchAll(invocation)) {
        const [quoted, root, relative] = match;
        if (!root && !path.isAbsolute(relative)) continue;
        const base = root?.toUpperCase() === "%USERPROFILE%" ? os.homedir() : path.dirname(target);
        const entry = root ? path.resolve(base, ...relative.split(/[\\/]/)) : path.normalize(relative);
        if (!isCommandFile(entry)) continue;
        if (/\.exe$/i.test(entry)) {
          // npm shims may use a sibling node.exe as the interpreter.
          const tail = content.slice(match.index + quoted.length);
          if (!/^[ \t]+%\*(?=\s|$)/.test(tail)) continue;
          return { command: entry, args: cleanArgs, env: {}, resolvedPath: entry };
        }
        return { command: nodeCmd, args: [entry, ...cleanArgs], env: extraEnv, resolvedPath: entry };
      }
    } catch {}
    throw new Error(
      `Refusing to execute unparsed batch wrapper via cmd.exe (${path.basename(target)}). Please configure the underlying .exe or .mjs/.js entrypoint directly.`
    );
  }

  if (found.detected && /^#![ \t]*(?:\S*\/env[ \t]+(?:-S[ \t]+)?node|\S*\/node)[ \t]*\r?(?:\n|$)/.test(commandHeader(realTarget))) {
    return { command: nodeCmd, args: [realTarget, ...cleanArgs], env: extraEnv, resolvedPath: realTarget };
  }

  if (lower.endsWith(".ps1") && found.detected) {
    return {
      command: process.platform === "win32" ? "pwsh.exe" : "pwsh",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", target, ...cleanArgs],
      env: {},
      resolvedPath: target,
    };
  }

  return {
    command: target,
    args: cleanArgs,
    env: {},
    resolvedPath: found.binaryPath || null,
  };
}

// SW_HIDE alone still allows console allocation from a detached Windows daemon.
export function noWindowSpawnOptions(options = {}, platform = process.platform) {
  return { ...options, windowsHide: true, shell: false, ...(platform === "win32" ? { detached: true } : {}) };
}

export function spawnNoWindow(command, args, options) {
  return spawn(command, args, noWindowSpawnOptions(options));
}

export function captureNoWindow(command, args, { timeoutMs = 10000, maxBuffer = 1024 * 1024, ...options } = {}) {
  return new Promise((resolve, reject) => {
    const processGroup = process.platform !== "win32";
    const proc = spawnNoWindow(command, args, { ...options, detached: processGroup, stdio: ["ignore", "pipe", "pipe"] });
    const output = { stdout: [], stderr: [] };
    let failure, settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = Object.fromEntries(Object.entries(output).map(([key, chunks]) => [key, Buffer.concat(chunks).toString("utf8")]));
      if (error) reject(Object.assign(error, text));
      else resolve(text);
    };
    const abort = (message, code) => {
      if (failure || settled) return;
      failure = Object.assign(new Error(message), { code });
      // The tree kill is itself bounded, including if a descendant holds the pipes open.
      void forceKillProcessTree(proc, { processGroup }).finally(() => {
        proc.stdout.destroy();
        proc.stderr.destroy();
        finish(failure);
      });
    };
    const timer = timeoutMs > 0 ? setTimeout(() => abort(`Process timed out after ${timeoutMs}ms`, "ETIMEDOUT"), timeoutMs) : undefined;
    for (const key of Object.keys(output)) {
      let bytes = 0;
      proc[key].on("data", chunk => {
        if (failure || settled) return;
        bytes += chunk.length;
        if (bytes > maxBuffer) abort(`${key} exceeded ${maxBuffer} bytes`, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
        else output[key].push(chunk);
      });
    }
    proc.once("error", error => { if (!failure) finish(error); });
    proc.once("close", (code, signal) => {
      if (failure) return; // Let abort finish tree cleanup before returning.
      finish(code === 0 ? undefined : Object.assign(new Error(`Process exited with ${signal || code}`), { code, signal }));
    });
  });
}

const processTreeKills = new WeakMap();

/**
 * Force-kill an entire OS process tree on Windows (`taskkill /PID /T /F`) or POSIX.
 */
export function forceKillProcessTree(proc, { processGroup = false } = {}) {
  if (!proc) return Promise.resolve();
  if (!processTreeKills.has(proc)) processTreeKills.set(proc, killProcessTree(proc, processGroup));
  return processTreeKills.get(proc);
}

async function killProcessTree(proc, processGroup) {
  const pid = proc.pid;

  if (process.platform === "win32" && pid) {
    await new Promise((resolve) => {
      const killer = spawnNoWindow("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
      const finish = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { try { killer.kill("SIGKILL"); } catch {} finish(); }, 4000);
      killer.once("error", finish);
      killer.once("close", finish);
    });
  }

  try {
    if (processGroup && pid && process.platform !== "win32") process.kill(-pid, "SIGKILL");
    else if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  } catch {
    // Process already exited
  }
}

export function binaryFingerprint(bin) {
  const files = [...new Set([bin.resolvedPath, bin.command].filter(Boolean))];
  return JSON.stringify([files.map(file => {
    try {
      const stat = statSync(file);
      return [file, stat.mtimeMs, stat.size];
    } catch { return [file]; }
  }), bin.prefixArgs || [], bin.env || {}]);
}

const transportHeartbeats = new Set(["keep_alive", "error", "session_info_update", "usage_update", "session.titleUpdated",
  "thread/status/changed", "thread/name/updated", "thread/tokenUsage/updated"]);

export function createHeartbeatEmitter(emit, intervalMs, startedAt = -Infinity) {
  const lastSentAt = { transport: startedAt, progress: startedAt };
  return (subtype, transportOnly = false) => {
    const transport = transportOnly || transportHeartbeats.has(subtype);
    const kind = transport ? "transport" : "progress";
    const now = Date.now();
    if (now - lastSentAt[kind] >= intervalMs) {
      lastSentAt[kind] = now;
      emit({ type: "heartbeat", subtype: String(subtype || ""), ...(transport ? { transportOnly: true } : {}) });
    }
  };
}

export function startRpcProcess(command, args, { cwd, env, onStderr, omitJsonRpcVersion = false } = {}) {
  const processGroup = process.platform !== "win32";
  const proc = spawnNoWindow(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: processGroup });
  const exited = new Promise(resolve => {
    proc.once("exit", resolve);
    proc.once("error", resolve);
  });
  const rpc = createNdjsonRpcConnection(proc, { onStderr, omitJsonRpcVersion });
  const kill = () => forceKillProcessTree(proc, { processGroup });
  let closing;
  const close = (graceMs = 350) => closing ??= (async () => {
    rpc.dispose();
    let timer;
    try {
      await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, graceMs); })]);
    } finally { clearTimeout(timer); }
    await kill();
    await exited;
    proc.stdout.destroy();
    proc.stderr.destroy();
  })().catch(() => {});
  return { proc, rpc, exited, close, kill };
}

export function settleTurnWithClose(rawResult, cleanup, emit, asyncTeardown = false) {
  const runClose = async () => {
    const start = performance.now();
    try { await cleanup(); } catch {}
    emit?.({ type: "engine_teardown", teardownMs: Math.round(performance.now() - start) });
  };
  const closed = rawResult.then(runClose, runClose);
  const result = asyncTeardown
    ? rawResult
    : rawResult.then(
        async value => { await closed; return value; },
        async error => { await closed; throw error; },
      );
  return { result, closed };
}

export function closeAfterResult(result, cleanup, emit) {
  return settleTurnWithClose(result, cleanup, emit, true).closed;
}

/**
 * Send graceful cancel signal first; if the turn/process does not settle within `graceMs`,
 * automatically escalate to `forceKillProcessTree`.
 */
export async function gracefulCancelWithEscalation(proc, sendGraceful, isSettledFn, graceMs = 2000, kill = () => forceKillProcessTree(proc)) {
  try {
    await sendGraceful();
  } catch {
    // Ignore transport write errors during cancel
  }

  if (isSettledFn?.() || !proc || proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }

  let timer, onExit;
  try {
    await Promise.race([
      new Promise(resolve => { onExit = resolve; proc.once("exit", onExit); }),
      new Promise(resolve => { timer = setTimeout(resolve, graceMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    proc.off("exit", onExit);
  }
  if (!isSettledFn?.() && proc.exitCode === null && proc.signalCode === null) await kill();
}

/**
 * Create a lightweight NDJSON JSON-RPC 2.0 connection over a spawned child process's stdio.
 * Automatically rejects all in-flight RPC calls when the child process exits unexpectedly.
 */
export function createNdjsonRpcConnection(
  proc,
  { onNotification, onServerRequest, onStderr, omitJsonRpcVersion = false } = {}
) {
  let nextId = 1;
  let closed = false;
  const pending = new Map();

  const rl = readline.createInterface({
    input: proc.stdout,
    crlfDelay: Infinity,
  });

  const writeJson = (obj) => {
    if (closed || !proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
      return false;
    }
    try {
      if (omitJsonRpcVersion) delete obj.jsonrpc;
      proc.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    // 1. Response to a client-initiated request
    if (msg.id !== undefined && msg.id !== null && (msg.result !== undefined || msg.error !== undefined)) {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        if (entry.timer) clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(safeEngineError(msg.error.message, "Engine RPC request failed"));
          err.rpcCode = msg.error.code;
          err.rpcData = msg.error.data;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    // 2. Server-initiated reverse RPC request (e.g. permission approval or user question)
    if (msg.id !== undefined && msg.id !== null && typeof msg.method === "string") {
      const handler = onServerRequest;
      Promise.resolve().then(() => handler?.(msg.method, msg.params, msg.id))
        .then((result) => writeJson(result === undefined
          ? { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }
          : { jsonrpc: "2.0", id: msg.id, result }))
        .catch(() => writeJson({
          jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Internal client handler error" },
        }));
      return;
    }

    // 3. Server notification
    if (typeof msg.method === "string") {
      try {
        onNotification?.(msg.method, msg.params);
      } catch {
        // Guard stream loop from listener exceptions
      }
    }
  });

  if (proc.stderr) {
    proc.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf-8");
      try { onStderr?.(text); } catch {}
    });
  }

  const rejectAllPending = (reason) => {
    if (closed) return;
    closed = true;
    for (const [, entry] of pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(reason);
    }
    pending.clear();
    try {
      rl.close();
    } catch {}
  };

  rl.once("close", () => {
    rejectAllPending(new Error("Engine stdout closed"));
  });
  proc.stdout.once("error", () => rejectAllPending(new Error("Engine stdout failed")));
  proc.stdin?.on("error", () => rejectAllPending(new Error("Engine stdin failed")));

  proc.once("error", (err) => {
    rejectAllPending(new Error(`Engine process spawn error: ${safeEngineError(err)}`));
  });

  proc.once("exit", (code, signal) => {
    rejectAllPending(
      new Error(`Engine process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`)
    );
  });

  return {
    get closed() { return closed; },
    setHandlers(handlers = {}) {
      ({ onNotification, onServerRequest, onStderr } = handlers);
    },
    request(method, params = {}, timeoutMs = 0) {
      if (closed) {
        return Promise.reject(new Error(`RPC connection already closed before calling ${method}`));
      }
      const id = nextId++;
      return new Promise((resolve, reject) => {
        let timer = null;
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`RPC timeout (${timeoutMs}ms) waiting for ${method}`));
          }, timeoutMs);
          timer.unref?.();
        }
        pending.set(id, { resolve, reject, timer });
        const ok = writeJson({ jsonrpc: "2.0", id, method, params });
        if (!ok) {
          if (timer) clearTimeout(timer);
          pending.delete(id);
          reject(new Error(`Failed to write RPC request ${method} to engine stdin`));
        }
      });
    },
    notify(method, params = {}) {
      return writeJson({ jsonrpc: "2.0", method, params });
    },
    reply(id, result) {
      return writeJson({ jsonrpc: "2.0", id, result });
    },
    replyError(id, code, message) {
      return writeJson({ jsonrpc: "2.0", id, error: { code, message } });
    },
    closeStdin() {
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.end();
        }
      } catch {}
    },
    dispose(reason = new Error("RPC connection disposed")) {
      rejectAllPending(reason);
      this.closeStdin();
    },
  };
}

/**
 * Classify raw engine error messages into AgentTower-aligned error categories.
 */
export function classifyEngineError(error = "", rpcCode) {
  const text = typeof error === "object" && error ? [error.message, error.code, error.status].filter(Boolean).join(" ") : String(error);
  const explicit = typeof error === "object" && error ? error : {};
  const code = rpcCode ?? explicit.rpcCode ?? explicit.status;
  if (Number(code) === 400 || Number(explicit.status) === 400 ||
      /(?:^|\bHTTP(?:\/[\d.]+)?\s+|\bstatus(?:Code)?["'\s:=]+)400\b|\b400\s+bad request|MissingSessionID|invalid[ _-]request/i.test(text)) {
    return { category: "validation_error", isRetryable: false };
  }
  if (/insufficient.quota|\bbilling\b|credit balance|monthly limit|quota (?:has been )?(?:exceeded|exhausted)/i.test(text)) {
    return { category: "quota_exhausted", isRetryable: false };
  }
  if ([429, 502, 503, 504].includes(Number(code)) || /\b(?:429|502|503|504|ECONNRESET|ETIMEDOUT)\b|too many requests|rate[ _-]?limit|overloaded/i.test(text)) {
    const hint = /retry[ _-]?after[\s"']*[:=]\s*["']?([^\r\n"'}]+)/i.exec(text)?.[1]?.trim();
    const inline = /(?:retry[ _-]?after|retry in)\s*[:=]?\s*["']?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|seconds?|secs?|s)?/i.exec(text);
    const date = hint ? Date.parse(hint) : NaN;
    const retryAfterMs = explicit.retryAfterMs ?? (inline
      ? Number(inline[1]) * (/^m/i.test(inline[2] || "") ? 1 : 1000)
      : Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined);
    return { category: "rate_limit_transient", isRetryable: true,
      ...(Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}) };
  }
  let category = "provider_error";
  if (/quota|usage limit/i.test(text)) category = "usage_limit";
  else if (isEngineAuthenticationError(text)) category = "permission_error";
  else if (code === -32602) category = "validation_error";
  else if (/spawn|econn|eof|exited/i.test(text)) category = "transport_error";
  return { category, isRetryable: false };
}

/**
 * True only when a resume/load failure clearly means the native session no longer exists
 * (so starting a fresh session is safe). Transient failures (timeouts, transport, auth,
 * rate limits, generic internal errors) return false so callers surface them and keep
 * the bound nativeSessionId instead of silently forking a new context.
 */
export function isMissingSessionError(err) {
  const message = String(err?.message || err || "");
  if (/timeout|timed out|transport|connection|econn|epipe|eof|exited|auth|login|credential|forbidden|permission|\b40[13]\b|\b429\b|rate[ _-]?limit|overloaded|quota/i.test(message)) {
    return false;
  }
  return /\b(?:session )?is not resumable\b|\bsession cwd does not match\b/i.test(message) ||
    /^(?:unknown|no such) (?:session|thread|conversation|rollout)\b|^no rollout found\b|\b(?:session|thread|conversation|rollout)(?:\s+id)?(?:\s+["'`]?[-\w]+["'`]?)?\s+(?:not found|(?:does not|doesn't|no longer) exist(?:s)?|(?:is )?(?:missing|not persisted|expired))\b/i.test(message);
}

/** JSON-RPC "method not found" (the agent does not implement this optional method). */
export function isMethodNotFoundError(err) {
  return Number(err?.rpcCode) === -32601 || /^(?:method not found|unknown method|unsupported method)(?=[:\s]|$)/i.test(String(err?.message || ""));
}

export function classifyErrorCategory(errMessage = "", rpcCode) {
  return classifyEngineError(errMessage, rpcCode).category;
}
