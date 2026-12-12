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
/** The state words of each G call in a round: four columns, then four diagonals. */
const G_LANES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 4, 8, 12],
  [1, 5, 9, 13],
  [2, 6, 10, 14],
  [3, 7, 11, 15],
  [0, 5, 10, 15],
  [1, 6, 11, 12],
  [2, 7, 8, 13],
  [3, 4, 9, 14],
];

const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;

const at = (words: ArrayLike<number>, i: number): number => words[i] ?? 0;

const rotr = (x: number, n: number): number => ((x >>> n) | (x << (32 - n))) >>> 0;

/** One round. A `Uint32Array` store wraps each sum modulo 2^32. */
const round = (s: Uint32Array, m: ArrayLike<number>): void => {
  G_LANES.forEach(([a, b, c, d], g) => {
    s[a] = at(s, a) + at(s, b) + at(m, 2 * g);
    s[d] = rotr(at(s, d) ^ at(s, a), 16);
    s[c] = at(s, c) + at(s, d);
    s[b] = rotr(at(s, b) ^ at(s, c), 12);
    s[a] = at(s, a) + at(s, b) + at(m, 2 * g + 1);
    s[d] = rotr(at(s, d) ^ at(s, a), 8);
    s[c] = at(s, c) + at(s, d);
    s[b] = rotr(at(s, b) ^ at(s, c), 7);
  });
};

interface Output {
  readonly cv: ReadonlyArray<number>;
  readonly block: Uint32Array;
  readonly blockLen: number;
  readonly counter: number;
  readonly flags: number;
}

/** The compression function. Returns all 16 output words. */
const compress = ({ cv, block, counter, blockLen, flags }: Output): Uint32Array => {
  const state = Uint32Array.of(
    ...cv,
    ...IV.slice(0, 4),
    counter,
    Math.floor(counter / 0x1_0000_0000),
    blockLen,
    flags,
  );
  let message: ArrayLike<number> = block;
  for (let r = 0; r < 7; r++) {
    round(state, message);
    const current = message;
    message = PERMUTATION.map((i) => at(current, i));
  }
  cv.forEach((word, i) => {
    state[i] = at(state, i) ^ at(state, i + 8);
    state[i + 8] = at(state, i + 8) ^ word;
  });
  return state;
};

/** Sixteen little-endian words of `length` bytes from `start`, zero-padded. */
const blockWords = (input: Uint8Array, start: number, length: number): Uint32Array => {
  const view = new DataView(new ArrayBuffer(BLOCK_LEN));
  new Uint8Array(view.buffer).set(input.subarray(start, start + length));
  return Uint32Array.from({ length: 16 }, (_, i) => view.getUint32(i * 4, true));
};

const chainingValue = (output: Output): ReadonlyArray<number> =>
  Array.from(compress(output).subarray(0, 8));

const rootBytes = (output: Output): Uint8Array => {
  const words = compress({ ...output, counter: 0, flags: output.flags | ROOT });
  const view = new DataView(new ArrayBuffer(32));
  words.subarray(0, 8).forEach((word, i) => view.setUint32(i * 4, word, true));
  return new Uint8Array(view.buffer);
};

/** The output node of one chunk: the last block, ready to compress as a CV or as the root. */
const chunkOutput = (input: Uint8Array, chunkIndex: number): Output => {
  const start = chunkIndex * CHUNK_LEN;
  const length = Math.min(CHUNK_LEN, input.length - start);
  const blocks = Math.max(1, Math.ceil(length / BLOCK_LEN));
  let cv: ReadonlyArray<number> = IV;
  for (let b = 0; b < blocks - 1; b++) {
    cv = chainingValue({
      cv,
      block: blockWords(input, start + b * BLOCK_LEN, BLOCK_LEN),
      blockLen: BLOCK_LEN,
      counter: chunkIndex,
      flags: b === 0 ? CHUNK_START : 0,
    });
  }
  const lastStart = (blocks - 1) * BLOCK_LEN;
  return {
    cv,
    block: blockWords(input, start + lastStart, length - lastStart),
    blockLen: length - lastStart,
    counter: chunkIndex,
    flags: (blocks === 1 ? CHUNK_START : 0) | CHUNK_END,
  };
};

/** The output node of the subtree that holds chunks `[from, from + count)`. */
const subtree = (input: Uint8Array, from: number, count: number): Output => {
  if (count === 1) return chunkOutput(input, from);
  // The left subtree holds the largest power of two of chunks that is less than `count`.
  const left = 2 ** (31 - Math.clz32(count - 1));
  return {
    cv: IV,
    block: Uint32Array.of(
      ...chainingValue(subtree(input, from, left)),
      ...chainingValue(subtree(input, from + left, count - left)),
    ),
    blockLen: BLOCK_LEN,
    counter: 0,
    flags: PARENT,
  };
};

/** BLAKE3-256 of the bytes: the first 32 bytes of the default output. */
export const blake3 = (input: Uint8Array): Uint8Array =>
  rootBytes(subtree(input, 0, Math.max(1, Math.ceil(input.length / CHUNK_LEN))));

export const blake3HexOfBytes = (input: Uint8Array): string =>
  Buffer.from(blake3(input)).toString("hex");

/** BLAKE3-256 of a string's UTF-8 bytes, as 64 hex characters. */
export const blake3Hex = (text: string): string => blake3HexOfBytes(Buffer.from(text, "utf8"));
