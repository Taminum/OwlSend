// Saving received artifacts without loading them into memory:
//  - single files: disk-backed blob download (object URL created on click and
//    revoked shortly after) or File System Access save picker when available;
//  - folders: real tree via FSA directory picker (or desktop streaming IPC),
//    streaming each OPFS-backed file to disk;
//  - ZIP: streamed through fflate into an OPFS staging file (or bounded memory
//    only when OPFS is unavailable), then downloaded as a disk-backed blob.
import { Zip, ZipPassThrough } from "fflate";
import { TRANSFER_LIMITS } from "@owlsend/shared";
import { safeRelativeParts, sanitizeFileName } from "@owlsend/shared";
import { OpfsSession, isOpfsSupported, releaseOpfsRoot } from "../opfs/opfsWriter";
import type { IncomingFolder } from "./types";
import { getNative, isDesktop, nativeStreamingAvailable } from "./native";
import { SinkError } from "./sinks";

const SAVE_CHUNK = 1024 * 1024;
const ZIP_QUEUE_LOW = 1024 * 1024;

export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function streamBlobToChunks(
  blob: Blob,
  onChunk: (chunk: Uint8Array) => Promise<void>,
  chunkSize = SAVE_CHUNK,
): Promise<void> {
  for (let offset = 0; offset < blob.size; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, blob.size);
    const buf = await blob.slice(offset, end).arrayBuffer();
    await onChunk(new Uint8Array(buf));
  }
}

async function writeBlobToWritable(blob: Blob, writable: FileSystemWritableFileStream): Promise<void> {
  try {
    for (let offset = 0; offset < blob.size; offset += SAVE_CHUNK) {
      const end = Math.min(offset + SAVE_CHUNK, blob.size);
      const buf = await blob.slice(offset, end).arrayBuffer();
      await writable.write(new Uint8Array(buf));
    }
    await writable.close();
  } catch (err) {
    try {
      await writable.abort();
    } catch {
      /* already closed */
    }
    throw err;
  }
}

export function canSaveFolder(): boolean {
  return isDesktop() || (typeof window !== "undefined" && "showDirectoryPicker" in window);
}

export function canPickSaveFile(): boolean {
  const native = getNative();
  if (isDesktop() && native?.streamSave) return true;
  return typeof window !== "undefined" && "showSaveFilePicker" in (window as unknown as Record<string, unknown>);
}

export async function saveFileToDisk(blob: Blob, name: string): Promise<"saved" | "downloaded" | "cancelled"> {
  const native = getNative();
  if (isDesktop() && native?.streamSave) {
    const res = await native.streamSave.begin(sanitizeFileName(name, "file"));
    if (!res) return "cancelled";
    try {
      await streamBlobToChunks(blob, async (chunk) => {
        await native.streamSave!.write(res.handle, chunk);
      });
      const done = await native.streamSave.finish(res.handle);
      if (done?.saved === false) throw new SinkError("write_failed");
      return "saved";
    } catch (err) {
      await native.streamSave.abort(res.handle).catch(() => {});
      throw err;
    }
  }
  const picker = (window as unknown as { showSaveFilePicker?: (opts: unknown) => Promise<FileSystemFileHandle> })
    .showSaveFilePicker;
  if (picker) {
    try {
      const handle = await picker({ suggestedName: sanitizeFileName(name, "file") });
      const writable = await handle.createWritable();
      await writeBlobToWritable(blob, writable);
      return "saved";
    } catch (err) {
      if ((err as DOMException)?.name === "AbortError") return "cancelled";
      throw err;
    }
  }
  downloadBlob(blob, name);
  return "downloaded";
}

// Write a real folder tree to a directory the user picks. Uses the desktop
// streaming IPC when available, else Chromium's File System Access API.
// Requires a user gesture (call from a click handler).
export async function saveFolderToDisk(folder: IncomingFolder): Promise<boolean> {
  const dirs = folder.dirs ?? [];
  if (isDesktop()) {
    const native = getNative();
    if (!native?.pickSaveDir) throw new SinkError("save_folder_unsupported");
    const destRoot = await native.pickSaveDir();
    if (!destRoot) return false;
    if (nativeStreamingAvailable(native)) {
      for (const dir of dirs) {
        const parts = safeRelativeParts(dir);
        if (!parts) continue;
        await native.writeFolderDir!({ relativePath: parts.join("/") });
      }
      for (const f of folder.files) {
        const parts = safeRelativeParts(f.relativePath);
        if (!parts) continue;
        const relativePath = parts.join("/");
        const begin = await native.writeFolderFileStreamBegin!({ relativePath, size: f.blob.size });
        if (begin?.declined) continue;
        const handle = begin.handle;
        try {
          await streamBlobToChunks(f.blob, async (chunk) => {
            await native.writeFolderFileStreamChunk!({ handle, chunk: chunk.slice().buffer });
          });
          await native.writeFolderFileStreamEnd!({ handle });
        } catch (err) {
          await native.writeFolderFileStreamAbort!({ handle }).catch(() => {});
          throw err;
        }
      }
      return true;
    }
    // Older desktop shell: whole-bytes IPC only, bounded to the small-file cap.
    for (const f of folder.files) {
      const parts = safeRelativeParts(f.relativePath);
      if (!parts) continue;
      if (f.blob.size > TRANSFER_LIMITS.maxInMemoryBytes) throw new SinkError("desktop_outdated");
      const bytes = new Uint8Array(await f.blob.arrayBuffer());
      await native.writeFolderFile({ relativePath: parts.join("/"), bytes });
    }
    return true;
  }
  const picker = (window as unknown as { showDirectoryPicker?: (opts?: unknown) => Promise<FileSystemDirectoryHandle> })
    .showDirectoryPicker;
  if (!picker) throw new SinkError("save_folder_unsupported");
  let root: FileSystemDirectoryHandle;
  try {
    root = await picker({ mode: "readwrite" });
  } catch (err) {
    if ((err as DOMException)?.name === "AbortError") return false;
    throw err;
  }
  const ensureDir = async (parts: string[]): Promise<FileSystemDirectoryHandle> => {
    let dir = root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    return dir;
  };
  for (const dirPath of dirs) {
    const parts = safeRelativeParts(dirPath);
    if (parts && parts.length) await ensureDir(parts);
  }
  for (const f of folder.files) {
    const parts = safeRelativeParts(f.relativePath);
    if (!parts) continue;
    const fileName = parts.pop()!;
    const dir = await ensureDir(parts);
    const handle = await dir.getFileHandle(fileName, { create: true });
    const writable = await handle.createWritable();
    await writeBlobToWritable(f.blob, writable);
  }
  return true;
}

// --- Streaming ZIP ----------------------------------------------------------

class ZipOutput {
  private queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private waiters: (() => void)[] = [];
  private ended = false;
  private error: Error | null = null;
  private pumpPromise: Promise<void>;

  constructor(private readonly write: (chunk: Uint8Array) => Promise<void>) {
    this.pumpPromise = this.pump();
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.queue.push(chunk);
    this.queuedBytes += chunk.byteLength;
    this.wake();
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  fail(err: Error): void {
    this.error = err;
    this.ended = true;
    this.wake();
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  private async pump(): Promise<void> {
    while (true) {
      if (this.error) throw this.error;
      const chunk = this.queue.shift();
      if (chunk) {
        this.queuedBytes -= chunk.byteLength;
        if (this.queuedBytes <= ZIP_QUEUE_LOW) this.wake();
        await this.write(chunk);
        continue;
      }
      if (this.ended) break;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (this.error) throw this.error;
  }

  async waitDrained(): Promise<void> {
    while (this.queuedBytes > ZIP_QUEUE_LOW) {
      if (this.error) throw this.error;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  async finish(): Promise<void> {
    this.end();
    await this.pumpPromise;
  }
}

async function streamZip(
  files: { relativePath: string; blob: Blob }[],
  dirs: string[],
  write: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  const out = new ZipOutput(write);
  let zipFailed: Error | null = null;
  const zip = new Zip((err, dat, final) => {
    if (err) {
      zipFailed = err;
      out.fail(err);
      return;
    }
    if (dat && dat.length) out.push(dat);
    if (final) out.end();
  });

  try {
    for (const dir of dirs) {
      const parts = safeRelativeParts(dir);
      if (!parts || parts.length === 0) continue;
      const pass = new ZipPassThrough(`${parts.join("/")}/`);
      zip.add(pass);
      pass.push(new Uint8Array(0), true);
    }
    for (const f of files) {
      const parts = safeRelativeParts(f.relativePath);
      if (!parts) continue;
      const pass = new ZipPassThrough(parts.join("/"));
      zip.add(pass);
      if (f.blob.size === 0) {
        pass.push(new Uint8Array(0), true);
        continue;
      }
      for (let offset = 0; offset < f.blob.size; offset += SAVE_CHUNK) {
        const end = Math.min(offset + SAVE_CHUNK, f.blob.size);
        const buf = await f.blob.slice(offset, end).arrayBuffer();
        const isLast = end >= f.blob.size;
        pass.push(new Uint8Array(buf), isLast);
        await out.waitDrained();
        if (zipFailed) throw zipFailed;
      }
    }
    zip.end();
    await out.finish();
  } catch (err) {
    out.fail(err as Error);
    await out.finish().catch(() => {});
    throw err;
  }
}

// Stream the folder into a disk-backed ZIP and trigger a download. Never
// assembles the archive in RAM when OPFS is available (all modern browsers);
// without OPFS it is capped to the explicit small-folder memory limit.
export async function downloadFolderAsZip(folder: IncomingFolder): Promise<void> {
  const files = folder.files;
  const dirs = folder.dirs ?? [];
  const zipName = `${sanitizeFileName(folder.folderName || "folder", "folder")}.zip`;
  const totalBytes = files.reduce((sum, f) => sum + f.blob.size, 0);
  const declared = totalBytes + 1024 * (files.length + dirs.length + 4) + 65536;

  if (isOpfsSupported()) {
    const rootName = `z-${crypto.randomUUID()}`;
    const session = await OpfsSession.create("file", rootName, declared);
    let offset = 0;
    try {
      await session.openEntry("main");
      const roots = new Set(files.map((f) => f.opfs?.rootName).filter((r): r is string => !!r));
      if (files.length > 0 && files.every((f) => f.opfs) && roots.size === 1) {
        const sourceRoot = [...roots][0]!;
        const specs = files
          .map((f) => ({
            relativePath: safeRelativeParts(f.relativePath)?.join("/") ?? "",
            entryKey: f.opfs!.entryKey,
            size: f.blob.size,
          }))
          .filter((f) => f.relativePath);
        const safeDirs = dirs.map((d) => safeRelativeParts(d)?.join("/") ?? "").filter(Boolean);
        offset = await session.zipFromOpfs(sourceRoot, specs, safeDirs);
      } else {
        await streamZip(files, dirs, async (chunk) => {
          const copy = chunk.slice();
          await session.writeEntry("main", offset, copy.buffer);
          offset += chunk.byteLength;
        });
      }
      await session.closeEntry("main", offset);
      await session.finalize();
      const blob = await session.getBlob("main", "application/zip");
      downloadBlob(blob, zipName);
      // Give the browser time to finish reading the blob before sweeping it.
      setTimeout(() => void releaseOpfsRoot(rootName), 60_000);
    } catch (err) {
      await session.abort().catch(() => {});
      throw err;
    }
    return;
  }

  if (totalBytes > TRANSFER_LIMITS.maxInMemoryFolderBytes) {
    throw new SinkError("sink_too_large", "This browser cannot stream ZIP creation to disk; folder is too large.");
  }
  const chunks: Uint8Array[] = [];
  await streamZip(files, dirs, async (chunk) => {
    chunks.push(chunk.slice());
  });
  const blob = new Blob(chunks as unknown as BlobPart[], { type: "application/zip" });
  downloadBlob(blob, zipName);
}

export function incomingFileDownload(blob: Blob, name: string): void {
  downloadBlob(blob, name);
}
