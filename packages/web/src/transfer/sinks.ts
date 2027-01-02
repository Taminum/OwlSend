// Receive sinks: bounded-memory destinations for incoming bytes.
//
// Priority: desktop native auto-save (streaming IPC, contact flow only) ->
// OPFS staging for every browser (including Chromium) -> bounded in-memory
// fallback with an explicit size cap. File System Access API is used at save
// time after an explicit user picker (see save.ts), streaming from OPFS.
import { TRANSFER_LIMITS } from "@owlsend/shared";
import { OpfsSession, NotEnoughSpaceError, isOpfsSupported, releaseOpfsRoot } from "../opfs/opfsWriter";
import { getNative, nativeStreamingAvailable, type OwlSendNative } from "./native";
import { basenameOfPath, type AutoSaveDecision, type AutoSaveNote } from "./autoSavePolicy";

export class SinkError extends Error {
  constructor(readonly reason: string, message?: string) {
    super(message ?? reason);
    this.name = "SinkError";
  }
}

// The native auto-save sink declined this transfer (limit, free space, skipped
// conflict, ...). The receiver falls back to OPFS/memory staging and surfaces
// the reason so the user can still save manually.
export class AutoSaveDecline extends Error {
  constructor(
    readonly reason: string,
    message: string,
    readonly skipped = false,
  ) {
    super(message);
    this.name = "AutoSaveDecline";
  }
}

export function reasonFromError(err: unknown): string {
  if (err instanceof NotEnoughSpaceError) return "not_enough_space";
  if (err instanceof SinkError) return err.reason;
  const msg = (err as Error)?.message ?? String(err ?? "");
  if (/quota|not enough|enospc|no space/i.test(msg)) return "not_enough_space";
  if (/size_mismatch/.test(msg)) return "size_mismatch";
  if (/sink_too_large/.test(msg)) return "sink_too_large";
  return "write_failed";
}

export interface EntryMeta {
  id: string;
  relativePath: string;
  size: number;
  mimeType: string;
}

export interface SinkArtifact {
  blob?: Blob;
  size: number;
  mimeType: string;
  savedPath?: string;
  savedName?: string;
  senderName?: string;
  autoSaveNote?: AutoSaveNote;
  release?: () => Promise<void>;
  opfs?: { rootName: string; entryKey: string };
}

export interface EntrySink {
  readonly kind: "opfs" | "memory" | "native";
  readonly resumable: boolean;
  autoSaveNote?: AutoSaveNote;
  write(offset: number, data: Uint8Array): Promise<void>;
  finalize(expectedSize: number): Promise<SinkArtifact>;
  abort(): Promise<void>;
}

export interface FolderSinkResult {
  savedPath?: string;
  savedName?: string;
  senderName?: string;
  autoSaveNote?: AutoSaveNote;
  release?: () => Promise<void>;
}

export interface FolderSink {
  readonly kind: "opfs" | "memory" | "native";
  autoSaveNote?: AutoSaveNote;
  entrySink(entry: EntryMeta): EntrySink;
  finalize(): Promise<FolderSinkResult>;
  abort(): Promise<void>;
}

export interface SinkEnvironment {
  // Contact-flow desktop auto-save enabled (main-process config).
  nativeAutoSave: boolean;
  nativeStreaming: boolean;
  // Per-transfer policy: decides eligibility from the server-attested peer
  // identity, trust allowlist, size/free-space limits and conflict rule.
  autoSavePolicy?: (kind: "file" | "folder", sizeBytes: number) => AutoSaveDecision;
}

export const DEFAULT_SINK_ENV: SinkEnvironment = { nativeAutoSave: false, nativeStreaming: false };

function nativeDecision(
  env: SinkEnvironment,
  kind: "file" | "folder",
  sizeBytes: number,
): AutoSaveDecision {
  if (env.autoSavePolicy) return env.autoSavePolicy(kind, sizeBytes);
  return {
    autoSave: env.nativeAutoSave,
    conflictPolicy: "rename",
    conflictAction: "save",
  };
}

// Whether the receiver should skip the OPFS quota pre-check because the native
// auto-save sink (Rust checks real disk space) will handle the bytes.
export function nativeAutoSaveWillHandle(
  env: SinkEnvironment,
  kind: "file" | "folder",
  sizeBytes: number,
): boolean {
  const native = getNative();
  return Boolean(
    nativeDecision(env, kind, sizeBytes).autoSave &&
      env.nativeStreaming &&
      native &&
      nativeStreamingAvailable(native),
  );
}

function exactBuffer(data: Uint8Array): ArrayBuffer {
  if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
    return data.buffer as ArrayBuffer;
  }
  return data.slice().buffer;
}

// --- OPFS file sink ---------------------------------------------------------

export class OpfsFileSink implements EntrySink {
  readonly kind = "opfs" as const;
  readonly resumable = true;
  private written = 0;

  private constructor(
    private readonly session: OpfsSession,
    private readonly meta: EntryMeta,
  ) {}

  static async create(rootName: string, meta: EntryMeta): Promise<OpfsFileSink> {
    const session = await OpfsSession.create("file", rootName, meta.size);
    try {
      await session.openEntry("main");
    } catch (err) {
      await session.abort().catch(() => {});
      throw err;
    }
    return new OpfsFileSink(session, meta);
  }

  async write(offset: number, data: Uint8Array): Promise<void> {
    if (offset !== this.written) throw new SinkError("offset_mismatch");
    const length = data.byteLength;
    await this.session.writeEntry("main", offset, exactBuffer(data));
    this.written += length;
  }

  async finalize(expectedSize: number): Promise<SinkArtifact> {
    try {
      await this.session.closeEntry("main", expectedSize);
      await this.session.finalize();
      const blob = await this.session.getBlob("main", this.meta.mimeType);
      return {
        blob,
        size: expectedSize,
        mimeType: this.meta.mimeType,
        release: () => releaseOpfsRoot(this.session.rootName),
      };
    } catch (err) {
      await this.session.abort().catch(() => {});
      throw err;
    }
  }

  async abort(): Promise<void> {
    await this.session.abort();
  }
}

// --- OPFS folder sink -------------------------------------------------------

interface FolderEntryState {
  meta: EntryMeta;
  opened: boolean;
  written: number;
  closed: boolean;
}

class OpfsFolderEntrySink implements EntrySink {
  readonly kind = "opfs" as const;
  readonly resumable = true;

  constructor(
    private readonly parent: OpfsFolderSink,
    private readonly state: FolderEntryState,
  ) {}

  private async ensureOpen(): Promise<void> {
    if (this.state.opened) return;
    await this.parent.session.openEntry(this.state.meta.id);
    this.state.opened = true;
  }

  async write(offset: number, data: Uint8Array): Promise<void> {
    if (offset !== this.state.written) throw new SinkError("offset_mismatch");
    await this.ensureOpen();
    const length = data.byteLength;
    await this.parent.session.writeEntry(this.state.meta.id, offset, exactBuffer(data));
    this.state.written += length;
  }

  async finalize(expectedSize: number): Promise<SinkArtifact> {
    await this.ensureOpen();
    try {
      await this.parent.session.closeEntry(this.state.meta.id, expectedSize);
      this.state.closed = true;
      const blob = await this.parent.session.getBlob(this.state.meta.id, this.state.meta.mimeType);
      return {
        blob,
        size: expectedSize,
        mimeType: this.state.meta.mimeType,
        opfs: { rootName: this.parent.session.rootName, entryKey: this.state.meta.id },
      };
    } catch (err) {
      throw new SinkError(reasonFromError(err), (err as Error).message);
    }
  }

  async abort(): Promise<void> {
    /* parent abort cleans the whole staging directory */
  }
}

export class OpfsFolderSink implements FolderSink {
  readonly kind = "opfs" as const;
  private readonly states = new Map<string, FolderEntryState>();
  private finalized = false;

  private constructor(readonly session: OpfsSession) {}

  static async create(rootName: string, declaredBytes: number): Promise<OpfsFolderSink> {
    const session = await OpfsSession.create("folder", rootName, declaredBytes);
    return new OpfsFolderSink(session);
  }

  entrySink(entry: EntryMeta): EntrySink {
    let state = this.states.get(entry.id);
    if (!state) {
      state = { meta: entry, opened: false, written: 0, closed: false };
      this.states.set(entry.id, state);
    }
    return new OpfsFolderEntrySink(this, state);
  }

  async finalize(): Promise<FolderSinkResult> {
    if (!this.finalized) {
      await this.session.finalize();
      this.finalized = true;
    }
    return { release: () => releaseOpfsRoot(this.session.rootName) };
  }

  async abort(): Promise<void> {
    if (this.finalized) {
      await releaseOpfsRoot(this.session.rootName);
      return;
    }
    await this.session.abort();
  }
}

// --- In-memory fallback (bounded, explicit limit) ---------------------------

export class MemoryFileSink implements EntrySink {
  readonly kind = "memory" as const;
  readonly resumable = true;
  private chunks: Uint8Array[] = [];
  private written = 0;

  constructor(private readonly meta: EntryMeta) {
    if (meta.size > TRANSFER_LIMITS.maxInMemoryBytes) throw new SinkError("sink_too_large");
  }

  async write(offset: number, data: Uint8Array): Promise<void> {
    if (offset !== this.written) throw new SinkError("offset_mismatch");
    if (this.written + data.byteLength > TRANSFER_LIMITS.maxInMemoryBytes) throw new SinkError("sink_too_large");
    this.chunks.push(data.slice());
    this.written += data.byteLength;
  }

  async finalize(expectedSize: number): Promise<SinkArtifact> {
    if (this.written !== expectedSize) throw new SinkError("size_mismatch");
    const blob = new Blob(this.chunks as unknown as BlobPart[], { type: this.meta.mimeType });
    this.chunks = [];
    return { blob, size: expectedSize, mimeType: this.meta.mimeType };
  }

  async abort(): Promise<void> {
    this.chunks = [];
  }
}

export class MemoryFolderSink implements FolderSink {
  readonly kind = "memory" as const;
  private totalWritten = 0;
  private states = new Map<string, { meta: EntryMeta; chunks: Uint8Array[]; written: number }>();

  constructor(private readonly declaredBytes: number) {
    if (declaredBytes > TRANSFER_LIMITS.maxInMemoryFolderBytes) throw new SinkError("sink_too_large");
  }

  entrySink(entry: EntryMeta): EntrySink {
    let state = this.states.get(entry.id);
    if (!state) {
      state = { meta: entry, chunks: [], written: 0 };
      this.states.set(entry.id, state);
    }
    const st = state;
    return {
      kind: "memory",
      resumable: true,
      write: async (offset, data) => {
        if (offset !== st.written) throw new SinkError("offset_mismatch");
        if (this.totalWritten + data.byteLength > TRANSFER_LIMITS.maxInMemoryFolderBytes) {
          throw new SinkError("sink_too_large");
        }
        st.chunks.push(data.slice());
        st.written += data.byteLength;
        this.totalWritten += data.byteLength;
      },
      finalize: async (expectedSize) => {
        if (st.written !== expectedSize) throw new SinkError("size_mismatch");
        const blob = new Blob(st.chunks as unknown as BlobPart[], { type: st.meta.mimeType });
        st.chunks = [];
        return { blob, size: expectedSize, mimeType: st.meta.mimeType };
      },
      abort: async () => {
        this.totalWritten -= st.written;
        st.chunks = [];
        st.written = 0;
      },
    };
  }

  async finalize(): Promise<FolderSinkResult> {
    return {};
  }

  async abort(): Promise<void> {
    this.states.clear();
  }
}

// --- Native (Electron) streaming sinks --------------------------------------

const NATIVE_FLUSH_BYTES = 1024 * 1024; // bounded IPC buffer

class ChunkAccumulator {
  private parts: Uint8Array[] = [];
  private size = 0;

  constructor(private readonly flush: (chunk: ArrayBuffer) => Promise<void>) {}

  async push(data: Uint8Array): Promise<void> {
    this.parts.push(data.slice());
    this.size += data.byteLength;
    if (this.size >= NATIVE_FLUSH_BYTES) await this.flushNow();
  }

  async flushNow(): Promise<void> {
    if (this.size === 0) return;
    const merged = new Uint8Array(this.size);
    let at = 0;
    for (const p of this.parts) {
      merged.set(p, at);
      at += p.byteLength;
    }
    this.parts = [];
    this.size = 0;
    await this.flush(merged.buffer);
  }
}

class NativeFileSink implements EntrySink {
  readonly kind = "native" as const;
  readonly resumable = true;
  private written = 0;
  private buffer: ChunkAccumulator;
  private finished = false;

  private constructor(
    private readonly native: OwlSendNative,
    private readonly handle: string,
    private readonly meta: EntryMeta,
    private readonly plannedName?: string,
    private readonly plannedSenderName?: string,
  ) {
    this.buffer = new ChunkAccumulator(async (chunk) => {
      await native.autoSaveStreamWrite!({ handle: this.handle, chunk });
    });
  }

  static async create(native: OwlSendNative, meta: EntryMeta): Promise<NativeFileSink> {
    const res = await native.autoSaveStreamBegin!({ name: meta.relativePath, size: meta.size });
    if (!res || res.declined || typeof res.handle !== "string") {
      throw new AutoSaveDecline(
        res?.reason || "autosave_disabled",
        res?.message || "Auto-save is not available.",
        res?.reason === "skipped_exists",
      );
    }
    return new NativeFileSink(native, res.handle, meta, res.name, res.senderName);
  }

  async write(offset: number, data: Uint8Array): Promise<void> {
    if (offset !== this.written) throw new SinkError("offset_mismatch");
    await this.buffer.push(data);
    this.written += data.byteLength;
  }

  async finalize(expectedSize: number): Promise<SinkArtifact> {
    try {
      await this.buffer.flushNow();
      const res = await this.native.autoSaveStreamEnd!({ handle: this.handle });
      this.finished = true;
      if (!res?.saved) {
        throw new SinkError(res?.reason || "autosave_disabled", res?.message);
      }
      const senderName = res.senderName ?? this.plannedSenderName ?? this.meta.relativePath;
      return {
        size: expectedSize,
        mimeType: this.meta.mimeType,
        savedPath: res.path,
        savedName: res.name ?? this.plannedName ?? basenameOfPath(res.path),
        senderName,
        autoSaveNote:
          res.reason && res.message ? { reason: res.reason, message: res.message } : undefined,
      };
    } catch (err) {
      await this.native.autoSaveStreamAbort!({ handle: this.handle }).catch(() => {});
      this.finished = true;
      throw err;
    }
  }

  async abort(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    await this.native.autoSaveStreamAbort!({ handle: this.handle }).catch(() => {});
  }
}

class NativeFolderEntrySink implements EntrySink {
  readonly kind = "native" as const;
  readonly resumable = true;
  private written = 0;
  private closed = false;
  private buffer: ChunkAccumulator;

  constructor(
    private readonly parent: NativeFolderSink,
    private readonly meta: EntryMeta,
  ) {
    this.buffer = new ChunkAccumulator(async (chunk) => {
      await parent.native.autoSaveFolderStreamWrite!({
        handle: parent.handle,
        relativePath: meta.relativePath,
        chunk,
      });
    });
  }

  async write(offset: number, data: Uint8Array): Promise<void> {
    if (offset !== this.written) throw new SinkError("offset_mismatch");
    await this.buffer.push(data);
    this.written += data.byteLength;
  }

  async finalize(expectedSize: number): Promise<SinkArtifact> {
    try {
      await this.buffer.flushNow();
      await this.parent.native.autoSaveFolderStreamFileEnd!({
        handle: this.parent.handle,
        relativePath: this.meta.relativePath,
        size: expectedSize,
      });
      this.closed = true;
      return { size: expectedSize, mimeType: this.meta.mimeType };
    } catch (err) {
      throw new SinkError(reasonFromError(err), (err as Error).message);
    }
  }

  async abort(): Promise<void> {
    this.closed = true;
  }
}

export class NativeFolderSink implements FolderSink {
  readonly kind = "native" as const;
  private constructor(
    readonly native: OwlSendNative,
    readonly handle: string,
    private readonly plannedName?: string,
    private readonly plannedSenderName?: string,
  ) {}

  static async create(
    native: OwlSendNative,
    folderName: string,
    totalBytes: number,
    dirs: string[],
  ): Promise<NativeFolderSink> {
    const res = await native.autoSaveFolderStreamBegin!({ folderName, totalBytes });
    if (!res || res.declined || typeof res.handle !== "string") {
      throw new AutoSaveDecline(
        res?.reason || "autosave_disabled",
        res?.message || "Auto-save is not available.",
        res?.reason === "skipped_exists",
      );
    }
    const sink = new NativeFolderSink(native, res.handle, res.name, res.senderName);
    try {
      for (const dir of dirs) {
        await native.autoSaveFolderStreamDir!({ handle: sink.handle, relativePath: dir });
      }
    } catch (err) {
      await sink.abort().catch(() => {});
      throw err;
    }
    return sink;
  }

  entrySink(entry: EntryMeta): EntrySink {
    return new NativeFolderEntrySink(this, entry);
  }

  async finalize(): Promise<FolderSinkResult> {
    const res = await this.native.autoSaveFolderStreamEnd!({ handle: this.handle });
    if (!res?.saved) throw new SinkError(res?.reason || "autosave_disabled", res?.message);
    return {
      savedPath: res.path,
      savedName: res.name ?? this.plannedName ?? basenameOfPath(res.path),
      senderName: res.senderName ?? this.plannedSenderName,
      autoSaveNote:
        res.reason && res.message ? { reason: res.reason, message: res.message } : undefined,
    };
  }

  async abort(): Promise<void> {
    await this.native.autoSaveFolderStreamAbort!({ handle: this.handle }).catch(() => {});
  }
}

// --- Selection --------------------------------------------------------------

export function memoryOnlyFallback(): boolean {
  return !isOpfsSupported();
}

async function createStagedFileSink(rootName: string, meta: EntryMeta): Promise<EntrySink> {
  if (isOpfsSupported()) return OpfsFileSink.create(rootName, meta);
  if (meta.size > TRANSFER_LIMITS.maxInMemoryBytes) throw new SinkError("sink_too_large");
  return new MemoryFileSink(meta);
}

async function createStagedFolderSink(
  rootName: string,
  totalBytes: number,
): Promise<FolderSink> {
  if (isOpfsSupported()) return OpfsFolderSink.create(rootName, totalBytes);
  if (totalBytes > TRANSFER_LIMITS.maxInMemoryFolderBytes) throw new SinkError("sink_too_large");
  return new MemoryFolderSink(totalBytes);
}

export async function createFileSink(
  env: SinkEnvironment,
  rootName: string,
  meta: EntryMeta,
): Promise<EntrySink> {
  const native = getNative();
  const decision = nativeDecision(env, "file", meta.size);
  if (
    decision.autoSave &&
    env.nativeStreaming &&
    native &&
    nativeStreamingAvailable(native)
  ) {
    try {
      return await NativeFileSink.create(native, meta);
    } catch (err) {
      if (!(err instanceof AutoSaveDecline)) throw err;
      const fallback = await createStagedFileSink(rootName, meta);
      fallback.autoSaveNote = {
        reason: err.reason,
        message: err.message || "Auto-save skipped.",
        skipped: err.skipped,
      };
      return fallback;
    }
  }
  const fallback = await createStagedFileSink(rootName, meta);
  if (decision.note) fallback.autoSaveNote = decision.note;
  return fallback;
}

export async function createFolderSink(
  env: SinkEnvironment,
  rootName: string,
  folderName: string,
  totalBytes: number,
  dirs: string[],
): Promise<FolderSink> {
  const native = getNative();
  const decision = nativeDecision(env, "folder", totalBytes);
  if (
    decision.autoSave &&
    env.nativeStreaming &&
    native &&
    nativeStreamingAvailable(native)
  ) {
    try {
      return await NativeFolderSink.create(native, folderName, totalBytes, dirs);
    } catch (err) {
      if (!(err instanceof AutoSaveDecline)) throw err;
      const fallback = await createStagedFolderSink(rootName, totalBytes);
      fallback.autoSaveNote = {
        reason: err.reason,
        message: err.message || "Auto-save skipped.",
        skipped: err.skipped,
      };
      return fallback;
    }
  }
  const fallback = await createStagedFolderSink(rootName, totalBytes);
  if (decision.note) fallback.autoSaveNote = decision.note;
  return fallback;
}

// Describe the active receive strategy for the UI (honest capability display).
export function receiveSinkInfo(): {
  kind: "opfs" | "memory";
  streaming: boolean;
  maxInMemoryBytes: number;
  label: string;
} {
  if (isOpfsSupported()) {
    return {
      kind: "opfs",
      streaming: true,
      maxInMemoryBytes: TRANSFER_LIMITS.maxInMemoryBytes,
      label: "Staged on disk (OPFS) — memory stays bounded for any file size",
    };
  }
  return {
    kind: "memory",
    streaming: false,
    maxInMemoryBytes: TRANSFER_LIMITS.maxInMemoryBytes,
    label: `This browser cannot stream to disk — files over ${Math.round(
      TRANSFER_LIMITS.maxInMemoryBytes / (1024 * 1024),
    )} MiB are refused`,
  };
}
