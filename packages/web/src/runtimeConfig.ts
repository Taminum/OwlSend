// Runtime configuration injected by the Tauri bundled shell before the React
// app loads. The web/Electron builds never set this and keep deriving API and
// signaling URLs from the page origin / build-time env.
export interface RuntimeConfig {
  serverUrl: string | null;
  tauriShell: boolean;
}

let current: RuntimeConfig = { serverUrl: null, tauriShell: false };

export function setRuntimeConfig(config: Partial<RuntimeConfig>): void {
  current = {
    serverUrl: config.serverUrl ?? null,
    tauriShell: Boolean(config.tauriShell ?? current.tauriShell),
  };
}

export function getRuntimeServerUrl(): string | null {
  return current.serverUrl;
}

export function isTauriShell(): boolean {
  return current.tauriShell;
}

export function signalingUrlForServer(serverUrl: string): string | null {
  try {
    const url = new URL(serverUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.protocol === "https:" ? "wss" : "ws"}://${url.host}/ws`;
  } catch {
    return null;
  }
}
