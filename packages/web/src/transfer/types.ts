import type { TransferKind } from "@owlsend/shared";
import type { AutoSaveNote } from "./autoSavePolicy";

export type ProtocolMode = "pending" | "v2" | "legacy" | "incompatible";

export interface SendProgress {
  id: string;
  sent: number;
  total: number;
}

export interface SendStart {
  id: string;
  name: string;
  size: number;
}

export interface ReceiveProgress {
  id: string;
  received: number;
  total: number;
  name?: string;
}

export interface IncomingFile {
  id: string;
  // P2P transfer id shared with the sender (v2). Marks `id` (the manifest
  // entry id) as the row id both peers use to correlate history rows.
  transferId?: string;
  name: string;
  size: number;
  mimeType: string;
  blob?: Blob; // absent when a native auto-save sink wrote straight to disk
  sha256?: string;
  // v2: verified against the sender's SHA-256 and an explicit receipt was sent.
  // legacy: old peer, no sender digest/receipt available.
  verified?: boolean;
  legacy?: boolean;
  savedPath?: string;
  // Name actually written to disk (differs from the sender's `name` after a
  // conflict rename). `senderName` is the sanitized name the sender proposed.
  savedName?: string;
  senderName?: string;
  // Why auto-save did not happen (limit, skipped conflict, ...) when the bytes
  // fell back to staging and must be saved manually.
  autoSaveNote?: AutoSaveNote;
  release?: () => Promise<void>;
}

// --- Folder types ---
export interface FolderEntry {
  relativePath: string;
  file: File;
}

export interface FolderStart {
  folderId: string;
  folderName: string;
  totalFiles: number;
  totalBytes: number;
  entries: { id: string; relativePath: string; size: number }[];
  dirs?: string[];
}

export interface FolderProgress {
  folderId: string;
  filesDone: number;
  totalFiles: number;
  bytesTransferred: number;
  totalBytes: number;
}

export interface IncomingFolder {
  folderId: string;
  // P2P transfer id shared with the sender (v2); marks `folderId` as the shared
  // history row id the recipient can attach its saved name to.
  transferId?: string;
  folderName: string;
  files: { relativePath: string; blob: Blob; opfs?: { rootName: string; entryKey: string } }[];
  dirs?: string[];
  totalFiles?: number;
  totalBytes?: number;
  verified?: boolean;
  legacy?: boolean;
  savedPath?: string;
  savedName?: string;
  senderName?: string;
  autoSaveNote?: AutoSaveNote;
  release?: () => Promise<void>;
}

export interface SendReceipt {
  id: string;
  name: string;
  size: number;
  ok: boolean;
  verified: boolean;
  legacy: boolean;
  canceled?: boolean;
  reason?: string;
  sha256?: string;
}

export interface FolderReceipt {
  folderId: string;
  folderName: string;
  ok: boolean;
  verified: boolean;
  legacy: boolean;
  canceled?: boolean;
  reason?: string;
  filesDone: number;
  totalFiles: number;
  bytesTransferred: number;
  totalBytes: number;
}

export interface ReceiveAborted {
  transferId: string;
  kind: TransferKind;
  reason: string;
  canceled?: boolean;
  entryIds: string[];
  folderId?: string;
}

export interface SourceEntry {
  relativePath: string;
  size: number;
  mimeType: string;
  lastModified?: number;
  readSlice(offset: number, length: number): Promise<ArrayBuffer>;
}

export function fileSourceEntry(relativePath: string, file: File): SourceEntry {
  return {
    relativePath,
    size: file.size,
    mimeType: file.type || "application/octet-stream",
    lastModified: file.lastModified,
    readSlice: (offset, length) => file.slice(offset, offset + length).arrayBuffer(),
  };
}
