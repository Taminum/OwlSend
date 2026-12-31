import test from "node:test";
import assert from "node:assert/strict";
import {
  checkRateLimit,
  resetAllRateLimits,
  resetRateLimit,
} from "../src/rateLimit.ts";

test("allows up to the limit and reports retry-after", () => {
  resetAllRateLimits();
  const start = 1_000_000;
  assert.equal(checkRateLimit("k", 2, 10_000, start).allowed, true);
  assert.equal(checkRateLimit("k", 2, 10_000, start + 1).allowed, true);
  const blocked = checkRateLimit("k", 2, 10_000, start + 2);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 10);
});

test("window resets and explicit reset clears a bucket", () => {
  resetAllRateLimits();
  assert.equal(checkRateLimit("k", 1, 1000, 5000).allowed, true);
  assert.equal(checkRateLimit("k", 1, 1000, 5500).allowed, false);
  assert.equal(checkRateLimit("k", 1, 1000, 6000).allowed, true);
  resetRateLimit("k");
  assert.equal(checkRateLimit("k", 1, 1000, 6001).allowed, true);
});

test("buckets are isolated by key", () => {
  resetAllRateLimits();
  assert.equal(checkRateLimit("ip:a", 1, 1000, 100).allowed, true);
  assert.equal(checkRateLimit("ip:b", 1, 1000, 100).allowed, true);
  assert.equal(checkRateLimit("ip:a", 1, 1000, 100).allowed, false);
});
