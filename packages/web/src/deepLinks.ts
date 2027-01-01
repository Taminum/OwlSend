// Hash deep links delivered by the desktop shell:
//   #receive=CODE  -> open Receive and join the room
//   #pair=CODE     -> open Settings -> Paired devices, prefill + look up the
//                     pairing code; the user still has to approve explicitly.
// Only the exact validated formats are accepted.

const ROOM_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export type DeepLinkAction = { action: "receive" | "pair"; code: string };

let pendingPairCode: string | null = null;

export function setPendingPairCode(code: string | null): void {
  pendingPairCode = code;
}

export function takePendingPairCode(): string | null {
  const code = pendingPairCode;
  pendingPairCode = null;
  return code;
}

export function parseDeepLinkHash(hash: string): DeepLinkAction | null {
  const match = /^#(receive|pair)=([A-Za-z0-9]+)$/.exec(hash);
  if (!match) return null;
  if (match[1] === "receive") {
    const code = match[2].toUpperCase();
    if (code.length !== 8 || ![...code].every((ch) => ROOM_ALPHABET.includes(ch))) return null;
    return { action: "receive", code };
  }
  if (!/^\d{6}$/.test(match[2])) return null;
  return { action: "pair", code: match[2] };
}

export function clearDeepLinkHash(): void {
  try {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  } catch {
    /* ignore */
  }
}
