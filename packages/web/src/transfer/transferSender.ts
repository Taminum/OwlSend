// Streaming transfer sender: protocol v2 (manifest, streaming SHA-256, explicit
// per-entry and transfer receipts, identity-checked resume, pause/cancel) with
// a legacy v1 fallback for old clients. Files are read slice-by-slice; hashing
// is incremental with cloned checkpoints so a resume does not re-read from 0.
import {
  CHUNK_SIZE,
  TRANSFER_LIMITS,
  Sha256,
  SendTracker,
  buildAad,
  buildIv,
  checkSendCompatibility,
  computeTransferDigest,
  deriveKey,
  encryptChunk,
  encryptManifestJson,
  encryptName,
  expectedChunksForSize,
  normalizeManifestForSend,
  randomNonce,
  randomSalt,
  sanitizeReason,
  sha256Hex,
  toBase64,
  v2EntryChunkAad,
  v2EntryChunkIv,
  type ChunkAckV2Message,
  type CryptoHeader,
  type DataChannelMessage,
  type EntryChunkMessage,
  type EntryEndMessage,
  type EntryReceiptMessage,
  type EntryStartMessage,
  type ManifestAckMessage,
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
} from "@owlsend/shared";
import { Interrupted, TransferError } from "./errors";
import type {
  FolderEntry,
  FolderProgress,
  FolderReceipt,
  FolderStart,
  ProtocolMode,
  SendProgress,
  SendReceipt,
  SendStart,
  SourceEntry,
} from "./types";

const HIGH_WATER_MARK = 4 * 1024 * 1024;
const LOW_WATER_MARK = 1 * 1024 * 1024;
const PROGRESS_INTERVAL_MS = 60;
const CHECKPOINT_EVERY = 256; // 16 MiB at 64 KiB chunks

interface Waiter<T> {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

interface V2Active {
  legacy: false;
  transferId: string;
  kind: TransferKind;
  manifest: NormalizedManifest;
  sourceKey: string;
  encrypted: boolean;
  crypto?: { key: CryptoKey; nonce: Uint8Array; header: CryptoHeader };
  tracker: SendTracker;
  sources: SourceEntry[];
  runAborter: AbortController;
  paused: boolean;
  pauseWaiters: (() => void)[];
  ackWaiters: (() => void)[];
  phase: "manifest" | "entries" | "transfer-end";
  checkpoints: Map<string, { nextSeq: number; state: Sha256 }[]>;
  hashes: Map<string, Sha256>;
  startedEntries: Set<string>;
  terminalEntries: Set<string>;
  manifestAckWaiter: Waiter<ManifestAckMessage> | null;
  entryReceiptWaiters: Map<string, Waiter<EntryReceiptMessage>>;
  transferReceiptWaiter: Waiter<TransferReceiptMessage> | null;
  resumePlan: Map<string, number> | null;
  resumeTimer: ReturnType<typeof setTimeout> | null;
  progressAt: Map<string, number>;
  folderProgressAt: number;
  filesVerified: number;
  bytesVerified: number;
  resolve: () => void;
  reject: (err: Error) => void;
  failCorruptNext: boolean;
  failDropNextPayload: boolean;
}

interface LegacyPlanEntry {
  id: string;
  relativePath: string;
  name: string;
  size: number;
  mimeType: string;
  source: SourceEntry;
}

interface LegacyActive {
  legacy: true;
  transferId: string;
  kind: TransferKind;
  folderName: string;
  entries: LegacyPlanEntry[];
  totalBytes: number;
  index: number;
  current?: {
    entry: LegacyPlanEntry;
    nextSeq: number;
    ackedSeq: number;
    crypto?: { key: CryptoKey; nonce: Uint8Array; header: CryptoHeader };
  };
  runAborter: AbortController;
  paused: boolean;
  pauseWaiters: (() => void)[];
  startedEntries: Set<string>;
  terminalEntries: Set<string>;
  progressAt: Map<string, number>;
  folderProgressAt: number;
  filesDone: number;
  bytesDone: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

type Active = V2Active | LegacyActive;

function basename(relativePath: string): string {
  const parts = relativePath.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? relativePath;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Interrupted();
}

async function waitForBufferedAmountLow(channel: RTCDataChannel, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  if (channel.readyState !== "open") return false;
  if (channel.bufferedAmount <= HIGH_WATER_MARK) return true;
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      channel.removeEventListener("bufferedamountlow", onLow);
      channel.removeEventListener("close", onClose);
      signal.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onLow = () => finish(true);
    const onClose = () => finish(false);
    const onAbort = () => finish(false);
    const poll = setInterval(() => {
      if (signal.aborted || channel.readyState !== "open") finish(false);
      else if (channel.bufferedAmount <= HIGH_WATER_MARK) finish(true);
    }, 200);
    channel.addEventListener("bufferedamountlow", onLow);
    channel.addEventListener("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class TransferSender {
  private mode: ProtocolMode = "pending";
  private capabilities: Set<string> = new Set();
  private passphrase: string | null = null;
  private channel: RTCDataChannel | null = null;
  private active: Active | null = null;

  onSendStart: (s: SendStart) => void = () => {};
  onSendProgress: (p: SendProgress) => void = () => {};
  onSendReceipt: (r: SendReceipt) => void = () => {};
  onFolderStart: (s: FolderStart) => void = () => {};
  onFolderProgress: (p: FolderProgress) => void = () => {};
  onFolderReceipt: (r: FolderReceipt) => void = () => {};
  onSendControl: (m: DataChannelMessage) => void = () => {};

  setNegotiation(mode: ProtocolMode, capabilities?: ReadonlySet<string>): void {
    this.mode = mode;
    this.capabilities = new Set(capabilities ?? []);
  }

  setPassphrase(passphrase: string | null): void {
    this.passphrase = passphrase || null;
  }

  attachChannel(channel: RTCDataChannel): void {
    this.channel = channel;
    channel.bufferedAmountLowThreshold = LOW_WATER_MARK;
  }

  hasActive(): boolean {
    return this.active !== null;
  }

  isPaused(): boolean {
    return Boolean(this.active?.paused);
  }

  sendFile(file: File): Promise<void> {
    return this.startFromFiles("file", "", [{ relativePath: file.name, file }], []);
  }

  sendFiles(files: File[]): Promise<void> {
    if (files.length === 0) return Promise.reject(new TransferError("invalid_entries"));
    const kind: TransferKind = files.length === 1 ? "file" : "files";
    return this.startFromFiles(
      kind,
      "",
      files.map((file) => ({ relativePath: file.name, file })),
      [],
    );
  }

  sendFolder(folderName: string, entries: FolderEntry[], dirs: string[] = []): Promise<void> {
    if (entries.length === 0 && dirs.length === 0) return Promise.reject(new TransferError("invalid_entries"));
    return this.startFromFiles(
      "folder",
      folderName,
      entries.map((e) => ({ relativePath: e.relativePath, file: e.file })),
      dirs,
    );
  }

  private startFromFiles(
    kind: TransferKind,
    folderName: string,
    files: { relativePath: string; file: File }[],
    dirs: string[],
  ): Promise<void> {
    if (this.active) return Promise.reject(new TransferError("transfer_in_progress"));
    if (this.mode === "pending" || this.mode === "incompatible") {
      return Promise.reject(new TransferError(this.mode === "incompatible" ? "incompatible_peer" : "incompatible_protocol"));
    }
    const channel = this.channel;
    if (!channel || channel.readyState !== "open") {
      return Promise.reject(new TransferError("not_connected"));
    }
    const transferId = crypto.randomUUID();
    const entriesInput = files.map((f) => ({
      relativePath: f.relativePath,
      size: f.file.size,
      mimeType: f.file.type || "application/octet-stream",
    }));
    const normalized = normalizeManifestForSend(
      { folderName: kind === "folder" ? folderName : "", entries: entriesInput, dirs },
      kind,
      { idPrefix: `${transferId}-` },
    );
    if (!normalized.ok) return Promise.reject(new TransferError(normalized.reason));
    const manifest = normalized.manifest;
    const sources: SourceEntry[] = files.map((f, i) => ({
      relativePath: manifest.entries[i].relativePath,
      size: f.file.size,
      mimeType: manifest.entries[i].mimeType,
      lastModified: f.file.lastModified,
      readSlice: (offset, length) => f.file.slice(offset, offset + length).arrayBuffer(),
    }));
    const sourceKey =
      kind === "file"
        ? sha256Hex(`file\0${manifest.entries[0].relativePath}\0${manifest.entries[0].size}\0${files[0]?.file.lastModified ?? 0}`)
        : manifest.identityDigest;
    const encrypted = Boolean(this.passphrase);
    const compat = checkSendCompatibility({
      mode: this.mode,
      capabilities: this.capabilities,
      kind,
      encrypted,
      manifest,
    });
    if (!compat.ok) return Promise.reject(new TransferError(compat.reason));
    if (compat.legacy) {
      return this.startLegacy(kind, manifest, sources, folderName, transferId);
    }
    return this.startV2(kind, manifest, sources, sourceKey, transferId, encrypted);
  }

  private async startV2(
    kind: TransferKind,
    manifest: NormalizedManifest,
    sources: SourceEntry[],
    sourceKey: string,
    transferId: string,
    encrypted: boolean,
  ): Promise<void> {
    let crypto: V2Active["crypto"];
    if (encrypted) {
      const salt = randomSalt();
      const nonce = randomNonce();
      const key = await deriveKey(this.passphrase!, salt);
      crypto = { key, nonce, header: { salt: toBase64(salt), nonce: toBase64(nonce) } };
    }
    const tracker = new SendTracker({ transferId, kind, manifest, sourceKey, encrypted });
    return new Promise<void>((resolve, reject) => {
      const active: V2Active = {
        legacy: false,
        transferId,
        kind,
        manifest,
        sourceKey,
        encrypted,
        crypto,
        tracker,
        sources,
        runAborter: new AbortController(),
        paused: false,
        pauseWaiters: [],
        ackWaiters: [],
        phase: "manifest",
        checkpoints: new Map(),
        hashes: new Map(),
        startedEntries: new Set(),
        terminalEntries: new Set(),
        manifestAckWaiter: null,
        entryReceiptWaiters: new Map(),
        transferReceiptWaiter: null,
        resumePlan: null,
        resumeTimer: null,
        progressAt: new Map(),
        folderProgressAt: 0,
        filesVerified: 0,
        bytesVerified: 0,
        resolve,
        reject,
        failCorruptNext: false,
        failDropNextPayload: false,
      };
      this.active = active;
      if (kind === "folder") {
        this.onFolderStart({
          folderId: transferId,
          folderName: manifest.folderName,
          totalFiles: manifest.totalFiles,
          totalBytes: manifest.totalBytes,
          entries: manifest.entries.map((e) => ({ id: e.id, relativePath: e.relativePath, size: e.size })),
          dirs: manifest.dirs,
        });
      }
      this.startV2Run(active);
    });
  }

  private startV2Run(active: V2Active): void {
    if (active.runAborter.signal.aborted) active.runAborter = new AbortController();
    const signal = active.runAborter.signal;
    void this.runV2(active, signal).catch((err) => {
      if (err instanceof Interrupted) return;
      if (this.active !== active) return;
      this.terminateActive(active, err instanceof TransferError ? err : new TransferError("source_read_failed"), false);
    });
  }

  private async runV2(active: V2Active, signal: AbortSignal): Promise<void> {
    if (active.phase === "manifest") {
      await this.sendHandshake(active, signal);
      if (this.active !== active) return;
      active.phase = "entries";
    }
    if (active.phase === "entries") {
      await this.sendEntries(active, signal);
      if (this.active !== active) return;
      active.phase = "transfer-end";
    }
    if (active.phase === "transfer-end") {
      await this.sendTransferEnd(active, signal);
      if (this.active !== active) return;
      this.completeV2(active);
    }
  }

  private requireChannel(): RTCDataChannel {
    const channel = this.channel;
    if (!channel || channel.readyState !== "open") throw new Interrupted();
    return channel;
  }

  private sendOn(channel: RTCDataChannel, message: DataChannelMessage): void {
    channel.send(JSON.stringify(message));
  }

  private sendControlSafe(message: DataChannelMessage): void {
    const channel = this.channel;
    if (!channel || channel.readyState !== "open") return;
    try {
      channel.send(JSON.stringify(message));
    } catch {
      /* channel closing */
    }
  }

  private async sendHandshake(active: V2Active, signal: AbortSignal): Promise<void> {
    const channel = this.requireChannel();
    throwIfAborted(signal);
    const start: TransferStartMessage = {
      type: "v2-transfer-start",
      protocol: 2,
      transferId: active.transferId,
      kind: active.kind,
      totalFiles: active.manifest.totalFiles,
      totalBytes: active.manifest.totalBytes,
      sourceKey: active.sourceKey,
      ...(active.crypto ? { crypto: active.crypto.header } : {}),
    };
    try {
      this.sendOn(channel, start);
    } catch {
      throw new Interrupted();
    }
    const json = JSON.stringify({
      folderName: active.manifest.folderName,
      entries: active.manifest.entries.map((e) => ({
        id: e.id,
        relativePath: e.relativePath,
        size: e.size,
        mimeType: e.mimeType,
      })),
      dirs: active.manifest.dirs,
    });
    let b64: string;
    if (active.crypto) {
      b64 = await encryptManifestJson(active.crypto.key, json, active.crypto.nonce, active.transferId);
    } else {
      b64 = toBase64(new TextEncoder().encode(json));
    }
    const partChars = TRANSFER_LIMITS.manifestPartChars;
    const count = Math.max(1, Math.ceil(b64.length / partChars));
    if (count > TRANSFER_LIMITS.maxManifestParts) throw new TransferError("manifest_too_large");
    for (let index = 0; index < count; index++) {
      throwIfAborted(signal);
      const drained = await waitForBufferedAmountLow(channel, signal);
      if (!drained) throw new Interrupted();
      const data = b64.slice(index * partChars, (index + 1) * partChars);
      try {
        this.sendOn(channel, { type: "v2-manifest-part", protocol: 2, transferId: active.transferId, index, count, data });
      } catch {
        throw new Interrupted();
      }
    }
    const ack = await this.awaitSignal<ManifestAckMessage>(
      signal,
      TRANSFER_LIMITS.manifestAckTimeoutMs,
      "manifest_ack_timeout",
      (w) => {
        active.manifestAckWaiter = w;
      },
    );
    if (!ack.ok) throw new TransferError(ack.reason ?? "manifest_rejected");
  }

  private async sendEntries(active: V2Active, signal: AbortSignal): Promise<void> {
    const channel = this.requireChannel();
    const tracker = active.tracker;
    const manifest = active.manifest;
    for (let i = 0; i < manifest.entries.length; i++) {
      const entry = manifest.entries[i];
      const snapshot = tracker.getEntry(entry.id);
      if (!snapshot) throw new TransferError("unknown_entry");
      if (snapshot.phase === "verified") continue;
      const fromSeq = active.resumePlan?.has(entry.id)
        ? active.resumePlan.get(entry.id)!
        : snapshot.phase === "sending"
          ? snapshot.nextSeq
          : 0;
      const began = tracker.beginEntry(entry.id, fromSeq);
      if (!began.ok) throw new TransferError(began.reason);
      const source = active.sources[i];
      const name = active.kind === "folder" ? basename(entry.relativePath) : entry.relativePath;
      if (!active.startedEntries.has(entry.id)) {
        active.startedEntries.add(entry.id);
        this.onSendStart({ id: entry.id, name, size: entry.size });
      }
      throwIfAborted(signal);
      await this.waitPause(active, signal);
      throwIfAborted(signal);
      try {
        this.sendOn(channel, {
          type: "v2-entry-start",
          protocol: 2,
          transferId: active.transferId,
          id: entry.id,
          index: i,
          size: entry.size,
        } satisfies EntryStartMessage);
      } catch {
        throw new Interrupted();
      }

      let hash: Sha256;
      let checkpoints = active.checkpoints.get(entry.id) ?? [];
      if (fromSeq === 0) {
        hash = new Sha256();
        checkpoints = [{ nextSeq: 0, state: hash.clone() }];
      } else {
        let base = { nextSeq: 0, state: new Sha256() };
        for (const cp of checkpoints) {
          if (cp.nextSeq <= fromSeq && cp.nextSeq >= base.nextSeq) base = cp;
        }
        hash = base.state.clone();
        for (let seq = base.nextSeq; seq < fromSeq; seq++) {
          throwIfAborted(signal);
          const offset = seq * CHUNK_SIZE;
          const length = Math.min(CHUNK_SIZE, entry.size - offset);
          let buf: ArrayBuffer;
          try {
            buf = await source.readSlice(offset, length);
          } catch {
            throw new TransferError("source_read_failed");
          }
          if (buf.byteLength !== length) throw new TransferError("source_changed");
          hash.update(new Uint8Array(buf));
        }
        checkpoints = checkpoints.filter((cp) => cp.nextSeq <= fromSeq);
        if (!checkpoints.some((cp) => cp.nextSeq === fromSeq)) {
          checkpoints.push({ nextSeq: fromSeq, state: hash.clone() });
        }
        checkpoints.sort((a, b) => a.nextSeq - b.nextSeq);
      }
      active.checkpoints.set(entry.id, checkpoints);
      active.hashes.set(entry.id, hash);

      const totalChunks = expectedChunksForSize(entry.size);
      const chunksBefore = snapshot.chunksBefore;
      for (let seq = fromSeq; seq < totalChunks; seq++) {
        throwIfAborted(signal);
        await this.waitPause(active, signal);
        throwIfAborted(signal);
        await this.waitForAckWindow(active, entry.id, seq, signal);
        const drained = await waitForBufferedAmountLow(channel, signal);
        if (!drained) throw new Interrupted();
        const offset = seq * CHUNK_SIZE;
        const length = Math.min(CHUNK_SIZE, entry.size - offset);
        let plain: ArrayBuffer;
        try {
          plain = await source.readSlice(offset, length);
        } catch {
          throw new TransferError("source_read_failed");
        }
        if (plain.byteLength !== length) throw new TransferError("source_changed");
        if (signal.aborted) throw new Interrupted();
        hash.update(new Uint8Array(plain));
        if ((seq + 1) % CHECKPOINT_EVERY === 0) {
          checkpoints.push({ nextSeq: seq + 1, state: hash.clone() });
        }
        let payload: ArrayBuffer = plain;
        if (active.crypto) {
          payload = await encryptChunk(
            active.crypto.key,
            plain,
            v2EntryChunkIv(active.crypto.nonce, chunksBefore + seq),
            v2EntryChunkAad(active.transferId, entry.id, seq),
          );
        }
        if (signal.aborted) throw new Interrupted();
        let toSend: ArrayBuffer | null = payload;
        if (active.failDropNextPayload) {
          active.failDropNextPayload = false;
          toSend = null;
        }
        if (active.failCorruptNext) {
          active.failCorruptNext = false;
          const copy = new Uint8Array(payload.slice(0));
          copy[0] ^= 0xff;
          toSend = copy.buffer;
        }
        try {
          this.sendOn(channel, {
            type: "v2-entry-chunk",
            protocol: 2,
            transferId: active.transferId,
            id: entry.id,
            seq,
            offset,
            length,
          } satisfies EntryChunkMessage);
          if (toSend) channel.send(toSend);
        } catch {
          throw new Interrupted();
        }
        tracker.noteChunkSent(entry.id, seq);
        const sent = offset + length;
        this.emitV2Progress(active, entry.id, name, sent, entry.size, sent >= entry.size);
      }

      throwIfAborted(signal);
      const digest = hash.digestHex();
      const noted = tracker.noteFileEnd(entry.id, { sha256: digest, bytes: entry.size, chunks: totalChunks });
      if (!noted.ok) throw new TransferError(noted.reason);
      try {
        this.sendOn(channel, {
          type: "v2-entry-end",
          protocol: 2,
          transferId: active.transferId,
          id: entry.id,
          sha256: digest,
          bytes: entry.size,
          chunks: totalChunks,
        } satisfies EntryEndMessage);
      } catch {
        throw new Interrupted();
      }

      const receipt = await this.awaitSignal<EntryReceiptMessage>(
        signal,
        TRANSFER_LIMITS.receiptTimeoutMs,
        "receipt_timeout",
        (w) => {
          if (w) active.entryReceiptWaiters.set(entry.id, w);
          else active.entryReceiptWaiters.delete(entry.id);
        },
      );
      if (!receipt.ok) throw new TransferError(receipt.reason ?? "receipt_rejected");
      const accepted = tracker.noteReceipt(entry.id, receipt);
      if (!accepted.ok) throw new TransferError(accepted.reason);
      active.terminalEntries.add(entry.id);
      active.checkpoints.delete(entry.id);
      active.hashes.delete(entry.id);
      this.onSendReceipt({
        id: entry.id,
        name,
        size: entry.size,
        ok: true,
        verified: true,
        legacy: false,
        sha256: digest,
      });
      active.filesVerified += 1;
      active.bytesVerified += entry.size;
      if (active.kind === "folder") this.emitV2FolderProgress(active, true);
    }
    active.resumePlan = null;
    const summary = tracker.summary();
    if (!summary.allVerified) throw new TransferError("incomplete_entry");
  }

  private async sendTransferEnd(active: V2Active, signal: AbortSignal): Promise<void> {
    const channel = this.requireChannel();
    const digest = computeTransferDigest(active.manifest, active.tracker.hashes());
    const noted = active.tracker.noteTransferEnd(digest);
    if (!noted.ok) throw new TransferError(noted.reason);
    throwIfAborted(signal);
    try {
      this.sendOn(channel, {
        type: "v2-transfer-end",
        protocol: 2,
        transferId: active.transferId,
        files: active.manifest.totalFiles,
        bytes: active.manifest.totalBytes,
        digest,
      } satisfies TransferEndMessage);
    } catch {
      throw new Interrupted();
    }
    const receipt = await this.awaitSignal<TransferReceiptMessage>(
      signal,
      TRANSFER_LIMITS.receiptTimeoutMs,
      "receipt_timeout",
      (w) => {
        active.transferReceiptWaiter = w;
      },
    );
    const verified = active.tracker.verifyTransferReceipt(receipt);
    if (!verified.ok) throw new TransferError(verified.reason);
  }

  private completeV2(active: V2Active): void {
    if (this.active !== active) return;
    this.active = null;
    if (active.resumeTimer) clearTimeout(active.resumeTimer);
    if (active.kind === "folder") {
      this.onFolderProgress({
        folderId: active.transferId,
        filesDone: active.manifest.totalFiles,
        totalFiles: active.manifest.totalFiles,
        bytesTransferred: active.manifest.totalBytes,
        totalBytes: active.manifest.totalBytes,
      });
      this.onFolderReceipt({
        folderId: active.transferId,
        folderName: active.manifest.folderName,
        ok: true,
        verified: true,
        legacy: false,
        filesDone: active.manifest.totalFiles,
        totalFiles: active.manifest.totalFiles,
        bytesTransferred: active.manifest.totalBytes,
        totalBytes: active.manifest.totalBytes,
      });
    }
    active.resolve();
  }

  private terminateActive(active: Active, err: TransferError, sendCancel: boolean): void {
    if (this.active !== active) return;
    this.active = null;
    if (!active.legacy && active.resumeTimer) clearTimeout(active.resumeTimer);
    if (!active.runAborter.signal.aborted) active.runAborter.abort();
    if (sendCancel && !active.legacy) {
      this.sendControlSafe({
        type: "v2-transfer-cancel",
        protocol: 2,
        transferId: active.transferId,
        reason: err.reason,
      } satisfies TransferCancelMessage);
    }
    if (active.legacy) {
      for (const id of active.startedEntries) {
        if (!active.terminalEntries.has(id)) {
          const plan = active.entries.find((e) => e.id === id);
          this.onSendReceipt({
            id,
            name: plan?.name ?? "file",
            size: plan?.size ?? 0,
            ok: false,
            verified: false,
            legacy: true,
            canceled: err.canceled,
            reason: err.reason,
          });
        }
      }
      if (active.kind === "folder") {
        this.onFolderReceipt({
          folderId: active.transferId,
          folderName: active.folderName,
          ok: false,
          verified: false,
          legacy: true,
          canceled: err.canceled,
          reason: err.reason,
          filesDone: active.filesDone,
          totalFiles: active.entries.length,
          bytesTransferred: active.bytesDone,
          totalBytes: active.totalBytes,
        });
      }
    } else {
      const summary = active.tracker.summary();
      if (active.kind === "folder") {
        this.onFolderReceipt({
          folderId: active.transferId,
          folderName: active.manifest.folderName,
          ok: false,
          verified: false,
          legacy: false,
          canceled: err.canceled,
          reason: err.reason,
          filesDone: summary.filesVerified,
          totalFiles: active.manifest.totalFiles,
          bytesTransferred: summary.bytesVerified,
          totalBytes: active.manifest.totalBytes,
        });
      } else {
        for (const entry of active.manifest.entries) {
          if (active.terminalEntries.has(entry.id)) continue;
          this.onSendReceipt({
            id: entry.id,
            name: entry.relativePath,
            size: entry.size,
            ok: false,
            verified: false,
            legacy: false,
            canceled: err.canceled,
            reason: err.reason,
          });
        }
      }
    }
    active.reject(err);
  }

  private emitV2Progress(active: V2Active, id: string, name: string, sent: number, total: number, force: boolean): void {
    if (active.kind === "folder") {
      this.emitV2FolderProgress(active, false);
      return;
    }
    const now = Date.now();
    const last = active.progressAt.get(id) ?? 0;
    if (!force && now - last < PROGRESS_INTERVAL_MS) return;
    active.progressAt.set(id, now);
    this.onSendProgress({ id, sent, total });
    void name;
  }

  private emitV2FolderProgress(active: V2Active, force: boolean): void {
    const now = Date.now();
    if (!force && now - active.folderProgressAt < PROGRESS_INTERVAL_MS) return;
    active.folderProgressAt = now;
    let bytes = 0;
    let filesDone = 0;
    for (const e of active.tracker.entries()) {
      if (e.phase === "verified") {
        filesDone += 1;
        bytes += e.size;
      } else if (e.phase === "sending" || e.phase === "sent") {
        bytes += Math.min(e.size, Math.max(0, e.nextSeq) * CHUNK_SIZE);
      }
    }
    this.onFolderProgress({
      folderId: active.transferId,
      filesDone,
      totalFiles: active.manifest.totalFiles,
      bytesTransferred: Math.min(active.manifest.totalBytes, bytes),
      totalBytes: active.manifest.totalBytes,
    });
  }

  private awaitSignal<T>(
    signal: AbortSignal,
    timeoutMs: number,
    timeoutReason: string,
    setWaiter: (w: Waiter<T> | null) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        setWaiter(null);
      };
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        cleanup();
        fn();
      };
      const timer = setTimeout(() => finish(() => reject(new TransferError(timeoutReason))), timeoutMs);
      const onAbort = () => finish(() => reject(new Interrupted()));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      setWaiter({ resolve: (v) => finish(() => resolve(v)), reject: (e) => finish(() => reject(e)) });
    });
  }

  // Credit-based backpressure: never let more than senderWindowBytes sit
  // unacknowledged on the receiver, so its queue stays bounded for any file.
  private async waitForAckWindow(
    active: V2Active,
    entryId: string,
    nextSeq: number,
    signal: AbortSignal,
  ): Promise<void> {
    const windowBytes = TRANSFER_LIMITS.senderWindowBytes;
    while (true) {
      if (signal.aborted) throw new Interrupted();
      const snap = active.tracker.getEntry(entryId);
      if (!snap) throw new TransferError("unknown_entry");
      const sentBytes = Math.min(nextSeq * CHUNK_SIZE, snap.size);
      const ackedBytes = Math.min(Math.max(0, snap.ackedSeq + 1) * CHUNK_SIZE, snap.size);
      if (sentBytes - ackedBytes < windowBytes) return;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          signal.removeEventListener("abort", onAbort);
          active.ackWaiters = active.ackWaiters.filter((w) => w !== wake);
          resolve();
        };
        const wake = () => finish();
        const onAbort = () => finish();
        active.ackWaiters.push(wake);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  }

  private async waitPause(active: Active, signal: AbortSignal): Promise<void> {
    while (active.paused) {
      if (signal.aborted) throw new Interrupted();
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          cleanup();
          resolve();
        };
        const wake = () => {
          cleanup();
          resolve();
        };
        const cleanup = () => {
          signal.removeEventListener("abort", onAbort);
          active.pauseWaiters = active.pauseWaiters.filter((w) => w !== wake);
        };
        active.pauseWaiters.push(wake);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (signal.aborted) throw new Interrupted();
  }

  pause(): boolean {
    const active = this.active;
    if (!active) return false;
    active.paused = true;
    return true;
  }

  resume(): boolean {
    const active = this.active;
    if (!active) return false;
    active.paused = false;
    const waiters = active.pauseWaiters;
    active.pauseWaiters = [];
    for (const w of waiters) w();
    return true;
  }

  cancel(reason = "canceled"): boolean {
    const active = this.active;
    if (!active) return false;
    this.terminateActive(active, new TransferError(reason, { canceled: true }), true);
    return true;
  }

  fail(reason: string): void {
    const active = this.active;
    if (!active) return;
    this.terminateActive(active, new TransferError(reason), false);
  }

  onDisconnected(): void {
    const active = this.active;
    if (!active) return;
    if (!active.legacy && active.resumeTimer) {
      clearTimeout(active.resumeTimer);
      active.resumeTimer = null;
    }
    if (!active.runAborter.signal.aborted) active.runAborter.abort();
  }

  onChannelOpen(): void {
    const active = this.active;
    if (!active) return;
    if (active.legacy) {
      this.restartLegacy(active, true);
      return;
    }
    if (active.phase === "manifest") {
      // Never got past the manifest handshake; the receiver dropped any partial
      // manifest on disconnect, so restart the handshake from the top.
      this.startV2Run(active);
      return;
    }
    this.armResumeTimer(active);
  }

  onConnectionRestored(): void {
    const active = this.active;
    if (!active || active.legacy) return;
    if (active.phase !== "manifest") this.armResumeTimer(active);
  }

  private armResumeTimer(active: V2Active): void {
    if (active.resumeTimer) clearTimeout(active.resumeTimer);
    active.resumeTimer = setTimeout(() => {
      active.resumeTimer = null;
      if (this.active !== active || active.resumePlan) return;
      this.terminateActive(active, new TransferError("resume_timeout"), false);
    }, TRANSFER_LIMITS.resumeWaitMs);
  }

  // --- inbound messages -----------------------------------------------------

  onMessage(msg: DataChannelMessage): void {
    switch (msg.type) {
      case "v2-entry-receipt": {
        const active = this.active;
        if (!active || active.legacy) return;
        if (msg.transferId !== active.transferId) return;
        active.entryReceiptWaiters.get(msg.id)?.resolve(msg);
        return;
      }
      case "v2-transfer-receipt": {
        const active = this.active;
        if (!active || active.legacy) return;
        if (msg.transferId !== active.transferId) return;
        active.transferReceiptWaiter?.resolve(msg);
        return;
      }
      case "v2-manifest-ack": {
        const active = this.active;
        if (!active || active.legacy) return;
        if (msg.transferId !== active.transferId) return;
        active.manifestAckWaiter?.resolve(msg);
        return;
      }
      case "v2-chunk-ack": {
        const active = this.active;
        if (!active || active.legacy) return;
        if (msg.transferId !== active.transferId) return;
        const ack = msg as ChunkAckV2Message;
        active.tracker.noteAck(ack.id, ack.contiguousSeq);
        const waiters = active.ackWaiters;
        active.ackWaiters = [];
        for (const wake of waiters) wake();
        return;
      }
      case "v2-resume-request": {
        this.onResumeRequest(msg as ResumeRequestV2Message);
        return;
      }
      case "v2-resume-response":
        return; // sender-side never receives this in normal flow
      case "v2-transfer-reject": {
        const active = this.active;
        if (!active || active.legacy) return;
        const reject = msg as TransferRejectMessage;
        if (reject.transferId !== active.transferId) return;
        this.terminateActive(active, new TransferError(reject.reason ?? "rejected"), false);
        return;
      }
      case "v2-transfer-cancel": {
        const active = this.active;
        if (!active || active.legacy) return;
        const cancel = msg as TransferCancelMessage;
        if (cancel.transferId !== active.transferId) return;
        const reason = sanitizeReason(cancel.reason, "canceled");
        this.terminateActive(active, new TransferError(reason, { canceled: reason === "canceled" }), false);
        return;
      }
      case "chunk-ack": {
        const active = this.active;
        if (!active || !active.legacy || !active.current) return;
        if (msg.id !== active.current.entry.id) return;
        if (!Number.isInteger(msg.contiguousSeq)) return;
        active.current.ackedSeq = Math.max(active.current.ackedSeq, msg.contiguousSeq);
        return;
      }
      case "resume-request": {
        this.onLegacyResumeRequest(msg.id, msg.fromSeq);
        return;
      }
      default:
        return;
    }
  }

  private onResumeRequest(msg: ResumeRequestV2Message): void {
    const active = this.active;
    if (!active || active.legacy) {
      this.sendControlSafe({
        type: "v2-resume-response",
        protocol: 2,
        transferId: typeof msg.transferId === "string" ? msg.transferId : "",
        accepted: false,
        reason: "no_active_transfer",
      } satisfies ResumeResponseV2Message);
      return;
    }
    if (active.phase === "manifest") {
      this.sendControlSafe({
        type: "v2-resume-response",
        protocol: 2,
        transferId: active.transferId,
        accepted: false,
        reason: "manifest_not_ready",
      } satisfies ResumeResponseV2Message);
      return;
    }
    if (active.resumeTimer) {
      clearTimeout(active.resumeTimer);
      active.resumeTimer = null;
    }
    const decision = active.tracker.resumeDecision(msg);
    if (!decision.ok) {
      this.sendControlSafe({
        type: "v2-resume-response",
        protocol: 2,
        transferId: active.transferId,
        accepted: false,
        reason: decision.reason,
      } satisfies ResumeResponseV2Message);
      this.terminateActive(active, new TransferError(decision.reason), false);
      return;
    }
    active.tracker.applyResumePlan(decision.plan);
    active.resumePlan = new Map(decision.plan.filter((p) => !p.skip).map((p) => [p.id, p.fromSeq]));
    for (const item of decision.plan) {
      if (!item.skip) continue;
      const entry = active.manifest.entries[item.index];
      active.checkpoints.delete(entry.id);
      active.hashes.delete(entry.id);
      if (!active.terminalEntries.has(entry.id)) {
        active.terminalEntries.add(entry.id);
        const name = active.kind === "folder" ? basename(entry.relativePath) : entry.relativePath;
        this.onSendReceipt({
          id: entry.id,
          name,
          size: entry.size,
          ok: true,
          verified: true,
          legacy: false,
          sha256: active.tracker.getEntry(entry.id)?.sha256,
        });
      }
    }
    const summary = active.tracker.summary();
    active.filesVerified = summary.filesVerified;
    active.bytesVerified = summary.bytesVerified;
    if (!active.runAborter.signal.aborted) active.runAborter.abort();
    active.runAborter = new AbortController();
    this.sendControlSafe({
      type: "v2-resume-response",
      protocol: 2,
      transferId: active.transferId,
      accepted: true,
    } satisfies ResumeResponseV2Message);
    this.startV2Run(active);
  }

  // --- legacy v1 sender -----------------------------------------------------

  private async startLegacy(
    kind: TransferKind,
    manifest: NormalizedManifest,
    sources: SourceEntry[],
    folderName: string,
    transferId: string,
  ): Promise<void> {
    const entries: LegacyPlanEntry[] = manifest.entries.map((entry, i) => ({
      id: entry.id,
      relativePath: entry.relativePath,
      name: kind === "folder" ? basename(entry.relativePath) : entry.relativePath,
      size: entry.size,
      mimeType: entry.mimeType,
      source: sources[i],
    }));
    return new Promise<void>((resolve, reject) => {
      const active: LegacyActive = {
        legacy: true,
        transferId,
        kind,
        folderName: manifest.folderName,
        entries,
        totalBytes: manifest.totalBytes,
        index: 0,
        runAborter: new AbortController(),
        paused: false,
        pauseWaiters: [],
        startedEntries: new Set(),
        terminalEntries: new Set(),
        progressAt: new Map(),
        folderProgressAt: 0,
        filesDone: 0,
        bytesDone: 0,
        resolve,
        reject,
      };
      this.active = active;
      if (kind === "folder") {
        this.onFolderStart({
          folderId: transferId,
          folderName: manifest.folderName,
          totalFiles: manifest.entries.length,
          totalBytes: manifest.totalBytes,
          entries: manifest.entries.map((e) => ({ id: e.id, relativePath: e.relativePath, size: e.size })),
        });
        this.sendControlSafe({
          type: "manifest",
          folderName: manifest.folderName,
          entries: manifest.entries.map((e) => ({ id: e.id, relativePath: e.relativePath, size: e.size })),
        });
      }
      this.startLegacyRun(active);
    });
  }

  private restartLegacy(active: LegacyActive, proactive: boolean): void {
    if (active.current && proactive) {
      active.current.nextSeq = Math.max(0, active.current.ackedSeq + 1);
    }
    if (!active.runAborter.signal.aborted) active.runAborter.abort();
    active.runAborter = new AbortController();
    this.startLegacyRun(active);
  }

  private startLegacyRun(active: LegacyActive): void {
    if (active.runAborter.signal.aborted) active.runAborter = new AbortController();
    const signal = active.runAborter.signal;
    void this.runLegacy(active, signal).catch((err) => {
      if (err instanceof Interrupted) return;
      if (this.active !== active) return;
      this.terminateActive(active, err instanceof TransferError ? err : new TransferError("source_read_failed"), false);
    });
  }

  private async runLegacy(active: LegacyActive, signal: AbortSignal): Promise<void> {
    const channel = this.requireChannel();
    while (active.index < active.entries.length) {
      const plan = active.entries[active.index];
      if (!active.current) {
        if (!active.startedEntries.has(plan.id)) {
          active.startedEntries.add(plan.id);
          this.onSendStart({ id: plan.id, name: plan.name, size: plan.size });
        }
        let crypto: { key: CryptoKey; nonce: Uint8Array; header: CryptoHeader } | undefined;
        let encName: string | undefined;
        if (this.passphrase && active.kind !== "folder") {
          const salt = randomSalt();
          const nonce = randomNonce();
          const key = await deriveKey(this.passphrase, salt);
          encName = await encryptName(key, plan.name, nonce, plan.id);
          crypto = { key, nonce, header: { salt: toBase64(salt), nonce: toBase64(nonce) } };
        }
        throwIfAborted(signal);
        try {
          this.sendOn(channel, {
            type: "file-start",
            id: plan.id,
            name: crypto ? "" : plan.name,
            size: plan.size,
            mimeType: plan.mimeType,
            ...(encName ? { encName } : {}),
            ...(crypto ? { crypto: crypto.header } : {}),
          });
        } catch {
          throw new Interrupted();
        }
        active.current = { entry: plan, nextSeq: 0, ackedSeq: -1, crypto };
      }
      const cur = active.current;
      const totalChunks = expectedChunksForSize(cur.entry.size);
      while (cur.nextSeq < totalChunks) {
        throwIfAborted(signal);
        await this.waitPause(active, signal);
        throwIfAborted(signal);
        const drained = await waitForBufferedAmountLow(channel, signal);
        if (!drained) throw new Interrupted();
        const seq = cur.nextSeq;
        const offset = seq * CHUNK_SIZE;
        const length = Math.min(CHUNK_SIZE, cur.entry.size - offset);
        let plain: ArrayBuffer;
        try {
          plain = await cur.entry.source.readSlice(offset, length);
        } catch {
          throw new TransferError("source_read_failed");
        }
        if (plain.byteLength !== length) throw new TransferError("source_changed");
        if (signal.aborted) throw new Interrupted();
        let payload: ArrayBuffer = plain;
        if (cur.crypto) {
          payload = await encryptChunk(cur.crypto.key, plain, buildIv(cur.crypto.nonce, seq), buildAad(cur.entry.id, seq));
        }
        if (signal.aborted) throw new Interrupted();
        try {
          this.sendOn(channel, { type: "chunk", id: cur.entry.id, seq });
          channel.send(payload);
        } catch {
          throw new Interrupted();
        }
        cur.nextSeq = seq + 1;
        const sent = offset + length;
        this.emitLegacyProgress(active, cur.entry, sent, sent >= cur.entry.size);
      }
      throwIfAborted(signal);
      try {
        this.sendOn(channel, { type: "file-end", id: cur.entry.id });
      } catch {
        throw new Interrupted();
      }
      active.terminalEntries.add(cur.entry.id);
      active.filesDone += 1;
      active.bytesDone += cur.entry.size;
      active.current = undefined;
      if (active.kind === "folder") {
        this.onFolderProgress({
          folderId: active.transferId,
          filesDone: active.filesDone,
          totalFiles: active.entries.length,
          bytesTransferred: active.bytesDone,
          totalBytes: active.totalBytes,
        });
      } else {
        this.onSendReceipt({
          id: cur.entry.id,
          name: cur.entry.name,
          size: cur.entry.size,
          ok: true,
          verified: false,
          legacy: true,
        });
      }
      active.index += 1;
    }
    if (this.active !== active) return;
    this.active = null;
    if (active.kind === "folder") {
      this.onFolderReceipt({
        folderId: active.transferId,
        folderName: active.folderName,
        ok: true,
        verified: false,
        legacy: true,
        filesDone: active.entries.length,
        totalFiles: active.entries.length,
        bytesTransferred: active.totalBytes,
        totalBytes: active.totalBytes,
      });
    }
    active.resolve();
  }

  private emitLegacyProgress(active: LegacyActive, entry: LegacyPlanEntry, sent: number, force: boolean): void {
    if (active.kind === "folder") {
      const now = Date.now();
      if (!force && now - active.folderProgressAt < PROGRESS_INTERVAL_MS) return;
      active.folderProgressAt = now;
      this.onFolderProgress({
        folderId: active.transferId,
        filesDone: active.filesDone,
        totalFiles: active.entries.length,
        bytesTransferred: active.bytesDone + sent,
        totalBytes: active.totalBytes,
      });
      return;
    }
    const now = Date.now();
    const last = active.progressAt.get(entry.id) ?? 0;
    if (!force && now - last < PROGRESS_INTERVAL_MS) return;
    active.progressAt.set(entry.id, now);
    this.onSendProgress({ id: entry.id, sent, total: entry.size });
  }

  private onLegacyResumeRequest(id: string, fromSeq: number): void {
    const active = this.active;
    if (!active || !active.legacy || !active.current || active.current.entry.id !== id || !Number.isInteger(fromSeq) || fromSeq < 0) {
      this.sendControlSafe({ type: "resume-response", id, accepted: false, fromSeq: 0 });
      return;
    }
    const totalChunks = expectedChunksForSize(active.current.entry.size);
    if (fromSeq > totalChunks) {
      this.sendControlSafe({ type: "resume-response", id, accepted: false, fromSeq: 0 });
      return;
    }
    active.current.nextSeq = fromSeq;
    this.sendControlSafe({ type: "resume-response", id, accepted: true, fromSeq });
    this.restartLegacy(active, false);
  }

  // --- test hooks -----------------------------------------------------------

  _testAbortSend(): void {
    const active = this.active;
    if (!active) return;
    if (!active.runAborter.signal.aborted) active.runAborter.abort();
  }

  _testCorruptNextChunk(): void {
    const active = this.active;
    if (active && !active.legacy) active.failCorruptNext = true;
  }

  _testDropNextChunkPayload(): void {
    const active = this.active;
    if (active && !active.legacy) active.failDropNextPayload = true;
  }
}
