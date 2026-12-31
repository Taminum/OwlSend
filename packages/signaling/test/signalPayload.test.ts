import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CANDIDATE_LENGTH,
  MAX_SDP_LENGTH,
  sanitizeSignalPayload,
} from "../src/signalPayload.ts";

test("accepts and sanitizes valid SDP", () => {
  const result = sanitizeSignalPayload({
    kind: "sdp",
    description: { type: "offer", sdp: "v=0\r\n", extra: "ignored" },
    junk: 1,
  });
  assert.deepEqual(result, {
    kind: "sdp",
    description: { type: "offer", sdp: "v=0\r\n" },
  });
});

test("accepts and sanitizes valid candidates", () => {
  const result = sanitizeSignalPayload({
    kind: "candidate",
    candidate: {
      candidate: "candidate:1 1 udp 1 192.0.2.1 5000 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: null,
      extra: "drop-me",
    },
  });
  assert.deepEqual(result, {
    kind: "candidate",
    candidate: {
      candidate: "candidate:1 1 udp 1 192.0.2.1 5000 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: null,
    },
  });
});

test("rejects malformed payloads", () => {
  assert.equal(sanitizeSignalPayload(null), null);
  assert.equal(sanitizeSignalPayload("sdp"), null);
  assert.equal(sanitizeSignalPayload([]), null);
  assert.equal(sanitizeSignalPayload({ kind: "other" }), null);
  assert.equal(sanitizeSignalPayload({ kind: "sdp", description: { type: "bad", sdp: "x" } }), null);
  assert.equal(sanitizeSignalPayload({ kind: "sdp", description: { type: "offer" } }), null);
  assert.equal(sanitizeSignalPayload({ kind: "candidate", candidate: {} }), null);
  assert.equal(
    sanitizeSignalPayload({ kind: "candidate", candidate: { candidate: "x", sdpMLineIndex: -1 } }),
    null,
  );
});

test("enforces size limits", () => {
  assert.ok(
    sanitizeSignalPayload({
      kind: "sdp",
      description: { type: "offer", sdp: "x".repeat(MAX_SDP_LENGTH) },
    }),
  );
  assert.equal(
    sanitizeSignalPayload({
      kind: "sdp",
      description: { type: "offer", sdp: "x".repeat(MAX_SDP_LENGTH + 1) },
    }),
    null,
  );
  assert.ok(
    sanitizeSignalPayload({
      kind: "candidate",
      candidate: { candidate: "x".repeat(MAX_CANDIDATE_LENGTH) },
    }),
  );
  assert.equal(
    sanitizeSignalPayload({
      kind: "candidate",
      candidate: { candidate: "x".repeat(MAX_CANDIDATE_LENGTH + 1) },
    }),
    null,
  );
});
