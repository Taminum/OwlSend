import type { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, issueSession, serializeUser } from "../auth/session";
import { rateLimited } from "../rateLimit";
import {
  generateClaimSecret,
  generatePairingCode,
  hashClaimSecret,
  verifyClaimSecret,
} from "../pairingLogic";

// Pairing lets a fresh device join an account without typing a password: it
// shows a short code/QR, an already-signed-in device approves it, and the fresh
// device (which is polling) receives a session. Codes are short-lived and
// single-use.
// 2 minutes by default; overridable (shorter for tests, tunable for a deploy).
const CODE_TTL_MS = Number(process.env.PAIRING_TTL_MS) || 2 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60_000;
// Keep expired rows briefly so lookups still answer "expired" instead of a
// bare miss; they are removed by the periodic cleanup.
const EXPIRED_RETENTION_MS = 10 * 60_000;
const PLATFORMS = ["windows", "macos", "linux", "web", "android", "ios"] as const;
const CODE_PATTERN = /^\d{6}$/;

class PairingConflict extends Error {}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

// A pending request past its expiry is treated as expired. Requests without a
// claim secret hash (legacy rows) are never live.
function isLive(req: {
  status: string;
  expiresAt: Date;
  claimedAt: Date | null;
  claimSecretHash: string | null;
}): boolean {
  return (
    req.status === "pending" &&
    req.expiresAt.getTime() > Date.now() &&
    !req.claimedAt &&
    Boolean(req.claimSecretHash)
  );
}

export async function registerPairingRoutes(app: FastifyInstance): Promise<void> {
  const requestSchema = z.object({
    platform: z.enum(PLATFORMS).optional(),
    label: z.string().trim().min(1).max(60).optional(),
  });

  // 1. Fresh device asks for a code. No auth — it doesn't know whose account yet.
  // The response also carries a per-request claimSecret: only the holder of it
  // can poll the request's status and claim the session.
  app.post("/pairing/request", async (request, reply) => {
    if (
      rateLimited(reply, [
        { key: `pairing:request:ip:${request.ip}`, limit: 10, windowMs: 60_000 },
      ])
    ) {
      return;
    }
    const parsed = requestSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "invalid_input" });

    const expiresAt = new Date(Date.now() + CODE_TTL_MS);
    const claimSecret = generateClaimSecret();
    const claimSecretHash = hashClaimSecret(claimSecret);
    // Retry on the rare unique-code collision.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const req = await prisma.pairingRequest.create({
          data: {
            code: generatePairingCode(),
            requestedPlatform: parsed.data.platform,
            requestedLabel: parsed.data.label,
            expiresAt,
            claimSecretHash,
          },
        });
        return reply.send({
          code: req.code,
          expiresAt: req.expiresAt.toISOString(),
          claimSecret,
        });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        /* collision — try another code */
      }
    }
    return reply.code(500).send({ error: "could_not_allocate_code" });
  });

  // 2a. Approving device looks up who it's about to approve (platform + when),
  // so a user can't be tricked into approving a request they didn't initiate.
  app.get<{ Params: { code: string } }>(
    "/pairing/:code/info",
    { preHandler: requireAuth },
    async (request, reply) => {
      const code = request.params.code;
      if (typeof code !== "string" || !CODE_PATTERN.test(code)) {
        return reply.code(404).send({ error: "not_found_or_expired" });
      }
      if (
        rateLimited(reply, [
          { key: `pairing:info:ip:${request.ip}`, limit: 30, windowMs: 60_000 },
          { key: `pairing:info:user:${request.user.sub}`, limit: 20, windowMs: 60_000 },
          { key: `pairing:info:code:${code}`, limit: 10, windowMs: 60_000 },
        ])
      ) {
        return;
      }
      const req = await prisma.pairingRequest.findUnique({ where: { code } });
      if (!req || !isLive(req)) return reply.code(404).send({ error: "not_found_or_expired" });
      return reply.send({
        requestedPlatform: req.requestedPlatform,
        createdAt: req.createdAt.toISOString(),
        expiresAt: req.expiresAt.toISOString(),
      });
    },
  );

  // 2b. Approving device approves the code: create the Device row and mark the
  // request approved atomically (a code can only be approved once). The
  // requester (polling with its claim secret) will claim its session next.
  const approveSchema = z.object({
    code: z.string().regex(CODE_PATTERN),
    label: z.string().trim().min(1).max(60).optional(),
  });
  app.post("/pairing/approve", { preHandler: requireAuth }, async (request, reply) => {
    if (
      rateLimited(reply, [
        { key: `pairing:approve:ip:${request.ip}`, limit: 30, windowMs: 60_000 },
        { key: `pairing:approve:user:${request.user.sub}`, limit: 20, windowMs: 60_000 },
      ])
    ) {
      return;
    }
    const parsed = approveSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_input" });
    if (
      rateLimited(reply, [
        { key: `pairing:approve:code:${parsed.data.code}`, limit: 10, windowMs: 60_000 },
      ])
    ) {
      return;
    }

    const now = new Date();
    try {
      const device = await prisma.$transaction(async (tx) => {
        const req = await tx.pairingRequest.findUnique({ where: { code: parsed.data.code } });
        if (!req || !isLive(req)) return null;
        const created = await tx.device.create({
          data: {
            userId: request.user.sub,
            label: parsed.data.label ?? req.requestedLabel ?? "New device",
            platform: req.requestedPlatform,
          },
        });
        const claimed = await tx.pairingRequest.updateMany({
          where: {
            id: req.id,
            status: "pending",
            expiresAt: { gt: now },
            claimedAt: null,
          },
          data: { status: "approved", approvedDeviceId: created.id },
        });
        if (claimed.count !== 1) throw new PairingConflict();
        return created;
      });
      if (!device) return reply.code(404).send({ error: "not_found_or_expired" });
      return reply.send({ ok: true, device: { id: device.id, label: device.label } });
    } catch (err) {
      if (err instanceof PairingConflict) {
        return reply.code(404).send({ error: "not_found_or_expired" });
      }
      throw err;
    }
  });

  // 3. Fresh device polls with its claim secret. Once approved it claims a
  // session exactly once; the code + secret can't be reused after that.
  // Unknown code, missing/wrong secret, expired and already-claimed requests
  // all answer the same "expired" status so polling without the secret never
  // reveals anything or yields a token.
  app.get<{ Params: { code: string } }>("/pairing/:code/status", async (request, reply) => {
    const code = request.params.code;
    if (typeof code !== "string" || !CODE_PATTERN.test(code)) {
      return reply.send({ status: "expired" });
    }
    if (
      rateLimited(reply, [
        { key: `pairing:status:ip:${request.ip}`, limit: 120, windowMs: 60_000 },
        { key: `pairing:status:code:${code}`, limit: 45, windowMs: 60_000 },
      ])
    ) {
      return;
    }
    const req = await prisma.pairingRequest.findUnique({ where: { code } });
    const secret = request.headers["x-pairing-secret"];
    if (!req || !verifyClaimSecret(secret, req.claimSecretHash)) {
      return reply.send({ status: "expired" });
    }

    if (req.status === "pending") {
      if (req.expiresAt.getTime() <= Date.now()) {
        await prisma.pairingRequest.updateMany({
          where: { id: req.id, status: "pending" },
          data: { status: "expired" },
        });
        return reply.send({ status: "expired" });
      }
      return reply.send({ status: "pending" });
    }

    if (
      req.status === "approved" &&
      !req.claimedAt &&
      req.approvedDeviceId &&
      req.expiresAt.getTime() > Date.now()
    ) {
      // Transactional single-use claim: only the poll that flips claimedAt wins.
      const claimed = await prisma.pairingRequest.updateMany({
        where: {
          id: req.id,
          status: "approved",
          claimedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { claimedAt: new Date() },
      });
      if (claimed.count !== 1) return reply.send({ status: "expired" });

      const device = await prisma.device.findUnique({ where: { id: req.approvedDeviceId } });
      if (!device || device.revokedAt) return reply.send({ status: "expired" });
      const user = await prisma.user.findUnique({ where: { id: device.userId } });
      if (!user) return reply.send({ status: "expired" });
      // Return the token in the body too: the native app can't read the httpOnly
      // session cookie, so it stores this and sends it as a Bearer token.
      const token = await issueSession(reply, user.id, device.id);
      return reply.send({ status: "approved", user: serializeUser(user), token });
    }

    // approved + already claimed, or expired.
    return reply.send({ status: "expired" });
  });

  // Periodically delete pairing requests that are long past their expiry so the
  // table doesn't grow forever.
  const cleanupTimer = setInterval(() => {
    const cutoff = new Date(Date.now() - EXPIRED_RETENTION_MS);
    void prisma.pairingRequest
      .deleteMany({ where: { expiresAt: { lt: cutoff } } })
      .catch((err) => app.log.warn({ err }, "pairing request cleanup failed"));
  }, CLEANUP_INTERVAL_MS);
  cleanupTimer.unref?.();
  app.addHook("onClose", async () => {
    clearInterval(cleanupTimer);
  });
}
