import type { FastifyRequest } from "fastify";

// Native clients (Tauri desktop, future mobile) can't rely on the httpOnly
// session cookie, so they opt in to receiving the session token in the auth
// response body by sending this header. Browsers don't send it: the web app
// keeps the token out of JavaScript and uses the httpOnly cookie.
export const NATIVE_CLIENT_HEADER = "x-owlsend-client";
export const NATIVE_CLIENT_VALUE = "native";

export function isNativeClientRequest(
  request: Pick<FastifyRequest, "headers">,
): boolean {
  const raw = request.headers[NATIVE_CLIENT_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.trim().toLowerCase() === NATIVE_CLIENT_VALUE;
}
