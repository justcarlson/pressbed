/**
 * Pigment color math and accent solver.
 *
 * Converts between sRGB hex, linear sRGB, OKLab and OKLCH, measures WCAG 2.1 contrast,
 * simulates color vision deficiency and solves accent colors to contrast targets.
 * The arithmetic follows the Python reference operation by operation so results match
 * to the last bit.
 */
import { Option, Predicate } from "effect";
import {
  copysign,
  degrees,
  dist,
  fmtFixed,
  fmtG,
  hypot,
  pyMod,
  pyRound,
  pyRoundN,
  pyStrip,
  pySum,
  radians,
} from "../py.ts";

export type Mode = "light" | "dark";
export type Contrast = "normal" | "more";
export type Rgb = readonly [number, number, number];

export const LIGHT = "light" satisfies Mode;
export const DARK = "dark" satisfies Mode;
export const MODES: ReadonlyArray<Mode> = [LIGHT, DARK];

// WCAG targets. Solvers aim a little above the limits.
export const TEXT_MIN = 4.5;
export const TEXT_TARGET = 4.6;
export const MORE_TARGET = 7.0;
export const MORE_SOLVE = 7.1;
export const EDGE_MIN = 3.0;
export const EDGE_TARGET = 3.05;
export const INK_FLIP_Y = 0.179;
export const GAMUT_MARGIN = 0.92;
export const EPS = 1e-7;
export const CONTRASTS: ReadonlyArray<Contrast> = ["normal", "more"];
export const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const HEX_DIGITS = /^[0-9a-fA-F]+$/;

// sRGB transfer functions and hex helpers.

/** Convert one gamma-encoded sRGB channel to linear light. */
export const srgbToLinear = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

/** Convert one linear channel to gamma-encoded sRGB. */
export const linearToSrgb = (c: number): number =>
  c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;

/** Return true when the value is a #rgb or #rrggbb string. */
export const isHex = (value: unknown): value is string =>
  Predicate.isString(value) && HEX_RE.test(value);

/** Return gamma-encoded sRGB channels for a #rgb or #rrggbb string. */
export const parseHex = (value: string): Option.Option<Rgb> => {
  const stripped = pyStrip(value).replace(/^#+/, "");
  const text = stripped.length === 3 ? [...stripped].map((ch) => ch + ch).join("") : stripped;
  if (text.length !== 6 || !HEX_DIGITS.test(text)) return Option.none();
  return Option.some([
    Number.parseInt(text.slice(0, 2), 16) / 255,
    Number.parseInt(text.slice(2, 4), 16) / 255,
    Number.parseInt(text.slice(4, 6), 16) / 255,
  ]);
};

const NAN_RGB: Rgb = [Number.NaN, Number.NaN, Number.NaN];

/**
 * Channels of a color that is known to be valid. Invalid text gives NaN channels, so a bad
 * value shows up as `#NaNNaNNaN` and never as a plausible color. Check outside input with
 * {@link isHex} first.
 */
const channels = (value: string): Rgb => Option.getOrElse(parseHex(value), () => NAN_RGB);

const byte = (c: number): string =>
  pyRound(Math.min(1, Math.max(0, c)) * 255)
    .toString(16)
    .padStart(2, "0");

/** Clip gamma-encoded channels to 0..1 and format them as #rrggbb. */
export const toHex = (rgb: Rgb): string => `#${byte(rgb[0])}${byte(rgb[1])}${byte(rgb[2])}`;

/** Return the lowercase #rrggbb form of a hex color. */
export const normalizeHex = (value: string): string => toHex(channels(value));

// OKLab, after Bjorn Ottosson (2020).

const cbrt3 = (v: number): number => copysign(Math.pow(Math.abs(v), 1 / 3), v);

/** Convert linear sRGB to OKLab. */
export const linearToOklab = (r: number, g: number, b: number): Rgb => {
  const l0 = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m0 = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s0 = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l = cbrt3(l0);
  const m = cbrt3(m0);
  const s = cbrt3(s0);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};

/** Convert OKLab to linear sRGB. The result can be out of gamut. */
export const oklabToLinear = (L: number, a: number, b: number): Rgb => {
  const l0 = L + 0.3963377774 * a + 0.2158037573 * b;
  const m0 = L - 0.1055613458 * a - 0.0638541728 * b;
  const s0 = L - 0.0894841775 * a - 1.291485548 * b;
  const l = Math.pow(l0, 3);
  const m = Math.pow(m0, 3);
  const s = Math.pow(s0, 3);
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
};

/** Convert OKLab to OKLCH with the hue in degrees. */
export const oklabToOklch = (L: number, a: number, b: number): Rgb => {
  const C = hypot(a, b);
  const H = C > 1e-6 ? pyMod(degrees(Math.atan2(b, a)), 360) : 0.0;
  return [L, C, H];
};

/** Convert OKLCH to OKLab. */
export const oklchToOklab = (L: number, C: number, H: number): Rgb => {
  const h = radians(H);
  return [L, C * Math.cos(h), C * Math.sin(h)];
};

/** Convert a hex color to OKLab. */
export const hexToOklab = (value: string): Rgb => {
  const [r, g, b] = channels(value);
  return linearToOklab(srgbToLinear(r), srgbToLinear(g), srgbToLinear(b));
};

/** Convert a hex color to OKLCH. */
export const hexToOklch = (value: string): Rgb => {
  const [L, a, b] = hexToOklab(value);
  return oklabToOklch(L, a, b);
};

/** Convert OKLab to hex. Channels outside the gamut are clipped. */
export const oklabToHex = (L: number, a: number, b: number): string => {
  const [r, g, bl] = oklabToLinear(L, a, b);
  return toHex([
    linearToSrgb(Math.max(0.0, r)),
    linearToSrgb(Math.max(0.0, g)),
    linearToSrgb(Math.max(0.0, bl)),
  ]);
};

/** Return true when the OKLCH color is inside the sRGB gamut. */
export const inGamut = (L: number, C: number, H: number, eps: number = 1e-6): boolean => {
  const [L2, a, b] = oklchToOklab(L, C, H);
  return oklabToLinear(L2, a, b).every((c) => -eps <= c && c <= 1 + eps);
};

const maxChromaCache = new Map<string, number>();

const maxChroma = (L: number, H: number): number => {
  if (L <= 0 || L >= 1) return 0.0;
  const key = `${L}|${H}`;
  const hit = maxChromaCache.get(key);
  if (hit !== undefined) return hit;
  let lo = 0.0;
  let hi = 0.5;
  for (let i = 0; i < 32; i++) {
    const mid = (lo + hi) / 2;
    if (inGamut(L, mid, H, 1e-6)) lo = mid;
    else hi = mid;
  }
  maxChromaCache.set(key, lo);
  return lo;
};

/** Return the largest OKLCH chroma inside sRGB for this lightness and hue. */
export const maxSrgbChroma = (L: number, H: number): number =>
  maxChroma(pyRoundN(L, 6), pyRoundN(pyMod(H, 360), 4));

/** Limit chroma to a margin of the sRGB maximum. Keep L and H. */
export const clampChroma = (
  L: number,
  C: number,
  H: number,
  margin: number = GAMUT_MARGIN,
): Rgb => {
  const lightness = Math.min(1.0, Math.max(0.0, L));
  return [
    lightness,
    Math.min(Math.max(C, 0.0), margin * maxSrgbChroma(lightness, H)),
    pyMod(H, 360),
  ];
};

/** Return the hex for an OKLCH color after a gamut clamp. */
export const oklchHex = (
  L: number,
  C: number,
  H: number,
  margin: number = GAMUT_MARGIN,
): string => {
  const [l, c, h] = clampChroma(L, C, H, margin);
  const [l2, a, b] = oklchToOklab(l, c, h);
  return oklabToHex(l2, a, b);
};

/** Mix two hex colors in OKLab. An amount of 0 gives a and 1 gives b. */
export const mixOklab = (a: string, b: string, amount: number): string => {
  const [la, aa, ba] = hexToOklab(a);
  const [lb, ab, bb] = hexToOklab(b);
  return oklabToHex(la + (lb - la) * amount, aa + (ab - aa) * amount, ba + (bb - ba) * amount);
};

// WCAG 2.1 luminance and contrast.

/** Return the WCAG 2.1 relative luminance of a hex color. */
export const relativeLuminance = (value: string): number => {
  const [r, g, b] = channels(value);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
};

/** Return the WCAG 2.1 contrast ratio between two hex colors. */
export const contrastRatio = (a: string, b: string): number => {
  const ya = relativeLuminance(a);
  const yb = relativeLuminance(b);
  const hi = Math.max(ya, yb);
  const lo = Math.min(ya, yb);
  return (hi + 0.05) / (lo + 0.05);
};

/** Return the lowest contrast between one color and a list of colors. */
export const minContrast = (color: string, others: ReadonlyArray<string>): number => {
  let lowest = Number.POSITIVE_INFINITY;
  for (const other of others) lowest = Math.min(lowest, contrastRatio(color, other));
  return lowest;
};

/** Return true when dark ink gives more contrast than white ink. */
export const isLight = (value: string): boolean => relativeLuminance(value) >= INK_FLIP_Y;

// Color vision deficiency simulation (Vienot, Brettel and Mollon 1999).
// These are the linear sRGB matrices that DaltonLens publishes.
const CVD: Readonly<Record<"protanopia" | "deuteranopia", ReadonlyArray<Rgb>>> = {
  protanopia: [
    [0.11238, 0.88762, 0.0],
    [0.11238, 0.88762, 0.0],
    [0.00401, -0.00401, 1.0],
  ],
  deuteranopia: [
    [0.29275, 0.70725, 0.0],
    [0.29275, 0.70725, 0.0],
    [-0.02234, 0.02234, 1.0],
  ],
};
export type CvdKind = "protanopia" | "deuteranopia";
export const CVD_KINDS: ReadonlyArray<CvdKind> = ["protanopia", "deuteranopia"];

/** Return how a hex color looks with protanopia or deuteranopia. */
export const simulateCvd = (value: string, kind: CvdKind): string => {
  const [r, g, b] = channels(value);
  const rgb = [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)] as const;
  const out = CVD[kind].map((row) =>
    linearToSrgb(Math.max(0.0, Math.min(1.0, pySum(row.map((m, i) => m * (rgb[i] ?? 0)))))),
  );
  return toHex([out[0] ?? 0, out[1] ?? 0, out[2] ?? 0]);
};

/** Return the OKLab distance between two hex colors. */
export const deltaE = (a: string, b: string): number => dist(hexToOklab(a), hexToOklab(b));

// Seeds.

/** A validated accent seed: a hue in degrees (0..360) or a hex color. */
export type Seed = number | string;

/** Validate outside input as a seed. A hue is a number from 0 to 360. */
export const parseSeed = (value: unknown): Option.Option<Seed> => {
  if (Predicate.isNumber(value))
    return value >= 0 && value <= 360 ? Option.some(value) : Option.none();
  return isHex(value) ? Option.some(value) : Option.none();
};

// Solvers.

/**
 * Move one color in lightness until it reaches a contrast target.
 * The hue stays fixed and the chroma stays inside the gamut.
 * The result is the passing color that is nearest to the start.
 */
export const solveLightness = (
  start: string,
  against: ReadonlyArray<string>,
  target: number,
  options: { readonly toward?: Mode; readonly chroma?: number } = {},
): string => {
  if (minContrast(start, against) >= target) return normalizeHex(start);
  const [L0, startChroma, H] = hexToOklch(start);
  const C0 = options.chroma ?? startChroma;
  const toward: Mode = options.toward ?? (isLight(against[0] ?? "#ffffff") ? DARK : LIGHT);
  const end = toward === DARK ? 0.0 : 1.0;
  const color = (L: number): string => oklchHex(L, C0, H, 1.0);
  if (minContrast(color(end), against) < target) return toward === DARK ? "#000000" : "#ffffff";
  let lo = L0;
  let hi = end;
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    if (minContrast(color(mid), against) >= target) hi = mid;
    else lo = mid;
  }
  let result = color(hi);
  // Hex rounding can lose a little contrast. Step on until it passes.
  const step = toward === DARK ? -0.002 : 0.002;
  let L = hi;
  while (minContrast(result, against) < target && 0.0 < L && L < 1.0) {
    L += step;
    result = color(L);
  }
  if (minContrast(result, against) < target) return toward === DARK ? "#000000" : "#ffffff";
  return result;
};

const cuspCache = new Map<number, readonly [number, number]>();

const cusp = (H: number): readonly [number, number] => {
  const hit = cuspCache.get(H);
  if (hit !== undefined) return hit;
  let best: readonly [number, number] = [0.6, 0.0];
  for (let step = 30; step < 96; step++) {
    const L = step / 100;
    const C = maxSrgbChroma(L, H);
    if (C > best[1]) best = [L, C];
  }
  cuspCache.set(H, best);
  return best;
};

/**
 * Return a solid fill for a hue, like Radix step 9.
 * The lightness follows the sRGB cusp of the hue.
 */
export const solidFromHue = (H: number, chroma: number = 0.2): string => {
  const [cuspL] = cusp(pyRoundN(pyMod(H, 360), 2));
  const L = Math.min(0.88, Math.max(0.55, cuspL));
  return oklchHex(L, chroma, H);
};

/**
 * Return the text color for a solid fill.
 * White is used when the fill luminance is below 0.179.
 * Otherwise the ink is a dark color of the same hue. Both choices give at least 4.5:1.
 */
export const solidInk = (solid: string): string => {
  if (relativeLuminance(solid) < INK_FLIP_Y) return "#ffffff";
  const [, C, H] = hexToOklch(solid);
  const dark = oklchHex(0.24, Math.min(C, 0.05), H);
  return solveLightness(dark, [solid], TEXT_TARGET, { toward: DARK });
};

/** Return the solid fill for a seed. A hex seed is already in sRGB, so it stays exact. */
export const seedSolid = (seed: Seed): string =>
  Predicate.isNumber(seed) ? solidFromHue(seed) : normalizeHex(seed);

/** Return the accent, accent-surface and accent-border colors. */
const soft = (solid: string, background: string, mode: Mode): readonly [string, string, string] =>
  mode === LIGHT
    ? [
        mixOklab(background, solid, 0.14),
        mixOklab(background, solid, 0.08),
        mixOklab(background, solid, 0.38),
      ]
    : [
        mixOklab(background, solid, 0.2),
        mixOklab(background, solid, 0.12),
        mixOklab(background, solid, 0.45),
      ];

export interface ModeTokens {
  readonly primary: string;
  readonly "primary-foreground": string;
  readonly "primary-edge": string;
  readonly "primary-ink": string;
  readonly accent: string;
  readonly "accent-surface": string;
  readonly "accent-border": string;
  readonly "accent-foreground": string;
  readonly ring: string;
}

/**
 * Solve the accent tokens for one mode and one surface.
 * The ink must pass on the background, card, muted, accent and accent-surface planes.
 */
export const solveMode = (
  seed: Seed,
  background: string,
  card: string | undefined,
  options: {
    readonly mode?: Mode;
    readonly contrast?: Contrast;
    readonly muted?: string | undefined;
  } = {},
): ModeTokens => {
  const mode = options.mode ?? LIGHT;
  const contrast = options.contrast ?? "normal";
  const cardColor = card ?? background;
  const muted = options.muted ?? cardColor;
  const solid = seedSolid(seed);
  const toward: Mode = mode === LIGHT ? DARK : LIGHT;
  const edge = solveLightness(solid, [background, cardColor], EDGE_TARGET, { toward });
  const [accent, accentSurface, accentBorder] = soft(solid, background, mode);
  const target = contrast === "more" ? MORE_SOLVE : TEXT_TARGET;
  const ink = solveLightness(solid, [background, cardColor, muted, accent, accentSurface], target, {
    toward,
  });
  return {
    primary: solid,
    "primary-foreground": solidInk(solid),
    "primary-edge": edge,
    "primary-ink": ink,
    accent,
    "accent-surface": accentSurface,
    "accent-border": accentBorder,
    "accent-foreground": ink,
    ring: ink,
  };
};

/** Solve the accent tokens for light and dark. Each mode has its own seed. */
export const solveAccent = (
  seeds: Readonly<Record<Mode, Seed>>,
  surfaces: {
    readonly lightBg: string;
    readonly darkBg: string;
    readonly contrast?: Contrast;
    readonly cardLight?: string | undefined;
    readonly cardDark?: string | undefined;
    readonly mutedLight?: string | undefined;
    readonly mutedDark?: string | undefined;
  },
): Readonly<Record<Mode, ModeTokens>> => {
  const contrast = surfaces.contrast ?? "normal";
  return {
    light: solveMode(seeds.light, surfaces.lightBg, surfaces.cardLight, {
      mode: LIGHT,
      contrast,
      muted: surfaces.mutedLight,
    }),
    dark: solveMode(seeds.dark, surfaces.darkBg, surfaces.cardDark, {
      mode: DARK,
      contrast,
      muted: surfaces.mutedDark,
    }),
  };
};

// The pure CSS envelope for --tp-hue. Each entry is (light, dark) OKLCH.
type LC = readonly [number, number];
export const HUE_ENVELOPE: ReadonlyArray<readonly [string, LC, LC]> = [
  ["primary", [0.5, 0.075], [0.5, 0.075]],
  ["primary-edge", [0.5, 0.075], [0.7, 0.08]],
  ["primary-ink", [0.42, 0.07], [0.83, 0.065]],
  ["accent", [0.95, 0.02], [0.3, 0.03]],
  ["accent-surface", [0.97, 0.012], [0.26, 0.022]],
  ["accent-border", [0.86, 0.04], [0.42, 0.05]],
];

/** Return CSS declarations that follow --tp-hue in pure CSS. */
export const hueEnvelopeCss = (fallbackHue: number): string => {
  const h = `var(--tp-hue,${fmtG(fallbackHue)})`;
  const parts = HUE_ENVELOPE.map(([name, [l1, c1], [l2, c2]]) => {
    const light = `oklch(${fmtFixed(l1, 2)} ${fmtG(c1)} ${h})`;
    const dark = `oklch(${fmtFixed(l2, 2)} ${fmtG(c2)} ${h})`;
    const value = l1 === l2 && c1 === c2 ? light : `light-dark(${light},${dark})`;
    return `--${name}:${value}`;
  });
  parts.push(
    "--primary-foreground:#fff",
    "--accent-foreground:var(--primary-ink)",
    "--ring:var(--primary-ink)",
  );
  return parts.join(";");
};

/** Return the envelope colors for one hue as hex, for tests. None when a color leaves sRGB. */
export const hueEnvelopeHex = (
  H: number,
  mode: Mode,
): Option.Option<Readonly<Record<string, string>>> => {
  const out: Record<string, string> = {};
  for (const [name, light, dark] of HUE_ENVELOPE) {
    const [L, C] = mode === LIGHT ? light : dark;
    if (!inGamut(L, C, H)) return Option.none();
    const [l, a, b] = oklchToOklab(L, C, H);
    out[name] = oklabToHex(l, a, b);
  }
  out["primary-foreground"] = "#ffffff";
  return Option.some(out);
};
