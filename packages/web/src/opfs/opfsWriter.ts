// Main-thread wrapper around the OPFS worker session. Used as the bounded-memory
// staging sink for ALL browsers (Chromium included), for single files, batches
// and whole folder trees. Bytes are written on disk in a worker and never
// accumulated in JS memory; the finished artifact is a disk-backed Blob/File
// that streams on download/preview/save.
import type { ToOpfsWorker, FromOpfsWorker, ZipSourceFile } from "./opfsMessages";
import { markInProgress, markCompleted, markAborted, removeRecord, touch } from "./transferStore";

const HEARTBEAT_MS = 5_000;

// Available only where OPFS + workers exist. createSyncAccessHandle itself is
// worker-only and can't be probed from here, but every engine that ships
// navigator.storage.getDirectory also ships it in workers.
export function isOpfsSupported(): boolean {
  return (
    typeof Worker !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!navigator.storage &&
    typeof navigator.storage.getDirectory === "function"
  );
}

export class NotEnoughSpaceError extends Error {
  constructor(needed: number, available: number) {
    super(`not enough local storage space (need ${needed} bytes, ~${available} free)`);
    this.name = "NotEnoughSpaceError";
  }
}

// Reject up front if the incoming transfer can't fit, rather than starting and
// failing partway through. Returns the estimated free bytes when known.
export async function checkStorageSpace(declaredBytes: number): Promise<{ free: number | null }> {
  if (typeof navigator === "undefined" || !navigator.storage) return { free: null };
  await navigator.storage.persist?.().catch(() => {});
  try {
    const { quota, usage } = await navigator.storage.estimate();
    if (typeof quota === "number" && typeof usage === "number") {
      const free = quota - usage;
      if (free < declaredBytes) throw new NotEnoughSpaceError(declaredBytes, free);
      return { free };
    }
  } catch (err) {
    if (err instanceof NotEnoughSpaceError) throw err;
  }
  return { free: null };
}

export type OpfsSessionKind = "file" | "folder";

export class OpfsSession {
  private worker: Worker;
  private nextReqId = 1;
  private pending = new Map<number, { resolve: (v: { size?: number }) => void; reject: (e: Error) => void }>();
  private readyResolve: (() => void) | null = null;
  private readyReject: ((e: Error) => void) | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private done = false;

  private constructor(
    readonly rootName: string,
    readonly kind: OpfsSessionKind,
  ) {
    this.worker = new Worker(new URL("./opfsSessionWorker.ts", import.meta.url), { type: "module" });
    this.worker.onmessage = (event: MessageEvent<FromOpfsWorker>) => this.onMessage(event.data);
    this.worker.onerror = (e) => this.failAll(new Error(e.message || "opfs worker error"));
  }

  static async create(kind: OpfsSessionKind, rootName: string, declaredBytes: number): Promise<OpfsSession> {
    await checkStorageSpace(declaredBytes);
    const session = new OpfsSession(rootName, kind);
    await session.init();
    await markInProgress(rootName);
    session.heartbeat = setInterval(() => void touch(rootName).catch(() => {}), HEARTBEAT_MS);
    return session;
  }

  private init(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      this.postMessage({ type: "init", rootName: this.rootName, kind: this.kind });
    });
  }

  openEntry(key: string): Promise<void> {
    return this.request((reqId) => ({ type: "open", reqId, key })).then(() => undefined);
  }

  // `data` is transferred to the worker; the caller must not reuse it.
  writeEntry(key: string, at: number, data: ArrayBuffer): Promise<void> {
    return this.request((reqId) => ({ type: "write", reqId, key, at, data }), [data]).then(() => undefined);
  }

  // Stream a ZIP of OPFS-staged entries directly in the worker: source files
  // are read with a reused buffer through a sync access handle and written to
  // the open "main" handle, so no chunk buffers cross isolates or pile up.
  async zipFromOpfs(sourceRoot: string, files: ZipSourceFile[], dirs: string[]): Promise<number> {
    const { size } = await this.request((reqId) => ({ type: "zip", reqId, sourceRoot, files, dirs }));
    return size ?? 0;
  }

  async closeEntry(key: string, expectedSize: number): Promise<number> {
    const { size } = await this.request((reqId) => ({ type: "close", reqId, key, expectedSize }));
    return size ?? 0;
  }

  async finalize(): Promise<void> {
    await this.request((reqId) => ({ type: "finalize", reqId }));
    this.stopHeartbeat();
    this.done = true;
    await markCompleted(this.rootName).catch(() => {});
    this.worker.terminate();
  }

  // Disk-backed Blob for a finalized entry. For kind "file" pass key "main";
  // for kind "folder" pass the manifest entry id.
  async getBlob(entryKey: string, mimeType: string): Promise<Blob> {
    const root = await navigator.storage.getDirectory();
    const fh =
      this.kind === "folder"
        ? await (await root.getDirectoryHandle(this.rootName)).getFileHandle(entryKey)
        : await root.getFileHandle(this.rootName);
    const file = await fh.getFile();
    return file.type === mimeType ? file : new Blob([file], { type: mimeType });
  }

  async abort(): Promise<void> {
    this.stopHeartbeat();
    try {
      if (!this.done) await this.request((reqId) => ({ type: "abort", reqId }));
    } catch {
      /* best effort */
    }
    this.done = true;
    await markAborted(this.rootName).catch(() => {});
    await removeRecord(this.rootName).catch(() => {});
    this.worker.terminate();
  }

  close(): void {
    this.stopHeartbeat();
    this.worker.terminate();
  }

  // --- internals ---

  private request(
    build: (reqId: number) => ToOpfsWorker,
    transfer: Transferable[] = [],
  ): Promise<{ size?: number }> {
    if (this.done) return Promise.reject(new Error("opfs session closed"));
    const reqId = this.nextReqId++;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      this.postMessage(build(reqId), transfer);
    });
  }

  private postMessage(msg: ToOpfsWorker, transfer: Transferable[] = []): void {
    this.worker.postMessage(msg, transfer);
  }

  private onMessage(msg: FromOpfsWorker): void {
    if (msg.type === "ready") {
      this.readyResolve?.();
      this.readyResolve = this.readyReject = null;
      return;
    }
    if (msg.type === "ok") {
      this.pending.get(msg.reqId)?.resolve({ size: msg.size });
      this.pending.delete(msg.reqId);
      return;
    }
    const err = msg.quota ? new NotEnoughSpaceError(0, 0) : new Error(msg.error);
    if (msg.reqId != null) {
      this.pending.get(msg.reqId)?.reject(err);
      this.pending.delete(msg.reqId);
    } else {
      this.failAll(err);
    }
  }

  private failAll(err: Error): void {
    this.readyReject?.(err);
    this.readyResolve = this.readyReject = null;
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }
}

// Remove a completed/aborted staging root from OPFS (file or directory tree).
export async function releaseOpfsRoot(rootName: string): Promise<void> {
  if (!isOpfsSupported()) return;
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(rootName, { recursive: true });
  } catch {
    /* already gone */
  }
  await removeRecord(rootName).catch(() => {});
}
