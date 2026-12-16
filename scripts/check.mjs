import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { collectWorkspaceFiles, parseFrontmatter, resolveSpecTestExists } from "../core/spec-context.mjs";

export const repo = path.resolve(import.meta.dirname, "..");
const excluded = new Set([".git", ".agent-tower", "node_modules", "tmp", "archive-legacy"]);
const COUNT_MARKER = "__AGENT_TOWER_CHECK_COUNT__=";

function collectFiles(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || excluded.has(entry.name) || entry.isSymbolicLink()) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(file, files);
    else if (/\.m?js$/.test(entry.name)) files.push(file);
  }
  return files;
}

function nearestPackageType(file) {
  let dir = path.dirname(file);
  while (true) {
    const manifest = path.join(dir, "package.json");
    try {
      const type = JSON.parse(fs.readFileSync(manifest, "utf8")).type;
      if (type === "module" || type === "commonjs") return type;
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) return "";
    dir = parent;
  }
}

function compileFile(file) {
  const code = fs.readFileSync(file, "utf8");
  const extension = path.extname(file);
  const packageType = extension === ".js" ? nearestPackageType(file) : "";
  const esm = extension === ".mjs" || (extension === ".js" &&
    (packageType === "module" || (packageType !== "commonjs" && /^\s*(?:import|export)\s/m.test(code))));
  try {
    if (esm) new vm.SourceTextModule(code, { identifier: file });
    else new vm.Script(code, { filename: file });
  } catch (error) {
    if (extension === ".js" && esm && packageType !== "module") {
      try {
        new vm.Script(code, { filename: file });
        return;
      } catch {}
    }
    if (esm) {
      const checked = spawnSync(process.execPath, ["--check", file], {
        encoding: "utf8",
        windowsHide: true,
      });
      const detail = String(checked.stderr || "").trim();
      if (detail) throw Error(detail, { cause: error });
    }
    throw error;
  }
}

function assertStudioArchitecture(studio) {
  const ui = path.join(studio, "ui");
  if (!fs.existsSync(ui)) return;
  const entry = path.join(studio, "app.js");
  const graph = new Map([[entry, []]]);
  for (const file of fs.readdirSync(ui, { withFileTypes: true })) {
    if (!/\.js$/i.test(file.name)) continue;
    if (!file.isFile() || !/^[a-z0-9-]+\.js$/.test(file.name)) throw Error("非法 Studio 模块名 " + file.name);
    graph.set(path.join(ui, file.name), []);
  }

  const dom = /\b(?:window|document|location|sessionStorage|localStorage)\b/;
  for (const [file, deps] of graph) {
    const source = fs.readFileSync(file, "utf8");
    if (file === entry && source.trimEnd().split(/\r?\n/).length > 300) throw Error("Studio app.js 超过 300 行");
    // 只解析，不执行前端代码。旧版 Node 的语法检查回退路径也需要检查静态导入。
    const mod = vm.SourceTextModule && new vm.SourceTextModule(source, { identifier: file });
    // 提取依赖时保留说明符。检查标识符时屏蔽注释和普通字面量，避免把文案当作代码。
    const imports = mod?.dependencySpecifiers ?? Array.from(source.matchAll(/^\s*(?:import|export)\s+(?:[^;]*?\bfrom\s*)?["']([^"']+)["']/gm), m => m[1]);
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\x60(?:\\.|[^\x60\\$]|\$(?!\{))*\x60/g, " ");
    if ((mod?.hasTopLevelAwait?.() ?? /^await\b/m.test(code)) ||
        /\b(?:require|import)\s*\(|^\s*export\s+let\b/m.test(code)) {
      throw Error(file + " 禁止顶层 await、require、动态 import 或 export let");
    }
    for (const spec of imports) {
      const target = path.resolve(path.dirname(file), spec);
      if (!/^\.\/(?:ui\/)?[a-z0-9-]+\.js$/.test(spec) || !graph.has(target) || target === entry) {
        throw Error(file + " 非法或缺失的 Studio 导入 " + spec);
      }
      deps.push(target);
    }
    // 模块级函数体的右花括号独占一行。只检查函数声明之外的 DOM 访问，包含跨行初始化。
    const top = code.replace(/^(?:export\s+)?(?:async\s+)?function\s+[^\n]*\{\s*\n[\s\S]*?^}/gm, "");
    if (/^\s*(?:window|document|location|sessionStorage|localStorage)\s*[.[]/m.test(top) ||
        /^(?:export\s+)?(?:const|let)\s+\w+\s*=\s*(?:(?!=>)[^;\n])*?\b(?:window|document|location|sessionStorage|localStorage)\b/m.test(top)) {
      throw Error(file + " 存在顶层 DOM 访问");
    }
    if (file === entry) continue;
    const name = path.basename(file);
    if (name === "permissions.js" && (deps.length || dom.test(code))) throw Error("permissions.js 必须为零 DOM 依赖的叶子模块");
    if (name === "custom-select.js" && deps.length) throw Error("custom-select.js 不得反向依赖其他模块");
    if (name === "render.js" && deps.some(dep => /(?:-view|composer|modals)\.js$/.test(dep))) throw Error("render.js 不得依赖具体视图");
    // IIFE 仅支持声明式子模块。按源码约定，顶层声明从行首开始。
    for (const line of top.split("\n")) {
      if (!/^\S/.test(line) || /^[}\])]/.test(line)) continue;
      if (!/^(?:import|export|async function|function|const|let)\s/.test(line)) {
        throw Error(file + " 存在顶层副作用 " + line.slice(0, 80));
      }
    }
  }
  const visiting = new Set(), done = new Set();
  function visit(file) {
    if (done.has(file)) return;
    if (visiting.has(file)) throw Error("Studio 模块循环依赖 " + file);
    visiting.add(file);
    for (const dep of graph.get(file)) visit(dep);
    visiting.delete(file);
    done.add(file);
  }
  for (const file of graph.keys()) visit(file);

  const html = fs.readFileSync(path.join(studio, "index.html"), "utf8").replace(/<!--[\s\S]*?-->/g, "");
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  const expected = ["./preload.js", "./app.js"];
  if (scripts.length !== 2 || scripts.some(([, attrs, body], i) =>
    body.trim() || /^\s*src\s*=\s*(["'])([^"']+)\1\s*$/i.exec(attrs)?.[2] !== expected[i])) {
    throw Error("Studio index.html 仅允许依次加载 preload.js 和 app.js 两个经典脚本");
  }
}

function assertArchitecture(dir) {
  assertStudioArchitecture(path.join(dir, "sidecars", "studio"));
  const root = path.join(dir, "core", "orchestrator.mjs");
  const modules = path.join(dir, "core", "orchestrator");
  if (fs.existsSync(root) && fs.existsSync(modules)) {
    const source = fs.readFileSync(root, "utf8");
    if (source.trimEnd().split(/\r?\n/).length > 300) throw Error("core/orchestrator.mjs 超过 300 行");

    const files = fs.readdirSync(modules).filter(file => file.endsWith(".mjs"));
    const peers = new Set(files.map(file => path.join(modules, file)));
    const helper = path.join(modules, "helpers.mjs");
    for (const file of [root, ...peers]) {
      const text = fs.readFileSync(file, "utf8");
      const declarations = /^\s*(?:import\s+(?!\()|export\s+(?=[*{]))(?:(?:[\w*$,\s]|\{[^}]*\})+\s+from\s+)?(["'])([^"'\r\n]+)\1/gm;
      for (const [, , specifier] of text.matchAll(declarations)) {
        if (!specifier.startsWith(".")) continue;
        const target = path.resolve(path.dirname(file), specifier);
        if (!fs.statSync(target, { throwIfNoEntry: false })?.isFile()) throw Error(`${file}: 缺少导入 ${specifier}`);
        if (file === root) continue;
        if (target === root) throw Error(`${file}: 子模块不得反向导入组合根`);
        if (peers.has(target) && (file === helper || target !== helper)) {
          throw Error(`${file}: 禁止兄弟模块互导 ${specifier}`);
        }
      }
    }
  }

  const pluginFile = path.join(dir, "plugin.json");
  const packageFile = path.join(dir, "package.json");
  if (fs.existsSync(pluginFile) && fs.existsSync(packageFile)) {
    const pluginVersion = JSON.parse(fs.readFileSync(pluginFile, "utf8")).version;
    const packageVersion = JSON.parse(fs.readFileSync(packageFile, "utf8")).version;
    if (pluginVersion !== packageVersion) {
      throw Error(`版本不一致：plugin.json=${pluginVersion}，package.json=${packageVersion}`);
    }
  }

  for (const suite of ["unit", "integration"]) {
    const suiteDir = path.join(dir, "tests", suite);
    if (!fs.existsSync(suiteDir)) continue;
    for (const entry of fs.readdirSync(suiteDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isDirectory() && /^v0\d+.*\.test\.mjs$/i.test(entry.name)) {
        const file = path.relative(dir, path.join(entry.parentPath, entry.name));
        throw Error(`${file}: 禁止新建版本号命名测试文件，请合并至稳定领域测试`);
      }
    }
  }

  if (!fs.existsSync(path.join(dir, ".agent-tower", "spec"))) return;
  const repoFiles = collectWorkspaceFiles(dir).files;
  for (const sub of ["01-business", "02-coding"]) {
    const specDir = path.join(dir, ".agent-tower", "spec", sub);
    if (!fs.existsSync(specDir)) continue;
    for (const name of fs.readdirSync(specDir).filter(f => f.endsWith(".md"))) {
      const text = fs.readFileSync(path.join(specDir, name), "utf8");
      const { fields } = parseFrontmatter(text);
      for (const raw of fields.tests || []) {
        if (!resolveSpecTestExists(dir, raw, repoFiles)) {
          throw Error(`.agent-tower/spec/${sub}/${name}: tests 登记了不存在的测试 ${raw}`);
        }
      }
    }
  }
}

function checkInCurrentProcess(dir) {
  const files = collectFiles(dir);
  for (const file of files) compileFile(file);
  assertArchitecture(dir);
  return files.length;
}

function fallbackNodeCheck(files) {
  const worker = String.raw`
const { spawn } = require("node:child_process");
const os = require("node:os");
const files = process.argv.slice(1);
let cursor = 0;
let failed = false;
const workers = Array.from({ length: Math.min(Math.max(1, os.availableParallelism?.() || os.cpus().length || 1), files.length) }, async () => {
  while (cursor < files.length) {
    const file = files[cursor++];
    await new Promise(resolve => {
      const child = spawn(process.execPath, ["--check", file], { stdio: "inherit", windowsHide: true });
      child.once("error", () => { failed = true; resolve(); });
      child.once("close", code => { if (code !== 0) failed = true; resolve(); });
    });
  }
});
Promise.all(workers).then(() => { process.exitCode = failed ? 1 : 0; });
`;
  const result = spawnSync(process.execPath, ["-e", worker, ...files], {
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error || result.status !== 0) throw result.error || Error("语法校验失败");
}

export function check(dir = repo) {
  if (typeof vm.SourceTextModule === "function") return checkInCurrentProcess(dir);
  const files = collectFiles(dir);
  const result = spawnSync(process.execPath, [
    "--experimental-vm-modules",
    "--no-warnings",
    fileURLToPath(import.meta.url),
    "--batch-dir",
    dir,
  ], { encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (!result.error && result.status === 0) {
    const count = Number(String(result.stdout).match(new RegExp(`${COUNT_MARKER}(\\d+)`))?.[1]);
    if (Number.isSafeInteger(count)) return count;
    throw Error("批量语法校验未返回文件数");
  }
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  const detail = `${result.stderr || ""}\n${result.error?.message || ""}`;
  if (/bad option|unknown option|unrecognized option|experimental-vm-modules/i.test(detail)) {
    fallbackNodeCheck(files);
    assertArchitecture(dir);
    return files.length;
  }
  throw result.error || Error(detail.trim() || "语法校验失败");
}

function realOrResolved(file) {
  try { return fs.realpathSync.native(file); } catch { return path.resolve(file); }
}
function isMainModule() {
  if (!process.argv[1]) return false;
  const invoked = realOrResolved(process.argv[1]);
  const current = realOrResolved(fileURLToPath(import.meta.url));
  return process.platform === "win32" ? invoked.toLowerCase() === current.toLowerCase() : invoked === current;
}

const batchIndex = process.argv.indexOf("--batch-dir");
if (batchIndex >= 0) {
  try {
    const dir = path.resolve(process.argv[batchIndex + 1] || repo);
    console.log(`${COUNT_MARKER}${checkInCurrentProcess(dir)}`);
  } catch (error) {
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
} else if (isMainModule()) {
  const rootIndex = process.argv.findIndex(arg => arg === "--root" || arg.startsWith("--root="));
  const rootArg = rootIndex >= 0 ? process.argv[rootIndex] : "";
  const root = rootArg === "--root" ? process.argv[rootIndex + 1] : rootArg.startsWith("--root=") ? rootArg.slice(7) : repo;
  if (!root) throw Error("--root requires a directory");
  console.log(`语法校验通过，共 ${check(path.resolve(root))} 个文件`);
}
