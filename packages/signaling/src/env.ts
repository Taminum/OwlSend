import { randomBytes } from "node:crypto";
import { config } from "dotenv";

// Load .env for local dev. Real environment variables still take precedence.
config();

const MIN_SECRET_LENGTH = 32;
const KNOWN_DEFAULT_JWT_SECRETS = new Set([
  "dev-insecure-secret-change-me",
  "change-me",
  "changeme",
  "secret",
  "dev-secret",
]);
const KNOWN_DEFAULT_INTERNAL_SECRETS = new Set([
  "dev-internal-secret",
  "dev-insecure-secret-change-me",
  "change-me",
  "changeme",
  "secret",
  "dev-secret",
]);

const DEV_ALLOWED_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
];

function parseList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export interface SecretResolution {
  jwtSecret: string;
  internalSecret: string;
  warnings: string[];
}

// Production must be configured with strong, explicit secrets. Local dev keeps
// working out of the box by generating ephemeral secrets per process (warned
// loudly) instead of shipping a known default that anyone can sign tokens with.
export function resolveSecrets(
  nodeEnv: string,
  rawJwtSecret: string | undefined,
  rawInternalSecret: string | undefined,
  generate: () => string = () => randomBytes(32).toString("hex"),
): SecretResolution {
  const isProduction = nodeEnv === "production";
  if (isProduction) {
    if (!rawJwtSecret) {
      throw new Error("JWT_SECRET must be set in production");
    }
    if (KNOWN_DEFAULT_JWT_SECRETS.has(rawJwtSecret)) {
      throw new Error("JWT_SECRET must not be a default/known value in production");
    }
    if (rawJwtSecret.length < MIN_SECRET_LENGTH) {
      throw new Error(`JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters in production`);
    }
    if (!rawInternalSecret) {
      throw new Error("INTERNAL_SECRET must be set in production");
    }
    if (KNOWN_DEFAULT_INTERNAL_SECRETS.has(rawInternalSecret)) {
      throw new Error("INTERNAL_SECRET must not be a default/known value in production");
    }
    if (rawInternalSecret.length < MIN_SECRET_LENGTH) {
      throw new Error(`INTERNAL_SECRET must be at least ${MIN_SECRET_LENGTH} characters in production`);
    }
    return { jwtSecret: rawJwtSecret, internalSecret: rawInternalSecret, warnings: [] };
  }

  const warnings: string[] = [];
  let jwtSecret = rawJwtSecret ?? "";
  if (!jwtSecret) {
    jwtSecret = generate();
    warnings.push(
      "JWT_SECRET is not set; generated an ephemeral secret for this process. " +
        "Set the same JWT_SECRET on the API and signaling to use accounts/contacts in dev.",
    );
  }
  let internalSecret = rawInternalSecret ?? "";
  if (!internalSecret) {
    internalSecret = generate();
    warnings.push(
      "INTERNAL_SECRET is not set; generated an ephemeral secret for this process. " +
        "Set the same INTERNAL_SECRET on the API and signaling to use accounts/contacts in dev.",
    );
  }
  return { jwtSecret, internalSecret, warnings };
}

const nodeEnv = process.env.NODE_ENV ?? "development";
const secrets = resolveSecrets(nodeEnv, process.env.JWT_SECRET, process.env.INTERNAL_SECRET);
for (const warning of secrets.warnings) {
  console.warn(`[signaling] ${warning}`);
}

const allowedOrigins =
  process.env.ALLOWED_ORIGINS !== undefined
    ? parseList(process.env.ALLOWED_ORIGINS)
    : nodeEnv === "production"
      ? []
      : DEV_ALLOWED_ORIGINS;

if (nodeEnv === "production" && allowedOrigins.length === 0) {
  console.warn(
    "[signaling] ALLOWED_ORIGINS is empty in production; browser WebSocket connections will be rejected",
  );
}

export const env = {
  NODE_ENV: nodeEnv,
  PORT: positiveNumber(process.env.PORT, 8080),
  // Must match the API's JWT_SECRET so tokens it issues verify here.
  JWT_SECRET: secrets.jwtSecret,
  // Must match the API's INTERNAL_API_SECRET for internal authz calls.
  INTERNAL_SECRET: secrets.internalSecret,
  API_INTERNAL_URL: process.env.API_INTERNAL_URL ?? "http://localhost:8081",
  // Browser origins allowed to open the WebSocket. Non-browser clients (no
  // Origin header, e.g. the native app) are still accepted.
  ALLOWED_ORIGINS: allowedOrigins,
  // Reverse proxies whose X-Forwarded-For header we trust (IPs or CIDRs).
  TRUSTED_PROXIES: parseList(process.env.TRUSTED_PROXIES),
  MAX_ROOMS: positiveNumber(process.env.MAX_ROOMS, 1000),
  MAX_SOCKETS: positiveNumber(process.env.MAX_SOCKETS, 5000),
  MAX_SOCKETS_PER_IP: positiveNumber(process.env.MAX_SOCKETS_PER_IP, 30),
  // Maximum lifetime of an authenticated presence socket before the client must
  // reconnect with a fresh ws-token.
  PRESENCE_TTL_MS: positiveNumber(process.env.PRESENCE_TTL_MS, 30 * 60_000),
  // How often authenticated sockets are re-checked against the API (revoked
  // devices / deleted users) and expired presence sessions are closed.
  PRESENCE_CHECK_INTERVAL_MS: positiveNumber(process.env.PRESENCE_CHECK_INTERVAL_MS, 60_000),
};
