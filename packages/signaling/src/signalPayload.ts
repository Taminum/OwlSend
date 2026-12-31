// Signaling only relays SDP descriptions and ICE candidates. Validate shape and
// size before forwarding so a peer cannot send arbitrary blobs or oversized
// payloads through the relay.
export const MAX_SDP_LENGTH = 60_000;
export const MAX_CANDIDATE_LENGTH = 2048;

export type SignalPayload =
  | {
      kind: "sdp";
      description: {
        type: "offer" | "answer" | "pranswer" | "rollback";
        sdp: string;
      };
    }
  | {
      kind: "candidate";
      candidate: {
        candidate: string;
        sdpMid?: string | null;
        sdpMLineIndex?: number | null;
        usernameFragment?: string | null;
      };
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Returns a sanitized payload containing only the known fields, or null when
// the payload is malformed or too large.
export function sanitizeSignalPayload(payload: unknown): SignalPayload | null {
  if (!isRecord(payload)) return null;

  if (payload.kind === "sdp") {
    const description = payload.description;
    if (!isRecord(description)) return null;
    const type = description.type;
    if (type !== "offer" && type !== "answer" && type !== "pranswer" && type !== "rollback") {
      return null;
    }
    const sdp = description.sdp;
    if (typeof sdp !== "string" || sdp.length > MAX_SDP_LENGTH) return null;
    if (type !== "rollback" && sdp.length === 0) return null;
    return { kind: "sdp", description: { type, sdp } };
  }

  if (payload.kind === "candidate") {
    const candidate = payload.candidate;
    if (!isRecord(candidate)) return null;
    const raw = candidate.candidate;
    if (typeof raw !== "string" || raw.length > MAX_CANDIDATE_LENGTH) return null;

    const sanitized: SignalPayload & { kind: "candidate" } = {
      kind: "candidate",
      candidate: { candidate: raw },
    };
    const { sdpMid, sdpMLineIndex, usernameFragment } = candidate;
    if (sdpMid !== undefined) {
      if (sdpMid !== null && (typeof sdpMid !== "string" || sdpMid.length > 64)) return null;
      sanitized.candidate.sdpMid = sdpMid;
    }
    if (sdpMLineIndex !== undefined) {
      if (
        sdpMLineIndex !== null &&
        (typeof sdpMLineIndex !== "number" ||
          !Number.isInteger(sdpMLineIndex) ||
          sdpMLineIndex < 0 ||
          sdpMLineIndex > 1000)
      ) {
        return null;
      }
      sanitized.candidate.sdpMLineIndex = sdpMLineIndex;
    }
    if (usernameFragment !== undefined) {
      if (
        usernameFragment !== null &&
        (typeof usernameFragment !== "string" || usernameFragment.length > 256)
      ) {
        return null;
      }
      sanitized.candidate.usernameFragment = usernameFragment;
    }
    return sanitized;
  }

  return null;
}
