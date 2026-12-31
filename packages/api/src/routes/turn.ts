import crypto from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { env } from "../env";
import { prisma } from "../db";
import { rateLimited } from "../rateLimit";

// ICE configuration is served at runtime rather than baked into the web bundle,
// because the TURN relay needs a *credential*. A static username/password
// compiled into public JavaScript is readable by anyone who opens devtools,
// which turns a self-hosted relay into free bandwidth for strangers.
//
// coturn's shared-secret scheme (run with --use-auth-secret) avoids that: the
// server never stores per-user credentials, it derives them. The username is an
// expiry timestamp and the password is an HMAC of that username under a secret
// only coturn and this API know. Leaked credentials stop working on their own.

const WINDOW_MS = 60_000;
const ANON_LIMIT_PER_IP = 30;
const IP_LIMIT = 120;
const USER_LIMIT = 60;

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export function mintTurnCredential(secret: string, ttlSeconds: number): {
  username: string;
  credential: string;
} {
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  // coturn parses everything left of the ':' as the expiry; the suffix is a
  // free-form label it does not interpret.
  const username = `${expiry}:owlsend`;
  const credential = crypto.createHmac("sha1", secret).update(username).digest("base64");
  return { username, credential };
}

// The endpoint is deliberately unauthenticated (code-based transfers have no
// account), but when a valid session is present we can rate-limit it per
// account instead of only by IP.
async function optionalSessionUserId(request: FastifyRequest): Promise<string | undefined> {
  try {
    await request.jwtVerify();
    const { sub, did } = request.user;
    if (typeof sub !== "string" || sub.length === 0) return undefined;
    if (did) {
      const device = await prisma.device.findUnique({
        where: { id: did },
        select: { userId: true, revokedAt: true },
      });
      if (!device || device.revokedAt || device.userId !== sub) return undefined;
    }
    return sub;
  } catch {
    return undefined;
  }
}

export async function registerTurnRoutes(app: FastifyInstance): Promise<void> {
  app.get("/turn-credentials", async (request, reply) => {
    const userId = await optionalSessionUserId(request);
    const checks = [{ key: `turn:ip:${request.ip}`, limit: IP_LIMIT, windowMs: WINDOW_MS }];
    if (userId) {
      checks.push({ key: `turn:user:${userId}`, limit: USER_LIMIT, windowMs: WINDOW_MS });
    } else {
      checks.push({
        key: `turn:anon:${request.ip}`,
        limit: ANON_LIMIT_PER_IP,
        windowMs: WINDOW_MS,
      });
    }
    if (rateLimited(reply, checks)) return;

    const iceServers: IceServerConfig[] = [{ urls: env.STUN_URL }];

    if (env.TURN_SECRET && env.TURN_URLS) {
      const urls = env.TURN_URLS.split(",")
        .map((u) => u.trim())
        .filter(Boolean);
      if (urls.length > 0) {
        const { username, credential } = mintTurnCredential(env.TURN_SECRET, env.TURN_TTL);
        iceServers.push({ urls, username, credential });
      }
    }

    return { iceServers, ttl: env.TURN_TTL };
  });
}
