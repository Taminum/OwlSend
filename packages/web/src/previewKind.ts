// Decides how (if at all) a received file may be previewed. The sender controls
// both the declared MIME type and the filename, so neither is trusted on its
// own: a rich renderer (PDF/image/video/audio) is only chosen when the declared
// MIME type is on a strict allowlist AND the actual bytes match that family.
// Everything else is either shown as escaped plain text or not previewed.

export type PreviewKind = "image" | "video" | "audio" | "text" | "pdf" | "none";

const TEXT_EXT = /\.(txt|md|markdown|json|csv|log|xml|ya?ml|ini|conf|sh|js|ts|css|html?)$/i;

// SVG is deliberately absent: it is active content and could carry scripts.
export const SAFE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
]);

export const SAFE_VIDEO_MIMES = new Set([
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
]);

export const SAFE_AUDIO_MIMES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/webm",
  "audio/mp4",
  "audio/aac",
  "audio/flac",
  "audio/x-flac",
  "audio/opus",
]);

type Sniff =
  | "pdf"
  | "png"
  | "jpeg"
  | "gif"
  | "webp"
  | "bmp"
  | "avif"
  | "isobmff"
  | "webm"
  | "ogg"
  | "wav"
  | "mp3"
  | "aac"
  | "flac"
  | "unknown";

function bytesEqual(head: Uint8Array, offset: number, sig: number[]): boolean {
  if (head.length < offset + sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (head[offset + i] !== sig[i]) return false;
  return true;
}

function ascii(head: Uint8Array, offset: number, len: number): string {
  if (head.length < offset + len) return "";
  let out = "";
  for (let i = 0; i < len; i++) out += String.fromCharCode(head[offset + i]);
  return out;
}

export function sniffBytes(head: Uint8Array): Sniff {
  if (ascii(head, 0, 5) === "%PDF-") return "pdf";
  if (bytesEqual(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (bytesEqual(head, 0, [0xff, 0xd8, 0xff])) return "jpeg";
  const gif = ascii(head, 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") return "gif";
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WEBP") return "webp";
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WAVE") return "wav";
  if (ascii(head, 0, 2) === "BM") return "bmp";
  if (ascii(head, 4, 4) === "ftyp") {
    const brand = ascii(head, 8, 4);
    if (brand === "avif" || brand === "avis") return "avif";
    return "isobmff";
  }
  if (bytesEqual(head, 0, [0x1a, 0x45, 0xdf, 0xa3])) return "webm";
  if (ascii(head, 0, 4) === "OggS") return "ogg";
  if (ascii(head, 0, 3) === "ID3") return "mp3";
  if (
    bytesEqual(head, 0, [0xff, 0xfb]) ||
    bytesEqual(head, 0, [0xff, 0xf3]) ||
    bytesEqual(head, 0, [0xff, 0xf2])
  ) {
    return "mp3";
  }
  if (bytesEqual(head, 0, [0xff, 0xf1]) || bytesEqual(head, 0, [0xff, 0xf9])) return "aac";
  if (ascii(head, 0, 4) === "fLaC") return "flac";
  return "unknown";
}

export function detectPreviewKind(
  declaredMime: string | undefined,
  name: string,
  head: Uint8Array,
): PreviewKind {
  const mime = (typeof declaredMime === "string" ? declaredMime : "").split(";")[0].trim().toLowerCase();
  const fileName = (typeof name === "string" ? name : "").toLowerCase();

  // Text is always rendered escaped as plain text, never as HTML/PDF, so it is
  // safe regardless of what the bytes turn out to be.
  if (mime.startsWith("text/")) return "text";

  const sniff = sniffBytes(head);

  // PDF only when the sender declared application/pdf AND the bytes really are
  // a PDF — never by filename. It is rendered in a sandboxed iframe.
  if (mime === "application/pdf") return sniff === "pdf" ? "pdf" : "none";

  if (SAFE_IMAGE_MIMES.has(mime)) {
    return sniff === "png" ||
      sniff === "jpeg" ||
      sniff === "gif" ||
      sniff === "webp" ||
      sniff === "bmp" ||
      sniff === "avif"
      ? "image"
      : "none";
  }
  if (SAFE_VIDEO_MIMES.has(mime)) {
    return sniff === "isobmff" || sniff === "webm" || sniff === "ogg" ? "video" : "none";
  }
  if (SAFE_AUDIO_MIMES.has(mime)) {
    return sniff === "mp3" ||
      sniff === "aac" ||
      sniff === "ogg" ||
      sniff === "wav" ||
      sniff === "flac" ||
      sniff === "isobmff" ||
      sniff === "webm"
      ? "audio"
      : "none";
  }
  if (TEXT_EXT.test(fileName)) return "text";
  return "none";
}

// The Blob type is what a blob: URL inherits if someone navigates straight to
// it, so never let a sender-chosen text/html or image/svg+xml type stick.
export function sanitizeBlobMime(mime: unknown): string {
  const raw = typeof mime === "string" ? mime.trim().toLowerCase() : "";
  const base = raw.split(";")[0].trim();
  if (base === "application/pdf") return "application/pdf";
  if (base.startsWith("text/")) return "text/plain;charset=utf-8";
  if (SAFE_IMAGE_MIMES.has(base) || SAFE_VIDEO_MIMES.has(base) || SAFE_AUDIO_MIMES.has(base)) {
    return base;
  }
  return "application/octet-stream";
}
