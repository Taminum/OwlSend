import test from "node:test";
import assert from "node:assert/strict";
import {
  checkSendCompatibility,
  computeTransferDigest,
  expectedChunksForSize,
  localCapabilities,
  manifestIdentityDigest,
  negotiateProtocol,
  normalizeManifestForSend,
  ReceiveTracker,
  SendTracker,
  validateManifest,
  type NormalizedManifest,
} from "../src/transferCore.ts";
import { CHUNK_SIZE, TRANSFER_LIMITS } from "../src/transferLimits.ts";
import type { HelloMessage, ResumeRequestV2Message } from "../src/transferProtocol.ts";

function hello(overrides: Partial<HelloMessage> = {}): HelloMessage {
  return {
    type: "hello",
    protocol: 2,
    capabilities: localCapabilities(),
    ...overrides,
  };
}

function folderManifest(overrides: { entries?: any[]; dirs?: string[]; folderName?: string } = {}) {
  const res = validateManifest(
    {
      folderName: overrides.folderName ?? "docs",
      entries: overrides.entries ?? [
        { id: "e0", relativePath: "docs/a.txt", size: 5, mimeType: "text/plain" },
        { id: "e1", relativePath: "docs/Отчёты 2026/файл с пробелами.bin", size: CHUNK_SIZE + 10 },
      ],
      dirs: overrides.dirs ?? ["docs/empty"],
    },
    { kind: "folder" },
  );
  assert.equal(res.ok, true, res.ok ? "" : res.reason);
  return (res as { ok: true; value: NormalizedManifest }).value;
}

function fileManifest(name = "big.bin", size = 10) {
  const res = validateManifest(
    { folderName: "", entries: [{ id: "e0", relativePath: name, size, mimeType: "application/octet-stream" }], dirs: [] },
    { kind: "file" },
  );
  assert.equal(res.ok, true, res.ok ? "" : res.reason);
  return (res as { ok: true; value: NormalizedManifest }).value;
}

// --- Negotiation -----------------------------------------------------------

test("negotiation: no hello -> legacy; full v2 hello -> v2; partial v2 -> incompatible", () => {
  const local = localCapabilities();
  assert.equal(negotiateProtocol(local, null).ok && (negotiateProtocol(local, null) as any).mode, "legacy");
  const v2 = negotiateProtocol(local, hello());
  assert.equal(v2.ok, true);
  assert.equal((v2 as any).mode, "v2");
  assert.equal((v2 as any).capabilities.has("folder-encryption"), true);

  const old = negotiateProtocol(local, { type: "hello", protocol: 1, capabilities: [] });
  assert.equal((old as any).mode, "legacy");

  const missing = negotiateProtocol(local, hello({ capabilities: ["transfer-v2", "sha256"] }));
  assert.equal(missing.ok, false);
  assert.equal((missing as any).reason, "incompatible_peer_capabilities");

  const future = negotiateProtocol(local, hello({ protocol: 3 }));
  assert.equal((future as any).mode, "v2");

  assert.equal(negotiateProtocol(local, { type: "hello", protocol: 0, capabilities: [] }).ok, false);
  assert.equal(negotiateProtocol(local, { type: "hello", protocol: 2, capabilities: "nope" as any }).ok, false);
});

test("compatibility: legacy allows plain files/folders but fails closed for encrypted folders and huge manifests", () => {
  const caps = new Set(localCapabilities());
  const folder = folderManifest();
  const file = fileManifest();

  assert.deepEqual(checkSendCompatibility({ mode: "legacy", kind: "file", encrypted: true, manifest: file }), {
    ok: true,
    legacy: true,
  });
  assert.equal(checkSendCompatibility({ mode: "legacy", kind: "folder", encrypted: false, manifest: folder }).ok, true);
  const emptyFolder = folderManifest({ entries: [], dirs: ["docs/empty"] });
  const emptyLegacy = checkSendCompatibility({ mode: "legacy", kind: "folder", encrypted: false, manifest: emptyFolder });
  assert.equal(emptyLegacy.ok, false);
  assert.equal((emptyLegacy as any).reason, "legacy_empty_folder_unsupported");
  const encFolder = checkSendCompatibility({ mode: "legacy", kind: "folder", encrypted: true, manifest: folder });
  assert.equal(encFolder.ok, false);
  assert.equal((encFolder as any).reason, "legacy_peer_no_folder_encryption");

  const bigEntries = Array.from({ length: 3000 }, (_, i) => ({
    id: `e${i}`,
    relativePath: `folder/файл-${i}.txt`,
    size: 1,
  }));
  const big = validateManifest({ folderName: "folder", entries: bigEntries }, { kind: "folder" });
  assert.equal(big.ok, true);
  const tooBig = checkSendCompatibility({
    mode: "legacy",
    kind: "folder",
    encrypted: false,
    manifest: (big as any).value,
  });
  assert.equal(tooBig.ok, false);
  assert.equal((tooBig as any).reason, "legacy_manifest_too_large");

  assert.equal(checkSendCompatibility({ mode: "v2", capabilities: caps, kind: "folder", encrypted: true, manifest: folder }).ok, true);
  const noFolderEnc = new Set([...caps].filter((c) => c !== "folder-encryption"));
  const failEnc = checkSendCompatibility({ mode: "v2", capabilities: noFolderEnc, kind: "folder", encrypted: true, manifest: folder });
  assert.equal(failEnc.ok, false);
  assert.equal((failEnc as any).reason, "peer_lacks_folder_encryption");
  const noFolder = new Set([...caps].filter((c) => c !== "folder-manifest"));
  const failFolder = checkSendCompatibility({ mode: "v2", capabilities: noFolder, kind: "folder", encrypted: false, manifest: folder });
  assert.equal(failFolder.ok, false);
  assert.equal((failFolder as any).reason, "peer_lacks_folder_manifest");
  assert.equal(checkSendCompatibility({ mode: "incompatible", kind: "file", encrypted: false, manifest: file }).ok, false);
});

// --- Manifest validation ---------------------------------------------------

test("manifest validation accepts unicode, spaces, zero-byte files and empty dirs", () => {
  const m = validateManifest(
    {
      folderName: "Проект 2026",
      entries: [
        { id: "e0", relativePath: "Проект 2026/пустой.txt", size: 0 },
        { id: "e1", relativePath: "Проект 2026/вложенная/файл с пробелом.bin", size: 42, mimeType: "image/png" },
      ],
      dirs: ["Проект 2026/пустая папка"],
    },
    { kind: "folder" },
  );
  assert.equal(m.ok, true);
  if (!m.ok) return;
  assert.equal(m.value.totalFiles, 2);
  assert.equal(m.value.totalBytes, 42);
  assert.equal(m.value.folderName, "Проект 2026");
  assert.equal(m.value.dirs.length, 1);
});

test("manifest validation rejects malformed/hostile manifests", () => {
  const base = { folderName: "f", entries: [{ id: "e0", relativePath: "f/a.txt", size: 1 }], dirs: [] };
  const cases: [any, string][] = [
    [null, "invalid_manifest"],
    [{ ...base, entries: "nope" }, "invalid_entries"],
    [{ ...base, entries: [{ id: "e0", relativePath: "../evil", size: 1 }] }, "invalid_path:path_traversal"],
    [{ ...base, entries: [{ id: "e0", relativePath: "/etc/passwd", size: 1 }] }, "invalid_path:absolute_path"],
    [{ ...base, entries: [{ id: "e0", relativePath: "C:/x", size: 1 }] }, "invalid_path:drive_letter"],
    [{ ...base, entries: [{ id: "e0", relativePath: "f/a\\b", size: 1 }] }, "invalid_path:invalid_separator"],
    [{ ...base, entries: [{ id: "e0", relativePath: "f/CON.txt", size: 1 }] }, "invalid_path:reserved_name"],
    [{ ...base, entries: [{ id: "e0", relativePath: "f/a:b", size: 1 }] }, "invalid_path:invalid_char"],
    [{ ...base, entries: [{ id: "e0", relativePath: "f/trail.", size: 1 }] }, "invalid_path:invalid_trailing"],
    [{ ...base, entries: [{ id: "e0", relativePath: "f/a", size: -1 }] }, "invalid_size"],
    [{ ...base, entries: [{ id: "e0", relativePath: "f/a", size: 1.5 }] }, "invalid_size"],
    [{ ...base, entries: [{ id: "e0", relativePath: "f/a", size: TRANSFER_LIMITS.maxFileSize + 1 }] }, "invalid_size"],
    [{ ...base, entries: [{ id: "bad id!", relativePath: "f/a", size: 1 }] }, "invalid_entry_id"],
    [
      { ...base, entries: [{ id: "e0", relativePath: "f/a", size: 1 }, { id: "e0", relativePath: "f/b", size: 1 }] },
      "duplicate_entry_id",
    ],
    [
      { ...base, entries: [{ id: "e0", relativePath: "f/A.txt", size: 1 }, { id: "e1", relativePath: "f/a.txt", size: 1 }] },
      "name_collision",
    ],
    [
      { ...base, entries: [{ id: "e0", relativePath: "f/a", size: 1 }, { id: "e1", relativePath: "f/a/b", size: 1 }] },
      "path_conflict",
    ],
    [
      { ...base, entries: [{ id: "e0", relativePath: "f/a", size: 1 }], dirs: ["f/a"] },
      "name_collision",
    ],
    [{ ...base, entries: [{ id: "e0", relativePath: "f/a", size: 1 }], dirs: ["../escape"] }, "invalid_dir:path_traversal"],
    [{ ...base, entries: [] }, "empty_manifest"],
    [
      { ...base, entries: Array.from({ length: TRANSFER_LIMITS.maxEntries + 1 }, (_, i) => ({ id: `e${i}`, relativePath: `f/${i}`, size: 0 })) },
      "too_many_entries",
    ],
    [
      { ...base, entries: Array.from({ length: 2 }, (_, i) => ({ id: `e${i}`, relativePath: `f/${i}`, size: TRANSFER_LIMITS.maxTotalBytes })) },
      "total_size_too_large",
    ],
  ];
  for (const [input, expected] of cases) {
    const res = validateManifest(input, { kind: "folder" });
    assert.equal(res.ok, false, `expected fail for ${expected}`);
    if (!res.ok) assert.equal(res.reason, expected);
  }
  assert.equal(validateManifest({ folderName: "f", entries: [], dirs: [] }, { kind: "file" }).ok, false);
  assert.equal(
    validateManifest({ folderName: "", entries: [{ id: "e0", relativePath: "a/b.txt", size: 1 }], dirs: [] }, { kind: "file" }).ok,
    false,
  );
  assert.equal(
    validateManifest({ folderName: "", entries: [{ id: "e0", relativePath: "a.txt", size: 1 }], dirs: ["d"] }, { kind: "file" }).ok,
    false,
  );
});

test("sender normalization fixes cross-platform names and resolves collisions", () => {
  const res = normalizeManifestForSend(
    {
      folderName: "My:Folder",
      entries: [
        { relativePath: "My:Folder/a:b.txt", size: 1 },
        { relativePath: "My:Folder/a_b.txt", size: 2 },
        { relativePath: "My:Folder/CON.txt", size: 3 },
        { relativePath: "My:Folder/trail. ", size: 4 },
        { relativePath: "My:Folder/файл.txt", size: 5 },
      ],
      dirs: ["My:Folder/empty", "My:Folder/a_b.txt"],
    },
    "folder",
  );
  assert.equal(res.ok, true, res.ok ? "" : res.reason);
  if (!res.ok) return;
  const paths = res.manifest.entries.map((e) => e.relativePath);
  assert.equal(paths[0], "My_Folder/a_b.txt");
  assert.equal(paths[1], "My_Folder/a_b (1).txt");
  assert.equal(paths[2], "My_Folder/_CON.txt");
  assert.equal(paths[3], "My_Folder/trail");
  assert.equal(paths[4], "My_Folder/файл.txt");
  assert.equal(res.manifest.folderName, "My_Folder");
  assert.equal(res.manifest.entries[0].id, "e0");
  assert.equal(res.manifest.dirs.includes("My_Folder/a_b.txt"), false);
  assert.equal(res.manifest.dirs.includes("My_Folder/empty"), true);

  const tooDeep = normalizeManifestForSend(
    {
      folderName: "f",
      entries: [{ relativePath: Array.from({ length: TRANSFER_LIMITS.maxDepth + 1 }, () => "a").join("/"), size: 1 }],
    },
    "folder",
  );
  assert.equal(tooDeep.ok, false);
});

test("digests are deterministic and change with any metadata/hash tampering", () => {
  const m = folderManifest();
  assert.equal(m.identityDigest, manifestIdentityDigest(m));
  const tampered = { ...m, entries: m.entries.map((e, i) => (i === 0 ? { ...e, size: 6 } : e)) };
  assert.notEqual(manifestIdentityDigest(tampered), m.identityDigest);
  const reordered = { ...m, entries: [...m.entries].reverse() };
  assert.notEqual(manifestIdentityDigest(reordered), m.identityDigest);

  const hashes = { e0: "a".repeat(64), e1: "b".repeat(64) };
  const d1 = computeTransferDigest(m, hashes);
  assert.equal(d1, computeTransferDigest(m, { ...hashes }));
  assert.notEqual(d1, computeTransferDigest(m, { ...hashes, e0: "c".repeat(64) }));
  assert.notEqual(d1, computeTransferDigest({ ...m, dirs: [] }, hashes));
});

// --- ReceiveTracker --------------------------------------------------------

function receiveSetup(kind: "folder" | "file" = "file", size = CHUNK_SIZE + 100, encrypted = false) {
  const manifest = kind === "file" ? fileManifest("x.bin", size) : folderManifest();
  const tracker = new ReceiveTracker({ transferId: "t1", kind, manifest, encrypted });
  return { manifest, tracker };
}

function feedEntry(tracker: ReceiveTracker, id: string, size: number, opts: { encrypted?: boolean; stopAfterSeq?: number } = {}) {
  const start = tracker.startEntry(id);
  assert.equal(start.ok, true, start.ok ? "" : start.reason);
  const chunks = expectedChunksForSize(size);
  const hashParts: Uint8Array[] = [];
  let lastSeq = -1;
  for (let seq = 0; seq < chunks; seq++) {
    if (opts.stopAfterSeq !== undefined && seq > opts.stopAfterSeq) break;
    const offset = seq * CHUNK_SIZE;
    const length = Math.min(CHUNK_SIZE, size - offset);
    const payload = length + (opts.encrypted ? 16 : 0);
    const accepted = tracker.acceptChunk(id, seq, offset, length, payload);
    assert.equal(accepted.ok, true, accepted.ok ? "" : accepted.reason);
    const written = tracker.markWritten(id, seq, length);
    assert.equal(written.ok, true, written.ok ? "" : written.reason);
    hashParts.push(new Uint8Array(length).fill(seq & 0xff));
    lastSeq = seq;
  }
  return { chunks, lastSeq };
}

test("receive tracker: full entry flow verifies bytes, chunk count and hash", async () => {
  const { sha256Hex } = await import("../src/sha256.ts");
  const size = CHUNK_SIZE + 100;
  const { tracker, manifest } = receiveSetup("file", size);
  const start = tracker.startEntry("e0");
  assert.equal(start.ok, true);
  const chunks = expectedChunksForSize(size);
  const h = new (await import("../src/sha256.ts")).Sha256();
  for (let seq = 0; seq < chunks; seq++) {
    const offset = seq * CHUNK_SIZE;
    const length = Math.min(CHUNK_SIZE, size - offset);
    assert.equal(tracker.acceptChunk("e0", seq, offset, length, length).ok, true);
    const bytes = new Uint8Array(length).fill(seq);
    h.update(bytes);
    const w = tracker.markWritten("e0", seq, length);
    assert.equal(w.ok, true);
    if (w.ok) assert.equal(w.receivedBytes, Math.min(size, (seq + 1) * CHUNK_SIZE));
  }
  const digest = h.digestHex();
  const fin = tracker.finishEntry("e0", { sha256: digest, bytes: size, chunks }, digest);
  assert.equal(fin.ok, true);
  assert.equal(tracker.summary().allDone, true);
  const expectedDigest = computeTransferDigest(manifest, { e0: digest });
  assert.equal(tracker.verifyTransferEnd({ files: 1, bytes: size, digest: expectedDigest }).ok, true);
  assert.equal(tracker.verifyTransferEnd({ files: 1, bytes: size, digest: "0".repeat(64) }).ok, false);
  assert.equal(tracker.verifyTransferEnd({ files: 2, bytes: size, digest: expectedDigest }).ok, false);
  assert.equal(tracker.verifyTransferEnd({ files: 1, bytes: size + 1, digest: expectedDigest }).ok, false);
  void sha256Hex;
});

test("receive tracker: zero-byte entry completes with no chunks and empty hash", async () => {
  const { sha256Hex } = await import("../src/sha256.ts");
  const manifest = fileManifest("empty.txt", 0);
  const tracker = new ReceiveTracker({ transferId: "tz", kind: "file", manifest, encrypted: false });
  assert.equal(tracker.startEntry("e0").ok, true);
  assert.equal(tracker.acceptChunk("e0", 0, 0, 1, 1).ok, false);
  const emptyHash = sha256Hex(new Uint8Array(0));
  const fin = tracker.finishEntry("e0", { sha256: emptyHash, bytes: 0, chunks: 0 }, emptyHash);
  assert.equal(fin.ok, true);
  assert.equal(tracker.summary().allDone, true);
});

test("receive tracker: duplicates are idempotent, gaps/offsets/lengths/tampering fail closed", () => {
  const { tracker } = receiveSetup("file", 2 * CHUNK_SIZE);
  assert.equal(tracker.startEntry("e0").ok, true);
  // Chunk before markWritten is accepted; replay while in-flight is a duplicate.
  assert.deepEqual(tracker.acceptChunk("e0", 0, 0, CHUNK_SIZE, CHUNK_SIZE), {
    ok: true,
    duplicate: false,
    plainLength: CHUNK_SIZE,
    seq: 0,
  });
  assert.equal((tracker.acceptChunk("e0", 0, 0, CHUNK_SIZE, CHUNK_SIZE) as any).duplicate, true);
  assert.equal(tracker.acceptChunk("e0", 2, 2 * CHUNK_SIZE, CHUNK_SIZE, CHUNK_SIZE).ok, false); // gap
  assert.equal(tracker.acceptChunk("e0", 1, 0, CHUNK_SIZE, CHUNK_SIZE).ok, false); // wrong offset
  assert.equal(tracker.acceptChunk("e0", 1, CHUNK_SIZE, CHUNK_SIZE + 1, CHUNK_SIZE).ok, false); // wrong length
  assert.equal(tracker.acceptChunk("e0", 1, CHUNK_SIZE, CHUNK_SIZE, CHUNK_SIZE - 1).ok, false); // payload mismatch
  assert.equal(tracker.markWritten("e0", 1, CHUNK_SIZE).ok, false); // write out of order
  assert.equal(tracker.markWritten("e0", 0, CHUNK_SIZE).ok, true);
  assert.equal((tracker.acceptChunk("e0", 0, 0, CHUNK_SIZE, CHUNK_SIZE) as any).duplicate, true);
  assert.equal((tracker.acceptChunk("e0", 1, CHUNK_SIZE, CHUNK_SIZE, CHUNK_SIZE) as any).duplicate, false);
  assert.equal(tracker.markWritten("e0", 1, CHUNK_SIZE).ok, true);
  const badHash = tracker.finishEntry("e0", { sha256: "a".repeat(64), bytes: 2 * CHUNK_SIZE, chunks: 2 }, "b".repeat(64));
  assert.equal(badHash.ok, false);
  assert.equal((badHash as any).reason, "hash_mismatch");
  assert.equal(tracker.finishEntry("e0", { sha256: "b".repeat(64), bytes: 2 * CHUNK_SIZE, chunks: 3 }, "b".repeat(64)).ok, false);
  assert.equal(tracker.finishEntry("e0", { sha256: "b".repeat(64), bytes: 2 * CHUNK_SIZE - 1, chunks: 2 }, "b".repeat(64)).ok, false);
  assert.equal(tracker.finishEntry("e0", { sha256: "b".repeat(64), bytes: 2 * CHUNK_SIZE, chunks: 2 }, "b".repeat(64)).ok, true);
  assert.equal((tracker.acceptChunk("e0", 2, 2 * CHUNK_SIZE, 1, 1) as any).reason, "entry_already_done");
  assert.equal((tracker.startEntry("e0") as any).reason, "entry_already_done");
  assert.equal((tracker.acceptChunk("nope", 0, 0, 1, 1) as any).reason, "unknown_entry");
});

test("receive tracker: encrypted payloads must include the GCM tag length", () => {
  const { tracker } = receiveSetup("file", CHUNK_SIZE, true);
  assert.equal(tracker.startEntry("e0").ok, true);
  assert.equal(tracker.acceptChunk("e0", 0, 0, CHUNK_SIZE, CHUNK_SIZE).ok, false);
  assert.equal(tracker.acceptChunk("e0", 0, 0, CHUNK_SIZE, CHUNK_SIZE + 16).ok, true);
});

test("receive tracker: resume state reports done/partial/pending with durable contiguous offsets", () => {
  const folder = folderManifest({
    entries: [
      { id: "e0", relativePath: "docs/a.txt", size: 5 },
      { id: "e1", relativePath: "docs/b.bin", size: 2 * CHUNK_SIZE },
      { id: "e2", relativePath: "docs/c.bin", size: 10 },
    ],
  });
  const tracker = new ReceiveTracker({ transferId: "t1", kind: "folder", manifest: folder, encrypted: false });
  // e0 fully done.
  tracker.startEntry("e0");
  tracker.acceptChunk("e0", 0, 0, 5, 5);
  tracker.markWritten("e0", 0, 5);
  const h0 = "1".repeat(64);
  assert.equal(tracker.finishEntry("e0", { sha256: h0, bytes: 5, chunks: 1 }, h0).ok, true);
  // e1: chunk 0 accepted and written, chunk 1 accepted but NOT written yet.
  tracker.startEntry("e1");
  tracker.acceptChunk("e1", 0, 0, CHUNK_SIZE, CHUNK_SIZE);
  tracker.markWritten("e1", 0, CHUNK_SIZE);
  tracker.acceptChunk("e1", 1, CHUNK_SIZE, CHUNK_SIZE, CHUNK_SIZE);
  const resume = tracker.resumeEntries();
  assert.deepEqual(resume[0], { id: "e0", state: "done", fromSeq: 1, receivedBytes: 5, sha256: h0 });
  assert.deepEqual(resume[1], { id: "e1", state: "partial", fromSeq: 1, receivedBytes: CHUNK_SIZE });
  assert.deepEqual(resume[2], { id: "e2", state: "pending", fromSeq: 0, receivedBytes: 0 });
  // Once the in-flight write finishes, contiguous advances to the durable end.
  assert.equal(tracker.markWritten("e1", 1, CHUNK_SIZE).ok, true);
  assert.equal(tracker.resumeEntries()[1].fromSeq, 2);
});

// --- SendTracker -----------------------------------------------------------

function sendSetup(kind: "file" | "folder" = "folder") {
  const manifest = kind === "file" ? fileManifest("x.bin", CHUNK_SIZE + 1) : folderManifest({
    entries: [
      { id: "e0", relativePath: "docs/a.txt", size: 5 },
      { id: "e1", relativePath: "docs/b.bin", size: 2 * CHUNK_SIZE },
    ],
    dirs: ["docs/empty"],
  });
  const tracker = new SendTracker({
    transferId: "t1",
    kind,
    manifest,
    sourceKey: manifest.identityDigest,
    encrypted: false,
  });
  return { manifest, tracker };
}

function finishEntryOnSender(tracker: SendTracker, id: string, size: number, hash = "a".repeat(64)) {
  const chunks = expectedChunksForSize(size);
  assert.equal(tracker.beginEntry(id).ok, true);
  for (let seq = 0; seq < chunks; seq++) tracker.noteChunkSent(id, seq);
  assert.equal(tracker.noteFileEnd(id, { sha256: hash, bytes: size, chunks }).ok, true);
  return hash;
}

function receiptFor(tracker: SendTracker, id: string, hash: string, size: number) {
  return { type: "v2-entry-receipt" as const, protocol: 2 as const, transferId: "t1", id, ok: true, sha256: hash, bytes: size };
}

test("send tracker: receipts, transfer-end and transfer receipt verification", () => {
  const { tracker, manifest } = sendSetup();
  const h0 = finishEntryOnSender(tracker, "e0", 5, "a".repeat(64));
  assert.equal(tracker.noteReceipt("e0", receiptFor(tracker, "e0", h0, 5)).ok, true);
  assert.equal(tracker.getEntry("e0")?.phase, "verified");
  assert.equal(tracker.noteReceipt("e0", receiptFor(tracker, "e0", "b".repeat(64), 5)).ok, false);

  const h1 = finishEntryOnSender(tracker, "e1", 2 * CHUNK_SIZE, "c".repeat(64));
  // Transfer receipt before all entries verified fails.
  const early = {
    type: "v2-transfer-receipt" as const,
    protocol: 2 as const,
    transferId: "t1",
    ok: true,
    digest: computeTransferDigest(manifest, { e0: h0, e1: h1 }),
    files: 2,
    bytes: manifest.totalBytes,
  };
  assert.equal(tracker.verifyTransferReceipt(early).ok, false);
  assert.equal(tracker.noteReceipt("e1", receiptFor(tracker, "e1", h1, 2 * CHUNK_SIZE)).ok, true);
  const digest = computeTransferDigest(manifest, { e0: h0, e1: h1 });
  assert.equal(tracker.noteTransferEnd(digest).ok, true);
  assert.equal(tracker.noteTransferEnd("0".repeat(64)).ok, false);
  assert.equal(tracker.verifyTransferReceipt({ ...early, digest }).ok, true);
  assert.equal(tracker.verifyTransferReceipt({ ...early, digest, ok: false, reason: "bad" }).ok, false);
  assert.equal(tracker.verifyTransferReceipt({ ...early, digest: "0".repeat(64) }).ok, false);
  assert.equal(tracker.verifyTransferReceipt({ ...early, digest, files: 3 }).ok, false);
  assert.equal(tracker.verifyTransferReceipt({ ...early, digest, bytes: manifest.totalBytes + 1 }).ok, false);
  assert.equal(tracker.verifyTransferReceipt({ ...early, digest, transferId: "other" }).ok, false);
});

test("send tracker: resume decision accepts consistent state and refuses tampering/identity mismatch", () => {
  const { tracker, manifest } = sendSetup();
  // e0 sent + receipt verified; e1 partially sent (3 chunks of 4? size 2*CHUNK=2 chunks).
  const h0 = finishEntryOnSender(tracker, "e0", 5, "a".repeat(64));
  tracker.noteReceipt("e0", receiptFor(tracker, "e0", h0, 5));
  assert.equal(tracker.beginEntry("e1").ok, true);
  tracker.noteChunkSent("e1", 0);

  const baseReq: ResumeRequestV2Message = {
    type: "v2-resume-request",
    protocol: 2,
    transferId: "t1",
    sourceKey: manifest.identityDigest,
    kind: "folder",
    entries: [
      { id: "e0", state: "done", fromSeq: 1, receivedBytes: 5, sha256: h0 },
      { id: "e1", state: "partial", fromSeq: 1, receivedBytes: CHUNK_SIZE },
    ],
  };
  const ok = tracker.resumeDecision(baseReq);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual(ok.plan, [
      { id: "e0", index: 0, skip: true, fromSeq: 1 },
      { id: "e1", index: 1, skip: false, fromSeq: 1 },
    ]);
    tracker.applyResumePlan(ok.plan);
    assert.equal(tracker.getEntry("e0")?.phase, "verified");
    assert.equal(tracker.getEntry("e1")?.phase, "sending");
    assert.equal(tracker.getEntry("e1")?.nextSeq, 1);
    assert.equal(tracker.getEntry("e1")?.ackedSeq, 0);
  }

  // Wrong transfer / source / kind / entry list.
  assert.equal((tracker.resumeDecision({ ...baseReq, transferId: "t2" }) as any).reason, "transfer_mismatch");
  assert.equal((tracker.resumeDecision({ ...baseReq, sourceKey: "other" }) as any).reason, "source_mismatch");
  assert.equal((tracker.resumeDecision({ ...baseReq, kind: "file" }) as any).reason, "kind_mismatch");
  assert.equal((tracker.resumeDecision({ ...baseReq, entries: [baseReq.entries[0]] }) as any).reason, "entry_list_mismatch");
  assert.equal(
    (tracker.resumeDecision({ ...baseReq, entries: [{ ...baseReq.entries[0], id: "e9" }, baseReq.entries[1]] }) as any).reason,
    "unknown_resume_entry",
  );
  // Tampered done hash.
  assert.equal(
    (tracker.resumeDecision({ ...baseReq, entries: [{ ...baseReq.entries[0], sha256: "f".repeat(64) }, baseReq.entries[1]] }) as any).reason,
    "hash_mismatch",
  );
  // Partial ahead of what the sender ever sent.
  assert.equal(
    (tracker.resumeDecision({ ...baseReq, entries: [baseReq.entries[0], { ...baseReq.entries[1], fromSeq: 2 }] }) as any).reason,
    "resume_ahead_of_source",
  );
  // Invalid offsets.
  assert.equal(
    (tracker.resumeDecision({ ...baseReq, entries: [baseReq.entries[0], { ...baseReq.entries[1], fromSeq: 99 }] }) as any).reason,
    "invalid_from_seq",
  );
  assert.equal(
    (tracker.resumeDecision({ ...baseReq, entries: [baseReq.entries[0], { ...baseReq.entries[1], state: "pending", fromSeq: 1 }] }) as any).reason,
    "invalid_resume_offset",
  );
  // Receiver claims done for an entry the sender never finished.
  assert.equal(
    (
      tracker.resumeDecision({
        ...baseReq,
        entries: [baseReq.entries[0], { id: "e1", state: "done", fromSeq: 2, receivedBytes: 2 * CHUNK_SIZE, sha256: "c".repeat(64) }],
      }) as any
    ).reason,
    "inconsistent_resume_state",
  );
});

test("send tracker: receiver pending restarts an entry from zero; receiver partial after file-end resumes at offset", () => {
  const { tracker, manifest } = sendSetup();
  finishEntryOnSender(tracker, "e0", 5, "a".repeat(64));
  tracker.noteReceipt("e0", receiptFor(tracker, "e0", "a".repeat(64), 5));
  finishEntryOnSender(tracker, "e1", 2 * CHUNK_SIZE, "c".repeat(64));

  const req: ResumeRequestV2Message = {
    type: "v2-resume-request",
    protocol: 2,
    transferId: "t1",
    sourceKey: manifest.identityDigest,
    kind: "folder",
    entries: [
      { id: "e0", state: "done", fromSeq: 1, receivedBytes: 5, sha256: "a".repeat(64) },
      { id: "e1", state: "pending", fromSeq: 0, receivedBytes: 0 },
    ],
  };
  const d1 = tracker.resumeDecision(req);
  assert.equal(d1.ok, true);
  if (d1.ok) assert.deepEqual(d1.plan[1], { id: "e1", index: 1, skip: false, fromSeq: 0 });

  const req2 = { ...req, entries: [req.entries[0], { id: "e1", state: "partial", fromSeq: 2, receivedBytes: 2 * CHUNK_SIZE }] };
  const d2 = tracker.resumeDecision(req2 as ResumeRequestV2Message);
  assert.equal(d2.ok, true);
  if (d2.ok) assert.deepEqual(d2.plan[1], { id: "e1", index: 1, skip: false, fromSeq: 2 });
});

test("chunk count and expected chunk math", () => {
  assert.equal(expectedChunksForSize(0), 0);
  assert.equal(expectedChunksForSize(1), 1);
  assert.equal(expectedChunksForSize(CHUNK_SIZE), 1);
  assert.equal(expectedChunksForSize(CHUNK_SIZE + 1), 2);
});
