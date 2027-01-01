#!/usr/bin/env node
// Builds all Windows distributables for the Tauri client into dist/:
//   OwlSend_<version>_x64-setup.exe          online WebView2 bootstrapper
//   OwlSend_<version>_x64-setup-offline.exe  embedded WebView2 offline installer
//   OwlSend_<version>_x64-portable.zip       no-install executable
//   SHA256SUMS.txt                           sha256sum-compatible checksums
//
// Usage (from the repo root or packages/desktop-tauri):
//   pnpm --filter @owlsend/desktop-tauri build:installers
// Flags: --skip-web, --skip-online, --skip-offline, --skip-portable
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = resolve(pkgDir, "..", "..");
const srcTauriDir = join(pkgDir, "src-tauri");
const distDir = join(pkgDir, "dist");

const flags = new Set(process.argv.slice(2));
const skipWeb = flags.has("--skip-web");
const skipOnline = flags.has("--skip-online");
const skipOffline = flags.has("--skip-offline");
const skipPortable = flags.has("--skip-portable");

function fail(message) {
  console.error(`\nbuild-installers: ${message}`);
  process.exit(1);
}

function run(command, options = {}) {
  console.log(`\n> ${command}`);
  const result = spawnSync(command, {
    cwd: pkgDir,
    stdio: "inherit",
    shell: true,
    env: process.env,
    ...options,
  });
  if (result.error) fail(`${command}: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} exited with code ${result.status}`);
}

const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const conf = JSON.parse(readFileSync(join(srcTauriDir, "tauri.conf.json"), "utf8"));
const cargo = readFileSync(join(srcTauriDir, "Cargo.toml"), "utf8");
const cargoName = cargo.match(/^\[package\][\s\S]*?^name\s*=\s*"([^"]+)"/m)?.[1];
const cargoVersion = cargo.match(/^\[package\][\s\S]*?^version\s*=\s*"([^"]+)"/m)?.[1];
const cargoBin = cargo.match(/^\[\[bin\]\][\s\S]*?^name\s*=\s*"([^"]+)"/m)?.[1] ?? cargoName;

if (!/^\d+\.\d+\.\d+$/.test(conf.version ?? "")) {
  fail(`tauri.conf.json version must be X.Y.Z, got ${JSON.stringify(conf.version)}`);
}
if (pkg.version !== conf.version || cargoVersion !== conf.version) {
  fail(
    `version mismatch: package.json=${pkg.version}, tauri.conf.json=${conf.version}, Cargo.toml=${cargoVersion}`,
  );
}

const product = conf.productName;
const version = conf.version;
const targetDir = process.env.CARGO_TARGET_DIR
  ? resolve(pkgDir, process.env.CARGO_TARGET_DIR)
  : join(srcTauriDir, "target");
const bundleDir = join(targetDir, "release", "bundle", "nsis");
const releaseDir = join(targetDir, "release");

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuffer = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const compressed = deflateRawSync(data, { level: 9 });

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 file names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuffer, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuffer);

    offset += local.length + nameBuffer.length + compressed.length;
  }

  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

function findSetupInstaller() {
  if (!existsSync(bundleDir)) fail(`NSIS output directory not found: ${bundleDir}`);
  const files = readdirSync(bundleDir).filter((name) => /-setup\.exe$/i.test(name));
  if (files.length !== 1) {
    fail(`expected one *-setup.exe in ${bundleDir}, found: ${files.join(", ") || "none"}`);
  }
  return join(bundleDir, files[0]);
}

function releaseBinary() {
  const binaryName = `${conf.mainBinaryName ?? cargoBin}.exe`;
  return [join(releaseDir, binaryName), join(releaseDir, `${cargoBin}.exe`)].find((candidate) =>
    existsSync(candidate),
  );
}

function buildVariant(extraArgs, reuseBinary = false) {
  rmSync(bundleDir, { recursive: true, force: true });
  const command = reuseBinary && releaseBinary() ? "bundle" : "build";
  run(`pnpm exec tauri ${command} --bundles nsis --ci ${extraArgs}`.trim());
  return findSetupInstaller();
}

if (!skipWeb) {
  run("pnpm --filter @owlsend/web build");
}
if (!existsSync(join(repoDir, "packages", "web", "dist", "index.html"))) {
  fail("packages/web/dist/index.html is missing; build @owlsend/web first (or drop --skip-web)");
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

const artifacts = [];
let onlineName = `${product}_${version}_x64-setup.exe`;

if (!skipOnline) {
  console.log("\n=== Building online installer (WebView2 downloadBootstrapper) ===");
  const built = buildVariant("");
  onlineName = built.split(/[\\/]/).pop();
  const destination = join(distDir, onlineName);
  copyFileSync(built, destination);
  artifacts.push(destination);
}

if (!skipOffline) {
  console.log("\n=== Building offline installer (embedded WebView2 offline installer) ===");
  const built = buildVariant("--config src-tauri/tauri.offline.conf.json", true);
  const offlineName = /-setup\.exe$/i.test(onlineName)
    ? onlineName.replace(/-setup\.exe$/i, "-setup-offline.exe")
    : `${product}_${version}_x64-setup-offline.exe`;
  const destination = join(distDir, offlineName);
  copyFileSync(built, destination);
  artifacts.push(destination);
}

if (!skipPortable) {
  console.log("\n=== Building portable zip ===");
  const binaryName = `${conf.mainBinaryName ?? cargoBin}.exe`;
  const binary = releaseBinary();
  if (!binary) {
    fail(`release binary not found in ${relative(pkgDir, releaseDir)}; build the online installer first`);
  }
  const portableReadme = [
    "OwlSend portable (no installer)",
    "================================",
    "",
    `Run ${binaryName}. No installation or administrator rights are required.`,
    "",
    "Requirements",
    "- Windows 10 1809+ or Windows 11 (x64).",
    "- Microsoft Edge WebView2 Runtime (Evergreen). It ships with Windows 11 and",
    "  recent Windows 10; if it is missing, install it from Microsoft or use the",
    "  online/offline installer instead.",
    "",
    "Notes",
    "- This build is not code-signed; Windows SmartScreen may warn about an",
    "  unknown publisher. Verify the SHA-256 against SHA256SUMS.txt from the",
    "  release page.",
    "- Settings and the WebView2 cache are stored in %APPDATA%\\com.owlsend.desktop",
    "  and %LOCALAPPDATA%\\com.owlsend.desktop. Delete those folders to remove",
    "  all app data.",
    "",
  ].join("\r\n");
  const zip = makeZip([
    { name: binaryName, data: readFileSync(binary) },
    { name: "README.txt", data: Buffer.from(portableReadme, "utf8") },
  ]);
  const destination = join(distDir, `${product}_${version}_x64-portable.zip`);
  writeFileSync(destination, zip);
  artifacts.push(destination);
}

const checksumFiles = readdirSync(distDir)
  .filter((name) => name !== "SHA256SUMS.txt")
  .sort();
const sums = checksumFiles.map((name) => `${sha256(join(distDir, name))}  ${name}`);
writeFileSync(join(distDir, "SHA256SUMS.txt"), `${sums.join("\n")}\n`);

console.log("\n=== Artifacts ===");
for (const name of checksumFiles) {
  const size = statSync(join(distDir, name)).size;
  console.log(`${name}  ${(size / (1024 * 1024)).toFixed(2)} MiB  sha256=${sha256(join(distDir, name))}`);
}
console.log(`SHA256SUMS.txt written to ${relative(repoDir, join(distDir, "SHA256SUMS.txt"))}`);
