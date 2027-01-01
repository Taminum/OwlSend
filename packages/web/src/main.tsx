import ReactDOM from "react-dom/client";
import "./styles.css";
import { applyAccent, storedAccent } from "./theme";
import { applyCompact, storedCompact } from "./display";
import { cleanupOrphanedOpfsFiles } from "./opfs/opfsCleanup";
import { setRuntimeConfig } from "./runtimeConfig";

// Apply the saved accent before first paint to avoid a flash of the default.
// (Logged-in users' account preference is re-applied once /auth/me resolves.)
applyAccent(storedAccent(), false);
// Apply the saved list density before first paint too.
applyCompact(storedCompact(), false);

async function start(): Promise<void> {
  const native = typeof window !== "undefined" ? window.owlsend : undefined;
  const hasBakedServer = Boolean(import.meta.env.VITE_API_URL || import.meta.env.VITE_SIGNALING_URL);
  if (native?.isDesktop && native.appConfig) {
    try {
      const config = await native.appConfig();
      setRuntimeConfig({ serverUrl: config.serverUrl ?? null, tauriShell: true });
      if (!config.serverUrl && !hasBakedServer) {
        const { ServerSetupScreen } = await import("./components/ServerSetupScreen");
        ReactDOM.createRoot(document.getElementById("root")!).render(<ServerSetupScreen />);
        return;
      }
    } catch {
      /* fall through to the normal app boot */
    }
  }

  // Sweep OPFS temp files left over from a tab that crashed mid-transfer. Runs
  // once at startup, before any new receive, so nothing currently live is touched.
  void cleanupOrphanedOpfsFiles();

  // No StrictMode: the app owns a live WebSocket + RTCPeerConnection created
  // imperatively (and, for scan-to-join, during mount). StrictMode's dev-only
  // mount→unmount→remount would tear that connection down and reopen a throwaway
  // one, which the signaling server treats as a peer joining then leaving —
  // disturbing the room. The production build never double-invokes regardless.
  const { default: App } = await import("./App");
  ReactDOM.createRoot(document.getElementById("root")!).render(<App />);

  // Register the service worker so the app is installable (own icon, no browser
  // chrome) and has an offline shell. Not in the desktop shell (it loads a remote
  // URL and has native chrome already). Failures are non-fatal.
  if ("serviceWorker" in navigator && !window.owlsend?.isDesktop) {
    window.addEventListener("load", () => {
      void navigator.serviceWorker.register("/sw.js").catch(() => {});
    });
  }
}

void start();
