// Saved-name history sync: what the recipient reports after auto-save, the
// persisted retry queue, and how history rows render the saved name.
import test from "node:test";
import assert from "node:assert/strict";
import {
  PENDING_SAVED_NAMES_KEY,
  enqueuePendingSavedName,
  readPendingSavedNames,
  removePendingSavedName,
  savedNameUpdateFor,
  type PendingSavedName,
  type SavedNameStorage,
} from "../src/transfer/savedNameQueue.ts";
import { savedDisplayName, savedNameDiffers } from "../src/transfer/autoSavePolicy.ts";
import type { CompletedTransfer } from "../src/transfers.ts";

function memoryStorage(): SavedNameStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

function received(overrides: Partial<CompletedTransfer> = {}): CompletedTransfer {
  return {
    id: "transfer-0",
    transferId: "11111111-2222-4333-8444-555555555555",
    name: "restart-dup (1).txt",
    savedName: "restart-dup (1).txt",
    senderName: "restart-dup.txt",
    size: 18,
    direction: "receive",
    counterpartUserId: "alice",
    status: "completed",
    ...overrides,
  };
}

test("received rename reports the saved display name for the history row", () => {
  assert.deepEqual(savedNameUpdateFor(received()), {
    clientTransferId: "transfer-0",
    savedName: "restart-dup (1).txt",
  });
});

test("no update when the saved name matches the sender name or nothing was saved", () => {
  assert.equal(savedNameUpdateFor(received({ savedName: "restart-dup.txt", name: "restart-dup.txt" })), null);
  assert.equal(savedNameUpdateFor(received({ savedName: undefined })), null);
  assert.equal(savedNameUpdateFor(received({ transferId: undefined })), null);
  assert.equal(savedNameUpdateFor(received({ status: "failed" })), null);
  assert.equal(savedNameUpdateFor(received({ direction: "send" })), null);
});

test("batch files correlate per entry id, folders by their folder id", () => {
  assert.deepEqual(
    savedNameUpdateFor(
      received({
        id: "11111111-2222-4333-8444-555555555555-1",
        name: "second (1).txt",
        savedName: "second (1).txt",
        senderName: "second.txt",
      }),
    ),
    {
      clientTransferId: "11111111-2222-4333-8444-555555555555-1",
      savedName: "second (1).txt",
    },
  );
});

test("folder rename reports the same 'Name/ (N files)' display string as history", () => {
  const folder = received({
    id: "folder-transfer",
    name: "FolderRename (1)/ (2 files)",
    savedName: "FolderRename (1)",
    senderName: "FolderRename",
  });
  assert.deepEqual(savedNameUpdateFor(folder), {
    clientTransferId: "folder-transfer",
    savedName: "FolderRename (1)/ (2 files)",
  });
  assert.equal(
    savedNameUpdateFor(
      received({
        id: "folder-same",
        name: "FolderRename/ (2 files)",
        savedName: "FolderRename",
        senderName: "FolderRename",
      }),
    ),
    null,
  );
});

test("pending saved names persist, dedupe by transfer id and survive reloads", () => {
  const storage = memoryStorage();
  const entry: PendingSavedName = {
    userId: "bob",
    clientTransferId: "t-1",
    savedName: "restart-dup (1).txt",
  };
  enqueuePendingSavedName(storage, entry);
  enqueuePendingSavedName(storage, { ...entry, savedName: "restart-dup (2).txt" });
  enqueuePendingSavedName(storage, { userId: "bob", clientTransferId: "t-2", savedName: "Folder (1)/ (2 files)" });

  const stored = JSON.parse(storage.data.get(PENDING_SAVED_NAMES_KEY) ?? "[]");
  assert.equal(stored.length, 2);
  assert.deepEqual(readPendingSavedNames(storage), [
    { userId: "bob", clientTransferId: "t-1", savedName: "restart-dup (2).txt" },
    { userId: "bob", clientTransferId: "t-2", savedName: "Folder (1)/ (2 files)" },
  ]);

  removePendingSavedName(storage, "t-1");
  assert.deepEqual(readPendingSavedNames(storage), [
    { userId: "bob", clientTransferId: "t-2", savedName: "Folder (1)/ (2 files)" },
  ]);
  removePendingSavedName(storage, "t-2");
  assert.equal(storage.data.has(PENDING_SAVED_NAMES_KEY), false);
  assert.deepEqual(readPendingSavedNames(storage), []);
});

test("corrupt or malformed queue entries are ignored instead of crashing", () => {
  const storage = memoryStorage();
  storage.setItem(PENDING_SAVED_NAMES_KEY, "{not json");
  assert.deepEqual(readPendingSavedNames(storage), []);

  storage.setItem(
    PENDING_SAVED_NAMES_KEY,
    JSON.stringify([
      null,
      { userId: "", clientTransferId: "x", savedName: "a" },
      { userId: "bob", clientTransferId: "ok", savedName: "report (1).pdf" },
      { userId: "bob", clientTransferId: "too-long", savedName: "x".repeat(600) },
    ]),
  );
  assert.deepEqual(readPendingSavedNames(storage), [
    { userId: "bob", clientTransferId: "ok", savedName: "report (1).pdf" },
  ]);
  assert.deepEqual(readPendingSavedNames(null), []);
});

test("history display helpers show saved name and flag the original as sent-as", () => {
  assert.equal(savedDisplayName("restart-dup.txt", "restart-dup (1).txt"), "restart-dup (1).txt");
  assert.equal(savedNameDiffers("restart-dup.txt", "restart-dup (1).txt"), true);
  assert.equal(savedDisplayName("FolderRename/ (2 files)", "FolderRename (1)/ (2 files)"), "FolderRename (1)/ (2 files)");
  assert.equal(savedNameDiffers("FolderRename/ (2 files)", "FolderRename (1)/ (2 files)"), true);
  assert.equal(savedDisplayName("restart-dup.txt", undefined), "restart-dup.txt");
  assert.equal(savedNameDiffers("restart-dup.txt", null ?? undefined), false);
});
