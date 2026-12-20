/**
 * Browser-safe Bayer runtime shared by Canvas2D tiles and WebGL shaders.
 *
 * Imports the canonical ranks from `../dither.ts` so SVG patterns, Canvas2D tiles and GLSL all
 * use the same `(rank + 0.5) / N²` threshold.
 */
import { BAYER_4X4, BAYER_8X8, bayerThreshold } from "../dither.ts";

export type BayerSize = 4 | 8;
export type RgbaTuple = readonly [number, number, number, number];

export interface BayerTileData {
  readonly size: BayerSize;
  readonly pixels: Uint8ClampedArray;
}

const clampUnit = (value: number): number =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

const matrixFor = (size: BayerSize): ReadonlyArray<ReadonlyArray<number>> =>
  size === 4 ? BAYER_4X4 : BAYER_8X8;

/** Build a cached CSS-pixel tile for Canvas2D `ImageData` / `createPattern` fills. */
export const createBayerTileData = (
  size: BayerSize,
  density: number,
  rgba: RgbaTuple,
): BayerTileData => {
  const matrix = matrixFor(size);
  const coverage = clampUnit(density);
  const pixels = new Uint8ClampedArray(size * size * 4);
  const ink = new Uint8ClampedArray([
    Math.round(rgba[0]),
    Math.round(rgba[1]),
    Math.round(rgba[2]),
    Math.round(clampUnit(rgba[3]) * 255),
  ]);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const rank = matrix[y]?.[x] ?? 0;
      if (bayerThreshold(rank, size) <= coverage) {
        const offset = (y * size + x) * 4;
        pixels[offset] = ink[0] ?? 0;
        pixels[offset + 1] = ink[1] ?? 0;
        pixels[offset + 2] = ink[2] ?? 0;
        pixels[offset + 3] = ink[3] ?? 0;
      }
    }
  }
  return { size, pixels };
};

/** Single-channel threshold texture bytes (16 or 64 bytes), row-major, ready for R8/LUMINANCE. */
export const bayerTextureBytes = (size: BayerSize): Uint8Array => {
  const matrix = matrixFor(size);
  const out = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const rank = matrix[y]?.[x] ?? 0;
      out[y * size + x] = Math.round(bayerThreshold(rank, size) * 255);
    }
  }
  return out;
};

/** GLSL ES 3.00 fragment helper with the exact canonical 4×4 / 8×8 Bayer ranks. */
export const BAYER_GLSL_SNIPPET = `// Pressbed pb-viz ordered dither (GLSL ES 3.00)
uniform float uDitherPitch;   // CSS pixels per Bayer cell
uniform float uDitherDensity; // ink coverage 0..1
uniform vec3 uDitherInk;      // linear ink color
uniform vec3 uDitherPaper;    // linear paper color
const int PB_BAYER4[16] = int[16](
   0,  8,  2, 10,
  12,  4, 14,  6,
   3, 11,  1,  9,
  15,  7, 13,  5
);
int pbBayerRank(ivec2 cell, int size) {
  ivec2 c = ((cell % size) + size) % size;
  int base = PB_BAYER4[(c.y & 3) * 4 + (c.x & 3)];
  if (size <= 4) {
    return base;
  }
  int offset = c.y < 4 ? (c.x < 4 ? 0 : 2) : (c.x < 4 ? 3 : 1);
  return base * 4 + offset;
}
float pbBayerThreshold(ivec2 cell, int size) {
  return (float(pbBayerRank(cell, size)) + 0.5) / float(size * size);
}
vec3 pbDither(vec2 cssPixel, int size) {
  ivec2 cell = ivec2(floor(cssPixel / max(uDitherPitch, 1.0)));
  float threshold = pbBayerThreshold(cell, size);
  return threshold <= clamp(uDitherDensity, 0.0, 1.0) ? uDitherInk : uDitherPaper;
}
`;
