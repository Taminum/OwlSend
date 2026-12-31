import test from "node:test";
import assert from "node:assert/strict";
import { ipMatchesCidr, normalizeIp, resolveClientIp } from "../src/ip.ts";

test("normalizes IPv4-mapped IPv6 and zone ids", () => {
  assert.equal(normalizeIp("::ffff:203.0.113.5"), "203.0.113.5");
  assert.equal(normalizeIp("fe80::1%eth0"), "fe80::1");
  assert.equal(normalizeIp(undefined), "unknown");
});

test("matches IPv4 and IPv6 CIDRs", () => {
  assert.ok(ipMatchesCidr("10.1.2.3", "10.0.0.0/8"));
  assert.ok(ipMatchesCidr("172.18.0.5", "172.16.0.0/12"));
  assert.ok(!ipMatchesCidr("172.32.0.5", "172.16.0.0/12"));
  assert.ok(ipMatchesCidr("127.0.0.1", "127.0.0.1"));
  assert.ok(ipMatchesCidr("::1", "::1/128"));
  assert.ok(ipMatchesCidr("2001:db8::5", "2001:db8::/32"));
  assert.ok(!ipMatchesCidr("2001:db9::5", "2001:db8::/32"));
});

test("ignores X-Forwarded-For from untrusted peers", () => {
  assert.equal(
    resolveClientIp("203.0.113.9", "1.2.3.4", ["10.0.0.0/8"]),
    "203.0.113.9",
  );
  assert.equal(resolveClientIp("203.0.113.9", "1.2.3.4", []), "203.0.113.9");
});

test("trusts the rightmost untrusted hop behind a trusted proxy", () => {
  assert.equal(
    resolveClientIp("172.18.0.2", "198.51.100.7, 203.0.113.5", ["172.16.0.0/12"]),
    "203.0.113.5",
  );
  // A spoofed leftmost entry cannot win: the trusted proxy appended the real IP.
  assert.equal(
    resolveClientIp("172.18.0.2", "1.1.1.1, 198.51.100.7, 10.0.0.3", [
      "172.16.0.0/12",
      "10.0.0.0/8",
    ]),
    "198.51.100.7",
  );
});

test("returns the direct peer when there is no X-Forwarded-For", () => {
  assert.equal(resolveClientIp("172.18.0.2", undefined, ["172.16.0.0/12"]), "172.18.0.2");
});
