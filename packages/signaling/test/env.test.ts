import test from "node:test";
import assert from "node:assert/strict";
import { resolveSecrets } from "../src/env.ts";

const STRONG = "a".repeat(32);
const STRONG_OTHER = "b".repeat(32);

test("production rejects missing secrets", () => {
  assert.throws(() => resolveSecrets("production", undefined, STRONG_OTHER), /JWT_SECRET must be set/);
  assert.throws(() => resolveSecrets("production", STRONG, undefined), /INTERNAL_SECRET must be set/);
});

test("production rejects known default secrets", () => {
  assert.throws(
    () => resolveSecrets("production", "dev-insecure-secret-change-me", STRONG_OTHER),
    /must not be a default/,
  );
  assert.throws(
    () => resolveSecrets("production", STRONG, "dev-internal-secret"),
    /must not be a default/,
  );
});

test("production rejects short secrets", () => {
  assert.throws(() => resolveSecrets("production", "short-secret", STRONG_OTHER), /at least 32/);
  assert.throws(() => resolveSecrets("production", STRONG, "short-internal"), /at least 32/);
});

test("production accepts strong explicit secrets", () => {
  const result = resolveSecrets("production", STRONG, STRONG_OTHER);
  assert.equal(result.jwtSecret, STRONG);
  assert.equal(result.internalSecret, STRONG_OTHER);
  assert.deepEqual(result.warnings, []);
});

test("dev generates distinct ephemeral secrets with warnings", () => {
  let n = 0;
  const result = resolveSecrets("development", undefined, undefined, () => `ephemeral-${++n}`);
  assert.equal(result.jwtSecret, "ephemeral-1");
  assert.equal(result.internalSecret, "ephemeral-2");
  assert.notEqual(result.jwtSecret, result.internalSecret);
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /JWT_SECRET is not set/);
});

test("dev uses explicit values when provided", () => {
  const result = resolveSecrets("development", "my-jwt", "my-internal");
  assert.equal(result.jwtSecret, "my-jwt");
  assert.equal(result.internalSecret, "my-internal");
  assert.equal(result.warnings.length, 0);
});
