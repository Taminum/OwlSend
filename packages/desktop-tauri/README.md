# @owlsend/desktop-tauri — OwlSend for Windows (Tauri 2)

Windows desktop client for OwlSend, built with Tauri 2 and Microsoft Edge
WebView2. It bundles the React web UI (`packages/web/dist`) as a trusted app
origin (`http://tauri.localhost`), reuses the existing signaling/API/TURN stack
and transfer protocol, and adds native Windows integration: streaming
file/folder saves, native dialogs, tray, notifications, autostart, deep links,
single instance and close-to-tray. See
`docs/adr/0001-desktop-tauri-vs-electron.md` for measurements, security notes
and the decision record; Electron (`packages/desktop`) remains the shipping
client until the Tauri client reaches feature parity.

## Requirements

**Running the app**

- Windows 10 1809+ or Windows 11, x64.
- Microsoft Edge WebView2 Runtime (Evergreen). It ships with Windows 11 and
  current Windows 10. If it is missing, the online installer downloads
  Microsoft's bootstrapper and installs it; the offline installer embeds the
  WebView2 Runtime installer and needs no internet connection.

**Building**

- Node.js 24 and pnpm 10 (`pnpm install` at the repo root).
- Rust stable (MSVC toolchain) with the Visual Studio C++ build tools.
- Windows x64 host (NSIS installers are built on Windows).
- Internet access on the first build: Tauri downloads NSIS and, for the offline
  installer, the Microsoft WebView2 Runtime installer (~295 MB). Both are
  cached under `%LOCALAPPDATA%\tauri`.

## Building installers

From the repo root:

```bash
pnpm install
pnpm --filter @owlsend/desktop-tauri build:installers
```

This builds the web bundle and writes all distributables plus checksums to
`packages/desktop-tauri/dist/`:

| File | Description |
| --- | --- |
| `OwlSend_<version>_x64-setup.exe` | Online installer — WebView2 `downloadBootstrapper` (primary, ~2 MB). |
| `OwlSend_<version>_x64-setup-offline.exe` | Offline installer — WebView2 `offlineInstaller` embedded (~290 MB). |
| `OwlSend_<version>_x64-portable.zip` | Portable no-install `OwlSend.exe` + `README.txt`. |
| `SHA256SUMS.txt` | `sha256sum -c` compatible checksums. |

Individual variants:

```bash
pnpm --filter @owlsend/desktop-tauri build:web
pnpm --filter @owlsend/desktop-tauri build:online
pnpm --filter @owlsend/desktop-tauri build:offline
```

`build:online` uses `src-tauri/tauri.conf.json` (WebView2
`downloadBootstrapper`). `build:offline` merges
`src-tauri/tauri.offline.conf.json` on top of it
(`tauri build --config src-tauri/tauri.offline.conf.json`), switching
`bundle.windows.webviewInstallMode` to `offlineInstaller`. Both variants share
the same NSIS settings, icons, identifier and version.

The bundled web UI is built from `packages/web` with the current environment:
set `VITE_API_URL` and `VITE_SIGNALING_URL` (CI reads the repository variables
`OWLSEND_API_URL` and `OWLSEND_SIGNALING_URL`) to bake the server endpoints
into the bundle; if they are unset, the first launch shows the server setup
screen and the address can be changed later in Settings. `CARGO_TARGET_DIR`
can point the Rust build at another drive.

### Versioning

The Tauri package version is kept in sync in these files and checked by
`scripts/check-version.mjs` (also run by CI, including the tag check):

- `packages/desktop-tauri/package.json`
- `packages/desktop-tauri/src-tauri/tauri.conf.json`
- `packages/desktop-tauri/src-tauri/Cargo.toml`
- `packages/desktop-tauri/src-tauri/Cargo.lock` (`owlsend-desktop-tauri` entry)

It is currently **0.4.0**, the Tauri desktop release line. Bump all of them
together before pushing a release tag; the tag must be `v<version>`. The
Electron package (`packages/desktop`) keeps its own `0.3.0` line while both
clients ship in parallel and is not checked by this script.

## Install, update, uninstall

- **Install:** run `OwlSend_<version>_x64-setup.exe` (or the `-offline` build).
  Per-user install (`installMode: "currentUser"`), no administrator rights and
  no UAC prompt. Files go to `%LOCALAPPDATA%\OwlSend`; the installer creates a
  Start Menu shortcut (`OwlSend`), offers a Desktop shortcut on the finish page
  (created automatically in silent mode unless `/NS` is passed) and registers
  an "OwlSend" entry in Apps & features under `HKCU`.
  Silent install: `OwlSend_<version>_x64-setup.exe /S` (`/NS` skips shortcuts,
  `/D=<dir>` selects the install directory).
- **Update:** run the newer installer over the installed version. The NSIS
  installer detects the existing installation and updates it in place while
  keeping settings and app data (silent: `/S /UPDATE`).
- **Uninstall:** Apps & features → OwlSend → Uninstall, or
  `%LOCALAPPDATA%\OwlSend\uninstall.exe`. Tick **Delete the application data**
  to also remove `%APPDATA%\com.owlsend.desktop` (settings) and
  `%LOCALAPPDATA%\com.owlsend.desktop` (WebView2 data) and all OwlSend session
  tokens (`owlsend.auth:*`) from the Windows Credential Manager. Silent clean
  uninstall: `uninstall.exe /S /DELETEAPPDATA`. Without that option, app data
  and stored tokens are kept. Uninstall also removes the Start with Windows
  `Run` value, the `owlsend://` protocol handler when it still points at this
  installation, and any leftover WebView2 installer files in `%TEMP%`.
- **Portable:** unzip `OwlSend_<version>_x64-portable.zip` and run
  `OwlSend.exe`; WebView2 Runtime must already be installed. App data still
  lives in the same `%APPDATA%` / `%LOCALAPPDATA%` folders.

### SmartScreen and code signing

The installers are **not code-signed** yet. Windows SmartScreen may show
"Windows protected your PC" / an unknown publisher warning: choose **More
info → Run anyway** only if the file was downloaded from the official GitHub
release, and verify its SHA-256 against `SHA256SUMS.txt`. Code signing and an
update channel are separate follow-up decisions (roadmap §19).

### Application identity

- Product / shortcut / uninstall entry name: **OwlSend**
- Executable: `OwlSend.exe` (`mainBinaryName: "OwlSend"`)
- Identifier: `com.owlsend.desktop` (replaces the R2 `...spike` identifier;
  intentionally distinct from the Electron `com.owlsend.app` app id so both
  clients can be installed side by side during the transition without sharing
  data or registry entries)
- Icons: `src-tauri/icons/` — OwlSend brand assets shared with Electron
  (`packages/desktop/build/gen-icons.mjs` rasterizes `packages/web/public/logo.svg`):
  `icon.ico` (16, 24, 32, 48, 64, 128, 256 px), `32x32.png`, `128x128.png`,
  `128x128@2x.png` (256 px) and `tray.png` (32 px, embedded in `main.rs`).

## CI and releases

`.github/workflows/desktop-tauri.yml` builds on `windows-latest`:

- **Pull requests / manual runs:** builds the web bundle, online and offline
  NSIS installers and the portable zip, verifies `SHA256SUMS.txt` and uploads
  the `owlsend-tauri-windows` artifact.
- **Version tags `v*`:** additionally renders release notes from
  `docs/releases/TEMPLATE.md` and attaches all artifacts plus `SHA256SUMS.txt`
  to the GitHub Release (creating it if missing, or filling an empty body;
  existing notes are left untouched).
- Caches Cargo (`Swatinem/rust-cache`) and the Tauri tools/WebView2 offline
  installer (`%LOCALAPPDATA%\tauri`). The existing Electron
  `desktop-release.yml`, `ci.yml`, `images.yml` and `android.yml` workflows are
  unchanged.

Release checklist: bump the version in the files above (including
`Cargo.lock`), update the release notes template if needed, merge to `master`, then
`git tag vX.Y.Z && git push origin vX.Y.Z`. The workflow rejects a tag that
does not match the configured version.

## Native bridge

- `src-tauri/adapter.js` is injected as a main-frame init script only on the
  bundled origin. It exposes `window.owlsend` (`streamSave`, `pickFiles`,
  `pickFolder`, `pickSaveDir`, `writeFolderFile`, `showInFolder`, `notify`,
  `openExternal`, device/auto-save helpers) and reads files in 4 MiB blocks.
- Accounts use `Authorization: Bearer` instead of the web session cookie
  (cross-site `tauri.localhost` → API cookies are blocked by `SameSite=Lax`).
  `src-tauri/src/credentials.rs` stores the token in the Windows Credential
  Manager (Generic credential `owlsend.auth:<canonical API base URL>`, via
  `keyring`) and exposes `credentials_get`/`credentials_set`/
  `credentials_delete` through `window.owlsend.credentials`. See
  `docs/api-auth.md` for the full native auth contract.
- Received file chunks are written through a per-launch token-authenticated
  loopback WebSocket (`127.0.0.1:0`, exact Origin check, 16 MiB window, ack
  every 1 MiB) to a Rust file handle created by a native dialog/command. Raw
  IPC `stream_write` is kept as a fallback (wry reads IPC bodies in 1 KiB
  chunks on Windows, capping upload at ~27 MiB/s).
- Capabilities contain no permissions and no remote origins. Native actions
  are Rust commands with their own validation; paths from the network are
  never accepted (handles, sanitized names, root handles, saved-path
  whitelist).
- The window keeps wry's WebView2 defaults and adds
  `--v=0 --vmodule=*/webrtc/*=0` to suppress WebRTC verbose logging observed
  on WebView2 159 (without it DataChannel throughput drops from ~20–34 MiB/s
  to ~5–8 MiB/s on the test machine).

## Test hooks (spike only)

Environment variables used by the local measurement scripts:

- `OWLSEND_SPIKE_DATA_DIR` — isolated WebView2/config directory.
- `OWLSEND_SPIKE_DEBUG_PORT` — adds `--remote-debugging-port` (and disables
  mDNS IP hiding for local ICE tests).
- `OWLSEND_SPIKE_SAVE_DIR` — bypasses the Save As/folder dialogs with a fixed
  directory.
- `OWLSEND_SPIKE_PICK_PATHS` / `OWLSEND_SPIKE_PICK_FOLDER` — deterministic
  file/folder picker results.
- `OWLSEND_SPIKE_ALLOW_MULTI=1` — disables the single-instance plugin for
  tests that launch several instances.

## Windows shell

- **Server address.** A bundled build can be baked with `VITE_API_URL` /
  `VITE_SIGNALING_URL` at build time; otherwise the first launch shows a server
  setup screen and the address can be changed later in Settings. The address is
  stored as a bare origin in `settings.json`, validated and tested with
  `GET /api/health` from Rust (so no CORS is needed), and used for API calls
  (`<server>/api`) and signaling (`ws(s)://<host>/ws`). Changing the server
  while a transfer is active is refused. The server must allow the Tauri origin
  `http://tauri.localhost` in its API `WEB_ORIGIN` and signaling
  `ALLOWED_ORIGINS` (cookies/Bearer auth are handled separately by the auth
  work).
- **Tray and close behavior.** Closing the window hides it to the system tray
  by default (`closeBehavior: "tray"`) or exits (`"quit"`), configured in
  Settings. When a transfer is active, closing never exits: the window hides,
  the process stays alive and a notification explains why. The tray menu has
  Open window, Send files, Receive by code, a live transfer status line,
  Start with Windows (checkbox) and Quit; Quit refuses while transfers are
  active and brings the window back.
- **Autostart.** Opt-in only; writes the per-user
  `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value `OwlSend` as
  `"<exe>" --hidden`, and the checkbox reflects whether the entry points at the
  current executable. `--hidden` starts the window hidden (but loads the app)
  unless a deep link is passed.
- **Notifications.** Native Windows notifications for transfer start, complete
  and error, and for saved files/folders. Privacy mode (`privacyMode` in
  Settings) replaces the body with `Open OwlSend to view details.` while
  keeping the title.
- **Window and UI state.** Window position, normal size and maximized state are
  restored across launches and clamped to the visible monitor area
  (`window.json`). Web UI preferences stay in localStorage; desktop settings
  live in `settings.json` under the app config directory
  (`%APPDATA%\com.owlsend.desktop`, or
  `OWLSEND_SPIKE_DATA_DIR/config` in tests).
- **Single instance and deep links.** A second launch focuses/restores the
  existing window and forwards deep links. `owlsend://receive?code=<8 chars>`
  fills the receive code; `owlsend://pair?code=<6 digits>` opens Settings with
  the explicit pairing approval screen (never auto-approves). Invalid links,
  extra parameters or secrets are ignored. The `owlsend://` protocol handler is
  registered under `HKCU\Software\Classes\owlsend` at startup; the NSIS
  uninstaller removes it when it still points at this installation.
- **Opening local files.** `showInFolder` only accepts paths that the app
  itself created or picked in the current session (saved-path whitelist).

Deep links are handled on startup and through the single-instance callback.