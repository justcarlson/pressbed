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
  const planes = ["background", "card", "muted"];
  for (const ink of ["foreground", "muted-foreground", "heading"]) {
    for (const plane of planes)
      check(failures, `${label}${ink}/${plane}`, tok(tokens, ink), tok(tokens, plane), text);
  }
  check(
    failures,
    `${label}code`,
    tok(tokens, "code-foreground"),
    tok(tokens, "code-background"),
    text,
  );
  check(
    failures,
    `${label}solid`,
    tok(tokens, "primary-foreground"),
    tok(tokens, "primary"),
    S.TEXT_MIN,
  );
  for (const plane of ["background", "card", "muted", "accent", "accent-surface"]) {
    check(
      failures,
      `${label}primary-ink/${plane}`,
      tok(tokens, "primary-ink"),
      tok(tokens, plane),
      text,
    );
  }
  for (const plane of ["background", "card"]) {
    check(
      failures,
      `${label}primary-edge/${plane}`,
      tok(tokens, "primary-edge"),
      tok(tokens, plane),
      S.EDGE_MIN,
    );
  }
  for (const key of T.STATUS_KEYS) {
    for (const plane of ["background", "card", `${key}-surface`]) {
      check(failures, `${label}${key}/${plane}`, tok(tokens, key), tok(tokens, plane), text);
    }
  }
  for (let i = 1; i <= T.CHART_SLOTS; i++) {
    for (const plane of ["background", "card"]) {
      check(
        failures,
        `${label}chart-${i}/${plane}`,
        tok(tokens, `chart-${i}`),
        tok(tokens, plane),
        S.EDGE_MIN,
      );
    }
  }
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

/** Check every preset, surface, accent, and viz set in both modes. */
export const validateAll = (): ReadonlyArray<string> => {
  const failures: Array<string> = [];
  for (const [kind, ident] of contexts()) {
    for (const mode of S.MODES) {
      for (const contrast of S.CONTRASTS) {
        const tokens = T.modeTokens(kind, ident, mode, { contrast });
        failures.push(
          ...checkMode(tokens, { contrast, label: `${kind}:${ident}:${mode}:${contrast}:` }),
        );
      }
      for (const accent of Object.keys(T.accents())) {
        for (const contrast of S.CONTRASTS) {
          const tokens = T.modeTokens(kind, ident, mode, { accent, contrast });
          failures.push(
            ...checkMode(tokens, {
              contrast,
              label: `${kind}:${ident}:${mode}:${accent}:${contrast}:`,
            }),
          );
        }
      }
      for (const viz of Object.keys(T.vizSets())) {
        const tokens = T.modeTokens(kind, ident, mode, { viz });
        const label = `${kind}:${ident}:${mode}:${viz}:`;
        failures.push(...checkMode(tokens, { label }));
        const charts = Array.from({ length: T.CHART_SLOTS }, (_, i) =>
          tok(tokens, `chart-${i + 1}`),
        );
        failures.push(...checkCvd(charts, label));
      }
    }
  }
  return failures;
};
