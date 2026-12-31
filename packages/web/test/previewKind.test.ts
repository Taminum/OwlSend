// Security regression (B1): preview renderer selection is driven by a strict
// MIME allowlist AND the file's magic bytes, never by filename alone; active
// content (HTML/SVG) is shown as escaped text or not previewed at all.
import test from "node:test";
import assert from "node:assert/strict";
import { detectPreviewKind, sanitizeBlobMime } from "../src/previewKind.ts";

const enc = (text: string) => new TextEncoder().encode(text);
const html = enc('<html><body><script>window.__xss=1</script>hello</body></html>');
const svg = enc('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
const pdf = enc("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

test("HTML with a .pdf name and text/html MIME is previewed as text, not PDF", () => {
  assert.equal(detectPreviewKind("text/html", "evil.pdf", html), "text");
  assert.equal(detectPreviewKind("text/html; charset=utf-8", "x.pdf", html), "text");
});

test("PDF is only chosen for application/pdf with a real %PDF- signature", () => {
  assert.equal(detectPreviewKind("application/pdf", "doc.pdf", pdf), "pdf");
  assert.equal(detectPreviewKind("application/pdf", "doc.bin", pdf), "pdf");
  assert.equal(detectPreviewKind("application/pdf", "evil.pdf", html), "none");
  assert.equal(detectPreviewKind("application/octet-stream", "doc.pdf", pdf), "none");
  assert.equal(detectPreviewKind("text/plain", "doc.pdf", pdf), "text");
});

test("SVG and mismatched image types are never previewed as active content", () => {
  assert.equal(detectPreviewKind("image/svg+xml", "x.svg", svg), "none");
  assert.equal(detectPreviewKind("image/svg+xml", "x.png", svg), "none");
  assert.equal(detectPreviewKind("image/png", "x.png", html), "none");
  assert.equal(detectPreviewKind("image/png", "x.png", png), "image");
});

test("sanitizeBlobMime neutralizes active blob types", () => {
  assert.equal(sanitizeBlobMime("text/html"), "text/plain;charset=utf-8");
  assert.equal(sanitizeBlobMime("application/xhtml+xml"), "application/octet-stream");
  assert.equal(sanitizeBlobMime("image/svg+xml"), "application/octet-stream");
  assert.equal(sanitizeBlobMime("text/html; charset=utf-8"), "text/plain;charset=utf-8");
  assert.equal(sanitizeBlobMime("application/pdf"), "application/pdf");
  assert.equal(sanitizeBlobMime("image/png"), "image/png");
  assert.equal(sanitizeBlobMime(undefined), "application/octet-stream");
  assert.equal(sanitizeBlobMime(null), "application/octet-stream");
});
