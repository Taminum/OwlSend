// Unambiguous alphabet: no 0/O, 1/l/I — avoids transcription errors when a code is read aloud or typed.
export const ROOM_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const ROOM_CODE_LENGTH = 8;

interface CryptoSource {
  getRandomValues<T extends ArrayBufferView>(array: T): T;
}

function getCrypto(): CryptoSource {
  const source = (globalThis as unknown as { crypto?: CryptoSource }).crypto;
  if (!source || typeof source.getRandomValues !== "function") {
    throw new Error("Secure random generator is unavailable");
  }
  return source;
}

const ALPHABET_SIZE = ROOM_CODE_ALPHABET.length;
// Rejection sampling: discard bytes at or above the largest multiple of the
// alphabet size (248 for 31 chars) so every character is equally likely.
const UNBIASED_LIMIT = 256 - (256 % ALPHABET_SIZE);

export function generateRoomCode(length: number = ROOM_CODE_LENGTH): string {
  if (!Number.isInteger(length) || length <= 0) {
    throw new RangeError("Room code length must be a positive integer");
  }
  const cryptoSource = getCrypto();
  const bytes = new Uint8Array(length * 2);
  let code = "";
  while (code.length < length) {
    cryptoSource.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= UNBIASED_LIMIT) continue;
      code += ROOM_CODE_ALPHABET[byte % ALPHABET_SIZE];
      if (code.length === length) break;
    }
  }
  return code;
}

export function isValidRoomCode(code: string): boolean {
  if (code.length !== ROOM_CODE_LENGTH) return false;
  for (const char of code.toUpperCase()) {
    if (!ROOM_CODE_ALPHABET.includes(char)) return false;
  }
  return true;
}
