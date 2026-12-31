import type { FastifyReply } from "fastify";

// In-memory fixed-window rate limiter. Single API process for now; move to
// Redis if the API is ever scaled horizontally.
export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now: number = Date.now(),
): RateLimitResult {
  const entry = buckets.get(key);
  if (!entry || now >= entry.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (entry.count >= limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }
  entry.count += 1;
  return { allowed: true, retryAfterSeconds: 0 };
}

export interface RateLimitCheck {
  key: string;
  limit: number;
  windowMs: number;
}

// Checks each bucket in order and sends a 429 (with Retry-After) on the first
// exhausted one. Returns true when the response was already sent.
export function rateLimited(reply: FastifyReply, checks: RateLimitCheck[]): boolean {
  for (const check of checks) {
    const result = checkRateLimit(check.key, check.limit, check.windowMs);
    if (!result.allowed) {
      reply.header("retry-after", String(result.retryAfterSeconds));
      reply.code(429).send({ error: "rate_limited" });
      return true;
    }
  }
  return false;
}

export function resetRateLimit(key: string): void {
  buckets.delete(key);
}

export function resetAllRateLimits(): void {
  buckets.clear();
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of buckets) {
    if (now >= entry.resetAt) buckets.delete(key);
  }
}, 60_000).unref();
