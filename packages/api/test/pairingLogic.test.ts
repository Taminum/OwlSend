import test from "node:test";
import assert from "node:assert/strict";
import {
  generateClaimSecret,
  generatePairingCode,
  hashClaimSecret,
  verifyClaimSecret,
} from "../src/pairingLogic.ts";
import { timingSafeEqualString } from "../src/security.ts";

test("pairing codes are 6 digits", () => {
  for (let i = 0; i < 200; i++) {
    assert.match(generatePairingCode(), /^\d{6}$/);
  }
});

test("claim secrets are high-entropy and unique", () => {
  const secrets = new Set<string>();
  for (let i = 0; i < 100; i++) {
    const secret = generateClaimSecret();
    assert.ok(secret.length >= 40, `secret too short: ${secret.length}`);
    secrets.add(secret);
  }
  assert.equal(secrets.size, 100);
});

test("claim secret verification accepts only the matching secret", () => {
  const secret = generateClaimSecret();
  const hash = hashClaimSecret(secret);
  assert.equal(verifyClaimSecret(secret, hash), true);
  assert.equal(verifyClaimSecret(`${secret}x`, hash), false);
  assert.equal(verifyClaimSecret("", hash), false);
  assert.equal(verifyClaimSecret(undefined, hash), false);
  assert.equal(verifyClaimSecret(secret, null), false);
  assert.equal(verifyClaimSecret(secret, ""), false);
  assert.equal(verifyClaimSecret(["array"], hash), false);
  assert.equal(verifyClaimSecret("x".repeat(300), hash), false);
});

test("constant-time helper compares strings safely", () => {
  assert.equal(timingSafeEqualString("secret-value", "secret-value"), true);
  assert.equal(timingSafeEqualString("secret-value", "secret-valuE"), false);
  assert.equal(timingSafeEqualString("short", "much-longer-value"), false);
  assert.equal(timingSafeEqualString(undefined, "secret"), false);
  assert.equal(timingSafeEqualString(["secret"], "secret"), false);
  assert.equal(timingSafeEqualString("", ""), false);
});
