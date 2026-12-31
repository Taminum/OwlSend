import crypto from "node:crypto";
import bcrypt from "bcryptjs";

const SALT_ROUNDS = 10;

// A real bcrypt hash to compare against when no account exists, so login timing
// doesn't reveal whether an email is registered.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), SALT_ROUNDS);

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function verifyPasswordOrDummy(
  password: string,
  hash: string | null | undefined,
): Promise<boolean> {
  return bcrypt.compare(password, hash ?? DUMMY_PASSWORD_HASH);
}
