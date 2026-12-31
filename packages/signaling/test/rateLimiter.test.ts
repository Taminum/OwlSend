import test from "node:test";
import assert from "node:assert/strict";
import { allow, resetRateLimits } from "../src/rateLimiter.ts";

test("allows up to the limit within a window and rejects afterwards", () => {
  resetRateLimits();
  const start = 1_000_000;
  for (let i = 0; i < 3; i++) {
    assert.equal(allow("k", 3, 1000, start + i), true, `call ${i}`);
  }
  assert.equal(allow("k", 3, 1000, start + 3), false);
});

test("resets once the window elapses", () => {
  resetRateLimits();
  assert.equal(allow("k", 1, 1000, 5000), true);
  assert.equal(allow("k", 1, 1000, 5500), false);
  assert.equal(allow("k", 1, 1000, 6000), true);
});

test("keys are isolated", () => {
  resetRateLimits();
  assert.equal(allow("a", 1, 1000, 100), true);
  assert.equal(allow("b", 1, 1000, 100), true);
  assert.equal(allow("a", 1, 1000, 100), false);
});
