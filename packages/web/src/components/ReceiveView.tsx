import { useCallback, useEffect, useRef, useState } from "react";
import { isValidRoomCode } from "@owlsend/shared";
import type { CompletedTransfer, Transfer } from "../transfers";
import { useTransferSession } from "../hooks/useTransferSession";
import { canPickSaveFile, canSaveFolder, receiveSinkInfo, saveFileToDisk } from "../fileTransfer";
import { formatBytes } from "../format";
import { FileIcon, ReceiveIcon } from "../icons";
import { FilePreview } from "./FilePreview";
import { FolderRow } from "./FolderRow";
import { PeerBeam } from "./PeerBeam";
import { useWakeLock } from "../wakeLock";
import { useTransferTitle } from "../transferTitle";
import { onFileDragStart } from "../dragOut";
import { QrScannerModal } from "./QrScannerModal";
import { CameraIcon } from "../icons";
import { DownloadLink } from "./DownloadLink";
import {
  autoSaveNoteText,
  savedDisplayName,
  savedNameDiffers,
} from "../transfer/autoSavePolicy";

export function ReceiveView({ onComplete }: { onComplete?: (t: CompletedTransfer) => void }) {
  const { connected, connectionType, transfers, folders, error, joinRoom, setPassphrase, cancelTransfer, clearTransfers } =
    useTransferSession(onComplete);
  const [code, setCode] = useState("");
  const [passphrase, setPassphraseInput] = useState("");
  const [scanning, setScanning] = useState(false);
  const [joining, setJoining] = useState(false);
  const [joined, setJoined] = useState(false);
  const [preview, setPreview] = useState<Transfer | null>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);

  // Keep the screen awake + show progress in the tab title while receiving.
  // (Computed here, before any early return, so the hooks run every render.)
  const rxInFlight = transfers.filter(
    (t) => t.direction === "receive" && !t.failed && !t.canceled && !t.blob && !t.savedPath,
  );
  const rxTotal = rxInFlight.reduce((s, t) => s + t.size, 0);
  const rxDone = rxInFlight.reduce((s, t) => s + t.transferred, 0);
  useWakeLock(rxInFlight.length > 0);
  useTransferTitle("room-recv", rxInFlight.length > 0, rxTotal > 0 ? (rxDone / rxTotal) * 100 : 0, "down");

  // Keep the session's passphrase in sync so an encrypted transfer can be
  // decrypted the moment it starts arriving (never sent over the wire).
  useEffect(() => {
    setPassphrase(passphrase.trim() || null);
  }, [passphrase, setPassphrase]);

  const connect = useCallback(
    async (raw: string) => {
      const norm = raw.trim().toUpperCase();
      if (!isValidRoomCode(norm) || joining) return;
      setJoining(true);
      try {
        await joinRoom(norm);
        setJoined(true);
      } catch {
        /* surfaced via hook */
      } finally {
        setJoining(false);
      }
    },
    [joinRoom, joining],
  );

  // Deep links (owlsend://receive?code=... or #receive=CODE) arrive as a
  // window event from the shell/AppShell; connect only if we're not already in
  // a room so an incoming link can't tear down an active transfer.
  useEffect(() => {
    const onCode = (event: Event) => {
      const next = String((event as CustomEvent).detail || "").trim().toUpperCase();
      if (!isValidRoomCode(next) || joined || joining) return;
      setCode(next);
      void connect(next);
    };
    const onNavigate = (event: Event) => {
      if ((event as CustomEvent).detail === "receive") {
        window.setTimeout(() => codeInputRef.current?.focus(), 0);
      }
    };
    window.addEventListener("owlsend-receive-code", onCode);
    window.addEventListener("owlsend-navigate", onNavigate);
    return () => {
      window.removeEventListener("owlsend-receive-code", onCode);
      window.removeEventListener("owlsend-navigate", onNavigate);
    };
  }, [connect, joined, joining]);

  if (!joined) {
    const valid = isValidRoomCode(code.trim().toUpperCase());
    return (
      <div className="view">
        <div className="card">
          <div className="field">
            <label>Enter the code from the sender</label>
            <div className="code-input-row">
              <input
                ref={codeInputRef}
                className="input code-input"
                placeholder="········"
                maxLength={8}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && valid && connect(code)}
              />
              <button
                className="icon-btn code-scan"
                onClick={() => setScanning(true)}
                title="Scan a QR code with your camera"
              >
                <CameraIcon size={18} />
              </button>
            </div>
          </div>
          <div className="field">
            <label>Passphrase (only if the sender set one)</label>
            <input
              className="input"
              type="text"
              autoComplete="off"
              placeholder="Leave blank for none"
              value={passphrase}
              onChange={(e) => setPassphraseInput(e.target.value)}
            />
          </div>
          <button
            className="btn btn-primary btn-block"
            disabled={!valid || joining}
            onClick={() => connect(code)}
          >
            {joining ? "Connecting…" : "Connect"}
          </button>
          {error && <p className="error">{error}</p>}

          <p className="hint-line" style={{ marginBottom: 0 }}>
            This is for one-time codes. If someone sends to you as a contact, it arrives
            automatically — no code needed.
          </p>
          <p className="hint-line" style={{ margin: "4px 0 0" }}>
            Or tap the camera to scan the sender's QR with this device's webcam.
          </p>
        </div>
        {scanning && (
          <QrScannerModal
            onDetected={(c) => {
              setScanning(false);
              setCode(c);
              void connect(c);
            }}
            onClose={() => setScanning(false)}
          />
        )}
      </div>
    );
  }

  const received = transfers.filter((t) => t.direction === "receive");
  const receivedFolders = folders.filter((f) => f.direction === "receive");
  const receiving =
    received.some((t) => !t.failed && !t.canceled && !t.blob && !t.savedPath) ||
    receivedFolders.some((f) => !f.done && !f.failed && !f.canceled);
  const beamState = !connected ? "waiting" : receiving ? "transferring" : "connected";
  return (
    <div className="view">
      <div className="card">
        <div style={{ padding: "6px 0" }}>
          <PeerBeam state={beamState} />
        </div>
        {connected && connectionType !== "unknown" && (
          <div className={`conn-badge ${connectionType === "relay" ? "relay" : "direct"}`}>
            {connectionType === "relay"
              ? "⚠ Relayed via server — slower (direct P2P didn't connect)"
              : connectionType === "direct-local"
                ? "Direct · local network"
                : "Direct connection"}
          </div>
        )}
        {error && <p className="error" style={{ marginBottom: 0, textAlign: "center" }}>{error}</p>}
        {receiving && (
          <div className="status-line" style={{ justifyContent: "center", paddingTop: 8 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => cancelTransfer()}>
              Cancel transfer
            </button>
          </div>
        )}
        {receiving && (
          <p className="muted" style={{ margin: "6px 0 0", textAlign: "center", fontSize: 12 }}>
            {receiveSinkInfo().label}
          </p>
        )}
      </div>

      {receivedFolders.length > 0 && (
        <div className="card">
          <div className="panel-title">Received folders</div>
          <p className="muted" style={{ marginTop: -6, marginBottom: 12 }}>
            {canSaveFolder()
              ? "Save the real folder tree to disk, or download it as a .zip."
              : "This browser can't write folders, so folders download as a .zip."}
          </p>
          <ul className="file-list">
            {receivedFolders.map((f) => (
              <FolderRow key={f.folderId} folder={f} />
            ))}
          </ul>
        </div>
      )}

      {received.length > 0 && (
        <div className="card">
          <div className="panel-title">Received</div>
          <ul className="file-list">
            {received.map((t) => {
              const pct = t.size ? Math.round((t.transferred / t.size) * 100) : 0;
              const done = Boolean(t.blob || t.savedPath) && !t.failed && !t.canceled;
              const shownName = savedDisplayName(t.name, t.savedName);
              const renamed = savedNameDiffers(t.name, t.savedName);
              const noteText = autoSaveNoteText(t.autoSaveNote);
              const statusParts: string[] = [];
              if (done) {
                if (t.savedPath) {
                  statusParts.push("Saved to disk");
                  if (renamed) statusParts.push(`sent as ${t.name}`);
                } else if (noteText) {
                  statusParts.push(noteText);
                } else {
                  statusParts.push(formatBytes(t.size));
                }
                if (t.verified) statusParts.push("✓ verified");
                else if (t.legacy) statusParts.push("legacy (unverified)");
              }
              const statusText = t.failed
                ? t.canceled
                  ? "Canceled"
                  : `Failed${t.reason ? ` — ${t.reason}` : ""}`
                : done
                  ? statusParts.join(" · ")
                  : `${pct}%`;
              return (
                <li key={t.id} className="file-row">
                  <FileIcon size={18} className="file-icon" />
                  <span className="file-meta">
                    <span className="file-name">
                      {done && t.blob ? (
                        <button className="linklike" onClick={() => setPreview(t)}>
                          {shownName}
                        </button>
                      ) : (
                        shownName
                      )}
                    </span>
                    <span className={`file-sub${t.failed ? " failed-tag" : ""}`}>{statusText}</span>
                  </span>
                  {done && t.savedPath && (
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={() => void window.owlsend?.showInFolder?.(t.savedPath!)}
                      title={t.savedPath}
                    >
                      Show in folder
                    </button>
                  )}
                  {done && t.blob && (
                    <>
                      {canPickSaveFile() && (
                        <button
                          className="btn btn-ghost btn-sm"
                          title="Save to a location on disk"
                          onClick={() => void saveFileToDisk(t.blob!, shownName)}
                        >
                          Save…
                        </button>
                      )}
                      <DownloadLink
                        className="file-action"
                        blob={t.blob}
                        name={shownName}
                        title="Download (or drag me to a folder)"
                        draggable
                        onDragStart={(e) => onFileDragStart(e, t)}
                      >
                        <ReceiveIcon size={18} />
                      </DownloadLink>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {!receiving && (received.length > 0 || receivedFolders.length > 0) && (
        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button className="btn btn-ghost btn-sm" onClick={() => { setPreview(null); clearTransfers(); }}>
            Clear received
          </button>
        </div>
      )}
      {preview && <FilePreview transfer={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}
