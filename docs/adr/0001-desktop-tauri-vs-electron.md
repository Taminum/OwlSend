# ADR 0001: Windows desktop shell — Tauri 2 (WebView2) vs Electron

- Status: Proposed — R2 spike complete; conditional GO recommended for Tauri 2 as the Windows desktop shell in R4, not a big-bang migration.
- Date: 2027-01-01
- Scope: Windows 11 x64 desktop client; Electron baseline is the current `packages/desktop` (Electron 33.4.11, Chromium 130); Tauri spike is `packages/desktop-tauri` (Tauri 2.13.1, WebView2 Runtime 159.0.4402.78).
- Related: roadmap §7 (R2), §7.4 exit table; report `PPTR-7`.

## Context

Electron ships its own Chromium: the current Windows installer is ~78 MiB and the unpacked tree is 269 MB, and the existing web receiver buffers a whole file in memory before saving (1 GiB file → +2.2 GB private memory). The security review also found broad Electron IPC and missing navigation/CSP restrictions. The roadmap prefers Tauri 2 for Windows (WebView2 + small Rust core), but only if measured WebRTC, streaming, native integration and security hold up.

The spike reuses the existing React web bundle and the existing API/signaling/TURN protocol. It does not migrate screens or change the wire protocol. Measurements were taken on one machine: Windows 11 10.0.26200, Ryzen 9 9900X, 61.6 GB RAM, Rust 1.99, Node 24.22, pnpm 10.23, WebView2 159.0.4402.78, Electron 33.4.11. An isolated local stack was used (API, signaling, coturn, Vite dev server on non-default ports); large files were local fixtures with SHA-256 verification.

## What the spike contains

- `packages/desktop-tauri`: Tauri 2 app loading the locally built web bundle (`frontendDist: ../../web/dist`, trusted origin `http://tauri.localhost`).
  - Strict CSP, `capabilities/default.json` with **no permissions** and no remote origins; all native work is exposed through Rust commands.
  - Rust commands: save-file handle (`pick_save_file`), streaming write (`stream_write` raw IPC fallback, `stream_finish`, `stream_abort`), save-dir root handle (`pick_save_dir`), validated folder writes (`write_folder_file` with traversal, absolute path, backslash, reserved-name, symlink/reparse checks), file/folder pickers (`pick_files`, `pick_folder`), bounded file reads (`read_chunk`, ≤8 MiB, 4 MiB blocks with a 3-block LRU), `reveal_path` restricted to app-created/selected paths and roots, `open_external` (http/https only), device name, notifications, auto-save config, `bridge_info`.
  - Streaming write path: chunks go from the webview to Rust over a per-launch token-authenticated loopback WebSocket (`127.0.0.1:0`, exact `Origin` check, 16 MiB in-flight window, ack every 1 MiB). Rationale: wry on Windows reads custom-protocol IPC request bodies in 1 KiB chunks, capping raw IPC upload at ~27 MiB/s; the bridge measured 205 MiB/s sustained (64 KiB writes). Raw IPC `stream_write` remains as a fallback.
  - Window/OS integration: 1120×780 window, drag-and-drop disabled at WebView2 level so HTML5 drop handling works, navigation restricted to the bundled origin/`about:blank`, new windows denied with http(s) delegated to the system browser, close-to-tray, tray Open/Quit, single-instance plugin, `owlsend://receive?code=...` / `pair` deep links via argv and second-instance.
  - Browser args keep wry defaults and add `--v=0 --vmodule=*/webrtc/*=0` (see WebRTC finding below); debug builds also add `--remote-debugging-port` and `--disable-features=WebRtcHideLocalIpsWithMdns` for tests.
- `packages/web`: minimal spike hooks — native streaming save (`window.owlsend.streamSave`), native file/folder pickers, native notifications, "Show in folder" for `savedPath`, progress UI throttled to ~15 Hz (66 ms), error strings for cancelled save/native write failure, and e2e hooks (`__owlsendPrimeIce`, `__owlsendForceRelay`). Electron and browser paths are unchanged when the Tauri hooks are absent.
- `packages/api`: `WEB_ORIGIN` accepts a comma-separated origin list (to allow the browser dev origin and the Tauri origin during the spike). No auth/cookie policy change.

## Measurements (one device, same fixtures)

Memory is the sum of the whole process tree (root + WebView2/Electron children), sampled every ~150–200 ms; "idle" is the average of the first ~3.5 s before transfer; "delta" is peak minus idle. Working set (WS) and private bytes are reported in MiB. Throughput is file size divided by wall time from receiver join to completed file; SHA-256 matched on every completed transfer.

| Metric | Electron baseline (33.4.11 / Chromium 130) | Tauri spike (2.13.1 / WebView2 159) | Target / verdict |
|---|---|---|---|
| Installer / portable | Setup 78.0 MiB (81.8 MB); portable 77.8 MiB (81.5 MB) | NSIS online bootstrapper **1.57 MiB** (1.64 MB) | ≤25 MiB without runtime: **pass** |
| Installed tree | `win-unpacked` 268.1 MiB (281.1 MB) | **4.16 MiB** (exe 4.28 MB + uninstaller 0.08 MB); WebView2 Runtime separate: 1143 MiB on this PC (shared, OS-managed) | substantial reduction: **pass** (runtime accounted separately) |
| Idle memory (tree) | WS 315.7 MiB / private 195.4 MiB, 4 processes | WS 363.3 MiB / private 197.8 MiB, 7 processes | private equal; WS +15% (extra WebView2 processes) — explained, not a regression in private memory |
| Cold/warm launch | spawn→CDP 310 ms warm median (329 ms fresh); spawn→UI 655 ms warm median (683 ms fresh) | spawn→CDP 338 ms warm median (392 ms fresh); spawn→UI 521 ms warm median (702 ms fresh) | ≪2 s for both; Tauri UI-ready faster, CDP attach slightly slower |
| 64 MiB, browser→receiver / Tauri→browser | Electron 8.0 MiB/s total (8.0 s); private delta +264 MiB | post-fix Firefox→Tauri 18.6 MiB/s (3.4 s, delta +107 WS / +143 private); Tauri→Chromium 11.6 MiB/s (5.5 s, hash OK, sender delta +229/+277) | both byte-exact; Tauri sender/receiver work with Chromium 149 and Firefox |
| 1 GiB, Chromium→receiver | 20.1 MiB/s (50.9 s: 42.5 s receive + 8.4 s save); peak WS 2548.7 / private 2510.0; delta WS +2194.9 / private +2277.6 MiB | post-fix **30.9–31.4 MiB/s** (32.6–33.2 s); peak WS 544–886 / private 382–687; delta private **+174 to +484 MiB** (GC timing); pre-fix 6.6 MiB/s (155 s) with delta +120/+163 MiB | Tauri faster and ~5–13× less extra memory; Electron growth is proportional to file size (in-memory blob) |
| 5 GiB, Chromium→receiver | Receive 174.1 s (~29.4 MiB/s); peak WS 10502.9 / private 11602.7; delta WS +10148.4 / private +11369.2 MiB. **Save failed**: blob download `total=0`, `state=interrupted`, 0 bytes written | post-fix **34.1 MiB/s** (150.2 s); peak WS 1839.8 / private 1645.9; delta WS +1462.4 / private +1434.9 MiB; hash OK | Electron cannot complete 5 GiB (memory grows ~linearly, download interrupted); Tauri transfers and hashes 5 GiB with ~8× less extra memory; app-level memory still above the 256 MiB budget — see 20 GiB row |
| 20 GiB, Chromium→receiver | not run (the in-memory receiver would need ~45 GiB RAM and its 5 GiB blob download already fails) | **31.0 MiB/s** (660.8 s); SHA-256 OK; peak WS 8193.3 / private 8022.4; delta WS +7812.1 / private +7815.7 MiB (~38% of file size, grows roughly linearly, drops after finish) | transfer + hash **pass**, memory **fail** (target: no proportional growth, ≤256 MiB budget): the web/UI layer retains memory; raw streaming path is bounded; R3 must fix before release |
| Raw streaming path, 1 GiB to disk (no React/UI) | — | 38.5 MiB/s (26.6 s); delta WS +107.2 / private +61.7 MiB; 1 GiB file written | shows the bridge/disk path itself is bounded; app-level memory growth is in the web receiver/UI layer |
| Compatibility | Electron: S1/S2 tested with web browser; S3 accounts via cookie work on web origin; 5 GiB save fails | S1/S2: Chromium→Tauri, Firefox→Tauri and Tauri→Chromium 64 MiB byte-exact; Tauri↔Tauri 1 GiB byte-exact at 26.1 MiB/s (receiver delta +269/+256, sender +392/+399); forced TURN relay byte-exact; Tauri→Chromium 1 GiB reached download link but the headless browser download was canceled; S3 accounts fail in bundled origin (signup 201, login 200, `/auth/me` 401, no cookie stored) | S1/S2 pass (browser save of >1 GiB is still a browser-side issue); S3 has an origin/cookie gap (below) |

### WebRTC throughput finding (important)

Before the browser-arg workaround, WebView2 159 and Edge 159 delivered only **~5–8 MiB/s** over an ordered `RTCDataChannel` (raw benchmark 256 MiB: Chromium 149→Chromium 149 25.1 MiB/s, Chromium→Tauri 7.7 MiB/s, Edge 159→Edge 159 5.2 MiB/s, Tauri→Tauri 5.5 MiB/s). Edge 159 with `--v=0 --vmodule=*/webrtc/*=0` reached 20.6 MiB/s. The Tauri app now passes those args (along with wry defaults); raw Chromium→Tauri rose to 13.9 MiB/s (vs 15.5 MiB/s Chromium→Chromium at 64 MiB), and the app 1 GiB transfer rose from 6.6 to ~31 MiB/s. This is a runtime-version-dependent regression/workaround, not a Tauri protocol issue; it must be covered by an automated throughput smoke test on WebView2 updates.

## Security verification

All checks below were executed against the bundled Tauri origin (script output in the local scratch log):

- CSP is active (delivered as a response header; `script-src-elem` blocks an injected inline script; `frame-src` blocks a remote `http://127.0.0.1:5174` iframe, `contentWindow` access is cross-origin blocked). `window.__TAURI__` is undefined; `__TAURI_INTERNALS__` and `window.owlsend` exist only on the bundled origin; a remote page loaded in Chromium has neither, nor `require`/`process`.
- Plugin commands are denied by ACL: `plugin:dialog|open`, `plugin:dialog|save`, `plugin:fs|read_text_file`, `plugin:opener|open_url`, `plugin:notification|is_permission_granted`, `plugin:single-instance|get_args`, `plugin:path|resolve_directory` all return "Command … not allowed by ACL" (capabilities contain no permissions).
- Navigation from the bundled page to `http://127.0.0.1:5174` is blocked (URL and document unchanged); `window.open("file:///…")` and `window.open("javascript:…")` are denied. `open_external` rejects `file:`, `javascript:`, `ms-settings:`, invalid URLs; only http(s) passes validation. `reveal_path` rejects an arbitrary `C:\Windows\…` path, unknown root handles, and aborted files. Folder writes reject `../`, `..\`, absolute paths, backslash segments, `CON.txt`, `./` and unknown roots; a nested valid write succeeds; stream abort removes the partial file; `pick_save_dir` returns `root:N`.
- Loopback WS bridge: connections with no Origin, a bad Origin (`http://evil.example`), the web dev origin, a wrong token, or no handle are closed before upgrade; a valid token with a bogus handle completes the upgrade but the server closes on the first write (handle must exist). Only the bundled Origin + per-launch token + existing handle accepts data; paths never travel over the socket.
- Single-instance: second launch exits 0 and delivers `owlsend://receive?code=…` to the first window (startup deep link and runtime deep link verified). Closing the main window hides it to the tray while the process stays alive; a second instance restores the window and delivers another deep link. The tray icon is created (`tray_icon_app` window present); tray menu/click actions were not clicked by automation.
- Native Save dialog: the real Windows "Save As" dialog (`#32770`) opens; cancelling it returns `null`, no file is created, and the UI receives the cancelled state. File/folder pickers and save-dir used the deterministic test env hooks; real picker dialogs were not automated. Synthetic HTML5 drag-and-drop on `.dropzone` creates a transfer and shows the dropped file (real OS drag was not automated). Native `notify` returns ok; toast visibility was not visually asserted. Auto-save config reads `{enabled:false, dir: Downloads\OwlSend}`; device name returns `{name: HOME, platform: win32}`.
- S3 accounts: signup 201 and login 200 succeed from the bundled origin, but no cookie is stored (`cookies: []`) and `/auth/me` + `/auth/ws-token` return 401. This is the expected cross-site `SameSite=Lax` cookie gap; the API's Bearer path is the intended desktop solution.

Design notes:
- No plugin permissions are granted in `capabilities/default.json`; Rust commands validate their own inputs. Remote content never receives `window.owlsend` or `__TAURI_INTERNALS__`: the adapter init script is main-frame only and checks the bundled origin; navigation away is blocked and `window.open` is denied.
- The loopback WS bridge binds `127.0.0.1:0`, requires the exact app `Origin` and a random 256-bit per-launch token, and only writes to an existing handle created by a native dialog/command; paths never cross the socket.
- S3/accounts: the API sets an httpOnly `SameSite=Lax` session cookie. In the bundled Tauri origin (`http://tauri.localhost`) requests to the API (`http://127.0.0.1:8092`) are cross-site, so the cookie is not sent on subsequent fetches (verified: signup 201, login 200, `/auth/me` and `/auth/ws-token` 401, zero cookies stored). The roadmap explicitly forbids loosening browser cookie policy for desktop. The API already supports `Authorization: Bearer` for native clients (pairing returns a token in the body; JWT is accepted from the header), so R4 should add a desktop token flow backed by OS credential storage rather than changing cookies. This is a product gap for S3 in the spike, not a protocol blocker.

## Decision

**Conditional GO for Tauri 2 as the Windows desktop shell in R4**, keeping Electron as the shipping client until parity and R3/R4 gates are met. The shell passes transport/streaming (20 GiB transferred byte-exact), but the app-level memory budget currently fails, so Tauri is not release-ready yet. The spike demonstrates the critical S1/S2 path: real WebRTC DataChannel transfers, TURN fallback, streaming to disk with byte-exact hashes, bounded raw data path, a 1.57 MiB installer, comparable idle memory, faster UI-ready launch, native integrations and a much smaller native attack surface. It does not justify a big-bang rewrite.

Conditions before switching the default client:

1. **WebRTC runtime workaround**: keep `--v=0 --vmodule=*/webrtc/*=0`, verify throughput after WebView2 updates, and document/automate the check. Without it Tauri is ~4× slower than Electron on this runtime.
2. **Bounded app-level memory**: raw streaming is bounded (+62 MiB private for 1 GiB, 38.5 MiB/s), but the web receiver + UI showed +0.17–0.48 GiB at 1 GiB, +1.43 GiB peak at 5 GiB, and +7.82 GiB peak at 20 GiB (roughly proportional to size, dropping after finish). The 20 GiB transfer completed with a matching SHA-256 at 31.0 MiB/s, but the memory budget failed; R3 Transfer Core must fix the web/UI retention/backlog and rerun 20 GiB within the R3 budget before release.
3. **S3 accounts/auth**: implement Bearer-token desktop auth with OS credential storage (API already accepts Bearer; pairing already returns a token) without weakening browser cookies. Verify contacts, devices, history, self-send.
4. **R4 feature parity and hardening**: finish real dialogs/pickers, drag-and-drop, tray/notifications, reveal/openExternal, auto-save, resume/reconnect; keep capabilities empty and review all Rust commands; add code signing and an update plan (Tauri updater or installer strategy) and verify Windows 10 support.
5. **20 GiB stability test**: one 20 GiB transfer completed byte-exact (31.0 MiB/s, 660.8 s) with a peak of +7.82 GiB private memory, which is above budget; repeat after the R3 memory fix, on a machine with 8–16 GiB RAM and on Windows 10. Electron baseline would need ~45 GiB RAM and is not a viable path without R3 streaming.

Alternatives considered:
- Stay on Electron and harden IPC/streaming: solves security and big-file memory only by rewriting the same streaming work, keeps a ~78 MiB installer and an old Chromium (130) that needs upgrades. Keep as fallback if conditions above fail.
- Move WebRTC native in Rust: not justified by measurements; WebView2 handles WebRTC directly and Tauri is not the bottleneck once logging is suppressed.

## Consequences and risks

- Tauri depends on an evergreen WebView2 Runtime (present machine-wide on this PC, 159.0.4402.78). Installer uses `downloadBootstrapper`; an offline installer needs a WebView2 Evergreen Standalone redistributable (~hundreds of MB) or IT-managed runtime. Runtime updates can change behavior (as the logging finding shows); pin/verify with smoke tests.
- Installer size 1.57 MiB excludes WebView2; the installed app is small, runtime is accounted separately. Code signing/SmartScreen and auto-update are not implemented in the spike.
- The loopback WS bridge is a local TCP listener; it is loopback-only, token+Origin protected, and only writes to pre-created handles, but it should be reviewed in R4 alongside any local-service policy.
- The web progress UI and receiver still need R3 work for memory budget: app-level peak was +7.82 GiB private at 20 GiB (raw no-UI path: +62 MiB at 1 GiB), while Electron's in-memory blob is far worse (1 GiB → +2.2 GiB private; 5 GiB → +11.4 GiB private and the blob download fails).
- Windows 10, Linux/macOS, real OS drag-and-drop, tray clicks, notification visuals, and full dialog automation were not verified in this spike.

## Measurement method notes

- Files: 64 MiB, 1 GiB, 5 GiB and 20 GiB fixtures generated locally, SHA-256 verified end to end (20 GiB source was on K:, output on D:). Transfers used headless Chromium 149 as browser sender, Electron 33.4.11 or Tauri 2.13.1 as receiver, or Tauri as sender where noted; TURN forced-relay test set `__owlsendForceRelay` on both peers with coturn on 127.0.0.1:3479.
- Process memory: `sample-tree.ps1` (Get-Process over root + descendants, working set and private bytes, ~150–200 ms interval). Idle window is the first ~3.5 s after warm-up; peak is maximum during the transfer. Raw WebRTC benchmark used the same chunk (64 KiB), high-water (4 MiB) and ordered reliable channel as the app.
- Cold launch: spawn → CDP target available, and spawn → `.brand-name` rendered; CDP attach time is included. Fresh profile vs warm run.
- Reproducibility scripts and raw JSON/CSV stayed in the local scratch (`D:/capy-r2`); this ADR and the PPTR-7 report carry the numbers and method. The spike code is in `packages/desktop-tauri` plus the minimal web/API hooks on branch `spike/tauri`.
