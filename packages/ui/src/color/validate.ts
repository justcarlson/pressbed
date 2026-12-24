/** Check Pigment tokens for WCAG contrast, sRGB gamut, and CVD separation. */
import { ref } from "../assets.ts";
import { fmtFixed } from "../py.ts";
import * as S from "./solve.ts";
import * as T from "./tokens.ts";

/** Lowest OKLab distance between any two chart colors after CVD simulation. */
export const CVD_MIN_PAIR = 0.035;
/** Lowest OKLab distance between neighbor chart colors after CVD simulation. */
export const CVD_MIN_NEIGHBOR = 0.045;

/** Python prints a float with `{minimum}`: 4.5, 7.0, 3.0. */
const pyFloat = (value: number): string =>
  Number.isInteger(value) ? value.toFixed(1) : String(value);

const check = (
  failures: Array<string>,
  label: string,
  fg: string,
  bg: string,
  minimum: number,
): void => {
  const ratio = S.contrastRatio(fg, bg);
  if (ratio < minimum)
    failures.push(
      `${label}: ${fg} on ${bg} is ${fmtFixed(ratio, 2)}:1, needs ${pyFloat(minimum)}:1`,
    );
};

/** Python `repr` of a string, enough for color values: single quotes unless the text has one. */
const pyRepr = (value: string): string =>
  value.includes("'") && !value.includes('"')
    ? `"${value}"`
    : `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

const tok = (tokens: T.Tokens, key: string): string => ref(tokens, key);

type Pair = readonly [name: string, ink: string, plane: string, minimum: number];

/** Each ink against each of its planes, named `ink/plane`. */
const grid = (
  inks: ReadonlyArray<string>,
  planesOf: (ink: string) => ReadonlyArray<string>,
  minimum: number,
): ReadonlyArray<Pair> =>
  inks.flatMap((ink) =>
    planesOf(ink).map((plane): Pair => [`${ink}/${plane}`, ink, plane, minimum]),
  );

/** The chart colors of a token set, in slot order. */
export const chartColors = (tokens: T.Tokens): ReadonlyArray<string> =>
  T.CHART_KEYS.map((key) => tok(tokens, key));

/** Return the contrast failures in one mode's token set. */
export const checkMode = (
  tokens: T.Tokens,
  options: { readonly contrast?: S.Contrast; readonly label?: string } = {},
): ReadonlyArray<string> => {
  const contrast = options.contrast ?? "normal";
  const label = options.label ?? "";
  const failures: Array<string> = [];
  const text = contrast === "more" ? S.MORE_TARGET : S.TEXT_MIN;
  for (const [key, value] of Object.entries(tokens)) {
    if (!S.isHex(value)) failures.push(`${label}${key}: ${pyRepr(value)} is not an sRGB hex color`);
  }
  const financePairs: ReadonlyArray<Pair> = Object.hasOwn(tokens, "viz-up")
    ? [
        ...grid(["viz-up"], () => ["background", "card", "viz-up-soft"], text),
        ...grid(["viz-down"], () => ["background", "card", "viz-down-soft"], text),
        ...grid(["viz-flat", "viz-annotation"], () => ["background", "card"], text),
        ...grid(["viz-crosshair"], () => ["background", "card"], S.EDGE_MIN),
        ...(Object.hasOwn(tokens, "viz-up-cb")
          ? [
              ...grid(["viz-up-cb"], () => ["background", "card", "viz-up-cb-soft"], text),
              ...grid(["viz-down-cb"], () => ["background", "card", "viz-down-cb-soft"], text),
            ]
          : []),
      ]
    : [];
  const pairs: ReadonlyArray<Pair> = [
    ...grid(
      ["foreground", "muted-foreground", "heading"],
      () => ["background", "card", "muted"],
      text,
    ),
    ...grid(["viz-label"], () => ["background", "card"], text),
    ["code", "code-foreground", "code-background", text],
    ["solid", "primary-foreground", "primary", S.TEXT_MIN],
    ...grid(
      ["primary-ink"],
      () => ["background", "card", "muted", "accent", "accent-surface"],
      text,
    ),
    ...grid(["primary-edge"], () => ["background", "card"], S.EDGE_MIN),
    ...grid(T.STATUS_KEYS, (key) => ["background", "card", `${key}-surface`], text),
    ...grid(T.CHART_KEYS, () => ["background", "card"], S.EDGE_MIN),
    ...financePairs,
  ];
  for (const [name, ink, plane, minimum] of pairs)
    check(failures, `${label}${name}`, tok(tokens, ink), tok(tokens, plane), minimum);
  return failures;
};

export interface CvdValues {
  readonly pair: number;
  readonly neighbor: number;
}

const minOf = (values: ReadonlyArray<number>): number =>
  values.reduce((a, b) => (b < a ? b : a), Infinity);

/** Return the lowest pair and neighbor distances for each CVD kind. */
export const cvdReport = (
  colors: ReadonlyArray<string>,
): ReadonlyArray<readonly [string, CvdValues]> =>
  ["normal", ...S.CVD_KINDS].map((kind) => {
    const sim = kind === "normal" ? colors : colors.map((c) => S.simulateCvd(c, kind as S.CvdKind));
    const pairs = sim.flatMap((a, i) => sim.slice(i + 1).map((b) => S.deltaE(a, b)));
    const neighbors = sim.slice(1).map((b, i) => S.deltaE(sim[i] ?? "", b));
    return [kind, { pair: minOf(pairs), neighbor: minOf(neighbors) }] as const;
  });

/** Return CVD separation failures for a list of chart colors. */
export const checkCvd = (
  colors: ReadonlyArray<string>,
  label: string = "",
): ReadonlyArray<string> => {
  const failures: Array<string> = [];
  for (const [kind, values] of cvdReport(colors)) {
    if (values.pair < CVD_MIN_PAIR) {
      failures.push(
        `${label}${kind}: closest pair is ${fmtFixed(values.pair, 3)}, needs ${CVD_MIN_PAIR}`,
      );
    }
    if (values.neighbor < CVD_MIN_NEIGHBOR) {
      failures.push(
        `${label}${kind}: closest neighbors are ${fmtFixed(values.neighbor, 3)}, needs ${CVD_MIN_NEIGHBOR}`,
      );
    }
  }
  return failures;
};

/** Return every theme and surface context. */
export const contexts = (): ReadonlyArray<readonly [T.Kind, string]> => [
  ...[...T.presets().keys()].map((id) => ["theme", id] as const),
  ...Object.keys(T.surfaces()).map((id) => ["surface", id] as const),
];

const SOFT_FINANCE_KEYS = [
  "viz-up-soft",
  "viz-down-soft",
  "viz-up-cb-soft",
  "viz-down-cb-soft",
] as const;

const checkVizVisibility = (tokens: T.Tokens, label: string): ReadonlyArray<string> => {
  const failures: Array<string> = [];
  const background = tok(tokens, "background");
  for (const key of SOFT_FINANCE_KEYS) {
    const value = tokens[key];
    if (value === undefined) continue;
    const ratio = S.contrastRatio(value, background);
    const distance = S.deltaE(value, background);
    if (ratio < 1.55 && distance < 0.11) {
      failures.push(
        `${label}${key}: ${value} on ${background} blends into the canvas ` +
          `(${fmtFixed(ratio, 2)}:1, dE ${fmtFixed(distance, 3)})`,
      );
    }
  }
  for (let level = 1; level <= T.RAMP_SLOTS; level++) {
    const seq = tokens[`seq-${level}`];
    const ink = tokens[`seq-ink-${level}`];
    if (seq === undefined || ink === undefined) continue;
    const ratio = S.contrastRatio(ink, seq);
    if (ratio < S.TEXT_MIN) {
      failures.push(
        `${label}seq-ink-${level}: ${ink} on ${seq} is ${fmtFixed(ratio, 2)}:1, needs ${S.TEXT_MIN}:1`,
      );
    }
    const canvasRatio = S.contrastRatio(seq, background);
    const canvasDistance = S.deltaE(seq, background);
    if (canvasRatio < 1.55 && canvasDistance < 0.13) {
      failures.push(
        `${label}seq-${level}: ${seq} on ${background} blends into the canvas ` +
          `(${fmtFixed(canvasRatio, 2)}:1, dE ${fmtFixed(canvasDistance, 3)})`,
      );
    }
  }
  return failures;
};

/** Check every preset, surface, accent, and viz set in both modes. */
export const validateAll = (): ReadonlyArray<string> => {
  const failures: Array<string> = [];
  for (const [kind, ident] of contexts()) {
    for (const mode of S.MODES) {
      for (const accent of [undefined, ...Object.keys(T.accents())]) {
        const accentLabel = accent === undefined ? "" : `${accent}:`;
        for (const contrast of S.CONTRASTS) {
          const tokens = T.modeTokens(kind, ident, mode, { accent, contrast });
          failures.push(
            ...checkMode(tokens, {
              contrast,
              label: `${kind}:${ident}:${mode}:${accentLabel}${contrast}:`,
            }),
          );
        }
      }
      for (const viz of Object.keys(T.vizSets())) {
        const tokens = T.modeTokens(kind, ident, mode, { viz });
        const label = `${kind}:${ident}:${mode}:${viz}:`;
        failures.push(...checkMode(tokens, { label }));
        failures.push(...checkCvd(chartColors(tokens), label));
        if (!(kind === "surface" && T.surfaces()[ident]?.ramp === "wire")) {
          failures.push(...checkVizVisibility(tokens, label));
        }
        if (viz !== "monochrome" && !(kind === "surface" && ident === "wire")) {
          const cbPair = [tok(tokens, "viz-up-cb"), tok(tokens, "viz-down-cb")];
          failures.push(...checkCvd(cbPair, `${label}finance-cb:`));
        }
      }
    }
  }
  return failures;
};
