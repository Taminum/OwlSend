import crypto from "node:crypto";

// Constant-time string comparison. Both sides are hashed first so the compare
// time doesn't depend on the provided value's length, and timingSafeEqual never
// throws on mismatched buffer sizes.
export function timingSafeEqualString(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string" || provided.length === 0 || !expected) return false;
  const actual = crypto.createHash("sha256").update(provided, "utf8").digest();
  const target = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(actual, target);
}
