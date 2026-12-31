import crypto from "node:crypto";
import { timingSafeEqualString } from "./security";

// 6-digit code generated with a CSPRNG (UX keeps the short code entered on the
// approving device; brute force is stopped by rate limits + the claim secret).
export function generatePairingCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

// Secret handed only to the requesting device at /pairing/request. Polling
// /pairing/:code/status requires it, so knowing/guessing the 6-digit code alone
// is not enough to claim the session.
export function generateClaimSecret(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashClaimSecret(secret: string): string {
  return crypto.createHash("sha256").update(secret, "utf8").digest("hex");
}

export function verifyClaimSecret(
  secret: unknown,
  expectedHash: string | null | undefined,
): boolean {
  if (
    typeof secret !== "string" ||
    secret.length === 0 ||
    secret.length > 256 ||
    !expectedHash
  ) {
    return false;
  }
  return timingSafeEqualString(hashClaimSecret(secret), expectedHash);
}
