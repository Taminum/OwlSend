import { useCallback, useEffect, useRef, useState } from "react";
import { PeerConnection, type ConnectionType } from "../peer";
import { SpeedTracker } from "../speedTracker";
import {
  notifyTransferComplete,
  notifyTransferError,
  notifyTransferStart,
} from "../notifications";
import { reportTransferStatus } from "../desktopStatus";
import { formatBytes } from "../format";
import type { FolderEntry } from "../fileTransfer";
import { TransferError } from "../transfer/errors";
import { getNative, type AutoSaveConfig } from "../transfer/native";
import {
  transferReasonText as reasonText,
  type Transfer,
  type FolderTransfer,
  type CompletedTransfer,
} from "../transfers";

// Wraps a PeerConnection and the transfer-list state shared by the Send and
// Receive views. onComplete fires once per finished transfer (for history).
export function useTransferSession(onComplete?: (t: CompletedTransfer) => void) {
  const peerRef = useRef<PeerConnection | null>(null);
  const passphraseRef = useRef<string | null>(null);
  // Sends that have started but not finished — used to record failures on disconnect.
  const activeSends = useRef<Map<string, { name: string; size: number }>>(new Map());
  const activeFolder = useRef<{ folderId: string; folderName: string; totalFiles: number; totalBytes: number } | null>(null);
  const notifiedReceiveStartRef = useRef<Set<string>>(new Set());
  const statusSourceRef = useRef(`code-${Math.random().toString(36).slice(2)}`);
  // Release callbacks for received artifacts (OPFS staging / native temp dirs).
  const releasesRef = useRef<Set<() => Promise<void>>>(new Set());
  const autoSaveEnabledRef = useRef(false);
  const completeRef = useRef(onComplete);
  completeRef.current = onComplete;

  useEffect(() => {
    const native = getNative();
    if (!native?.isDesktop) return;
    const apply = (cfg: AutoSaveConfig | null | undefined) => {
      if (!cfg) return;
      autoSaveEnabledRef.current = Boolean(cfg.enabled);
      peerRef.current?.setAutoSaveConfig(autoSaveEnabledRef.current);
    };
    const refresh = () => {
      if (!native.autoSaveGet) return;
      void native.autoSaveGet().then(apply).catch(() => {});
    };
    refresh();
    window.addEventListener("owlsend-autosave", refresh);
    return () => window.removeEventListener("owlsend-autosave", refresh);
  }, []);

  const [connected, setConnected] = useState(false);
  const [connectionType, setConnectionType] = useState<ConnectionType>("unknown");
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [folders, setFolders] = useState<FolderTransfer[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);

  const activeTransfers = transfers.filter(
    (t) =>
      !t.failed &&
      !t.canceled &&
      !t.blob &&
      !t.savedPath &&
      (t.direction === "send" ? t.size === 0 || t.transferred < t.size : true),
  );
  const activeFolders = folders.filter((f) => !f.done && !f.failed && !f.canceled);
  const activeCount = activeTransfers.length + activeFolders.length;
  const totalBytes =
    activeTransfers.reduce((sum, t) => sum + t.size, 0) +
    activeFolders.reduce((sum, f) => sum + f.totalBytes, 0);
  const doneBytes =
    activeTransfers.reduce((sum, t) => sum + t.transferred, 0) +
    activeFolders.reduce((sum, f) => sum + f.bytesTransferred, 0);
  const percent = totalBytes > 0 ? Math.round((doneBytes / totalBytes) * 100) : 0;
  const receivingActive =
    activeTransfers.some((t) => t.direction === "receive") ||
    activeFolders.some((f) => f.direction === "receive");
  const statusLabel =
    activeCount === 0
      ? "No active transfers"
      : `${receivingActive ? "Receiving" : "Sending"} ${activeCount} ${
          activeCount === 1 ? "transfer" : "transfers"
        }${totalBytes > 0 ? ` · ${percent}%` : ""}`;

  useEffect(() => {
    const source = statusSourceRef.current;
    reportTransferStatus(
      source,
      activeCount > 0 ? { active: activeCount, label: statusLabel, percent } : null,
    );
  }, [activeCount, statusLabel, percent]);

  useEffect(
    () => () => {
      reportTransferStatus(statusSourceRef.current, null);
    },
    [],
  );

  // Per-transfer rolling-window speed trackers, for the live speed + ETA + sparkline.
  const trackerRef = useRef<Map<string, SpeedTracker>>(new Map());
  // Progress events arrive per 64 KiB chunk. Re-rendering the whole view on each
  // one makes a visible window frame-bound (~4 MiB/s on a headed browser), so
  // coalesce UI progress updates to ~15 Hz and always flush the final value.
  const lastProgressUiRef = useRef<Map<string, number>>(new Map());
  const shouldUpdateProgress = useCallback((id: string, done: boolean) => {
    const now = performance.now();
    const last = lastProgressUiRef.current.get(id) ?? 0;
    if (done || now - last >= 66) {
      lastProgressUiRef.current.set(id, now);
      return true;
    }
    return false;
  }, []);

  const releaseAll = useCallback(() => {
    const pending = [...releasesRef.current];
    releasesRef.current.clear();
    for (const release of pending) void release().catch(() => {});
  }, []);

  const upsert = useCallback((id: string, update: Partial<Transfer> & Pick<Transfer, "id">) => {
    // Sample the tracker outside the state updater (it mutates), then fold the
    // smoothed rate/ETA/history into the transfer.
    let rate: number | null = null;
    let history: number[] | undefined;
    if (typeof update.transferred === "number") {
      let tracker = trackerRef.current.get(id);
      if (!tracker) {
        tracker = new SpeedTracker();
        trackerRef.current.set(id, tracker);
      }
      rate = tracker.sample(update.transferred);
      history = tracker.history.slice();
    }

    setTransfers((prev) => {
      const existing = prev.find((t) => t.id === id);
      const merged: Transfer = existing
        ? { ...existing, ...update }
        : { direction: "send", name: "", size: 0, transferred: 0, ...update, id };

      if (typeof update.transferred === "number") {
        merged.speed = rate ?? undefined; // undefined while calibrating
        merged.rateHistory = history;
        merged.etaSeconds =
          rate != null && rate > 0 && merged.size > 0
            ? Math.max(0, (merged.size - merged.transferred) / rate)
            : undefined;
      }

      if (existing) return prev.map((t) => (t.id === id ? merged : t));
      return [...prev, merged];
    });
  }, []);

  const upsertFolder = useCallback(
    (folderId: string, update: Partial<FolderTransfer> & Pick<FolderTransfer, "folderId">) => {
      setFolders((prev) => {
        const existing = prev.find((f) => f.folderId === folderId);
        if (existing) return prev.map((f) => (f.folderId === folderId ? { ...f, ...update } : f));
        return [
          ...prev,
          {
            folderName: "",
            direction: "send",
            filesDone: 0,
            totalFiles: 0,
            bytesTransferred: 0,
            totalBytes: 0,
            done: false,
            ...update,
            folderId,
          },
        ];
      });
    },
    [],
  );

  const folderHistoryName = (name: string, count: number) => `${name}/ (${count} files)`;

  const markReceiveAborted = useCallback((ids: string[], canceled: boolean, reason: string) => {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    setTransfers((prev) =>
      prev.map((t) =>
        t.direction === "receive" && idSet.has(t.id)
          ? { ...t, failed: true, canceled, reason }
          : t,
      ),
    );
  }, []);

  const getPeer = useCallback((): PeerConnection => {
    if (!peerRef.current) {
      const peer = new PeerConnection();
      peer.setPassphrase(passphraseRef.current); // carry any passphrase set before the peer existed
      peer.setAutoSaveConfig(autoSaveEnabledRef.current);
      // Dev/e2e only: lets tests drive the protocol over the live channel.
      if (import.meta.env.DEV || import.meta.env.VITE_TEST_HOOKS === "1" || window.owlsend?.__tauriSpike) {
        (window as unknown as { __peer?: PeerConnection }).__peer = peer;
      }
      peer.onConnected = () => setConnected(true);
      peer.onConnectionType = (t) => setConnectionType(t);
      // On a same-session reconnect, drop the pre-disconnect rate samples so the
      // speedometer recalibrates instead of showing a stale number.
      peer.onReconnected = () => trackerRef.current.forEach((tr) => tr.reset());
      peer.onDisconnected = (reason) => {
        setConnected(false);
        setPaused(false);
        const text = reasonText(reason);
        // Any send still in flight failed — record it with the reason.
        for (const [id, meta] of activeSends.current) {
          upsert(id, { id, failed: true, canceled: false, reason: text });
          notifyTransferError("send", meta.name, text);
          completeRef.current?.({
            id,
            name: meta.name,
            size: meta.size,
            direction: "send",
            counterpartUserId: null,
            status: "failed",
            reason: text,
          });
        }
        activeSends.current.clear();
        const fm = activeFolder.current;
        if (fm) {
          activeFolder.current = null;
          upsertFolder(fm.folderId, { folderId: fm.folderId, failed: true, canceled: false, reason: text });
          notifyTransferError("send", fm.folderName, text);
          completeRef.current?.({
            id: fm.folderId,
            name: folderHistoryName(fm.folderName, fm.totalFiles),
            size: fm.totalBytes,
            direction: "send",
            counterpartUserId: null,
            status: "failed",
            reason: text,
          });
        }
      };
      peer.onError = (m) => {
        setError(m);
        notifyTransferError(undefined, undefined, m);
      };
      peer.onSendStart = ({ id, name, size }) => {
        activeSends.current.set(id, { name, size });
        upsert(id, { id, name, size, direction: "send", transferred: 0 });
        notifyTransferStart("send", name, formatBytes(size));
      };
      peer.onSendProgress = ({ id, sent, total }) => {
        if (shouldUpdateProgress(id, sent >= total)) upsert(id, { id, transferred: sent, size: total });
      };
      peer.onSendReceipt = (receipt) => {
        const { id, name, size, ok } = receipt;
        activeSends.current.delete(id);
        if (ok) {
          upsert(id, {
            id,
            name,
            size,
            direction: "send",
            transferred: size,
            verified: receipt.verified,
            legacy: receipt.legacy,
            failed: false,
            canceled: false,
            reason: undefined,
          });
          completeRef.current?.({
            id,
            name,
            size,
            direction: "send",
            counterpartUserId: null,
            status: "completed",
          });
          notifyTransferComplete(name, formatBytes(size), "send");
        } else {
          const reason = reasonText(receipt.reason, receipt.canceled);
          upsert(id, {
            id,
            name,
            size,
            direction: "send",
            failed: true,
            canceled: Boolean(receipt.canceled),
            reason,
          });
          completeRef.current?.({
            id,
            name,
            size,
            direction: "send",
            counterpartUserId: null,
            status: "failed",
            reason,
          });
          if (!receipt.canceled) notifyTransferError("send", name, reason);
        }
      };
      peer.onReceiveProgress = ({ id, received, total, name }) => {
        if (!notifiedReceiveStartRef.current.has(id)) {
          notifiedReceiveStartRef.current.add(id);
          notifyTransferStart("receive", name || undefined, formatBytes(total));
        }
        if (shouldUpdateProgress(id, received >= total)) {
          upsert(id, {
            id,
            transferred: received,
            size: total,
            direction: "receive",
            ...(name ? { name } : {}),
          });
        }
      };
      peer.onIncomingFile = (file) => {
        if (file.release) releasesRef.current.add(file.release);
        upsert(file.id, {
          id: file.id,
          name: file.name,
          size: file.size,
          direction: "receive",
          transferred: file.size,
          blob: file.blob,
          mimeType: file.mimeType,
          verified: file.verified,
          legacy: file.legacy,
          savedPath: file.savedPath,
          release: file.release,
          failed: false,
          canceled: false,
          reason: undefined,
        });
        completeRef.current?.({
          id: file.id,
          name: file.name,
          size: file.size,
          direction: "receive",
          counterpartUserId: null,
          status: "completed",
        });
        notifyTransferComplete(file.name, formatBytes(file.size), "receive");
      };
      peer.onFolderStart = (start, direction) => {
        upsertFolder(start.folderId, {
          folderId: start.folderId,
          folderName: start.folderName,
          direction,
          totalFiles: start.totalFiles,
          totalBytes: start.totalBytes,
          filesDone: 0,
          bytesTransferred: 0,
          done: false,
          entries: start.entries.map((e) => ({ relativePath: e.relativePath, size: e.size })),
        });
        if (direction === "send") {
          activeFolder.current = {
            folderId: start.folderId,
            folderName: start.folderName,
            totalFiles: start.totalFiles,
            totalBytes: start.totalBytes,
          };
        }
        notifyTransferStart(
          direction,
          start.folderName,
          `${start.totalFiles} ${start.totalFiles === 1 ? "file" : "files"}`,
        );
      };
      peer.onFolderProgress = (p) => {
        if (shouldUpdateProgress(p.folderId, p.filesDone >= p.totalFiles)) {
          upsertFolder(p.folderId, {
            folderId: p.folderId,
            filesDone: p.filesDone,
            bytesTransferred: p.bytesTransferred,
            totalFiles: p.totalFiles,
            totalBytes: p.totalBytes,
          });
        }
      };
      peer.onFolderReceipt = (receipt) => {
        const { folderId, folderName, ok } = receipt;
        const meta = activeFolder.current?.folderId === folderId ? activeFolder.current : null;
        if (meta) activeFolder.current = null;
        if (ok) {
          upsertFolder(folderId, {
            folderId,
            folderName,
            direction: "send",
            filesDone: receipt.filesDone,
            totalFiles: receipt.totalFiles,
            bytesTransferred: receipt.bytesTransferred,
            totalBytes: receipt.totalBytes,
            done: true,
            failed: false,
            canceled: false,
            reason: undefined,
            verified: receipt.verified,
            legacy: receipt.legacy,
          });
          completeRef.current?.({
            id: folderId,
            name: folderHistoryName(folderName, receipt.totalFiles),
            size: receipt.totalBytes,
            direction: "send",
            counterpartUserId: null,
            status: "completed",
          });
          notifyTransferComplete(
            folderName,
            `${receipt.totalFiles} ${receipt.totalFiles === 1 ? "file" : "files"}`,
            "send",
            receipt.totalFiles,
          );
        } else {
          const reason = reasonText(receipt.reason, receipt.canceled);
          upsertFolder(folderId, {
            folderId,
            folderName,
            direction: "send",
            filesDone: receipt.filesDone,
            totalFiles: receipt.totalFiles,
            bytesTransferred: receipt.bytesTransferred,
            totalBytes: receipt.totalBytes,
            failed: true,
            canceled: Boolean(receipt.canceled),
            reason,
          });
          completeRef.current?.({
            id: folderId,
            name: folderHistoryName(folderName, receipt.totalFiles),
            size: receipt.totalBytes,
            direction: "send",
            counterpartUserId: null,
            status: "failed",
            reason,
          });
          if (!receipt.canceled) notifyTransferError("send", folderName, reason);
        }
        setPaused(false);
      };
      peer.onIncomingFolder = (folder) => {
        if (folder.release) releasesRef.current.add(folder.release);
        upsertFolder(folder.folderId, {
          folderId: folder.folderId,
          folderName: folder.folderName,
          done: true,
          failed: false,
          canceled: false,
          reason: undefined,
          incoming: folder,
          verified: folder.verified,
          legacy: folder.legacy,
          savedPath: folder.savedPath,
        });
        const folderCount = folder.totalFiles ?? folder.files.length;
        notifyTransferComplete(
          `${folder.folderName}/`,
          `${folderCount} files`,
          "receive",
          folderCount,
        );
      };
      peer.onReceiveAborted = (info) => {
        const reason = reasonText(info.reason, info.canceled);
        if (!info.canceled) notifyTransferError("receive", undefined, reason);
        markReceiveAborted(info.entryIds, Boolean(info.canceled), reason);
        if (info.folderId) {
          upsertFolder(info.folderId, {
            folderId: info.folderId,
            failed: true,
            canceled: Boolean(info.canceled),
            reason,
          });
        }
      };
      peerRef.current = peer;
    }
    return peerRef.current;
  }, [upsert, upsertFolder, markReceiveAborted]);

  const createRoom = useCallback(
    async (burnAfterRead = false) => {
      setError(null);
      return getPeer().createRoom(burnAfterRead);
    },
    [getPeer],
  );

  const joinRoom = useCallback(
    async (code: string) => {
      setError(null);
      await getPeer().joinRoom(code);
    },
    [getPeer],
  );

  const sendFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      try {
        await getPeer().sendFiles(files);
      } catch (err) {
        if (err instanceof TransferError && err.canceled) return;
        setError((err as Error).message);
      }
    },
    [getPeer],
  );

  const sendFolder = useCallback(
    async (folderName: string, entries: FolderEntry[], dirs: string[] = []) => {
      try {
        await getPeer().sendFolder(folderName, entries, dirs);
      } catch (err) {
        if (err instanceof TransferError && err.canceled) return;
        setError((err as Error).message);
      }
    },
    [getPeer],
  );

  const cancelTransfer = useCallback(() => {
    const ok = peerRef.current?.cancelTransfer() ?? false;
    setPaused(false);
    return ok;
  }, []);

  const pauseTransfer = useCallback(() => {
    const ok = peerRef.current?.pauseTransfer() ?? false;
    if (ok) setPaused(true);
    return ok;
  }, []);

  const resumeTransfer = useCallback(() => {
    const ok = peerRef.current?.resumeTransfer() ?? false;
    if (ok) setPaused(false);
    return ok;
  }, []);

  // Drop finished rows and release their staged artifacts without closing the
  // peer connection (used by the Receive view's "Clear received" action).
  const clearTransfers = useCallback(() => {
    releaseAll();
    trackerRef.current.clear();
    setTransfers([]);
    setFolders([]);
    setError(null);
  }, [releaseAll]);

  const reset = useCallback(() => {
    peerRef.current?.close();
    peerRef.current = null;
    activeFolder.current = null;
    activeSends.current.clear();
    notifiedReceiveStartRef.current.clear();
    trackerRef.current.clear();
    releaseAll();
    setConnected(false);
    setPaused(false);
    setTransfers([]);
    setFolders([]);
    setError(null);
  }, [releaseAll]);

  useEffect(
    () => () => {
      peerRef.current?.close();
      releaseAll();
    },
    [releaseAll],
  );

  // Set the E2EE passphrase (never transmitted). Applies to the live peer and
  // is remembered for a peer created later.
  const setPassphrase = useCallback((passphrase: string | null) => {
    passphraseRef.current = passphrase || null;
    peerRef.current?.setPassphrase(passphraseRef.current);
  }, []);

  return {
    connected,
    connectionType,
    transfers,
    folders,
    error,
    setError,
    paused,
    createRoom,
    joinRoom,
    sendFiles,
    sendFolder,
    cancelTransfer,
    pauseTransfer,
    resumeTransfer,
    clearTransfers,
    reset,
    setPassphrase,
  };
}
