import { describe, expect, it } from "@effect/vitest";
import { blake3Hex, blake3HexOfBytes } from "../src/blake3.ts";

/** Official BLAKE3 vectors: input byte `i` is `i % 251`. Only the first 32 output bytes. */
const OFFICIAL: ReadonlyArray<readonly [number, string]> = [
  [0, "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"],
  [1, "2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213"],
  [64, "4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98"],
  [1024, "42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7"],
  [1025, "d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444"],
  [4096, "015094013f57a5277b59d8475c0501042c0b642e531b0a1c8f58d2163229e969"],
];

const vectorInput = (length: number): Uint8Array => Uint8Array.from({ length }, (_, i) => i % 251);

describe("blake3", () => {
  for (const [length, expected] of OFFICIAL) {
    it(`matches the official vector for ${length} bytes`, () => {
      expect(blake3HexOfBytes(vectorInput(length))).toBe(expected);
    });
  }

  it("hashes text as UTF-8 bytes", () => {
    expect(blake3Hex("")).toBe(OFFICIAL[0]?.[1]);
    expect(blake3Hex("é")).toBe(blake3HexOfBytes(Uint8Array.from([0xc3, 0xa9])));
  });

  it("changes when one bit of a multi-chunk input changes", () => {
    const base = vectorInput(5000);
    const flipped = Uint8Array.from(base);
    flipped[4999] = (flipped[4999] ?? 0) ^ 1;
    expect(blake3HexOfBytes(base)).not.toBe(blake3HexOfBytes(flipped));
  });
});
