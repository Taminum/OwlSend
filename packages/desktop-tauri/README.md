# @owlsend/desktop-tauri (R2 spike)

Windows Tauri 2 shell used for the R2 Electron → Tauri spike. It loads the
locally built `packages/web/dist` bundle as a trusted app origin and reuses the
existing signaling/API/TURN stack and transfer protocol. See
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

Deep links: `owlsend://receive?code=<8 chars>` and `owlsend://pair?code=<...>`
(handled on startup and via the single-instance callback).
