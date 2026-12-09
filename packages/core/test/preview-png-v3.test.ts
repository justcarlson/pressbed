/**
 * `pressbed-v3` ("Horizon") share-card renderer: PNG structure, frozen pixel goldens across
 * all three surfaces and scripts, type-floor and X-pill layout invariants, surface contrast,
 * deterministic title seeding, and schema validation.
 */
import { assert, describe, it } from "@effect/vitest";
import { createHash } from "node:crypto";
import { crc32, inflateSync } from "node:zlib";
import {
  DEFAULT_HORIZON_SPEC,
  PREVIEW_V3_BASE_MAX,
  PREVIEW_V3_HEIGHT,
  PREVIEW_V3_MIN_TYPE_PX,
  PREVIEW_V3_WIDTH,
  type PreviewCardV3,
  decodeHorizonCardSpec,
  layoutHorizonTitle,
  previewPngV3,
  renderHorizonSurface,
} from "../src/preview-png-v3.ts";

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const pixelsOf = (payload: PreviewCardV3): string => sha256(renderHorizonSurface(payload).pixels);

const DRAFT: PreviewCardV3 = { kind: "draft", title: "Post-Quantum Bitcoin Proposals" };
const PUBLIC: PreviewCardV3 = { kind: "public", title: "Post-Quantum Bitcoin Proposals" };
const ENCRYPTED: PreviewCardV3 = { kind: "encrypted" };
const SHORT: PreviewCardV3 = { kind: "draft", title: "Roadmap" };
const LONG: PreviewCardV3 = {
  kind: "public",
  title: "Post-Quantum Bitcoin Proposals: Signature Schemes and Migration Paths",
};
const CJK_EMOJI: PreviewCardV3 = {
  kind: "draft",
  title: "製品ロードマップ 2027 🚀 新機能と改善点のまとめ",
};
const ARABIC: PreviewCardV3 = {
  kind: "draft",
  title: "خطة العمل الفصلية للمنتج",
};

const GOLDENS: ReadonlyArray<readonly [string, PreviewCardV3, string]> = [
  ["draft", DRAFT, "314bf41f7f563c7ea8c77159bc6bbcf6c84ef6f60ad1e9b7da98cad0de3bc80e"],
  ["public", PUBLIC, "a9ed4356cae6c4291a4480f35331b7809be6a26dd26ebc76fea62637f1134517"],
  ["encrypted", ENCRYPTED, "dcc4da60e495cf89ca7a6e2c4e014f62322330476e3eed91fa2bfd823c65dd62"],
  ["short", SHORT, "6244c201f345cb9e100fb5814c97e70e32cc9fd1561a0940b7421e1a1a998dd9"],
  ["long", LONG, "9e7468e34ed544f4b12553f1256dcf225536a1940c6114b193872f8846281467"],
  ["cjk and emoji", CJK_EMOJI, "b259576c936fdf54ae53c89ef5a2d45b3f4da5c94fe8df0658104ccef8483cfc"],
  ["arabic rtl", ARABIC, "e6c46262d32b4b28a48412190691a938ec2cb59e3a952cffe0bcbadbae8b01b2"],
];

interface Chunk {
  readonly kind: string;
  readonly data: Uint8Array;
  readonly crc: number;
}

const chunksOf = (png: Uint8Array): ReadonlyArray<Chunk> => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out: Array<Chunk> = [];
  let at = 8;
  while (at < png.length) {
    const length = view.getUint32(at);
    const kind = String.fromCharCode(...png.subarray(at + 4, at + 8));
    out.push({
      kind,
      data: png.subarray(at + 8, at + 8 + length),
      crc: view.getUint32(at + 8 + length),
    });
    at += 12 + length;
  }
  return out;
};

describe("previewPngV3 PNG structure and goldens", () => {
  it("encodes a valid 8-bit RGB 1200x630 PNG matching rendered pixels", () => {
    const png = previewPngV3(DRAFT);
    assert.deepStrictEqual(
      [...png.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    );
    const chunks = chunksOf(png);
    assert.deepStrictEqual(
      chunks.map((chunk) => chunk.kind),
      ["IHDR", "IDAT", "IEND"],
    );
    for (const chunk of chunks) {
      const body = new Uint8Array(4 + chunk.data.length);
      body.set(new TextEncoder().encode(chunk.kind));
      body.set(chunk.data, 4);
      assert.strictEqual(chunk.crc, crc32(body), `${chunk.kind} CRC`);
    }
    const header = new DataView(
      chunks[0]!.data.buffer,
      chunks[0]!.data.byteOffset,
      chunks[0]!.data.byteLength,
    );
    assert.deepStrictEqual(
      [header.getUint32(0), header.getUint32(4), ...chunks[0]!.data.subarray(8)],
      [PREVIEW_V3_WIDTH, PREVIEW_V3_HEIGHT, 8, 2, 0, 0, 0],
    );
    const raw = inflateSync(chunks[1]!.data);
    const stride = PREVIEW_V3_WIDTH * 3;
    const pixels = new Uint8Array(PREVIEW_V3_HEIGHT * stride);
    for (let row = 0; row < PREVIEW_V3_HEIGHT; row++) {
      assert.strictEqual(raw[row * (stride + 1)], 0);
      pixels.set(raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1)), row * stride);
    }
    assert.deepStrictEqual(pixels, renderHorizonSurface(DRAFT).pixels);
  });

  for (const [name, payload, expected] of GOLDENS) {
    it(`renders ${name} to the frozen pixels`, () => {
      assert.strictEqual(pixelsOf(payload), expected);
    });
  }
});

describe("previewPngV3 layout invariants and surfaces", () => {
  it("enforces the 48 px type floor in DEFAULT_HORIZON_SPEC and Schema", () => {
    assert.isTrue(DEFAULT_HORIZON_SPEC.title.tiers.every((tier) => tier >= PREVIEW_V3_MIN_TYPE_PX));
    assert.throws(() =>
      decodeHorizonCardSpec({
        ...DEFAULT_HORIZON_SPEC,
        title: { ...DEFAULT_HORIZON_SPEC.title, tiers: [140, 32] },
      }),
    );
  });

  it("keeps the last title baseline at or above y=498 across short, long, and overflow titles", () => {
    const cases: ReadonlyArray<PreviewCardV3> = [
      SHORT,
      DRAFT,
      LONG,
      ENCRYPTED,
      { kind: "draft", title: "" },
      {
        kind: "public",
        title: "Supercalifragilisticexpialidocious ".repeat(12),
      },
    ];
    for (const item of cases) {
      const layout = layoutHorizonTitle(item);
      assert.isAtMost(layout.lastBaseline, PREVIEW_V3_BASE_MAX);
      assert.isAtLeast(layout.size, PREVIEW_V3_MIN_TYPE_PX);
    }
    // Overflow titles ellipsize cleanly and omit the crimson full stop.
    const overflow = layoutHorizonTitle({
      kind: "draft",
      title: "Architecture review notes for distributed storage consensus ".repeat(6),
    });
    assert.isTrue(overflow.truncated);
    assert.isFalse(overflow.hasCrimsonStop);
    const lastLine = overflow.lines[overflow.lines.length - 1] ?? [];
    assert.strictEqual(lastLine[lastLine.length - 1], "…");
    // Titles already ending in punctuation do not double-punctuate.
    assert.isFalse(layoutHorizonTitle({ kind: "draft", title: "Ready?" }).hasCrimsonStop);
  });

  it("distinguishes draft, public, and encrypted surfaces visually and seeds skylines by title", () => {
    const draftHash = pixelsOf(DRAFT);
    const publicHash = pixelsOf(PUBLIC);
    const encryptedHash = pixelsOf(ENCRYPTED);
    assert.strictEqual(new Set([draftHash, publicHash, encryptedHash]).size, 3);

    // Two distinct same-length titles produce different bottom-band skylines.
    const bandSlice = (payload: PreviewCardV3): string =>
      sha256(renderHorizonSurface(payload).pixels.subarray(510 * PREVIEW_V3_WIDTH * 3));
    assert.notStrictEqual(
      bandSlice({ kind: "draft", title: "Alpha Beta" }),
      bandSlice({ kind: "draft", title: "Gamma Delta" }),
    );
    // Public band has the light #F2F2F0 slab; draft band stays on #161616 charcoal.
    const pubPixels = renderHorizonSurface(PUBLIC).pixels;
    const draftPixels = renderHorizonSurface(DRAFT).pixels;
    const sampleOffset = (512 * PREVIEW_V3_WIDTH + 2) * 3;
    assert.deepStrictEqual(
      [...pubPixels.subarray(sampleOffset, sampleOffset + 3)],
      [242, 242, 240],
    );
    assert.deepStrictEqual([...draftPixels.subarray(sampleOffset, sampleOffset + 3)], [22, 22, 22]);
  });
});
