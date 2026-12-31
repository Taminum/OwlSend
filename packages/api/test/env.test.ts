import test from "node:test";
import assert from "node:assert/strict";
import { validateProductionSecrets } from "../src/env.ts";

const STRONG = "a".repeat(32);
const STRONG_OTHER = "b".repeat(32);

test("production rejects default/short secrets", () => {
  assert.throws(
    () =>
      validateProductionSecrets({
        NODE_ENV: "production",
        JWT_SECRET: "dev-insecure-secret-change-me",
        INTERNAL_API_SECRET: STRONG_OTHER,
      }),
    /JWT_SECRET/,
  );
  assert.throws(
    () =>
      validateProductionSecrets({
        NODE_ENV: "production",
        JWT_SECRET: "short",
        INTERNAL_API_SECRET: STRONG_OTHER,
      }),
    /at least 32/,
  );
  assert.throws(
    () =>
      validateProductionSecrets({
        NODE_ENV: "production",
        JWT_SECRET: STRONG,
        INTERNAL_API_SECRET: "dev-internal-secret",
      }),
    /INTERNAL_API_SECRET/,
  );
  assert.throws(
    () =>
      validateProductionSecrets({
        NODE_ENV: "production",
        JWT_SECRET: STRONG,
        INTERNAL_API_SECRET: "short",
      }),
    /at least 32/,
  );
});

test("production accepts strong secrets", () => {
  assert.doesNotThrow(() =>
    validateProductionSecrets({
      NODE_ENV: "production",
      JWT_SECRET: STRONG,
      INTERNAL_API_SECRET: STRONG_OTHER,
    }),
  );
});

test("development allows defaults", () => {
  assert.doesNotThrow(() =>
    validateProductionSecrets({
      NODE_ENV: "development",
      JWT_SECRET: "dev-insecure-secret-change-me",
      INTERNAL_API_SECRET: "dev-internal-secret",
    }),
  );
});
