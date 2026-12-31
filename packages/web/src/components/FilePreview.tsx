import { useEffect, useState } from "react";
import type { Transfer } from "../transfers";
import { formatBytes } from "../format";
import { XIcon, CopyIcon, CheckIcon, ReceiveIcon } from "../icons";
import { onFileDragStart } from "../dragOut";
import { DownloadLink } from "./DownloadLink";
import { detectPreviewKind, type PreviewKind } from "../previewKind";

const MAX_TEXT_PREVIEW_BYTES = 1024 * 1024;
const HEAD_SNIFF_BYTES = 4096;

// Re-encode any image blob to PNG (via a canvas), the format the clipboard
// accepts most reliably across browsers.
function toPng(blob: Blob): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      c.getContext("2d")?.drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error("encode failed"))), "image/png");
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("load failed"));
    };
    img.src = url;
  });
}

export function FilePreview({ transfer, onClose }: { transfer: Transfer; onClose: () => void }) {
  const [kind, setKind] = useState<PreviewKind | "loading">("loading");
  const [text, setText] = useState<string | null>(null);
  const [mediaUrl, setMediaUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const blob = transfer.blob;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setKind("loading");
    setText(null);
    if (!blob) {
      setKind("none");
      return;
    }
    void (async () => {
      try {
        const head = new Uint8Array(await blob.slice(0, HEAD_SNIFF_BYTES).arrayBuffer());
        const detected = detectPreviewKind(transfer.mimeType, transfer.name, head);
        if (cancelled) return;
        setKind(detected);
        if (detected === "text") {
          const preview = await blob.slice(0, MAX_TEXT_PREVIEW_BYTES).text();
          if (!cancelled) {
            setText(blob.size > MAX_TEXT_PREVIEW_BYTES ? `${preview}\n…` : preview);
          }
        }
      } catch {
        if (!cancelled) setKind("none");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [blob, transfer.mimeType, transfer.name]);

  // Media/PDF previews need an object URL; mint it only while this modal is
  // open and revoke it on close/change so URLs never accumulate.
  useEffect(() => {
    if (!blob || !(kind === "image" || kind === "video" || kind === "audio" || kind === "pdf")) {
      setMediaUrl(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    setMediaUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [blob, kind]);

  function copyText() {
    if (text == null) return;
    navigator.clipboard?.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  const canCopyImage =
    kind === "image" && typeof ClipboardItem !== "undefined" && !!navigator.clipboard?.write;

  async function copyImage() {
    if (!blob) return;
    try {
      // The clipboard is picky about image types; re-encode to PNG for reliability.
      const png = blob.type === "image/png" ? blob : await toPng(blob);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard image write unsupported / denied */
    }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="modal-title">
            <div className="file-name">{transfer.name}</div>
            <div className="file-sub">{formatBytes(transfer.size)}</div>
          </div>
          <div className="row-actions">
            {kind === "text" && (
              <button className="btn btn-ghost btn-sm" onClick={copyText}>
                {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />} Copy
              </button>
            )}
            {canCopyImage && (
              <button className="btn btn-ghost btn-sm" onClick={copyImage}>
                {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />} Copy
              </button>
            )}
            {blob && (
              <DownloadLink
                className="btn btn-ghost btn-sm"
                blob={blob}
                name={transfer.name}
                title="Download (or drag me to a folder)"
                draggable
                onDragStart={(e) => onFileDragStart(e, transfer)}
              >
                <ReceiveIcon size={14} /> Download
              </DownloadLink>
            )}
            <button className="icon-btn" onClick={onClose} title="Close">
              <XIcon size={18} />
            </button>
          </div>
        </div>

        <div className="modal-body">
          {kind === "loading" && (
            <div className="preview-loading">
              <p className="muted">Loading…</p>
            </div>
          )}
          {kind === "image" && mediaUrl && (
            <img
              className="preview-image"
              src={mediaUrl}
              alt={transfer.name}
              draggable
              onDragStart={(e) => onFileDragStart(e, transfer)}
            />
          )}
          {kind === "video" && mediaUrl && (
            <video className="preview-media" src={mediaUrl} controls />
          )}
          {kind === "audio" && mediaUrl && (
            <audio className="preview-media preview-audio" src={mediaUrl} controls />
          )}
          {kind === "pdf" && mediaUrl && (
            <iframe
              className="preview-pdf"
              src={mediaUrl}
              title={transfer.name}
              sandbox=""
              referrerPolicy="no-referrer"
            />
          )}
          {kind === "text" && <pre className="preview-text">{text ?? "Loading…"}</pre>}
          {kind === "none" && (
            <div className="preview-none">
              <p className="muted">No preview available for this file type.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
