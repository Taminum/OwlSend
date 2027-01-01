import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Sha256, sha256Hex } from "../src/sha256.ts";

function nodeHex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

test("known SHA-256 vectors", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256Hex("hello world"), "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
  assert.equal(sha256Hex("привет мир"), nodeHex("привет мир"));
});

test("incremental updates match node:crypto across boundary lengths", () => {
  const sizes = [0, 1, 55, 56, 57, 63, 64, 65, 127, 128, 129, 255, 256, 257, 1000, 65536, 65537];
  for (const size of sizes) {
    const data = randomBytes(size);
    const oneShot = sha256Hex(new Uint8Array(data));
    assert.equal(oneShot, nodeHex(data), `one-shot size ${size}`);

    const split = new Sha256();
    const cuts = [0, Math.floor(size / 3), Math.floor((2 * size) / 3), size];
    for (let i = 0; i < cuts.length - 1; i++) {
      split.update(new Uint8Array(data.subarray(cuts[i], cuts[i + 1])));
    }
    assert.equal(split.digestHex(), nodeHex(data), `split size ${size}`);
  }
});

test("accepts ArrayBuffer and Uint8Array views with byteOffset", () => {
  const data = randomBytes(300);
  const view = new Uint8Array(data.buffer, data.byteOffset + 10, 100);
  const h1 = new Sha256().update(view).digestHex();
  const h2 = new Sha256().update(Uint8Array.from(data.subarray(10, 110)).buffer).digestHex();
  assert.equal(h1, nodeHex(data.subarray(10, 110)));
  assert.equal(h1, h2);
});

test("clone restores state at a checkpoint and continues independently", () => {
  const a = randomBytes(200);
  const b = randomBytes(150);
  const base = new Sha256().update(new Uint8Array(a));
  const branch = base.clone();
  base.update(new Uint8Array(b));
  const branch2 = branch.clone();
  branch2.update(new Uint8Array(b));
  const expected = createHash("sha256").update(a).update(b).digest("hex");
  assert.equal(base.digestHex(), expected);
  assert.equal(branch2.digestHex(), expected);
  assert.equal(branch.digestHex(), nodeHex(a));
});

test("finalized hash rejects further updates", () => {
  const h = new Sha256();
  h.update(new Uint8Array([1]));
  h.digestHex();
  assert.throws(() => h.update(new Uint8Array([2])));
  assert.throws(() => h.digest());
});
