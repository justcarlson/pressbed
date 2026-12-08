/**
 * BLAKE3-256, hash mode, in plain TypeScript.
 *
 * This exists for one job: Cloudflare Pages Direct Upload names each asset by
 * `blake3(base64(bytes) + extension)`, cut to 32 hex characters. That name is a CDN content
 * address. It is not a security control, and nothing in Pressbed uses it for encryption, signing
 * or integrity. All E2EE and signing code uses WebCrypto and `node:crypto` (see `crypto.ts`).
 *
 * Checked against the official BLAKE3 test vectors in `test/blake3.test.ts`.
 */

const IV: ReadonlyArray<number> = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
const PERMUTATION: ReadonlyArray<number> = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];

const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;

const rotr = (x: number, n: number): number => ((x >>> n) | (x << (32 - n))) >>> 0;

const mix = (
  state: Uint32Array,
  a: number,
  b: number,
  c: number,
  d: number,
  mx: number,
  my: number,
): void => {
  state[a] = ((state[a] ?? 0) + (state[b] ?? 0) + mx) >>> 0;
  state[d] = rotr((state[d] ?? 0) ^ (state[a] ?? 0), 16);
  state[c] = ((state[c] ?? 0) + (state[d] ?? 0)) >>> 0;
  state[b] = rotr((state[b] ?? 0) ^ (state[c] ?? 0), 12);
  state[a] = ((state[a] ?? 0) + (state[b] ?? 0) + my) >>> 0;
  state[d] = rotr((state[d] ?? 0) ^ (state[a] ?? 0), 8);
  state[c] = ((state[c] ?? 0) + (state[d] ?? 0)) >>> 0;
  state[b] = rotr((state[b] ?? 0) ^ (state[c] ?? 0), 7);
};

const round = (state: Uint32Array, m: Uint32Array): void => {
  const w = (i: number): number => m[i] ?? 0;
  mix(state, 0, 4, 8, 12, w(0), w(1));
  mix(state, 1, 5, 9, 13, w(2), w(3));
  mix(state, 2, 6, 10, 14, w(4), w(5));
  mix(state, 3, 7, 11, 15, w(6), w(7));
  mix(state, 0, 5, 10, 15, w(8), w(9));
  mix(state, 1, 6, 11, 12, w(10), w(11));
  mix(state, 2, 7, 8, 13, w(12), w(13));
  mix(state, 3, 4, 9, 14, w(14), w(15));
};

/** The compression function. Returns all 16 output words. */
const compress = (
  cv: ReadonlyArray<number>,
  block: Uint32Array,
  counter: number,
  blockLen: number,
  flags: number,
): Uint32Array => {
  const state = new Uint32Array(16);
  for (let i = 0; i < 8; i++) state[i] = cv[i] ?? 0;
  for (let i = 0; i < 4; i++) state[8 + i] = IV[i] ?? 0;
  state[12] = counter >>> 0;
  state[13] = Math.floor(counter / 0x1_0000_0000) >>> 0;
  state[14] = blockLen;
  state[15] = flags;
  let message = Uint32Array.from(block);
  for (let r = 0; r < 7; r++) {
    round(state, message);
    if (r < 6) {
      const next = new Uint32Array(16);
      for (let i = 0; i < 16; i++) next[i] = message[PERMUTATION[i] ?? 0] ?? 0;
      message = next;
    }
  }
  for (let i = 0; i < 8; i++) {
    state[i] = ((state[i] ?? 0) ^ (state[i + 8] ?? 0)) >>> 0;
    state[i + 8] = ((state[i + 8] ?? 0) ^ (cv[i] ?? 0)) >>> 0;
  }
  return state;
};

const blockWords = (input: Uint8Array, start: number, length: number): Uint32Array => {
  const words = new Uint32Array(16);
  for (let i = 0; i < length; i++) {
    const at = i >> 2;
    words[at] = ((words[at] ?? 0) | ((input[start + i] ?? 0) << (8 * (i & 3)))) >>> 0;
  }
  return words;
};

interface Output {
  readonly cv: ReadonlyArray<number>;
  readonly block: Uint32Array;
  readonly blockLen: number;
  readonly counter: number;
  readonly flags: number;
}

const chainingValue = (output: Output): ReadonlyArray<number> =>
  Array.from(
    compress(output.cv, output.block, output.counter, output.blockLen, output.flags).subarray(0, 8),
  );

const rootBytes = (output: Output): Uint8Array => {
  const words = compress(output.cv, output.block, 0, output.blockLen, output.flags | ROOT);
  const out = new Uint8Array(32);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) view.setUint32(i * 4, words[i] ?? 0, true);
  return out;
};

/** The output node of one chunk: the last block, ready to compress as a CV or as the root. */
const chunkOutput = (input: Uint8Array, chunkIndex: number): Output => {
  const start = chunkIndex * CHUNK_LEN;
  const length = Math.min(CHUNK_LEN, input.length - start);
  const blocks = Math.max(1, Math.ceil(length / BLOCK_LEN));
  let cv: ReadonlyArray<number> = IV;
  for (let b = 0; b < blocks - 1; b++) {
    const flags = b === 0 ? CHUNK_START : 0;
    cv = Array.from(
      compress(
        cv,
        blockWords(input, start + b * BLOCK_LEN, BLOCK_LEN),
        chunkIndex,
        BLOCK_LEN,
        flags,
      ).subarray(0, 8),
    );
  }
  const lastStart = (blocks - 1) * BLOCK_LEN;
  const lastLen = length - lastStart;
  return {
    cv,
    block: blockWords(input, start + lastStart, lastLen),
    blockLen: lastLen,
    counter: chunkIndex,
    flags: (blocks === 1 ? CHUNK_START : 0) | CHUNK_END,
  };
};

const parentOutput = (left: ReadonlyArray<number>, right: ReadonlyArray<number>): Output => {
  const block = new Uint32Array(16);
  for (let i = 0; i < 8; i++) {
    block[i] = left[i] ?? 0;
    block[8 + i] = right[i] ?? 0;
  }
  return { cv: IV, block, blockLen: BLOCK_LEN, counter: 0, flags: PARENT };
};

/** The largest power of two that is less than `n`. Needs `n > 1`. */
const leftSize = (n: number): number => {
  let size = 1;
  while (size * 2 < n) size *= 2;
  return size;
};

/** The output node of the subtree that holds chunks `[from, from + count)`. */
const subtree = (input: Uint8Array, from: number, count: number): Output => {
  if (count === 1) return chunkOutput(input, from);
  const left = leftSize(count);
  return parentOutput(
    chainingValue(subtree(input, from, left)),
    chainingValue(subtree(input, from + left, count - left)),
  );
};

/** BLAKE3-256 of the bytes: the first 32 bytes of the default output. */
export const blake3 = (input: Uint8Array): Uint8Array => {
  const chunks = Math.max(1, Math.ceil(input.length / CHUNK_LEN));
  return rootBytes(subtree(input, 0, chunks));
};

export const blake3HexOfBytes = (input: Uint8Array): string =>
  Buffer.from(blake3(input)).toString("hex");

/** BLAKE3-256 of a string's UTF-8 bytes, as 64 hex characters. */
export const blake3Hex = (text: string): string => blake3HexOfBytes(Buffer.from(text, "utf8"));
