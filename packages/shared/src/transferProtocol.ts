// Messages exchanged over the RTCDataChannel once peers are connected.
// RTCDataChannel already delivers discrete messages, so binary chunks are sent
// as their own message immediately after the chunk header — no manual framing needed.
//
// Protocol v2 (new clients) adds explicit capability negotiation (`hello`),
// transfer/entry lifecycle, per-entry SHA-256 + explicit receipts, encrypted
// folder manifests and identity-checked resume. Legacy messages (v1) are kept
// verbatim so old clients keep working where that is safe; see
// transferCore.ts for the negotiation and fail-closed rules.



// --- Legacy (v1) messages -------------------------------------------------

// One entry per file in a folder transfer. `id` ties the per-file file-start/
// chunk/file-end messages back to this entry (and its relativePath).
export interface ManifestEntry {
  id: string;
  relativePath: string;
  size: number;
}

// Encryption metadata carried in plaintext alongside an encrypted transfer.
// Salt and nonce are not secret — only the passphrase is — so shipping them in
// the clear is not a weakening (see packages/shared/src/crypto.ts). When absent,
// the transfer is not application-layer encrypted (DTLS still applies).
export interface CryptoHeader {
  // base64 of the 16-byte PBKDF2 salt (per transfer).
  salt: string;
  // base64 of the 4-byte per-transfer GCM nonce prefix.
  nonce: string;
}

export type LegacyDataChannelMessage =
  // Sent once at the start of a folder transfer, before any file bytes, so the
  // receiver knows the full file list + relative paths up front.
  | { type: "manifest"; folderName: string; entries: ManifestEntry[]; crypto?: CryptoHeader }
  // `name` is empty and `encName` (base64 ciphertext of the UTF-8 name, seq -1)
  // carries it when the transfer is encrypted, so the filename isn't left in
  // plaintext. `crypto` rides on a single-file (non-folder) start.
  | { type: "file-start"; id: string; name: string; size: number; mimeType: string; encName?: string; crypto?: CryptoHeader }
  | { type: "chunk"; id: string; seq: number }
  | { type: "file-end"; id: string }
  // --- Resumable transfer control (same-session ICE-restart reconnects) ---
  // Receiver -> sender: highest seq received with NO gap before it. Not the
  // latest seq seen: out-of-order chunks in flight when a connection drops mean
  // "latest seen" and "safe to resume from" differ.
  | { type: "chunk-ack"; id: string; contiguousSeq: number }
  // Receiver -> sender after a reconnect: resume this file from seq `fromSeq`.
  | { type: "resume-request"; id: string; fromSeq: number }
  // Sender -> receiver: whether it will resume, and the seq it will resume from.
  | { type: "resume-response"; id: string; accepted: boolean; fromSeq: number };

// --- Protocol v2 messages -------------------------------------------------

export const CAPABILITIES = [
  "transfer-v2",
  "sha256",
  "receipt",
  "folder-manifest",
  "folder-encryption",
  "empty-dirs",
  "resume-v2",
  "cancel",
  "pause",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

// The minimum set a peer must advertise for the v2 engine to be used. A peer
// that announces protocol >= 2 without these is incompatible: fail closed
// rather than silently falling back to the legacy protocol.
export const REQUIRED_V2_CAPABILITIES: readonly Capability[] = [
  "transfer-v2",
  "sha256",
  "receipt",
  "resume-v2",
  "cancel",
];
export const REQUIRED_FOLDER_CAPABILITIES: readonly Capability[] = ["folder-manifest"];
export const REQUIRED_FOLDER_ENCRYPTION_CAPABILITIES: readonly Capability[] = ["folder-encryption"];

export type TransferKind = "file" | "files" | "folder";

export interface HelloMessage {
  type: "hello";
  protocol: number;
  capabilities: Capability[];
  app?: string;
}

export interface TransferStartMessage {
  type: "v2-transfer-start";
  protocol: 2;
  transferId: string;
  kind: TransferKind;
  totalFiles: number;
  totalBytes: number;
  // Identity proof echoed by the receiver on resume: for single/batch files a
  // hash of name+size+lastModified (so an encrypted name is not leaked), for
  // folders the manifest identity digest.
  sourceKey: string;
  crypto?: CryptoHeader;
}

// Folder manifests can exceed a single DataChannel message (SCTP message size
// is ~256 KiB across browsers), so they travel as ordered base64 parts that the
// receiver reassembles within TRANSFER_LIMITS.maxManifestBytes.
export interface ManifestPartMessage {
  type: "v2-manifest-part";
  protocol: 2;
  transferId: string;
  index: number;
  count: number;
  data: string;
}

export interface ManifestAckMessage {
  type: "v2-manifest-ack";
  protocol: 2;
  transferId: string;
  ok: boolean;
  reason?: string;
}

export interface EntryStartMessage {
  type: "v2-entry-start";
  protocol: 2;
  transferId: string;
  id: string;
  index: number;
  size: number;
  // Only for single/batch files and only when unencrypted. Folder entry names
  // come from the (possibly encrypted) manifest, never from this message.
  name?: string;
  encName?: string;
  mimeType?: string;
}

export interface EntryChunkMessage {
  type: "v2-entry-chunk";
  protocol: 2;
  transferId: string;
  id: string;
  seq: number;
  offset: number;
  length: number;
}

export interface EntryEndMessage {
  type: "v2-entry-end";
  protocol: 2;
  transferId: string;
  id: string;
  sha256: string;
  bytes: number;
  chunks: number;
}

export interface EntryReceiptMessage {
  type: "v2-entry-receipt";
  protocol: 2;
  transferId: string;
  id: string;
  ok: boolean;
  sha256?: string;
  bytes?: number;
  reason?: string;
}

export interface TransferEndMessage {
  type: "v2-transfer-end";
  protocol: 2;
  transferId: string;
  files: number;
  bytes: number;
  digest: string;
}

export interface TransferReceiptMessage {
  type: "v2-transfer-receipt";
  protocol: 2;
  transferId: string;
  ok: boolean;
  digest?: string;
  files?: number;
  bytes?: number;
  reason?: string;
}

export interface TransferRejectMessage {
  type: "v2-transfer-reject";
  protocol: 2;
  transferId: string;
  reason: string;
}

export interface TransferCancelMessage {
  type: "v2-transfer-cancel";
  protocol: 2;
  transferId: string;
  reason?: string;
}

export interface ResumeEntryState {
  id: string;
  state: "done" | "partial" | "pending";
  fromSeq: number;
  receivedBytes: number;
  sha256?: string;
}

export interface ResumeRequestV2Message {
  type: "v2-resume-request";
  protocol: 2;
  transferId: string;
  sourceKey: string;
  kind: TransferKind;
  entries: ResumeEntryState[];
}

export interface ResumeResponseV2Message {
  type: "v2-resume-response";
  protocol: 2;
  transferId: string;
  accepted: boolean;
  reason?: string;
}

export interface ChunkAckV2Message {
  type: "v2-chunk-ack";
  protocol: 2;
  transferId: string;
  id: string;
  contiguousSeq: number;
  receivedBytes: number;
}

export type V2DataChannelMessage =
  | HelloMessage
  | TransferStartMessage
  | ManifestPartMessage
  | ManifestAckMessage
  | EntryStartMessage
  | EntryChunkMessage
  | EntryEndMessage
  | EntryReceiptMessage
  | TransferEndMessage
  | TransferReceiptMessage
  | TransferRejectMessage
  | TransferCancelMessage
  | ResumeRequestV2Message
  | ResumeResponseV2Message
  | ChunkAckV2Message;

export type DataChannelMessage = LegacyDataChannelMessage | V2DataChannelMessage;

export function isV2Message(message: unknown): message is V2DataChannelMessage {
  if (!message || typeof message !== "object") return false;
  const type = (message as { type?: unknown }).type;
  return typeof type === "string" && (type === "hello" || type.startsWith("v2-"));
}
