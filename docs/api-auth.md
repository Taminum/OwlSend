# API authentication: web cookies and native Bearer sessions

The web client signs in with the httpOnly `token` cookie (`SameSite=Lax`,
`Secure` when `COOKIE_SECURE=true`). That cookie is not sent by the bundled
Tauri shell (`http://tauri.localhost` → API is cross-site), so native clients
use `Authorization: Bearer <token>` instead. Cookie policy is unchanged.

## Obtaining a session token

### Email + password (signup / login)

Send the explicit native-client header to receive the token in the body:

```http
POST /auth/signup
POST /auth/login
x-owlsend-client: native
content-type: application/json

{ ... }
```

Response (native): `{ "user": { ... }, "token": "<jwt>" }`.
Without the header the response is `{ "user": { ... } }` plus `Set-Cookie: token=...`
(the web client never sees the token in JavaScript).

### Pairing a new device

1. Fresh device: `POST /pairing/request` `{ platform, label }` →
   `{ code, expiresAt, claimSecret }`.
2. Approving device (already signed in, cookie or Bearer):
   `GET /pairing/:code/info`, then `POST /pairing/approve` `{ code, label? }`.
3. Fresh device polls `GET /pairing/:code/status` with
   `x-pairing-secret: <claimSecret>`. When approved, the single-use response is
   `{ status: "approved", user, token }`. Polling without the secret always
   answers `{ status: "expired" }`.

## Token shape and lifetime

HS256 JWT valid for 7 days (`exp`/`iat`), claims:

- `sub` — user id
- `did` — paired device id (only for pairing sessions)
- `jti` — unique session id used for logout revocation

`GET /auth/ws-token` returns a separate 2-minute signaling token; it is
presented in the signaling WebSocket `auth` message.

## Using the token

Send `Authorization: Bearer <token>` on every protected route:
`/auth/me`, `/auth/ws-token`, `/auth/password`, `/auth/accent`, `/contacts*`,
`/transfers*`, `/devices*`, `/pairing/:code/info`, `/pairing/approve`.
When both an `Authorization` header and a cookie are present, the header wins
(an invalid Bearer token never falls back to a valid cookie).

401 error codes: `unauthorized` (missing/invalid/expired token),
`session_revoked` (logged out), `device_revoked` (paired device removed).
Native clients clear their stored token on any 401.

## Logout and revocation

- `POST /auth/logout` (cookie or Bearer) clears the cookie and, when a valid
  session token is presented, records its `jti` in `revoked_tokens` until the
  token's natural expiry. The token is rejected immediately afterwards with
  `401 session_revoked`. The call is idempotent.
- `POST /devices/:id/revoke` (cookie or Bearer) sets `revokedAt` on the device;
  its paired session is rejected on the next request with
  `401 device_revoked`. Logout and device revocation are independent: signing
  out on a paired device does not remove the device from the account.

## CORS

`WEB_ORIGIN` accepts a comma-separated list of web origins (credentials
allowed). The bundled Tauri origins `http://tauri.localhost` and
`https://tauri.localhost` are always added to the allowlist. Preflight reflects
the requested headers (`authorization`, `x-owlsend-client`, `x-pairing-secret`,
`content-type`). Unrelated origins receive no `Access-Control-Allow-Origin`.

## Desktop token storage

The Tauri shell (`packages/desktop-tauri`) stores the token in the Windows
Credential Manager as a Generic credential:

- target: `owlsend.auth:<canonical server base URL>`
- canonical server: `http(s)://host[:port][/path]`, lowercased scheme/host,
  default port and trailing slash removed, no query/fragment/userinfo
- different servers get separate entries; logout and 401 delete the entry

Rust commands (`credentials_get`, `credentials_set`, `credentials_delete`) are
exposed to the bundled origin through `window.owlsend.credentials`. Tokens are
never written to localStorage/sessionStorage, files or logs.
