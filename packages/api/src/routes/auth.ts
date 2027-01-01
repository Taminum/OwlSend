import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../db";
import { parseBody } from "../http";
import { hashPassword, verifyPassword, verifyPasswordOrDummy } from "../auth/password";
import {
  issueSession,
  clearSession,
  requireAuth,
  serializeUser,
} from "../auth/session";
import { isNativeClientRequest } from "../auth/native";
import { rateLimited, resetRateLimit } from "../rateLimit";

// Fallback retention for a revoked token whose JWT carried no exp claim.
const REVOKED_TOKEN_FALLBACK_MS = 7 * 24 * 60 * 60 * 1000;
const REVOKED_CLEANUP_INTERVAL_MS = 10 * 60_000;

const signupSchema = z.object({
  displayName: z.string().trim().min(1).max(80),
  email: z.string().trim().email(),
  password: z.string().min(8).max(200),
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(200),
});

const linkPasswordSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(8).max(200),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(200),
  newPassword: z.string().min(8).max(200),
});

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

export async function registerAuthRoutes(app: FastifyInstance): Promise<void> {
  // --- Email + password signup ---
  app.post("/auth/signup", async (request, reply) => {
    if (
      rateLimited(reply, [
        { key: `signup:ip:${request.ip}`, limit: 20, windowMs: 60 * 60_000 },
      ])
    ) {
      return;
    }
    const body = parseBody(signupSchema, request, reply);
    if (!body) return;

    const passwordHash = await hashPassword(body.password);
    try {
      const user = await prisma.user.create({
        data: { displayName: body.displayName, email: body.email, passwordHash },
      });
      const token = await issueSession(reply, user.id);
      const payload = { user: serializeUser(user) };
      // Native clients (Tauri/mobile) can't use the httpOnly cookie; only they
      // opt in to the token in the body via x-owlsend-client: native.
      return reply
        .code(201)
        .send(isNativeClientRequest(request) ? { ...payload, token } : payload);
    } catch (err) {
      if (isUniqueViolation(err)) {
        return reply.code(409).send({ error: "email_taken" });
      }
      throw err;
    }
  });

  // --- Email + password login ---
  app.post("/auth/login", async (request, reply) => {
    if (
      rateLimited(reply, [
        { key: `login:ip:${request.ip}`, limit: 60, windowMs: 5 * 60_000 },
      ])
    ) {
      return;
    }
    const body = parseBody(loginSchema, request, reply);
    if (!body) return;

    const emailKey = `login:email:${body.email.toLowerCase()}`;
    if (rateLimited(reply, [{ key: emailKey, limit: 10, windowMs: 5 * 60_000 }])) {
      return;
    }

    const user = await prisma.user.findUnique({ where: { email: body.email } });
    // Always run bcrypt (against a dummy hash when the account/password doesn't
    // exist) so response timing doesn't reveal registered emails. Same response
    // whether the email is unknown or the password is wrong.
    const passwordOk = await verifyPasswordOrDummy(body.password, user?.passwordHash);
    if (!user || !user.passwordHash || !passwordOk) {
      return reply.code(401).send({ error: "invalid_credentials" });
    }
    resetRateLimit(emailKey);
    const token = await issueSession(reply, user.id);
    const payload = { user: serializeUser(user) };
    return reply.send(isNativeClientRequest(request) ? { ...payload, token } : payload);
  });

  // --- Current user ---
  app.get("/auth/me", { preHandler: requireAuth }, async (request, reply) => {
    const user = await prisma.user.findUnique({ where: { id: request.user.sub } });
    if (!user) {
      clearSession(reply);
      return reply.code(401).send({ error: "unauthorized" });
    }
    return reply.send({ user: serializeUser(user) });
  });

  // --- Logout ---
  // Works with either the cookie or Authorization: Bearer. A valid session
  // token is added to the revocation list so it stops working immediately
  // (the client also discards its stored token). Idempotent: logging out
  // without a live session still clears the cookie and answers ok.
  app.post("/auth/logout", async (request, reply) => {
    let jti: string | undefined;
    let exp: number | undefined;
    try {
      await request.jwtVerify();
      jti = request.user.jti;
      exp = request.user.exp;
    } catch {
      /* no session, expired or already revoked — logout stays idempotent */
    }
    if (jti) {
      const expiresAt = exp
        ? new Date(exp * 1000)
        : new Date(Date.now() + REVOKED_TOKEN_FALLBACK_MS);
      await prisma.revokedToken.upsert({
        where: { jti },
        update: {},
        create: { jti, expiresAt },
      });
    }
    clearSession(reply);
    return reply.send({ ok: true });
  });

  // --- Change password ---
  app.post("/auth/password", { preHandler: requireAuth }, async (request, reply) => {
    if (
      rateLimited(reply, [
        { key: `password:ip:${request.ip}`, limit: 30, windowMs: 15 * 60_000 },
        { key: `password:user:${request.user.sub}`, limit: 10, windowMs: 15 * 60_000 },
      ])
    ) {
      return;
    }
    const body = parseBody(changePasswordSchema, request, reply);
    if (!body) return;
    const user = await prisma.user.findUnique({ where: { id: request.user.sub } });
    if (!user) return reply.code(401).send({ error: "unauthorized" });
    if (!user.passwordHash) return reply.code(400).send({ error: "no_password_set" });
    if (!(await verifyPassword(body.currentPassword, user.passwordHash))) {
      return reply.code(400).send({ error: "wrong_password" });
    }
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await hashPassword(body.newPassword) },
    });
    return reply.send({ ok: true });
  });

  // --- Accent preference (UI theme), follows the user across devices ---
  app.post("/auth/accent", { preHandler: requireAuth }, async (request, reply) => {
    const body = parseBody(
      z.object({ accent: z.enum(["iris", "sky", "mint", "amber", "rose"]) }),
      request,
      reply,
    );
    if (!body) return;
    const user = await prisma.user.update({
      where: { id: request.user.sub },
      data: { accentPreference: body.accent },
    });
    return reply.send({ user: serializeUser(user) });
  });

  // --- Short-lived token for authenticating the signaling WebSocket ---
  // The session lives in an httpOnly cookie (unreadable by JS) and signaling is
  // a different origin, so the client fetches this readable, short-lived token
  // and presents it in the WS `auth` message.
  app.get("/auth/ws-token", { preHandler: requireAuth }, async (request, reply) => {
    // Carry the device id (for paired sessions) so signaling can register this
    // connection as a specific device — that's what makes self-send addressable.
    const payload = request.user.did
      ? { sub: request.user.sub, did: request.user.did }
      : { sub: request.user.sub };
    const token = await reply.jwtSign(payload, { expiresIn: "2m" });
    return reply.send({ token });
  });

  // --- Link email+password to an account that has none (e.g. a legacy
  // passwordless account) ---
  app.post("/auth/link/password", { preHandler: requireAuth }, async (request, reply) => {
    if (
      rateLimited(reply, [
        { key: `password:ip:${request.ip}`, limit: 30, windowMs: 15 * 60_000 },
        { key: `password:user:${request.user.sub}`, limit: 10, windowMs: 15 * 60_000 },
      ])
    ) {
      return;
    }
    const body = parseBody(linkPasswordSchema, request, reply);
    if (!body) return;

    const user = await prisma.user.findUnique({ where: { id: request.user.sub } });
    if (!user) return reply.code(401).send({ error: "unauthorized" });
    if (user.passwordHash) return reply.code(409).send({ error: "password_already_set" });

    const passwordHash = await hashPassword(body.password);
    try {
      const updated = await prisma.user.update({
        where: { id: user.id },
        data: { email: body.email, passwordHash },
      });
      return reply.send({ user: serializeUser(updated) });
    } catch (err) {
      if (isUniqueViolation(err)) return reply.code(409).send({ error: "email_taken" });
      throw err;
    }
  });

  // Prune logout revocations once the token would have expired anyway.
  const cleanupTimer = setInterval(() => {
    void prisma.revokedToken
      .deleteMany({ where: { expiresAt: { lt: new Date() } } })
      .catch((err) => app.log.warn({ err }, "revoked token cleanup failed"));
  }, REVOKED_CLEANUP_INTERVAL_MS);
  cleanupTimer.unref?.();
  app.addHook("onClose", async () => {
    clearInterval(cleanupTimer);
  });
}
