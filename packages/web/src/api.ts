// Typed client for the accounts API. In the browser and Electron the session
// lives in the httpOnly cookie (credentials: "include"); in the Tauri shell
// (bundled origin, where the cross-site cookie doesn't work) it uses a Bearer
// token stored in the OS credential vault through window.owlsend.credentials.

import { getRuntimeServerUrl } from "./runtimeConfig";
import { buildApiHeaders, getNativeCredentialStore, NativeTokenStore } from "./auth/nativeAuth";

// In production the API is same-origin behind the reverse proxy (Caddy proxies
// /api), so derive it from the current origin. That keeps the built web image
// domain-agnostic — one prebuilt image serves any deployment, no VITE_API_URL
// baked in. A build-time VITE_API_URL still wins (the dev docker-compose runs
// the API on a separate port); `vite dev` has no proxy either, so fall back to
// the local API port there.
// The Tauri shell loads the UI from its bundled origin and points at the
// server address configured in the app (runtime config set before App loads).
// `||`, not `??`: a Docker build arg that's declared but left empty inlines an
// empty string, and `"" ?? x` keeps the empty string (defeating the fallback and
// making the app POST to a path with no /api prefix). `||` treats "" as "unset".
const runtimeServer = getRuntimeServerUrl();

export const API_URL =
  (runtimeServer ? `${runtimeServer}/api` : "") ||
  import.meta.env.VITE_API_URL ||
  (import.meta.env.DEV || typeof window === "undefined"
    ? "http://localhost:8081"
    : `${window.location.origin}/api`);

const nativeCredentialStore = getNativeCredentialStore(
  typeof window !== "undefined" ? window : undefined,
);
// Keyed by the API server base URL, so switching servers never reuses a token.
const nativeTokens = nativeCredentialStore ? new NativeTokenStore(nativeCredentialStore, API_URL) : null;

let unauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export interface ApiUser {
  id: string;
  displayName: string;
  email: string | null;
  accentPreference: string | null;
  createdAt: string;
}

export type ContactStatus = "accepted" | "outgoing" | "incoming";
export interface ContactEntry {
  user: ApiUser;
  status: ContactStatus;
  // My private nickname for them, if I set one.
  alias?: string | null;
}

// What to show for a contact: my nickname if set, otherwise their own name.
export function contactName(entry: ContactEntry): string {
  return entry.alias?.trim() || entry.user.displayName;
}
export interface ContactsResponse {
  accepted: ContactEntry[];
  outgoing: ContactEntry[];
  incoming: ContactEntry[];
}

export interface ApiTransfer {
  id: string;
  direction: "sent" | "received";
  fileName: string;
  // Actual name saved on the recipient's disk after conflict resolution; only
  // returned to the recipient (absent on older servers).
  savedName?: string | null;
  fileSize: string;
  status: "completed" | "failed";
  failureReason: string | null;
  createdAt: string;
  counterpart: ApiUser | null;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}

async function req<T>(path: string, options: RequestInit = {}): Promise<T> {
  const native = nativeTokens !== null;
  const token = nativeTokens ? await nativeTokens.get() : null;
  const res = await fetch(API_URL + path, {
    ...options,
    credentials: native ? "omit" : "include",
    // Never serve an API response from the HTTP cache: these are per-user and
    // some are short-lived (the signaling token lasts 2 minutes). Firefox
    // heuristically cached the GET and replayed a stale token, which signaling
    // rejected as "Invalid token".
    cache: "no-store",
    headers: buildApiHeaders({
      native,
      token,
      hasBody: Boolean(options.body),
      headers: options.headers,
    }),
  });
  // A rejected session (expired, logged out, device revoked) must not leave a
  // dead token in the OS vault; the next request starts signed out.
  if (nativeTokens && res.status === 401) {
    await nativeTokens.clear();
    if (token) unauthorizedHandler?.();
  }
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw new ApiError(res.status, (data && data.error) || "request_failed");
  }
  return data as T;
}

type AuthResponse = { user: ApiUser; token?: string };

async function persistNativeToken(res: { token?: string }): Promise<void> {
  if (!nativeTokens) return;
  if (!res.token) throw new ApiError(500, "missing_token");
  await nativeTokens.set(res.token);
}

export const api = {
  // auth
  signup: async (b: { displayName: string; email: string; password: string }) => {
    const res = await req<AuthResponse>("/auth/signup", { method: "POST", body: JSON.stringify(b) });
    await persistNativeToken(res);
    return { user: res.user };
  },
  login: async (b: { email: string; password: string }) => {
    const res = await req<AuthResponse>("/auth/login", { method: "POST", body: JSON.stringify(b) });
    await persistNativeToken(res);
    return { user: res.user };
  },
  logout: async () => {
    if (!nativeTokens) return req<{ ok: true }>("/auth/logout", { method: "POST" });
    try {
      return await req<{ ok: true }>("/auth/logout", { method: "POST" });
    } catch {
      // Local sign-out must still work when the API is unreachable.
      return { ok: true } as const;
    } finally {
      await nativeTokens.clear();
    }
  },
  me: () => req<{ user: ApiUser }>("/auth/me"),
  wsToken: () => req<{ token: string }>("/auth/ws-token"),
  changePassword: (b: { currentPassword: string; newPassword: string }) =>
    req<{ ok: true }>("/auth/password", { method: "POST", body: JSON.stringify(b) }),
  setAccent: (accent: string) =>
    req<{ user: ApiUser }>("/auth/accent", { method: "POST", body: JSON.stringify({ accent }) }),

  // contacts
  listContacts: () => req<ContactsResponse>("/contacts"),
  addContact: (b: { userId?: string; email?: string }) =>
    req<{ contact: ContactEntry }>("/contacts", { method: "POST", body: JSON.stringify(b) }),
  deleteContact: (userId: string) =>
    req<{ ok: true }>(`/contacts/${userId}`, { method: "DELETE" }),

  // transfers / history
  listTransfers: () => req<{ transfers: ApiTransfer[] }>("/transfers"),
  createTransfer: (b: {
    recipientUserId?: string;
    fileName: string;
    fileSize: number | string;
    status: "completed" | "failed";
    failureReason?: string;
    clientTransferId?: string;
    selfSend?: boolean;
  }) => req<{ transfer: ApiTransfer }>("/transfers", { method: "POST", body: JSON.stringify(b) }),
  updateTransferSavedName: (clientTransferId: string, savedName: string) =>
    req<{ transfer: ApiTransfer }>(`/transfers/by-client/${encodeURIComponent(clientTransferId)}`, {
      method: "PATCH",
      body: JSON.stringify({ savedName }),
    }),
  deleteTransfer: (id: string) => req<{ ok: true }>(`/transfers/${id}`, { method: "DELETE" }),

  // device pairing — requesting side (fresh device)
  pairingRequest: (b: { platform?: string; label?: string }) =>
    req<{ code: string; expiresAt: string; claimSecret: string }>("/pairing/request", {
      method: "POST",
      body: JSON.stringify(b),
    }),
  pairingStatus: async (code: string, claimSecret: string) => {
    const res = await req<{
      status: "pending" | "approved" | "expired";
      user?: ApiUser;
      token?: string;
    }>(`/pairing/${code}/status`, { headers: { "x-pairing-secret": claimSecret } });
    // The claim response carries the session token in the body; native clients
    // keep it in the OS vault (the web build keeps using the httpOnly cookie).
    if (nativeTokens && res.status === "approved") {
      await persistNativeToken(res);
    }
    return res;
  },

  // device pairing — approving side (already signed in)
  pairingInfo: (code: string) =>
    req<{ requestedPlatform: string | null; createdAt: string; expiresAt: string }>(
      `/pairing/${code}/info`,
    ),
  pairingApprove: (b: { code: string; label?: string }) =>
    req<{ ok: true; device: { id: string; label: string } }>("/pairing/approve", {
      method: "POST",
      body: JSON.stringify(b),
    }),

  // linked devices
  listDevices: () => req<{ devices: ApiDevice[] }>("/devices"),
  renameDevice: (id: string, label: string) =>
    req<{ ok: true; label: string }>(`/devices/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ label }),
    }),
  revokeDevice: (id: string) => req<{ ok: true }>(`/devices/${id}/revoke`, { method: "POST" }),

  // private nickname for a contact (only I see it)
  renameContact: (userId: string, alias: string | null) =>
    req<{ ok: true; alias: string | null }>(`/contacts/${userId}`, {
      method: "PATCH",
      body: JSON.stringify({ alias }),
    }),
};

export interface ApiDevice {
  id: string;
  label: string;
  platform: string | null;
  createdAt: string;
  lastSeenAt: string;
  isCurrent: boolean;
}
