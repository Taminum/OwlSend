# OwlSend

Send files directly between two browsers over an encrypted WebRTC data channel.
Files never touch a server in direct P2P mode — the signaling server only helps
the two peers find each other, then gets out of the way.

Two ways to send:

- **One-time code** — no account needed. Share an 8-character code (or a QR) and
  the transfer runs browser-to-browser.
- **To a contact** — sign in, add contacts, and send with no code at all. Contact
  rows show live per-contact online status, and you can select several contacts
  and send the same files to all of them.

Folders transfer as a whole tree, incoming files raise a notification you can
preview in place, and there's an Electron desktop shell for native folder saves.

## How it works

```
Browser A  ──create room──▶  Signaling server  ◀──join code──  Browser B
   │                         (SDP/ICE relay only)                   │
   └───────────── encrypted RTCDataChannel (files) ────────────────┘
```

1. One peer **creates a room** and gets a short code (8 chars, unambiguous
   alphabet — no `0/O/1/l`). A QR code encodes a join URL for phone-to-laptop.
2. The other peer **joins with the code** (or scans the QR).
3. The signaling server introduces them (exchanges WebRTC SDP offers/answers and
   ICE candidates) and then relays nothing else — it never sees file data or
   filenames.
4. Files stream peer-to-peer in 64KB chunks over a DTLS-encrypted data channel,
   with backpressure handling so large (multi-GB) transfers don't blow up memory.

## Repo layout (pnpm workspace)

```
packages/
  shared      protocol types, room-code + chunk constants — pure TS, no DOM/Node
  signaling   Node + ws server: room codes, SDP/ICE relay, contact presence
  api         Fastify + Prisma + Postgres: accounts, contacts, transfer history
  web         React + Vite app
  desktop     Electron shell around the web app (native folder saves)
  desktop-tauri  Tauri 2 Windows shell (bundled web UI, native saves, tray)
```

## Local development

```bash
pnpm install

# Terminal 1 — signaling server on ws://localhost:8080
pnpm dev:signaling

# Terminal 2 — web app on http://localhost:5173
pnpm dev:web
```

`pnpm dev:signaling` starts in development mode and works out of the box for
code-based transfers: if `JWT_SECRET` / `INTERNAL_SECRET` are unset it generates
ephemeral random secrets for that process and logs a warning. To use accounts,
contacts or pairing in local dev, set the same strong secrets on both services
(the API's `INTERNAL_API_SECRET` must match signaling's `INTERNAL_SECRET`), e.g.:

```bash
export JWT_SECRET=$(openssl rand -hex 32)
export INTERNAL_SECRET=$(openssl rand -hex 32)
export INTERNAL_API_SECRET=$INTERNAL_SECRET
```

Open the app in two tabs (or two devices on the same network): create a room in
one, join with the code in the other, then drag a file onto the drop zone.

## Run the whole stack in Docker

Brings up Postgres, the API, the signaling server, and the web app together:

```bash
docker compose up --build          # add -d to run in the background
```

Then open **http://localhost:5173**. Ports: web `5173`, api `8081`,
signaling `8080`, postgres `5432`.

Notes:
- The web image inlines `VITE_API_URL` / `VITE_SIGNALING_URL` at build time, so
  they point at the host ports (`localhost:8081` / `ws://localhost:8080`). If you
  serve from another host, change the `web` build args in `docker-compose.yml`
  and rebuild.
- The API applies migrations on start (`prisma migrate deploy`).
- To test a **contact-to-contact** transfer you need two separate browsers (or a
  normal + incognito window) — the session cookie is per-browser. Anonymous
  code-based transfer works fine across two tabs.
- Telegram login is hidden unless you set `TELEGRAM_BOT_TOKEN` (api service) and
  the `VITE_TELEGRAM_BOT_USERNAME` build arg (web service) — both are commented
  placeholders in `docker-compose.yml`.
- `docker compose down` stops it; add `-v` to also wipe the database volume.

## Install on a server (one command)

On a fresh Debian/Ubuntu VPS with a domain pointed at it:

```bash
curl -fsSL https://raw.githubusercontent.com/Taminum/OwlSend/master/deploy/install.sh | sudo bash -s -- --domain send.example.com --email you@example.com
```

That installs Docker if it's missing, clones the repo to `/opt/owlsend`,
generates the secrets, and starts the stack behind Caddy with automatic HTTPS —
**including a TURN relay**, so transfers also work for peers behind symmetric
NAT (mobile networks, corporate wifi), where a direct connection is impossible.

What it sets up:

- Everything on **one origin** — `/` is the app, `/api/*` the API, `/ws` the
  signaling socket. This isn't cosmetic: the session cookie is `SameSite=Lax`,
  so a browser would not attach it to requests aimed at a separate `api.*` host.
- Only Caddy publishes web ports. Postgres, the API and signaling stay on the
  internal Docker network; coturn uses host networking because a relay needs a
  wide UDP range.
- `JWT_SECRET`, the internal secret, the database password and the TURN secret
  are random per install and written to `.env` (mode 600).

Re-running the installer updates to the latest commit and **keeps existing
secrets** — regenerating them would sign everyone out and lock the API out of
its own database.

Useful options: `--branch`, `--dir`, `--telegram-bot` + `--telegram-token`,
`--public-ip`, `--turn-ports`, and `--turn-url` / `--turn-user` / `--turn-pass`
to use an external relay instead of the built-in one. Run with `--help` for the
full list. Every flag also works as an environment variable.

Ports to open, if your host has a cloud firewall on top of the server's own:
`80/tcp`, `443/tcp+udp`, `3478/tcp+udp`, and `49160-49200/udp` for relayed
media.

Manage it afterwards:

```bash
cd /opt/owlsend && docker compose -f docker-compose.prod.yml logs -f
```

## Sending folders

Drop a folder (or use "send a folder") and the whole tree transfers as one unit,
with a manifest so the receiver shows "N of M files" progress. How it lands on
the receiving side depends on the environment:

- **Desktop app (Electron):** writes the real folder tree to a directory you pick
  — no browser limits.
- **Chromium browsers:** "Save to folder" uses the File System Access API to
  write the real tree; or download a `.zip`.
- **Firefox / Safari:** downloads a single `.zip` (they can't write folders from
  a web page). Empty subfolders are skipped.

## Windows desktop app (Tauri 2)

The next-generation Windows client lives in `packages/desktop-tauri` — a small
Tauri 2 shell around the same web UI with native file/folder saves, tray,
notifications and streaming writes. The Electron shell below stays available
until the Tauri client reaches feature parity.

### Install

Download the latest installer from
[GitHub Releases](https://github.com/Taminum/OwlSend/releases/latest):

- `OwlSend_<version>_x64-setup.exe` — **online installer (recommended)**, about
  2 MB; downloads Microsoft's WebView2 Runtime bootstrapper only if the runtime
  is missing.
- `OwlSend_<version>_x64-setup-offline.exe` — **offline installer** for machines
  without internet; bundles the WebView2 Runtime installer (~290 MB).
- `OwlSend_<version>_x64-portable.zip` — portable `OwlSend.exe`, no installer
  (WebView2 Runtime must already be present).

**Requirements:** Windows 10 (1809 or newer) or Windows 11, x64, and Microsoft
Edge WebView2 Runtime (preinstalled on Windows 11 and current Windows 10; the
online installer fetches it when missing).

The installer is per-user and needs no administrator rights: it installs to
`%LOCALAPPDATA%\OwlSend`, adds an **OwlSend** shortcut to the Start Menu (and
optionally the Desktop) and an "OwlSend" entry to Apps & features.

**Update:** run the newer installer over the installed version — settings and
app data are kept.

**Uninstall:** Apps & features → OwlSend → Uninstall, or
`%LOCALAPPDATA%\OwlSend\uninstall.exe`. Tick **Delete the application data** to
also remove `%APPDATA%\com.owlsend.desktop` and
`%LOCALAPPDATA%\com.owlsend.desktop` (silent clean uninstall:
`uninstall.exe /S /DELETEAPPDATA`). Uninstall also removes the Start with
Windows entry and the `owlsend://` protocol handler when it points at the
installed app.

**SmartScreen:** the installers are not code-signed yet, so Windows may show
"Windows protected your PC". Choose **More info → Run anyway** only for files
downloaded from this repository and verify the SHA-256 against `SHA256SUMS.txt`
attached to the release. Code signing is a later step.

Building from source, installer variants, silent flags and the release process
are documented in [`packages/desktop-tauri/README.md`](packages/desktop-tauri/README.md).

## Desktop app (Electron)

`packages/desktop` is a thin Electron shell — the entire web app runs inside it
unmodified, plus native folder handling.

```bash
# with the web app running (dev on :5173 or Docker), from the repo root:
pnpm --filter @owlsend/desktop start          # loads http://localhost:5173
# point at another instance:
OWLSEND_URL=https://your-host pnpm --filter @owlsend/desktop start
```

The renderer detects the shell via `window.owlsend` and unlocks native folder
save (`fs`-backed) on receive. Packaging a Windows installer:
`pnpm --filter @owlsend/desktop dist` (electron-builder → NSIS). Unsigned installers
trigger a SmartScreen warning — code signing is a later step.

## Production build

```bash
pnpm build           # builds every package
# or individually:
pnpm --filter @owlsend/web build         # static site → packages/web/dist
pnpm --filter @owlsend/signaling build   # bundled server → packages/signaling/dist/server.js
```

## Configuration (web)

Copy `packages/web/.env.example` to `packages/web/.env` and set:

| Variable                | Purpose                                                        |
| ----------------------- | -------------------------------------------------------------- |
| `VITE_SIGNALING_URL`    | WebSocket URL of the signaling server (`wss://` in production) |
| `VITE_STUN_URL`         | STUN server (defaults to Google public STUN)                   |
| `VITE_TURN_URL`         | TURN relay URL(s), comma-separated — *override, see below*      |
| `VITE_TURN_USERNAME`    | TURN username                                                  |
| `VITE_TURN_CREDENTIAL`  | TURN credential                                                |

### Server configuration (signaling + API)

The signaling server reads:

| Variable                  | Purpose                                                                                   |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| `PORT`                    | Listen port (default `8080`)                                                              |
| `NODE_ENV`                | Set to `production` on a real deployment; production **refuses to start** without strong, non-default secrets |
| `JWT_SECRET`              | Must match the API's `JWT_SECRET`; at least 32 chars, not a known default, in production   |
| `INTERNAL_SECRET`         | Must match the API's `INTERNAL_API_SECRET`; same strength rules in production              |
| `API_INTERNAL_URL`        | API base URL for internal calls (default `http://localhost:8081`)                         |
| `ALLOWED_ORIGINS`         | Comma-separated browser origins allowed to open the WebSocket (dev defaults to localhost:5173/4173/8080; set e.g. `https://your-domain` in production) |
| `TRUSTED_PROXIES`         | Comma-separated proxy IPs/CIDRs whose `X-Forwarded-For` is trusted (prod compose defaults to Docker private ranges) |
| `MAX_ROOMS`, `MAX_SOCKETS`, `MAX_SOCKETS_PER_IP` | Room/connection limits (defaults `1000`, `5000`, `30`)                         |
| `PRESENCE_TTL_MS`, `PRESENCE_CHECK_INTERVAL_MS` | Authenticated presence session lifetime (default 30 min) and re-check interval (60 s) |

In development (`NODE_ENV` not `production`), missing `JWT_SECRET` /
`INTERNAL_SECRET` are replaced by per-process ephemeral secrets with a warning
so local code-room transfers still work without any env. Never run production
with those ephemeral secrets — the API and signaling won't share them, and
anyone could forge tokens if a default were used.

The API reads `PORT` (default `8081`), `DATABASE_URL`, `WEB_ORIGIN`,
`COOKIE_SECURE`, `JWT_SECRET`, `INTERNAL_API_SECRET`, `STUN_URL`, `TURN_SECRET`,
`TURN_URLS`, `TURN_TTL` (credential lifetime in seconds, default `900` — 15 min),
and `TRUSTED_PROXIES` (same format as signaling; set when running behind
Caddy/another reverse proxy so `request.ip` is the real client).

### How the relay is authenticated

By default the app does **not** take TURN credentials from the build. It asks
`GET /turn-credentials` at runtime and the API mints a short-lived one using
coturn's shared-secret scheme: the username is an expiry timestamp, the password
is `base64(HMAC-SHA1(TURN_SECRET, username))`.

The reason is that anything compiled into the bundle is public. A fixed TURN
password in public JavaScript is an open relay — anyone who reads the page
source gets free bandwidth on your server. A derived credential expires on its
own, and the secret itself never leaves the server.

Set `TURN_SECRET` + `TURN_URLS` on the API to enable it (the installer does).
The `VITE_TURN_*` build vars still take precedence when set, for deployments
pointed at a hosted provider that issues its own long-lived credentials.

The endpoint is intentionally unauthenticated — code-based transfers have no
account and need the relay too — so it is rate-limited per real client IP (and
per session when a valid session is present). Credentials expire after
`TURN_TTL` seconds (default 15 minutes).

## Deploy

For a single VPS, use the one-command installer above — it covers everything in
this section, TURN included. What follows is for splitting the pieces across
hosting providers.

- **web** — static build (`packages/web/dist`) → Cloudflare Pages / Vercel /
  Netlify. Set the `VITE_*` env vars at build time.
- **signaling** — a long-lived process holding WebSocket connections, so **not**
  a serverless function. Use Fly.io / Render / a small VPS. A Dockerfile is
  provided:

  ```bash
  # build context is the repo root
  docker build -f packages/signaling/Dockerfile -t owlsend-signaling .
  docker run -p 8080:8080 \
    -e JWT_SECRET="$(openssl rand -hex 32)" \
    -e INTERNAL_SECRET="$(openssl rand -hex 32)" \
    -e ALLOWED_ORIGINS="https://your-domain" \
    -e API_INTERNAL_URL="https://your-api-internal" \
    owlsend-signaling
  ```

  The image sets `NODE_ENV=production`, so it exits with an error if
  `JWT_SECRET` / `INTERNAL_SECRET` are missing, short or known defaults. Pass
  the same `JWT_SECRET` to the API and keep `INTERNAL_SECRET` equal to the API's
  `INTERNAL_API_SECRET`.

- **TURN** (for the fraction of users behind symmetric NATs where direct P2P
  can't be established) — the installer runs [coturn](https://github.com/coturn/coturn)
  for you; see `docker-compose.prod.yml` for the exact configuration if you're
  standing one up by hand. Note the `denied-peer-ip` ranges there: a relay that
  will forward into private address space is an open proxy into your own network,
  including the cloud metadata service at `169.254.169.254`. Alternatively point
  the app at a hosted provider with the `VITE_TURN_*` vars. Missing TURN is the
  single most common reason a WebRTC transfer silently fails for some users, so
  don't skip it for a real deployment.

## Privacy model

- **Direct P2P (default):** files flow browser-to-browser over an encrypted data
  channel. The signaling server sees only connection-setup metadata.
- **TURN relay (when direct fails):** media is relayed through the TURN server,
  but it stays DTLS-encrypted end-to-end — the relay forwards ciphertext, it does
  not decrypt files.
