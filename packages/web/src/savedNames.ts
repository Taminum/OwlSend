// Keeps the recipient's saved name attached to the shared history row. The
// sender records the row right after the transfer receipt, so the recipient's
// update can arrive first (404); retry with backoff and keep a localStorage
// queue so an app restart before the sync still lands the saved name.

import { ApiError, api } from "./api";
import type { CompletedTransfer } from "./transfers";
import {
  enqueuePendingSavedName,
  readPendingSavedNames,
  removePendingSavedName,
  savedNameUpdateFor,
  type PendingSavedName,
  type SavedNameStorage,
} from "./transfer/savedNameQueue";

const MAX_ATTEMPTS = 8;
const RETRY_DELAYS_MS = [300, 600, 1200, 2000, 3000, 5000, 8000];

function browserStorage(): SavedNameStorage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const attempts = new Map<string, number>();
let syncedHandler: (() => void) | null = null;

export function setSavedNameSyncedHandler(handler: (() => void) | null): void {
  syncedHandler = handler;
}

type AttemptResult = "ok" | "not_found" | "drop" | "later";

function clearTimer(key: string): void {
  const timer = timers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    timers.delete(key);
  }
}

async function attempt(entry: PendingSavedName): Promise<AttemptResult> {
  try {
    await api.updateTransferSavedName(entry.clientTransferId, entry.savedName);
    clearTimer(entry.clientTransferId);
    removePendingSavedName(browserStorage(), entry.clientTransferId);
    attempts.delete(entry.clientTransferId);
    syncedHandler?.();
    return "ok";
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 404) return "not_found";
      if (err.status === 400 || err.status === 403) return "drop";
    }
    return "later";
  }
}

function schedule(entry: PendingSavedName, attemptNumber: number): void {
  const key = entry.clientTransferId;
  if (timers.has(key)) return;
  const delay = RETRY_DELAYS_MS[Math.min(attemptNumber - 1, RETRY_DELAYS_MS.length - 1)];
  const timer = setTimeout(() => {
    timers.delete(key);
    void runAttempt(entry);
  }, delay);
  timers.set(key, timer);
}

async function runAttempt(entry: PendingSavedName): Promise<void> {
  const result = await attempt(entry);
  if (result === "ok") return;
  if (result === "drop") {
    clearTimer(entry.clientTransferId);
    removePendingSavedName(browserStorage(), entry.clientTransferId);
    attempts.delete(entry.clientTransferId);
    return;
  }
  const count = (attempts.get(entry.clientTransferId) ?? 0) + 1;
  attempts.set(entry.clientTransferId, count);
  if (result === "not_found" && count >= MAX_ATTEMPTS) {
    // No matching row ever appeared (e.g. the sender was signed out).
    clearTimer(entry.clientTransferId);
    removePendingSavedName(browserStorage(), entry.clientTransferId);
    attempts.delete(entry.clientTransferId);
    return;
  }
  if (count < MAX_ATTEMPTS) schedule(entry, count);
  // Otherwise keep the pending entry for the next launch/login flush.
}

// Called when a received transfer completes. Queues the saved name locally
// first so a restart cannot lose it, then tries to sync immediately.
export async function recordSavedName(
  t: CompletedTransfer,
  userId: string | null | undefined,
): Promise<void> {
  const update = savedNameUpdateFor(t);
  if (!update || !userId) return;
  const entry: PendingSavedName = { userId, ...update };
  enqueuePendingSavedName(browserStorage(), entry);
  await runAttempt(entry);
}

// Tries every pending saved name for this user once (no delay). HistoryPanel
// awaits this before loading so a restart shows the saved name immediately.
export async function flushPendingSavedNames(userId: string | null | undefined): Promise<void> {
  if (!userId) return;
  const entries = readPendingSavedNames(browserStorage()).filter((e) => e.userId === userId);
  await Promise.all(entries.map((e) => runAttempt(e)));
}
