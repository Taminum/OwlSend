#!/usr/bin/env node
// Fills docs/releases/TEMPLATE.md for a release tag. Used by the release job
// of .github/workflows/desktop-tauri.yml.
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const options = {};
for (let i = 0; i < args.length; i++) {
  const key = args[i];
  if (!key.startsWith("--")) {
    console.error(`Unexpected argument: ${key}`);
    process.exit(2);
  }
  options[key.slice(2)] = args[++i] ?? "";
}

const required = ["template", "version", "checksums", "out"];
for (const key of required) {
  if (!options[key]) {
    console.error(`Missing required --${key}`);
    process.exit(2);
  }
}

const tag = options.tag || `v${options.version}`;
const date = options.date || new Date().toISOString().slice(0, 10);
const template = readFileSync(options.template, "utf8");
const checksums = readFileSync(options.checksums, "utf8").trim();

const notes = template
  .replaceAll("{{VERSION}}", options.version)
  .replaceAll("{{TAG}}", tag)
  .replaceAll("{{DATE}}", date)
  .replaceAll("{{SHA256SUMS}}", checksums);

writeFileSync(options.out, notes);
console.log(`release notes written to ${options.out}`);
