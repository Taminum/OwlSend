import test from "node:test";
import assert from "node:assert/strict";
import { NATIVE_APP_ORIGINS, resolveCorsOrigins } from "../src/cors.ts";

test("Tauri bundled origins are always allowed alongside the web origin", () => {
  const origins = resolveCorsOrigins("http://localhost:5173");
  assert.ok(origins.includes("http://localhost:5173"));
  assert.ok(origins.includes("http://tauri.localhost"));
  assert.ok(origins.includes("https://tauri.localhost"));
});

test("WEB_ORIGIN accepts a comma-separated list and trims entries", () => {
  const origins = resolveCorsOrigins(" http://a.example , https://b.example/ , ");
  assert.ok(origins.includes("http://a.example"));
  assert.ok(origins.includes("https://b.example/"));
  assert.equal(origins.includes(""), false);
});

test("duplicate origins are collapsed", () => {
  const origins = resolveCorsOrigins("http://tauri.localhost,http://tauri.localhost");
  assert.equal(origins.filter((o) => o === "http://tauri.localhost").length, 1);
  assert.equal(origins.length, NATIVE_APP_ORIGINS.length);
});
