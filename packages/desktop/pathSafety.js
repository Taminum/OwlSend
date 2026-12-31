// Path sanitization helpers for desktop file writes. Shared by the auto-save
// and native folder writers so a sender-controlled relative path can never
// escape the destination root (traversal, absolute paths, drive letters,
// alternate data streams, empty segments).
const path = require("node:path");

function sanitizeFileName(name, fallback = "file") {
  let base = String(name ?? "").replace(/[\u0000-\u001f]/g, "");
  base = base.split(/[\\/]/).pop() || "";
  base = base.replace(/[<>:"|?*]/g, "_");
  base = base.trim().replace(/[. ]+$/g, "");
  if (!base || base === "." || base === "..") return fallback;
  if (base.length > 200) base = base.slice(0, 200).trim();
  return base || fallback;
}

// Split a sender-supplied relative path into safe segments. Returns null for
// anything suspicious: absolute paths, drive letters / colons, NUL and control
// characters, and empty, "." or ".." segments.
function safeRelativeParts(relativePath) {
  if (typeof relativePath !== "string" || relativePath.length === 0) return null;
  if (relativePath.includes("\0")) return null;
  if (/^[\\/]/.test(relativePath) || /^[a-zA-Z]:/.test(relativePath)) return null;
  const parts = relativePath.split(/[\\/]/);
  if (parts.length === 0) return null;
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") return null;
    if (/[\u0000-\u001f]/.test(part)) return null;
    if (part.includes(":")) return null;
  }
  return parts;
}

// Resolve parts under root and verify the result stays inside root. path.relative
// is used (not a string prefix check) so sibling dirs like "DownloadsEvil" that
// share a prefix with "Downloads" are rejected too.
function resolveWithin(root, parts) {
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(resolvedRoot, ...parts);
  const rel = path.relative(resolvedRoot, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return target;
}

function isInsideOrEqual(root, target) {
  if (typeof root !== "string" || !root || typeof target !== "string" || !target) return false;
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

module.exports = { sanitizeFileName, safeRelativeParts, resolveWithin, isInsideOrEqual };
