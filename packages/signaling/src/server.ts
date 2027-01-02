import { WebSocketServer, WebSocket } from "ws";
import jwt from "jsonwebtoken";
import type { IncomingMessage } from "node:http";
import type { ClientToServerMessage, ServerToClientMessage } from "@owlsend/shared";
import {
  createRoom,
  joinRoom,
  getPeer,
  touchRoom,
  leaveRoom,
  pairSockets,
  roomCount,
  markTransferComplete,
} from "./rooms.js";
import { allow, allowRoomCreate } from "./rateLimiter.js";
import { env } from "./env.js";
import { resolveClientIp } from "./ip.js";
import { sanitizeSignalPayload } from "./signalPayload.js";
import {
  registerPresence,
  unregisterPresence,
  getPresenceUser,
  getSocketDevice,
  isUserOnline,
  getAnyUserSocket,
  getUserSockets,
  getDeviceSocket,
  getDeviceUser,
  onlineDeviceIds,
  setContacts,
  getContacts,
  listPresenceSessions,
} from "./presence.js";

const MAX_PAYLOAD_BYTES = 64 * 1024;
const MUTUAL_CACHE_TTL_MS = 30_000;
const MUTUAL_CACHE_MAX_ENTRIES = 10_000;
const SESSION_CHECK_TIMEOUT_MS = 5_000;
const PRESENCE_CLOSE_CODE = 4001;

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "").toLowerCase();
}

const allowedOrigins = new Set(env.ALLOWED_ORIGINS.map(normalizeOrigin));

// Non-browser clients (native app, e2e scripts) don't send an Origin header;
// browsers always do, so only those are checked against the allowlist.
function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return true;
  return allowedOrigins.has(normalizeOrigin(origin));
}

const wss = new WebSocketServer({
  port: env.PORT,
  maxPayload: MAX_PAYLOAD_BYTES,
  verifyClient: (info: { origin?: string; secure: boolean; req: IncomingMessage }) =>
    isOriginAllowed(info.origin),
});

type AliveSocket = WebSocket & { isAlive?: boolean };

interface AuthSession {
  userId: string;
  deviceId?: string;
  expiresAt: number;
}

const authSessions = new Map<WebSocket, AuthSession>();

const socketIds = new WeakMap<WebSocket, number>();
let nextSocketId = 1;

function allowSocket(
  socket: WebSocket,
  action: string,
  limit: number,
  windowMs: number,
): boolean {
  let id = socketIds.get(socket);
  if (!id) {
    id = nextSocketId++;
    socketIds.set(socket, id);
  }
  return allow(`socket:${id}:${action}`, limit, windowMs);
}

function allowIp(ip: string, action: string, limit: number, windowMs: number): boolean {
  return allow(`ip:${ip}:${action}`, limit, windowMs);
}

function send(socket: WebSocket, message: ServerToClientMessage): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

function getClientIp(req: IncomingMessage): string {
  return resolveClientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], env.TRUSTED_PROXIES);
}

// Ask the API whether two users have accepted each other, so a call can't be
// placed to a non-contact. Signaling holds no DB of its own. Results are cached
// briefly so a spammy caller cannot amplify every `call` into an API request.
const mutualCache = new Map<string, { mutual: boolean; expiresAt: number }>();

async function areMutualContacts(userA: string, userB: string): Promise<boolean> {
  const key = `${userA}\u0000${userB}`;
  const cached = mutualCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.mutual;

  try {
    const url = `${env.API_INTERNAL_URL}/internal/contacts/mutual?userA=${encodeURIComponent(
      userA,
    )}&userB=${encodeURIComponent(userB)}`;
    const res = await fetch(url, {
      headers: { "x-internal-secret": env.INTERNAL_SECRET },
      signal: AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { mutual?: boolean };
    const mutual = body.mutual === true;
    if (mutualCache.size >= MUTUAL_CACHE_MAX_ENTRIES) {
      const now = Date.now();
      for (const [cacheKey, entry] of mutualCache) {
        if (entry.expiresAt <= now) mutualCache.delete(cacheKey);
      }
      if (mutualCache.size >= MUTUAL_CACHE_MAX_ENTRIES) {
        const oldest = mutualCache.keys().next().value;
        if (oldest !== undefined) mutualCache.delete(oldest);
      }
    }
    mutualCache.set(key, { mutual, expiresAt: Date.now() + MUTUAL_CACHE_TTL_MS });
    return mutual;
  } catch {
    return false;
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of mutualCache) {
    if (entry.expiresAt <= now) mutualCache.delete(key);
  }
}, MUTUAL_CACHE_TTL_MS).unref();

// The user's mutual-contact ids, so we know whose presence to track/notify.
async function fetchContactIds(userId: string): Promise<string[]> {
  try {
    const url = `${env.API_INTERNAL_URL}/internal/contacts/list?userId=${encodeURIComponent(userId)}`;
    const res = await fetch(url, {
      headers: { "x-internal-secret": env.INTERNAL_SECRET },
      signal: AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { contactIds?: string[] };
    return body.contactIds ?? [];
  } catch {
    return [];
  }
}

// Confirm a presence session is still valid: for paired devices the device must
// exist and not be revoked; for password sessions the user must still exist.
// Network/API failures fail open here (the presence TTL still bounds the
// session) so a brief API outage doesn't drop every online client.
let warnedSessionCheckFailure = false;
async function isSessionStillValid(userId: string, deviceId?: string): Promise<boolean> {
  try {
    const params = new URLSearchParams({ userId });
    if (deviceId) params.set("deviceId", deviceId);
    const res = await fetch(`${env.API_INTERNAL_URL}/internal/session/check?${params.toString()}`, {
      headers: { "x-internal-secret": env.INTERNAL_SECRET },
      signal: AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS),
    });
    if (!res.ok) {
      if (!warnedSessionCheckFailure) {
        warnedSessionCheckFailure = true;
        console.warn(`[signaling] session re-check returned HTTP ${res.status}; keeping sessions until TTL`);
      }
      return true;
    }
    const body = (await res.json()) as { valid?: boolean };
    return body.valid !== false;
  } catch {
    return true;
  }
}

// Tell a user's online contacts (each on whatever devices they have open) that
// their presence changed.
function notifyContacts(contactIds: string[], userId: string, online: boolean): void {
  for (const contactId of contactIds) {
    for (const contactSocket of getUserSockets(contactId)) {
      send(contactSocket, { type: "presence-update", userId, online });
    }
  }
}

// Tell a user's OTHER live sessions that one of their own devices changed state.
function notifyOwnSessions(userId: string, exclude: WebSocket, deviceId: string, online: boolean): void {
  for (const s of getUserSockets(userId)) {
    if (s !== exclude) send(s, { type: "my-device-update", deviceId, online });
  }
}

function notifyPeerLeft(peers: WebSocket[], except?: WebSocket): void {
  for (const peer of peers) {
    if (peer !== except) send(peer, { type: "peer-left" });
  }
}

// Drop an authenticated socket whose session expired or was revoked: remove it
// from presence right away and notify contacts/own devices, then close it.
function dropSession(socket: WebSocket, session: AuthSession, reason: string): void {
  if (authSessions.get(socket) !== session) return;
  authSessions.delete(socket);

  const userId = getPresenceUser(socket);
  const peer = getPeer(socket);
  if (peer) send(peer, { type: "peer-left" });
  leaveRoom(socket);

  if (userId) {
    const deviceId = getSocketDevice(socket);
    const contacts = getContacts(userId);
    const { nowOffline } = unregisterPresence(socket);
    if (nowOffline) notifyContacts(contacts, userId, false);
    if (deviceId && !getDeviceSocket(deviceId)) {
      notifyOwnSessions(userId, socket, deviceId, false);
    }
  }

  try {
    socket.close(PRESENCE_CLOSE_CODE, reason);
  } catch {
    /* already closing */
  }
}

let revalidating = false;
async function revalidatePresenceSessions(): Promise<void> {
  if (revalidating) return;
  revalidating = true;
  try {
    const now = Date.now();
    const sessions = listPresenceSessions();
    await Promise.all(
      sessions.map(async ({ socket }) => {
        const session = authSessions.get(socket);
        if (!session) return;
        if (socket.readyState !== WebSocket.OPEN) return;
        if (now >= session.expiresAt) {
          dropSession(socket, session, "Presence session expired");
          return;
        }
        const valid = await isSessionStillValid(session.userId, session.deviceId);
        if (!valid) dropSession(socket, session, "Session revoked");
      }),
    );
  } finally {
    revalidating = false;
  }
}

let totalSockets = 0;
const socketsByIp = new Map<string, number>();

wss.on("connection", (socket, req) => {
  const ip = getClientIp(req);

  if (
    totalSockets >= env.MAX_SOCKETS ||
    (socketsByIp.get(ip) ?? 0) >= env.MAX_SOCKETS_PER_IP
  ) {
    socket.close(1013, "Connection limit exceeded");
    return;
  }
  totalSockets += 1;
  socketsByIp.set(ip, (socketsByIp.get(ip) ?? 0) + 1);

  let cleanedUp = false;
  const releaseConnectionSlot = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    totalSockets = Math.max(0, totalSockets - 1);
    const remaining = (socketsByIp.get(ip) ?? 1) - 1;
    if (remaining <= 0) socketsByIp.delete(ip);
    else socketsByIp.set(ip, remaining);
  };

  // Heartbeat liveness (see the interval below).
  (socket as AliveSocket).isAlive = true;
  socket.on("pong", () => {
    (socket as AliveSocket).isAlive = true;
  });

  socket.on("message", async (raw) => {
    try {
      if (!allowSocket(socket, "message", 300, 10_000)) {
        send(socket, { type: "error", message: "Too many messages, try again shortly" });
        return;
      }

      let message: ClientToServerMessage;
      try {
        const parsed: unknown = JSON.parse(raw.toString());
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("not an object");
        }
        message = parsed as ClientToServerMessage;
      } catch {
        send(socket, { type: "error", message: "Invalid message format" });
        return;
      }
      if (typeof (message as { type?: unknown }).type !== "string") {
        send(socket, { type: "error", message: "Invalid message format" });
        return;
      }

      switch (message.type) {
        // --- Anonymous, code-based flow ---
        case "create": {
          if (
            !allowSocket(socket, "create", 10, 60_000) ||
            !allowRoomCreate(ip)
          ) {
            send(socket, { type: "error", message: "Too many rooms created, try again shortly" });
            return;
          }
          const result = createRoom(socket, message.burnAfterRead === true, env.MAX_ROOMS);
          if (!result) {
            send(socket, { type: "error", message: "Server is busy, try again shortly" });
            return;
          }
          notifyPeerLeft(result.leftPeers, socket);
          send(socket, { type: "created", code: result.code });
          break;
        }

        case "join": {
          if (
            !allowSocket(socket, "join", 20, 60_000) ||
            !allowIp(ip, "join", 60, 60_000)
          ) {
            send(socket, { type: "error", message: "Too many attempts, try again shortly" });
            return;
          }
          if (typeof message.code !== "string" || message.code.length > 64) {
            send(socket, { type: "error", message: "Cannot join room: invalid-code" });
            return;
          }
          const result = joinRoom(message.code, socket);
          if (!result.ok) {
            const msg =
              result.reason === "used"
                ? "This link has already been used."
                : result.reason === "already-in-room"
                  ? "You are already in this room."
                  : `Cannot join room: ${result.reason}`;
            send(socket, { type: "error", message: msg });
            return;
          }
          notifyPeerLeft(result.leftPeers, socket);
          const peer = getPeer(socket);
          if (peer) {
            send(peer, { type: "ready", initiator: false });
            send(socket, { type: "ready", initiator: true });
          }
          break;
        }

        case "signal": {
          if (
            !allowSocket(socket, "signal", 200, 10_000) ||
            !allowIp(ip, "signal", 1000, 10_000)
          ) {
            send(socket, { type: "error", message: "Too many signals, try again shortly" });
            return;
          }
          const payload = sanitizeSignalPayload(message.payload);
          if (!payload) {
            send(socket, { type: "error", message: "Invalid signal payload" });
            return;
          }
          touchRoom(socket);
          const peer = getPeer(socket);
          if (peer) {
            send(peer, { type: "signal", payload });
          }
          break;
        }

        case "transfer-complete": {
          if (!allowSocket(socket, "transfer-complete", 20, 60_000)) {
            send(socket, { type: "error", message: "Too many requests, try again shortly" });
            return;
          }
          // Receiver finished the whole transfer; invalidate a burn-after-read code.
          markTransferComplete(socket);
          break;
        }

        // --- Authenticated, contact-based flow ---
        case "auth": {
          if (getPresenceUser(socket)) {
            send(socket, { type: "error", message: "Already authenticated" });
            break;
          }
          if (
            !allowSocket(socket, "auth", 5, 60_000) ||
            !allowIp(ip, "auth", 20, 60_000)
          ) {
            send(socket, { type: "error", message: "Too many attempts, try again shortly" });
            break;
          }
          if (
            typeof message.token !== "string" ||
            message.token.length === 0 ||
            message.token.length > 4096
          ) {
            send(socket, { type: "error", message: "Invalid token" });
            break;
          }
          let userId: string;
          let deviceId: string | undefined;
          try {
            const decoded = jwt.verify(message.token, env.JWT_SECRET) as {
              sub?: unknown;
              did?: unknown;
            };
            if (typeof decoded.sub !== "string" || decoded.sub.length === 0 || decoded.sub.length > 128) {
              throw new Error("invalid subject");
            }
            if (
              decoded.did !== undefined &&
              (typeof decoded.did !== "string" || decoded.did.length === 0 || decoded.did.length > 128)
            ) {
              throw new Error("invalid device id");
            }
            userId = decoded.sub;
            deviceId = decoded.did;
          } catch {
            send(socket, { type: "error", message: "Invalid token" });
            break;
          }
          const { wasOffline } = registerPresence(userId, socket, deviceId);
          authSessions.set(socket, {
            userId,
            deviceId,
            expiresAt: Date.now() + env.PRESENCE_TTL_MS,
          });
          send(socket, { type: "authed", userId });

          // My own paired devices: tell this session which of them are online, and
          // tell my other sessions this device just came online.
          send(socket, {
            type: "my-devices-snapshot",
            online: onlineDeviceIds(userId).filter((d) => d !== deviceId),
          });
          if (deviceId) notifyOwnSessions(userId, socket, deviceId, true);

          // Load this user's contacts, tell them who's already online, and — only
          // when this is the user's first session — let online contacts know.
          const contactIds = await fetchContactIds(userId);
          // The socket may have closed while we were awaiting the API.
          if (getPresenceUser(socket) !== userId) break;
          setContacts(userId, contactIds);
          send(socket, {
            type: "presence-snapshot",
            online: contactIds.filter((id) => isUserOnline(id)),
          });
          if (wasOffline) notifyContacts(contactIds, userId, true);
          break;
        }

        case "call": {
          const callerId = getPresenceUser(socket);
          if (!callerId) {
            send(socket, { type: "call-failed", reason: "unauthenticated" });
            break;
          }
          if (
            !allowSocket(socket, "call", 10, 60_000) ||
            !allowIp(ip, "call", 30, 60_000)
          ) {
            send(socket, { type: "error", message: "Too many call attempts, try again shortly" });
            break;
          }
          if (
            typeof message.targetUserId !== "string" ||
            message.targetUserId.length === 0 ||
            message.targetUserId.length > 128
          ) {
            send(socket, { type: "error", message: "Invalid target" });
            break;
          }
          if (message.targetUserId === callerId) {
            send(socket, { type: "call-failed", reason: "self" });
            break;
          }
          const targetSocket = getAnyUserSocket(message.targetUserId);
          if (!targetSocket) {
            send(socket, { type: "call-failed", reason: "offline" });
            break;
          }
          if (!(await areMutualContacts(callerId, message.targetUserId))) {
            send(socket, { type: "call-failed", reason: "not-contact" });
            break;
          }
          // Re-check both sides after the async contact lookup.
          if (getPresenceUser(socket) !== callerId) break;
          const liveTarget = getAnyUserSocket(message.targetUserId);
          if (!liveTarget) {
            send(socket, { type: "call-failed", reason: "offline" });
            break;
          }
          // Pair them and kick off the WebRTC handshake — caller is the initiator.
          const paired = pairSockets(socket, liveTarget, env.MAX_ROOMS);
          if (!paired) {
            send(socket, { type: "error", message: "Server is busy, try again shortly" });
            break;
          }
          notifyPeerLeft(paired.leftPeers);
          send(socket, {
            type: "ready",
            initiator: true,
            peer: { kind: "contact", userId: message.targetUserId },
          });
          send(liveTarget, {
            type: "ready",
            initiator: false,
            peer: { kind: "contact", userId: callerId },
          });
          break;
        }

        // Self-send: call one of MY OWN online paired devices — no contact check,
        // no code. Only allowed to devices owned by the caller's account.
        case "call-device": {
          const callerId = getPresenceUser(socket);
          if (!callerId) {
            send(socket, { type: "call-failed", reason: "unauthenticated" });
            break;
          }
          if (
            !allowSocket(socket, "call-device", 20, 60_000) ||
            !allowIp(ip, "call-device", 60, 60_000)
          ) {
            send(socket, { type: "error", message: "Too many call attempts, try again shortly" });
            break;
          }
          if (
            typeof message.targetDeviceId !== "string" ||
            message.targetDeviceId.length === 0 ||
            message.targetDeviceId.length > 128
          ) {
            send(socket, { type: "error", message: "Invalid target" });
            break;
          }
          const targetSocket = getDeviceSocket(message.targetDeviceId);
          if (!targetSocket || targetSocket === socket) {
            send(socket, { type: "call-failed", reason: "offline" });
            break;
          }
          if (getDeviceUser(message.targetDeviceId) !== callerId) {
            send(socket, { type: "call-failed", reason: "not-your-device" });
            break;
          }
          const paired = pairSockets(socket, targetSocket, env.MAX_ROOMS);
          if (!paired) {
            send(socket, { type: "error", message: "Server is busy, try again shortly" });
            break;
          }
          notifyPeerLeft(paired.leftPeers);
          const callerDeviceId = getSocketDevice(socket);
          send(socket, {
            type: "ready",
            initiator: true,
            peer: { kind: "device", userId: callerId, deviceId: message.targetDeviceId },
          });
          send(targetSocket, {
            type: "ready",
            initiator: false,
            peer: {
              kind: "device",
              userId: callerId,
              ...(callerDeviceId ? { deviceId: callerDeviceId } : {}),
            },
          });
          break;
        }

        default:
          send(socket, { type: "error", message: "Unknown message type" });
      }
    } catch (err) {
      console.error("[signaling] message handler failed:", err);
      send(socket, { type: "error", message: "Internal error" });
    }
  });

  const handleDisconnect = () => {
    if (cleanedUp) return;
    releaseConnectionSlot();
    authSessions.delete(socket);

    const peer = getPeer(socket);
    if (peer) send(peer, { type: "peer-left" });
    leaveRoom(socket);

    // Capture identity + contacts before unregistering clears them.
    const userId = getPresenceUser(socket);
    const deviceId = getSocketDevice(socket);
    const contacts = userId ? getContacts(userId) : [];
    const { nowOffline } = unregisterPresence(socket);

    if (userId) {
      // Contacts only see me go offline once my LAST session closes.
      if (nowOffline) notifyContacts(contacts, userId, false);
      // My other sessions see this device drop — unless it just reconnected
      // (a replacement socket already took over the device id).
      if (deviceId && !getDeviceSocket(deviceId)) {
        notifyOwnSessions(userId, socket, deviceId, false);
      }
    }
  };

  socket.on("close", handleDisconnect);
  socket.on("error", handleDisconnect);
});

// Re-check authenticated presence sessions periodically: closes sockets whose
// TTL elapsed (client reconnects with a fresh ws-token) and drops revoked
// devices / deleted users instead of leaving them online forever.
const revalidateInterval = setInterval(() => {
  void revalidatePresenceSessions();
}, env.PRESENCE_CHECK_INTERVAL_MS);
revalidateInterval.unref?.();

// --- Heartbeat: keep proxied WebSockets alive and reap dead ones ---
// Reverse proxies (nginx / Nginx Proxy Manager) close a WebSocket left idle for
// ~60s. A presence connection is idle most of the time, so without a heartbeat
// the proxy silently drops it — the client keeps thinking it's online while its
// calls go nowhere. Pinging every 30s keeps the connection alive through the
// proxy (traffic in both directions) and detects clients that vanished.
const HEARTBEAT_MS = 30_000;
const heartbeat = setInterval(() => {
  for (const client of wss.clients as Set<AliveSocket>) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    try {
      client.ping();
    } catch {
      /* socket already closing */
    }
  }
}, HEARTBEAT_MS);
heartbeat.unref?.();
wss.on("close", () => {
  clearInterval(heartbeat);
  clearInterval(revalidateInterval);
});

console.log(`Signaling server listening on ws://localhost:${env.PORT}`);
console.log(`Active rooms: ${roomCount()}`);
