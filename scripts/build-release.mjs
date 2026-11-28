import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { repo } from "./check.mjs";
import { child as inside } from "../core/storage-paths.mjs";
import { gitChildEnv } from "../core/worktree.mjs";
import { RUNTIME_WHITELIST, RUNTIME_JUNK, runtimeTreeHash } from "./publish-plugin.mjs";

const RELEASE_EXTRA_ENTRIES = [
  "package.json",
  "SECURITY.md",
  ".gitattributes",
  "scripts/check.mjs",
  "scripts/publish-plugin.mjs",
  "scripts/stage-files.ps1",
];

const PUBLIC_RELEASE_SCRIPTS = new Set([
  "check",
  "setup",
  "publish:plugin",
  "status:plugin",
]);

const BINARY_EXT = /\.(?:png|ico|zip|jpg|jpeg|gif|webp|woff2?|pdf|exe|dll|node)$/i;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function normalizeFileBuffer(posixRel, raw) {
  if (posixRel === "package.json") {
    const pkg = JSON.parse(raw.toString("utf8"));
    if (pkg && typeof pkg === "object" && pkg.scripts && typeof pkg.scripts === "object") {
      pkg.scripts = Object.fromEntries(
        Object.entries(pkg.scripts).filter(([name]) => PUBLIC_RELEASE_SCRIPTS.has(name)),
      );
    }
    return Buffer.from(`${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  }
  if (BINARY_EXT.test(posixRel) || raw.includes(0)) return raw;
  const lf = raw.toString("utf8").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (/\.ps1$/i.test(posixRel)) return Buffer.from(lf.replace(/\n/g, "\r\n"), "utf8");
  return Buffer.from(lf, "utf8");
}

function collectReleaseFiles(sourceDir) {
  const entries = new Map();
  function visit(rel) {
    const full = inside(sourceDir, rel);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`Symbolic links are not supported in release: ${rel}`);
    if (stat.isFile()) {
      const posixRel = rel.split(path.sep).join("/");
      entries.set(posixRel, normalizeFileBuffer(posixRel, fs.readFileSync(full)));
      return;
    }
    if (!stat.isDirectory()) throw new Error(`Unsupported release entry: ${rel}`);
    for (const leaf of fs.readdirSync(full).sort()) {
      if (leaf === ".git" || RUNTIME_JUNK.test(leaf)) continue;
      if (leaf.startsWith(".")) throw new Error(`Unsupported hidden release entry: ${path.join(rel, leaf)}`);
      visit(path.join(rel, leaf));
    }
  }
  for (const rel of RUNTIME_WHITELIST) {
    if (!fs.existsSync(inside(sourceDir, rel))) {
      throw new Error(`Missing required runtime entry: ${rel}`);
    }
    visit(rel);
  }
  for (const rel of RELEASE_EXTRA_ENTRIES) {
    if (fs.existsSync(inside(sourceDir, rel))) visit(rel);
  }
  return new Map([...entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * Deterministic PKZIP 2.0 writer (fixed DOS timestamp 1980-01-01 00:00:00, UTF-8 names, DEFLATE/STORE).
 * Compatible with Windows tar.exe -xf, PowerShell Expand-Archive, unzip, and 7-Zip.
 */
function buildDeterministicZip(fileMap) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const dosTime = 0x0000;
  const dosDate = 0x0021; // 1980-01-01
  const utf8Flag = 0x0800;

  for (const [name, data] of fileMap) {
    const nameBuf = Buffer.from(name, "utf8");
    const checksum = crc32(data);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(utf8Flag, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix creator, version 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(utf8Flag, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, body);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(fileMap.size, 8);
  eocd.writeUInt16LE(fileMap.size, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function resolveCommit(sourceDir, version) {
  if (!fs.existsSync(inside(sourceDir, ".git"))) return `nogit-${version}`;
  try {
    return execFileSync("git", ["--no-optional-locks", "rev-parse", "HEAD"], {
      cwd: sourceDir,
      env: gitChildEnv(sourceDir),
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    }).trim();
  } catch {
    return `nogit-${version}`;
  }
}

export function buildReleaseBundle({
  sourceDir = repo,
  outDir = path.join(repo, ".agent-tower", "tmp", "release"),
  tag = "",
} = {}) {
  const source = path.resolve(sourceDir);
  const output = path.resolve(outDir);
  const pluginJson = JSON.parse(fs.readFileSync(inside(source, "plugin.json"), "utf8"));
  const version = String(pluginJson.version || "").trim();
  if (!/^\d+(?:\.\d+){2,3}$/.test(version)) {
    throw new Error(`Invalid plugin.json version: ${version}`);
  }
  const releaseTag = String(tag || "").trim() || `v${version}`;
  const commit = resolveCommit(source, version);
  const fileMap = collectReleaseFiles(source);

  const files = {};
  const treePairs = [];
  for (const [posixRel, buf] of fileMap) {
    const hash = sha256(buf);
    files[posixRel] = { sha256: hash, size: buf.length };
    if (RUNTIME_WHITELIST.includes(posixRel.split("/")[0])) treePairs.push([posixRel, hash]);
  }
  const treeHash = runtimeTreeHash(treePairs);

  const zipName = `agent-tower-v${version}.zip`;
  const zipBytes = buildDeterministicZip(fileMap);
  const zipSha256 = sha256(zipBytes);

  const manifest = {
    format: "agent-tower-release-v1",
    version,
    tag: releaseTag,
    commit,
    studioProtocolRevision: 1,
    minNode: ">=24.0.0",
    requiresHostReload: false,
    rollbackSafe: true,
    treeHash,
    asset: {
      name: zipName,
      size: zipBytes.length,
      sha256: zipSha256,
    },
    files,
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestSha256 = sha256(Buffer.from(manifestText, "utf8"));
  const checksumsText = `${zipSha256}  ${zipName}\n${manifestSha256}  release-manifest.json\n`;

  fs.mkdirSync(output, { recursive: true });
  const zipPath = path.join(output, zipName);
  const manifestPath = path.join(output, "release-manifest.json");
  const checksumsPath = path.join(output, "SHA256SUMS");
  fs.writeFileSync(zipPath, zipBytes);
  fs.writeFileSync(manifestPath, manifestText, "utf8");
  fs.writeFileSync(checksumsPath, checksumsText, "utf8");

  return {
    version,
    tag: releaseTag,
    commit,
    outDir: output,
    zipPath,
    manifestPath,
    checksumsPath,
    fileCount: fileMap.size,
    manifest,
  };
}

const MAX_RELEASE_FILES = 1024;
const MAX_RELEASE_BYTES = 80 * 1024 * 1024;
const MAX_RELEASE_ZIP_BYTES = 96 * 1024 * 1024;

function releaseIntegrity(message = "Release bundle integrity check failed") {
  return Object.assign(new Error(message), { code: "RELEASE_INTEGRITY_FAILED" });
}

function safeReleaseName(value) {
  const name = Buffer.isBuffer(value)
    ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value)
    : String(value || "");
  const bytes = Buffer.byteLength(name, "utf8");
  const parts = name.replace(/\/$/, "").split("/");
  if (!name || bytes > 4096 || parts.length > 32 || parts.some(part => !part || part.length > 255 ||
      part === "." || part === ".." || /[\x00-\x1f\x7f-\x9f<>:"\\|?*]|[ .]$/u.test(part) ||
      /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/iu.test(part))) {
    throw releaseIntegrity(`Unsafe release path: ${name || "<empty>"}`);
  }
  return name;
}

function readReleaseBundleMetadata(dir) {
  const manifestPath = path.join(dir, "release-manifest.json");
  const checksumsPath = path.join(dir, "SHA256SUMS");
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); }
  catch (error) { throw releaseIntegrity(`Unable to read release-manifest.json: ${error.message}`); }
  if (manifest?.format !== "agent-tower-release-v1" || !manifest.files || typeof manifest.files !== "object" ||
      Array.isArray(manifest.files) || !/^[a-f0-9]{64}$/.test(manifest.treeHash || "") ||
      !manifest.asset || typeof manifest.asset !== "object") throw releaseIntegrity();
  const assetName = safeReleaseName(manifest.asset.name);
  if (assetName !== path.basename(assetName) || !/^[a-f0-9]{64}$/.test(manifest.asset.sha256 || "") ||
      !Number.isSafeInteger(manifest.asset.size) || manifest.asset.size < 22 || manifest.asset.size > MAX_RELEASE_ZIP_BYTES) {
    throw releaseIntegrity();
  }
  const files = Object.entries(manifest.files);
  if (!files.length || files.length > MAX_RELEASE_FILES) throw releaseIntegrity();
  for (const [name, entry] of files) {
    if (safeReleaseName(name).endsWith("/") || !/^[a-f0-9]{64}$/.test(entry?.sha256 || "") ||
        !Number.isSafeInteger(entry?.size) || entry.size < 0 || entry.size > MAX_RELEASE_BYTES) throw releaseIntegrity();
  }
  const treePairs = files.filter(([name]) => RUNTIME_WHITELIST.includes(name.split("/")[0]))
    .map(([name, entry]) => [name, entry.sha256]);
  if (runtimeTreeHash(treePairs) !== manifest.treeHash) throw releaseIntegrity("Release treeHash mismatch");

  let sums;
  try { sums = fs.readFileSync(checksumsPath, "utf8"); }
  catch (error) { throw releaseIntegrity(`Unable to read SHA256SUMS: ${error.message}`); }
  const entries = new Map();
  for (const line of sums.trimEnd().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})  ([^\r\n]+)$/.exec(line);
    if (!match || entries.has(match[2])) throw releaseIntegrity("Invalid SHA256SUMS");
    entries.set(match[2], match[1]);
  }
  if (entries.size !== 2 || entries.get(assetName) !== manifest.asset.sha256 ||
      entries.get("release-manifest.json") !== sha256(fs.readFileSync(manifestPath))) {
    throw releaseIntegrity("SHA256SUMS mismatch");
  }
  return { manifest, manifestPath, checksumsPath };
}

function readReleaseZip(zipPath, manifest) {
  const stat = fs.statSync(zipPath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size !== manifest.asset.size || stat.size > MAX_RELEASE_ZIP_BYTES) throw releaseIntegrity("Release ZIP digest mismatch");
  const zip = fs.readFileSync(zipPath);
  if (zip.length !== manifest.asset.size || sha256(zip) !== manifest.asset.sha256) throw releaseIntegrity("Release ZIP digest mismatch");
  if (zip.length < 22) throw releaseIntegrity();
  const end = zip.length - 22;
  if (zip.readUInt32LE(end) !== 0x06054b50 || zip.readUInt32LE(end + 4) !== 0 || zip.readUInt16LE(end + 20) !== 0) {
    throw releaseIntegrity();
  }
  const count = zip.readUInt16LE(end + 10);
  const central = zip.readUInt32LE(end + 16);
  if (!count || count > MAX_RELEASE_FILES || count !== zip.readUInt16LE(end + 8) ||
      central + zip.readUInt32LE(end + 12) !== end) throw releaseIntegrity();
  const files = new Map();
  const paths = new Map();
  const ranges = [];
  let expanded = 0;
  let cursor = central;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || zip.readUInt32LE(cursor) !== 0x02014b50) throw releaseIntegrity();
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const crc = zip.readUInt32LE(cursor + 16);
    const compressed = zip.readUInt32LE(cursor + 20);
    const size = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const attributes = zip.readUInt32LE(cursor + 38);
    const type = attributes >>> 28;
    const local = zip.readUInt32LE(cursor + 42);
    const next = cursor + 46 + nameLength + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32);
    if (next > end || local + 30 > central || zip.readUInt32LE(local) !== 0x04034b50 ||
        zip.readUInt16LE(cursor + 6) > 20 || zip.readUInt16LE(cursor + 34) !== 0 ||
        (flags & ~0x0800) || (method !== 0 && method !== 8) ||
        (type !== 0 && type !== 8 && type !== 4) || (attributes & 0x400) ||
        (expanded += size) > MAX_RELEASE_BYTES) throw releaseIntegrity();
    const nameBytes = zip.subarray(cursor + 46, cursor + 46 + nameLength);
    cursor = next;
    const name = safeReleaseName(nameBytes);
    const directory = name.endsWith("/");
    const start = local + 30 + nameLength + zip.readUInt16LE(local + 28);
    if ((directory ? (size !== 0 || type === 8) : type === 4 || (attributes & 0x10)) ||
        start + compressed > central || zip.readUInt16LE(local + 4) > 20 ||
        zip.readUInt16LE(local + 6) !== flags || zip.readUInt16LE(local + 8) !== method ||
        zip.readUInt32LE(local + 14) !== crc || zip.readUInt32LE(local + 18) !== compressed ||
        zip.readUInt32LE(local + 22) !== size || zip.readUInt16LE(local + 26) !== nameLength ||
        !nameBytes.equals(zip.subarray(local + 30, local + 30 + nameLength))) throw releaseIntegrity();
    ranges.push([local, start + compressed]);
    const parts = name.replace(/\/$/, "").split("/");
    for (let depth = 1; depth <= parts.length; depth++) {
      const prefix = parts.slice(0, depth).join("/");
      const folded = prefix.normalize("NFC").toLowerCase();
      const leaf = depth === parts.length;
      const kind = !leaf || directory ? "directory" : "file";
      const previous = paths.get(folded);
      if (previous && (previous.prefix !== prefix || previous.kind !== kind || (leaf && previous.entry))) {
        throw releaseIntegrity("Release path collision");
      }
      paths.set(folded, { prefix, kind, entry: leaf || previous?.entry });
    }
    const body = zip.subarray(start, start + compressed);
    let data;
    try { data = method === 0 ? body : zlib.inflateRawSync(body, { maxOutputLength: Math.max(1, size) }); }
    catch (error) { throw releaseIntegrity(`Unable to inflate ${name}: ${error.message}`); }
    if (data.length !== size || crc32(data) !== crc) throw releaseIntegrity(`CRC mismatch: ${name}`);
    if (directory) continue;
    const listed = Object.hasOwn(manifest.files, name) && manifest.files[name];
    if (listed?.size !== size || sha256(data) !== listed.sha256) throw releaseIntegrity(`File digest mismatch: ${name}`);
    files.set(name, data);
  }
  let expectedOffset = 0;
  for (const [start, finish] of ranges.sort(([a], [b]) => a - b)) {
    if (start !== expectedOffset) throw releaseIntegrity("Non-contiguous ZIP entries");
    expectedOffset = finish;
  }
  if (expectedOffset !== central || cursor !== end || files.size !== Object.keys(manifest.files).length) {
    throw releaseIntegrity("Release file inventory mismatch");
  }
  return files;
}

export function extractReleaseZip(zipPath, outDir) {
  const zip = path.resolve(zipPath);
  const output = path.resolve(outDir);
  const { manifest, manifestPath, checksumsPath } = readReleaseBundleMetadata(path.dirname(zip));
  if (manifest.asset.name !== path.basename(zip)) throw releaseIntegrity("Release ZIP name mismatch");
  const files = readReleaseZip(zip, manifest);
  const outputStat = fs.lstatSync(output, { throwIfNoEntry: false });
  if (outputStat?.isSymbolicLink() || (outputStat && !outputStat.isDirectory())) throw releaseIntegrity("Unsafe extraction directory");
  if (outputStat && fs.readdirSync(output).length) throw releaseIntegrity("Extraction directory must be empty");
  fs.mkdirSync(output, { recursive: true });
  for (const [name, data] of files) {
    const parts = name.split("/");
    const destination = path.join(output, ...parts);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, data, { flag: "wx" });
  }
  fs.copyFileSync(manifestPath, path.join(output, "release-manifest.json"));
  fs.copyFileSync(checksumsPath, path.join(output, "SHA256SUMS"));
  return { outDir: output, fileCount: files.size, treeHash: manifest.treeHash, manifest };
}

export function verifyReleaseBundle(dir) {
  const root = path.resolve(dir);
  const { manifest } = readReleaseBundleMetadata(root);
  const zipPath = path.join(root, manifest.asset.name);
  if (fs.existsSync(zipPath)) {
    const files = readReleaseZip(zipPath, manifest);
    return { verified: true, mode: "zip", fileCount: files.size, treeHash: manifest.treeHash, manifest };
  }
  const actual = new Map();
  function visit(current) {
    for (const entry of fs.readdirSync(path.join(root, current), { withFileTypes: true })) {
      const relative = current ? path.join(current, entry.name) : entry.name;
      const full = path.join(root, relative);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw releaseIntegrity(`Symbolic link in extracted release: ${relative}`);
      if (stat.isDirectory()) visit(relative);
      else if (stat.isFile()) actual.set(relative.split(path.sep).join("/"), full);
      else throw releaseIntegrity(`Unsupported extracted entry: ${relative}`);
    }
  }
  visit("");
  actual.delete("release-manifest.json");
  actual.delete("SHA256SUMS");
  const expected = new Set(Object.keys(manifest.files));
  if (actual.size !== expected.size || [...actual.keys()].some(name => !expected.has(name))) {
    throw releaseIntegrity("Extracted release inventory mismatch");
  }
  for (const [name, file] of actual) {
    const data = fs.readFileSync(file);
    if (data.length !== manifest.files[name].size || sha256(data) !== manifest.files[name].sha256) {
      throw releaseIntegrity(`Extracted file digest mismatch: ${name}`);
    }
  }
  return { verified: true, mode: "extracted", fileCount: actual.size, treeHash: manifest.treeHash, manifest };
}

function parseArgs(argv) {
  const opts = {
    sourceDir: repo,
    outDir: path.join(repo, ".agent-tower", "tmp", "release"),
    tag: "",
    extract: "",
    verify: "",
    outDirSet: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out-dir") {
      if (!argv[i + 1]) throw new Error("--out-dir requires a directory");
      opts.outDir = path.resolve(argv[++i]);
      opts.outDirSet = true;
    } else if (arg.startsWith("--out-dir=")) {
      const val = arg.slice("--out-dir=".length);
      if (!val) throw new Error("--out-dir requires a directory");
      opts.outDir = path.resolve(val);
      opts.outDirSet = true;
    } else if (arg === "--source") {
      if (!argv[i + 1]) throw new Error("--source requires a directory");
      opts.sourceDir = path.resolve(argv[++i]);
    } else if (arg.startsWith("--source=")) {
      const val = arg.slice("--source=".length);
      if (!val) throw new Error("--source requires a directory");
      opts.sourceDir = path.resolve(val);
    } else if (arg === "--tag") {
      if (!argv[i + 1]) throw new Error("--tag requires a value");
      opts.tag = argv[++i];
    } else if (arg.startsWith("--tag=")) {
      opts.tag = arg.slice("--tag=".length);
    } else if (arg === "--extract") {
      if (!argv[i + 1]) throw new Error("--extract requires a ZIP file");
      opts.extract = path.resolve(argv[++i]);
    } else if (arg.startsWith("--extract=")) {
      if (!arg.slice(10)) throw new Error("--extract requires a ZIP file");
      opts.extract = path.resolve(arg.slice(10));
    } else if (arg === "--verify") {
      if (!argv[i + 1]) throw new Error("--verify requires a directory");
      opts.verify = path.resolve(argv[++i]);
    } else if (arg.startsWith("--verify=")) {
      if (!arg.slice(9)) throw new Error("--verify requires a directory");
      opts.verify = path.resolve(arg.slice(9));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (opts.extract && opts.verify) throw new Error("--extract and --verify are mutually exclusive");
  if (opts.extract && !opts.outDirSet) throw new Error("--extract requires --out-dir");
  return opts;
}

function realOrResolved(file) {
  try { return fs.realpathSync.native(file); } catch { return path.resolve(file); }
}
const invokedPath = process.argv[1] ? realOrResolved(process.argv[1]) : "";
const modulePath = realOrResolved(fileURLToPath(import.meta.url));
const isMain = invokedPath && (process.platform === "win32"
  ? invokedPath.toLowerCase() === modulePath.toLowerCase() : invokedPath === modulePath);
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = opts.verify ? verifyReleaseBundle(opts.verify)
      : opts.extract ? extractReleaseZip(opts.extract, opts.outDir) : buildReleaseBundle(opts);
    console.log(JSON.stringify({
      version: result.version || result.manifest?.version,
      tag: result.tag || result.manifest?.tag,
      commit: result.commit,
      outDir: result.outDir,
      zipPath: result.zipPath,
      manifestPath: result.manifestPath,
      checksumsPath: result.checksumsPath,
      fileCount: result.fileCount,
      treeHash: result.manifest?.treeHash,
      asset: result.manifest?.asset,
      verified: result.verified,
      mode: result.mode,
    }));
  } catch (error) {
    console.error(error?.message || error);
    process.exitCode = 1;
  }
}
