/**
 * Deterministic 1200x630 share-card PNG, renderer `pressbed-v3` ("Horizon").
 *
 * Pure TypeScript, no browser and no image library. Renders an 8-bit RGB PNG (color type 2)
 * using the baked OpenMono Bold SDF atlas (with Geist, Unifont, and emoji fallbacks) and
 * fixed-point integer dithering primitives. No transcendental `Math` function runs, so Node and
 * Cloudflare Workers (`workerd`) produce byte-identical PNGs.
 *
 * Horizon carries only poster-scale typography and one full-width dithered band along the bottom
 * edge. No small host, subtitle, version chip, or brand stamp is drawn into the image:
 * - `draft`: title-seeded lit dot ridge on `#161616` charcoal
 * - `public`: the same title-seeded dot ridge printed dark on a `#F2F2F0` light slab
 * - `encrypted`: fixed metadata-blind copy over a constant crimson cipher-block wall
 */
import { Schema } from "effect";
import * as Atlas from "./preview-atlas-v2.ts";
import {
  type Surface,
  blend,
  drawBitmapGlyph,
  drawEmoji,
  drawSdfGlyph,
  encodePng,
  fillSurface,
} from "./preview-png-v2.ts";
import * as Text from "./preview-text-v2.ts";

export const PREVIEW_V3_WIDTH = 1200;
export const PREVIEW_V3_HEIGHT = 630;

/** Minimum text size allowed on a `pressbed-v3` card so every character reads at 250 px width. */
export const PREVIEW_V3_MIN_TYPE_PX = 48;

/** Lowest baseline any title line may reach; X's bottom-left overlay pill sits below this line. */
export const PREVIEW_V3_BASE_MAX = 498;

/** Fixed metadata-blind title rendered on `encrypted` cards. */
export const ENCRYPTED_CARD_TITLE = "Encrypted Pressbed Document";

export const PreviewCardKind = Schema.Literals(["draft", "public", "encrypted"]);
export type PreviewCardKind = typeof PreviewCardKind.Type;

/**
 * Discriminated payload for `pressbed-v3`.
 *
 * The `encrypted` variant carries no title, host, or version by construction, so no document
 * metadata can reach an encrypted preview image.
 */
export const PreviewCardV3 = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("draft"), title: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("public"), title: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("encrypted") }),
]);
export type PreviewCardV3 = typeof PreviewCardV3.Type;

// --- Layout spec ------------------------------------------------------------------------------

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));
const Channel = between(0, 255);
const Rgb = Schema.Tuple([Channel, Channel, Channel]);
const Coordinate = between(0, 4096);
const Dimension = between(64, 2400);
const TitleFontSize = between(PREVIEW_V3_MIN_TYPE_PX, 400);
const Thousandths = between(0, 4000);
const SignedThousandths = between(-500, 1000);

const BandPalette = Schema.Struct({
  background: Rgb,
  big: Rgb,
  small: Rgb,
  red: Rgb,
});

export const HorizonCardSpec = Schema.Struct({
  width: Dimension,
  height: Dimension,
  background: Rgb,
  title: Schema.Struct({
    x: Coordinate,
    top: Coordinate,
    maxWidth: Coordinate,
    /** Candidate display sizes, largest first. Every tier is at least 48 px. */
    tiers: Schema.Array(TitleFontSize).check(Schema.isMinLength(1)),
    maxLines: between(1, 8),
    lineHeight: Thousandths,
    /** Letter tracking in thousandths of an em (e.g. `-20` for `-0.02 em`). */
    tracking: SignedThousandths,
    /** OpenMono Bold cap height in thousandths of an em. */
    capHeight: Thousandths,
    avail: Coordinate,
    baseMax: Coordinate,
    color: Rgb,
    stopColor: Rgb,
  }),
  band: Schema.Struct({
    pitch: between(4, 128),
    gap: Coordinate,
    minRows: between(1, 32),
    maxRows: between(1, 64),
    bigRadiusThousandths: Thousandths,
    smallRadiusThousandths: Thousandths,
    cipherBigSideThousandths: Thousandths,
    cipherSmallSideThousandths: Thousandths,
    cipherRedPct: between(0, 100),
    draft: BandPalette,
    public: BandPalette,
    encrypted: BandPalette,
  }),
});
export type HorizonCardSpec = typeof HorizonCardSpec.Type;

const decodeSpec = Schema.decodeUnknownSync(HorizonCardSpec);

/** Validate an untrusted Horizon spec. Fails with a schema error if a field is out of range. */
export const decodeHorizonCardSpec = (input: unknown): HorizonCardSpec => decodeSpec(input);

/** Shipped `pressbed-v3` ("Horizon") layout spec. */
export const DEFAULT_HORIZON_SPEC: HorizonCardSpec = {
  width: PREVIEW_V3_WIDTH,
  height: PREVIEW_V3_HEIGHT,
  background: [22, 22, 22],
  title: {
    x: 72,
    top: 68,
    maxWidth: 1056,
    tiers: [200, 168, 140, 116, 100, 86, 74, 64],
    maxLines: 4,
    lineHeight: 1020,
    tracking: -20,
    capHeight: 690,
    avail: 384,
    baseMax: PREVIEW_V3_BASE_MAX,
    color: [242, 242, 240],
    stopColor: [225, 29, 72],
  },
  band: {
    pitch: 20,
    gap: 60,
    minRows: 6,
    maxRows: 16,
    bigRadiusThousandths: 340,
    smallRadiusThousandths: 160,
    cipherBigSideThousandths: 800,
    cipherSmallSideThousandths: 400,
    cipherRedPct: 62,
    draft: {
      background: [22, 22, 22],
      big: [242, 242, 240],
      small: [112, 112, 110],
      red: [225, 29, 72],
    },
    public: {
      background: [242, 242, 240],
      big: [22, 22, 22],
      small: [138, 136, 128],
      red: [225, 29, 72],
    },
    encrypted: {
      background: [22, 22, 22],
      big: [210, 210, 206],
      small: [112, 112, 110],
      red: [225, 29, 72],
    },
  },
};

// --- Deterministic integer primitives ---------------------------------------------------------

type Color = readonly [number, number, number];

const UTF8 = new TextEncoder();

/** 32-bit FNV-1a over UTF-8 bytes. */
export const fnv1a = (text: string): number => {
  let hash = 0x811c9dc5;
  const bytes = UTF8.encode(text);
  for (let index = 0; index < bytes.length; index++) {
    hash ^= bytes[index] ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
};

const ENCRYPTED_SEED = fnv1a("pressbed-v3/encrypted");

const fmix32 = (value: number): number => {
  let a = value;
  a ^= a >>> 16;
  a = Math.imul(a, 0x85ebca6b);
  a ^= a >>> 13;
  a = Math.imul(a, 0xc2b2ae35);
  a ^= a >>> 16;
  return a >>> 0;
};

const cellHash = (seed: number, x: number, y: number): number =>
  fmix32(
    (seed ^
      Math.imul((x + 0x7f4a7c15) | 0, 0x9e3779b1) ^
      Math.imul((y + 0x165667b1) | 0, 0x85ebca77)) >>>
      0,
  );

/** 1-D value noise: position in Q8, result in Q16, fixed-point smoothstep. */
const vnoise = (seed: number, xq8: number): number => {
  const i = xq8 >> 8;
  const f = xq8 & 255;
  const s = (f * f * (768 - 2 * f)) >> 16;
  const a = cellHash(seed, i, 0) & 0xffff;
  const b = cellHash(seed, i + 1, 0) & 0xffff;
  return a + (((b - a) * s) >> 8);
};

const BAYER8: ReadonlyArray<ReadonlyArray<number>> = (() => {
  let matrix: Array<Array<number>> = [[0]];
  const quad = [0, 2, 3, 1];
  for (let size = 1; size < 8; size *= 2) {
    const next: Array<Array<number>> = [];
    for (let y = 0; y < size * 2; y++) {
      const row: Array<number> = [];
      for (let x = 0; x < size * 2; x++) {
        const base = matrix[y % size]?.[x % size] ?? 0;
        const offset = quad[(y < size ? 0 : 2) + (x < size ? 0 : 1)] ?? 0;
        row.push(base * 4 + offset);
      }
      next.push(row);
    }
    matrix = next;
  }
  return matrix;
})();

const bayerQ16 = (col: number, row: number): number =>
  (2 * (BAYER8[row & 7]?.[col & 7] ?? 0) + 1) * 512;

const idiv = (a: number, b: number): number => Math.trunc(a / b);

const clampQ16 = (value: number): number => (value < 0 ? 0 : value > 65536 ? 65536 : value);

/** Ridge height for one column in Q16, from two octaves of value noise. */
const ridgeQ16 = (seed: number, u: number, f1: number, f2: number): number => {
  const n1 = vnoise(seed, u * f1);
  const n2 = vnoise((seed ^ 0x9e3779b9) >>> 0, u * f2);
  const n = clampQ16(32768 + (((40632 * n1 + 24904 * n2) >>> 16) - 32768) * 2);
  return 11796 + ((53740 * n) >>> 16);
};

/** Dot class for one lattice cell: 0 none, 1 small, 2 big, 3 big crimson. */
const ridgeCell = (seed: number, u: number, v: number, rows: number, ridge: number): number => {
  const threshold = bayerQ16(u, v);
  const y01 = idiv((2 * v + 1) * 65536, 2 * rows);
  const density = v === rows - 1 ? 65536 : clampQ16(idiv((y01 - 65536 + ridge) * 20, 11) + 3932);
  if (density > threshold) {
    return (cellHash(seed, u, v) >>> 16) % 100 < 4 ? 3 : 2;
  }
  return idiv(density * 12, 5) + 6554 > threshold ? 1 : 0;
};

/** Cipher block class for one cell: 0 none, 1 small, 2 big, 3 big crimson. */
const cipherCell = (seed: number, u: number, v: number, redPct: number): number => {
  const hash = cellHash(seed, u, v);
  const sample = hash & 0xffff;
  if (sample < 27525) return (hash >>> 16) % 100 < redPct ? 3 : 2;
  return sample < 52428 ? 1 : 0;
};

// --- Shape rasterizers (pure integer) ---------------------------------------------------------

const paintRect = (
  surface: Surface,
  x: number,
  y: number,
  width: number,
  height: number,
  color: Color,
): void => {
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  const x1 = Math.min(surface.width, x + width);
  const y1 = Math.min(surface.height, y + height);
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      blend(surface, px, py, color, 255);
    }
  }
};

/**
 * Rasterize a disc centered at `(cx, cy)` (half-pixel units: `cx2 = cx * 2`, `cy2 = cy * 2`)
 * with radius `radiusEighths / 8` pixels, using a 4x4 integer supersample grid (0..16 hits).
 */
const paintDisc = (
  surface: Surface,
  cx: number,
  cy: number,
  radiusPx: number,
  color: Color,
): void => {
  // Scale coordinates by 8 so the 4x4 subpixel centers at (x + (2*k + 1)/8) are exact integers.
  const cx8 = Math.round(cx * 8);
  const cy8 = Math.round(cy * 8);
  const r8 = Math.round(radiusPx * 8);
  const r8Sq = r8 * r8;
  const x0 = Math.max(0, Math.floor(cx - radiusPx) - 1);
  const x1 = Math.min(surface.width, Math.ceil(cx + radiusPx) + 1);
  const y0 = Math.max(0, Math.floor(cy - radiusPx) - 1);
  const y1 = Math.min(surface.height, Math.ceil(cy + radiusPx) + 1);
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      let hits = 0;
      const baseY = py * 8;
      const baseX = px * 8;
      for (let sy = 1; sy <= 7; sy += 2) {
        const dy = baseY + sy - cy8;
        const dySq = dy * dy;
        for (let sx = 1; sx <= 7; sx += 2) {
          const dx = baseX + sx - cx8;
          if (dx * dx + dySq <= r8Sq) hits++;
        }
      }
      if (hits > 0) {
        blend(surface, px, py, color, Math.floor((hits * 255 + 8) / 16));
      }
    }
  }
};

// --- Balanced OpenMono title layout -----------------------------------------------------------

const TRAILING_PUNCT = /[.!?…:;,]$/u;
const ELLIPSIS = "…";

interface Token {
  readonly graphemes: ReadonlyArray<string>;
  readonly widthUnits: number;
  readonly glue: boolean;
}

const clusterUnits = (grapheme: string, tracking: number): number =>
  Math.max(0, Text.clusterOf(grapheme, "openmono").advance + tracking);

const spaceUnits = (tracking: number): number => clusterUnits(" ", tracking);

const spanUnits = (graphemes: ReadonlyArray<string>, tracking: number): number => {
  if (graphemes.length === 0) return 0;
  let total = 0;
  for (const grapheme of graphemes) total += clusterUnits(grapheme, tracking);
  return Math.max(0, total - tracking);
};

const isCjk = (grapheme: string): boolean => {
  const cp = grapheme.codePointAt(0) ?? 0;
  return (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    cp >= 0x20000
  );
};

const tokenize = (
  graphemes: ReadonlyArray<string>,
  tracking: number,
  splitHyphens: boolean,
): ReadonlyArray<Token> => {
  const out: Array<Token> = [];
  const words: Array<Array<string>> = [];
  let current: Array<string> = [];
  for (const grapheme of graphemes) {
    if (grapheme === " ") {
      if (current.length > 0) {
        words.push(current);
        current = [];
      }
    } else if (isCjk(grapheme)) {
      if (current.length > 0) {
        words.push(current);
        current = [];
      }
      words.push([grapheme]);
    } else {
      current.push(grapheme);
    }
  }
  if (current.length > 0) words.push(current);

  for (let wordIndex = 0; wordIndex < words.length; wordIndex++) {
    const word = words[wordIndex] ?? [];
    const prevWord = wordIndex > 0 ? words[wordIndex - 1] : undefined;
    const cjkGlue =
      prevWord !== undefined &&
      (isCjk(prevWord[prevWord.length - 1] ?? "") || isCjk(word[0] ?? ""));
    if (!splitHyphens) {
      out.push({
        graphemes: word,
        widthUnits: spanUnits(word, tracking),
        glue: cjkGlue,
      });
      continue;
    }
    const parts: Array<Array<string>> = [];
    let part: Array<string> = [];
    for (const grapheme of word) {
      part.push(grapheme);
      if (grapheme === "-") {
        parts.push(part);
        part = [];
      }
    }
    if (part.length > 0) parts.push(part);
    for (let index = 0; index < parts.length; index++) {
      const piece = parts[index] ?? [];
      out.push({
        graphemes: piece,
        widthUnits: spanUnits(piece, tracking),
        glue: index > 0 || cjkGlue,
      });
    }
  }
  return out;
};

const greedyWrapUnits = (
  tokens: ReadonlyArray<Token>,
  limitUnits: number,
  tracking: number,
): ReadonlyArray<ReadonlyArray<string>> => {
  const space = spaceUnits(tracking);
  const lines: Array<Array<string>> = [];
  let line: Array<string> = [];
  let used = 0;

  const flush = (): void => {
    if (line.length > 0) {
      lines.push(line);
      line = [];
      used = 0;
    }
  };

  for (const token of tokens) {
    const needsSpace = line.length > 0 && !token.glue;
    const sepWidth = needsSpace ? space : 0;
    const joinedWidth =
      line.length === 0 ? token.widthUnits : used + tracking + sepWidth + token.widthUnits;
    if (joinedWidth <= limitUnits) {
      if (needsSpace) line.push(" ");
      line.push(...token.graphemes);
      used = spanUnits(line, tracking);
      continue;
    }
    flush();
    if (token.widthUnits <= limitUnits) {
      line.push(...token.graphemes);
      used = token.widthUnits;
      continue;
    }
    // Single token wider than the measure: cut by grapheme.
    let slice: Array<string> = [];
    for (const grapheme of token.graphemes) {
      const candidate = [...slice, grapheme];
      if (slice.length > 0 && spanUnits(candidate, tracking) > limitUnits) {
        lines.push(slice);
        slice = [grapheme];
      } else {
        slice = candidate;
      }
    }
    if (slice.length > 0) {
      line = slice;
      used = spanUnits(line, tracking);
    }
  }
  flush();
  return lines;
};

const ellipsizeUnits = (
  graphemes: ReadonlyArray<string>,
  limitUnits: number,
  tracking: number,
): ReadonlyArray<string> => {
  const kept = [...graphemes];
  while (kept.length > 0 && spanUnits([...kept, ELLIPSIS], tracking) > limitUnits) {
    kept.pop();
  }
  while (kept.length > 0 && /[\s.,;:-]/u.test(kept[kept.length - 1] ?? "")) {
    kept.pop();
  }
  return [...kept, ELLIPSIS];
};

interface WrappedHorizon {
  readonly lines: ReadonlyArray<ReadonlyArray<string>>;
  readonly truncated: boolean;
  readonly broken: boolean;
}

const wrapHorizon = (
  graphemes: ReadonlyArray<string>,
  limitUnits: number,
  maxLines: number,
  tracking: number,
): WrappedHorizon => {
  let tokens = tokenize(graphemes, tracking, false);
  if (tokens.some((token) => token.widthUnits > limitUnits)) {
    tokens = tokenize(graphemes, tracking, true);
  }
  let longest = 0;
  for (const token of tokens) {
    if (token.widthUnits > longest) longest = token.widthUnits;
  }
  const broken = longest > limitUnits;
  let lines = greedyWrapUnits(tokens, limitUnits, tracking);
  let truncated = false;
  if (lines.length > maxLines) {
    truncated = true;
    const head = lines.slice(0, maxLines - 1);
    const tail = lines
      .slice(maxLines - 1)
      .flatMap((part, index) => (index === 0 ? part : [" ", ...part]));
    lines = [...head, ellipsizeUnits(tail, limitUnits, tracking)];
  } else if (lines.length > 1) {
    // Balance: binary-search the narrowest measure in integer units that keeps the same line count.
    const totalUnits = spanUnits(graphemes, tracking);
    let low = Math.max(longest, Math.ceil(totalUnits / lines.length));
    let high = Math.floor(limitUnits);
    let best = lines;
    while (low < high) {
      const mid = (low + high) >> 1;
      const candidate = greedyWrapUnits(tokens, mid, tracking);
      if (candidate.length <= lines.length) {
        best = candidate;
        high = mid;
      } else {
        low = mid + 1;
      }
    }
    lines = best;
  }
  return { lines, truncated, broken };
};

export interface HorizonTitleLayout {
  readonly size: number;
  readonly lines: ReadonlyArray<ReadonlyArray<string>>;
  readonly truncated: boolean;
  readonly hasCrimsonStop: boolean;
  readonly rtl: boolean;
  readonly titleHeight: number;
  readonly lastBaseline: number;
}

const capOf = (size: number, capHeight: number): number => Math.round((capHeight * size) / 1000);
const lineStepOf = (size: number, lineHeight: number): number =>
  Math.round((size * lineHeight) / 1000);

const titleHeightOf = (
  size: number,
  lineCount: number,
  capHeight: number,
  lineHeight: number,
): number => capOf(size, capHeight) + (lineCount - 1) * lineStepOf(size, lineHeight);

const resolvedTitleOf = (payload: PreviewCardV3): string =>
  payload.kind === "encrypted" ? ENCRYPTED_CARD_TITLE : Text.cleanText(payload.title) || "Untitled";

/** Compute the chosen display tier, balanced lines, and final baseline for a Horizon card. */
export const layoutHorizonTitle = (
  payload: PreviewCardV3,
  spec: HorizonCardSpec = DEFAULT_HORIZON_SPEC,
): HorizonTitleLayout => {
  const t = spec.title;
  const clean = resolvedTitleOf(payload);
  const wantsStop = !TRAILING_PUNCT.test(clean);
  const fullParts = Text.prepare(wantsStop ? `${clean}.` : clean);
  const rtl = Text.isRightToLeft(fullParts);
  const maxHeight = Math.min(t.avail, t.baseMax - t.top);

  for (const size of t.tiers) {
    const limitUnits = (t.maxWidth * 1000) / size;
    const wrapped = wrapHorizon(fullParts, limitUnits, t.maxLines, t.tracking);
    const height = titleHeightOf(size, wrapped.lines.length, t.capHeight, t.lineHeight);
    if (!wrapped.truncated && !wrapped.broken && height <= maxHeight) {
      return {
        size,
        lines: wrapped.lines,
        truncated: false,
        hasCrimsonStop: wantsStop,
        rtl,
        titleHeight: height,
        lastBaseline: t.top + height,
      };
    }
  }

  const fallbackSize = t.tiers[t.tiers.length - 1] ?? 64;
  let maxLines = t.maxLines;
  while (
    maxLines > 1 &&
    titleHeightOf(fallbackSize, maxLines, t.capHeight, t.lineHeight) > maxHeight
  ) {
    maxLines--;
  }
  const limitUnits = (t.maxWidth * 1000) / fallbackSize;
  const wrapped = wrapHorizon(fullParts, limitUnits, maxLines, t.tracking);
  const height = titleHeightOf(fallbackSize, wrapped.lines.length, t.capHeight, t.lineHeight);
  return {
    size: fallbackSize,
    lines: wrapped.lines,
    truncated: wrapped.truncated,
    hasCrimsonStop: wantsStop && !wrapped.truncated,
    rtl,
    titleHeight: height,
    lastBaseline: t.top + height,
  };
};

// --- Glyph drawing ----------------------------------------------------------------------------

const drawHorizonLine = (
  surface: Surface,
  visual: ReadonlyArray<string>,
  size: number,
  x: number,
  baseline: number,
  tracking: number,
  color: Color,
  stopIndex: number,
  stopColor: Color,
): void => {
  let pen = x;
  for (let index = 0; index < visual.length; index++) {
    const grapheme = visual[index] ?? "";
    const cluster = Text.clusterOf(grapheme, "openmono");
    const glyphColor = index === stopIndex ? stopColor : color;
    const ref = cluster.glyph;
    if (ref.kind === "sdf") {
      drawSdfGlyph(surface, ref.atlas, ref.glyph, pen, baseline, size, glyphColor, 0);
    } else if (ref.kind === "bitmap") {
      drawBitmapGlyph(surface, Atlas.unifont(), ref.index, pen, baseline, size, glyphColor);
    } else if (ref.kind === "emoji") {
      drawEmoji(surface, Atlas.emoji(), ref.index, pen, baseline, size);
    }
    pen += (Math.max(0, cluster.advance + tracking) * size) / 1000;
  }
};

// --- Surface & PNG ----------------------------------------------------------------------------

const seedFor = (payload: PreviewCardV3): number =>
  payload.kind === "encrypted" ? ENCRYPTED_SEED : fnv1a(Text.cleanText(payload.title));

/** Rasterize a `pressbed-v3` ("Horizon") card to an 8-bit RGB surface. */
export const renderHorizonSurface = (
  payload: PreviewCardV3,
  spec: HorizonCardSpec = DEFAULT_HORIZON_SPEC,
): Surface => {
  const surface: Surface = {
    width: spec.width,
    height: spec.height,
    pixels: new Uint8Array(spec.width * spec.height * 3),
  };
  fillSurface(surface, spec.background);

  const layout = layoutHorizonTitle(payload, spec);
  const t = spec.title;
  const step = lineStepOf(layout.size, t.lineHeight);
  const firstBaseline = t.top + capOf(layout.size, t.capHeight);
  const lastRow = layout.lines.length - 1;

  layout.lines.forEach((line, row) => {
    const visual = Text.reorderLine(line, layout.rtl);
    const widthPx = (spanUnits(visual, t.tracking) * layout.size) / 1000;
    const x = layout.rtl ? t.x + t.maxWidth - widthPx : t.x;
    const stopIndex =
      row === lastRow && layout.hasCrimsonStop ? (layout.rtl ? 0 : visual.length - 1) : -1;
    drawHorizonLine(
      surface,
      visual,
      layout.size,
      x,
      firstBaseline + row * step,
      t.tracking,
      t.color,
      stopIndex,
      t.stopColor,
    );
  });

  // Horizon band: takes every full pitch row below the title, down to the bottom edge.
  const b = spec.band;
  const g = b.pitch;
  const freeRows = Math.floor((spec.height - layout.lastBaseline - b.gap) / g);
  const rows = Math.max(b.minRows, Math.min(b.maxRows, freeRows));
  const bandHeight = rows * g;
  const bandY = spec.height - bandHeight;
  const cols = Math.floor(spec.width / g);
  const palette =
    payload.kind === "public" ? b.public : payload.kind === "encrypted" ? b.encrypted : b.draft;

  if (payload.kind === "public") {
    paintRect(surface, 0, bandY, spec.width, bandHeight, palette.background);
  }

  const seed = seedFor(payload);
  const f1 = Math.max(1, Math.round(2458 / cols));
  const f2 = Math.max(1, Math.round(9216 / cols));
  const isCipher = payload.kind === "encrypted";
  const bigSide = 2 * Math.round((g * b.cipherBigSideThousandths) / 2000);
  const smallSide = 2 * Math.round((g * b.cipherSmallSideThousandths) / 2000);
  const bigRadius = (g * b.bigRadiusThousandths) / 1000;
  const smallRadius = (g * b.smallRadiusThousandths) / 1000;

  for (let u = 0; u < cols; u++) {
    const ridge = isCipher ? 0 : ridgeQ16(seed, u, f1, f2);
    for (let v = 0; v < rows; v++) {
      const cell = isCipher
        ? cipherCell(seed, u, v, b.cipherRedPct)
        : ridgeCell(seed, u, v, rows, ridge);
      if (cell === 0) continue;
      const cx = u * g + g / 2;
      const cy = bandY + v * g + g / 2;
      const color = cell === 3 ? palette.red : cell === 2 ? palette.big : palette.small;
      if (isCipher) {
        const side = cell === 1 ? smallSide : bigSide;
        paintRect(surface, Math.floor(cx - side / 2), Math.floor(cy - side / 2), side, side, color);
      } else {
        paintDisc(surface, cx, cy, cell === 1 ? smallRadius : bigRadius, color);
      }
    }
  }

  return surface;
};

/** The `pressbed-v3` ("Horizon") share card as 1200x630 PNG bytes. */
export const previewPngV3 = (
  payload: PreviewCardV3,
  spec: HorizonCardSpec = DEFAULT_HORIZON_SPEC,
): Uint8Array => encodePng(renderHorizonSurface(payload, spec));
