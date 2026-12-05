/**
 * The deterministic checks. Each one is a pure function of a plain measurement, so a test can
 * inject a fault with no browser. `measure.ts` takes the measurements from a real page.
 *
 * A check returns `{ pass, detail }`. `detail` is one short line: what was measured, or what failed.
 */
import type { CheckIdType, RubricType, ThemeIdType } from "./schema.ts";

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Outcome {
  readonly pass: boolean;
  readonly detail: string;
}

const ok = (detail: string): Outcome => ({ pass: true, detail });
const fail = (detail: string): Outcome => ({ pass: false, detail });
const round = (value: number): number => Math.round(value * 100) / 100;

// --- Measurements ------------------------------------------------------------------------------

export interface RowAction {
  readonly label: string;
  readonly box: Box;
  readonly textHeight?: number | undefined;
  readonly lineHeight: number;
}

export interface RowGeometry {
  readonly id: string;
  /** The box of each plumb-line column in this row, or null when the row has no such column. */
  readonly columns: Readonly<Record<string, Box | null>>;
  readonly actions: ReadonlyArray<RowAction>;
}

export interface ContrastSample {
  readonly text: string;
  readonly fg: string;
  readonly bg: string;
  readonly fontPx: number;
  readonly bold: boolean;
}

export interface TouchTarget {
  readonly label: string;
  readonly width: number;
  readonly height: number;
}

export interface PageMeasure {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly scrollWidth: number;
  readonly clientWidth: number;
  /** `#app` when the page hydrated into one, else `body`: the root that purity checks read. */
  readonly root: "app" | "body";
  readonly rows: ReadonlyArray<RowGeometry>;
  readonly rawSelects: number;
  readonly rawDetails: number;
  /** `.pb-tabular` elements whose computed `font-variant-numeric` has no `tabular-nums`. */
  readonly tabularMissing: number;
  readonly tabularTotal: number;
  readonly emptyCodes: number;
  readonly rawBytes: ReadonlyArray<string>;
  /** The `theme-color` meta that applies to the theme under test, as written. */
  readonly themeColorMeta: string | null;
  /** The computed page background, as `rgb(...)`. */
  readonly pageBackground: string;
  readonly contrast: ReadonlyArray<ContrastSample>;
  readonly touchTargets: ReadonlyArray<TouchTarget>;
}

// --- Colors ------------------------------------------------------------------------------------

export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/** Parse `rgb()`, `rgba()`, `#rgb` or `#rrggbb`. Anything else is undefined. */
export const parseColor = (input: string): Rgba | undefined => {
  const text = input.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text)?.[1];
  if (hex !== undefined) {
    const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
    return {
      r: Number.parseInt(full.slice(0, 2), 16),
      g: Number.parseInt(full.slice(2, 4), 16),
      b: Number.parseInt(full.slice(4, 6), 16),
      a: 1,
    };
  }
  const match = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(
    text,
  );
  if (match === null) {
    return undefined;
  }
  const alpha = match[4];
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a:
      alpha === undefined
        ? 1
        : alpha.endsWith("%")
          ? Number.parseFloat(alpha) / 100
          : Number(alpha),
  };
};

/** Lay `top` over an opaque `bottom`. */
export const composite = (top: Rgba, bottom: Rgba): Rgba => ({
  r: top.r * top.a + bottom.r * (1 - top.a),
  g: top.g * top.a + bottom.g * (1 - top.a),
  b: top.b * top.a + bottom.b * (1 - top.a),
  a: 1,
});

const channel = (value: number): number => {
  const unit = value / 255;
  return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
};

export const luminance = (color: Rgba): number =>
  0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);

/** The WCAG contrast ratio of two colors. A translucent `fg` is laid over `bg` first. */
export const contrastRatio = (fg: Rgba, bg: Rgba): number => {
  const solidBg = composite(bg, { r: 255, g: 255, b: 255, a: 1 });
  const solidFg = composite(fg, solidBg);
  const a = luminance(solidFg);
  const b = luminance(solidBg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};

/** WCAG large text: 24 px, or 18.66 px and bold. */
export const isLargeText = (fontPx: number, bold: boolean): boolean =>
  fontPx >= 24 || (bold && fontPx >= 18.66);

// --- Checks ------------------------------------------------------------------------------------

/** No horizontal scroll: the page is no wider than the viewport. */
export const checkOverflow = (measure: PageMeasure): Outcome =>
  measure.scrollWidth > measure.clientWidth + 1
    ? fail(`scrollWidth ${measure.scrollWidth} > clientWidth ${measure.clientWidth}`)
    : ok(`scrollWidth ${measure.scrollWidth} fits ${measure.clientWidth}`);

/**
 * Plumb line: in each column, the left edge is the same in every row, within `tolerance` px.
 * Rows that lack the column are skipped. Under 2 rows there is nothing to compare.
 */
export const checkPlumbLine = (measure: PageMeasure, tolerance: number): Outcome => {
  const names = [...new Set(measure.rows.flatMap((row) => Object.keys(row.columns)))].sort();
  if (measure.rows.length < 2) {
    return ok("fewer than 2 rows: nothing to align");
  }
  const worst: Array<string> = [];
  let drift = 0;
  for (const name of names) {
    const lefts = measure.rows
      .map((row) => row.columns[name])
      .filter((box): box is Box => box !== null && box !== undefined)
      .map((box) => box.x);
    if (lefts.length < 2) {
      continue;
    }
    const spread = Math.max(...lefts) - Math.min(...lefts);
    drift = Math.max(drift, spread);
    if (spread > tolerance) {
      worst.push(`${name} ${round(spread)}px`);
    }
  }
  return worst.length > 0
    ? fail(`drift over ${tolerance}px: ${worst.join(", ")}`)
    : ok(`${names.length} columns within ${tolerance}px (max ${round(drift)}px)`);
};

/**
 * Row actions never wrap. No label breaks onto a second line, and from `stackBelow` px up every
 * action of a row sits on one line (the centers differ by at most 4 px).
 */
export const checkRowActionWrap = (measure: PageMeasure, stackBelow = 768): Outcome => {
  const broken: Array<string> = [];
  const sameLine = measure.viewport.width >= stackBelow;
  for (const row of measure.rows) {
    for (const action of row.actions) {
      const measured = action.textHeight ?? action.box.height;
      if (action.lineHeight > 0 && measured > action.lineHeight * 1.6) {
        broken.push(`${row.id}: "${action.label}" wraps (${round(measured)}px tall)`);
      }
    }
    if (sameLine && row.actions.length > 1) {
      const centers = row.actions.map((action) => action.box.y + action.box.height / 2);
      const spread = Math.max(...centers) - Math.min(...centers);
      if (spread > 4) {
        broken.push(`${row.id}: actions on ${round(spread)}px of height`);
      }
    }
  }
  return broken.length > 0
    ? fail(`${broken.length} wrapped: ${broken.slice(0, 3).join("; ")}`)
    : ok(`${measure.rows.length} rows, no wrap`);
};

export const checkNoRawSelect = (measure: PageMeasure): Outcome =>
  measure.rawSelects > 0
    ? fail(`${measure.rawSelects} raw <select> in ${measure.root}`)
    : ok(`no raw <select> in ${measure.root}`);

export const checkNoRawDetails = (measure: PageMeasure): Outcome =>
  measure.rawDetails > 0
    ? fail(`${measure.rawDetails} raw <details> in ${measure.root}`)
    : ok(`no raw <details> in ${measure.root}`);

export const checkTabularNums = (measure: PageMeasure): Outcome =>
  measure.tabularMissing > 0
    ? fail(`${measure.tabularMissing} of ${measure.tabularTotal} .pb-tabular lack tabular-nums`)
    : ok(`${measure.tabularTotal} .pb-tabular use tabular-nums`);

export const checkNoEmptyCode = (measure: PageMeasure): Outcome =>
  measure.emptyCodes > 0 ? fail(`${measure.emptyCodes} empty <code>`) : ok("no empty <code>");

/** A byte count of 4 or more digits must be humanized, as `62.5 KB`. */
export const RAW_BYTES = /\b\d{4,}\s+bytes\b/g;

export const findRawBytes = (text: string): ReadonlyArray<string> => text.match(RAW_BYTES) ?? [];

export const checkNoRawBytes = (measure: PageMeasure): Outcome =>
  measure.rawBytes.length > 0
    ? fail(`raw byte count: ${measure.rawBytes.slice(0, 3).join(", ")}`)
    : ok("no raw byte counts");

const hex = (color: Rgba): string =>
  `#${[color.r, color.g, color.b]
    .map((part) => Math.round(part).toString(16).padStart(2, "0"))
    .join("")}`;

/** The `theme-color` meta equals the page background, so the browser bar matches the page. */
export const checkThemeColor = (measure: PageMeasure, theme: ThemeIdType): Outcome => {
  if (measure.themeColorMeta === null) {
    return fail(`no theme-color meta for ${theme}`);
  }
  const meta = parseColor(measure.themeColorMeta);
  const page = parseColor(measure.pageBackground);
  if (meta === undefined || page === undefined) {
    return fail(
      `cannot read colors: meta ${measure.themeColorMeta}, page ${measure.pageBackground}`,
    );
  }
  const solid = composite(page, { r: 255, g: 255, b: 255, a: 1 });
  return hex(meta) === hex(solid)
    ? ok(`${hex(meta)} matches the ${theme} page`)
    : fail(`meta ${hex(meta)} differs from ${theme} page ${hex(solid)}`);
};

/** WCAG AA: 4.5 for normal text, 3 for large text. */
export const checkContrast = (
  measure: PageMeasure,
  thresholds: RubricType["thresholds"]["contrast"],
): Outcome => {
  const low: Array<string> = [];
  let lowest = Number.POSITIVE_INFINITY;
  for (const sample of measure.contrast) {
    const fg = parseColor(sample.fg);
    const bg = parseColor(sample.bg);
    if (fg === undefined || bg === undefined) {
      continue;
    }
    const ratio = contrastRatio(fg, bg);
    const need = isLargeText(sample.fontPx, sample.bold)
      ? thresholds.largeText
      : thresholds.normalText;
    lowest = Math.min(lowest, ratio);
    if (ratio < need) {
      low.push(`${round(ratio)} < ${need} "${sample.text.slice(0, 24)}"`);
    }
  }
  return low.length > 0
    ? fail(`${low.length} low: ${low.slice(0, 3).join("; ")}`)
    : ok(
        `${measure.contrast.length} samples, lowest ${Number.isFinite(lowest) ? round(lowest) : "n/a"}`,
      );
};

/** Touch targets are at least `minimum` px in both directions. */
export const checkTouchTargets = (measure: PageMeasure, minimum: number): Outcome => {
  const small = measure.touchTargets.filter(
    (target) => target.width < minimum - 0.5 || target.height < minimum - 0.5,
  );
  return small.length > 0
    ? fail(
        `${small.length} of ${measure.touchTargets.length} under ${minimum}px: ` +
          small
            .slice(0, 3)
            .map(
              (target) =>
                `"${target.label.slice(0, 20)}" ${round(target.width)}x${round(target.height)}`,
            )
            .join("; "),
      )
    : ok(`${measure.touchTargets.length} targets, all ${minimum}px or more`);
};

// --- Page console ------------------------------------------------------------------------------

export interface PageLog {
  readonly consoleErrors: ReadonlyArray<string>;
  readonly pageErrors: ReadonlyArray<string>;
  readonly httpErrors: ReadonlyArray<string>;
}

export const checkConsoleClean = (log: PageLog): Outcome => {
  const all = [...log.consoleErrors, ...log.pageErrors, ...log.httpErrors];
  return all.length > 0
    ? fail(`${all.length}: ${all.slice(0, 2).join(" | ").slice(0, 160)}`)
    : ok("no console error, page error or HTTP 400+");
};

// --- The set that runs on every capture --------------------------------------------------------

export interface CaptureCheck {
  readonly check: CheckIdType;
  readonly outcome: Outcome;
}

export interface CheckPlan {
  readonly rubric: RubricType;
  readonly theme: ThemeIdType;
  readonly viewportId: string;
  readonly surfaceId: string;
  readonly hydrated: boolean;
}

/** The viewports where touch targets count: the two phone sizes. */
export const TOUCH_VIEWPORTS: ReadonlyArray<string> = ["mobile", "folded-portrait"];

/** Run every check that applies to one capture. */
export const runCaptureChecks = (
  plan: CheckPlan,
  measure: PageMeasure,
  log: PageLog,
): ReadonlyArray<CaptureCheck> => {
  const { thresholds } = plan.rubric;
  const checks: Array<CaptureCheck> = [
    { check: "overflow", outcome: checkOverflow(measure) },
    { check: "console-clean", outcome: checkConsoleClean(log) },
    { check: "contrast", outcome: checkContrast(measure, thresholds.contrast) },
    { check: "theme-color", outcome: checkThemeColor(measure, plan.theme) },
  ];
  if (plan.surfaceId === "dashboard") {
    checks.push(
      { check: "plumb-line", outcome: checkPlumbLine(measure, thresholds.plumbLinePx) },
      { check: "row-action-wrap", outcome: checkRowActionWrap(measure) },
    );
  }
  if (plan.hydrated) {
    checks.push(
      { check: "no-raw-select", outcome: checkNoRawSelect(measure) },
      { check: "no-raw-details", outcome: checkNoRawDetails(measure) },
      { check: "tabular-nums", outcome: checkTabularNums(measure) },
      { check: "no-empty-code", outcome: checkNoEmptyCode(measure) },
      { check: "no-raw-bytes", outcome: checkNoRawBytes(measure) },
    );
  }
  if (TOUCH_VIEWPORTS.includes(plan.viewportId)) {
    checks.push({
      check: "touch-targets",
      outcome: checkTouchTargets(measure, thresholds.touchTargetPx),
    });
  }
  return checks;
};
