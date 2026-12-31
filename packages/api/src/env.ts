import { config } from "dotenv";
import { z } from "zod";

// Load .env before reading process.env. dotenv never overrides variables that
// are already set, so real environment config still wins in production.
config();

const schema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().default(8081),
  // Local dev default matches docker-compose.yml. Override in production.
  DATABASE_URL: z
    .string()
    .default("postgresql://owlsend:owlsend@localhost:5432/owlsend?schema=public"),
  JWT_SECRET: z.string().default("dev-insecure-secret-change-me"),
  // Web app origin, for CORS with credentials (cookies).
  WEB_ORIGIN: z.string().default("http://localhost:5173"),
  // Set true when serving over HTTPS so the auth cookie gets the Secure flag.
  COOKIE_SECURE: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  // Shared secret the signaling server presents to call internal endpoints
  // (e.g. mutual-contact authorization). Must match signaling's INTERNAL_SECRET.
  INTERNAL_API_SECRET: z.string().default("dev-internal-secret"),
  // Reverse proxies whose X-Forwarded-For header is trusted (IPs or CIDRs).
  // Empty means the direct socket address is used as-is.
  TRUSTED_PROXIES: z
    .string()
    .default("")
    .transform((value) =>
      value
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  // STUN server handed to clients by /turn-credentials.
  STUN_URL: z.string().default("stun:stun.l.google.com:19302"),
  // TURN relay, served through /turn-credentials. TURN_SECRET must equal
  // coturn's static-auth-secret; leaving either unset simply means no relay.
  TURN_SECRET: z.string().optional(),
  TURN_URLS: z.string().optional(),
  // Lifetime of a minted TURN credential. Short enough that a leaked one goes
  // stale quickly, long enough to cover a transfer that starts near expiry.
  TURN_TTL: z.coerce.number().default(15 * 60),
});

export type AppEnv = z.infer<typeof schema>;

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

export function validateProductionSecrets(config: {
  NODE_ENV: string;
  JWT_SECRET: string;
  INTERNAL_API_SECRET: string;
}): void {
  if (config.NODE_ENV !== "production") return;
  if (KNOWN_DEFAULT_JWT_SECRETS.has(config.JWT_SECRET)) {
    throw new Error("JWT_SECRET must be set to a strong value in production");
  }
  if (config.JWT_SECRET.length < MIN_SECRET_LENGTH) {
    throw new Error(`JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters in production`);
  }
  if (KNOWN_DEFAULT_INTERNAL_SECRETS.has(config.INTERNAL_API_SECRET)) {
    throw new Error("INTERNAL_API_SECRET must be set to a strong value in production");
  }
  if (config.INTERNAL_API_SECRET.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `INTERNAL_API_SECRET must be at least ${MIN_SECRET_LENGTH} characters in production`,
    );
  }
}

export const env = schema.parse(process.env);
validateProductionSecrets(env);
