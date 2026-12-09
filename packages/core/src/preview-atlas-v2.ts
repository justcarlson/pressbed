/**
 * Lazy readers for the baked preview-card v2 atlases in `./preview-atlases/`.
 *
 * Each atlas is a base64 zlib stream. It inflates on first use and then stays in memory, so a
 * Worker isolate that only draws Latin text never pays for the Unifont or emoji planes. The binary
 * layouts are written by `scripts/build_preview_atlases.py`, which documents them.
 */
import { inflateSync } from "node:zlib";
import { ARABIC_FORMS } from "./preview-atlases/arabic-forms.ts";
import { EMOJI_ATLAS_BASE64 } from "./preview-atlases/emoji.ts";
import { GEIST_MONO_ATLAS_BASE64 } from "./preview-atlases/geist-mono.ts";
import { GEIST_SANS_ATLAS_BASE64 } from "./preview-atlases/geist-sans.ts";
import { OPENMONO_BOLD_ATLAS_BASE64 } from "./preview-atlases/openmono-bold.ts";
import { UNIFONT_ATLAS_BASE64 } from "./preview-atlases/unifont.ts";

const lazy = <A extends object>(make: () => A): (() => A) => {
  let value: A | undefined;
  return () => {
    value ??= make();
    return value;
  };
};

const inflateBase64 = (text: string): Uint8Array => {
  const bytes = inflateSync(Buffer.from(text, "base64"));
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};

const viewOf = (bytes: Uint8Array): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** One signed-distance glyph. The plane starts at `offset` in `SdfAtlas.data`. */
export interface SdfGlyph {
  /** Advance width in thousandths of an em. */
  readonly advance: number;
  /** Left edge of the plane, source pixels right of the pen. */
  readonly bearingX: number;
  /** Top edge of the plane, source pixels above the baseline. */
  readonly bearingY: number;
  readonly width: number;
  readonly height: number;
  readonly offset: number;
}

export interface SdfAtlas {
  /** Source pixels per em. */
  readonly em: number;
  /** Distance that a byte range covers on each side of the outline, source pixels. */
  readonly spread: number;
  readonly glyphs: ReadonlyMap<number, SdfGlyph>;
  readonly data: Uint8Array;
}

const readSdf = (text: string): SdfAtlas => {
  const bytes = inflateBase64(text);
  const view = viewOf(bytes);
  const count = view.getUint16(2, true);
  const glyphs = new Map<number, SdfGlyph>();
  const base = 4 + count * 16;
  for (let index = 0; index < count; index++) {
    const at = 4 + index * 16;
    glyphs.set(view.getUint16(at, true), {
      advance: view.getUint16(at + 2, true),
      bearingX: view.getInt16(at + 4, true),
      bearingY: view.getInt16(at + 6, true),
      width: view.getUint16(at + 8, true),
      height: view.getUint16(at + 10, true),
      offset: base + view.getUint32(at + 12, true),
    });
  }
  return { em: bytes[0] ?? 40, spread: bytes[1] ?? 4, glyphs, data: bytes };
};

export const geistSans = lazy(() => readSdf(GEIST_SANS_ATLAS_BASE64));
export const geistMono = lazy(() => readSdf(GEIST_MONO_ATLAS_BASE64));
export const openmonoBold = lazy(() => readSdf(OPENMONO_BOLD_ATLAS_BASE64));

/** The 16-row Unifont bitmaps of the Basic Multilingual Plane. */
export interface UnifontAtlas {
  readonly codePoints: Uint16Array;
  readonly widths: Uint8Array;
  readonly offsets: Uint32Array;
  readonly data: Uint8Array;
}

export const unifont = lazy((): UnifontAtlas => {
  const bytes = inflateBase64(UNIFONT_ATLAS_BASE64);
  const count = viewOf(bytes).getUint16(0, true);
  const codePoints = new Uint16Array(bytes.slice(2, 2 + count * 2).buffer);
  const widths = bytes.slice(2 + count * 2, 2 + count * 3);
  const offsets = new Uint32Array(count + 1);
  const base = 2 + count * 3;
  let at = base;
  for (let index = 0; index < count; index++) {
    offsets[index] = at;
    at += (widths[index] ?? 8) * 2;
  }
  offsets[count] = at;
  return { codePoints, widths, offsets, data: bytes };
});

/** The index of `codePoint` in the Unifont atlas, or -1. */
export const unifontIndex = (atlas: UnifontAtlas, codePoint: number): number => {
  let low = 0;
  let high = atlas.codePoints.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const found = atlas.codePoints[mid] ?? 0;
    if (found === codePoint) return mid;
    if (found < codePoint) low = mid + 1;
    else high = mid - 1;
  }
  return -1;
};

/** Curated color emoji: an indexed palette plus an alpha plane per sprite. */
export interface EmojiAtlas {
  readonly size: number;
  readonly keys: ReadonlyMap<number, number>;
  readonly palette: Uint8Array;
  readonly indexes: Uint8Array;
  readonly indexBase: number;
  readonly alphaBase: number;
}

export const emoji = lazy((): EmojiAtlas => {
  const bytes = inflateBase64(EMOJI_ATLAS_BASE64);
  const view = viewOf(bytes);
  const size = bytes[0] ?? 48;
  const count = view.getUint16(1, true);
  const paletteLength = view.getUint16(3, true);
  const keys = new Map<number, number>();
  for (let index = 0; index < count; index++) {
    keys.set(view.getUint32(5 + index * 8, true), index);
  }
  const paletteAt = 5 + count * 8;
  const indexBase = paletteAt + paletteLength * 3;
  return {
    size,
    keys,
    palette: bytes.subarray(paletteAt, indexBase),
    indexes: bytes,
    indexBase,
    alphaBase: indexBase + count * size * size,
  };
});

/** Arabic joining rows: base letter to `[isolated, final, initial, medial]`, 0 when absent. */
export interface ArabicShapes {
  readonly forms: ReadonlyMap<number, ReadonlyArray<number>>;
  /** Lam-alef: alef code point to `[isolated, final]`. */
  readonly ligatures: ReadonlyMap<number, ReadonlyArray<number>>;
}

export const arabicShapes = lazy((): ArabicShapes => {
  const [rows = "", ligatureRows = ""] = ARABIC_FORMS.split("|");
  const forms = new Map<number, ReadonlyArray<number>>();
  for (const row of rows.split(";")) {
    const [base = "", list = ""] = row.split(":");
    forms.set(
      Number.parseInt(base, 16),
      list.split(",").map((form) => (form === "" ? 0 : Number.parseInt(form, 16))),
    );
  }
  // Tatweel joins on both sides and draws as itself.
  forms.set(0x640, [0x640, 0x640, 0x640, 0x640]);
  const ligatures = new Map<number, Array<number>>();
  for (const row of ligatureRows.split(";")) {
    const [alef = "", form = ""] = row.split(":");
    const key = Number.parseInt(alef, 16);
    const slot = ligatures.get(key) ?? [0, 0];
    if (form.endsWith("f")) slot[1] = Number.parseInt(form.slice(0, -1), 16);
    else slot[0] = Number.parseInt(form, 16);
    ligatures.set(key, slot);
  }
  return { forms, ligatures };
});
