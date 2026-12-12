/**
 * Text pipeline of the preview-card v2 renderer: input hygiene, Arabic joining, grapheme clusters,
 * glyph choice with fallback, pixel-width wrapping, grapheme-safe truncation and bidi reordering.
 *
 * Everything here is pure and uses no transcendental `Math` function, so two runtimes that share
 * IEEE-754 arithmetic return the same lines and the same glyph positions.
 */
import * as Atlas from "./preview-atlas-v2.ts";

/** Raw input is cut at this many UTF-16 code units before any other work. */
export const MAX_RAW_UNITS = 2048;

export type FontId = "sans" | "mono" | "openmono";

/** A glyph to draw, resolved from the atlas chain Geist, then Unifont, then emoji. */
export type GlyphRef =
  | { readonly kind: "sdf"; readonly atlas: Atlas.SdfAtlas; readonly glyph: Atlas.SdfGlyph }
  | { readonly kind: "bitmap"; readonly index: number }
  | { readonly kind: "emoji"; readonly index: number }
  | { readonly kind: "none" };

export interface Cluster {
  readonly glyph: GlyphRef;
  /** Advance in thousandths of an em. */
  readonly advance: number;
}

/** Unifont draws at this fraction of the em: its 16 px cell then matches Geist's cap height. */
export const UNIFONT_EM_PERCENT = 85;
/** Advance of a color emoji, thousandths of an em. */
export const EMOJI_ADVANCE = 1100;
const TOFU_ADVANCE = 600;

const ELLIPSIS = "…";
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;
const WHITESPACE = /[\p{White_Space}​⁠﻿]+/gu;
const CONTROL = /[\p{Cc}‪-‮⁦-⁩‎‏؜]/gu;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
/** Regional indicators and the keycap mark also start an emoji sprite. */
const EMOJI_START = /^(?:[\u{1F1E6}-\u{1F1FF}]|\u20E3)$/u;
const FORMAT = /^(?:[\u200B-\u200D\u2060\uFEFF\u00AD]|\u034F|[\uFE00-\uFE0F])$/u;

/**
 * Cap, normalize and clean raw text: 2,048 code units, no lone surrogate, NFC, controls and bidi
 * overrides removed, every run of white space one space, and the ends trimmed.
 */
export const cleanText = (raw: string): string => {
  // A cut through a surrogate pair leaves a lone high surrogate at the end: drop it.
  return raw
    .slice(0, MAX_RAW_UNITS)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .replace(LONE_SURROGATE, "�")
    .normalize("NFC")
    .replace(WHITESPACE, " ")
    .replace(CONTROL, "")
    .replace(WHITESPACE, " ")
    .trim();
};

// --- Arabic joining ---------------------------------------------------------------------------

const ARABIC_MARK = /^(?:[\u064B-\u065F]|\u0670|[\u06D6-\u06DC]|\u06DF)$/u;
const isArabicMark = (cp: number): boolean => ARABIC_MARK.test(String.fromCodePoint(cp));

/** Replace Arabic letters by their contextual presentation forms (U+FE70 to U+FEFF). */
export const shapeArabic = (text: string): string => {
  if (!/[ء-ي]/u.test(text)) return text;
  const { forms, ligatures } = Atlas.arabicShapes();
  const cps = Array.from(text, (char) => char.codePointAt(0) ?? 0);
  const out: Array<number> = [];
  /** Does the next letter, skipping marks, accept a join from the letter before it? */
  const nextAccepts = (from: number): boolean => {
    for (let at = from; at < cps.length; at++) {
      const cp = cps[at] ?? 0;
      if (isArabicMark(cp)) continue;
      return (forms.get(cp)?.[1] ?? 0) !== 0;
    }
    return false;
  };
  let prevOpens = false;
  for (let index = 0; index < cps.length; index++) {
    const cp = cps[index] ?? 0;
    if (isArabicMark(cp)) {
      out.push(cp);
      continue;
    }
    const row = forms.get(cp);
    if (row === undefined) {
      out.push(cp);
      prevOpens = false;
      continue;
    }
    const ligature = cp === 0x644 ? ligatures.get(cps[index + 1] ?? 0) : undefined;
    if (ligature !== undefined) {
      out.push(ligature[Number(prevOpens)] ?? cp);
      index++;
      prevOpens = false;
      continue;
    }
    const opens = (row[2] ?? 0) !== 0;
    const joinsNext = opens && nextAccepts(index + 1);
    const form = row[Number(prevOpens) + 2 * Number(joinsNext)] ?? 0;
    out.push(form === 0 ? (row[0] ?? cp) : form);
    prevOpens = joinsNext;
  }
  return String.fromCodePoint(...out);
};

// --- Clusters ---------------------------------------------------------------------------------

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

/** Split text into extended grapheme clusters. */
export const graphemes = (text: string): ReadonlyArray<string> =>
  Array.from(segmenter.segment(text), (part) => part.segment);

/** Clean, join and split raw text. This is the one door from a string into the pipeline. */
export const prepare = (raw: string): ReadonlyArray<string> =>
  graphemes(shapeArabic(cleanText(raw)));

const clusterCaches: Record<FontId, Map<string, Cluster>> = {
  sans: new Map(),
  mono: new Map(),
  openmono: new Map(),
};

const NONE: GlyphRef = { kind: "none" };

const ATLAS_CHAINS: Record<FontId, () => ReadonlyArray<Atlas.SdfAtlas>> = {
  openmono: () => [Atlas.openmonoBold(), Atlas.geistMono(), Atlas.geistSans()],
  mono: () => [Atlas.geistMono(), Atlas.geistSans()],
  sans: () => [Atlas.geistSans(), Atlas.geistMono()],
};

const resolveCluster = (grapheme: string, font: FontId): Cluster => {
  const cps = Array.from(grapheme, (char) => char.codePointAt(0) ?? 0).filter(
    (cp) => cp !== 0xfe0f && cp !== 0xfe0e,
  );
  const first = cps[0] ?? 0xfffd;
  if (FORMAT.test(grapheme)) return { glyph: NONE, advance: 0 };
  if (PICTOGRAPH.test(grapheme) || EMOJI_START.test(String.fromCodePoint(first))) {
    const sprites = Atlas.emoji();
    const index = sprites.keys.get(first);
    if (index !== undefined) return { glyph: { kind: "emoji", index }, advance: EMOJI_ADVANCE };
  }
  for (const [index, atlas] of ATLAS_CHAINS[font]().entries()) {
    if (index > 0 && first <= 0x20) continue;
    const glyph = atlas.glyphs.get(first);
    if (glyph !== undefined) {
      return { glyph: { kind: "sdf", atlas, glyph }, advance: glyph.advance };
    }
  }
  if (first <= 0xffff) {
    const bitmaps = Atlas.unifont();
    const index = Atlas.unifontIndex(bitmaps, first);
    if (index >= 0) {
      const columns = bitmaps.widths[index] ?? 8;
      return {
        glyph: { kind: "bitmap", index },
        advance: Math.round((columns * UNIFONT_EM_PERCENT * 10) / 16),
      };
    }
  }
  // Nothing draws this code point: show the replacement box rather than a hole.
  const tofu = Atlas.unifontIndex(Atlas.unifont(), 0xfffd);
  if (tofu >= 0) return { glyph: { kind: "bitmap", index: tofu }, advance: TOFU_ADVANCE };
  return { glyph: NONE, advance: TOFU_ADVANCE };
};

/** The glyph and advance of one grapheme cluster in `font`. Results are memoized. */
export const clusterOf = (grapheme: string, font: FontId): Cluster => {
  const cache = clusterCaches[font];
  const known = cache.get(grapheme);
  if (known !== undefined) return known;
  const made = resolveCluster(grapheme, font);
  // Bound the cache: user text must not grow memory without limit.
  if (grapheme.length <= 4 && cache.size < 4096) cache.set(grapheme, made);
  return made;
};

/** Width of graphemes in thousandths of an em. */
export const widthUnits = (parts: ReadonlyArray<string>, font: FontId): number => {
  let total = 0;
  for (const part of parts) total += clusterOf(part, font).advance;
  return total;
};

/** Width of graphemes in pixels at `size` pixels per em. */
export const measuredWidth = (parts: ReadonlyArray<string>, font: FontId, size: number): number =>
  (widthUnits(parts, font) * size) / 1000;

// --- Wrapping and truncation ------------------------------------------------------------------

/** True when `grapheme` starts with a CJK ideograph, kana, Hangul or full-width form. */
export const isCjk = (grapheme: string): boolean =>
  /^[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF\u{20000}-\u{10FFFF}]/u.test(grapheme);

export interface WrappedText {
  readonly lines: ReadonlyArray<ReadonlyArray<string>>;
  readonly truncated: boolean;
}

/**
 * Cut `parts` at spaces, CJK boundaries or, for a word wider than a line, anywhere, so that every
 * line is at most `maxWidth` pixels at `size`. A text longer than `maxLines` ends in an ellipsis:
 * graphemes pop off the last line while `measuredWidth(text + "…") > maxWidth`.
 */
export const wrapText = (
  parts: ReadonlyArray<string>,
  font: FontId,
  size: number,
  maxWidth: number,
  maxLines: number,
): WrappedText => {
  const total = parts.length;
  const prefix = Array.from<number>({ length: total + 1 }).fill(0);
  for (let index = 0; index < total; index++) {
    prefix[index + 1] = (prefix[index] ?? 0) + clusterOf(parts[index] ?? "", font).advance;
  }
  const limit = (maxWidth * 1000) / size;
  const spans: Array<readonly [number, number]> = [];
  let at = 0;
  while (at < total) {
    while (at < total && parts[at] === " ") at++;
    if (at >= total) break;
    const start = at;
    let end = start;
    let softBreak = -1;
    while (end < total && (prefix[end + 1] ?? 0) - (prefix[start] ?? 0) <= limit) {
      end++;
      if (
        end === total ||
        parts[end] === " " ||
        isCjk(parts[end - 1] ?? "") ||
        isCjk(parts[end] ?? "")
      ) {
        softBreak = end;
      }
    }
    let stop = end;
    if (end < total) {
      if (softBreak > start) stop = softBreak;
      else if (end === start) stop = start + 1;
    }
    let trimmed = stop;
    while (trimmed > start && parts[trimmed - 1] === " ") trimmed--;
    spans.push([start, trimmed]);
    at = stop;
  }
  if (spans.length <= maxLines) {
    return { lines: spans.map(([from, to]) => parts.slice(from, to)), truncated: false };
  }
  const kept = spans.slice(0, maxLines - 1).map(([from, to]) => parts.slice(from, to));
  const rest = parts.slice(spans[maxLines - 1]?.[0] ?? 0);
  return { lines: [...kept, ellipsize(rest, font, size, maxWidth)], truncated: true };
};

/** Shorten `parts` to a line that ends in an ellipsis and fits `maxWidth`. */
export const ellipsize = (
  parts: ReadonlyArray<string>,
  font: FontId,
  size: number,
  maxWidth: number,
): ReadonlyArray<string> => {
  const limit = (maxWidth * 1000) / size;
  const mark = clusterOf(ELLIPSIS, font).advance;
  // Linear pass: the longest prefix that can fit before the ellipsis.
  let used = 0;
  let count = 0;
  while (count < parts.length) {
    const next = used + clusterOf(parts[count] ?? "", font).advance;
    if (next + mark > limit) break;
    used = next;
    count++;
  }
  const text = parts.slice(0, count);
  while (text.length > 0 && measuredWidth([...text, ELLIPSIS], font, size) > maxWidth) text.pop();
  while (text[text.length - 1] === " ") text.pop();
  return [...text, ELLIPSIS];
};

// --- Bidi -------------------------------------------------------------------------------------

type BidiClass = "L" | "R" | "EN" | "AN" | "N";

const HEBREW_OR_ARABIC = /^[֐-ࣿיִ-﷿ﹰ-﻿\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
const ARABIC_ONLY = /^[؀-޿ࡠ-ࣿﭐ-﷿ﹰ-﻿]/u;
const LETTER = /^[\p{L}\p{Nl}]/u;
const MIRRORS: Readonly<Record<string, string>> = {
  "(": ")",
  ")": "(",
  "[": "]",
  "]": "[",
  "{": "}",
  "}": "{",
  "<": ">",
  ">": "<",
  "«": "»",
  "»": "«",
};

const classOf = (grapheme: string): BidiClass => {
  if (/^[0-9\u06F0-\u06F9]/u.test(grapheme)) return "EN";
  if (/^[\u0660-\u0669]/u.test(grapheme)) return "AN";
  if (HEBREW_OR_ARABIC.test(grapheme)) return LETTER.test(grapheme) ? "R" : "N";
  if (LETTER.test(grapheme)) return "L";
  return "N";
};

/** True when the first strong letter of `parts` is right to left (rule P2). */
export const isRightToLeft = (parts: ReadonlyArray<string>): boolean => {
  for (const part of parts) {
    const cls = classOf(part);
    if (cls === "R") return true;
    if (cls === "L") return false;
  }
  return false;
};

/**
 * Reorder one wrapped line into visual order with a reduced Unicode bidi algorithm (UAX #9): the
 * weak and neutral rules W2, W4, W7, N1 and N2, the implicit levels of I1 and I2, the reversal of L2 and
 * the mirroring of paired brackets. Explicit embeddings and overrides were removed by `cleanText`.
 */
export const reorderLine = (
  parts: ReadonlyArray<string>,
  paragraphRtl: boolean,
): ReadonlyArray<string> => {
  const base = paragraphRtl ? 1 : 0;
  const paragraph: BidiClass = paragraphRtl ? "R" : "L";
  const types = parts.map(classOf);
  // W2: a European digit after an Arabic letter is an Arabic digit.
  let strong: BidiClass | undefined;
  let arabicContext = false;
  for (let index = 0; index < parts.length; index++) {
    const cls = types[index] ?? "N";
    if (cls === "L" || cls === "R") {
      strong = cls;
      arabicContext = cls === "R" && ARABIC_ONLY.test(parts[index] ?? "");
    } else if (cls === "EN" && strong === "R" && arabicContext) {
      types[index] = "AN";
    }
  }
  // W4: one separator between two numbers of the same type joins them.
  for (let at = 1; at < parts.length - 1; at++) {
    if (types[at] !== "N") continue;
    const before = types[at - 1];
    if (before !== types[at + 1]) continue;
    const mark = parts[at] ?? "";
    const joiners = before === "EN" ? ".,:/+-" : before === "AN" ? ".,:" : "";
    if (mark.length === 1 && joiners.includes(mark)) types[at] = before ?? "N";
  }
  // W7: a European digit after a left-to-right letter (or start) is left to right.
  let lastStrong = paragraph;
  for (let at = 0; at < parts.length; at++) {
    const cls = types[at];
    if (cls === "L" || cls === "R") lastStrong = cls;
    else if (cls === "EN" && lastStrong === "L") types[at] = "L";
  }
  const direction = (cls: BidiClass): BidiClass => (cls === "EN" || cls === "AN" ? "R" : cls);
  const levels = Array.from<number>({ length: parts.length }).fill(base);
  // I1 and I2: left-to-right text sits on an even level, digits in a right-to-left run on 2.
  const levelOf = (cls: BidiClass): number => (cls === "R" ? 1 : cls === "L" ? base * 2 : 2);
  let index = 0;
  while (index < parts.length) {
    let resolved = types[index] ?? "N";
    let end = index + 1;
    if (resolved === "N") {
      while (end < parts.length && types[end] === "N") end++;
      const before = direction(types[index - 1] ?? paragraph);
      const after = direction(types[end] ?? paragraph);
      resolved = before === after ? before : paragraph;
    }
    for (let at = index; at < end; at++) levels[at] = levelOf(resolved);
    index = end;
  }
  const order = parts.map((_, at) => at);
  const highest = Math.max(0, ...levels);
  const lowestOdd = Math.min(
    Number.POSITIVE_INFINITY,
    ...levels.filter((level) => level % 2 === 1),
  );
  for (let level = highest; level >= lowestOdd; level--) {
    let at = 0;
    while (at < order.length) {
      let end = at;
      while (end < order.length && (levels[order[end] ?? 0] ?? 0) >= level) end++;
      order.splice(at, end - at, ...order.slice(at, end).reverse());
      at = Math.max(end, at + 1);
    }
  }
  return order.map((from) => {
    const part = parts[from] ?? "";
    return (levels[from] ?? 0) % 2 === 1 ? (MIRRORS[part] ?? part) : part;
  });
};
