import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { prisma } from "../db";
import { env } from "../env";
import { timingSafeEqualString } from "../security";

// Endpoints for service-to-service calls (the signaling server), not browsers.
// Guarded by a shared secret header rather than a user session.
const mutualQuery = z.object({ userA: z.string(), userB: z.string() });
const listQuery = z.object({ userId: z.string() });
const sessionCheckQuery = z.object({
  userId: z.string().min(1).max(128),
  deviceId: z.string().min(1).max(128).optional(),
});

function requireInternalSecret(request: FastifyRequest, reply: FastifyReply): boolean {
  const provided = request.headers["x-internal-secret"];
  if (!timingSafeEqualString(provided, env.INTERNAL_API_SECRET)) {
    reply.code(403).send({ error: "forbidden" });
    return false;
  }
  return true;
}

export async function registerInternalRoutes(app: FastifyInstance): Promise<void> {
  app.get("/internal/contacts/mutual", async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return;
    const parsed = mutualQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_input" });
    const { userA, userB } = parsed.data;

    const [ab, ba] = await Promise.all([
      prisma.contact.findUnique({
        where: { ownerUserId_contactUserId: { ownerUserId: userA, contactUserId: userB } },
      }),
      prisma.contact.findUnique({
        where: { ownerUserId_contactUserId: { ownerUserId: userB, contactUserId: userA } },
      }),
    ]);

    return reply.send({ mutual: Boolean(ab) && Boolean(ba) });
  });

  // Mutual-contact ids for a user, so signaling can drive per-contact presence.
  app.get("/internal/contacts/list", async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return;
    const parsed = listQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_input" });
    const { userId } = parsed.data;

    const [outgoing, incoming] = await Promise.all([
      prisma.contact.findMany({ where: { ownerUserId: userId }, select: { contactUserId: true } }),
      prisma.contact.findMany({ where: { contactUserId: userId }, select: { ownerUserId: true } }),
    ]);
    const incomingSet = new Set(incoming.map((c) => c.ownerUserId));
    const contactIds = outgoing.map((c) => c.contactUserId).filter((id) => incomingSet.has(id));
    return reply.send({ contactIds });
  });

  // Re-check whether a signaling presence session is still valid: paired
  // devices must exist and not be revoked; password sessions must belong to an
  // existing user.
  app.get("/internal/session/check", async (request, reply) => {
    if (!requireInternalSecret(request, reply)) return;
    const parsed = sessionCheckQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_input" });
    const { userId, deviceId } = parsed.data;

    if (deviceId) {
      const device = await prisma.device.findUnique({
        where: { id: deviceId },
        select: { userId: true, revokedAt: true },
      });
      return reply.send({
        valid: Boolean(device && device.userId === userId && !device.revokedAt),
      });
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    return reply.send({ valid: Boolean(user) });
  });
}
