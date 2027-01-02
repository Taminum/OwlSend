// Local queue of received-transfer saved names waiting for the sender's
// history row to exist on the server. The sender records the row right after
// the transfer receipt, so the recipient's update can race it; persisting the
// queue in localStorage lets a restart before the sync still land the name.

import type { CompletedTransfer } from "../transfers";

export const PENDING_SAVED_NAMES_KEY = "owlsend.pendingSavedNames.v1";
const MAX_ENTRIES = 200;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 500;

export interface PendingSavedName {
  userId: string;
  clientTransferId: string;
  savedName: string;
}

export interface SavedNameStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

// For a completed received transfer that was auto-saved under a concrete name,
// returns the update the recipient posts to attach that name to the history
// row the sender recorded. The row id is the shared P2P entry/folder id (`id`):
// the sender records it as clientTransferId on its POST /transfers row. `name`
// is already the display name: the saved file name, or "Folder/ (N files)" for
// folders. Returns null when nothing was renamed, when the transfer wasn't
// auto-saved to disk, or when there is no shared v2 id (legacy peers / code
// rooms).
export function savedNameUpdateFor(
  t: CompletedTransfer,
): { clientTransferId: string; savedName: string } | null {
  if (t.direction !== "receive" || t.status !== "completed") return null;
  if (!t.transferId || !t.savedName) return null;
  if (t.senderName && t.savedName === t.senderName) return null;
  const savedName = (t.name || "").trim();
  if (!savedName) return null;
  return { clientTransferId: t.id, savedName };
}

function validEntry(raw: unknown): PendingSavedName | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const userId = typeof r.userId === "string" ? r.userId.trim() : "";
  const clientTransferId = typeof r.clientTransferId === "string" ? r.clientTransferId.trim() : "";
  const savedName = typeof r.savedName === "string" ? r.savedName.trim() : "";
  if (!userId || userId.length > MAX_ID_LENGTH) return null;
  if (!clientTransferId || clientTransferId.length > MAX_ID_LENGTH) return null;
  if (!savedName || savedName.length > MAX_NAME_LENGTH) return null;
  return { userId, clientTransferId, savedName };
}

export function readPendingSavedNames(
  storage: SavedNameStorage | null | undefined,
): PendingSavedName[] {
  if (!storage) return [];
  let parsed: unknown;
  try {
    const raw = storage.getItem(PENDING_SAVED_NAMES_KEY);
    if (!raw) return [];
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: PendingSavedName[] = [];
  for (const item of parsed) {
    const entry = validEntry(item);
    if (!entry) continue;
    if (out.some((e) => e.clientTransferId === entry.clientTransferId)) continue;
    out.push(entry);
  }
  return out.slice(-MAX_ENTRIES);
}

function write(storage: SavedNameStorage, entries: PendingSavedName[]): void {
  try {
    if (entries.length === 0) storage.removeItem(PENDING_SAVED_NAMES_KEY);
    else storage.setItem(PENDING_SAVED_NAMES_KEY, JSON.stringify(entries.slice(-MAX_ENTRIES)));
  } catch {
    /* quota or private mode — best effort */
  }
}

export function enqueuePendingSavedName(
  storage: SavedNameStorage | null | undefined,
  entry: PendingSavedName,
): PendingSavedName[] {
  const clean = validEntry(entry);
  if (!storage || !clean) return readPendingSavedNames(storage);
  const next = readPendingSavedNames(storage).filter(
    (e) => e.clientTransferId !== clean.clientTransferId,
  );
  next.push(clean);
  write(storage, next);
  return next;
}

export function removePendingSavedName(
  storage: SavedNameStorage | null | undefined,
  clientTransferId: string,
): PendingSavedName[] {
  if (!storage) return [];
  const next = readPendingSavedNames(storage).filter((e) => e.clientTransferId !== clientTransferId);
  write(storage, next);
  return next;
}
