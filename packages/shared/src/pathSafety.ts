// Path validation and normalization for untrusted sender-supplied paths.
// The receiver treats every manifest entry, name and folderName as hostile:
// traversal, absolute paths, drive letters, control characters, Windows device
// names and trailing dots/spaces are rejected. The sender normalizes its own
// tree before building a manifest so cross-platform names still transfer.
import { TRANSFER_LIMITS } from "./transferLimits.js";

export type PathCheck = { ok: true; parts: string[] } | { ok: false; reason: string };

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_RE_G = /[\u0000-\u001f\u007f]/g;
const INVALID_WINDOWS_CHARS_RE = /[<>:"|?*]/;
const INVALID_WINDOWS_CHARS_RE_G = /[<>:"|?*]/g;
const RESERVED_WINDOWS_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export function isReservedWindowsName(segment: string): boolean {
  const stem = segment.split(".")[0].trim();
  return RESERVED_WINDOWS_RE.test(stem);
}

export function validatePathSegment(segment: string): string | null {
  if (typeof segment !== "string" || segment.length === 0) return "empty_segment";
  if (segment === "." || segment === "..") return "path_traversal";
  if (segment.length > TRANSFER_LIMITS.maxSegmentLength) return "segment_too_long";
  if (CONTROL_RE.test(segment)) return "control_char";
  if (INVALID_WINDOWS_CHARS_RE.test(segment)) return "invalid_char";
  if (segment.endsWith(".") || segment.endsWith(" ")) return "invalid_trailing";
  if (isReservedWindowsName(segment)) return "reserved_name";
  return null;
}

export interface RelativePathOptions {
  allowBackslash?: boolean;
  singleSegment?: boolean;
  maxDepth?: number;
  maxLength?: number;
}

export function checkRelativePath(relativePath: unknown, opts: RelativePathOptions = {}): PathCheck {
  if (typeof relativePath !== "string" || relativePath.length === 0) return { ok: false, reason: "invalid_path" };
  const maxLength = opts.maxLength ?? TRANSFER_LIMITS.maxPathLength;
  const maxDepth = opts.maxDepth ?? TRANSFER_LIMITS.maxDepth;
  if (relativePath.length > maxLength) return { ok: false, reason: "path_too_long" };
  if (CONTROL_RE.test(relativePath)) return { ok: false, reason: "control_char" };
  const allowBackslash = opts.allowBackslash === true;
  if (!allowBackslash && relativePath.includes("\\")) return { ok: false, reason: "invalid_separator" };
  if (/^[\\/]/.test(relativePath)) return { ok: false, reason: "absolute_path" };
  if (/^[a-zA-Z]:/.test(relativePath)) return { ok: false, reason: "drive_letter" };

  const parts = relativePath.split(allowBackslash ? /[\\/]/ : "/");
  if (parts.length === 0) return { ok: false, reason: "invalid_path" };
  if (parts.length > maxDepth) return { ok: false, reason: "too_deep" };
  if (opts.singleSegment && parts.length !== 1) return { ok: false, reason: "nested_path_not_allowed" };
  for (const part of parts) {
    const reason = validatePathSegment(part);
    if (reason) return { ok: false, reason };
  }
  return { ok: true, parts };
}

// Legacy-compatible helper used by the save paths (accepts both separators).
export function safeRelativeParts(relativePath: string): string[] | null {
  const res = checkRelativePath(relativePath, { allowBackslash: true });
  return res.ok ? res.parts : null;
}

export function sanitizeFileName(name: unknown, fallback = "file"): string {
  let base = String(name ?? "").replace(CONTROL_RE_G, "");
  base = base.split(/[\\/]/).pop() || "";
  base = base.replace(INVALID_WINDOWS_CHARS_RE_G, "_");
  base = base.trim().replace(/[. ]+$/g, "");
  if (!base || base === "." || base === "..") return fallback;
  if (isReservedWindowsName(base)) base = `_${base}`;
  if (base.length > TRANSFER_LIMITS.maxFolderNameLength) {
    base = base.slice(0, TRANSFER_LIMITS.maxFolderNameLength).trim().replace(/[. ]+$/g, "");
  }
  return base || fallback;
}

// Normalize one path segment the same way sanitizeFileName does, but keep it a
// usable directory/file name (no slashes involved because we split first).
export function normalizePathSegment(segment: string): string {
  let out = segment.replace(CONTROL_RE_G, "").replace(INVALID_WINDOWS_CHARS_RE_G, "_");
  out = out.trim().replace(/[. ]+$/g, "");
  if (!out || out === "." || out === "..") out = "_";
  if (isReservedWindowsName(out)) out = `_${out}`;
  if (out.length > TRANSFER_LIMITS.maxSegmentLength) {
    const ext = /\.[^.]{1,20}$/.exec(out)?.[0] ?? "";
    out = out.slice(0, TRANSFER_LIMITS.maxSegmentLength - ext.length) + ext;
  }
  return out;
}

// Case-insensitive, Unicode-normalized key used to detect name collisions
// (Windows and macOS filesystems are case-insensitive by default).
export function collisionKey(relativePath: string): string {
  return relativePath.normalize("NFC").toLowerCase();
}

export function sanitizeMimeType(mime: unknown): string {
  if (typeof mime !== "string") return "application/octet-stream";
  const trimmed = mime.trim().slice(0, 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/.test(trimmed)) {
    return "application/octet-stream";
  }
  return trimmed.toLowerCase();
}
