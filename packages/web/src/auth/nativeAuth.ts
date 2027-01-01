// Native (Tauri) session transport helpers. The bundled Tauri shell can't use
// the web app's httpOnly cookie (cross-site request), so it authenticates with
// an Authorization: Bearer token kept in the Windows Credential Manager via
// window.owlsend.credentials. Everything here is DOM-free so unit tests can
// exercise it under Node; the browser build never takes the native path.

export const NATIVE_CLIENT_HEADER = "x-owlsend-client";
export const NATIVE_CLIENT_VALUE = "native";

export interface NativeCredentialStore {
  get(server: string): Promise<string | null>;
  set(server: string, token: string): Promise<void>;
  delete(server: string): Promise<void>;
}

export interface NativeBridgeLike {
  isDesktop?: boolean;
  isTauri?: boolean;
  __tauriSpike?: boolean;
  credentials?: Partial<NativeCredentialStore>;
}

// Electron also exposes window.owlsend with isDesktop: true, but it loads the
// web app from the server origin and uses the cookie session. Only the Tauri
// shell (isTauri / __tauriSpike) with the native credential bridge switches to
// Bearer auth.
export function isTauriNative(native: NativeBridgeLike | undefined): boolean {
  if (!native?.isDesktop) return false;
  if (!native.isTauri && !native.__tauriSpike) return false;
  const store = native.credentials;
  return Boolean(
    store &&
      typeof store.get === "function" &&
      typeof store.set === "function" &&
      typeof store.delete === "function",
  );
}

export function getNativeCredentialStore(
  win: { owlsend?: NativeBridgeLike } | undefined,
): NativeCredentialStore | null {
  const native = win?.owlsend;
  return native && isTauriNative(native) ? (native.credentials as NativeCredentialStore) : null;
}

export interface ApiHeaderOptions {
  native: boolean;
  token: string | null;
  hasBody: boolean;
  headers?: HeadersInit;
}

export function buildApiHeaders(options: ApiHeaderOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (options.hasBody) headers["Content-Type"] = "application/json";
  if (options.native) {
    headers[NATIVE_CLIENT_HEADER] = NATIVE_CLIENT_VALUE;
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
  }
  if (options.headers) {
    const extra = new Headers(options.headers);
    extra.forEach((value, key) => {
      headers[key] = value;
    });
  }
  return headers;
}

// In-memory view of the per-server token stored by the native shell. The token
// itself never touches localStorage/sessionStorage; the OS credential vault is
// the only persistent copy.
export class NativeTokenStore {
  private cached: string | null | undefined = undefined;
  private readonly store: NativeCredentialStore;
  private readonly server: string;

  constructor(store: NativeCredentialStore, server: string) {
    this.store = store;
    this.server = server;
  }

  async get(): Promise<string | null> {
    if (this.cached !== undefined) return this.cached;
    try {
      const token = await this.store.get(this.server);
      this.cached = typeof token === "string" && token.length > 0 ? token : null;
    } catch {
      this.cached = null;
    }
    return this.cached;
  }

  async set(token: string): Promise<void> {
    await this.store.set(this.server, token);
    this.cached = token;
  }

  async clear(): Promise<void> {
    this.cached = null;
    try {
      await this.store.delete(this.server);
    } catch {
      /* best-effort: the in-memory token is already dropped */
    }
  }
}
