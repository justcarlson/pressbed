/**
 * `pressbed-v2` share-card renderer: PNG structure, pixel goldens, input handling (cap, NFC,
 * graphemes, wrap, truncation, Arabic shaping and bidi), emoji and Unifont fallback, and the
 * data-driven layout spec. The `classic-v1` goldens stay in `preview-png.test.ts`.
 */
import { assert, describe, it } from "@effect/vitest";
import { createHash } from "node:crypto";
import { crc32, inflateSync } from "node:zlib";
import {
  DEFAULT_CARD_LAYOUT_SPEC,
  PREVIEW_V2_HEIGHT,
  PREVIEW_V2_WIDTH,
  PreviewCardPayload,
  decodeCardLayoutSpec,
  previewPngV2,
  renderSurface,
} from "../src/preview-png-v2.ts";
import * as Text from "../src/preview-text-v2.ts";

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const pixelsOf = (payload: PreviewCardPayload) => sha256(renderSurface(payload).pixels);

const LATIN: PreviewCardPayload = {
  title: "Quarterly roadmap: platform reliability and the road to a faster release train",
  host: "docs.example.com",
  subtitle: "What shipped, what slipped, and what we plan next for the team.",
  versionLabel: "v12",
};
const SHORT: PreviewCardPayload = { title: "Roadmap", host: "127.0.0.1" };
const CJK_EMOJI: PreviewCardPayload = {
  title: "製品ロードマップ 2027 🚀 新機能と改善点のまとめ",
  host: "docs.example.jp",
  subtitle: "こんにちは世界 ✨ 今期の目標を共有します。",
  versionLabel: "v3",
};
const ARABIC: PreviewCardPayload = {
  title: "خطة العمل الفصلية للمنتج",
  host: "docs.example.com",
  subtitle: "ما تم إنجازه وما هو قادم",
  versionLabel: "v2",
};

const GOLDENS: ReadonlyArray<readonly [string, PreviewCardPayload, string]> = [
  ["latin", LATIN, "e64ef31543bd2678d016cebf9fa981f7bca9d9894a542c686f1727dc8ed36155"],
  ["short", SHORT, "1ececf97b457b4bb182e812f03e59a38bab50a48c8e4e33b10aa51451d441a86"],
  ["cjk and emoji", CJK_EMOJI, "358e6fdf6ae64a049b2bc360f05616691539e5235be470fd038ad624f17aa438"],
  ["arabic", ARABIC, "08e83df8cb523c7414d1b12dc4e2f0a6c58c8a0b68e0a5ac0935a8ea6b6da1f5"],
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

describe("previewPngV2 PNG encoding", () => {
  it("writes a valid 8-bit RGB 1200x630 PNG whose chunks and pixels check out", () => {
    const png = previewPngV2(LATIN);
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
      [PREVIEW_V2_WIDTH, PREVIEW_V2_HEIGHT, 8, 2, 0, 0, 0],
    );
    const raw = inflateSync(chunks[1]!.data);
    const stride = PREVIEW_V2_WIDTH * 3;
    assert.strictEqual(raw.length, PREVIEW_V2_HEIGHT * (stride + 1));
    const pixels = new Uint8Array(PREVIEW_V2_HEIGHT * stride);
    for (let row = 0; row < PREVIEW_V2_HEIGHT; row++) {
      assert.strictEqual(raw[row * (stride + 1)], 0, `row ${row} filter`);
      pixels.set(raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1)), row * stride);
    }
    assert.deepStrictEqual(pixels, renderSurface(LATIN).pixels);
  });

  it("is deterministic: the same payload gives the same bytes", () => {
    assert.strictEqual(sha256(previewPngV2(CJK_EMOJI)), sha256(previewPngV2(CJK_EMOJI)));
  });
});

describe("previewPngV2 pixel goldens", () => {
  for (const [name, payload, expected] of GOLDENS) {
    it(`draws the ${name} card to the frozen pixels`, () => {
      assert.strictEqual(pixelsOf(payload), expected);
    });
  }

  it("draws the locked Cobalt Framed card: frame, panel, mark, divider and version pill", () => {
    const surface = renderSurface(LATIN);
    const at = (x: number, y: number) => {
      const i = (y * surface.width + x) * 3;
      return [...surface.pixels.subarray(i, i + 3)];
    };
    assert.deepStrictEqual(at(4, 4), [9, 9, 11], "outside the frame");
    assert.deepStrictEqual(at(600, 21), [59, 130, 246], "cobalt frame, 3 px wide");
    assert.deepStrictEqual(at(600, 24), [17, 17, 19], "panel just inside the frame");
    assert.deepStrictEqual(at(600, 18), [9, 9, 11], "background just outside the frame");
    assert.deepStrictEqual(at(88, 104), [237, 237, 237], "pale brand mark");
    assert.deepStrictEqual(at(600, 500), [39, 39, 42], "divider");
    assert.deepStrictEqual(at(600, 520), [17, 17, 19], "quiet panel under the divider");
    // The version pill (fill 22,36,71) sits at the right end of the footer, and only with a label.
    const pill = (payload: PreviewCardPayload): number => {
      const px = renderSurface(payload).pixels;
      let count = 0;
      for (let y = 500; y < 600; y++) {
        for (let x = 856; x < 1116; x++) {
          const i = (y * surface.width + x) * 3;
          if (px[i] === 22 && px[i + 1] === 36 && px[i + 2] === 71) count++;
        }
      }
      return count;
    };
    assert.isAbove(pill(LATIN), 500);
    assert.strictEqual(pill({ ...LATIN, versionLabel: "" }), 0);
  });

  it("changes the pixels when the subtitle or the version label changes", () => {
    const plain = pixelsOf(SHORT);
    assert.notStrictEqual(pixelsOf({ ...SHORT, subtitle: "A plan" }), plain);
    assert.notStrictEqual(pixelsOf({ ...SHORT, versionLabel: "v2" }), plain);
    assert.strictEqual(pixelsOf({ ...SHORT, subtitle: "", versionLabel: "" }), plain);
  });

  it("ignores workspace and visibility, which the card never shows", () => {
    const extra = { ...SHORT, workspace: "Acme", visibility: "private" };
    assert.strictEqual(pixelsOf(extra), pixelsOf(SHORT));
  });
});

describe("previewPngV2 input handling", () => {
  it("caps raw strings at 2048 UTF-16 code units", () => {
    const base = "word ".repeat(600);
    assert.isAbove(base.length, Text.MAX_RAW_UNITS);
    assert.strictEqual(
      pixelsOf({ title: base, host: "h.test" }),
      pixelsOf({ title: base.slice(0, Text.MAX_RAW_UNITS), host: "h.test" }),
    );
    assert.isAtMost(Text.prepare(base).length, Text.MAX_RAW_UNITS);
  });

  it("drops a lone surrogate that the cap cuts, and never throws on broken input", () => {
    const cut = `${"a".repeat(Text.MAX_RAW_UNITS - 1)}😀`;
    assert.doesNotThrow(() => pixelsOf({ title: cut, host: "h.test" }));
    assert.doesNotThrow(() => pixelsOf({ title: "x\ud800y\udc00z", host: "\u0000‮" }));
    assert.doesNotThrow(() => pixelsOf({ title: "", host: "" }));
  });

  it("normalizes to NFC, so composed and decomposed text draw the same", () => {
    assert.strictEqual(
      pixelsOf({ title: "café au lait", host: "h.test" }),
      pixelsOf({ title: "café au lait", host: "h.test" }),
    );
  });

  it("collapses whitespace and strips control and bidi override characters", () => {
    assert.strictEqual(Text.cleanText("  a\t\tb\n c\u0007‮ d  "), "a b c d");
  });

  it("wraps by pixel width and never overfills a line", () => {
    const parts = Text.prepare(LATIN.title);
    for (const size of [84, 54]) {
      const wrapped = Text.wrapText(parts, "sans", size, 1024, 6);
      assert.isFalse(wrapped.truncated);
      assert.isAbove(wrapped.lines.length, 1);
      for (const line of wrapped.lines) {
        assert.isAtMost(Text.measuredWidth(line, "sans", size), 1024);
      }
      assert.strictEqual(wrapped.lines.map((line) => line.join("")).join(" "), parts.join(""));
    }
  });

  it("breaks a word that is wider than the line", () => {
    const parts = Text.prepare("x".repeat(200));
    const wrapped = Text.wrapText(parts, "sans", 60, 600, 10);
    assert.isAbove(wrapped.lines.length, 1);
    for (const line of wrapped.lines) {
      assert.isAtMost(Text.measuredWidth(line, "sans", 60), 600);
    }
  });

  it("truncates on a grapheme boundary with an ellipsis that still fits", () => {
    const flags = Text.prepare("🇯🇵".repeat(300));
    const wrapped = Text.wrapText(flags, "sans", 72, 1024, 3);
    assert.isTrue(wrapped.truncated);
    assert.strictEqual(wrapped.lines.length, 3);
    const last = wrapped.lines[2]!;
    assert.strictEqual(last[last.length - 1], "…");
    assert.isAtMost(Text.measuredWidth(last, "sans", 72), 1024);
    // Every part stays a whole grapheme: a flag is never cut into one regional indicator.
    for (const line of wrapped.lines) {
      for (const part of line) {
        assert.deepStrictEqual(Text.graphemes(part), [part]);
      }
    }
    const combining = Text.prepare("é̂".repeat(400));
    const cut = Text.ellipsize(combining, "sans", 72, 400);
    assert.deepStrictEqual(Text.graphemes(cut.join("")), cut);
  });

  it("picks a smaller title size for a long title and keeps three lines at most", () => {
    const long = { title: "A very long title ".repeat(40), host: "h.test" };
    assert.doesNotThrow(() => renderSurface(long));
    const raw = Text.wrapText(Text.prepare(long.title), "sans", 54, 1024, 3);
    assert.strictEqual(raw.lines.length, 3);
    assert.isTrue(raw.truncated);
  });
});

describe("previewPngV2 scripts", () => {
  it("shapes Arabic into presentation forms and reorders a mixed line", () => {
    const shaped = Text.shapeArabic("بيت");
    for (const char of shaped) {
      const cp = char.codePointAt(0) ?? 0;
      assert.isTrue(cp >= 0xfe70 && cp <= 0xfeff, `U+${cp.toString(16)} is a presentation form`);
    }
    assert.notStrictEqual(shaped, "بيت");
    const parts = Text.prepare("abc بيت 123");
    assert.isFalse(Text.isRightToLeft(parts));
    assert.isTrue(Text.isRightToLeft(Text.prepare("بيت abc")));
    const visual = Text.reorderLine(Text.prepare("abc بيت"), false);
    // The Arabic run reverses inside the left-to-right line; the Latin run keeps its order.
    assert.deepStrictEqual(visual.slice(0, 4), ["a", "b", "c", " "]);
    assert.deepStrictEqual(visual.slice(4), [...Text.prepare("بيت")].reverse());
  });

  it("keeps digit runs and their separators in order in a left-to-right line", () => {
    for (const text of [
      "127.0.0.1",
      "2026-12-05",
      "v1.2.3",
      "Q1 2026",
      "10:30 AM",
      "Pressbed 4.2.0 — خطة",
    ]) {
      const parts = Text.prepare(text);
      const visual = Text.reorderLine(parts, Text.isRightToLeft(parts));
      const expected = text.startsWith("Pressbed")
        ? ["Pressbed 4.2.0 — ", ...[...Text.prepare("خطة")].reverse()].join("")
        : text;
      assert.strictEqual(visual.join(""), expected);
    }
  });

  it("right-aligns a right-to-left title", () => {
    const surface = renderSurface({ title: "بيت", host: "h.test" });
    const left = DEFAULT_CARD_LAYOUT_SPEC.title.x;
    const right = left + DEFAULT_CARD_LAYOUT_SPEC.title.maxWidth;
    const bg = DEFAULT_CARD_LAYOUT_SPEC.panel.fill;
    let first = surface.width;
    let last = 0;
    for (let y = 176; y < 260; y++) {
      for (let x = left; x < right; x++) {
        const at = (y * surface.width + x) * 3;
        if (
          surface.pixels[at] !== bg[0] ||
          surface.pixels[at + 1] !== bg[1] ||
          surface.pixels[at + 2] !== bg[2]
        ) {
          first = Math.min(first, x);
          last = Math.max(last, x);
        }
      }
    }
    assert.isAbove(first, left + 300, "ink starts far from the left edge");
    assert.isAtMost(last, right);
    assert.isAbove(last, right - 40, "ink ends at the right edge");
  });

  it("falls back to Unifont for CJK and to a tofu box for an unmapped code point", () => {
    assert.strictEqual(Text.clusterOf("製", "sans").glyph.kind, "bitmap");
    assert.strictEqual(Text.clusterOf("A", "sans").glyph.kind, "sdf");
    assert.strictEqual(Text.clusterOf("A", "mono").glyph.kind, "sdf");
    assert.strictEqual(Text.clusterOf("\u{10FFFE}", "sans").glyph.kind, "bitmap");
  });

  it("draws color emoji from the sprite atlas", () => {
    assert.strictEqual(Text.clusterOf("🚀", "sans").glyph.kind, "emoji");
    const surface = renderSurface({ title: "🚀", host: "h.test" });
    // The rocket has warm pixels (red above blue); the panel and the text do not.
    let warm = 0;
    for (let y = 176; y < 290; y++) {
      for (let x = 84; x < 240; x++) {
        const at = (y * surface.width + x) * 3;
        if ((surface.pixels[at] ?? 0) > (surface.pixels[at + 2] ?? 0) + 60) warm++;
      }
    }
    assert.isAbove(warm, 200);
  });
});

describe("CardLayoutSpec", () => {
  it("accepts the default spec and rejects fields that are out of range", () => {
    assert.deepStrictEqual(
      decodeCardLayoutSpec(DEFAULT_CARD_LAYOUT_SPEC),
      DEFAULT_CARD_LAYOUT_SPEC,
    );
    assert.throws(() =>
      decodeCardLayoutSpec({ ...DEFAULT_CARD_LAYOUT_SPEC, background: [0, 0, 256] }),
    );
    assert.throws(() =>
      decodeCardLayoutSpec({
        ...DEFAULT_CARD_LAYOUT_SPEC,
        title: { ...DEFAULT_CARD_LAYOUT_SPEC.title, sizes: [] },
      }),
    );
    assert.throws(() => decodeCardLayoutSpec({ ...DEFAULT_CARD_LAYOUT_SPEC, width: 1.5 }));
  });

  it("lays the card out from data: a custom spec changes size and colors", () => {
    const spec = decodeCardLayoutSpec({
      ...DEFAULT_CARD_LAYOUT_SPEC,
      width: 600,
      height: 315,
      background: [200, 10, 10],
      panel: { ...DEFAULT_CARD_LAYOUT_SPEC.panel, inset: 8, radius: 12, fill: [250, 250, 250] },
      mark: { ...DEFAULT_CARD_LAYOUT_SPEC.mark, x: 40, y: 30, size: 32, radius: 8 },
      brand: { ...DEFAULT_CARD_LAYOUT_SPEC.brand, x: 84, baseline: 56, size: 17 },
      title: {
        ...DEFAULT_CARD_LAYOUT_SPEC.title,
        x: 40,
        top: 88,
        maxWidth: 512,
        sizes: [42, 36],
        color: [0, 0, 0],
      },
      contentBottom: 230,
      divider: { ...DEFAULT_CARD_LAYOUT_SPEC.divider, x: 40, y: 245, width: 512 },
      host: { ...DEFAULT_CARD_LAYOUT_SPEC.host, x: 40, baseline: 280, size: 15, maxWidth: 512 },
      version: { ...DEFAULT_CARD_LAYOUT_SPEC.version, right: 556, baseline: 280, size: 13 },
    });
    const surface = renderSurface(LATIN, spec);
    assert.deepStrictEqual([surface.width, surface.height], [600, 315]);
    assert.strictEqual(surface.pixels.length, 600 * 315 * 3);
    assert.deepStrictEqual([...surface.pixels.subarray(0, 3)], [200, 10, 10]);
    const middle = (150 * 600 + 580) * 3;
    assert.deepStrictEqual([...surface.pixels.subarray(middle, middle + 3)], [250, 250, 250]);
    assert.notStrictEqual(sha256(surface.pixels), pixelsOf(LATIN));
  });
});
