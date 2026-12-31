// Room-code generation: CSPRNG-backed, unambiguous alphabet, rejection sampling.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  generateRoomCode,
  isValidRoomCode,
} from "../src/roomCode.ts";

test("generates codes of the expected length and alphabet", () => {
  for (let i = 0; i < 500; i++) {
    const code = generateRoomCode();
    assert.equal(code.length, ROOM_CODE_LENGTH);
    assert.match(code, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]+$/);
    assert.ok(isValidRoomCode(code));
  }
});

test("codes are not constant across calls", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 100; i++) seen.add(generateRoomCode());
  assert.ok(seen.size > 90, `only ${seen.size} unique codes out of 100`);
});

test("supports custom lengths and rejects invalid ones", () => {
  assert.equal(generateRoomCode(4).length, 4);
  assert.equal(generateRoomCode(16).length, 16);
  assert.throws(() => generateRoomCode(0), RangeError);
  assert.throws(() => generateRoomCode(-1), RangeError);
  assert.throws(() => generateRoomCode(1.5), RangeError);
});

test("validates room codes case-insensitively", () => {
  const code = generateRoomCode();
  assert.ok(isValidRoomCode(code.toLowerCase()));
  assert.ok(!isValidRoomCode("00000000"));
  assert.ok(!isValidRoomCode("SHORT"));
  assert.ok(!isValidRoomCode(`${code}X`));
});

test("uses rejection sampling so the mapping is unbiased", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  let call = 0;
  const fake = {
    getRandomValues<T extends ArrayBufferView>(array: T): T {
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      call += 1;
      if (call === 1) {
        // All bytes are above the unbiased limit and must be discarded.
        bytes.fill(255);
      } else {
        // Accepted values map straight onto the alphabet from the start.
        for (let i = 0; i < bytes.length; i++) bytes[i] = i % 248;
      }
      return array;
    },
  };
  Object.defineProperty(globalThis, "crypto", { value: fake, configurable: true });
  try {
    const code = generateRoomCode();
    assert.ok(call >= 2, "the rejected first batch must trigger another draw");
    assert.equal(code, ROOM_CODE_ALPHABET.slice(0, ROOM_CODE_LENGTH));
  } finally {
    if (original) Object.defineProperty(globalThis, "crypto", original);
  }
});

test("fails loudly when no secure RNG exists", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
  try {
    assert.throws(() => generateRoomCode(), /Secure random generator/);
  } finally {
    if (original) Object.defineProperty(globalThis, "crypto", original);
  }
});
