/**
 * Canonical ordered-dither ranks and zero-JS SVG `<pattern>` tiles.
 *
 * The Bayer matrices and the `(rank + 0.5) / N²` threshold are shared by SVG, Canvas2D and
 * WebGL so every renderer inks the same cells at the same density.
 */
import { Schema } from "effect";
import { htmlEscape } from "./py.ts";

export const DITHER_STYLES = ["lattice", "bayer4", "bayer8", "halftone"] as const;
export const DitherStyleSchema = Schema.Literals(DITHER_STYLES);
export type DitherStyle = Schema.Schema.Type<typeof DitherStyleSchema>;

/** Standard 4×4 ordered-dither matrix: rows are y, columns are x, ranks run 0..15. */
export const BAYER_4X4: ReadonlyArray<ReadonlyArray<number>> = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

const makeBayer8 = (): ReadonlyArray<ReadonlyArray<number>> => {
  const rows: Array<ReadonlyArray<number>> = [];
  for (let y = 0; y < 8; y++) {
    const row: Array<number> = [];
    for (let x = 0; x < 8; x++) {
      const base = BAYER_4X4[y % 4]?.[x % 4] ?? 0;
      const offset = y < 4 ? (x < 4 ? 0 : 2) : x < 4 ? 3 : 1;
      row.push(base * 4 + offset);
    }
    rows.push(row);
  }
  return rows;
};

/** Standard 8×8 ordered-dither matrix, derived from BAYER_4X4 by Bayer recursion. */
export const BAYER_8X8: ReadonlyArray<ReadonlyArray<number>> = makeBayer8();

/** Threshold for one rank in an N×N Bayer matrix: `(rank + 0.5) / N²`. */
export const bayerThreshold = (rank: number, size: 4 | 8): number => (rank + 0.5) / (size * size);

const clampUnit = (value: number): number =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

/** Ink mask for an N×N Bayer tile: cell (x, y) is true when its threshold is <= density. */
export const bayerMask = (size: 4 | 8, density: number): ReadonlyArray<ReadonlyArray<boolean>> => {
  const matrix = size === 4 ? BAYER_4X4 : BAYER_8X8;
  const coverage = clampUnit(density);
  return matrix.map((row) => row.map((rank) => bayerThreshold(rank, size) <= coverage));
};

export const DitherOptionsSchema = Schema.Struct({
  style: DitherStyleSchema,
  id: Schema.String,
  density: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
  pitch: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
  ink: Schema.optionalKey(Schema.String),
});
export type DitherOptions = Schema.Schema.Type<typeof DitherOptionsSchema>;

const formatNumber = (value: number): string => {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 10000) / 10000;
  const fixed = rounded.toFixed(4);
  const stripped = fixed.replace(/0+$/u, "").replace(/\.$/u, "");
  return stripped === "-0" || stripped.length === 0 ? "0" : stripped;
};

const defaultPitchFor = (style: DitherStyle): number => (style === "bayer8" ? 8 : 4);

const resolvePitch = (options: DitherOptions): number => {
  const pitch = options.pitch;
  if (pitch !== undefined && Number.isFinite(pitch) && pitch > 0) return pitch;
  return defaultPitchFor(options.style);
};

const patternOpen = (id: string, pitch: number): string =>
  `<pattern id="${htmlEscape(id)}" width="${formatNumber(pitch)}" height="${formatNumber(pitch)}" patternUnits="userSpaceOnUse">`;

const latticeBody = (pitch: number, density: number, ink: string): string => {
  const center = pitch / 2;
  const radius = center * Math.sqrt(density);
  return `<circle cx="${formatNumber(center)}" cy="${formatNumber(center)}" r="${formatNumber(radius)}" fill="${ink}"/>`;
};

const halftoneBody = (pitch: number, density: number, ink: string): string => {
  const half = pitch / 2;
  const radius = half * Math.sqrt(density);
  const centers: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [pitch, 0],
    [half, half],
    [0, pitch],
    [pitch, pitch],
  ];
  return centers
    .map(
      ([cx, cy]) =>
        `<circle cx="${formatNumber(cx)}" cy="${formatNumber(cy)}" r="${formatNumber(radius)}" fill="${ink}"/>`,
    )
    .join("");
};

const bayerBody = (size: 4 | 8, pitch: number, density: number, ink: string): string => {
  const mask = bayerMask(size, density);
  const cell = pitch / size;
  const side = formatNumber(cell);
  const commands: Array<string> = [];
  for (let y = 0; y < mask.length; y++) {
    const row = mask[y] ?? [];
    for (let x = 0; x < row.length; x++) {
      if (row[x] === true) {
        commands.push(
          `M${formatNumber(x * cell)} ${formatNumber(y * cell)}h${side}v${side}h-${side}Z`,
        );
      }
    }
  }
  if (commands.length === 0) return "";
  return `<path d="${commands.join("")}" fill="${ink}"/>`;
};

/** Return one deterministic, self-contained SVG `<pattern>` element. */
export const svgDitherPattern = (options: DitherOptions): string => {
  const pitch = resolvePitch(options);
  const density = clampUnit(options.density);
  const ink = htmlEscape(options.ink ?? "currentColor");
  const open = patternOpen(options.id, pitch);
  if (options.style === "lattice") {
    return `${open}${latticeBody(pitch, density, ink)}</pattern>`;
  }
  if (options.style === "bayer4") {
    return `${open}${bayerBody(4, pitch, density, ink)}</pattern>`;
  }
  if (options.style === "bayer8") {
    return `${open}${bayerBody(8, pitch, density, ink)}</pattern>`;
  }
  return `${open}${halftoneBody(pitch, density, ink)}</pattern>`;
};

/** Return the canonical `data-dither*` attributes for a mark or wrapper. */
export const ditherDataAttrs = (options: {
  readonly style: DitherStyle;
  readonly density?: number;
  readonly pitch?: number;
  readonly ink?: string;
}): string => {
  const attrs = [`data-dither="${htmlEscape(options.style)}"`];
  if (options.density !== undefined) {
    attrs.push(`data-dither-density="${formatNumber(clampUnit(options.density))}"`);
  }
  if (options.pitch !== undefined) {
    attrs.push(`data-dither-pitch="${formatNumber(options.pitch)}"`);
  }
  if (options.ink !== undefined) {
    attrs.push(`data-dither-ink="${htmlEscape(options.ink)}"`);
  }
  return attrs.join(" ");
};
