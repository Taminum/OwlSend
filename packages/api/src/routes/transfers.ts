import type { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { Transfer, User } from "@prisma/client";
import { prisma } from "../db";
import { parseBody } from "../http";
import { requireAuth, serializeUser } from "../auth/session";

// fileSize can exceed 2^53, so accept it as a string too and store as BigInt.
const fileSizeSchema = z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]);
const MAX_FILE_SIZE = 9_223_372_036_854_775_807n; // signed 64-bit max (Postgres bigint)

const createSchema = z.object({
  recipientUserId: z.string().min(1).max(128).optional(),
  fileName: z.string().trim().min(1).max(500),
  fileSize: fileSizeSchema,
  status: z.enum(["completed", "failed"]),
  failureReason: z.string().trim().max(200).optional(),
  // P2P transfer id shared by both peers; lets the recipient attach its saved
  // name to the row the sender recorded.
  clientTransferId: z.string().trim().min(1).max(128).optional(),
  // Set for a self-send to the sender's own paired device.
  selfSend: z.boolean().optional(),
});

const savedNameSchema = z.object({
  savedName: z.string().trim().min(1).max(500),
});

const clientTransferIdSchema = z.object({
  clientTransferId: z.string().trim().min(1).max(128),
});

function parseFileSize(value: number | string): bigint | null {
  try {
    const size = typeof value === "number" ? BigInt(value) : BigInt(value);
    if (size < 0n || size > MAX_FILE_SIZE) return null;
    return size;
  } catch {
    return null;
  }
}

type TransferWithParties = Transfer & { sender: User; recipient: User | null };

function serializeTransfer(t: TransferWithParties, viewerId: string) {
  const direction = t.senderUserId === viewerId ? "sent" : "received";
  const counterpart = direction === "sent" ? t.recipient : t.sender;
  // The saved name belongs to the recipient. A self-send to the viewer's own
  // paired device has no separate recipient account, so the owner sees the
  // saved name there too; for contact transfers the sender only ever sees the
  // original fileName.
  const isSelfSend = t.selfSend && t.senderUserId === viewerId;
  return {
    id: t.id,
    direction,
    fileName: t.fileName,
    savedName: direction === "received" || isSelfSend ? t.savedName : null,
    fileSize: t.fileSize.toString(),
    status: t.status,
    failureReason: t.failureReason,
    createdAt: t.createdAt.toISOString(),
    counterpart: counterpart ? serializeUser(counterpart) : null,
  };
}

export async function registerTransferRoutes(app: FastifyInstance): Promise<void> {
  // Record a completed/failed transfer. The caller is always the sender.
  app.post("/transfers", { preHandler: requireAuth }, async (request, reply) => {
    const body = parseBody(createSchema, request, reply);
    if (!body) return;
    const me = request.user.sub;

    const fileSize = parseFileSize(body.fileSize);
    if (fileSize === null) return reply.code(400).send({ error: "invalid_input" });

    // Recipient must be an existing user the sender may send to: themselves
    // (self-send history) or a mutual contact. Anything else is a 400 rather
    // than a foreign-key 500 or a way to spam someone else's history.
    let recipientUserId: string | null = null;
    let selfSend = body.selfSend === true;
    if (body.recipientUserId) {
      if (body.recipientUserId === me) {
        // Self-send history has no counterpart: store null so clients that still
        // send their own id get the same row as the web client (counterpart null).
        recipientUserId = null;
        selfSend = true;
      } else {
        const [target, outgoing, incoming] = await Promise.all([
          prisma.user.findUnique({ where: { id: body.recipientUserId }, select: { id: true } }),
          prisma.contact.findUnique({
            where: {
              ownerUserId_contactUserId: { ownerUserId: me, contactUserId: body.recipientUserId },
            },
          }),
          prisma.contact.findUnique({
            where: {
              ownerUserId_contactUserId: { ownerUserId: body.recipientUserId, contactUserId: me },
            },
          }),
        ]);
        if (!target || !outgoing || !incoming) {
          return reply.code(400).send({ error: "invalid_recipient" });
        }
        recipientUserId = body.recipientUserId;
        selfSend = false;
      }
    }
    if (recipientUserId !== null) selfSend = false;

    try {
      const transfer = await prisma.transfer.create({
        data: {
          senderUserId: me,
          recipientUserId,
          fileName: body.fileName,
          fileSize,
          status: body.status,
          failureReason: body.status === "failed" ? (body.failureReason ?? null) : null,
          clientTransferId: body.clientTransferId ?? null,
          selfSend,
        },
        include: { sender: true, recipient: true },
      });
      return reply.code(201).send({ transfer: serializeTransfer(transfer, me) });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2003") {
        return reply.code(400).send({ error: "invalid_recipient" });
      }
      throw err;
    }
  });

  // Attach the name the recipient actually saved the file/folder as (e.g.
  // "report (1).pdf" after a conflict rename). Only the recipient of a contact
  // transfer — or the owner of a self-send row to their own device — may set
  // it; the sender of a contact transfer never sees it.
  app.patch("/transfers/by-client/:clientTransferId", { preHandler: requireAuth }, async (request, reply) => {
    const me = request.user.sub;
    const params = clientTransferIdSchema.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: "invalid_input" });
    const body = parseBody(savedNameSchema, request, reply);
    if (!body) return;

    const transfer = await prisma.transfer.findFirst({
      where: {
        clientTransferId: params.data.clientTransferId,
        OR: [
          { recipientUserId: me, senderUserId: { not: me } },
          { senderUserId: me, selfSend: true },
        ],
      },
      orderBy: { createdAt: "desc" },
    });
    if (!transfer) return reply.code(404).send({ error: "not_found" });

    const updated = await prisma.transfer.update({
      where: { id: transfer.id },
      data: { savedName: body.savedName },
      include: { sender: true, recipient: true },
    });
    return reply.send({ transfer: serializeTransfer(updated, me) });
  });

  // List my transfers (as either sender or recipient), newest first.
  app.get("/transfers", { preHandler: requireAuth }, async (request, reply) => {
    const me = request.user.sub;
    const transfers = await prisma.transfer.findMany({
      where: { OR: [{ senderUserId: me }, { recipientUserId: me }] },
      orderBy: { createdAt: "desc" },
      include: { sender: true, recipient: true },
      take: 200,
    });
    return reply.send({ transfers: transfers.map((t) => serializeTransfer(t, me)) });
  });

  // Delete one of my history entries. Either party may remove the shared row.
  app.delete("/transfers/:id", { preHandler: requireAuth }, async (request, reply) => {
    const me = request.user.sub;
    const { id } = request.params as { id: string };
    const result = await prisma.transfer.deleteMany({
      where: { id, OR: [{ senderUserId: me }, { recipientUserId: me }] },
    });
    if (result.count === 0) return reply.code(404).send({ error: "not_found" });
    return reply.send({ ok: true });
  });
}
