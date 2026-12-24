/**
 * Build Pigment design tokens and CSS rules from presets and primitives.
 *
 * The data comes from `tailplan_ui/palettes/*.json` and `tailplan_ui/color/primitives.json`.
 * Every step follows the Python reference so the solved tokens match exactly.
 */
import { Option, Predicate, Record } from "effect";
import { type ModeColors, loadPalettes, loadPrimitives, ref } from "../assets.ts";
import { VIZ_TOKEN_ALIASES } from "../contract.ts";
import { pySum } from "../py.ts";
import * as S from "./solve.ts";

export type Kind = "theme" | "surface";
export type Pinned = S.Mode | undefined;
/** An accent id, a hex seed, a hue, or a seed for each mode. */
export type AccentSpec = S.Seed | { readonly light: S.Seed; readonly dark: S.Seed };
export type Tokens = Readonly<Record<string, string>>;

export const DEFAULT_THEME = "warm-editorial";
export const DEFAULT_VIZ = "editorial";
export const CHART_SLOTS = 8;
export const RAMP_SLOTS = 5;

// Attribute aliases for retired single-mode theme ids. They pin one mode.
export const THEME_ALIASES: Readonly<Record<string, readonly [string, S.Mode]>> = {
  "flexoki-light": ["flexoki", S.LIGHT],
  "catppuccin-latte": ["catppuccin", S.LIGHT],
  "gruvbox-light": ["gruvbox", S.LIGHT],
  "solarized-light": ["solarized", S.LIGHT],
};
// The full map from tailplan_themes ids, for the Wave U3 migration.
export const LEGACY_ALIASES: Readonly<Record<string, readonly [string, S.Mode]>> = {
  ...THEME_ALIASES,
  "warm-editorial": ["warm-editorial", S.LIGHT],
  "tokyo-night": ["tokyo-night", S.DARK],
  nord: ["nord", S.DARK],
  dracula: ["dracula", S.DARK],
};

export const NEUTRAL_KEYS: ReadonlyArray<string> = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "muted",
  "muted-foreground",
  "secondary",
  "secondary-foreground",
  "border",
  "border-subtle",
  "border-strong",
  "input",
  "code-background",
  "code-foreground",
  "heading",
  "text",
  "surface",
];
export const STATUS_KEYS = ["destructive", "warning", "success", "info"] as const;
export const ACCENT_KEYS: ReadonlyArray<string> = [
  "primary",
  "primary-foreground",
  "primary-edge",
  "primary-ink",
  "accent",
  "accent-foreground",
  "accent-surface",
  "accent-border",
  "ring",
];
const range = (count: number): ReadonlyArray<number> => Array.from({ length: count }, (_, i) => i);
export const CHART_KEYS: ReadonlyArray<string> = range(CHART_SLOTS).map((i) => `chart-${i + 1}`);
const instruments = ["viz-grid", "viz-axis", "viz-track", "viz-label"];
export const FINANCE_KEYS: ReadonlyArray<string> = [
  "viz-up",
  "viz-down",
  "viz-flat",
  "viz-up-soft",
  "viz-down-soft",
  "viz-crosshair",
  "viz-annotation",
  "viz-up-cb",
  "viz-down-cb",
  "viz-up-cb-soft",
  "viz-down-cb-soft",
];
export const VIZ_KEYS: ReadonlyArray<string> = [
  ...instruments,
  ...FINANCE_KEYS,
  ...CHART_KEYS,
  ...range(RAMP_SLOTS).map((i) => `seq-${i + 1}`),
  ...range(RAMP_SLOTS).map((i) => `seq-ink-${i + 1}`),
  ...range(RAMP_SLOTS).map((i) => `div-${i + 1}`),
];
// Ink tokens change with data-ui-contrast="more".
export const INK_KEYS: ReadonlyArray<string> = [
  "foreground",
  "card-foreground",
  "popover-foreground",
  "secondary-foreground",
  "muted-foreground",
  "code-foreground",
  "heading",
  "text",
  ...STATUS_KEYS,
];

const memo = <A>(cache: Map<string, A>, key: string, compute: () => A): A => {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const value = compute();
  cache.set(key, value);
  return value;
};

// Data access.

export const presets = loadPalettes;
export const primitives = loadPrimitives;
export const surfaces = () => primitives().surfaces;
export const accents = () => primitives().accents;
export const vizSets = () => primitives().viz;

const palette = (ident: string) => Option.getOrThrow(Option.fromNullishOr(presets().get(ident)));

/** Return the preset id and the pinned mode for a theme name or alias. None when it is unknown. */
export const resolveTheme = (
  name: string,
): Option.Option<readonly [string, S.Mode | undefined]> => {
  const alias = Record.get(THEME_ALIASES, name);
  if (Option.isSome(alias)) return Option.some([alias.value[0], alias.value[1]]);
  return presets().has(name) ? Option.some([name, undefined]) : Option.none();
};

// Raw per-mode colors for each context.

const surfaceRaw = (surfaceId: string, mode: S.Mode): ModeColors => {
  const prim = primitives();
  const spec = ref(prim.surfaces, surfaceId);
  const ramp = ref(prim.ramps, spec.ramp)[mode];
  const H = spec.hue;
  const C = spec.chroma;
  const hex = (L: number): string => S.oklchHex(L, C, H);
  const statusL = mode === S.LIGHT ? 0.52 : 0.74;
  const wire = C === 0 && spec.ramp === "wire";
  const status = (entry: { readonly hue: number; readonly chroma: number }): string =>
    S.oklchHex(statusL, wire ? 0 : entry.chroma, entry.hue);
  const foreground = hex(ramp.foreground);
  return {
    background: hex(ramp.background),
    card: hex(ramp.card),
    muted: hex(ramp.muted),
    border: hex(ramp.border),
    "border-strong": hex(ramp["border-strong"]),
    foreground,
    "muted-foreground": hex(ramp["muted-foreground"]),
    "code-background": hex(ramp["code-background"]),
    "code-foreground": foreground,
    destructive: status(prim.status.destructive),
    warning: status(prim.status.warning),
    success: status(prim.status.success),
    info: status(prim.status.info),
    accent: ref(prim.accents, spec.accent)[mode],
  };
};

/** Return the raw colors of a theme or surface for one mode. */
export const contextRaw = (kind: Kind, ident: string, mode: S.Mode): ModeColors =>
  kind === "theme" ? palette(ident).modes[mode] : surfaceRaw(ident, mode);

/** Return radius and line style for a context. */
export const contextStyle = (
  kind: Kind,
  ident: string,
): { readonly radius: string; readonly line: string } => {
  const spec = kind === "theme" ? palette(ident) : ref(surfaces(), ident);
  return { radius: spec.radius ?? "8px", line: spec.line ?? "solid" };
};

/** Return the default viz set for a context. */
export const contextViz = (kind: Kind, ident: string): string =>
  kind === "theme"
    ? (palette(ident).viz ?? DEFAULT_VIZ)
    : ref(surfaces(), ident).ramp === "wire"
      ? "monochrome"
      : DEFAULT_VIZ;

/** Return the default accent seed for each mode. */
export const contextAccentSeed = (
  kind: Kind,
  ident: string,
): { readonly light: string; readonly dark: string } => ({
  light: contextRaw(kind, ident, S.LIGHT).accent,
  dark: contextRaw(kind, ident, S.DARK).accent,
});

// Solved tokens.

const softSurface = (background: string, color: string, mode: S.Mode): string =>
  S.mixOklab(background, color, mode === S.LIGHT ? 0.12 : 0.2);

const neutralCache = new Map<string, Tokens>();

/** Return solved neutral and status tokens for one context and mode. */
export const neutralTokens = (
  kind: Kind,
  ident: string,
  mode: S.Mode,
  contrast: S.Contrast = "normal",
): Tokens =>
  memo(neutralCache, `${kind}|${ident}|${mode}|${contrast}`, () => {
    const raw = contextRaw(kind, ident, mode);
    const target = contrast === "more" ? S.MORE_SOLVE : S.TEXT_TARGET;
    const bg = S.normalizeHex(raw.background);
    const card = S.normalizeHex(raw.card);
    const muted = S.normalizeHex(raw.muted);
    const toward: S.Mode = mode === S.LIGHT ? S.DARK : S.LIGHT;
    const planes = [bg, card, muted];
    const ink = (value: string, against: ReadonlyArray<string> = planes): string =>
      S.solveLightness(value, against, target, { toward });
    const fg = ink(raw.foreground);
    const codeBg = S.normalizeHex(raw["code-background"]);
    const border = S.normalizeHex(raw.border);
    const out: Record<string, string> = {
      background: bg,
      foreground: fg,
      card,
      "card-foreground": fg,
      popover: card,
      "popover-foreground": fg,
      muted,
      "muted-foreground": ink(raw["muted-foreground"]),
      secondary: muted,
      "secondary-foreground": fg,
      border,
      "border-subtle": S.mixOklab(border, bg, 0.5),
      "border-strong": S.normalizeHex(raw["border-strong"]),
      input: S.normalizeHex(raw["border-strong"]),
      "code-background": codeBg,
      "code-foreground": ink(raw["code-foreground"], [codeBg]),
      heading: ink(raw.heading ?? raw.foreground),
      text: fg,
      surface: muted,
    };
    for (const key of STATUS_KEYS) {
      const seed = S.normalizeHex(raw[key]);
      const surface = softSurface(bg, seed, mode);
      out[`${key}-surface`] = surface;
      out[key] = ink(seed, [bg, card, surface]);
    }
    return out;
  });

/** Turn an accent spec into the seed for one mode. */
const accentSeed = (spec: AccentSpec, mode: S.Mode): S.Seed => {
  if (Predicate.isObject(spec)) return spec[mode];
  if (Predicate.isString(spec)) {
    const entry = Record.get(accents(), spec);
    if (Option.isSome(entry)) return entry.value[mode];
  }
  return spec;
};

const specKey = (spec: AccentSpec): string =>
  Predicate.isObject(spec) ? `{light=${spec.light},dark=${spec.dark}}` : `${typeof spec}:${spec}`;

const accentCache = new Map<string, Tokens>();

/**
 * Solve an accent against a context for one mode.
 * The spec is an accent id, a hex seed, a hue, or a per-mode object.
 */
export const accentTokens = (
  kind: Kind,
  ident: string,
  spec: AccentSpec,
  mode: S.Mode,
  contrast: S.Contrast = "normal",
): Tokens =>
  memo(accentCache, `${kind}|${ident}|${specKey(spec)}|${mode}|${contrast}`, () => {
    const neutral = neutralTokens(kind, ident, mode);
    return {
      ...S.solveMode(accentSeed(spec, mode), ref(neutral, "background"), ref(neutral, "card"), {
        mode,
        contrast,
        muted: ref(neutral, "muted"),
      }),
    };
  });

/** Return eight grays that each pass the chart target. */
const monoScale = (against: ReadonlyArray<string>, mode: S.Mode): ReadonlyArray<string> => {
  const stops = range(CHART_SLOTS);
  if (mode === S.LIGHT) {
    const edge = S.solveLightness("#bdbdbd", against, S.EDGE_TARGET, { toward: S.DARK });
    const top = S.hexToOklch(edge)[0];
    return stops.map((i) =>
      S.solveLightness(
        S.oklchHex(0.16 + ((top - 0.16) * i) / (CHART_SLOTS - 1), 0, 0),
        against,
        S.EDGE_TARGET,
      ),
    );
  }
  const edge = S.solveLightness("#404040", against, S.EDGE_TARGET, { toward: S.LIGHT });
  const low = S.hexToOklch(edge)[0];
  return stops.map((i) =>
    S.solveLightness(
      S.oklchHex(0.97 - ((0.97 - low) * i) / (CHART_SLOTS - 1), 0, 0),
      against,
      S.EDGE_TARGET,
    ),
  );
};

type Views = ReadonlyArray<readonly [number, number, number]>;

const viewCache = new Map<string, Views>();

const views = (color: string): Views =>
  memo(viewCache, color, () => [
    S.hexToOklab(color),
    S.hexToOklab(S.simulateCvd(color, "protanopia")),
    S.hexToOklab(S.simulateCvd(color, "deuteranopia")),
  ]);

/** Return the summed squared shortfall of all pair distances below the goal. */
const penalty = (colors: ReadonlyArray<string>, goal: number): number => {
  const all = colors.map(views);
  let total = 0.0;
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      const left = all[i] ?? [];
      const right = all[j] ?? [];
      for (let k = 0; k < Math.min(left.length, right.length); k++) {
        const a = left[k] ?? [0, 0, 0];
        const b = right[k] ?? [0, 0, 0];
        const d = Math.sqrt(pySum(a.map((x, n) => (x - (b[n] ?? 0)) * (x - (b[n] ?? 0)))));
        if (d < goal) total += (goal - d) * (goal - d);
      }
    }
  }
  return total;
};

const DELTAS = [-0.1, -0.05, -0.02, 0.02, 0.05, 0.1] as const;

/**
 * Move chart colors in lightness until they stay apart under CVD.
 *
 * Each step tries some lightness moves for each color. A move must keep the chart contrast
 * target on every plane. The step keeps the move that most reduces the pair shortfall.
 */
export const spread = (
  start: ReadonlyArray<string>,
  against: ReadonlyArray<string>,
  options: { readonly goal?: number; readonly steps?: number } = {},
): ReadonlyArray<string> => {
  const goal = options.goal ?? 0.06;
  const steps = options.steps ?? 120;
  const colors = [...start];
  let best = penalty(colors, goal);
  for (let step = 0; step < steps; step++) {
    if (best <= 0) break;
    let choice:
      | { readonly score: number; readonly index: number; readonly moved: string }
      | undefined;
    colors.forEach((value, index) => {
      const [L, C, H] = S.hexToOklch(value);
      for (const delta of DELTAS) {
        const moved = S.oklchHex(L + delta, C, H, 1.0);
        if (moved === value || S.minContrast(moved, against) < S.EDGE_TARGET) continue;
        const trial = [...colors.slice(0, index), moved, ...colors.slice(index + 1)];
        const score = penalty(trial, goal);
        if (score < best - 1e-9 && (choice === undefined || score < choice.score))
          choice = { score, index, moved };
      }
    });
    if (choice === undefined) break;
    best = choice.score;
    colors[choice.index] = choice.moved;
  }
  return colors;
};

const vizCache = new Map<string, Tokens>();

/** Return chart, sequential, and diverging tokens for one context and mode. */
export const vizTokens = (
  kind: Kind,
  ident: string,
  vizId: string,
  mode: S.Mode,
  contrast: S.Contrast = "normal",
  financePalette: "classic" | "cb-safe" = "classic",
): Tokens =>
  memo(vizCache, `${kind}|${ident}|${vizId}|${mode}|${contrast}|${financePalette}`, () => {
    const spec = ref(vizSets(), vizId);
    const neutral = neutralTokens(kind, ident, mode, contrast);
    const against = [ref(neutral, "background"), ref(neutral, "card")];
    const toward: S.Mode = mode === S.LIGHT ? S.DARK : S.LIGHT;
    const generated = Predicate.isNotUndefined(spec.generator) && spec.generator.length > 0;
    const wire = generated || (kind === "surface" && ref(surfaces(), ident).ramp === "wire");
    const charts = generated
      ? monoScale(against, mode)
      : spread(
          (spec[mode] ?? []).map((c) =>
            S.solveLightness(S.normalizeHex(c), against, S.EDGE_TARGET, { toward }),
          ),
          against,
        );
    const ink = ref(neutral, "foreground");
    const bg = ref(neutral, "background");
    const more = contrast === "more";
    const textTarget = more ? S.MORE_SOLVE : S.TEXT_TARGET;
    const edgeTarget = more ? S.TEXT_TARGET : S.EDGE_TARGET;
    const track = S.mixOklab(bg, ink, more ? 0.28 : 0.32);
    const fin = primitives().finance;
    const finSeedL = mode === S.LIGHT ? 0.5 : 0.74;
    const solveFinanceTone = (
      entry: { readonly hue: number; readonly chroma: number },
      monoBias = 0,
    ): { readonly color: string; readonly soft: string } => {
      const seed = S.oklchHex(
        Math.max(0.18, Math.min(0.92, finSeedL + (wire ? monoBias : 0))),
        wire ? 0 : entry.chroma,
        wire ? 0 : entry.hue,
      );
      // A crisp tint needs real separation from the canvas in both modes.
      const soft = S.mixOklab(bg, seed, mode === S.LIGHT ? 0.48 : 0.32);
      const color = S.solveLightness(seed, [...against, soft], textTarget, { toward });
      return { color, soft };
    };
    const monoDownBias = mode === S.LIGHT ? -0.14 : 0.14;
    const classicUp = solveFinanceTone(fin.classic.up);
    const classicDown = solveFinanceTone(fin.classic.down, monoDownBias);
    const cbUp = solveFinanceTone(fin["cb-safe"].up);
    const cbDown = solveFinanceTone(fin["cb-safe"].down, monoDownBias);
    const activeUp = financePalette === "cb-safe" ? cbUp : classicUp;
    const activeDown = financePalette === "cb-safe" ? cbDown : classicDown;
    const annSpec =
      financePalette === "cb-safe" ? fin["cb-safe"].annotation : fin.classic.annotation;
    const annotation = S.solveLightness(
      S.oklchHex(finSeedL, wire ? 0 : annSpec.chroma, wire ? 0 : annSpec.hue),
      against,
      textTarget,
      { toward },
    );
    const crosshair = S.solveLightness(
      S.mixOklab(bg, ink, more ? 0.65 : 0.48),
      against,
      edgeTarget,
      { toward },
    );
    const out: Record<string, string> = {
      "viz-grid": S.mixOklab(bg, ink, more ? 0.36 : 0.17),
      "viz-track": against.includes(track) ? S.mixOklab(track, ink, 0.035) : track,
      "viz-axis": more ? ink : ref(neutral, "muted-foreground"),
      "viz-label": ref(neutral, "muted-foreground"),
      "viz-up": activeUp.color,
      "viz-down": activeDown.color,
      "viz-flat": more ? ink : ref(neutral, "muted-foreground"),
      "viz-up-soft": activeUp.soft,
      "viz-down-soft": activeDown.soft,
      "viz-crosshair": crosshair,
      "viz-annotation": annotation,
      "viz-up-cb": cbUp.color,
      "viz-down-cb": cbDown.color,
      "viz-up-cb-soft": cbUp.soft,
      "viz-down-cb-soft": cbDown.soft,
    };
    charts.forEach((c, i) => {
      out[`chart-${i + 1}`] = c;
    });
    const hue = spec.sequential;
    const chroma = generated ? 0 : 0.13;
    const [seqL, divL] =
      mode === S.LIGHT
        ? ([
            [0.78, 0.68, 0.57, 0.45, 0.32],
            [0.45, 0.68, 0.93, 0.68, 0.45],
          ] as const)
        : ([
            [0.44, 0.54, 0.63, 0.75, 0.87],
            [0.8, 0.6, 0.34, 0.6, 0.8],
          ] as const);
    seqL.forEach((L, i) => {
      const color = S.oklchHex(L, chroma, hue);
      out[`seq-${i + 1}`] = color;
      const inkForCell = [ink, bg, "#000000", "#ffffff"].reduce((best, candidate) =>
        S.contrastRatio(candidate, color) > S.contrastRatio(best, color) ? candidate : best,
      );
      out[`seq-ink-${i + 1}`] = inkForCell;
    });
    const [left, right] = spec.diverging;
    const divHues: ReadonlyArray<number | undefined> = [left, left, undefined, right, right];
    divL.forEach((L, i) => {
      const H = divHues[i];
      const c = H === undefined ? 0.006 : i === 0 || i === 4 ? 0.15 : 0.09;
      out[`div-${i + 1}`] = S.oklchHex(L, generated ? 0 : c, H === undefined || H === 0 ? 0 : H);
    });
    return out;
  });

/** Return every color token for one context and mode. */
export const modeTokens = (
  kind: Kind,
  ident: string,
  mode: S.Mode,
  options: {
    readonly accent?: AccentSpec | undefined;
    readonly viz?: string | undefined;
    readonly contrast?: S.Contrast;
    readonly financePalette?: "classic" | "cb-safe";
  } = {},
): Tokens => {
  const contrast = options.contrast ?? "normal";
  const spec = options.accent ?? contextAccentSeed(kind, ident);
  const viz =
    Predicate.isNotUndefined(options.viz) && options.viz.length > 0
      ? options.viz
      : contextViz(kind, ident);
  return {
    ...neutralTokens(kind, ident, mode, contrast),
    ...accentTokens(kind, ident, spec, mode, contrast),
    ...vizTokens(kind, ident, viz, mode, contrast, options.financePalette),
  };
};

// CSS output.

const cssValue = (light: string, dark: string, pinned: Pinned): string => {
  if (pinned === S.LIGHT) return light;
  if (pinned === S.DARK) return dark;
  return light === dark ? light : `light-dark(${light},${dark})`;
};

/** Return --token declarations that pair light and dark values. */
export const declarations = (
  light: Tokens,
  dark: Tokens,
  keys: ReadonlyArray<string>,
  pinned: Pinned = undefined,
): ReadonlyArray<string> =>
  keys.flatMap((key) => {
    const l = light[key];
    return l === undefined ? [] : [`--${key}:${cssValue(l, dark[key] ?? l, pinned)}`];
  });

/** Return one CSS rule, or an empty string when there are no declarations. */
export const rule = (selector: string, decls: ReadonlyArray<string>): string =>
  decls.length > 0 ? `${selector}{${decls.join(";")}}` : "";

/** Return the declarations for a theme or surface block. */
export const contextDecls = (
  kind: Kind,
  ident: string,
  options: {
    readonly pinned?: Pinned;
    readonly withViz?: boolean;
    readonly contrast?: S.Contrast;
  } = {},
): ReadonlyArray<string> => {
  const contrast = options.contrast ?? "normal";
  const light = modeTokens(kind, ident, S.LIGHT, { contrast });
  const dark = modeTokens(kind, ident, S.DARK, { contrast });
  const keys = [
    ...NEUTRAL_KEYS,
    ...STATUS_KEYS.flatMap((s) => [s, `${s}-surface`]),
    ...ACCENT_KEYS,
    ...(options.withViz === true ? VIZ_KEYS : []),
  ];
  const decls = [...declarations(light, dark, keys, options.pinned)];
  const style = contextStyle(kind, ident);
  decls.push(`--radius:${style.radius}`, `--line:${style.line}`);
  if (options.pinned !== undefined) decls.unshift(`color-scheme:${options.pinned}`);
  return decls;
};

/** Return the ink declarations for one data-ui-contrast value. */
export const contrastDecls = (
  kind: Kind,
  ident: string,
  accent: AccentSpec | undefined = undefined,
  pinned: Pinned = undefined,
  contrast: S.Contrast = "more",
  withViz = false,
): ReadonlyArray<string> => {
  const light = modeTokens(kind, ident, S.LIGHT, { accent, contrast });
  const dark = modeTokens(kind, ident, S.DARK, { accent, contrast });
  return declarations(
    light,
    dark,
    [
      ...INK_KEYS,
      ...(withViz ? [...instruments, ...FINANCE_KEYS] : []),
      "primary-ink",
      "accent-foreground",
      "ring",
    ],
    pinned,
  );
};

/** Return the declarations for one accent in one context. */
export const accentDecls = (
  kind: Kind,
  ident: string,
  spec: AccentSpec,
  options: { readonly pinned?: Pinned; readonly contrast?: S.Contrast } = {},
): ReadonlyArray<string> => {
  const contrast = options.contrast ?? "normal";
  const light = accentTokens(kind, ident, spec, S.LIGHT, contrast);
  const dark = accentTokens(kind, ident, spec, S.DARK, contrast);
  return declarations(light, dark, ACCENT_KEYS, options.pinned);
};

/** Return --viz-1..8 CSS alias declarations pointing at --chart-1..8. */
export const vizAliasDecls = (): ReadonlyArray<string> =>
  VIZ_TOKEN_ALIASES.map(([alias, target]) => `--${alias}:var(--${target})`);

/** Return the declarations for one viz set in one context. */
export const vizDecls = (
  kind: Kind,
  ident: string,
  vizId: string,
  options: { readonly pinned?: Pinned; readonly contrast?: S.Contrast } = {},
): ReadonlyArray<string> => [
  ...declarations(
    vizTokens(kind, ident, vizId, S.LIGHT, options.contrast),
    vizTokens(kind, ident, vizId, S.DARK, options.contrast),
    VIZ_KEYS,
    options.pinned,
  ),
  ...vizAliasDecls(),
];

/** Return the light and dark page background, for theme-color metadata. */
export const themeColor = (
  kind: Kind,
  ident: string,
): { readonly light: string; readonly dark: string } => ({
  light: ref(neutralTokens(kind, ident, S.LIGHT), "background"),
  dark: ref(neutralTokens(kind, ident, S.DARK), "background"),
});
