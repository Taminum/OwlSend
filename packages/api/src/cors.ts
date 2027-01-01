// Origins of the bundled Tauri shell (WebView2). It is always a trusted
// first-party client origin, independent of the deployment's WEB_ORIGIN list.
export const NATIVE_APP_ORIGINS = [
  "http://tauri.localhost",
  "https://tauri.localhost",
] as const;

export function resolveCorsOrigins(webOrigin: string): string[] {
  const webOrigins = webOrigin
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return [...new Set([...webOrigins, ...NATIVE_APP_ORIGINS])];
}
