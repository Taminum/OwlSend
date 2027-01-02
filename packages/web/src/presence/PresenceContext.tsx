import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { TRANSFER_LIMITS, type CallFailureReason } from "@owlsend/shared";
import { PeerConnection, type ConnectionType } from "../peer";
import type { FolderEntry } from "../fileTransfer";
import { api } from "../api";
import { useAuth } from "../auth/AuthContext";
import { nativeStreamingAvailable } from "../transfer/native";
import {
  basenameOfPath,
  evaluateAutoSave,
  normalizeAutoSaveConfig,
  type AutoSaveConfig,
  type AutoSaveDecision,
} from "../transfer/autoSavePolicy";
import { humanReason, TransferError } from "../transfer/errors";
import {
  notifyTransferComplete,
  notifyTransferError,
  notifyTransferStart,
} from "../notifications";
import { reportTransferStatus } from "../desktopStatus";
import { formatBytes } from "../format";
import {
  transferReasonText,
  type Transfer,
  type FolderTransfer,
  type CompletedTransfer,
} from "../transfers";

export type CallStatus = "idle" | "connecting" | "connected" | "reconnecting";
export type { CompletedTransfer };

// Per-contact phase while a (possibly multi-recipient) send queue runs.
export type ContactSendPhase = "queued" | "sending" | "sent" | "failed";

interface PresenceValue {
  online: boolean;
  callStatus: CallStatus;
  connectionType: ConnectionType;
  callError: string | null;
  activePeerId: string | null;
  transfers: Transfer[];
  // Ids of contacts currently online (per-contact presence from signaling).
  onlineContacts: Set<string>;
  isContactOnline: (userId: string) => boolean;
  sendToContact: (userId: string, files: File[]) => void;
  // Send the same files to several contacts, one after another (the presence
  // peer hosts a single call at a time). `contactSendState` tracks each one.
  sendToContacts: (userIds: string[], files: File[]) => void;
  contactSendState: Record<string, ContactSendPhase>;
  // Ids of my own paired devices currently online, and a direct self-send.
  onlineDevices: Set<string>;
  isDeviceOnline: (deviceId: string) => boolean;
  sendToDevice: (deviceId: string, files: File[]) => void;
  // Queue files for an offline contact/device and auto-send once it comes online.
  sendWhenOnline: (kind: "contact" | "device", id: string, files: File[]) => void;
  cancelQueued: (id: string) => void;
  queuedForOnline: Set<string>;
  // Folder transfers over the presence channel (contact or own device).
  folders: FolderTransfer[];
  sendFolderToContact: (userId: string, folderName: string, entries: FolderEntry[], dirs?: string[]) => void;
  sendFolderToDevice: (deviceId: string, folderName: string, entries: FolderEntry[], dirs?: string[]) => void;
  // Active transfer controls (contact/device channel).
  paused: boolean;
  cancelTransfer: () => boolean;
  pauseTransfer: () => boolean;
  resumeTransfer: () => boolean;
  clearCallError: () => void;
}

const PresenceContext = createContext<PresenceValue | null>(null);

const CALL_FAILURE_MESSAGES: Record<CallFailureReason, string> = {
  offline: "They're not online right now.",
  "not-contact": "You need to be accepted contacts to send directly.",
  "not-your-device": "That device isn't one of yours, or it went offline.",
  self: "That's your own account.",
  unauthenticated: "Session expired — please reload.",
};

interface Props {
  children: ReactNode;
  // Called once per completed transfer, so the shell can record history.
  onTransferComplete?: (t: CompletedTransfer) => void;
}

export function PresenceProvider({ children, onTransferComplete }: Props) {
  const { user } = useAuth();
  const peerRef = useRef<PeerConnection | null>(null);
  const pendingFilesRef = useRef<File[]>([]);
  // A folder queued to send once the channel opens (mutually exclusive with files).
  const pendingFolderRef = useRef<{ folderName: string; entries: FolderEntry[]; dirs: string[] } | null>(null);
  const activeFolderRef = useRef<{
    folderId: string;
    folderName: string;
    totalFiles: number;
    totalBytes: number;
    peerId: string | null;
  } | null>(null);
  const activePeerRef = useRef<string | null>(null);
  // Whether activePeerRef holds a contact userId or one of my own device ids.
  // Device ids are not user ids, so they must never be sent as recipientUserId
  // to the history API (FK violation).
  const activePeerKindRef = useRef<"contact" | "device" | null>(null);
  const counterpartUserId = () =>
    activePeerKindRef.current === "contact" ? activePeerRef.current : null;
  // Release callbacks for received artifacts (OPFS staging / native temp dirs);
  // invoked on logout/unmount so staged bytes don't stay pinned.
  const releasesRef = useRef<Set<() => Promise<void>>>(new Set());
  const releaseAll = useCallback(() => {
    const pending = [...releasesRef.current];
    releasesRef.current.clear();
    for (const release of pending) void release().catch(() => {});
  }, []);
  const autoSaveConfigRef = useRef<AutoSaveConfig | null>(null);
  const notifiedReceiveStartRef = useRef<Set<string>>(new Set());
  const statusSourceRef = useRef(`presence-${Math.random().toString(36).slice(2)}`);
  const activeSendsRef = useRef<Map<string, { name: string; size: number; peerId: string | null }>>(
    new Map(),
  );
  const completeRef = useRef(onTransferComplete);
  completeRef.current = onTransferComplete;

  // Sequential send queue: the same files are delivered to each target in turn.
  // `kind` selects contact-call vs self-send to my own device.
  const queueRef = useRef<{
    ids: string[];
    files: File[];
    index: number;
    kind: "contact" | "device";
  } | null>(null);
  // Set right before we place the next call, so the resulting teardown of the
  // previous (already-drained) channel isn't mistaken for a real disconnect.
  const transitioningRef = useRef(false);
  // True when the current call's channel actually dropped (so the send promise
  // rejection came from a disconnect, not from an open-channel receipt failure).
  const disconnectedRef = useRef(false);
  const advanceRef = useRef<(fromOpenChannel: boolean) => void>(() => {});
  // "Send when online": files staged for a target that's currently offline, and
  // a ref-held flusher so the presence-update handlers (set up before the send
  // callbacks exist) can trigger the send once the target appears.
  const pendingOnlineRef = useRef<Map<string, { kind: "contact" | "device"; files: File[] }>>(new Map());
  const flushPendingRef = useRef<(id: string) => void>(() => {});
  const [queuedForOnline, setQueuedForOnline] = useState<Set<string>>(new Set());

  const [online, setOnline] = useState(false);
  const [callStatus, setCallStatus] = useState<CallStatus>("idle");
  const [connectionType, setConnectionType] = useState<ConnectionType>("unknown");
  const [callError, setCallError] = useState<string | null>(null);
  const [activePeerId, setActivePeerId] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [contactSendState, setContactSendState] = useState<Record<string, ContactSendPhase>>({});
  const [onlineContacts, setOnlineContacts] = useState<Set<string>>(new Set());
  const [onlineDevices, setOnlineDevices] = useState<Set<string>>(new Set());
  const [folders, setFolders] = useState<FolderTransfer[]>([]);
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

  const upsertFolder = useCallback(
    (folderId: string, update: Partial<FolderTransfer> & Pick<FolderTransfer, "folderId">) => {
      setFolders((prev) => {
        const existing = prev.find((f) => f.folderId === folderId);
        if (existing) return prev.map((f) => (f.folderId === folderId ? { ...f, ...update } : f));
        return [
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
          ...prev,
        ];
      });
    },
    [],
  );
  const folderHistoryName = (name: string, count: number) => `${name}/ (${count} files)`;

  // Coalesce per-chunk progress renders to ~15 Hz (visible windows otherwise
  // become frame-bound around 4 MiB/s); the final value is always flushed.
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

  const upsertTransfer = useCallback((id: string, update: Partial<Transfer> & Pick<Transfer, "id">) => {
    setTransfers((prev) => {
      const existing = prev.find((t) => t.id === id);
      if (existing) return prev.map((t) => (t.id === id ? { ...t, ...update } : t));
      return [{ direction: "send", name: "", size: 0, transferred: 0, ...update, id }, ...prev];
    });
  }, []);

  useEffect(() => {
    if (!user) {
      peerRef.current?.close();
      peerRef.current = null;
      activePeerRef.current = null;
      activePeerKindRef.current = null;
      releaseAll();
      setOnline(false);
      setOnlineContacts(new Set());
      setOnlineDevices(new Set());
      setFolders([]);
      setTransfers([]);
      setPaused(false);
      notifiedReceiveStartRef.current.clear();
      return;
    }

    let cancelled = false;
    const peer = new PeerConnection();
    peerRef.current = peer;
    if (import.meta.env.DEV || import.meta.env.VITE_TEST_HOOKS === "1" || window.owlsend?.__tauriSpike) {
      (window as unknown as { __peer?: PeerConnection }).__peer = peer;
    }
    const native = typeof window !== "undefined" ? window.owlsend : undefined;
    // Evaluate the local policy for each incoming transfer using the
    // server-attested peer identity of the current call. No identity (code
    // rooms, older signaling servers) is never auto-saved.
    const evaluateForPeer = (kind: "file" | "folder", sizeBytes: number): AutoSaveDecision => {
      const cfg = autoSaveConfigRef.current;
      if (!cfg || !native?.isDesktop) {
        return { autoSave: false, conflictPolicy: "rename", conflictAction: "save" };
      }
      const identity = peer.getPeerIdentity();
      return evaluateAutoSave(cfg, {
        peerKind: identity ? identity.kind : "unknown",
        peerUserId: identity?.userId ?? null,
        peerDeviceId: identity?.kind === "device" ? identity.deviceId ?? null : null,
        selfUserId: user?.id ?? null,
        kind,
        sizeBytes,
      });
    };
    peer.setAutoSavePolicy(evaluateForPeer);

    const applyAutoSave = (raw: unknown) => {
      if (cancelled || !raw) return;
      autoSaveConfigRef.current = normalizeAutoSaveConfig(raw);
    };
    const refreshAutoSave = () => {
      if (!native?.autoSaveGet) return;
      void native.autoSaveGet().then(applyAutoSave).catch(() => {});
    };
    refreshAutoSave();
    const onAutoSaveChanged = () => refreshAutoSave();
    window.addEventListener("owlsend-autosave", onAutoSaveChanged);

    peer.onAuthed = () => {
      if (!cancelled) setOnline(true);
    };
    peer.onPresenceSnapshot = (ids) => {
      if (!cancelled) setOnlineContacts(new Set(ids));
    };
    peer.onPresenceUpdate = (userId, isOnline) => {
      if (cancelled) return;
      setOnlineContacts((prev) => {
        const next = new Set(prev);
        if (isOnline) next.add(userId);
        else next.delete(userId);
        return next;
      });
      if (isOnline) flushPendingRef.current(userId);
    };
    peer.onMyDevicesSnapshot = (ids) => {
      if (!cancelled) setOnlineDevices(new Set(ids));
    };
    peer.onMyDeviceUpdate = (deviceId, isOnline) => {
      if (cancelled) return;
      setOnlineDevices((prev) => {
        const next = new Set(prev);
        if (isOnline) next.add(deviceId);
        else next.delete(deviceId);
        return next;
      });
      if (isOnline) flushPendingRef.current(deviceId);
    };
    // Transfer-level reconnect (a dropped data channel recovering): surface it so
    // the UI shows "Reconnecting…" instead of looking stalled.
    peer.onReconnecting = () => setCallStatus("reconnecting");
    peer.onReconnected = () => setCallStatus("connected");
    peer.onConnectionType = (t) => {
      if (!cancelled) setConnectionType(t);
    };
    peer.onConnected = () => {
      setCallStatus("connected");
      transitioningRef.current = false;
      disconnectedRef.current = false;
      // Flush the queued folder or files now that the channel is open, then
      // advance the queue to the next target (if any).
      const folder = pendingFolderRef.current;
      const files = pendingFilesRef.current;
      pendingFolderRef.current = null;
      pendingFilesRef.current = [];
      void (async () => {
        let failed = false;
        if (folder) {
          try {
            await peer.sendFolder(folder.folderName, folder.entries, folder.dirs);
          } catch (err) {
            failed = true;
            if (!(err instanceof TransferError && err.canceled)) {
              setCallError((err as Error).message || String(err));
            }
          }
        } else if (files.length > 0) {
          try {
            await peer.sendFiles(files);
          } catch (err) {
            failed = true;
            if (!(err instanceof TransferError && err.canceled)) {
              setCallError((err as Error).message || String(err));
            }
          }
        }
        const q = queueRef.current;
        if (q) {
          // Capture the id before advancing: advanceRef mutates q.index, and a
          // lazy read inside the state updater would land on the wrong contact.
          const id = q.ids[q.index];
          setContactSendState((p) => ({ ...p, [id]: failed ? "failed" : "sent" }));
          // If the channel itself dropped, onDisconnected already tore it down;
          // there is no open channel to transition away from.
          advanceRef.current(!disconnectedRef.current);
        }
      })();
    };
    peer.onDisconnected = (reason) => {
      // Intentional teardown while moving to the next queued contact: the old
      // channel had already drained, so this isn't a failure — ignore it once.
      if (transitioningRef.current) {
        transitioningRef.current = false;
        return;
      }
      disconnectedRef.current = true;
      setCallStatus("idle");
      // Any contact send still in flight failed — record it.
      const hadInFlight = activeSendsRef.current.size > 0;
      const text = transferReasonText(reason);
      for (const [id, meta] of activeSendsRef.current) {
        upsertTransfer(id, { id, failed: true, canceled: false, reason: text });
        notifyTransferError("send", meta.name, text);
        completeRef.current?.({
          id,
          name: meta.name,
          size: meta.size,
          direction: "send",
          counterpartUserId: meta.peerId,
          status: "failed",
          reason: text,
        });
      }
      activeSendsRef.current.clear();
      // A folder send in flight failed too — record it.
      const fm = activeFolderRef.current;
      if (fm) {
        activeFolderRef.current = null;
        upsertFolder(fm.folderId, { folderId: fm.folderId, failed: true, canceled: false, reason: text });
        notifyTransferError("send", fm.folderName, text);
        completeRef.current?.({
          id: fm.folderId,
          name: folderHistoryName(fm.folderName, fm.totalFiles),
          size: fm.totalBytes,
          direction: "send",
          counterpartUserId: fm.peerId,
          status: "failed",
          reason: text,
        });
      }
      setPaused(false);
      const hadFolder = fm !== null;
      activePeerRef.current = null;
      activePeerKindRef.current = null;
      setActivePeerId(null);
      // A real mid-send drop of the current queued target: mark it failed and
      // move on so the rest of the batch still gets a chance.
      const q = queueRef.current;
      if (q && (hadInFlight || hadFolder)) {
        const id = q.ids[q.index];
        setContactSendState((p) => ({ ...p, [id]: "failed" }));
        advanceRef.current(false);
      }
    };
    peer.onCallFailed = (reason) => {
      // A failed call never tears down a channel, so no teardown is pending to
      // suppress — clear the flag in case it was set for this (now-dead) call.
      transitioningRef.current = false;
      setCallStatus("idle");
      setCallError(CALL_FAILURE_MESSAGES[reason]);
      notifyTransferError(undefined, undefined, CALL_FAILURE_MESSAGES[reason]);
      pendingFilesRef.current = [];
      pendingFolderRef.current = null;
      const q = queueRef.current;
      if (q) {
        const id = q.ids[q.index];
        setContactSendState((p) => ({ ...p, [id]: "failed" }));
        advanceRef.current(false);
      } else {
        activePeerRef.current = null;
        activePeerKindRef.current = null;
        setActivePeerId(null);
      }
    };
    peer.onError = (message) => {
      setCallError(message);
      notifyTransferError(undefined, undefined, message);
    };
    peer.onSendStart = ({ id, name, size }) => {
      activeSendsRef.current.set(id, { name, size, peerId: counterpartUserId() });
      upsertTransfer(id, { id, name, size, direction: "send", transferred: 0 });
      notifyTransferStart("send", name, formatBytes(size));
    };
    peer.onSendProgress = ({ id, sent, total }) => {
      if (shouldUpdateProgress(id, sent >= total)) upsertTransfer(id, { id, transferred: sent, size: total });
    };
    peer.onSendReceipt = (receipt) => {
      const { id, name, size, ok } = receipt;
      const meta = activeSendsRef.current.get(id);
      const peerId = meta?.peerId ?? counterpartUserId();
      activeSendsRef.current.delete(id);
      if (ok) {
        upsertTransfer(id, {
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
          counterpartUserId: peerId,
          selfSend: activePeerKindRef.current === "device",
          status: "completed",
        });
        notifyTransferComplete(name, formatBytes(size), "send");
      } else {
        const reason = transferReasonText(receipt.reason, receipt.canceled);
        upsertTransfer(id, {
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
          counterpartUserId: peerId,
          status: "failed",
          reason,
        });
        if (!receipt.canceled) notifyTransferError("send", name, reason);
      }
      setPaused(false);
    };
    peer.onReceiveProgress = ({ id, received, total, name }) => {
      if (!notifiedReceiveStartRef.current.has(id)) {
        notifiedReceiveStartRef.current.add(id);
        notifyTransferStart("receive", name || undefined, formatBytes(total));
      }
      if (shouldUpdateProgress(id, received >= total)) {
        upsertTransfer(id, {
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
      upsertTransfer(file.id, {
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
        savedName: file.savedName,
        senderName: file.senderName,
        autoSaveNote: file.autoSaveNote,
        release: file.release,
        failed: false,
        canceled: false,
        reason: undefined,
      });
      // Desktop auto-save: the streaming sink handles the normal path during
      // receive (savedPath is already set). An older shell without streaming IPC
      // only gets a bounded whole-bytes fallback, gated by the same policy.
      const native = typeof window !== "undefined" ? window.owlsend : undefined;
      const blob = file.blob;
      const decision = evaluateForPeer("file", file.size);
      if (!file.savedPath && !file.autoSaveNote && decision.autoSave && native?.isDesktop && blob) {
        if (!nativeStreamingAvailable(native) && native.autoSaveFile && blob.size <= TRANSFER_LIMITS.maxInMemoryBytes) {
          void (async () => {
            try {
              const bytes = new Uint8Array(await blob.arrayBuffer());
              const res = await native.autoSaveFile!({ name: file.name, bytes });
              if (res.saved && res.path) {
                upsertTransfer(file.id, {
                  id: file.id,
                  savedPath: res.path,
                  savedName: res.name ?? basenameOfPath(res.path),
                  senderName: res.senderName ?? file.name,
                });
              }
            } catch {
              /* fall back to the in-app Save button */
            }
          })();
        } else if (!nativeStreamingAvailable(native) && blob.size > TRANSFER_LIMITS.maxInMemoryBytes) {
          setCallError(humanReason("desktop_outdated"));
        }
      }
      completeRef.current?.({
        id: file.id,
        transferId: file.transferId,
        name: file.savedName || file.name,
        savedName: file.savedName,
        senderName: file.senderName ?? file.name,
        size: file.size,
        direction: "receive",
        counterpartUserId: counterpartUserId(),
        status: "completed",
      });
      if (!file.savedPath) {
        notifyTransferComplete(file.savedName || file.name, formatBytes(file.size), "receive");
      }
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
      });
      if (direction === "send") {
        activeFolderRef.current = {
          folderId: start.folderId,
          folderName: start.folderName,
          totalFiles: start.totalFiles,
          totalBytes: start.totalBytes,
          peerId: counterpartUserId(),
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
      const meta = activeFolderRef.current?.folderId === folderId ? activeFolderRef.current : null;
      if (meta) activeFolderRef.current = null;
      const peerId = meta?.peerId ?? counterpartUserId();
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
          counterpartUserId: peerId,
          selfSend: activePeerKindRef.current === "device",
          status: "completed",
        });
        notifyTransferComplete(
          folderName,
          `${receipt.totalFiles} ${receipt.totalFiles === 1 ? "file" : "files"}`,
          "send",
          receipt.totalFiles,
        );
      } else {
        const reason = transferReasonText(receipt.reason, receipt.canceled);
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
          counterpartUserId: peerId,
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
        savedName: folder.savedName,
        senderName: folder.senderName,
        autoSaveNote: folder.autoSaveNote,
      });
      completeRef.current?.({
        id: folder.folderId,
        transferId: folder.transferId,
        name: folderHistoryName(folder.savedName || folder.folderName, folder.totalFiles ?? folder.files.length),
        savedName: folder.savedName,
        senderName: folder.senderName ?? folder.folderName,
        size: folder.totalBytes ?? folder.files.reduce((n, f) => n + f.blob.size, 0),
        direction: "receive",
        counterpartUserId: counterpartUserId(),
        status: "completed",
      });
      if (!folder.savedPath) {
        const folderCount = folder.totalFiles ?? folder.files.length;
        notifyTransferComplete(
          `${folder.savedName || folder.folderName}/`,
          `${folderCount} files`,
          "receive",
          folderCount,
        );
      }
      // Desktop auto-save: new shells streamed into the folder during receive
      // (savedPath is set). An older shell only gets a bounded whole-tree
      // fallback, gated by the same local policy.
      const native = typeof window !== "undefined" ? window.owlsend : undefined;
      const decision = evaluateForPeer("folder", folder.totalBytes ?? folder.files.reduce((n, f) => n + f.blob.size, 0));
      if (
        !folder.savedPath &&
        !folder.autoSaveNote &&
        decision.autoSave &&
        native?.isDesktop &&
        native.autoSaveFolder &&
        !nativeStreamingAvailable(native)
      ) {
        const total = folder.files.reduce((n, f) => n + f.blob.size, 0);
        if (total <= TRANSFER_LIMITS.maxInMemoryFolderBytes) {
          void (async () => {
            try {
              const files = await Promise.all(
                folder.files.map(async (f) => ({
                  relativePath: f.relativePath,
                  bytes: new Uint8Array(await f.blob.arrayBuffer()),
                })),
              );
              const res = await native.autoSaveFolder!({
                folderName: folder.folderName,
                files,
              });
              if (res.saved && res.path) {
                upsertFolder(folder.folderId, {
                  folderId: folder.folderId,
                  savedPath: res.path,
                  savedName: res.name ?? basenameOfPath(res.path),
                  senderName: res.senderName ?? folder.folderName,
                });
              }
            } catch {
              /* fall back to the in-app Save/zip */
            }
          })();
        } else {
          setCallError(humanReason("desktop_outdated"));
        }
      }
    };
    peer.onReceiveAborted = (info) => {
      const reason = transferReasonText(info.reason, info.canceled);
      if (!info.canceled) notifyTransferError("receive", undefined, reason);
      const ids = new Set(info.entryIds);
      if (ids.size > 0) {
        setTransfers((prev) =>
          prev.map((t) =>
            t.direction === "receive" && ids.has(t.id)
              ? { ...t, failed: true, canceled: Boolean(info.canceled), reason }
              : t,
          ),
        );
      }
      if (info.folderId) {
        upsertFolder(info.folderId, {
          folderId: info.folderId,
          failed: true,
          canceled: Boolean(info.canceled),
          reason,
        });
      }
    };

    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;

    const connect = async () => {
      try {
        const { token } = await api.wsToken();
        if (cancelled) return;
        await peer.connectAuthenticated(token);
        attempts = 0; // authenticated cleanly — reset the backoff
      } catch {
        if (!cancelled) setOnline(false);
        scheduleReconnect();
      }
    };

    const scheduleReconnect = () => {
      if (cancelled || reconnectTimer) return;
      const delay = Math.min(1000 * 2 ** attempts, 15_000);
      attempts += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connect();
      }, delay);
    };

    // The presence socket dropped (proxy idle-timeout, mobile network switch, a
    // backgrounded tab waking): go offline and reconnect with backoff, so the UI
    // stops showing a stale "online" and sends work again once we're back.
    peer.onSignalingClosed = () => {
      if (cancelled) return;
      setOnline(false);
      setOnlineContacts(new Set());
      setOnlineDevices(new Set());
      scheduleReconnect();
    };

    void connect();

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      window.removeEventListener("owlsend-autosave", onAutoSaveChanged);
      peer.close();
      peerRef.current = null;
      activePeerRef.current = null;
      activePeerKindRef.current = null;
      releaseAll();
      setOnline(false);
      setOnlineContacts(new Set());
      setOnlineDevices(new Set());
      setFolders([]);
      setTransfers([]);
      setPaused(false);
      setCallStatus("idle");
      setActivePeerId(null);
    };
  }, [user, upsertTransfer, upsertFolder, releaseAll]);

  // Place the call for the queue's current contact.
  const startCurrent = useCallback(() => {
    const peer = peerRef.current;
    const q = queueRef.current;
    if (!peer || !q) return;
    const id = q.ids[q.index];
    setContactSendState((p) => ({ ...p, [id]: "sending" }));
    setCallError(null);
    setConnectionType("unknown");
    pendingFilesRef.current = q.files;
    disconnectedRef.current = false;
    activePeerRef.current = id;
    activePeerKindRef.current = q.kind;
    setActivePeerId(id);
    setCallStatus("connecting");
    if (q.kind === "device") peer.callDevice(id);
    else peer.callContact(id);
  }, []);

  // Move to the next queued contact, or finish. `fromOpenChannel` is true when
  // the contact we just finished had a live channel that will now be torn down.
  const advanceQueue = useCallback(
    (fromOpenChannel: boolean) => {
      const q = queueRef.current;
      if (!q) return;
      const nextIndex = q.index + 1;
      if (nextIndex < q.ids.length) {
        q.index = nextIndex;
        if (fromOpenChannel) transitioningRef.current = true;
        startCurrent();
      } else {
        queueRef.current = null;
        transitioningRef.current = false;
        setCallStatus("idle");
        activePeerRef.current = null;
        activePeerKindRef.current = null;
        setActivePeerId(null);
      }
    },
    [startCurrent],
  );
  advanceRef.current = advanceQueue;

  const sendToContacts = useCallback(
    (userIds: string[], files: File[]) => {
      const peer = peerRef.current;
      if (!peer || !online || files.length === 0 || userIds.length === 0) return;
      queueRef.current = { ids: [...userIds], files, index: 0, kind: "contact" };
      setContactSendState(Object.fromEntries(userIds.map((id) => [id, "queued" as ContactSendPhase])));
      startCurrent();
    },
    [online, startCurrent],
  );

  const sendToContact = useCallback(
    (userId: string, files: File[]) => sendToContacts([userId], files),
    [sendToContacts],
  );

  // Self-send: deliver files straight to one of my own online paired devices.
  const sendToDevice = useCallback(
    (deviceId: string, files: File[]) => {
      const peer = peerRef.current;
      if (!peer || !online || files.length === 0) return;
      queueRef.current = { ids: [deviceId], files, index: 0, kind: "device" };
      setContactSendState({ [deviceId]: "queued" });
      startCurrent();
    },
    [online, startCurrent],
  );

  // "Send when online": queue for an offline target and auto-send once it comes
  // online. If it's already online, just send now.
  const sendWhenOnline = useCallback(
    (kind: "contact" | "device", id: string, files: File[]) => {
      if (files.length === 0) return;
      const alreadyOnline = kind === "device" ? onlineDevices.has(id) : onlineContacts.has(id);
      if (alreadyOnline) {
        if (kind === "device") sendToDevice(id, files);
        else sendToContact(id, files);
        return;
      }
      pendingOnlineRef.current.set(id, { kind, files });
      setQueuedForOnline((prev) => new Set(prev).add(id));
    },
    [onlineDevices, onlineContacts, sendToDevice, sendToContact],
  );

  const cancelQueued = useCallback((id: string) => {
    pendingOnlineRef.current.delete(id);
    setQueuedForOnline((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  // Drain the queued send for a target that just came online.
  const flushPending = useCallback(
    (id: string) => {
      const p = pendingOnlineRef.current.get(id);
      if (!p) return;
      pendingOnlineRef.current.delete(id);
      setQueuedForOnline((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      if (p.kind === "device") sendToDevice(id, p.files);
      else sendToContact(id, p.files);
    },
    [sendToDevice, sendToContact],
  );
  flushPendingRef.current = flushPending;

  // Folder send over the presence channel (one target at a time). The folder is
  // flushed from pendingFolderRef once the channel opens.
  const sendFolder = useCallback(
    (
      kind: "contact" | "device",
      id: string,
      folderName: string,
      entries: FolderEntry[],
      dirs: string[] = [],
    ) => {
      const peer = peerRef.current;
      if (!peer || !online || (entries.length === 0 && dirs.length === 0)) return;
      pendingFolderRef.current = { folderName, entries, dirs };
      queueRef.current = { ids: [id], files: [], index: 0, kind };
      setContactSendState({ [id]: "queued" });
      startCurrent();
    },
    [online, startCurrent],
  );
  const sendFolderToContact = useCallback(
    (userId: string, folderName: string, entries: FolderEntry[], dirs: string[] = []) =>
      sendFolder("contact", userId, folderName, entries, dirs),
    [sendFolder],
  );
  const sendFolderToDevice = useCallback(
    (deviceId: string, folderName: string, entries: FolderEntry[], dirs: string[] = []) =>
      sendFolder("device", deviceId, folderName, entries, dirs),
    [sendFolder],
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

  const clearCallError = useCallback(() => setCallError(null), []);
  const isContactOnline = useCallback((userId: string) => onlineContacts.has(userId), [onlineContacts]);
  const isDeviceOnline = useCallback((deviceId: string) => onlineDevices.has(deviceId), [onlineDevices]);

  return (
    <PresenceContext.Provider
      value={{
        online,
        callStatus,
        connectionType,
        callError,
        activePeerId,
        transfers,
        onlineContacts,
        isContactOnline,
        sendToContact,
        sendToContacts,
        contactSendState,
        onlineDevices,
        isDeviceOnline,
        sendToDevice,
        sendWhenOnline,
        cancelQueued,
        queuedForOnline,
        folders,
        sendFolderToContact,
        sendFolderToDevice,
        paused,
        cancelTransfer,
        pauseTransfer,
        resumeTransfer,
        clearCallError,
      }}
    >
      {children}
    </PresenceContext.Provider>
  );
}

export function usePresence(): PresenceValue {
  const ctx = useContext(PresenceContext);
  if (!ctx) throw new Error("usePresence must be used within PresenceProvider");
  return ctx;
}
