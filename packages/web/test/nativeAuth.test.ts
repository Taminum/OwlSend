// Native (Tauri) auth transport: detection, header construction and the
// per-server credential cache. Browser/Electron must stay on the cookie path.
import test from "node:test";
import assert from "node:assert/strict";
import {
  buildApiHeaders,
  getNativeCredentialStore,
  isTauriNative,
  NativeTokenStore,
  type NativeCredentialStore,
} from "../src/auth/nativeAuth.ts";

function memoryStore(): NativeCredentialStore & { data: Map<string, string>; calls: string[] } {
  const data = new Map<string, string>();
  const calls: string[] = [];
  return {
    data,
    calls,
    async get(server) {
      calls.push(`get:${server}`);
      return data.get(server) ?? null;
    },
    async set(server, token) {
      calls.push(`set:${server}`);
      data.set(server, token);
    },
    async delete(server) {
      calls.push(`delete:${server}`);
      data.delete(server);
    },
  };
}

test("only the Tauri bridge with credential commands switches to Bearer auth", () => {
  const creds = memoryStore();
  assert.equal(isTauriNative(undefined), false);
  // Electron loads the web app from the server origin and uses the cookie.
  assert.equal(isTauriNative({ isDesktop: true }), false);
  assert.equal(isTauriNative({ isDesktop: true, __tauriSpike: true }), false);
  assert.equal(isTauriNative({ isDesktop: true, isTauri: true, credentials: creds }), true);
  assert.equal(isTauriNative({ isDesktop: true, __tauriSpike: true, credentials: creds }), true);
  assert.equal(getNativeCredentialStore({ owlsend: { isDesktop: true } }), null);
  assert.equal(getNativeCredentialStore({ owlsend: { isDesktop: true, isTauri: true, credentials: creds } }), creds);
});

test("web headers stay cookie-only (no Authorization, no native header)", () => {
  const headers = buildApiHeaders({
    native: false,
    token: "should-not-be-sent",
    hasBody: true,
    headers: { "x-pairing-secret": "secret" },
  });
  assert.equal(headers["Content-Type"], "application/json");
  assert.equal(headers["x-pairing-secret"], "secret");
  assert.equal(headers.Authorization, undefined);
  assert.equal(headers["x-owlsend-client"], undefined);
});

test("native headers attach Bearer + native client marker", () => {
  const withToken = buildApiHeaders({
    native: true,
    token: "h.p.s",
    hasBody: true,
    headers: { "x-pairing-secret": "secret" },
  });
  assert.equal(withToken.Authorization, "Bearer h.p.s");
  assert.equal(withToken["x-owlsend-client"], "native");
  assert.equal(withToken["Content-Type"], "application/json");
  assert.equal(withToken["x-pairing-secret"], "secret");

  const noToken = buildApiHeaders({ native: true, token: null, hasBody: false });
  assert.equal(noToken.Authorization, undefined);
  assert.equal(noToken["x-owlsend-client"], "native");
});

test("native token store reads once, writes and clears per server", async () => {
  const store = memoryStore();
  const tokens = new NativeTokenStore(store, "https://send.example/api");
  assert.equal(await tokens.get(), null);
  await tokens.set("token-a");
  assert.equal(store.data.get("https://send.example/api"), "token-a");
  assert.equal(await tokens.get(), "token-a");

  const before = store.calls.length;
  await tokens.get();
  assert.equal(store.calls.length, before, "cached token is not re-read on every request");

  await tokens.clear();
  assert.equal(store.data.has("https://send.example/api"), false);
  assert.equal(await tokens.get(), null);
});

test("tokens are isolated between servers", async () => {
  const store = memoryStore();
  const a = new NativeTokenStore(store, "http://127.0.0.1:8092");
  const b = new NativeTokenStore(store, "http://127.0.0.1:8093");
  await a.set("token-a");
  await b.set("token-b");
  assert.equal(await a.get(), "token-a");
  assert.equal(await b.get(), "token-b");
  await a.clear();
  assert.equal(await b.get(), "token-b");
  assert.equal(store.data.has("http://127.0.0.1:8093"), true);
});

test("unreadable credential store degrades to signed out instead of throwing", async () => {
  const broken: NativeCredentialStore = {
    async get() {
      throw new Error("vault unavailable");
    },
    async set() {},
    async delete() {
      throw new Error("vault unavailable");
    },
  };
  const tokens = new NativeTokenStore(broken, "https://send.example/api");
  assert.equal(await tokens.get(), null);
  await tokens.clear();
});
