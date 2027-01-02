import { useEffect, useRef, useState } from "react";
import { usePresence } from "../presence/PresenceContext";
import type { Transfer } from "../transfers";
import { formatBytes } from "../format";
import { FilePreview } from "./FilePreview";
import { FolderRow } from "./FolderRow";
import { PulseLine } from "./PulseLine";
import { FileIcon, XIcon, ReceiveIcon } from "../icons";
import { useWakeLock } from "../wakeLock";
import { useTransferTitle } from "../transferTitle";
import { onFileDragStart } from "../dragOut";
import { DownloadLink } from "./DownloadLink";
import {
  autoSaveNoteText,
  savedDisplayName,
  savedNameDiffers,
} from "../transfer/autoSavePolicy";

// Floating panel that surfaces contact (presence) transfers from anywhere in the
// app, so an incoming file is visible no matter which view you're on.
export function GlobalTransfers() {
  const {
    transfers,
    folders,
    callStatus,
    connectionType,
    callError,
    clearCallError,
    cancelTransfer,
    paused,
    pauseTransfer,
    resumeTransfer,
  } = usePresence();
  const [dismissed, setDismissed] = useState(false);
  const [preview, setPreview] = useState<Transfer | null>(null);
  const [received, setReceived] = useState<Transfer[]>([]);
  const announcedRef = useRef<Set<string>>(new Set());
  const prevCount = useRef(0);

  // Keep the screen awake and show progress in the tab title while a contact
  // transfer is in flight.
  const inFlight = transfers.filter(
    (t) =>
      !t.failed &&
      !t.canceled &&
      (t.direction === "send" ? t.size > 0 && t.transferred < t.size : !t.blob && !t.savedPath),
  );
  const active = inFlight.length > 0 || folders.some((f) => !f.done && !f.failed && !f.canceled);
  const totalSize = inFlight.reduce((s, t) => s + t.size, 0);
  const done = inFlight.reduce((s, t) => s + t.transferred, 0);
  const pct = totalSize > 0 ? (done / totalSize) * 100 : 0;
  const dir = inFlight.some((t) => t.direction === "receive") ? "down" : "up";
  useWakeLock(active);
  useTransferTitle("contact", active, pct, dir);

  // A new transfer (file or folder) re-opens the panel even if dismissed.
  useEffect(() => {
    const count = transfers.length + folders.length;
    if (count > prevCount.current) setDismissed(false);
    prevCount.current = count;
  }, [transfers.length, folders.length]);

  // Announce each newly-completed incoming file/message with a centered pop-up
  // (in addition to the corner panel), each transfer only once.
  useEffect(() => {
    const fresh = transfers.filter(
      (t) =>
        t.direction === "receive" &&
        (t.blob || t.savedPath) &&
        !t.failed &&
        !t.canceled &&
        !announcedRef.current.has(t.id),
    );
    if (fresh.length) {
      fresh.forEach((t) => announcedRef.current.add(t.id));
      setReceived((prev) => [...fresh, ...prev]);
    }
  }, [transfers]);

  // Centered announcement for just-received files/messages (no content preview).
  const isMessage = received.length === 1 && received[0].name === "message.txt";
  const receivedTitle =
    received.length > 1 ? "Files received" : isMessage ? "Message received" : "File received";
  const receivedModal =
    received.length > 0 ? (
      <div className="modal-overlay" onClick={() => setReceived([])}>
        <div className="modal received-modal" onClick={(e) => e.stopPropagation()}>
          <div className="modal-head">
            <div className="modal-title">
              <div className="file-name">{receivedTitle}</div>
            </div>
            <button className="icon-btn" onClick={() => setReceived([])} title="Close">
              <XIcon size={18} />
            </button>
          </div>
          <div className="modal-body" style={{ display: "block" }}>
            <ul className="file-list">
              {received.map((t) => {
                const shownName = savedDisplayName(t.name || "file", t.savedName);
                const renamed = savedNameDiffers(t.name || "file", t.savedName);
                return (
                <li key={t.id} className="file-row">
                  <FileIcon size={18} className="file-icon" />
                  <span className="file-meta">
                    <span className="file-name">
                      {/* Клик по имени открывает предпросмотр поверх pop-up —
                          сам pop-up содержимое по-прежнему не показывает. */}
                      {t.blob ? (
                        <button className="linklike" onClick={() => setPreview(t)} title="Предпросмотр">
                          {shownName}
                        </button>
                      ) : (
                        shownName
                      )}
                    </span>
                    <span className="file-sub">
                      {formatBytes(t.size)}
                      {renamed ? ` · sent as ${t.name}` : ""}
                      {t.verified ? " · ✓ verified" : t.legacy ? " · legacy (unverified)" : ""}
                    </span>
                  </span>
                  {t.savedPath ? (
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={() => void window.owlsend?.showInFolder?.(t.savedPath!)}
                      title={t.savedPath}
                    >
                      <ReceiveIcon size={14} /> Show in folder
                    </button>
                  ) : (
                    t.blob && (
                      <DownloadLink className="btn btn-primary btn-sm" blob={t.blob} name={shownName}>
                        <ReceiveIcon size={14} /> Save
                      </DownloadLink>
                    )
                  )}
                </li>
                );
              })}
            </ul>
          </div>
        </div>
      </div>
    ) : null;

  const hasContent =
    transfers.length > 0 ||
    folders.length > 0 ||
    callStatus === "connecting" ||
    callStatus === "reconnecting" ||
    !!callError;
  if (!hasContent || dismissed) {
    return (
      <>
        {receivedModal}
        {preview && <FilePreview transfer={preview} onClose={() => setPreview(null)} />}
      </>
    );
  }

  return (
    <>
      {receivedModal}
      <div className="global-transfers">
        <div className="gt-head">
          <span className="gt-title">Transfers</span>
          <button className="icon-btn" onClick={() => setDismissed(true)} title="Hide">
            <XIcon size={16} />
          </button>
        </div>

        {(callStatus === "connecting" || callStatus === "reconnecting") && (
          <div className="status-line" style={{ justifyContent: "flex-start", padding: "4px 0" }}>
            <PulseLine />{" "}
            {callStatus === "connecting"
              ? "Connecting to your contact…"
              : "Reconnecting — resuming the transfer…"}
          </div>
        )}
        {active && connectionType !== "unknown" && (
          <div className={`conn-badge ${connectionType === "relay" ? "relay" : "direct"}`}>
            {connectionType === "relay"
              ? "⚠ Relayed via server — slower (direct P2P didn't connect)"
              : connectionType === "direct-local"
                ? "Direct · local network"
                : "Direct connection"}
          </div>
        )}
        {callError && (
          <p className="error" style={{ margin: "4px 0", cursor: "pointer" }} onClick={clearCallError}>
            {callError} (dismiss)
          </p>
        )}
        {active && (
          <div className="status-line" style={{ justifyContent: "flex-start", gap: 8, padding: "4px 0" }}>
            <button className="btn btn-ghost btn-sm" onClick={() => cancelTransfer()}>
              Cancel
            </button>
            {paused ? (
              <button className="btn btn-ghost btn-sm" onClick={() => resumeTransfer()}>
                Resume
              </button>
            ) : (
              <button className="btn btn-ghost btn-sm" onClick={() => pauseTransfer()}>
                Pause
              </button>
            )}
          </div>
        )}

        <ul className="file-list">
          {folders.map((f) => (
            <FolderRow key={f.folderId} folder={f} />
          ))}
          {transfers.map((t) => {
            const pct = t.size ? Math.round((t.transferred / t.size) * 100) : 0;
            const done =
              t.failed ||
              t.canceled ||
              (t.direction === "send" ? pct >= 100 && t.verified !== undefined : Boolean(t.blob || t.savedPath));
            const canPreview = t.direction === "receive" && Boolean(t.blob) && !t.failed && !t.canceled;
            const shownName = savedDisplayName(t.name || "file", t.savedName);
            const renamed = savedNameDiffers(t.name || "file", t.savedName);
            const noteText = autoSaveNoteText(t.autoSaveNote);
            const subParts: string[] = [];
            if (done) {
              if (t.savedPath) {
                subParts.push("Saved to disk");
                if (renamed) subParts.push(`sent as ${t.name}`);
              } else if (noteText) {
                subParts.push(noteText);
              } else {
                subParts.push(formatBytes(t.size));
              }
              if (t.verified) subParts.push("✓ verified");
              else if (t.legacy) subParts.push("legacy");
            }
            const subText = t.failed
              ? t.canceled
                ? "Canceled"
                : `Failed${t.reason ? ` — ${t.reason}` : ""}`
              : done
                ? subParts.join(" · ")
                : `${pct}%`;
            return (
              <li key={t.id} className="file-row" style={{ display: "block" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <FileIcon size={16} className="file-icon" />
                  <span className="file-meta">
                    <span className="file-name">
                      {canPreview ? (
                        <button className="linklike" onClick={() => setPreview(t)}>
                          {shownName}
                        </button>
                      ) : (
                        `${t.direction === "send" ? "↑" : "↓"} ${shownName}`
                      )}
                    </span>
                    <span className={`file-sub${t.failed ? " failed-tag" : ""}`}>{subText}</span>
                  </span>
                  {t.savedPath && (
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() => void window.owlsend?.showInFolder?.(t.savedPath!)}
                      title={t.savedPath}
                    >
                      Show in folder
                    </button>
                  )}
                  {canPreview && t.blob && (
                    <DownloadLink
                      className="file-action"
                      blob={t.blob}
                      name={shownName}
                      title="Download (or drag me to a folder)"
                      draggable
                      onDragStart={(e) => onFileDragStart(e, t)}
                    >
                      <ReceiveIcon size={16} />
                    </DownloadLink>
                  )}
                </div>
                <div className="progress-track">
                  <div
                    className={`progress-fill ${done ? "done" : ""} ${t.failed ? "failed" : ""}`}
                    style={{ width: `${t.failed || t.canceled ? 100 : pct}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      </div>

      {preview && <FilePreview transfer={preview} onClose={() => setPreview(null)} />}
    </>
  );
}
