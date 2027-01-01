#!/usr/bin/env node
// Verifies that the Tauri package version is the same in package.json,
// src-tauri/tauri.conf.json and src-tauri/Cargo.toml, and (with --tag) that a
// release tag matches it. Run by CI before building installers.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => readFileSync(join(pkgDir, file), "utf8");

const args = process.argv.slice(2);
let tag = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--tag") tag = args[++i] ?? "";
  else if (args[i].startsWith("--tag=")) tag = args[i].slice("--tag=".length);
  else {
    console.error(`Unknown argument: ${args[i]}`);
    process.exit(2);
  }
}

const pkg = JSON.parse(read("package.json"));
const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
const cargo = read("src-tauri/Cargo.toml");
const cargoPackage = cargo
  .split(/\r?\n/)
  .reduce(
    (acc, line) => {
      if (/^\[/.test(line)) acc.inPackage = line.trim() === "[package]";
      else if (acc.inPackage) acc.lines.push(line);
      return acc;
    },
    { inPackage: false, lines: [] },
  )
  .lines.join("\n");
const cargoVersion = cargoPackage.match(/^version\s*=\s*"([^"]+)"/m)?.[1];

const versions = {
  "package.json": pkg.version,
  "src-tauri/tauri.conf.json": conf.version,
  "src-tauri/Cargo.toml": cargoVersion,
};
const unique = new Set(Object.values(versions));
const problems = [];

if (unique.size !== 1) {
  problems.push(
    `version mismatch: ${Object.entries(versions)
      .map(([file, value]) => `${file}=${value ?? "<missing>"}`)
      .join(", ")}`,
  );
}

const version = conf.version;
if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
  problems.push(`tauri.conf.json version must be X.Y.Z, got ${JSON.stringify(version)}`);
}

if (tag !== null) {
  const expected = `v${version}`;
  if (tag !== expected) {
    problems.push(
      `release tag ${JSON.stringify(tag)} does not match v${version}: bump package.json, ` +
        "src-tauri/tauri.conf.json and src-tauri/Cargo.toml together before tagging",
    );
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`version check failed: ${problem}`);
  process.exit(1);
}

console.log(`version check passed: ${version}${tag ? ` (tag ${tag})` : ""}`);
