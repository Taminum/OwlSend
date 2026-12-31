// Security regression: sender-controlled folder paths must never escape the
// destination root (traversal, absolute paths, drive letters, ADS/colon, NUL,
// control characters, empty/dot segments, sibling-prefix roots).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const {
  sanitizeFileName,
  safeRelativeParts,
  resolveWithin,
  isInsideOrEqual,
} = require("../pathSafety.js");

test("safeRelativeParts accepts nested relative paths", () => {
  assert.deepEqual(safeRelativeParts("a.txt"), ["a.txt"]);
  assert.deepEqual(safeRelativeParts("folder/sub/deep.bin"), ["folder", "sub", "deep.bin"]);
  assert.deepEqual(safeRelativeParts("folder\\sub\\deep.bin"), ["folder", "sub", "deep.bin"]);
  assert.deepEqual(safeRelativeParts("unicode-имя/файл.txt"), ["unicode-имя", "файл.txt"]);
});

test("safeRelativeParts rejects traversal, absolute, drive-letter and control paths", () => {
  const bad = [
    "",
    ".",
    "..",
    "../x",
    "..\\x",
    "a/../b",
    "a/../../x",
    "a/./b",
    "a//b",
    "/etc/passwd",
    "\\Windows\\x",
    "C:\\Windows\\x",
    "c:relative",
    "a:b",
    "a\0b",
    "a/\x01b",
    "a\x1fb",
    null,
    undefined,
    42,
  ];
  for (const value of bad) {
    assert.equal(safeRelativeParts(value), null, `expected rejection for ${JSON.stringify(value)}`);
  }
});

test("resolveWithin keeps targets inside root and rejects escapes", () => {
  const root = path.resolve("owlsend-root");
  assert.equal(resolveWithin(root, ["a", "b.txt"]), path.join(root, "a", "b.txt"));
  assert.equal(resolveWithin(root, ["single.txt"]), path.join(root, "single.txt"));
  assert.equal(resolveWithin(root, ["..", "x"]), null);
  assert.equal(resolveWithin(root, ["a", "..", "..", "x"]), null);
  assert.equal(resolveWithin(root, []), null);
  assert.equal(resolveWithin(root, null), null);
});

test("isInsideOrEqual checks segment boundaries, not string prefixes", () => {
  const root = path.resolve("owlsend-root");
  assert.equal(isInsideOrEqual(root, root), true);
  assert.equal(isInsideOrEqual(root, path.join(root, "sub", "file.txt")), true);
  assert.equal(isInsideOrEqual(root, `${root}-evil/file.txt`), false);
  assert.equal(isInsideOrEqual(root, path.resolve(root, "..", "other")), false);
  assert.equal(isInsideOrEqual(root, ""), false);
  assert.equal(isInsideOrEqual(null, path.join(root, "a")), false);
});

test("sanitizeFileName strips path components, reserved chars and dot names", () => {
  assert.equal(sanitizeFileName("../../evil.txt"), "evil.txt");
  assert.equal(sanitizeFileName("folder/sub/file.txt"), "file.txt");
  assert.equal(sanitizeFileName("a<b>c:d|e?f*g"), "a_b_c_d_e_f_g");
  assert.equal(sanitizeFileName(".."), "file");
  assert.equal(sanitizeFileName("."), "file");
  assert.equal(sanitizeFileName(""), "file");
  assert.equal(sanitizeFileName("trailing... "), "trailing");
  assert.equal(sanitizeFileName("nul\0byte"), "nulbyte");
  assert.equal(sanitizeFileName("x".repeat(300)).length, 200);
});
