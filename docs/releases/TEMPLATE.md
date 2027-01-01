# OwlSend {{VERSION}} — Windows desktop (Tauri 2)

Released {{DATE}} · tag `{{TAG}}`

## Downloads

| File | What it is |
| --- | --- |
| `OwlSend_{{VERSION}}_x64-setup.exe` | **Online installer (recommended).** Small; downloads Microsoft's WebView2 Runtime bootstrapper only when the runtime is missing. |
| `OwlSend_{{VERSION}}_x64-setup-offline.exe` | **Offline installer.** Bundles the WebView2 Runtime installer (~290 MB) for machines without internet access. |
| `OwlSend_{{VERSION}}_x64-portable.zip` | **Portable.** No installation; unzip and run `OwlSend.exe`. Requires the WebView2 Runtime to be present. |

Requirements: Windows 10 (1809 or newer) or Windows 11, x64, and Microsoft Edge WebView2 Runtime (the online installer fetches it when missing; it is preinstalled on Windows 11 and current Windows 10).

## Installation notes

- Per-user install, no administrator rights required (`%LOCALAPPDATA%\OwlSend`). Creates an OwlSend shortcut in the Start Menu and on the Desktop, and an "OwlSend" entry in Apps & features.
- Updating: run the newer installer over the existing installation; settings and app data are kept.
- Uninstalling: use Apps & features or `%LOCALAPPDATA%\OwlSend\uninstall.exe`. Tick **Delete the application data** to remove `%APPDATA%\com.owlsend.desktop` and `%LOCALAPPDATA%\com.owlsend.desktop` as well (silent: `uninstall.exe /S /DELETEAPPDATA`).
- The installers are **not code-signed** yet. Windows SmartScreen may show "Windows protected your PC": choose **More info → Run anyway** only if the file came from this repository. Verify the SHA-256 checksums below before running.

## SHA-256

```text
{{SHA256SUMS}}
```

## Changes

- 

## Known issues

- Code signing / SmartScreen reputation and auto-updates are not implemented yet.
- The installer is per-user only; there is no per-machine (all users) install option.
