// Let a received file be dragged out of the app straight into an OS folder (or
// the desktop). Uses Chromium's "DownloadURL" drag protocol — supported in
// Chrome/Edge and the Electron desktop shell; a no-op elsewhere. The object URL
// is minted only for the drag and revoked shortly after the drop completes.
export function onFileDragStart(
  e: React.DragEvent,
  file: { blob?: Blob; name: string; mimeType?: string },
): void {
  if (!file.blob) return;
  const mime = file.mimeType || file.blob.type || "application/octet-stream";
  const url = URL.createObjectURL(file.blob);
  const href = new URL(url, window.location.href).href;
  try {
    e.dataTransfer.setData("DownloadURL", `${mime}:${file.name}:${href}`);
    e.dataTransfer.effectAllowed = "copy";
  } catch {
    /* older browsers: drag-out just won't start */
  }
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
