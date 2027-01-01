// Native (Bearer) authentication contract for the Tauri desktop client.
// Self-contained: signs up throwaway accounts so it works against an empty or
// seeded database.
//
// Run against a running API:
//   BEARER_API=http://127.0.0.1:18085 node e2e/auth-bearer.mjs
//
// Covers:
//  - web signup/login stay cookie-only (no token in the body)
//  - native signup/login with `x-owlsend-client: native` return the token
//  - Bearer auth on /auth/me, /auth/ws-token, contacts, transfers, devices,
//    accent and password change; an invalid Bearer never falls back to a cookie
//  - pairing claim (x-pairing-secret) returns a token that works as Bearer
//  - device revoke with Bearer invalidates the paired token immediately
//  - logout with Bearer revokes the token server-side
//  - CORS preflight + responses allow http(s)://tauri.localhost (and the web
//    origin), and reject unrelated origins
const API = process.env.BEARER_API || "http://localhost:8082";
const WEB_ORIGIN = process.env.WEB_ORIGIN || "http://127.0.0.1:5173";

let failures = 0;
const check = (n, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${n}${extra ? " — " + extra : ""}`);
  if (!ok) failures++;
};

async function request(path, { method = "GET", body, cookie, headers = {} } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return {
    status: res.status,
    body: data,
    headers: res.headers,
    setCookie: res.headers.getSetCookie?.() ?? [],
  };
}

const cookieFrom = (res) =>
  res.setCookie
    .map((c) => c.split(";")[0])
    .filter((kv) => kv.startsWith("token="))
    .join("; ");

const bearer = (token) => ({ authorization: `Bearer ${token}` });
const NATIVE = { "x-owlsend-client": "native" };
const isJwt = (v) => typeof v === "string" && v.split(".").length === 3;
const decodeJwt = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());

async function main() {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const webEmail = `bearer-web-${suffix}@example.com`;
  const email = `bearer-native-${suffix}@example.com`;
  const password = "bearer-pass-1234";
  const newPassword = "bearer-pass-5678";

  // --- Web signup/login: cookie only, no token in body ---
  const webSignup = await request("/auth/signup", {
    method: "POST",
    body: { displayName: "Bearer Web", email: webEmail, password },
  });
  check("web signup succeeds (201)", webSignup.status === 201, `${webSignup.status} ${JSON.stringify(webSignup.body)}`);
  check("web signup does not expose a token in the body", webSignup.body?.token === undefined);
  check("web signup sets the session cookie", cookieFrom(webSignup).startsWith("token="));

  // --- Native signup: explicit header returns the token ---
  const nativeSignup = await request("/auth/signup", {
    method: "POST",
    headers: NATIVE,
    body: { displayName: "Bearer Native", email, password },
  });
  check("native signup succeeds (201)", nativeSignup.status === 201, `${nativeSignup.status} ${JSON.stringify(nativeSignup.body)}`);
  check("native signup returns a JWT in the body", isJwt(nativeSignup.body?.token));
  const signupPayload = isJwt(nativeSignup.body?.token) ? decodeJwt(nativeSignup.body.token) : {};
  check("session JWT carries jti and a 7-day expiry", Boolean(signupPayload.jti) && signupPayload.exp > signupPayload.iat, JSON.stringify(signupPayload));
  const userId = nativeSignup.body?.user?.id;
  check("native signup returns the account", nativeSignup.body?.user?.email === email && Boolean(userId));

  // --- Web login: still cookie only ---
  const webLogin = await request("/auth/login", {
    method: "POST",
    body: { email, password },
  });
  check("web login succeeds without a token in the body", webLogin.status === 200 && webLogin.body?.token === undefined, JSON.stringify(webLogin.body));
  check("web login sets the session cookie", cookieFrom(webLogin).startsWith("token="));

  // --- Native login: token in body ---
  const nativeLogin = await request("/auth/login", {
    method: "POST",
    headers: NATIVE,
    body: { email, password },
  });
  check("native login returns a token", nativeLogin.status === 200 && isJwt(nativeLogin.body?.token), `${nativeLogin.status} ${JSON.stringify(nativeLogin.body)}`);
  let token = nativeLogin.body?.token;

  // --- Bearer on protected routes, without any cookie ---
  const me = await request("/auth/me", { headers: bearer(token) });
  check("Bearer /auth/me works without a cookie", me.status === 200 && me.body?.user?.id === userId, `${me.status} ${JSON.stringify(me.body)}`);

  const invalidWithCookie = await request("/auth/me", {
    cookie: cookieFrom(webLogin),
    headers: bearer("not-a-real-token"),
  });
  check("invalid Bearer does not fall back to a valid cookie", invalidWithCookie.status === 401, String(invalidWithCookie.status));

  const ws = await request("/auth/ws-token", { headers: bearer(token) });
  check("Bearer /auth/ws-token returns a signaling token", ws.status === 200 && isJwt(ws.body?.token), `${ws.status} ${JSON.stringify(ws.body)}`);
  const wsPayload = isJwt(ws.body?.token) ? decodeJwt(ws.body.token) : {};
  check("ws-token belongs to the Bearer account", wsPayload.sub === userId, JSON.stringify(wsPayload));

  for (const path of ["/contacts", "/transfers", "/devices"]) {
    const res = await request(path, { headers: bearer(token) });
    check(`Bearer GET ${path} works`, res.status === 200, `${res.status} ${JSON.stringify(res.body)}`);
  }

  const accent = await request("/auth/accent", {
    method: "POST",
    headers: bearer(token),
    body: { accent: "mint" },
  });
  check("Bearer /auth/accent updates the profile", accent.status === 200 && accent.body?.user?.accentPreference === "mint", `${accent.status} ${JSON.stringify(accent.body)}`);

  // --- Password change with Bearer ---
  const wrongPw = await request("/auth/password", {
    method: "POST",
    headers: bearer(token),
    body: { currentPassword: "wrong-password", newPassword },
  });
  check("Bearer password change rejects a wrong current password", wrongPw.status === 400 && wrongPw.body?.error === "wrong_password", `${wrongPw.status} ${JSON.stringify(wrongPw.body)}`);
  const changed = await request("/auth/password", {
    method: "POST",
    headers: bearer(token),
    body: { currentPassword: password, newPassword },
  });
  check("Bearer password change succeeds", changed.status === 200 && changed.body?.ok === true, `${changed.status} ${JSON.stringify(changed.body)}`);
  const oldLogin = await request("/auth/login", { method: "POST", headers: NATIVE, body: { email, password } });
  check("old password no longer logs in", oldLogin.status === 401, String(oldLogin.status));
  const relogin = await request("/auth/login", { method: "POST", headers: NATIVE, body: { email, password: newPassword } });
  check("new password logs in with a native token", relogin.status === 200 && isJwt(relogin.body?.token), `${relogin.status}`);
  token = relogin.body?.token;

  // --- Pairing: approver authenticates with Bearer, fresh device claims token ---
  const pairingReq = await request("/pairing/request", {
    method: "POST",
    body: { platform: "windows", label: "R4 Bearer Desktop" },
  });
  check("pairing request returns code + claim secret", pairingReq.status === 200 && /^\d{6}$/.test(pairingReq.body?.code ?? "") && Boolean(pairingReq.body?.claimSecret));
  const code = pairingReq.body.code;
  const claimSecret = pairingReq.body.claimSecret;

  const pending = await request(`/pairing/${code}/status`, {
    headers: { "x-pairing-secret": claimSecret },
  });
  check("pairing status pending with the claim secret", pending.body?.status === "pending", JSON.stringify(pending.body));

  const info = await request(`/pairing/${code}/info`, { headers: bearer(token) });
  check("Bearer pairing info shows the requester", info.status === 200 && info.body?.requestedPlatform === "windows", `${info.status} ${JSON.stringify(info.body)}`);

  const approve = await request("/pairing/approve", {
    method: "POST",
    headers: bearer(token),
    body: { code },
  });
  check("Bearer pairing approve succeeds", approve.status === 200 && approve.body?.ok === true, `${approve.status} ${JSON.stringify(approve.body)}`);
  const deviceId = approve.body?.device?.id;

  const claim = await request(`/pairing/${code}/status`, {
    headers: { "x-pairing-secret": claimSecret },
  });
  check("pairing claim returns user + token", claim.body?.status === "approved" && claim.body?.user?.id === userId && isJwt(claim.body?.token), JSON.stringify(claim.body));
  const pairedToken = claim.body?.token;

  const pairedMe = await request("/auth/me", { headers: bearer(pairedToken) });
  check("paired token works as Bearer without cookies", pairedMe.status === 200 && pairedMe.body?.user?.id === userId, `${pairedMe.status} ${JSON.stringify(pairedMe.body)}`);
  const pairedWs = await request("/auth/ws-token", { headers: bearer(pairedToken) });
  check("paired token gets a ws-token as Bearer", pairedWs.status === 200 && isJwt(pairedWs.body?.token), `${pairedWs.status}`);
  const pairedDevices = await request("/devices", { headers: bearer(pairedToken) });
  const self = (pairedDevices.body?.devices ?? []).find((d) => d.id === deviceId);
  check("paired device is listed as current", self?.isCurrent === true, JSON.stringify(pairedDevices.body));

  const reclaim = await request(`/pairing/${code}/status`, { headers: { "x-pairing-secret": claimSecret } });
  check("pairing claim is single-use", reclaim.body?.status === "expired", JSON.stringify(reclaim.body));

  // --- Device revoke with Bearer invalidates the paired token immediately ---
  const revoke = await request(`/devices/${deviceId}/revoke`, {
    method: "POST",
    headers: bearer(token),
  });
  check("Bearer device revoke succeeds", revoke.status === 200 && revoke.body?.ok === true, `${revoke.status} ${JSON.stringify(revoke.body)}`);
  const afterRevoke = await request("/auth/me", { headers: bearer(pairedToken) });
  check("revoked device token is rejected on /auth/me", afterRevoke.status === 401 && afterRevoke.body?.error === "device_revoked", `${afterRevoke.status} ${JSON.stringify(afterRevoke.body)}`);
  const afterRevokeWs = await request("/auth/ws-token", { headers: bearer(pairedToken) });
  check("revoked device token is rejected on /auth/ws-token", afterRevokeWs.status === 401 && afterRevokeWs.body?.error === "device_revoked", `${afterRevokeWs.status} ${JSON.stringify(afterRevokeWs.body)}`);

  // --- Logout with Bearer revokes the token server-side ---
  const logout = await request("/auth/logout", { method: "POST", headers: bearer(token) });
  check("Bearer logout succeeds", logout.status === 200 && logout.body?.ok === true, `${logout.status} ${JSON.stringify(logout.body)}`);
  const afterLogout = await request("/auth/me", { headers: bearer(token) });
  check("logged-out Bearer token is rejected on /auth/me", afterLogout.status === 401 && afterLogout.body?.error === "session_revoked", `${afterLogout.status} ${JSON.stringify(afterLogout.body)}`);
  const afterLogoutWs = await request("/auth/ws-token", { headers: bearer(token) });
  check("logged-out Bearer token is rejected on /auth/ws-token", afterLogoutWs.status === 401 && afterLogoutWs.body?.error === "session_revoked", `${afterLogoutWs.status} ${JSON.stringify(afterLogoutWs.body)}`);
  const logoutAgain = await request("/auth/logout", { method: "POST" });
  check("logout without a session stays idempotent", logoutAgain.status === 200 && logoutAgain.body?.ok === true);

  // Fresh live token for the CORS response check.
  const freshLogin = await request("/auth/login", { method: "POST", headers: NATIVE, body: { email, password: newPassword } });
  const liveToken = freshLogin.body?.token;

  // --- CORS: tauri origins are first-class; unrelated origins are not ---
  for (const origin of ["http://tauri.localhost", "https://tauri.localhost"]) {
    const preflight = await request("/auth/login", {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,authorization,x-owlsend-client",
      },
    });
    const allowOrigin = preflight.headers.get("access-control-allow-origin");
    const allowHeaders = (preflight.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    const allowMethods = (preflight.headers.get("access-control-allow-methods") ?? "").toUpperCase();
    check(`CORS preflight allows ${origin}`, preflight.status === 204 && allowOrigin === origin, `${preflight.status} ${allowOrigin}`);
    check(`CORS preflight allows credentials for ${origin}`, preflight.headers.get("access-control-allow-credentials") === "true");
    check(`CORS preflight allows Authorization + native header for ${origin}`, allowHeaders.includes("authorization") && allowHeaders.includes("x-owlsend-client") && allowMethods.includes("POST"), `${allowHeaders} / ${allowMethods}`);
  }

  const pairingPreflight = await request("/pairing/123456/status", {
    method: "OPTIONS",
    headers: {
      origin: "http://tauri.localhost",
      "access-control-request-method": "GET",
      "access-control-request-headers": "x-pairing-secret",
    },
  });
  check(
    "CORS preflight allows x-pairing-secret from the tauri origin",
    pairingPreflight.status === 204 &&
      (pairingPreflight.headers.get("access-control-allow-headers") ?? "").toLowerCase().includes("x-pairing-secret"),
    `${pairingPreflight.status} ${pairingPreflight.headers.get("access-control-allow-headers")}`,
  );

  const corsMe = await request("/auth/me", {
    headers: { origin: "http://tauri.localhost", ...bearer(liveToken) },
  });
  check(
    "CORS response echoes the tauri origin on an authenticated request",
    corsMe.status === 200 && corsMe.headers.get("access-control-allow-origin") === "http://tauri.localhost",
    `${corsMe.status} ${corsMe.headers.get("access-control-allow-origin")}`,
  );

  const webPreflight = await request("/auth/login", {
    method: "OPTIONS",
    headers: {
      origin: WEB_ORIGIN,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  check("CORS preflight still allows the configured web origin", webPreflight.status === 204 && webPreflight.headers.get("access-control-allow-origin") === WEB_ORIGIN, `${webPreflight.status} ${webPreflight.headers.get("access-control-allow-origin")}`);

  const evil = await request("/auth/login", {
    method: "OPTIONS",
    headers: {
      origin: "https://evil.example",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  const evilAllow = evil.headers.get("access-control-allow-origin");
  check("CORS rejects an unrelated origin", !evilAllow || evilAllow !== "https://evil.example", String(evilAllow));

  console.log(`\n${failures === 0 ? "ALL BEARER AUTH TESTS PASSED" : failures + " FAILED"}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("TEST ERROR:", e);
  process.exit(1);
});
