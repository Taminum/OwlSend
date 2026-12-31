import test from "node:test";
import assert from "node:assert/strict";
import {
  MANIFEST_SEQ,
  NAME_SEQ,
  buildAad,
  buildIv,
  decryptChunk,
  decryptEntryName,
  decryptManifestJson,
  deriveKey,
  encryptChunk,
  encryptEntryName,
  encryptManifestJson,
  entryNameSeq,
  randomNonce,
  randomSalt,
  toBase64,
  v2EntryChunkAad,
  v2EntryChunkIv,
  v2EntryNameAad,
  v2EntryNameIv,
  v2ManifestAad,
  v2ManifestIv,
  encryptName,
  decryptName,
} from "../src/crypto.ts";

async function expectReject(name: string, fn: () => Promise<unknown>) {
  try {
    await fn();
    assert.fail(`${name}: expected rejection`);
  } catch {
    assert.ok(true, name);
  }
}

test("v2 manifest encryption round-trips and binds transfer id", async () => {
  const key = await deriveKey("correct horse", randomSalt());
  const nonce = randomNonce();
  const json = JSON.stringify({ folderName: "секрет", entries: [{ id: "e0", relativePath: "секрет/a.txt", size: 5 }] });
  const ct = await encryptManifestJson(key, json, nonce, "transfer-1");
  assert.equal(await decryptManifestJson(key, ct, nonce, "transfer-1"), json);
  await expectReject("wrong transfer id", () => decryptManifestJson(key, ct, nonce, "transfer-2"));
  await expectReject("wrong key", async () => {
    const wrong = await deriveKey("wrong", randomSalt());
    return decryptManifestJson(wrong, ct, nonce, "transfer-1");
  });
  await expectReject("tampered ciphertext", () => {
    const bytes = Uint8Array.from(atob(ct), (c) => c.charCodeAt(0));
    bytes[bytes.length - 1] ^= 1;
    const bad = btoa(String.fromCharCode(...bytes));
    return decryptManifestJson(key, bad, nonce, "transfer-1");
  });
});

test("v2 entry names bind transfer, entry id and index", async () => {
  const key = await deriveKey("pass", randomSalt());
  const nonce = randomNonce();
  const enc = await encryptEntryName(key, "файл.txt", nonce, "t1", "e3", 3);
  assert.equal(await decryptEntryName(key, enc, nonce, "t1", "e3", 3), "файл.txt");
  await expectReject("wrong index", () => decryptEntryName(key, enc, nonce, "t1", "e3", 4));
  await expectReject("wrong entry id", () => decryptEntryName(key, enc, nonce, "t1", "e4", 3));
  await expectReject("wrong transfer", () => decryptEntryName(key, enc, nonce, "t2", "e3", 3));
});

test("v2 IV space is disjoint across manifest, names and all entries' chunks", () => {
  const nonce = randomNonce();
  const seen = new Set<string>();
  const add = (iv: Uint8Array) => {
    const key = toBase64(iv);
    assert.equal(seen.has(key), false, "duplicate IV");
    seen.add(key);
  };
  add(v2ManifestIv(nonce));
  add(v2EntryNameIv(nonce, 0));
  add(v2EntryNameIv(nonce, 1));
  // Entry 0 has 2 chunks, entry 1 has 1 chunk; global counters 0,1,2.
  add(v2EntryChunkIv(nonce, 0));
  add(v2EntryChunkIv(nonce, 1));
  add(v2EntryChunkIv(nonce, 2));
  // Legacy single-file name sentinel is distinct from v2 entry names and manifest.
  add(buildIv(nonce, NAME_SEQ));
  assert.notEqual(toBase64(v2ManifestIv(nonce)), toBase64(buildIv(nonce, NAME_SEQ)));
  assert.notEqual(entryNameSeq(0), entryNameSeq(1));
  assert.notEqual(entryNameSeq(0), MANIFEST_SEQ);
  assert.notEqual(entryNameSeq(0), NAME_SEQ);
});

test("v2 chunk AAD binds transfer, entry and per-entry seq; global IV prevents cross-entry reuse", async () => {
  const key = await deriveKey("pass", randomSalt());
  const nonce = randomNonce();
  const plain = new TextEncoder().encode("secret payload").buffer as ArrayBuffer;
  const iv = v2EntryChunkIv(nonce, 5);
  const aad = v2EntryChunkAad("t1", "e1", 2);
  const ct = await encryptChunk(key, plain, iv, aad);
  const pt = await decryptChunk(key, ct, iv, aad);
  assert.equal(new TextDecoder().decode(pt), "secret payload");
  await expectReject("wrong transfer in AAD", () => decryptChunk(key, ct, iv, v2EntryChunkAad("t2", "e1", 2)));
  await expectReject("wrong entry in AAD", () => decryptChunk(key, ct, iv, v2EntryChunkAad("t1", "e2", 2)));
  await expectReject("wrong seq in AAD", () => decryptChunk(key, ct, iv, v2EntryChunkAad("t1", "e1", 3)));
  await expectReject("wrong global IV", () => decryptChunk(key, ct, v2EntryChunkIv(nonce, 6), aad));
  // Two entries never share the same IV even at the same per-entry seq.
  const otherEntryCt = await encryptChunk(key, plain, v2EntryChunkIv(nonce, 2), v2EntryChunkAad("t1", "e2", 0));
  await expectReject("cross-entry splice with same seq", () => decryptChunk(key, otherEntryCt, iv, aad));
});

test("v2 manifest AAD uses the reserved manifest seq", () => {
  const nonce = randomNonce();
  assert.deepEqual(v2ManifestIv(nonce), buildIv(nonce, MANIFEST_SEQ));
  assert.deepEqual(v2ManifestAad("t1"), buildAad("t1", MANIFEST_SEQ));
  assert.deepEqual(v2EntryNameAad("t1", "e0", 0), buildAad("t1:e0", entryNameSeq(0)));
});

test("legacy v1 name encryption scheme is preserved", async () => {
  const key = await deriveKey("pass", randomSalt());
  const nonce = randomNonce();
  const enc = await encryptName(key, "legacy.bin", nonce, "file-id");
  assert.equal(await decryptName(key, enc, nonce, "file-id"), "legacy.bin");
  await expectReject("legacy wrong id", () => decryptName(key, enc, nonce, "other-id"));
});
