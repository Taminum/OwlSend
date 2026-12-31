// Transfer Core shared logic: capability negotiation, manifest validation and
// normalization, canonical digests, and the pure send/receive bookkeeping state
// machines. Nothing here touches the DOM or WebRTC — the web engine is a thin
// adapter around these rules, and the same rules are unit-tested directly.
import { TRANSFER_LIMITS } from "./transferLimits.js";
import { CHUNK_SIZE, PROTOCOL_VERSION } from "./transferLimits.js";
import {
  CAPABILITIES,
  REQUIRED_V2_CAPABILITIES,
  REQUIRED_FOLDER_CAPABILITIES,
  REQUIRED_FOLDER_ENCRYPTION_CAPABILITIES,
  type Capability,
  type HelloMessage,
  type ResumeEntryState,
  type ResumeRequestV2Message,
  type ResumeResponseV2Message,
  type TransferKind,
  type TransferReceiptMessage,
  type EntryReceiptMessage,
} from "./transferProtocol.js";
import {
  checkRelativePath,
  collisionKey,
  normalizePathSegment,
  sanitizeFileName,
  sanitizeMimeType,
} from "./pathSafety.js";
import { sha256Hex } from "./sha256.js";

// --- Capability negotiation -------------------------------------------------

export type NegotiatedMode = "v2" | "legacy";

export type NegotiationResult =
  | { ok: true; mode: "v2"; capabilities: Set<string> }
  | { ok: true; mode: "legacy"; capabilities: Set<string> }
  | { ok: false; reason: string };

export function localCapabilities(): Capability[] {
  return [...CAPABILITIES];
}

// `remoteHello` is null when the peer never sent one (an old client, or the
// negotiation timer expired). Old clients speak legacy v1; a peer that
// announces protocol >= 2 without the required v2 capabilities is incompatible
// and we fail closed instead of silently downgrading security/integrity.
export function negotiateProtocol(
  localCaps: readonly string[],
  remoteHello: HelloMessage | null,
): NegotiationResult {
  void localCaps;
  if (remoteHello === null) return { ok: true, mode: "legacy", capabilities: new Set() };
  if (!remoteHello || typeof remoteHello !== "object") return { ok: false, reason: "invalid_hello" };
  const protocol = remoteHello.protocol;
  if (typeof protocol !== "number" || !Number.isInteger(protocol) || protocol < 1) {
    return { ok: false, reason: "invalid_protocol" };
  }
  if (!Array.isArray(remoteHello.capabilities)) return { ok: false, reason: "invalid_capabilities" };
  const caps = new Set<string>();
  for (const cap of remoteHello.capabilities) {
    if (typeof cap === "string" && cap.length <= 64) caps.add(cap);
  }
  if (protocol < PROTOCOL_VERSION) return { ok: true, mode: "legacy", capabilities: caps };
  for (const required of REQUIRED_V2_CAPABILITIES) {
    if (!caps.has(required)) return { ok: false, reason: "incompatible_peer_capabilities" };
  }
  return { ok: true, mode: "v2", capabilities: caps };
}

export type SendCompatibility = { ok: true; legacy: boolean } | { ok: false; reason: string };

// Decide whether a planned transfer may proceed in the negotiated mode. Legacy
// peers are supported for plain single/batch files and (small enough) plain
// folders; encrypted folders are fail-closed because the legacy protocol has no
// way to protect the manifest/paths/names.
export function checkSendCompatibility(args: {
  mode: NegotiatedMode | "incompatible";
  capabilities?: ReadonlySet<string> | readonly string[];
  kind: TransferKind;
  encrypted: boolean;
  manifest: NormalizedManifest;
}): SendCompatibility {
  const { mode, kind, encrypted, manifest } = args;
  if (mode === "incompatible") return { ok: false, reason: "incompatible_peer" };
  const caps =
    args.capabilities instanceof Set
      ? (args.capabilities as ReadonlySet<string>)
      : new Set<string>(args.capabilities ?? []);
  if (mode === "legacy") {
    if (kind === "folder" && encrypted) return { ok: false, reason: "legacy_peer_no_folder_encryption" };
    if (kind === "folder" && manifest.entries.length === 0) {
      return { ok: false, reason: "legacy_empty_folder_unsupported" };
    }
    if (kind === "folder") {
      const legacyManifest = {
        type: "manifest",
        folderName: manifest.folderName,
        entries: manifest.entries.map((e) => ({ id: e.id, relativePath: e.relativePath, size: e.size })),
      };
      if (JSON.stringify(legacyManifest).length > TRANSFER_LIMITS.legacyMaxManifestBytes) {
        return { ok: false, reason: "legacy_manifest_too_large" };
      }
    }
    return { ok: true, legacy: true };
  }
  if (kind === "folder") {
    for (const required of REQUIRED_FOLDER_CAPABILITIES) {
      if (!caps.has(required)) return { ok: false, reason: "peer_lacks_folder_manifest" };
    }
    if (encrypted) {
      for (const required of REQUIRED_FOLDER_ENCRYPTION_CAPABILITIES) {
        if (!caps.has(required)) return { ok: false, reason: "peer_lacks_folder_encryption" };
      }
    }
  }
  return { ok: true, legacy: false };
}

// --- Manifest validation / normalization / digests --------------------------

export interface ManifestFileInput {
  id: string;
  relativePath: string;
  size: number;
  mimeType?: string;
}

export interface ManifestInput {
  folderName?: string;
  entries: ManifestFileInput[];
  dirs?: string[];
}

export interface NormalizedManifest {
  kind: TransferKind;
  folderName: string;
  entries: { id: string; relativePath: string; size: number; mimeType: string }[];
  dirs: string[];
  totalFiles: number;
  totalBytes: number;
  identityDigest: string;
}

export type ManifestResult = { ok: true; value: NormalizedManifest } | { ok: false; reason: string };

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

export function expectedChunksForSize(size: number): number {
  return Math.ceil(size / CHUNK_SIZE);
}

export function canonicalManifestText(m: Pick<NormalizedManifest, "kind" | "folderName" | "entries" | "dirs">): string {
  const lines = [`kind\t${m.kind}`, `folder\t${m.folderName}`];
  for (const e of m.entries) lines.push(`file\t${e.id}\t${e.relativePath}\t${e.size}`);
  for (const d of [...m.dirs].sort()) lines.push(`dir\t${d}`);
  return lines.join("\n");
}

export function manifestIdentityDigest(m: Pick<NormalizedManifest, "kind" | "folderName" | "entries" | "dirs">): string {
  return sha256Hex(canonicalManifestText(m));
}

export function transferDigestInput(manifest: NormalizedManifest, hashes: Record<string, string>): string {
  const lines = [`kind\t${manifest.kind}`, `folder\t${manifest.folderName}`];
  for (const e of manifest.entries) lines.push(`file\t${e.id}\t${e.relativePath}\t${e.size}\t${hashes[e.id] ?? ""}`);
  for (const d of [...manifest.dirs].sort()) lines.push(`dir\t${d}`);
  return lines.join("\n");
}

export function computeTransferDigest(manifest: NormalizedManifest, hashes: Record<string, string>): string {
  return sha256Hex(transferDigestInput(manifest, hashes));
}

function validateManifestPath(
  relativePath: unknown,
  kind: TransferKind,
  allowBackslash: boolean,
): { ok: true; parts: string[] } | { ok: false; reason: string } {
  return checkRelativePath(relativePath, {
    allowBackslash,
    singleSegment: kind !== "folder",
  });
}

// Strict receiver-side validation of an untrusted manifest. Anything invalid
// rejects the whole manifest (fail closed) rather than skipping entries.
export function validateManifest(input: unknown, opts: { kind: TransferKind }): ManifestResult {
  if (!input || typeof input !== "object") return { ok: false, reason: "invalid_manifest" };
  const kind = opts.kind;
  if (kind !== "file" && kind !== "files" && kind !== "folder") return { ok: false, reason: "invalid_kind" };
  const raw = input as { folderName?: unknown; entries?: unknown; dirs?: unknown };
  if (!Array.isArray(raw.entries)) return { ok: false, reason: "invalid_entries" };
  if (raw.entries.length > TRANSFER_LIMITS.maxEntries) return { ok: false, reason: "too_many_entries" };
  if (kind === "file" && raw.entries.length !== 1) return { ok: false, reason: "invalid_file_count" };
  if (kind === "files" && raw.entries.length < 1) return { ok: false, reason: "invalid_file_count" };

  const rawDirs = raw.dirs === undefined ? [] : raw.dirs;
  if (!Array.isArray(rawDirs)) return { ok: false, reason: "invalid_dirs" };
  if (rawDirs.length > TRANSFER_LIMITS.maxDirs) return { ok: false, reason: "too_many_dirs" };
  if (kind !== "folder" && rawDirs.length > 0) return { ok: false, reason: "unexpected_dirs" };
  if (kind === "folder" && raw.entries.length === 0 && rawDirs.length === 0) {
    return { ok: false, reason: "empty_manifest" };
  }

  const folderName =
    kind === "folder"
      ? sanitizeFileName(typeof raw.folderName === "string" ? raw.folderName : "", "folder")
      : "";

  const entries: NormalizedManifest["entries"] = [];
  const ids = new Set<string>();
  const fileKeys = new Set<string>();
  const dirKeys = new Set<string>();
  const allKeys: string[] = [];
  let totalBytes = 0;

  for (let i = 0; i < raw.entries.length; i++) {
    const entry = raw.entries[i] as Partial<ManifestFileInput> | null;
    if (!entry || typeof entry !== "object") return { ok: false, reason: "invalid_entry" };
    if (typeof entry.id !== "string" || !ID_RE.test(entry.id)) return { ok: false, reason: "invalid_entry_id" };
    if (ids.has(entry.id)) return { ok: false, reason: "duplicate_entry_id" };
    ids.add(entry.id);

    const pathCheck = validateManifestPath(entry.relativePath, kind, false);
    if (!pathCheck.ok) return { ok: false, reason: `invalid_path:${pathCheck.reason}` };
    const relativePath = pathCheck.parts.join("/");
    const key = collisionKey(relativePath);
    if (fileKeys.has(key) || dirKeys.has(key)) return { ok: false, reason: "name_collision" };
    fileKeys.add(key);
    allKeys.push(key);

    const size = entry.size;
    if (typeof size !== "number" || !Number.isInteger(size) || size < 0 || size > TRANSFER_LIMITS.maxFileSize) {
      return { ok: false, reason: "invalid_size" };
    }
    if (totalBytes > TRANSFER_LIMITS.maxTotalBytes - size) return { ok: false, reason: "total_size_too_large" };
    totalBytes += size;

    entries.push({
      id: entry.id,
      relativePath,
      size,
      mimeType: sanitizeMimeType(entry.mimeType),
    });
  }

  const dirs: string[] = [];
  for (const rawDir of rawDirs) {
    const pathCheck = validateManifestPath(rawDir, "folder", false);
    if (!pathCheck.ok) return { ok: false, reason: `invalid_dir:${pathCheck.reason}` };
    const dirPath = pathCheck.parts.join("/");
    const key = collisionKey(dirPath);
    if (fileKeys.has(key) || dirKeys.has(key)) return { ok: false, reason: "name_collision" };
    dirKeys.add(key);
    allKeys.push(key);
    dirs.push(dirPath);
  }

  // A file can never also be an ancestor directory of another entry.
  for (const key of allKeys) {
    const parts = key.split("/");
    let ancestor = "";
    for (let i = 0; i < parts.length - 1; i++) {
      ancestor = ancestor ? `${ancestor}/${parts[i]}` : parts[i];
      if (fileKeys.has(ancestor)) return { ok: false, reason: "path_conflict" };
    }
  }

  const normalized: NormalizedManifest = {
    kind,
    folderName,
    entries,
    dirs,
    totalFiles: entries.length,
    totalBytes,
    identityDigest: "",
  };
  normalized.identityDigest = manifestIdentityDigest(normalized);
  return { ok: true, value: normalized };
}

function splitPath(raw: string): string[] {
  return raw.split(/[\\/]/).filter((part) => part.length > 0);
}

function renameWithSuffix(parts: string[], used: Set<string>, isDir: boolean): string[] | null {
  const baseParts = [...parts];
  const last = baseParts[baseParts.length - 1];
  const dot = isDir ? -1 : last.lastIndexOf(".");
  const stem = dot > 0 ? last.slice(0, dot) : last;
  const ext = dot > 0 ? last.slice(dot) : "";
  for (let n = 1; n <= 9999; n++) {
    const candidateLast = `${stem} (${n})${ext}`;
    const candidateParts = [...baseParts.slice(0, -1), candidateLast];
    const key = collisionKey(candidateParts.join("/"));
    if (!used.has(key)) return candidateParts;
  }
  return null;
}

export interface NormalizeManifestInput {
  folderName: string;
  entries: { relativePath: string; size: number; mimeType?: string }[];
  dirs?: string[];
}

// Sender-side normalization: sanitize names that are invalid on common
// filesystems (Windows reserved names, trailing dots/spaces, invalid chars) and
// resolve case-insensitive collisions deterministically, then run the same
// strict validation the receiver will run.
export function normalizeManifestForSend(
  input: NormalizeManifestInput,
  kind: TransferKind,
  opts: { idPrefix?: string } = {},
): { ok: true; manifest: NormalizedManifest } | { ok: false; reason: string } {
  if (!Array.isArray(input.entries)) return { ok: false, reason: "invalid_entries" };
  if (input.entries.length > TRANSFER_LIMITS.maxEntries) return { ok: false, reason: "too_many_entries" };
  const idPrefix = opts.idPrefix ?? "e";

  const used = new Set<string>();
  const entries: ManifestFileInput[] = [];

  for (let i = 0; i < input.entries.length; i++) {
    const raw = input.entries[i];
    if (!raw || typeof raw.relativePath !== "string") return { ok: false, reason: "invalid_entry" };
    let parts = splitPath(raw.relativePath).map(normalizePathSegment);
    if (kind !== "folder") parts = [parts[parts.length - 1] ?? normalizePathSegment(raw.relativePath)];
    if (parts.length === 0) return { ok: false, reason: "invalid_path" };
    if (parts.length > TRANSFER_LIMITS.maxDepth) return { ok: false, reason: "too_deep" };
    let relativePath = parts.join("/");
    if (relativePath.length > TRANSFER_LIMITS.maxPathLength) return { ok: false, reason: "path_too_long" };
    let key = collisionKey(relativePath);
    if (used.has(key)) {
      const renamed = renameWithSuffix(parts, used, false);
      if (!renamed) return { ok: false, reason: "name_collision" };
      parts = renamed;
      relativePath = parts.join("/");
      key = collisionKey(relativePath);
    }
    used.add(key);
    entries.push({
      id: `${idPrefix}${i}`,
      relativePath,
      size: raw.size,
      mimeType: raw.mimeType,
    });
  }

  const dirs: string[] = [];
  for (const rawDir of input.dirs ?? []) {
    if (typeof rawDir !== "string") continue;
    let parts = splitPath(rawDir).map(normalizePathSegment);
    if (parts.length === 0) continue;
    if (parts.length > TRANSFER_LIMITS.maxDepth) continue;
    let dirPath = parts.join("/");
    if (dirPath.length > TRANSFER_LIMITS.maxPathLength) continue;
    let key = collisionKey(dirPath);
    if (used.has(key) || dirs.some((d) => collisionKey(d) === key)) {
      const renamed = renameWithSuffix(parts, new Set([...used, ...dirs.map((d) => collisionKey(d))]), true);
      if (!renamed) continue;
      parts = renamed;
      dirPath = parts.join("/");
      key = collisionKey(dirPath);
    }
    dirs.push(dirPath);
  }

  const folderName =
    kind === "folder" ? sanitizeFileName(input.folderName, "folder") : "";
  const validated = validateManifest({ folderName, entries, dirs }, { kind });
  if (!validated.ok) return { ok: false, reason: validated.reason };
  return { ok: true, manifest: validated.value };
}

// --- Receive bookkeeping ----------------------------------------------------

export type EntryPhase = "pending" | "receiving" | "verifying" | "done" | "failed";

export interface ReceiveEntrySnapshot {
  id: string;
  index: number;
  relativePath: string;
  size: number;
  mimeType: string;
  phase: EntryPhase;
  acceptedSeq: number;
  contiguousSeq: number;
  receivedBytes: number;
  sha256?: string;
  reason?: string;
}

interface ReceiveEntryInternal extends ReceiveEntrySnapshot {
  bytesSinceAck: number;
}

export interface ReceiveChunkResult {
  ok: true;
  duplicate: boolean;
  plainLength: number;
  seq: number;
}

export interface ReceiveTrackerOptions {
  transferId: string;
  kind: TransferKind;
  manifest: NormalizedManifest;
  encrypted: boolean;
}

export class ReceiveTracker {
  readonly transferId: string;
  readonly kind: TransferKind;
  readonly manifest: NormalizedManifest;
  readonly encrypted: boolean;
  private order: string[] = [];
  private map = new Map<string, ReceiveEntryInternal>();

  constructor(opts: ReceiveTrackerOptions) {
    this.transferId = opts.transferId;
    this.kind = opts.kind;
    this.manifest = opts.manifest;
    this.encrypted = opts.encrypted;
    opts.manifest.entries.forEach((entry, index) => {
      this.order.push(entry.id);
      this.map.set(entry.id, {
        id: entry.id,
        index,
        relativePath: entry.relativePath,
        size: entry.size,
        mimeType: entry.mimeType,
        phase: "pending",
        acceptedSeq: -1,
        contiguousSeq: -1,
        receivedBytes: 0,
        bytesSinceAck: 0,
      });
    });
  }

  getEntry(id: string): ReceiveEntrySnapshot | undefined {
    const e = this.map.get(id);
    return e ? this.snapshotEntry(e) : undefined;
  }

  private snapshotEntry(e: ReceiveEntryInternal): ReceiveEntrySnapshot {
    return {
      id: e.id,
      index: e.index,
      relativePath: e.relativePath,
      size: e.size,
      mimeType: e.mimeType,
      phase: e.phase,
      acceptedSeq: e.acceptedSeq,
      contiguousSeq: e.contiguousSeq,
      receivedBytes: e.receivedBytes,
      sha256: e.sha256,
      reason: e.reason,
    };
  }

  entries(): ReceiveEntrySnapshot[] {
    return this.order.map((id) => this.snapshotEntry(this.map.get(id)!));
  }

  startEntry(
    id: string,
  ): { ok: true; resumed: boolean; contiguousSeq: number; receivedBytes: number; index: number } | { ok: false; reason: string } {
    const entry = this.map.get(id);
    if (!entry) return { ok: false, reason: "unknown_entry" };
    if (entry.phase === "done") return { ok: false, reason: "entry_already_done" };
    if (entry.phase === "failed") return { ok: false, reason: "entry_failed" };
    const resumed = entry.phase === "receiving";
    if (!resumed) entry.phase = "receiving";
    return {
      ok: true,
      resumed,
      contiguousSeq: entry.contiguousSeq,
      receivedBytes: entry.receivedBytes,
      index: entry.index,
    };
  }

  acceptChunk(
    id: string,
    seq: number,
    offset: number,
    length: number,
    payloadLength: number,
  ): ReceiveChunkResult | { ok: false; reason: string } {
    const entry = this.map.get(id);
    if (!entry) return { ok: false, reason: "unknown_entry" };
    if (entry.phase === "done") return { ok: false, reason: "entry_already_done" };
    if (entry.phase === "failed") return { ok: false, reason: "entry_failed" };
    if (entry.phase !== "receiving") return { ok: false, reason: "entry_not_started" };
    if (!Number.isInteger(seq) || seq < 0) return { ok: false, reason: "invalid_seq" };
    if (!Number.isInteger(offset) || offset !== seq * CHUNK_SIZE) return { ok: false, reason: "invalid_offset" };
    if (!Number.isInteger(length) || length <= 0 || length > CHUNK_SIZE) return { ok: false, reason: "invalid_length" };
    if (offset + length > entry.size) return { ok: false, reason: "chunk_exceeds_size" };
    const expectedPayload = this.encrypted ? length + 16 : length;
    if (payloadLength !== expectedPayload) return { ok: false, reason: "payload_length_mismatch" };

    if (seq <= entry.contiguousSeq || seq <= entry.acceptedSeq) {
      return { ok: true, duplicate: true, plainLength: length, seq };
    }
    if (seq !== entry.acceptedSeq + 1) return { ok: false, reason: "chunk_gap" };
    entry.acceptedSeq = seq;
    return { ok: true, duplicate: false, plainLength: length, seq };
  }

  markWritten(
    id: string,
    seq: number,
    plainLength: number,
  ):
    | { ok: true; duplicate: boolean; ackNeeded: boolean; contiguousSeq: number; receivedBytes: number }
    | { ok: false; reason: string } {
    const entry = this.map.get(id);
    if (!entry) return { ok: false, reason: "unknown_entry" };
    if (seq <= entry.contiguousSeq) {
      return {
        ok: true,
        duplicate: true,
        ackNeeded: false,
        contiguousSeq: entry.contiguousSeq,
        receivedBytes: entry.receivedBytes,
      };
    }
    if (seq !== entry.contiguousSeq + 1) return { ok: false, reason: "write_out_of_order" };
    if (entry.receivedBytes + plainLength > entry.size) return { ok: false, reason: "size_overflow" };
    entry.contiguousSeq = seq;
    entry.receivedBytes += plainLength;
    entry.bytesSinceAck += plainLength;
    let ackNeeded = false;
    if (entry.bytesSinceAck >= TRANSFER_LIMITS.ackIntervalBytes) {
      entry.bytesSinceAck = 0;
      ackNeeded = true;
    }
    return {
      ok: true,
      duplicate: false,
      ackNeeded,
      contiguousSeq: entry.contiguousSeq,
      receivedBytes: entry.receivedBytes,
    };
  }

  finishEntry(
    id: string,
    sender: { sha256: string; bytes: number; chunks: number },
    computedSha256: string,
  ): { ok: true; sha256: string } | { ok: false; reason: string } {
    const entry = this.map.get(id);
    if (!entry) return { ok: false, reason: "unknown_entry" };
    if (entry.phase === "done") return { ok: false, reason: "entry_already_done" };
    if (entry.phase === "failed") return { ok: false, reason: "entry_failed" };
    if (entry.phase !== "receiving") return { ok: false, reason: "entry_not_started" };
    const expectedChunks = expectedChunksForSize(entry.size);
    if (sender.bytes !== entry.size || entry.receivedBytes !== entry.size) {
      return { ok: false, reason: "size_mismatch" };
    }
    if (sender.chunks !== expectedChunks) return { ok: false, reason: "chunk_count_mismatch" };
    if (entry.acceptedSeq !== expectedChunks - 1 || entry.contiguousSeq !== expectedChunks - 1) {
      return { ok: false, reason: "incomplete_entry" };
    }
    if (!isSha256Hex(sender.sha256) || !isSha256Hex(computedSha256)) {
      return { ok: false, reason: "invalid_hash" };
    }
    if (sender.sha256.toLowerCase() !== computedSha256.toLowerCase()) {
      return { ok: false, reason: "hash_mismatch" };
    }
    entry.sha256 = computedSha256.toLowerCase();
    entry.phase = "done";
    return { ok: true, sha256: entry.sha256 };
  }

  failEntry(id: string, reason: string): void {
    const entry = this.map.get(id);
    if (entry && entry.phase !== "done") {
      entry.phase = "failed";
      entry.reason = reason;
    }
  }

  failAll(reason: string): void {
    for (const entry of this.map.values()) {
      if (entry.phase !== "done") {
        entry.phase = "failed";
        entry.reason = reason;
      }
    }
  }

  resumeEntries(): ResumeEntryState[] {
    return this.order.map((id) => {
      const e = this.map.get(id)!;
      const chunks = expectedChunksForSize(e.size);
      if (e.phase === "done") {
        return { id: e.id, state: "done", fromSeq: chunks, receivedBytes: e.size, sha256: e.sha256 };
      }
      if (e.phase === "receiving" || e.contiguousSeq >= 0) {
        return { id: e.id, state: "partial", fromSeq: e.contiguousSeq + 1, receivedBytes: e.receivedBytes };
      }
      return { id: e.id, state: "pending", fromSeq: 0, receivedBytes: 0 };
    });
  }

  summary(): {
    filesDone: number;
    totalFiles: number;
    bytesWritten: number;
    totalBytes: number;
    allDone: boolean;
  } {
    let filesDone = 0;
    let bytesWritten = 0;
    for (const e of this.map.values()) {
      if (e.phase === "done") filesDone += 1;
      bytesWritten += e.receivedBytes;
    }
    return {
      filesDone,
      totalFiles: this.manifest.entries.length,
      bytesWritten,
      totalBytes: this.manifest.totalBytes,
      allDone: filesDone === this.manifest.entries.length,
    };
  }

  hasInProgress(): boolean {
    for (const e of this.map.values()) {
      if (e.phase === "receiving" || e.phase === "verifying") return true;
    }
    return false;
  }

  allDone(): boolean {
    for (const e of this.map.values()) if (e.phase !== "done") return false;
    return true;
  }

  hashes(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const e of this.map.values()) if (e.sha256) out[e.id] = e.sha256;
    return out;
  }

  verifyTransferEnd(args: {
    files: number;
    bytes: number;
    digest: string;
  }): { ok: true; digest: string } | { ok: false; reason: string } {
    if (!this.allDone()) return { ok: false, reason: "incomplete_transfer" };
    if (args.files !== this.manifest.entries.length) return { ok: false, reason: "file_count_mismatch" };
    if (args.bytes !== this.manifest.totalBytes) return { ok: false, reason: "total_bytes_mismatch" };
    if (!isSha256Hex(args.digest)) return { ok: false, reason: "invalid_digest" };
    const expected = computeTransferDigest(this.manifest, this.hashes());
    if (args.digest.toLowerCase() !== expected) return { ok: false, reason: "digest_mismatch" };
    return { ok: true, digest: expected };
  }
}

// --- Send bookkeeping -------------------------------------------------------

export type SendEntryPhase = "pending" | "sending" | "sent" | "verified" | "failed";

export interface SendEntrySnapshot {
  id: string;
  index: number;
  relativePath: string;
  size: number;
  chunks: number;
  chunksBefore: number;
  nextSeq: number;
  ackedSeq: number;
  phase: SendEntryPhase;
  sha256?: string;
  reason?: string;
}

interface SendEntryInternal extends SendEntrySnapshot {}

export interface ResumePlanItem {
  id: string;
  index: number;
  skip: boolean;
  fromSeq: number;
}

export interface SendTrackerOptions {
  transferId: string;
  kind: TransferKind;
  manifest: NormalizedManifest;
  sourceKey: string;
  encrypted: boolean;
}

export class SendTracker {
  readonly transferId: string;
  readonly kind: TransferKind;
  readonly manifest: NormalizedManifest;
  readonly sourceKey: string;
  readonly encrypted: boolean;
  private order: string[] = [];
  private map = new Map<string, SendEntryInternal>();
  private transferEndDigest: string | null = null;

  constructor(opts: SendTrackerOptions) {
    this.transferId = opts.transferId;
    this.kind = opts.kind;
    this.manifest = opts.manifest;
    this.sourceKey = opts.sourceKey;
    this.encrypted = opts.encrypted;
    let chunksBefore = 0;
    opts.manifest.entries.forEach((entry, index) => {
      const chunks = expectedChunksForSize(entry.size);
      this.order.push(entry.id);
      this.map.set(entry.id, {
        id: entry.id,
        index,
        relativePath: entry.relativePath,
        size: entry.size,
        chunks,
        chunksBefore,
        nextSeq: 0,
        ackedSeq: -1,
        phase: "pending",
      });
      chunksBefore += chunks;
    });
  }

  getEntry(id: string): SendEntrySnapshot | undefined {
    const e = this.map.get(id);
    return e ? { ...e } : undefined;
  }

  entries(): SendEntrySnapshot[] {
    return this.order.map((id) => ({ ...this.map.get(id)! }));
  }

  beginEntry(id: string, fromSeq?: number): { ok: true; index: number; fromSeq: number } | { ok: false; reason: string } {
    const e = this.map.get(id);
    if (!e) return { ok: false, reason: "unknown_entry" };
    if (e.phase === "verified") return { ok: false, reason: "entry_already_done" };
    if (e.phase === "failed") return { ok: false, reason: "entry_failed" };
    const start = fromSeq ?? 0;
    if (!Number.isInteger(start) || start < 0 || start > e.chunks) return { ok: false, reason: "invalid_from_seq" };
    e.phase = "sending";
    e.nextSeq = start;
    e.ackedSeq = Math.min(e.ackedSeq, start - 1);
    return { ok: true, index: e.index, fromSeq: start };
  }

  noteChunkSent(id: string, seq: number): void {
    const e = this.map.get(id);
    if (!e) return;
    if (seq + 1 > e.nextSeq) e.nextSeq = seq + 1;
  }

  noteAck(id: string, contiguousSeq: number): void {
    const e = this.map.get(id);
    if (!e) return;
    if (!Number.isInteger(contiguousSeq)) return;
    const clamped = Math.max(-1, Math.min(contiguousSeq, e.chunks - 1));
    if (clamped > e.ackedSeq) e.ackedSeq = clamped;
  }

  noteFileEnd(
    id: string,
    args: { sha256: string; bytes: number; chunks: number },
  ): { ok: true } | { ok: false; reason: string } {
    const e = this.map.get(id);
    if (!e) return { ok: false, reason: "unknown_entry" };
    if (!isSha256Hex(args.sha256)) return { ok: false, reason: "invalid_hash" };
    if (args.bytes !== e.size) return { ok: false, reason: "size_mismatch" };
    if (args.chunks !== e.chunks) return { ok: false, reason: "chunk_count_mismatch" };
    e.sha256 = args.sha256.toLowerCase();
    e.phase = "sent";
    return { ok: true };
  }

  noteReceipt(id: string, msg: EntryReceiptMessage): { ok: true; verified: boolean } | { ok: false; reason: string } {
    const e = this.map.get(id);
    if (!e) return { ok: false, reason: "unknown_entry" };
    if (!msg.ok) {
      e.phase = "failed";
      e.reason = msg.reason ?? "receipt_rejected";
      return { ok: false, reason: e.reason };
    }
    if (!e.sha256) return { ok: false, reason: "unexpected_receipt" };
    if (msg.sha256 && msg.sha256.toLowerCase() !== e.sha256) return { ok: false, reason: "hash_mismatch" };
    if (msg.bytes !== undefined && msg.bytes !== e.size) return { ok: false, reason: "size_mismatch" };
    e.phase = "verified";
    return { ok: true, verified: true };
  }

  noteTransferEnd(digest: string): { ok: true } | { ok: false; reason: string } {
    if (!isSha256Hex(digest)) return { ok: false, reason: "invalid_digest" };
    const expected = computeTransferDigest(this.manifest, this.hashes());
    if (digest.toLowerCase() !== expected) return { ok: false, reason: "digest_mismatch" };
    this.transferEndDigest = expected;
    return { ok: true };
  }

  hashes(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const e of this.map.values()) if (e.sha256) out[e.id] = e.sha256;
    return out;
  }

  verifyTransferReceipt(msg: TransferReceiptMessage): { ok: true } | { ok: false; reason: string } {
    if (msg.transferId !== this.transferId) return { ok: false, reason: "transfer_mismatch" };
    if (!msg.ok) return { ok: false, reason: msg.reason ?? "receipt_rejected" };
    for (const e of this.map.values()) {
      if (e.phase !== "verified") return { ok: false, reason: "entries_not_verified" };
    }
    if (msg.files !== this.manifest.entries.length) return { ok: false, reason: "file_count_mismatch" };
    if (msg.bytes !== this.manifest.totalBytes) return { ok: false, reason: "total_bytes_mismatch" };
    const expected = computeTransferDigest(this.manifest, this.hashes());
    if (!msg.digest || msg.digest.toLowerCase() !== expected) return { ok: false, reason: "digest_mismatch" };
    if (this.transferEndDigest && this.transferEndDigest !== expected) return { ok: false, reason: "digest_mismatch" };
    return { ok: true };
  }

  // Validate a receiver's resume-request against the active transfer and the
  // local source identity. Without proof that this is the same transfer and the
  // same source, resume is refused (fail closed) rather than mixing data.
  resumeDecision(
    req: ResumeRequestV2Message,
  ): { ok: true; plan: ResumePlanItem[] } | { ok: false; reason: string } {
    if (!req || typeof req !== "object") return { ok: false, reason: "invalid_resume_request" };
    if (req.transferId !== this.transferId) return { ok: false, reason: "transfer_mismatch" };
    if (req.sourceKey !== this.sourceKey) return { ok: false, reason: "source_mismatch" };
    if (req.kind !== this.kind) return { ok: false, reason: "kind_mismatch" };
    if (!Array.isArray(req.entries) || req.entries.length !== this.manifest.entries.length) {
      return { ok: false, reason: "entry_list_mismatch" };
    }
    const byId = new Map<string, ResumeEntryState>();
    for (const raw of req.entries) {
      if (!raw || typeof raw !== "object" || typeof raw.id !== "string") return { ok: false, reason: "invalid_resume_entry" };
      if (byId.has(raw.id)) return { ok: false, reason: "duplicate_resume_entry" };
      if (!this.map.has(raw.id)) return { ok: false, reason: "unknown_resume_entry" };
      byId.set(raw.id, raw);
    }
    if (byId.size !== this.order.length) return { ok: false, reason: "entry_list_mismatch" };

    const plan: ResumePlanItem[] = [];
    for (const id of this.order) {
      const e = this.map.get(id)!;
      const r = byId.get(id);
      if (!r) return { ok: false, reason: "entry_list_mismatch" };
      if (r.state !== "done" && r.state !== "partial" && r.state !== "pending") {
        return { ok: false, reason: "invalid_resume_state" };
      }
      if (!Number.isInteger(r.fromSeq) || r.fromSeq < 0 || r.fromSeq > e.chunks) {
        return { ok: false, reason: "invalid_from_seq" };
      }
      if (r.state === "done") {
        if (e.phase !== "sent" && e.phase !== "verified") return { ok: false, reason: "inconsistent_resume_state" };
        if (!r.sha256 || !isSha256Hex(r.sha256)) return { ok: false, reason: "invalid_resume_hash" };
        if (!e.sha256 || r.sha256.toLowerCase() !== e.sha256) return { ok: false, reason: "hash_mismatch" };
        if (r.fromSeq !== e.chunks) return { ok: false, reason: "invalid_resume_offset" };
        plan.push({ id, index: e.index, skip: true, fromSeq: r.fromSeq });
        continue;
      }
      if (r.state === "partial") {
        if (e.phase === "pending") return { ok: false, reason: "inconsistent_resume_state" };
        if (e.phase === "sending" && r.fromSeq > e.nextSeq) return { ok: false, reason: "resume_ahead_of_source" };
        plan.push({ id, index: e.index, skip: false, fromSeq: r.fromSeq });
        continue;
      }
      // pending
      if (r.fromSeq !== 0) return { ok: false, reason: "invalid_resume_offset" };
      plan.push({ id, index: e.index, skip: false, fromSeq: 0 });
    }
    return { ok: true, plan };
  }

  applyResumePlan(plan: ResumePlanItem[]): void {
    for (const item of plan) {
      const e = this.map.get(item.id);
      if (!e) continue;
      if (item.skip) {
        e.phase = "verified";
      } else {
        e.phase = "sending";
        e.nextSeq = item.fromSeq;
        e.ackedSeq = item.fromSeq - 1;
      }
    }
  }

  summary(): {
    filesVerified: number;
    totalFiles: number;
    bytesVerified: number;
    totalBytes: number;
    allVerified: boolean;
  } {
    let filesVerified = 0;
    let bytesVerified = 0;
    for (const e of this.map.values()) {
      if (e.phase === "verified") {
        filesVerified += 1;
        bytesVerified += e.size;
      }
    }
    return {
      filesVerified,
      totalFiles: this.manifest.entries.length,
      bytesVerified,
      totalBytes: this.manifest.totalBytes,
      allVerified: filesVerified === this.manifest.entries.length,
    };
  }
}

export function buildResumeResponse(
  transferId: string,
  accepted: boolean,
  reason?: string,
): ResumeResponseV2Message {
  return {
    type: "v2-resume-response",
    protocol: 2,
    transferId,
    accepted,
    ...(reason ? { reason } : {}),
  };
}

export function sanitizeReason(reason: unknown, fallback = "error"): string {
  if (typeof reason !== "string") return fallback;
  const cleaned = reason.replace(/[^a-zA-Z0-9_:.-]/g, "_").slice(0, 64);
  return cleaned || fallback;
}
