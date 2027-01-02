import type { IncomingFolder } from "./fileTransfer";
import type { AutoSaveNote } from "./transfer/autoSavePolicy";
import { humanReason } from "./transfer/errors";

export interface Transfer {
  id: string;
  name: string;
  size: number;
  direction: "send" | "receive";
  transferred: number;
  blob?: Blob; // received file bytes; object URLs are minted on demand and revoked
  mimeType?: string; // set on received files, for preview
  savedPath?: string; // set when the desktop shell auto-saved it to disk
  savedName?: string; // actual name on disk after conflict resolution (rename)
  senderName?: string; // name proposed by the sender
  autoSaveNote?: AutoSaveNote; // why auto-save was skipped (limit, conflict, ...)
  speed?: number; // live transfer speed in bytes/sec (smoothed); null while calibrating
  etaSeconds?: number; // estimated seconds remaining
  rateHistory?: number[]; // recent rate samples, for the speedometer sparkline
  // v2 receipts: verified means the receiver matched the sender's SHA-256 and
  // acknowledged it. legacy means an older peer without digests/receipts.
  verified?: boolean;
  legacy?: boolean;
  failed?: boolean;
  canceled?: boolean;
  reason?: string;
  release?: () => Promise<void>; // drop the underlying staged artifact
}

// A folder transfer shows as a single collapsed row (X of Y files) rather than
// one progress bar per file.
export interface FolderTransfer {
  folderId: string;
  folderName: string;
  direction: "send" | "receive";
  filesDone: number;
  totalFiles: number;
  bytesTransferred: number;
  totalBytes: number;
  done: boolean;
  failed?: boolean;
  canceled?: boolean;
  reason?: string;
  verified?: boolean;
  legacy?: boolean;
  incoming?: IncomingFolder; // received folder, for save/zip
  savedPath?: string; // set when the desktop shell auto-saved it to disk
  savedName?: string;
  senderName?: string;
  autoSaveNote?: AutoSaveNote;
  // The manifest in send order, for the folder tree view. Files stream
  // sequentially in this order, so index < filesDone == that file is done.
  entries?: { relativePath: string; size: number }[];
}

// Emitted once when a transfer reaches a terminal state (completed OR failed),
// so a signed-in shell can record it to history.
export interface CompletedTransfer {
  id: string;
  // P2P transfer id shared by both peers (v2), set on received transfers. Its
  // presence marks `id` (the shared manifest entry / folder id) as the row id
  // the recipient can use to attach its saved name to the sender's history row.
  transferId?: string;
  name: string;
  savedName?: string;
  // Original sender-side name for received transfers; tells whether the saved
  // name actually differs after conflict resolution.
  senderName?: string;
  size: number;
  direction: "send" | "receive";
  counterpartUserId: string | null;
  // True when the sender is the owner's own paired device (no contact row).
  selfSend?: boolean;
  status: "completed" | "failed";
  reason?: string; // human-readable, set when status is "failed"
}

// Maps a low-level disconnect code to a human-readable failure reason.
export function failureReasonText(reason?: string): string {
  switch (reason) {
    case "peer_left":
      return "The other device disconnected";
    case "connection_failed":
      return "The connection failed";
    case "connection_closed":
    case "channel_closed":
      return "The connection closed before finishing";
    default:
      return "Interrupted before finishing";
  }
}

// Human-readable reason for a failed/canceled transfer, from v2 or legacy codes.
export function transferReasonText(reason?: string, canceled?: boolean): string {
  if (canceled) return "Canceled";
  if (!reason) return "Interrupted before finishing";
  if (reason === "connection_failed" || reason === "connection_closed" || reason === "channel_closed") {
    return failureReasonText(reason);
  }
  return humanReason(reason);
}
