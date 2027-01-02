// Streaming transfer receiver: handles both protocol v2 (manifest, per-entry
// SHA-256 verification, explicit receipts, resume) and legacy v1 messages from
// old clients. All bytes go straight into a bounded sink (OPFS / native IPC /
// capped memory); nothing is accumulated in JS memory per file.
import {
  CHUNK_SIZE,
  TRANSFER_LIMITS,
  ReceiveTracker,
  Sha256,
  buildAad,
  buildIv,
  checkRelativePath,
  collisionKey,
  decryptChunk,
  decryptManifestJson,
  decryptName,
  deriveKey,
  expectedChunksForSize,
  fromBase64,
  isSha256Hex,
  normalizePathSegment,
  sanitizeFileName,
  sanitizeMimeType,
  sanitizeReason,
  v2EntryChunkAad,
  v2EntryChunkIv,
  validateManifest,
  type CryptoHeader,
  type DataChannelMessage,
  type EntryEndMessage,
  type EntryReceiptMessage,
  type EntryStartMessage,
  type EntryChunkMessage,
  type ManifestAckMessage,
  type ManifestPartMessage,
  type NormalizedManifest,
  type ResumeRequestV2Message,
  type ResumeResponseV2Message,
  type TransferCancelMessage,
  type TransferEndMessage,
  type TransferKind,
  type TransferReceiptMessage,
  type TransferRejectMessage,
  type TransferStartMessage,
  type V2DataChannelMessage,
  type ChunkAckV2Message,
} from "@owlsend/shared";
import {
  DEFAULT_SINK_ENV,
  SinkError,
  createFileSink,
  createFolderSink,
  nativeAutoSaveWillHandle,
  reasonFromError,
  type EntryMeta,
  type EntrySink,
  type FolderSink,
  type FolderSinkResult,
  type SinkArtifact,
  type SinkEnvironment,
} from "./sinks";
import { checkStorageSpace, isOpfsSupported } from "../opfs/opfsWriter";
import type {
  FolderProgress,
  FolderStart,
  IncomingFile,
  IncomingFolder,
  ProtocolMode,
  ReceiveAborted,
  ReceiveProgress,
} from "./types";

const PROGRESS_INTERVAL_MS = 60;

class ProtocolError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "ProtocolError";
  }
}

function fail(reason: string): never {
  throw new ProtocolError(reason);
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TRANSFER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function basename(relativePath: string): string {
  const parts = relativePath.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? relativePath;
}

function validCryptoHeader(value: unknown): value is CryptoHeader {
  if (!value || typeof value !== "object") return false;
  const h = value as { salt?: unknown; nonce?: unknown };
  if (typeof h.salt !== "string" || typeof h.nonce !== "string") return false;
  if (h.salt.length > 128 || h.nonce.length > 64) return false;
  try {
    return fromBase64(h.salt).length === 16 && fromBase64(h.nonce).length === 4;
  } catch {
    return false;
  }
}

interface V2EntryRuntime {
  id: string;
  meta: EntryMeta;
  chunksBefore: number;
  sink: EntrySink;
  hash: Sha256;
  plainBytes: number;
  lastProgressAt: number;
  artifact?: SinkArtifact;
}

interface V2State {
  transferId: string;
  kind: TransferKind;
  sourceKey: string;
  declaredFiles: number;
  declaredBytes: number;
  encrypted: boolean;
  crypto?: { header: CryptoHeader; key: Promise<CryptoKey>; nonce: Uint8Array };
  parts: string[];
  partCount: number;
  partsReceived: number;
  manifestChars: number;
  manifest: NormalizedManifest | null;
  tracker: ReceiveTracker | null;
  folderSink: FolderSink | null;
  entries: Map<string, V2EntryRuntime>;
  delivered: Map<string, SinkArtifact>;
  phase: "awaiting-manifest" | "receiving";
  pendingChunk: { id: string; seq: number; offset: number; length: number } | null;
  bytesWrittenTotal: number;
  lastFolderProgressAt: number;
  failSinkAfterBytes: number | null;
}

interface LegacyEntryRuntime {
  wireId: string;
  internalId: string;
  meta: EntryMeta;
  sink: EntrySink;
  hash: Sha256;
  plainBytes: number;
  lastProgressAt: number;
  crypto?: { key: Promise<CryptoKey>; nonce: Uint8Array };
  artifact?: SinkArtifact;
}

interface LegacyFolderState {
  folderId: string;
  folderName: string;
  manifest: NormalizedManifest;
  tracker: ReceiveTracker;
  folderSink: FolderSink;
  entries: Map<string, LegacyEntryRuntime>; // by internal id
  wireToInternal: Map<string, string>;
  artifacts: Map<string, SinkArtifact>;
  filesDone: number;
  bytesDone: number;
  lastProgressAt: number;
}

interface LegacyFileState {
  wireId: string;
  internalId: string;
  meta: EntryMeta;
  tracker: ReceiveTracker;
  sink: EntrySink;
  hash: Sha256;
  plainBytes: number;
  lastProgressAt: number;
  crypto?: { key: Promise<CryptoKey>; nonce: Uint8Array };
}

export class TransferReceiver {
  private mode: ProtocolMode = "pending";
  private passphrase: string | null = null;
  private keyCache = new Map<string, Promise<CryptoKey>>();
  private sinkEnv: SinkEnvironment = { ...DEFAULT_SINK_ENV };
  private chain: Promise<void> = Promise.resolve();

  private v2: V2State | null = null;
  private legacyFolder: LegacyFolderState | null = null;
  private legacyFile: LegacyFileState | null = null;
  private legacyPendingChunk: { wireId: string; seq: number } | null = null;

  onFile: (file: IncomingFile) => void = () => {};
  onProgress: (progress: ReceiveProgress) => void = () => {};
  onFolderStart: (s: FolderStart) => void = () => {};
  onFolderProgress: (p: FolderProgress) => void = () => {};
  onFolder: (folder: IncomingFolder) => void = () => {};
  onError: (id: string, reason: string) => void = () => {};
  onSendControl: (message: DataChannelMessage) => void = () => {};
  onTransferDelivered: (info: { transferId: string; kind: TransferKind; legacy: boolean }) => void = () => {};
  onAborted: (info: ReceiveAborted) => void = () => {};

  setMode(mode: ProtocolMode): void {
    this.mode = mode;
  }

  getMode(): ProtocolMode {
    return this.mode;
  }

  setPassphrase(passphrase: string | null): void {
    this.passphrase = passphrase || null;
  }

  setSinkEnvironment(env: SinkEnvironment): void {
    this.sinkEnv = env;
  }

  private getKey(saltB64: string): Promise<CryptoKey> {
    let key = this.keyCache.get(saltB64);
    if (!key) {
      key = deriveKey(this.passphrase ?? "", fromBase64(saltB64));
      this.keyCache.set(saltB64, key);
    }
    return key;
  }

  hasInProgress(): boolean {
    if (this.v2) return true;
    if (this.legacyFile) return true;
    if (this.legacyFolder) return true;
    return false;
  }

  hasActiveTransfer(): boolean {
    return this.hasInProgress();
  }

  snapshot(): { id: string; received: number; total: number; contiguousSeq: number }[] {
    const out: { id: string; received: number; total: number; contiguousSeq: number }[] = [];
    if (this.v2?.tracker) {
      for (const e of this.v2.tracker.entries()) {
        out.push({ id: e.id, received: e.receivedBytes, total: e.size, contiguousSeq: e.contiguousSeq });
      }
      return out;
    }
    if (this.legacyFile) {
      const e = this.legacyFile.tracker.entries()[0];
      if (e) out.push({ id: this.legacyFile.wireId, received: e.receivedBytes, total: e.size, contiguousSeq: e.contiguousSeq });
      return out;
    }
    if (this.legacyFolder) {
      for (const e of this.legacyFolder.tracker.entries()) {
        out.push({ id: e.id, received: e.receivedBytes, total: e.size, contiguousSeq: e.contiguousSeq });
      }
    }
    return out;
  }

  // --- message intake -------------------------------------------------------

  private queuedBinaryBytes = 0;
  private peakQueuedBinaryBytes = 0;
  private chunksReceived = 0;

  metrics(): { queuedBytes: number; peakQueuedBytes: number; chunksReceived: number } {
    return {
      queuedBytes: this.queuedBinaryBytes,
      peakQueuedBytes: this.peakQueuedBinaryBytes,
      chunksReceived: this.chunksReceived,
    };
  }

  private resetMetrics(): void {
    this.queuedBinaryBytes = 0;
    this.peakQueuedBinaryBytes = 0;
    this.chunksReceived = 0;
  }

  handleMessage(data: string | ArrayBuffer): void {
    if (typeof data === "string") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        if (this.v2) this.enqueue(() => Promise.reject(new ProtocolError("invalid_control_message")));
        return;
      }
      if (!parsed || typeof parsed !== "object") {
        if (this.v2) this.enqueue(() => Promise.reject(new ProtocolError("invalid_control_message")));
        return;
      }
      const type = (parsed as { type?: unknown }).type;
      if (typeof type !== "string") {
        if (this.v2) this.enqueue(() => Promise.reject(new ProtocolError("invalid_control_message")));
        return;
      }
      const message = parsed as DataChannelMessage;
      if (type === "hello") return; // handled by PeerConnection negotiation
      if (type.startsWith("v2-")) {
        this.enqueue(() => this.processV2Control(message as V2DataChannelMessage));
      } else {
        this.enqueue(() => this.processLegacyControl(message as Exclude<DataChannelMessage, V2DataChannelMessage>));
      }
      return;
    }
    if (data instanceof ArrayBuffer) {
      const size = data.byteLength;
      this.chunksReceived += 1;
      this.queuedBinaryBytes += size;
      if (this.queuedBinaryBytes > this.peakQueuedBinaryBytes) this.peakQueuedBinaryBytes = this.queuedBinaryBytes;
      if (this.queuedBinaryBytes > TRANSFER_LIMITS.receiverQueueLimitBytes) {
        this.enqueue(async () => {
          this.queuedBinaryBytes = Math.max(0, this.queuedBinaryBytes - size);
          throw new ProtocolError("flow_control_violation");
        });
        return;
      }
      this.enqueue(async () => {
        this.queuedBinaryBytes = Math.max(0, this.queuedBinaryBytes - size);
        await this.processBinary(data);
      });
    }
  }

  private enqueue(task: () => Promise<void> | void): void {
    this.chain = this.chain
      .then(async () => {
        try {
          await task();
        } catch (err) {
          await this.handleTaskError(err);
        }
      })
      .catch(() => {});
  }

  private async handleTaskError(err: unknown): Promise<void> {
    const reason = err instanceof ProtocolError ? err.reason : reasonFromError(err);
    if (this.v2) {
      await this.failV2(reason, false);
      return;
    }
    if (this.legacyFile) {
      await this.failLegacyFile(reason, false);
      return;
    }
    if (this.legacyFolder) {
      await this.failLegacyFolder(reason, false);
    }
  }

  onChannelClosed(): void {
    if (this.v2) this.v2.pendingChunk = null;
    this.legacyPendingChunk = null;
    if (this.v2 && this.v2.phase === "awaiting-manifest") {
      // Nothing was staged yet; drop the partial manifest so a reconnect can
      // restart the handshake cleanly.
      this.v2.parts = [];
      this.v2.partsReceived = 0;
      this.v2.partCount = 0;
      this.v2.manifestChars = 0;
    }
  }

  // Ask the sender to continue from our durable contiguous offsets.
  async requestResume(): Promise<void> {
    await this.chain.catch(() => {});
    if (this.v2) {
      const st = this.v2;
      if (!st.tracker || !st.manifest) return; // sender restarts handshake if phase awaiting-manifest
      if (st.phase !== "receiving") return;
      const msg: ResumeRequestV2Message = {
        type: "v2-resume-request",
        protocol: 2,
        transferId: st.transferId,
        sourceKey: st.sourceKey,
        kind: st.kind,
        entries: st.tracker.resumeEntries(),
      };
      this.onSendControl(msg);
      return;
    }
    if (this.legacyFile) {
      const lf = this.legacyFile;
      const e = lf.tracker.entries()[0];
      if (e) {
        this.onSendControl({ type: "resume-request", id: lf.wireId, fromSeq: e.contiguousSeq + 1 });
      }
      return;
    }
    if (this.legacyFolder) {
      const folder = this.legacyFolder;
      for (const rt of folder.entries.values()) {
        const e = folder.tracker.getEntry(rt.internalId);
        if (e && e.phase === "receiving") {
          this.onSendControl({ type: "resume-request", id: rt.wireId, fromSeq: e.contiguousSeq + 1 });
        }
      }
    }
  }

  cancel(reason = "canceled"): Promise<void> {
    return new Promise((resolve) => {
      this.enqueue(async () => {
        if (this.v2) {
          await this.abortV2(reason, true, true);
        } else if (this.legacyFile) {
          await this.failLegacyFile(reason, true);
        } else if (this.legacyFolder) {
          await this.failLegacyFolder(reason, true);
        }
        resolve();
      });
    });
  }

  failAll(reason: string): void {
    this.enqueue(async () => {
      if (this.v2) await this.abortV2(reason, false, false, false);
      if (this.legacyFile) await this.failLegacyFile(reason, false, false);
      if (this.legacyFolder) await this.failLegacyFolder(reason, false, false);
    });
  }

  dispose(): void {
    if (this.v2) {
      void this.abortV2("closed", false, false, false);
    }
    if (this.legacyFile) void this.failLegacyFile("closed", false, false);
    if (this.legacyFolder) void this.failLegacyFolder("closed", false, false);
  }

  // --- v2 protocol ----------------------------------------------------------

  private send(msg: V2DataChannelMessage): void {
    this.onSendControl(msg);
  }

  private async processV2Control(msg: V2DataChannelMessage): Promise<void> {
    switch (msg.type) {
      case "v2-transfer-start":
        await this.onV2TransferStart(msg);
        return;
      case "v2-manifest-part":
        await this.onV2ManifestPart(msg);
        return;
      case "v2-entry-start":
        await this.onV2EntryStart(msg);
        return;
      case "v2-entry-chunk":
        this.onV2EntryChunk(msg);
        return;
      case "v2-entry-end":
        await this.onV2EntryEnd(msg);
        return;
      case "v2-transfer-end":
        await this.onV2TransferEnd(msg);
        return;
      case "v2-resume-response":
        await this.onV2ResumeResponse(msg);
        return;
      case "v2-transfer-cancel":
        if (this.v2 && msg.transferId === this.v2.transferId) {
          const reason = sanitizeReason(msg.reason, "canceled");
          await this.abortV2(reason, reason === "canceled", false);
        }
        return;
      default:
        return;
    }
  }

  private async onV2TransferStart(msg: TransferStartMessage): Promise<void> {
    this.resetMetrics();
    if (this.mode === "legacy" || this.mode === "incompatible") {
      // A v2 message after legacy/incompatible negotiation is a protocol
      // mismatch; fail closed and tell a v2-capable peer why.
      this.send({ type: "v2-transfer-reject", protocol: 2, transferId: typeof msg.transferId === "string" ? msg.transferId : "", reason: "incompatible_protocol" });
      this.onError("protocol", "incompatible_protocol");
      return;
    }
    if (this.v2 || this.legacyFile || this.legacyFolder) {
      if (typeof msg.transferId === "string") {
        this.send({ type: "v2-transfer-reject", protocol: 2, transferId: msg.transferId, reason: "transfer_in_progress" });
      }
      return;
    }
    if (typeof msg.transferId !== "string" || !TRANSFER_ID_RE.test(msg.transferId)) fail("invalid_transfer_id");
    if (msg.kind !== "file" && msg.kind !== "files" && msg.kind !== "folder") fail("invalid_kind");
    if (typeof msg.totalFiles !== "number" || !Number.isInteger(msg.totalFiles) || msg.totalFiles < 0 || msg.totalFiles > TRANSFER_LIMITS.maxEntries) {
      fail("invalid_file_count");
    }
    if (typeof msg.totalBytes !== "number" || !Number.isInteger(msg.totalBytes) || msg.totalBytes < 0 || msg.totalBytes > TRANSFER_LIMITS.maxTotalBytes) {
      fail("invalid_total_bytes");
    }
    if (!isSha256Hex(msg.sourceKey)) fail("invalid_source_key");
    const encrypted = Boolean(msg.crypto);
    let crypto: V2State["crypto"];
    if (encrypted) {
      if (!validCryptoHeader(msg.crypto)) fail("invalid_crypto_header");
      if (!this.passphrase) {
        this.send({ type: "v2-transfer-reject", protocol: 2, transferId: msg.transferId, reason: "passphrase_required" });
        this.onError(msg.transferId, "passphrase_required");
        return;
      }
      const header = msg.crypto as CryptoHeader;
      const nonce = fromBase64(header.nonce);
      crypto = { header, key: this.getKey(header.salt), nonce };
    }
    this.v2 = {
      transferId: msg.transferId,
      kind: msg.kind,
      sourceKey: msg.sourceKey,
      declaredFiles: msg.totalFiles,
      declaredBytes: msg.totalBytes,
      encrypted,
      crypto,
      parts: [],
      partCount: 0,
      partsReceived: 0,
      manifestChars: 0,
      manifest: null,
      tracker: null,
      folderSink: null,
      entries: new Map(),
      delivered: new Map(),
      phase: "awaiting-manifest",
      pendingChunk: null,
      bytesWrittenTotal: 0,
      lastFolderProgressAt: 0,
      failSinkAfterBytes: null,
    };
  }

  private async rejectV2(reason: string): Promise<void> {
    const st = this.v2;
    if (!st) return;
    this.send({ type: "v2-transfer-reject", protocol: 2, transferId: st.transferId, reason });
    this.onError(st.transferId, reason);
    await this.abortV2(reason, false, false, false);
  }

  private async onV2ManifestPart(msg: ManifestPartMessage): Promise<void> {
    const st = this.v2;
    if (!st || st.phase !== "awaiting-manifest") fail("unexpected_manifest_part");
    if (msg.transferId !== st.transferId) fail("transfer_mismatch");
    if (!Number.isInteger(msg.index) || !Number.isInteger(msg.count) || msg.count < 1 || msg.count > TRANSFER_LIMITS.maxManifestParts) {
      fail("invalid_manifest_part");
    }
    if (typeof msg.data !== "string" || msg.data.length > TRANSFER_LIMITS.manifestPartChars + 16) fail("invalid_manifest_part");
    if (msg.index !== st.partsReceived) fail("invalid_manifest_order");
    if (st.partCount === 0) st.partCount = msg.count;
    else if (st.partCount !== msg.count) fail("invalid_manifest_count");
    st.manifestChars += msg.data.length;
    if (st.manifestChars > Math.ceil((TRANSFER_LIMITS.maxManifestBytes * 4) / 3) + 16) fail("manifest_too_large");
    st.parts.push(msg.data);
    st.partsReceived += 1;
    if (st.partsReceived < st.partCount) return;

    const b64 = st.parts.join("");
    st.parts = [];
    let jsonText: string;
    try {
      if (st.encrypted && st.crypto) {
        const key = await st.crypto.key;
        try {
          jsonText = await decryptManifestJson(key, b64, st.crypto.nonce, st.transferId);
        } catch {
          await this.rejectV2("bad_passphrase");
          return;
        }
      } else {
        const bytes = fromBase64(b64);
        if (bytes.byteLength > TRANSFER_LIMITS.maxManifestBytes) fail("manifest_too_large");
        jsonText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      }
    } catch (err) {
      if (err instanceof ProtocolError) throw err;
      await this.rejectV2("invalid_manifest");
      return;
    }
    if (jsonText.length > TRANSFER_LIMITS.maxManifestBytes) {
      await this.rejectV2("manifest_too_large");
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      await this.rejectV2("invalid_manifest");
      return;
    }
    const validated = validateManifest(parsed, { kind: st.kind });
    if (!validated.ok) {
      await this.rejectV2(validated.reason);
      return;
    }
    const manifest = validated.value;
    if (manifest.totalFiles !== st.declaredFiles) {
      await this.rejectV2("file_count_mismatch");
      return;
    }
    if (manifest.totalBytes !== st.declaredBytes) {
      await this.rejectV2("total_bytes_mismatch");
      return;
    }
    if (st.kind !== "file" && st.sourceKey !== manifest.identityDigest) {
      await this.rejectV2("manifest_identity_mismatch");
      return;
    }
    if (st.kind === "file" && manifest.entries.length !== 1) {
      await this.rejectV2("invalid_file_count");
      return;
    }

    const tracker = new ReceiveTracker({
      transferId: st.transferId,
      kind: st.kind,
      manifest,
      encrypted: st.encrypted,
    });
    st.manifest = manifest;
    st.tracker = tracker;

    try {
      if (st.kind === "folder") {
        st.folderSink = await createFolderSink(
          this.sinkEnv,
          `d-${st.transferId}`,
          manifest.folderName,
          manifest.totalBytes,
          manifest.dirs,
        );
      } else {
        const native = nativeAutoSaveWillHandle(this.sinkEnv, "file", manifest.totalBytes);
        if (!native) {
          if (isOpfsSupported()) {
            await checkStorageSpace(manifest.totalBytes);
          } else {
            const cap = st.kind === "file" ? TRANSFER_LIMITS.maxInMemoryBytes : TRANSFER_LIMITS.maxInMemoryFolderBytes;
            if (manifest.totalBytes > cap) throw new SinkError("sink_too_large");
          }
        }
      }
    } catch (err) {
      await this.rejectV2(reasonFromError(err));
      return;
    }

    st.phase = "receiving";
    if (st.kind === "folder") {
      this.onFolderStart({
        folderId: st.transferId,
        folderName: manifest.folderName,
        totalFiles: manifest.totalFiles,
        totalBytes: manifest.totalBytes,
        entries: manifest.entries.map((e) => ({ id: e.id, relativePath: e.relativePath, size: e.size })),
        dirs: manifest.dirs,
      });
    }
    this.send({ type: "v2-manifest-ack", protocol: 2, transferId: st.transferId, ok: true } satisfies ManifestAckMessage);
  }

  private chunksBeforeFor(manifest: NormalizedManifest, index: number): number {
    let total = 0;
    for (let i = 0; i < index; i++) total += expectedChunksForSize(manifest.entries[i].size);
    return total;
  }

  private async onV2EntryStart(msg: EntryStartMessage): Promise<void> {
    const st = this.v2;
    if (!st || st.phase !== "receiving" || !st.tracker || !st.manifest) fail("unexpected_entry_start");
    if (msg.transferId !== st.transferId) fail("transfer_mismatch");
    if (typeof msg.id !== "string" || !Number.isInteger(msg.index) || !Number.isInteger(msg.size)) fail("invalid_entry_start");
    const manifestEntry = st.manifest.entries[msg.index];
    if (!manifestEntry || manifestEntry.id !== msg.id || manifestEntry.size !== msg.size) fail("entry_mismatch");
    const existing = st.entries.get(msg.id);
    const started = st.tracker.startEntry(msg.id);
    if (!started.ok) fail(started.reason);
    if (existing) {
      // Idempotent entry-start after a reconnect: keep the open sink/hash.
      return;
    }
    const meta: EntryMeta = {
      id: manifestEntry.id,
      relativePath: manifestEntry.relativePath,
      size: manifestEntry.size,
      mimeType: manifestEntry.mimeType,
    };
    let sink: EntrySink;
    try {
      if (st.kind === "folder") {
        if (!st.folderSink) fail("sink_missing");
        sink = st.folderSink!.entrySink(meta);
      } else {
        sink = await createFileSink(this.sinkEnv, `f-${st.transferId}-${meta.id}`, meta);
      }
    } catch (err) {
      await this.failV2(reasonFromError(err), false);
      return;
    }
    st.entries.set(msg.id, {
      id: msg.id,
      meta,
      chunksBefore: this.chunksBeforeFor(st.manifest, msg.index),
      sink,
      hash: new Sha256(),
      plainBytes: started.receivedBytes,
      lastProgressAt: 0,
    });
  }

  private onV2EntryChunk(msg: EntryChunkMessage): void {
    const st = this.v2;
    if (!st || st.phase !== "receiving" || !st.tracker) fail("unexpected_chunk");
    if (msg.transferId !== st.transferId) fail("transfer_mismatch");
    if (typeof msg.id !== "string" || !Number.isInteger(msg.seq) || !Number.isInteger(msg.offset) || !Number.isInteger(msg.length)) {
      fail("invalid_chunk_header");
    }
    if (st.pendingChunk) fail("missing_chunk_payload");
    st.pendingChunk = { id: msg.id, seq: msg.seq, offset: msg.offset, length: msg.length };
  }

  private async onV2EntryEnd(msg: EntryEndMessage): Promise<void> {
    const st = this.v2;
    if (!st || st.phase !== "receiving" || !st.tracker || !st.manifest) fail("unexpected_entry_end");
    if (msg.transferId !== st.transferId) fail("transfer_mismatch");
    const runtime = st.entries.get(msg.id);
    const snapshot = st.tracker.getEntry(msg.id);
    if (!runtime || !snapshot) fail("unknown_entry");
    if (snapshot.phase === "done") fail("entry_already_done");
    if (snapshot.phase !== "receiving") fail("entry_not_started");
    const computed = runtime.hash.digestHex();
    const finished = st.tracker.finishEntry(
      msg.id,
      { sha256: msg.sha256, bytes: msg.bytes, chunks: msg.chunks },
      computed,
    );
    if (!finished.ok) {
      this.send({
        type: "v2-entry-receipt",
        protocol: 2,
        transferId: st.transferId,
        id: msg.id,
        ok: false,
        reason: finished.reason,
      } satisfies EntryReceiptMessage);
      await this.failV2(finished.reason, false);
      return;
    }
    let artifact: SinkArtifact;
    try {
      artifact = await runtime.sink.finalize(runtime.meta.size);
    } catch (err) {
      const reason = reasonFromError(err);
      this.send({
        type: "v2-entry-receipt",
        protocol: 2,
        transferId: st.transferId,
        id: msg.id,
        ok: false,
        reason,
      } satisfies EntryReceiptMessage);
      await this.failV2(reason, false);
      return;
    }
    if (runtime.sink.autoSaveNote && !artifact.autoSaveNote) {
      artifact.autoSaveNote = runtime.sink.autoSaveNote;
    }
    runtime.artifact = artifact;
    st.delivered.set(msg.id, artifact);
    this.send({
      type: "v2-entry-receipt",
      protocol: 2,
      transferId: st.transferId,
      id: msg.id,
      ok: true,
      sha256: computed,
      bytes: runtime.meta.size,
    } satisfies EntryReceiptMessage);

    if (st.kind === "file" || st.kind === "files") {
      if (artifact.blob || artifact.savedPath) {
        this.onFile({
          id: runtime.meta.id,
          transferId: st.transferId,
          name: st.kind === "file" ? runtime.meta.relativePath : basename(runtime.meta.relativePath),
          size: runtime.meta.size,
          mimeType: runtime.meta.mimeType,
          blob: artifact.blob,
          sha256: computed,
          verified: true,
          legacy: false,
          savedPath: artifact.savedPath,
          savedName: artifact.savedName,
          senderName: artifact.senderName,
          autoSaveNote: artifact.autoSaveNote,
          release: artifact.release,
        });
      }
      this.emitFileProgress(runtime.meta.id, runtime.meta.size, runtime.meta.size, true);
    } else {
      this.emitFolderProgress(st, true);
    }
  }

  private async onV2TransferEnd(msg: TransferEndMessage): Promise<void> {
    const st = this.v2;
    if (!st || st.phase !== "receiving" || !st.tracker || !st.manifest) fail("unexpected_transfer_end");
    if (msg.transferId !== st.transferId) fail("transfer_mismatch");
    const verified = st.tracker.verifyTransferEnd({ files: msg.files, bytes: msg.bytes, digest: msg.digest });
    if (!verified.ok) {
      this.send({
        type: "v2-transfer-receipt",
        protocol: 2,
        transferId: st.transferId,
        ok: false,
        reason: verified.reason,
      } satisfies TransferReceiptMessage);
      await this.failV2(verified.reason, false);
      return;
    }

    if (st.kind === "folder") {
      let folderResult: FolderSinkResult = {};
      try {
        if (st.folderSink) folderResult = await st.folderSink.finalize();
      } catch (err) {
        const reason = reasonFromError(err);
        this.send({
          type: "v2-transfer-receipt",
          protocol: 2,
          transferId: st.transferId,
          ok: false,
          reason,
        } satisfies TransferReceiptMessage);
        await this.failV2(reason, false);
        return;
      }
      if (st.folderSink?.autoSaveNote && !folderResult.autoSaveNote) {
        folderResult.autoSaveNote = st.folderSink.autoSaveNote;
      }
      const files: IncomingFolder["files"] = [];
      for (const entry of st.manifest.entries) {
        const artifact = st.delivered.get(entry.id);
        if (artifact?.blob) {
          files.push({ relativePath: entry.relativePath, blob: artifact.blob, opfs: artifact.opfs });
        }
      }
      this.onFolder({
        folderId: st.transferId,
        transferId: st.transferId,
        folderName: st.manifest.folderName,
        files,
        dirs: st.manifest.dirs,
        totalFiles: st.manifest.totalFiles,
        totalBytes: st.manifest.totalBytes,
        verified: true,
        legacy: false,
        savedPath: folderResult.savedPath,
        savedName: folderResult.savedName,
        senderName: folderResult.senderName,
        autoSaveNote: folderResult.autoSaveNote,
        release: folderResult.release,
      });
    }

    this.send({
      type: "v2-transfer-receipt",
      protocol: 2,
      transferId: st.transferId,
      ok: true,
      digest: verified.digest,
      files: msg.files,
      bytes: msg.bytes,
    } satisfies TransferReceiptMessage);

    const info = { transferId: st.transferId, kind: st.kind, legacy: false };
    this.v2 = null;
    this.onTransferDelivered(info);
  }

  private async onV2ResumeResponse(msg: ResumeResponseV2Message): Promise<void> {
    const st = this.v2;
    if (!st || msg.transferId !== st.transferId) return;
    st.pendingChunk = null;
    if (!msg.accepted) {
      await this.failV2(sanitizeReason(msg.reason, "resume_rejected"), false);
    }
  }

  private async processBinary(data: ArrayBuffer): Promise<void> {
    if (this.v2) {
      await this.processV2Binary(data);
      return;
    }
    if (this.legacyFile || this.legacyFolder) {
      await this.processLegacyBinary(data);
    }
  }

  private async processV2Binary(data: ArrayBuffer): Promise<void> {
    const st = this.v2;
    if (!st || st.phase !== "receiving" || !st.tracker) fail("unexpected_chunk");
    const pending = st.pendingChunk;
    if (!pending) fail("unexpected_binary");
    st.pendingChunk = null;
    const runtime = st.entries.get(pending.id);
    if (!runtime) fail("unknown_entry");
    const accepted = st.tracker.acceptChunk(pending.id, pending.seq, pending.offset, pending.length, data.byteLength);
    if (!accepted.ok) fail(accepted.reason);
    if (accepted.duplicate) return;

    let plain: Uint8Array;
    if (st.encrypted && st.crypto) {
      const key = await st.crypto.key;
      let decrypted: ArrayBuffer;
      try {
        decrypted = await decryptChunk(
          key,
          data,
          v2EntryChunkIv(st.crypto.nonce, runtime.chunksBefore + pending.seq),
          v2EntryChunkAad(st.transferId, pending.id, pending.seq),
        );
      } catch {
        fail("decrypt_failed");
      }
      if (decrypted!.byteLength !== pending.length) fail("payload_length_mismatch");
      plain = new Uint8Array(decrypted!);
    } else {
      if (data.byteLength !== pending.length) fail("payload_length_mismatch");
      plain = new Uint8Array(data);
    }

    const plainLength = plain.byteLength;
    runtime.hash.update(plain);
    if (st.failSinkAfterBytes != null && st.bytesWrittenTotal + plainLength > st.failSinkAfterBytes) {
      throw new SinkError("not_enough_space");
    }
    try {
      await runtime.sink.write(pending.offset, plain);
    } catch (err) {
      fail(reasonFromError(err));
    }
    const written = st.tracker.markWritten(pending.id, pending.seq, plainLength);
    if (!written.ok) fail(written.reason);
    st.bytesWrittenTotal += plainLength;
    runtime.plainBytes = written.receivedBytes;

    if (written.ackNeeded) {
      this.send({
        type: "v2-chunk-ack",
        protocol: 2,
        transferId: st.transferId,
        id: pending.id,
        contiguousSeq: written.contiguousSeq,
        receivedBytes: written.receivedBytes,
      } satisfies ChunkAckV2Message);
    }
    if (st.kind === "folder") this.emitFolderProgress(st, false);
    else this.emitFileProgress(runtime.meta.id, runtime.plainBytes, runtime.meta.size, runtime.plainBytes >= runtime.meta.size);
  }

  private emitFileProgress(id: string, received: number, total: number, force: boolean): void {
    const now = Date.now();
    const runtime = this.v2?.entries.get(id);
    if (runtime) {
      if (!force && now - runtime.lastProgressAt < PROGRESS_INTERVAL_MS) return;
      runtime.lastProgressAt = now;
    } else if (this.legacyFile && this.legacyFile.wireId === id) {
      if (!force && now - this.legacyFile.lastProgressAt < PROGRESS_INTERVAL_MS) return;
      this.legacyFile.lastProgressAt = now;
    }
    const name = runtime?.meta.relativePath ?? (this.legacyFile && this.legacyFile.wireId === id ? this.legacyFile.meta.relativePath : undefined);
    this.onProgress({ id, received, total, name });
  }

  private emitFolderProgress(st: V2State, force: boolean): void {
    if (!st.tracker || !st.manifest) return;
    const now = Date.now();
    if (!force && now - st.lastFolderProgressAt < PROGRESS_INTERVAL_MS) return;
    st.lastFolderProgressAt = now;
    const summary = st.tracker.summary();
    this.onFolderProgress({
      folderId: st.transferId,
      filesDone: summary.filesDone,
      totalFiles: summary.totalFiles,
      bytesTransferred: summary.bytesWritten,
      totalBytes: summary.totalBytes,
    });
  }

  private async abortV2(reason: string, canceled: boolean, sendCancel: boolean, emitError = true): Promise<void> {
    const st = this.v2;
    if (!st) return;
    this.v2 = null;
    if (sendCancel) {
      this.send({ type: "v2-transfer-cancel", protocol: 2, transferId: st.transferId, reason } satisfies TransferCancelMessage);
    }
    for (const artifact of st.delivered.values()) {
      if (artifact.release) await artifact.release().catch(() => {});
    }
    for (const runtime of st.entries.values()) {
      if (!runtime.artifact) await runtime.sink.abort().catch(() => {});
    }
    if (st.folderSink) await st.folderSink.abort().catch(() => {});
    if (emitError && !canceled) this.onError(st.transferId, reason);
    this.onAborted({
      transferId: st.transferId,
      kind: st.kind,
      reason,
      canceled,
      entryIds: st.tracker ? st.tracker.entries().map((e) => e.id) : [],
      folderId: st.kind === "folder" ? st.transferId : undefined,
    });
  }

  private async failV2(reason: string, canceled: boolean): Promise<void> {
    const st = this.v2;
    if (!st) return;
    this.send({ type: "v2-transfer-cancel", protocol: 2, transferId: st.transferId, reason } satisfies TransferCancelMessage);
    await this.abortV2(reason, canceled, false);
  }

  // --- legacy v1 protocol ---------------------------------------------------

  private async processLegacyControl(msg: Exclude<DataChannelMessage, V2DataChannelMessage>): Promise<void> {
    if (this.v2) fail("unexpected_legacy_message");
    switch (msg.type) {
      case "manifest":
        await this.onLegacyManifest(msg);
        return;
      case "file-start":
        await this.onLegacyFileStart(msg);
        return;
      case "chunk":
        if (typeof msg.id !== "string" || !Number.isInteger(msg.seq) || msg.seq < 0) fail("invalid_chunk_header");
        if (this.legacyPendingChunk) fail("missing_chunk_payload");
        this.legacyPendingChunk = { wireId: msg.id, seq: msg.seq };
        return;
      case "file-end":
        if (typeof msg.id !== "string") fail("invalid_file_end");
        await this.onLegacyFileEnd(msg.id);
        return;
      default:
        return;
    }
  }

  private async onLegacyManifest(msg: Extract<DataChannelMessage, { type: "manifest" }>): Promise<void> {
    this.resetMetrics();
    if (this.legacyFolder || this.legacyFile) fail("transfer_in_progress");
    if (msg.crypto) {
      this.onError("folder", "legacy_folder_encrypted");
      return;
    }
    if (!Array.isArray(msg.entries)) fail("invalid_entries");
    if (msg.entries.length > TRANSFER_LIMITS.maxEntries) fail("too_many_entries");

    // Old clients send raw paths; sanitize each segment and resolve collisions
    // while preserving their wire ids so file-start still matches.
    const used = new Set<string>();
    const wireToInternal = new Map<string, string>();
    const entries: { id: string; relativePath: string; size: number; mimeType?: string }[] = [];
    for (let i = 0; i < msg.entries.length; i++) {
      const raw = msg.entries[i] as { id?: unknown; relativePath?: unknown; size?: unknown } | null;
      if (!raw || typeof raw !== "object") fail("invalid_entry");
      if (typeof raw.id !== "string" || raw.id.length === 0 || raw.id.length > 128) fail("invalid_entry_id");
      if (typeof raw.relativePath !== "string" || typeof raw.size !== "number") fail("invalid_entry");
      const parts = raw.relativePath
        .split(/[\\/]/)
        .filter((p) => p.length > 0)
        .map(normalizePathSegment);
      if (parts.length === 0 || parts.length > TRANSFER_LIMITS.maxDepth) fail("invalid_path");
      let rel = parts.join("/");
      if (rel.length > TRANSFER_LIMITS.maxPathLength) fail("path_too_long");
      let key = collisionKey(rel);
      if (used.has(key)) {
        const last = parts[parts.length - 1];
        const dot = last.lastIndexOf(".");
        const stem = dot > 0 ? last.slice(0, dot) : last;
        const ext = dot > 0 ? last.slice(dot) : "";
        let renamed = "";
        for (let n = 1; n < 1000; n++) {
          const candidateParts = [...parts.slice(0, -1), `${stem} (${n})${ext}`];
          const candidate = candidateParts.join("/");
          const candidateKey = collisionKey(candidate);
          if (!used.has(candidateKey)) {
            renamed = candidate;
            key = candidateKey;
            break;
          }
        }
        if (!renamed) fail("name_collision");
        rel = renamed;
      }
      used.add(key);
      const internalId = ID_RE.test(raw.id) ? raw.id : `l${i}-${crypto.randomUUID().slice(0, 8)}`;
      if (entries.some((e) => e.id === internalId)) fail("duplicate_entry_id");
      wireToInternal.set(raw.id, internalId);
      entries.push({ id: internalId, relativePath: rel, size: raw.size, mimeType: undefined });
    }
    const validated = validateManifest(
      { folderName: typeof msg.folderName === "string" ? msg.folderName : "folder", entries, dirs: [] },
      { kind: "folder" },
    );
    if (!validated.ok) {
      this.onError("folder", validated.reason);
      return;
    }
    const manifest = validated.value;
    const tracker = new ReceiveTracker({
      transferId: crypto.randomUUID(),
      kind: "folder",
      manifest,
      encrypted: false,
    });
    const folderId = crypto.randomUUID();
    let folderSink: FolderSink;
    try {
      folderSink = await createFolderSink(this.sinkEnv, `d-${folderId}`, manifest.folderName, manifest.totalBytes, []);
    } catch (err) {
      this.onError(folderId, reasonFromError(err));
      return;
    }
    this.legacyFolder = {
      folderId,
      folderName: manifest.folderName,
      manifest,
      tracker,
      folderSink,
      entries: new Map(),
      wireToInternal,
      artifacts: new Map(),
      filesDone: 0,
      bytesDone: 0,
      lastProgressAt: 0,
    };
    this.onFolderStart({
      folderId,
      folderName: manifest.folderName,
      totalFiles: manifest.totalFiles,
      totalBytes: manifest.totalBytes,
      entries: manifest.entries.map((e) => ({ id: e.id, relativePath: e.relativePath, size: e.size })),
    });
  }

  private async onLegacyFileStart(msg: Extract<DataChannelMessage, { type: "file-start" }>): Promise<void> {
    this.resetMetrics();
    if (typeof msg.id !== "string" || msg.id.length === 0 || msg.id.length > 128) fail("invalid_file_start");
    if (typeof msg.size !== "number" || !Number.isInteger(msg.size) || msg.size < 0 || msg.size > TRANSFER_LIMITS.maxFileSize) {
      fail("invalid_size");
    }
    const mimeType = sanitizeMimeType(msg.mimeType);

    if (this.legacyFolder) {
      const folder = this.legacyFolder;
      const internalId = folder.wireToInternal.get(msg.id);
      if (!internalId) fail("unknown_entry");
      const entry = folder.manifest.entries.find((e) => e.id === internalId)!;
      if (msg.size !== entry.size) fail("size_mismatch");
      const started = folder.tracker.startEntry(internalId);
      if (!started.ok) fail(started.reason);
      if (folder.entries.has(internalId)) return; // idempotent replay
      const meta: EntryMeta = { id: internalId, relativePath: entry.relativePath, size: entry.size, mimeType: entry.mimeType || mimeType };
      const sink = folder.folderSink.entrySink(meta);
      folder.entries.set(internalId, {
        wireId: msg.id,
        internalId,
        meta,
        sink,
        hash: new Sha256(),
        plainBytes: started.receivedBytes,
        lastProgressAt: 0,
      });
      return;
    }

    if (this.legacyFile) fail("transfer_in_progress");

    let fileCrypto: LegacyFileState["crypto"];
    let name = typeof msg.name === "string" ? msg.name : "";
    if (msg.crypto) {
      if (!validCryptoHeader(msg.crypto)) fail("invalid_crypto_header");
      if (!this.passphrase) {
        this.onError(msg.id, "passphrase_required");
        return;
      }
      const nonce = fromBase64(msg.crypto.nonce);
      const key = this.getKey(msg.crypto.salt);
      fileCrypto = { key, nonce };
      if (typeof msg.encName === "string" && msg.encName.length > 0) {
        try {
          const k = await key;
          name = await decryptName(k, msg.encName, nonce, msg.id);
        } catch {
          this.onError(msg.id, "bad_passphrase");
          return;
        }
      }
    }
    const safeName = sanitizeFileName(name, "file");
    const internalId = `lf-${crypto.randomUUID()}`;
    const validated = validateManifest(
      {
        folderName: "",
        entries: [{ id: internalId, relativePath: safeName, size: msg.size, mimeType }],
        dirs: [],
      },
      { kind: "file" },
    );
    if (!validated.ok) {
      this.onError(msg.id, validated.reason);
      return;
    }
    const manifest = validated.value;
    const tracker = new ReceiveTracker({
      transferId: internalId,
      kind: "file",
      manifest,
      encrypted: Boolean(fileCrypto),
    });
    const meta: EntryMeta = { id: internalId, relativePath: safeName, size: msg.size, mimeType };
    let sink: EntrySink;
    try {
      sink = await createFileSink(this.sinkEnv, `f-${internalId}`, meta);
    } catch (err) {
      this.onError(msg.id, reasonFromError(err));
      return;
    }
    tracker.startEntry(internalId);
    this.legacyFile = {
      wireId: msg.id,
      internalId,
      meta,
      tracker,
      sink,
      hash: new Sha256(),
      plainBytes: 0,
      lastProgressAt: 0,
      crypto: fileCrypto,
    };
  }

  private async processLegacyBinary(data: ArrayBuffer): Promise<void> {
    const pending = this.legacyPendingChunk;
    if (!pending) return;
    this.legacyPendingChunk = null;
    const seq = pending.seq;
    const offset = seq * CHUNK_SIZE;

    let tracker: ReceiveTracker;
    let trackerId: string;
    let sink: EntrySink;
    let hash: Sha256;
    let crypto: { key: Promise<CryptoKey>; nonce: Uint8Array } | undefined;
    let metaSize: number;
    let wireId: string;
    let runtime: LegacyEntryRuntime | LegacyFileState;
    let isFolder = false;
    let folder: LegacyFolderState | null = null;

    if (this.legacyFolder) {
      folder = this.legacyFolder;
      const internalId = folder.wireToInternal.get(pending.wireId);
      if (!internalId) return;
      const rt = folder.entries.get(internalId);
      if (!rt) return;
      runtime = rt;
      tracker = folder.tracker;
      trackerId = internalId;
      sink = rt.sink;
      hash = rt.hash;
      crypto = rt.crypto;
      metaSize = rt.meta.size;
      wireId = rt.wireId;
      isFolder = true;
    } else if (this.legacyFile && this.legacyFile.wireId === pending.wireId) {
      runtime = this.legacyFile;
      tracker = this.legacyFile.tracker;
      trackerId = this.legacyFile.internalId;
      sink = this.legacyFile.sink;
      hash = this.legacyFile.hash;
      crypto = this.legacyFile.crypto;
      metaSize = this.legacyFile.meta.size;
      wireId = this.legacyFile.wireId;
    } else {
      return;
    }

    const length = Math.min(CHUNK_SIZE, metaSize - offset);
    if (length <= 0) fail("chunk_exceeds_size");
    const accepted = tracker.acceptChunk(trackerId, seq, offset, length, data.byteLength);
    if (!accepted.ok) fail(accepted.reason);
    if (accepted.duplicate) return;

    let plain: Uint8Array;
    if (crypto) {
      const key = await crypto.key;
      let decrypted: ArrayBuffer;
      try {
        decrypted = await decryptChunk(key, data, buildIv(crypto.nonce, seq), buildAad(wireId, seq));
      } catch {
        fail("bad_passphrase");
      }
      if (decrypted!.byteLength !== length) fail("payload_length_mismatch");
      plain = new Uint8Array(decrypted!);
    } else {
      if (data.byteLength !== length) fail("payload_length_mismatch");
      plain = new Uint8Array(data);
    }
    const plainLength = plain.byteLength;
    hash.update(plain);
    try {
      await sink.write(offset, plain);
    } catch (err) {
      fail(reasonFromError(err));
    }
    const written = tracker.markWritten(trackerId, seq, plainLength);
    if (!written.ok) fail(written.reason);
    runtime.plainBytes = written.receivedBytes;

    if (written.ackNeeded) {
      this.onSendControl({ type: "chunk-ack", id: wireId, contiguousSeq: written.contiguousSeq });
    }
    if (isFolder && folder) {
      const now = Date.now();
      if (now - folder.lastProgressAt >= PROGRESS_INTERVAL_MS) {
        folder.lastProgressAt = now;
        const summary = folder.tracker.summary();
        this.onFolderProgress({
          folderId: folder.folderId,
          filesDone: summary.filesDone,
          totalFiles: summary.totalFiles,
          bytesTransferred: summary.bytesWritten,
          totalBytes: summary.totalBytes,
        });
      }
    } else {
      const lf = this.legacyFile!;
      if (lf && (runtime === lf)) {
        const now = Date.now();
        if (now - lf.lastProgressAt >= PROGRESS_INTERVAL_MS || written.receivedBytes >= lf.meta.size) {
          lf.lastProgressAt = now;
          this.onProgress({ id: lf.wireId, received: written.receivedBytes, total: lf.meta.size, name: lf.meta.relativePath });
        }
      }
    }
  }

  private async onLegacyFileEnd(wireId: string): Promise<void> {
    if (this.legacyFolder) {
      const folder = this.legacyFolder;
      const internalId = folder.wireToInternal.get(wireId);
      if (!internalId) return;
      const rt = folder.entries.get(internalId);
      if (!rt) return;
      const snapshot = folder.tracker.getEntry(internalId);
      if (!snapshot || snapshot.phase !== "receiving") return;
      const computed = rt.hash.digestHex();
      const chunks = expectedChunksForSize(rt.meta.size);
      const finished = folder.tracker.finishEntry(
        internalId,
        { sha256: computed, bytes: rt.meta.size, chunks },
        computed,
      );
      if (!finished.ok) fail(finished.reason);
      let artifact: SinkArtifact;
      try {
        artifact = await rt.sink.finalize(rt.meta.size);
      } catch (err) {
        fail(reasonFromError(err));
      }
      rt.artifact = artifact!;
      folder.artifacts.set(internalId, artifact!);
      folder.filesDone += 1;
      folder.bytesDone += rt.meta.size;
      const summary = folder.tracker.summary();
      this.onFolderProgress({
        folderId: folder.folderId,
        filesDone: summary.filesDone,
        totalFiles: summary.totalFiles,
        bytesTransferred: summary.bytesWritten,
        totalBytes: summary.totalBytes,
      });
      if (folder.filesDone >= folder.manifest.entries.length) {
        let result: FolderSinkResult = {};
        try {
          result = await folder.folderSink.finalize();
        } catch (err) {
          await this.failLegacyFolder(reasonFromError(err), false);
          return;
        }
        const files: IncomingFolder["files"] = [];
        for (const entry of folder.manifest.entries) {
          const a = folder.artifacts.get(entry.id);
          if (a?.blob) files.push({ relativePath: entry.relativePath, blob: a.blob, opfs: a.opfs });
        }
        const folderId = folder.folderId;
        const folderName = folder.folderName;
        if (folder.folderSink.autoSaveNote && !result.autoSaveNote) {
          result.autoSaveNote = folder.folderSink.autoSaveNote;
        }
        this.legacyFolder = null;
        this.onFolder({
          folderId,
          folderName,
          files,
          dirs: [],
          totalFiles: folder.manifest.totalFiles,
          totalBytes: folder.manifest.totalBytes,
          verified: false,
          legacy: true,
          savedPath: result.savedPath,
          savedName: result.savedName,
          senderName: result.senderName,
          autoSaveNote: result.autoSaveNote,
          release: result.release,
        });
        this.onTransferDelivered({ transferId: folderId, kind: "folder", legacy: true });
      }
      return;
    }
    const lf = this.legacyFile;
    if (!lf || lf.wireId !== wireId) return;
    const snapshot = lf.tracker.getEntry(lf.internalId);
    if (!snapshot || snapshot.phase !== "receiving") return;
    const computed = lf.hash.digestHex();
    const chunks = expectedChunksForSize(lf.meta.size);
    const finished = lf.tracker.finishEntry(
      lf.internalId,
      { sha256: computed, bytes: lf.meta.size, chunks },
      computed,
    );
    if (!finished.ok) fail(finished.reason);
    let artifact: SinkArtifact;
    try {
      artifact = await lf.sink.finalize(lf.meta.size);
    } catch (err) {
      fail(reasonFromError(err));
    }
    if (lf.sink.autoSaveNote && !artifact!.autoSaveNote) {
      artifact!.autoSaveNote = lf.sink.autoSaveNote;
    }
    if (!artifact!.blob && !artifact!.savedPath) {
      fail("write_failed");
    }
    const out = {
      id: lf.wireId,
      name: lf.meta.relativePath,
      size: lf.meta.size,
      mimeType: lf.meta.mimeType,
      blob: artifact!.blob,
      sha256: computed,
      verified: false,
      legacy: true,
      savedPath: artifact!.savedPath,
      savedName: artifact!.savedName,
      senderName: artifact!.senderName,
      autoSaveNote: artifact!.autoSaveNote,
      release: artifact!.release,
    };
    this.legacyFile = null;
    this.onFile(out);
    this.onProgress({ id: out.id, received: out.size, total: out.size, name: out.name });
    this.onTransferDelivered({ transferId: out.id, kind: "file", legacy: true });
  }

  private async failLegacyFile(reason: string, canceled: boolean, emitError = true): Promise<void> {
    const lf = this.legacyFile;
    if (!lf) return;
    this.legacyFile = null;
    await lf.sink.abort().catch(() => {});
    if (emitError && !canceled) this.onError(lf.wireId, reason);
    this.onAborted({
      transferId: lf.wireId,
      kind: "file",
      reason,
      canceled,
      entryIds: [lf.wireId],
    });
  }

  private async failLegacyFolder(reason: string, canceled: boolean, emitError = true): Promise<void> {
    const folder = this.legacyFolder;
    if (!folder) return;
    this.legacyFolder = null;
    for (const a of folder.artifacts.values()) {
      if (a.release) await a.release().catch(() => {});
    }
    await folder.folderSink.abort().catch(() => {});
    if (emitError && !canceled) this.onError(folder.folderId, reason);
    this.onAborted({
      transferId: folder.folderId,
      kind: "folder",
      reason,
      canceled,
      entryIds: folder.manifest.entries.map((e) => e.id),
      folderId: folder.folderId,
    });
  }

  // --- test hooks -----------------------------------------------------------

  _testFailSinkAfterBytes(bytes: number | null): void {
    if (this.v2) this.v2.failSinkAfterBytes = bytes;
  }

  _testActiveTransferId(): string | null {
    return this.v2?.transferId ?? this.legacyFolder?.folderId ?? this.legacyFile?.wireId ?? null;
  }
}
