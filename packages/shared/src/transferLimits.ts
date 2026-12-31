// Shared limits for the transfer protocol. Both peers enforce the same bounds
// on untrusted control messages, manifests and in-memory fallbacks, so a
// malicious or buggy peer cannot make the other side allocate unbounded memory,
// recurse forever, or write outside the destination.

export const CHUNK_SIZE = 64 * 1024; // 64 KiB plaintext chunk on the wire
export const PROTOCOL_VERSION = 2;
export const LEGACY_PROTOCOL_VERSION = 1;

const TiB = 1024 ** 4;

export const TRANSFER_LIMITS = {
  // Manifest / tree bounds
  maxEntries: 5000,
  maxDirs: 5000,
  maxDepth: 64,
  maxPathLength: 1024,
  maxSegmentLength: 255,
  maxFolderNameLength: 200,
  maxNameLength: 255,
  maxManifestBytes: 4 * 1024 * 1024,
  maxManifestParts: 256,
  manifestPartChars: 48_000, // base64 chars per v2-manifest-part (<= 64 KiB control frame)
  legacyMaxManifestBytes: 128 * 1024, // old clients receive the manifest as one control frame

  // Size bounds (safe integers)
  maxFileSize: 16 * TiB,
  maxTotalBytes: 16 * TiB,

  // Wire bounds
  maxControlBytes: 64 * 1024,
  maxChunkBytes: CHUNK_SIZE + 16, // AES-GCM tag overhead
  // Receiver flow control: the receiver acks every 4 MiB, and the sender stops
  // sending a new chunk while more than 16 MiB are unacknowledged. Combined
  // with the 4 MiB data-channel high-water mark this bounds the receiver's
  // in-flight queue (and thus memory) independently of the file size.
  ackIntervalBytes: 4 * 1024 * 1024,
  senderWindowBytes: 16 * 1024 * 1024,
  receiverQueueLimitBytes: 32 * 1024 * 1024,

  // Bounded in-memory fallback when no streaming sink (OPFS/FSA/native) exists
  maxInMemoryBytes: 128 * 1024 * 1024,
  maxInMemoryFolderBytes: 128 * 1024 * 1024,

  // Timeouts / negotiation
  negotiationTimeoutMs: 1500,
  manifestAckTimeoutMs: 60_000,
  receiptTimeoutMs: 60_000,
  resumeWaitMs: 15_000,
} as const;

export type TransferLimits = typeof TRANSFER_LIMITS;
