# @owlsend/desktop-tauri (Windows shell)

Windows Tauri 2 client for OwlSend. It loads the locally built
`packages/web/dist` bundle as a trusted app origin (`http://tauri.localhost`)
and reuses the existing signaling/API/TURN stack and transfer protocol. See
`docs/adr/0001-desktop-tauri-vs-electron.md` for measurements, security notes
and the decision record.

## Build

```bash
# from repo root
VITE_API_URL=http://127.0.0.1:8092 VITE_SIGNALING_URL=ws://127.0.0.1:8091 \
  pnpm --filter @owlsend/web build
cd packages/desktop-tauri
pnpm exec tauri build   # requires Rust + MSVC Build Tools + WebView2 Runtime
```

The build produces `owlsend-desktop-tauri.exe` and the NSIS installer
(`OwlSend_<version>_x64-setup.exe`). `CARGO_TARGET_DIR` can point elsewhere
when the system drive is short on space.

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
  (`%APPDATA%\com.owlsend.desktop.spike`, or
  `OWLSEND_SPIKE_DATA_DIR/config` in tests).
- **Single instance and deep links.** A second launch focuses/restores the
  existing window and forwards deep links. `owlsend://receive?code=<8 chars>`
  fills the receive code; `owlsend://pair?code=<6 digits>` opens Settings with
  the explicit pairing approval screen (never auto-approves). Invalid links,
  extra parameters or secrets are ignored. The `owlsend://` protocol handler is
  registered under `HKCU\Software\Classes\owlsend` at startup; an installer may
  replace it later.
- **Opening local files.** `showInFolder` only accepts paths that the app
  itself created or picked in the current session (saved-path whitelist).

Deep links are handled on startup and through the single-instance callback.
