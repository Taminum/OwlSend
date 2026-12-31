import test from "node:test";
import assert from "node:assert/strict";
import {
  checkRelativePath,
  collisionKey,
  isReservedWindowsName,
  normalizePathSegment,
  safeRelativeParts,
  sanitizeFileName,
  sanitizeMimeType,
  validatePathSegment,
} from "../src/pathSafety.ts";
import { TRANSFER_LIMITS } from "../src/transferLimits.ts";

test("accepts normal nested paths, unicode and spaces", () => {
  for (const p of ["a.txt", "folder/sub/file.txt", "Отчёты 2026/файл с пробелами.txt", "a/b/c/d/e.bin", "фото/😀.png"]) {
    const r = checkRelativePath(p);
    assert.equal(r.ok, true, p);
  }
  assert.deepEqual(safeRelativeParts("a\\b\\c.txt"), ["a", "b", "c.txt"]);
});

test("rejects traversal, absolute paths, drive letters and backslashes", () => {
  const bad = [
    "../evil.txt",
    "a/../../evil.txt",
    "a/./b",
    "/etc/passwd",
    "\\\\server\\share\\x",
    "C:\\Windows\\x",
    "c:relative",
    "a\\b",
    "",
  ];
  for (const p of bad) {
    const r = checkRelativePath(p);
    assert.equal(r.ok, false, `expected reject: ${JSON.stringify(p)}`);
  }
  assert.equal(checkRelativePath("a\\b", { allowBackslash: true }).ok, true);
});

test("rejects control chars, invalid Windows chars, trailing dots/spaces, reserved names", () => {
  for (const seg of ["a\u0000b", "a\u001fb", "a\u007fb", "a<b", "a>b", "a:b", 'a"b', "a|b", "a?b", "a*b", "foo.", "foo ", "CON", "con.txt", "PRN", "aux", "NUL.log", "COM1", "lpt9", "COM10"]) {
    const expectedBad = !["COM10"].includes(seg);
    const res = validatePathSegment(seg);
    if (expectedBad) assert.notEqual(res, null, `expected invalid: ${JSON.stringify(seg)}`);
  }
  assert.equal(validatePathSegment("COM10"), null);
  assert.equal(validatePathSegment("con_sole"), null);
  assert.equal(isReservedWindowsName("CON.txt"), true);
  assert.equal(isReservedWindowsName("console.txt"), false);
});

test("enforces depth and length limits", () => {
  const deep = Array.from({ length: TRANSFER_LIMITS.maxDepth + 1 }, () => "a").join("/");
  assert.equal(checkRelativePath(deep).ok, false);
  const atLimit = Array.from({ length: TRANSFER_LIMITS.maxDepth }, () => "a").join("/");
  assert.equal(checkRelativePath(atLimit).ok, true);
  const long = "a".repeat(TRANSFER_LIMITS.maxPathLength + 1);
  assert.equal(checkRelativePath(long).ok, false);
  const longSeg = "a".repeat(TRANSFER_LIMITS.maxSegmentLength + 1);
  assert.equal(checkRelativePath(longSeg).ok, false);
});

test("singleSegment rejects nested paths", () => {
  assert.equal(checkRelativePath("a.txt", { singleSegment: true }).ok, true);
  assert.equal(checkRelativePath("dir/a.txt", { singleSegment: true }).ok, false);
});

test("collisionKey is case-insensitive and Unicode-normalized", () => {
  assert.equal(collisionKey("Café/File.TXT"), collisionKey("cafe\u0301/file.txt"));
  assert.notEqual(collisionKey("a.txt"), collisionKey("b.txt"));
});

test("sanitizeFileName strips paths and invalid chars", () => {
  assert.equal(sanitizeFileName("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFileName("a:b*c?.txt"), "a_b_c_.txt");
  assert.equal(sanitizeFileName("CON"), "_CON");
  assert.equal(sanitizeFileName("name. "), "name");
  assert.equal(sanitizeFileName(""), "file");
  assert.equal(sanitizeFileName("x".repeat(500)).length, TRANSFER_LIMITS.maxFolderNameLength);
});

test("normalizePathSegment fixes cross-platform names deterministically", () => {
  assert.equal(normalizePathSegment("a:b.txt"), "a_b.txt");
  assert.equal(normalizePathSegment("CON.txt"), "_CON.txt");
  assert.equal(normalizePathSegment("trail. "), "trail");
  assert.equal(normalizePathSegment("файл с пробелами.txt"), "файл с пробелами.txt");
});

test("sanitizeMimeType only accepts a strict MIME grammar", () => {
  assert.equal(sanitizeMimeType("text/plain"), "text/plain");
  assert.equal(sanitizeMimeType("image/png"), "image/png");
  assert.equal(sanitizeMimeType("text/html; charset=utf-8"), "application/octet-stream");
  assert.equal(sanitizeMimeType(undefined), "application/octet-stream");
  assert.equal(sanitizeMimeType("x".repeat(500)), "application/octet-stream");
});
