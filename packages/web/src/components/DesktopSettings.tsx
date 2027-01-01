import { useEffect, useState } from "react";
import type { AutostartStatus, CloseBehavior, DesktopSettings as DesktopSettingsValue } from "../transfer/native";

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message) return message;
  }
  return "Something went wrong.";
}

export function DesktopSettings() {
  const native = typeof window !== "undefined" ? window.owlsend : undefined;
  const supported = Boolean(native?.isDesktop && native.settingsGet && native.settingsSet);
  const [settings, setSettings] = useState<DesktopSettingsValue | null>(null);
  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!supported || !native?.settingsGet) return;
    let cancelled = false;
    void native
      .settingsGet()
      .then((value) => {
        if (!cancelled) setSettings(value);
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      });
    if (native.autostartGet) {
      void native
        .autostartGet()
        .then((status) => {
          if (!cancelled) setAutostart(status);
        })
        .catch(() => {});
    }
    const onAutostart = (event: Event) => {
      const enabled = Boolean((event as CustomEvent).detail);
      setAutostart((prev) => (prev ? { ...prev, enabled } : { enabled, registered: enabled, matchesCurrentExe: enabled }));
    };
    window.addEventListener("owlsend-autostart", onAutostart);
    return () => {
      cancelled = true;
      window.removeEventListener("owlsend-autostart", onAutostart);
    };
  }, [supported, native]);

  if (!supported || !native?.settingsSet || !settings) return null;

  async function updateSettings(patch: { closeBehavior?: CloseBehavior; privacyMode?: boolean }) {
    if (!native?.settingsSet || busy) return;
    setBusy(true);
    setError(null);
    try {
      setSettings(await native.settingsSet(patch));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleAutostart() {
    if (!native?.autostartSet || !autostart || busy) return;
    setBusy(true);
    setError(null);
    try {
      setAutostart(await native.autostartSet(!autostart.enabled));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card">
      <div className="section-label">Desktop</div>

      <div className="rs-switch-row">
        <span>
          <div className="file-name">When I close the window</div>
          <div className="file-sub">
            Minimizing to the tray keeps OwlSend online in the background. Closing during an
            active transfer never kills it silently — OwlSend stays in the tray until it finishes.
          </div>
        </span>
        <div className="row" style={{ gap: 6, flexShrink: 0 }}>
          <button
            className={`btn btn-sm ${settings.closeBehavior === "tray" ? "btn-primary" : "btn-ghost"}`}
            disabled={busy}
            onClick={() => void updateSettings({ closeBehavior: "tray" })}
          >
            Minimize to tray
          </button>
          <button
            className={`btn btn-sm ${settings.closeBehavior === "quit" ? "btn-primary" : "btn-ghost"}`}
            disabled={busy}
            onClick={() => void updateSettings({ closeBehavior: "quit" })}
          >
            Quit
          </button>
        </div>
      </div>

      <label className="rs-switch-row">
        <span>
          <div className="file-name">Start with Windows</div>
          <div className="file-sub">
            Off by default. When enabled, OwlSend starts in the tray at sign-in with the window
            hidden. You can turn it off here or from the tray menu at any time.
          </div>
        </span>
        <button
          className={`rs-switch ${autostart?.enabled ? "on" : ""}`}
          role="switch"
          aria-checked={Boolean(autostart?.enabled)}
          disabled={busy || !autostart}
          onClick={() => void toggleAutostart()}
        >
          <span className="rs-switch-knob" />
        </button>
      </label>

      <label className="rs-switch-row">
        <span>
          <div className="file-name">Privacy mode</div>
          <div className="file-sub">
            Hide file names, sizes and failure details from notifications and the lock screen.
            Notifications still say a transfer started, finished or failed.
          </div>
        </span>
        <button
          className={`rs-switch ${settings.privacyMode ? "on" : ""}`}
          role="switch"
          aria-checked={settings.privacyMode}
          disabled={busy}
          onClick={() => void updateSettings({ privacyMode: !settings.privacyMode })}
        >
          <span className="rs-switch-knob" />
        </button>
      </label>

      {error && (
        <p className="error" style={{ margin: "8px 0 0" }}>
          {error}
        </p>
      )}
    </div>
  );
}
