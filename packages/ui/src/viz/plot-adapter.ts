/**
 * Tier-2 declarative Plot / D3 adapter without dynamic code generation or CSV imports.
 *
 * Specs are plain JSON validated with Effect Schema. The renderer emits a `<figure data-slot="viz">`
 * with an inline JSON template, a static SVG poster, and an accessible companion table.
 */
import { axisTicks, niceScale, tickText } from "./scale.ts";
import { labelMark, textWidth, type PlotLabel, type PlotPoint } from "./plot-labels.ts";
import * as Plot from "@observablehq/plot";
import { parseHTML } from "linkedom/worker";
import { Effect, Result, Schema, SchemaIssue } from "effect";
import { DitherStyleSchema, svgDitherPattern } from "../dither.ts";
import {
  FINANCE_MARK_TYPES,
  isFinancePlot,
  financeIssue,
  chartAnimation,
  renderFinancePlot,
  validColor,
} from "./finance-marks.ts";
import {
  NUMBER_FORMAT_KINDS,
  formatFinanceValue,
  formatTimeFull,
  type NumberFormatConfig,
} from "./finance-format.ts";
import { parseTimeValue } from "./finance-math.ts";

import { htmlEscape } from "../py.ts";
import { unescape as htmlUnescape } from "../html-parser.ts";

export const PLOT_MARK_TYPES = [
  "dot",
  "bar",
  "line",
  "scatter",
  "step",
  "area",
  "barX",
  "dotX",
  "lollipop",
  "lollipopX",
  "dumbbell",
  "dumbbellX",
  "range",
  "rangeX",
  "stackedBar",
  "stackedBarX",
  "slope",
  "ruleY",
  "ruleX",
  "bandY",
  "bandX",
  ...FINANCE_MARK_TYPES,
] as const;
export const PlotMarkTypeSchema = Schema.Literals(PLOT_MARK_TYPES);
export type PlotMarkType = Schema.Schema.Type<typeof PlotMarkTypeSchema>;

const safeLink = /^(?:https?:\/\/|#|\/[^/])[^\s<>"]+$/iu;
const href = Schema.String.check(Schema.isPattern(safeLink));
const domain = Schema.Tuple([Schema.Finite, Schema.Finite]);
const text = Schema.optionalKey(Schema.String);
const bounded = (minimum: number, maximum: number) =>
  Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum, maximum })));
const scaleType = Schema.optionalKey(Schema.Literals(["linear", "log"]));
const integer = (minimum: number, maximum: number) =>
  Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum, maximum })));
const finite = Schema.optionalKey(Schema.Finite);
const flag = Schema.optionalKey(Schema.Boolean);
const indicatorOptions = {
  period: integer(1, 400),
  fast: integer(1, 200),
  slow: integer(1, 200),
  signal: integer(1, 200),
  step: integer(0, 20),
};
export const PlotDatumSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  x: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  y: Schema.Finite,
  y2: Schema.optionalKey(Schema.Finite),
  size: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  valueLabel: text,
  note: text,
  href: Schema.optionalKey(href),
  fx: text,
  fy: text,
  series: Schema.optionalKey(Schema.String),
  open: finite,
  high: finite,
  low: finite,
  close: finite,
  volume: finite,
  role: Schema.optionalKey(Schema.Literals(["start", "delta", "subtotal", "total"])),
  target: finite,
  ranges: Schema.optionalKey(Schema.Array(Schema.Finite)),
  p5: finite,
  p10: finite,
  p25: finite,
  p50: finite,
  p75: finite,
  p90: finite,
  p95: finite,
  row: text,
  group: text,
  change: finite,
  min: finite,
  q1: finite,
  median: finite,
  q3: finite,
  max: finite,
  outliers: Schema.optionalKey(Schema.Array(Schema.Finite)),
  eventKind: Schema.optionalKey(
    Schema.Literals(["earnings", "dividend", "split", "milestone", "macro"]),
  ),
  badge: text,
});
export type PlotDatum = Schema.Schema.Type<typeof PlotDatumSchema>;

export const PlotMarkSchema = Schema.Struct({
  type: PlotMarkTypeSchema,
  series: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  color: text,
  curve: Schema.optionalKey(Schema.Literals(["step-before", "step-after"])),
  value: Schema.optionalKey(Schema.Finite),
  range: Schema.optionalKey(domain),
  radius: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(24)),
  ),
  opacity: bounded(0, 1),
  startLabel: text,
  endLabel: text,
  annotate: Schema.optionalKey(Schema.Boolean),
  dither: Schema.optionalKey(DitherStyleSchema),
  ditherDensity: bounded(0, 1),
  ...indicatorOptions,
  axis: Schema.optionalKey(Schema.Literals(["left", "right"])),
  stdDev: bounded(0.1, 5),
  bins: integer(1, 100),
  scale: Schema.optionalKey(Schema.Literals(["diverging", "sequential"])),
  baseline: finite,
  showVolume: flag,
});
export type PlotMark = Schema.Schema.Type<typeof PlotMarkSchema>;

export const NumberFormatSchema = Schema.Struct({
  kind: Schema.Literals(NUMBER_FORMAT_KINDS),
  currencyCode: text,
  decimals: integer(0, 6),
  signed: flag,
  compact: flag,
  scale: Schema.optionalKey(Schema.Literals(["percent", "ratio"])),
});
export const SubPaneSpecSchema = Schema.Struct({
  type: Schema.Literals(["volume", "rsi", "macd", "drawdown"]),
  height: bounded(60, 320),
  label: text,
  ...indicatorOptions,
});
const animationMode = Schema.Literals(["auto", "draw", "rise", "reveal", "fade", "none"]);
export const AnimateConfigSchema = Schema.Union([
  Schema.Boolean,
  animationMode,
  Schema.Struct({
    mode: Schema.optionalKey(animationMode),
    duration: bounded(150, 2000),
    stagger: bounded(0, 120),
    easing: text,
    trigger: Schema.optionalKey(Schema.Literals(["load", "viewport", "slide", "manual"])),
  }),
]);
export const InteractiveConfigSchema = Schema.Union([
  Schema.Boolean,
  Schema.Struct({
    crosshair: flag,
    timeframes: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Array(Schema.String)])),
    zoom: flag,
    scaleToggle: flag,
    rebaseToggle: flag,
    legendToggle: flag,
    syncGroup: text,
    playback: flag,
  }),
]);
export const PlotStepSchema = Schema.Struct({
  label: text,
  marks: Schema.optionalKey(Schema.Array(Schema.Int)),
  datumCount: Schema.optionalKey(Schema.Int),
  subPanes: Schema.optionalKey(Schema.Array(Schema.Int)),
});
export const PlotFrameSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  data: Schema.Array(PlotDatumSchema),
});

export const PlotSpecSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  caption: Schema.optionalKey(Schema.String),
  xLabel: Schema.optionalKey(Schema.String),
  yLabel: Schema.optionalKey(Schema.String),
  unit: text,
  xUnit: text,
  yUnit: text,
  xDomain: Schema.optionalKey(domain),
  yDomain: Schema.optionalKey(domain),
  xScale: Schema.optionalKey(Schema.Literals(["linear", "log", "time", "tradingTime"])),
  yScale: scaleType,
  format: Schema.optionalKey(NumberFormatSchema),
  xFormat: Schema.optionalKey(NumberFormatSchema),
  yRight: Schema.optionalKey(
    Schema.Struct({
      label: text,
      unit: text,
      domain: Schema.optionalKey(domain),
      scale: scaleType,
      format: Schema.optionalKey(NumberFormatSchema),
    }),
  ),
  normalize: Schema.optionalKey(Schema.Literals(["none", "base100", "percentChange"])),
  financePalette: Schema.optionalKey(Schema.Literals(["classic", "cb-safe"])),
  subPanes: Schema.optionalKey(Schema.Array(SubPaneSpecSchema)),
  animate: Schema.optionalKey(AnimateConfigSchema),
  interactive: Schema.optionalKey(InteractiveConfigSchema),
  syncGroup: text,
  presentation: Schema.optionalKey(Schema.Literals(["document", "slide", "stream"])),
  aspectRatio: Schema.optionalKey(Schema.Literals(["auto", "16:9", "16:10", "4:3"])),
  chrome: Schema.optionalKey(Schema.Literals(["full", "clean", "minimal"])),
  cameraCorner: Schema.optionalKey(
    Schema.Literals(["none", "bottom-right", "bottom-left", "top-right"]),
  ),
  steps: Schema.optionalKey(Schema.Array(PlotStepSchema)),
  frames: Schema.optionalKey(Schema.Array(PlotFrameSchema)),
  width: bounded(280, 1200),
  height: bounded(160, 1200),
  compactTicks: Schema.optionalKey(Schema.Boolean),
  facet: Schema.optionalKey(Schema.Struct({ fx: text, fy: text })),
  directLabels: Schema.optionalKey(
    Schema.Union([Schema.Boolean, Schema.Literals(["auto", "value", "label", "both"])]),
  ),
  source: Schema.optionalKey(Schema.Struct({ label: Schema.String, href })),
  data: Schema.Array(PlotDatumSchema),
  marks: Schema.Array(PlotMarkSchema),
});
export type PlotSpec = Schema.Schema.Type<typeof PlotSpecSchema>;

const PlotSpecJson = Schema.fromJsonString(PlotSpecSchema);
const decodePlotSpecResult = Schema.decodeUnknownResult(PlotSpecJson);
const formatSchemaIssues = SchemaIssue.makeFormatterStandardSchemaV1();

const PLOT_SPEC_EXAMPLE =
  'Example: {"id":"chart","title":"Title","data":[{"id":"a","label":"A","y":1}],"marks":[{"type":"bar"}]}';

const EXPECTED_FIELD_TYPES: Readonly<Record<string, string>> = {
  id: "string",
  title: "string",
  label: "string",
  y: "number",
  type: "string",
  data: "array",
  marks: "array",
  href: "string",
  kind: "string",
};

const formatFieldPath = (
  path: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>,
): string => {
  let out = "";
  for (const segment of path) {
    const key = typeof segment === "object" ? segment.key : segment;
    if (typeof key === "number") {
      out += `[${key}]`;
    } else {
      const text = String(key);
      out += out.length > 0 ? `.${text}` : text;
    }
  }
  return out;
};

const formatPlotDecodeError = (fault: Schema.SchemaError): string => {
  const issues = formatSchemaIssues(fault.issue).issues;
  const parts = issues.map((issue) => {
    const path = issue.path ?? [];
    const field = formatFieldPath(path);
    const rawLeaf = path.at(-1);
    const leaf = rawLeaf !== undefined && typeof rawLeaf === "object" ? rawLeaf.key : rawLeaf;
    const expected = typeof leaf === "string" ? EXPECTED_FIELD_TYPES[leaf] : undefined;
    if (field.length === 0) return issue.message;
    if (issue.message === "Missing key") {
      return expected !== undefined
        ? `Missing required field "${field}" (expected ${expected})`
        : `Missing required field "${field}"`;
    }
    return `Invalid field "${field}": ${issue.message}`;
  });
  const detail = parts.length > 0 ? parts.join("; ") : fault.message;
  return `Invalid plot spec: ${detail}. ${PLOT_SPEC_EXAMPLE}`;
};

export type PlotSpecValidation =
  | { readonly ok: true; readonly spec: PlotSpec }
  | { readonly ok: false; readonly error: string };

/** Validate a raw JSON plot spec without dynamic code generation or CSV parsing. */
export const validatePlotSpecJson = (raw: string): PlotSpecValidation => {
  const decoded = decodePlotSpecResult(raw);
  if (Result.isSuccess(decoded)) {
    const error = invalidSpec(decoded.success);
    return error ? { ok: false, error } : { ok: true, spec: decoded.success };
  }
  return { ok: false, error: formatPlotDecodeError(decoded.failure) };
};

const jsonForTemplate = (value: unknown): string =>
  JSON.stringify(value).replace(/[<>&\u2028\u2029]/gu, (ch) =>
    ch === "<"
      ? "\\u003c"
      : ch === ">"
        ? "\\u003e"
        : ch === "&"
          ? "\\u0026"
          : `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const safeId = (raw: string, fallback: string): string => {
  const slug = raw.replace(/[^A-Za-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "");
  return slug.length > 0 ? slug : fallback;
};

export class PlotSpecDecodeError extends Schema.TaggedError<PlotSpecDecodeError>()(
  "PlotSpecDecodeError",
  { message: Schema.String },
) {}
export class PlotRenderError extends Schema.TaggedError<PlotRenderError>()("PlotRenderError", {
  message: Schema.String,
}) {}
const decodeJson = Schema.decodeUnknownEffect(PlotSpecJson);
export const decodePlotJsonEffect = Effect.fn("decodePlotJsonEffect")(function* (json: string) {
  return yield* decodeJson(json).pipe(
    Effect.mapError(
      (fault: Schema.SchemaError) =>
        new PlotSpecDecodeError({ message: formatPlotDecodeError(fault) }),
    ),
  );
});
export interface PlotFigureParts {
  readonly attrs: ReadonlyArray<readonly [string, string]>;
  readonly figcaption: string;
  readonly body: string;
  readonly data: string;
  readonly table: string;
}

const parseFigureAttrPairs = (fragment: string): ReadonlyArray<readonly [string, string]> => {
  const attrs: Array<readonly [string, string]> = [];
  for (const match of fragment.matchAll(/\s+([a-z][a-z0-9-]*)(?:="([^"]*)")?/giu)) {
    const key = match[1];
    if (key !== undefined) attrs.push([key, htmlUnescape(match[2] ?? "")]);
  }
  return attrs;
};

export const renderPlotFigurePartsEffect = Effect.fn("renderPlotFigurePartsEffect")(function* (
  spec: PlotSpec,
) {
  const problem = invalidSpec(spec);
  if (problem) return yield* new PlotRenderError({ message: problem });
  return yield* Effect.try({
    try: () => renderPlotFigureParts(spec),
    catch: () => new PlotRenderError({ message: "Could not render plot." }),
  });
});

export const renderPlotFigureEffect = Effect.fn("renderPlotFigureEffect")(function* (
  spec: PlotSpec,
) {
  const parts = yield* renderPlotFigurePartsEffect(spec);
  const attrs = parts.attrs.map(([k, v]) => `${k}="${htmlEscape(v)}"`).join(" ");
  return `<figure ${attrs}>${parts.figcaption}${parts.body}${parts.data}${parts.table}</figure>`;
});
export const renderPlotJsonEffect = Effect.fn("renderPlotJsonEffect")(function* (json: string) {
  return yield* renderPlotFigureEffect(yield* decodePlotJsonEffect(json));
});
const invalidSpec = (spec: PlotSpec) => {
  if (!spec.marks.length) return "Specify at least one mark.";
  for (const bounds of [spec.xDomain, spec.yDomain, spec.yRight?.domain])
    if (bounds && bounds[0] >= bounds[1]) return "Axis domains must increase.";
  if (spec.frames && !spec.frames.length) return "Specify at least one frame.";
  for (const step of spec.steps ?? []) {
    if (
      step.marks?.some((i) => i < 0 || i >= spec.marks.length) ||
      step.subPanes?.some((i) => i < 0 || i >= (spec.subPanes?.length ?? 0)) ||
      (step.datumCount !== undefined && step.datumCount < 0)
    )
      return "Invalid chart step.";
  }
  for (const frame of spec.frames ?? []) {
    if (!frame.data.length) return "Frames require data.";
    const error = invalidData({ ...spec, data: frame.data });
    if (error) return error;
  }
  return spec.data.length || !spec.frames ? invalidData(spec) : undefined;
};

const invalidData = (spec: PlotSpec) => {
  const horizontal = spec.marks.some(horizontalMark);
  const timed = spec.xScale === "time" || spec.xScale === "tradingTime";
  const histogram = spec.marks.some((m) => m.type === "histogram");
  if (
    timed &&
    spec.data.some((d) => {
      const ms = d.x === undefined ? undefined : parseTimeValue(d.x);
      return ms === undefined || Math.abs(ms) > 8.64e15;
    })
  )
    return "Time scales require valid dates in x.";
  const ordinalX =
    !horizontal &&
    !timed &&
    !histogram &&
    (spec.marks.some((m) => m.type === "slope") || spec.data.some((d) => typeof d.x !== "number"));
  const limits = horizontal ? spec.xDomain : spec.yDomain;
  const finance = isFinancePlot(spec);
  if (!finance) {
    const logValues = (horizontal ? spec.xScale : spec.yScale) === "log";
    const values = spec.data.flatMap((d) => (d.y2 === undefined ? [d.y] : [d.y, d.y2]));
    if (limits && values.some((n) => n < limits[0] || n > limits[1]))
      return "Value domain excludes data.";
    if (logValues && (values.some((n) => n <= 0) || spec.marks.some(zeroBased)))
      return "Log scales require positive values and cannot start at zero.";
  }
  if (
    (horizontal && spec.yScale === "log") ||
    (!horizontal &&
      !histogram &&
      spec.xScale === "log" &&
      (spec.data.some((d) => typeof d.x !== "number" || d.x <= 0) ||
        spec.marks.some((m) => m.type === "slope")))
  )
    return "Log scales require positive numeric coordinates.";
  for (const [scale, bounds] of [
    [spec.xScale, spec.xDomain],
    [spec.yScale, spec.yDomain],
    [spec.yRight?.scale, spec.yRight?.domain],
  ] as const)
    if (scale === "log" && bounds && bounds[0] <= 0)
      return "Log scales require positive domains and references.";
  if (
    !horizontal &&
    !histogram &&
    !timed &&
    spec.xDomain &&
    spec.data.some(
      (d) =>
        typeof d.x === "number" && spec.xDomain && (d.x < spec.xDomain[0] || d.x > spec.xDomain[1]),
    )
  )
    return "X domain excludes data.";
  for (const m of spec.marks) {
    if (m.type.startsWith("rule") && m.value === undefined) return m.type + " requires value.";
    if (m.type.startsWith("band") && (!m.range || m.range[0] >= m.range[1]))
      return m.type + " requires an increasing range.";
    if (m.color && !validColor.test(m.color)) return "Invalid mark color.";
    if (reference(m)) {
      const x = m.type.endsWith("X");
      if (x ? ordinalX : horizontal) return m.type + " requires a numeric axis.";
      const axis = m.axis === "right" ? spec.yRight : { domain: spec.yDomain, scale: spec.yScale };
      const toTime = (v: number) => (x && timed ? (parseTimeValue(v) ?? v) : v);
      const rawBounds = x ? spec.xDomain : axis?.domain;
      const bounds = rawBounds
        ? ([toTime(rawBounds[0]), toTime(rawBounds[1])] as const)
        : undefined;
      const coords = referenceValues(m).map(toTime);
      if ((x ? spec.xScale : axis?.scale) === "log" && coords.some((n) => n <= 0))
        return "Log scales require positive references.";
      if (bounds && coords.some((n) => n < bounds[0] || n > bounds[1]))
        return m.type + " is outside the domain.";
    }
    if (horizontal && !reference(m) && !horizontalMark(m))
      return "Do not mix horizontal and vertical marks.";
    if (
      !finance &&
      stacked(m) &&
      seriesFor(spec, m).some((group) =>
        group.data.some(
          (d) => !Number.isFinite(d.end) || (limits && (d.end < limits[0] || d.end > limits[1])),
        ),
      )
    )
      return "Stack total exceeds the value domain.";
    if (m.series !== undefined && !spec.data.some((row) => row.series === m.series))
      return "Unknown series: " + m.series;
  }
  for (const key of [spec.facet?.fx, spec.facet?.fy])
    if (key && !spec.data.every((row) => Object.hasOwn(row, key)))
      return "Missing facet field: " + key;
  if (
    (spec.facet?.fx || spec.facet?.fy) &&
    (spec.interactive || spec.frames?.length || spec.steps?.length)
  )
    return "Facets are not supported with interactive charts, frames, or steps.";
  return finance ? financeIssue(spec) : undefined;
};
const reference = (m: PlotMark) => m.type.startsWith("rule") || m.type.startsWith("band");
const horizontalMark = (m: PlotMark) => !reference(m) && m.type.endsWith("X");
const stacked = (m: PlotMark) => m.type === "stackedBar" || m.type === "stackedBarX";
const bar = (m: PlotMark) => m.type === "bar" || m.type === "barX" || stacked(m);
const zeroBased = (m: PlotMark) => bar(m) || m.type === "area" || m.type.startsWith("lollipop");
const interval = (m: PlotMark) => m.type.startsWith("dumbbell") || m.type.startsWith("range");
const dot = (m: PlotMark) => m.type === "dot" || m.type === "scatter" || m.type === "dotX";
const dimension = (label: string | undefined, unit: string | undefined) =>
  [label, unit].filter(Boolean).join(" · ");
const link = (label: string, url?: string) =>
  url && safeLink.test(url)
    ? `<a href="${htmlEscape(url)}" target="_blank" rel="noopener noreferrer">${htmlEscape(label)}</a>`
    : htmlEscape(label);

const tableMarkup = (spec: PlotSpec) => {
  const horizontal = spec.marks.some(horizontalMark);
  const pair = spec.marks.find(interval);
  const unit = (horizontal ? spec.xUnit : spec.yUnit) ?? spec.unit;
  const headings = {
    x: horizontal
      ? dimension(spec.yLabel, spec.yUnit) || "Category"
      : dimension(spec.xLabel, spec.xUnit) || "X",
    y2: dimension(pair?.startLabel ?? "Start", unit),
    y:
      dimension(pair?.endLabel ?? (horizontal ? spec.xLabel : spec.yLabel), unit) ||
      (horizontal ? "Value" : "Y"),
    size: "Size",
    series: "Series",
    fx: "Column",
    fy: "Row",
    note: "Note",
    open: "Open",
    high: "High",
    low: "Low",
    close: "Close",
    volume: "Volume",
    role: "Role",
    target: "Target",
    ranges: "Ranges",
    row: "Row",
    group: "Group",
    change: "Change",
    p5: "P5",
    p10: "P10",
    p25: "P25",
    p50: "P50",
    p75: "P75",
    p90: "P90",
    p95: "P95",
    min: "Min",
    q1: "Q1",
    median: "Median",
    q3: "Q3",
    max: "Max",
    outliers: "Outliers",
    eventKind: "Event",
    badge: "Badge",
  };
  type Column = keyof typeof headings;
  const columns = (Object.keys(headings) as Column[]).filter(
    (k) => k === "y" || spec.data.some((d) => d[k] !== undefined),
  );
  const align = (numeric: boolean) => (numeric ? ' data-align="end"' : "");
  const numeric = (k: Column) =>
    k === "y" ||
    spec.data.every((d) => (k !== "x" && d[k] === undefined) || typeof d[k] === "number");
  const primaryValueColumns = new Set<Column>([
    "y",
    "y2",
    "open",
    "high",
    "low",
    "close",
    "target",
    "ranges",
    "p5",
    "p10",
    "p25",
    "p50",
    "p75",
    "p90",
    "p95",
    "min",
    "q1",
    "median",
    "q3",
    "max",
    "outliers",
  ]);
  const leftSeries = new Set(
    spec.marks.filter((m) => m.axis !== "right" && m.series !== undefined).map((m) => m.series!),
  );
  const rightSeries = new Set(
    spec.marks.filter((m) => m.axis === "right" && m.series !== undefined).map((m) => m.series!),
  );
  const allRight = spec.marks.length > 0 && spec.marks.every((m) => m.axis === "right");
  const currencyPrefixes: Record<string, string> = {
    USD: "$",
    EUR: "€",
    GBP: "£",
    JPY: "¥",
    CAD: "CA$",
    AUD: "A$",
    CHF: "CHF ",
  };
  const exactDecimal = (n: number, minDecimals: number, shift = 0): string => {
    if (!Number.isFinite(n)) return "—";
    const match = /^[-+]?(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/u.exec(String(Math.abs(n)));
    if (!match) return String(Math.abs(n));
    const digits = (match[1] ?? "0") + (match[2] ?? "");
    const exp = (match[3] ? Number(match[3]) : 0) + shift - (match[2]?.length ?? 0);
    let whole: string;
    let frac: string;
    if (exp >= 0) {
      whole = (digits + "0".repeat(exp)).replace(/^0+(?=\d)/u, "");
      frac = "";
    } else {
      const split = digits.length + exp;
      if (split > 0) {
        whole = digits.slice(0, split).replace(/^0+(?=\d)/u, "");
        frac = digits.slice(split);
      } else {
        whole = "0";
        frac = "0".repeat(-split) + digits;
      }
    }
    frac = frac.replace(/0+$/u, "");
    if (frac.length < minDecimals) frac = frac.padEnd(minDecimals, "0");
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
    return frac.length > 0 ? `${grouped}.${frac}` : grouped;
  };
  const exactFormat = (n: number, cfg: NumberFormatConfig | undefined) => {
    if (!cfg) return String(n);
    if (!Number.isFinite(n)) return "—";
    const kind =
      cfg.kind === "compact" ? (cfg.currencyCode !== undefined ? "currency" : "number") : cfg.kind;
    const isPct = kind === "percent" || kind === "percentChange";
    const shift = isPct && cfg.scale === "ratio" ? 2 : 0;
    const minDecimals =
      cfg.decimals !== undefined
        ? Math.max(0, Math.floor(cfg.decimals))
        : kind === "currency" || kind === "percentChange"
          ? 2
          : kind === "multiple"
            ? 1
            : 0;
    const text = exactDecimal(n, minDecimals, shift);
    const signWanted = cfg.signed === true || kind === "percentChange";
    const sign = n < 0 ? "\u2212" : signWanted && n > 0 ? "+" : "";
    const code = (cfg.currencyCode ?? "USD").toUpperCase();
    const prefix =
      kind === "currency" ? (currencyPrefixes[code] ?? `${cfg.currencyCode ?? "USD"} `) : "";
    const suffix = isPct ? "%" : kind === "bps" ? " bps" : kind === "multiple" ? "x" : "";
    return `${sign}${prefix}${text}${suffix}`;
  };
  const cell = (d: PlotDatum, k: Column) => {
    const value = d[k];
    const isRightRow =
      allRight ||
      (d.series !== undefined && rightSeries.has(d.series) && !leftSeries.has(d.series));
    const format: NumberFormatConfig | undefined =
      k === "x"
        ? spec.xFormat
        : k === "change"
          ? { kind: "percentChange" }
          : k === "volume"
            ? { kind: "number" }
            : primaryValueColumns.has(k)
              ? isRightRow && spec.yRight?.format
                ? spec.yRight.format
                : spec.format
              : undefined;
    const number = (n: number) => exactFormat(n, format);
    const content =
      typeof value === "number"
        ? number(value)
        : typeof value === "object"
          ? value.map(number).join(", ")
          : (value ?? "");
    return `<td${align(typeof value === "number")}>${htmlEscape(content)}</td>`;
  };
  const head = columns
    .map((k) => `<th scope="col"${align(numeric(k))}>${htmlEscape(headings[k])}</th>`)
    .join("");
  const body = spec.data
    .map(
      (d) =>
        `<tr data-viz-id="${htmlEscape(d.id)}"><th scope="row">${link(d.label, d.href)}</th>${columns.map((k) => cell(d, k)).join("")}</tr>`,
    )
    .join("");
  return `<details data-viz-table><summary>Data table</summary><div data-viz-companion-wrap tabindex="0" role="region" aria-label="Chart data"><table data-viz-companion><caption>${htmlEscape(spec.title)}</caption><thead><tr><th scope="col">Label</th>${head}</tr></thead><tbody>${body}</tbody></table></div></details>`;
};

const compactTick = (n: number) => {
  for (const [divisor, suffix] of [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "k"],
  ] as const)
    if (Math.abs(n) >= divisor) return Number((n / divisor).toPrecision(4)) + suffix;
  return tickText(n);
};

const logTicks = (low: number, high: number) => {
  const first = Math.ceil(Math.log10(low));
  const last = Math.floor(Math.log10(high));
  const ticks: number[] = [];
  const step = Math.max(1, Math.ceil((last - first) / 5));
  for (let e = first; e <= last; e += step) ticks.push(Number("1e" + e));
  if (ticks.length >= 2) return ticks;
  // A sub-decade window may contain no powers of ten. Keep both exact ends.
  const center = Number((Math.sqrt(low) * Math.sqrt(high)).toPrecision(6));
  return center > low && center < high ? [low, center, high] : [low, high];
};

const numericAxis = (
  values: number[],
  bounds: PlotSpec["yDomain"],
  zero: boolean,
  label: string,
  scale: PlotSpec["xScale"],
  compact: boolean | undefined,
) => {
  const log = scale === "log";
  let low = bounds?.[0] ?? values.reduce((a, b) => Math.min(a, b), Infinity);
  let high = bounds?.[1] ?? values.reduce((a, b) => Math.max(a, b), -Infinity);
  if (!Number.isFinite(low)) low = log ? 1 : 0;
  if (!Number.isFinite(high)) high = log ? 10 : 1;
  if (zero) {
    low = Math.min(low, 0);
    high = Math.max(high, 0);
  }
  if (low === high) {
    const pad = Math.abs(low) * 0.1 || 1;
    if (!zero) low -= pad;
    high += pad;
  }
  const nice = log ? undefined : niceScale(low, high);
  const ticks = !nice
    ? logTicks(low, high)
    : bounds
      ? [
          low,
          ...nice.ticks.filter(
            (t) => t - low >= (high - low) * 0.18 && high - t >= (high - low) * 0.18,
          ),
          high,
        ]
      : nice.ticks;
  const short = (compact ?? log) ? ticks.map(compactTick) : [];
  const { title, labels } =
    new Set(short).size === ticks.length
      ? { title: label, labels: short }
      : axisTicks(ticks, label);
  return {
    domain: bounds || !nice ? [low, high] : [nice.min, nice.max],
    ticks,
    tickFormat: (v: number) => labels[ticks.indexOf(v)] ?? "",
    label: title || null,
  };
};

const referenceValues = (m: PlotMark) =>
  m.type.startsWith("band") ? (m.range ?? []) : m.value === undefined ? [] : [m.value];
const refs = (spec: PlotSpec, axis: "X" | "Y") =>
  spec.marks.flatMap((m) => (reference(m) && m.type.endsWith(axis) ? referenceValues(m) : []));
const dashPatterns = ["none", "6 3", "2 3", "8 3 2 3", "1 4", "10 4", "5 2 1 2", "2 5"];
const pointSymbols = [
  "circle",
  "square",
  "diamond",
  "triangle",
  "cross",
  "star",
  "wye",
  "hexagon",
] as const;
const facetKey = (spec: PlotSpec, d: PlotDatum) =>
  [spec.facet?.fx, spec.facet?.fy].map((k) => k && Reflect.get(d, k));
const categoryKey = (spec: PlotSpec, d: PlotDatum) =>
  JSON.stringify([d.x ?? d.label, ...facetKey(spec, d)]);

type Span = { datum: PlotDatum; start: number; end: number; interior?: boolean };
type Series = { series: string | undefined; data: Span[] };

const seriesFor = (spec: PlotSpec, mark: PlotMark): Series[] => {
  if (reference(mark)) return [{ series: undefined, data: [] }];
  const groups = new Map<string | undefined, Span[]>();
  const ranges = new Map<string, Span>();
  for (const d of spec.data) {
    if (mark.series !== undefined && d.series !== mark.series) continue;
    if (interval(mark) && d.y2 === undefined) {
      // Unpaired observations form one envelope across the selected series.
      const key = categoryKey(spec, d);
      const span = ranges.get(key);
      if (!span) ranges.set(key, { datum: d, start: d.y, end: d.y });
      else {
        span.start = Math.min(span.start, d.y);
        if (d.y > span.end) {
          span.end = d.y;
          span.datum = d;
        }
      }
      continue;
    }
    const key = mark.type === "slope" ? (d.series ?? d.label) : d.series;
    const rows = groups.get(key) ?? [];
    rows.push({ datum: d, start: interval(mark) ? (d.y2 ?? d.y) : 0, end: d.y });
    groups.set(key, rows);
  }
  if (ranges.size)
    groups.set(mark.series, [...(groups.get(mark.series) ?? []), ...ranges.values()]);
  if (stacked(mark)) {
    const totals = new Map<string, Span>();
    for (const rows of groups.values()) {
      for (const row of rows) {
        const key = categoryKey(spec, row.datum) + (row.datum.y < 0 ? "-" : "+");
        const prior = totals.get(key);
        if (prior) prior.interior = true;
        row.start = prior?.end ?? 0;
        row.end = row.start + row.datum.y;
        totals.set(key, row);
      }
    }
  }
  return [...groups].map(([series, data]) => ({ series, data }));
};

const layersFor = (spec: PlotSpec, id: string) => {
  const defs: string[] = [];
  let bars = 0,
    seriesIndex = 0,
    barIndex = 0,
    pointIndex = 0;
  const layers = spec.marks
    .flatMap((mark) => {
      const order = bars;
      const groups = seriesFor(spec, mark);
      if (bar(mark)) bars += stacked(mark) ? 1 : groups.length;
      return groups.map((group, i) => ({ ...group, mark, order: order + (stacked(mark) ? 0 : i) }));
    })
    .map(({ mark, series, data, order }, index) => {
      const slot = reference(mark) ? 0 : seriesIndex++;
      const color =
        mark.color && validColor.test(mark.color)
          ? mark.color
          : reference(mark)
            ? "var(--primary)"
            : `var(--viz-${(slot % 8) + 1})`;
      const style = bar(mark) ? barIndex++ : 0;
      const texture =
        mark.dither ??
        (style > 0
          ? (["lattice", "bayer4", "halftone", "bayer8"] as const)[(style - 1) % 4]
          : undefined);
      const pattern = `${id}-dither-${defs.length + 1}`;
      const density =
        mark.ditherDensity ?? (style > 4 ? 0.28 : texture === "bayer8" && !mark.dither ? 0.7 : 0.5);
      if (texture)
        defs.push(svgDitherPattern({ style: texture, id: pattern, density, ink: color }));
      const fill = texture ? `url(#${pattern})` : color;
      const dash = mark.type.startsWith("rule") ? "4 3" : (dashPatterns[slot % 8] ?? "none");
      const line = mark.type === "line" || mark.type === "step" || mark.type === "slope";
      const name = [mark.label ?? (series ? "" : mark.type), series].filter(Boolean).join(" · ");
      const className = `layer-${index}`;
      const point = dot(mark) || mark.type.startsWith("lollipop");
      const symbol = point
        ? (pointSymbols[pointIndex++ % pointSymbols.length] ?? "circle")
        : "circle";
      const radius =
        mark.radius ?? (line ? 3 : mark.type === "dot" || mark.type === "dotX" ? 4 : 5);
      // Plot can reorder bubbles by radius and facet. Sample the path and its radius together.
      let sample: { path: string; radius: number } | undefined;
      const sampleSymbol: Plot.RenderFunction = (index, scales, channels, dims, context, next) => {
        const group = next?.(index, scales, channels, dims, context) ?? null;
        const first = index[0];
        if (!sample && first !== undefined) {
          const path = group?.querySelector("path")?.getAttribute("d");
          if (path) sample = { path, radius: Number(channels.r?.[first] ?? radius) };
        }
        return group;
      };
      const key = () => {
        const swatch = (shape: string, label: string) =>
          `<span><svg width="24" height="20" aria-hidden="true">${shape}</svg>${htmlEscape(label)}</span>`;
        if (mark.type.startsWith("dumbbell")) {
          const paired = data.some((row) => row.datum.y2 !== undefined);
          const endpoint = (open: boolean, label: string) =>
            swatch(
              `<circle cx="12" cy="10" r="4" stroke="${htmlEscape(color)}" stroke-width="2" fill="${open ? "var(--background)" : htmlEscape(color)}"/>`,
              [mark.label, series, label].filter(Boolean).join(" · "),
            );
          return (
            endpoint(true, mark.startLabel ?? (paired ? "Before" : "Minimum")) +
            endpoint(false, mark.endLabel ?? (paired ? "After" : "Maximum"))
          );
        }
        const weighted = dot(mark) && data.some((row) => row.datum.size !== undefined);
        const scale =
          sample && (weighted || sample.radius > 5) ? ` scale(${5 / sample.radius})` : "";
        const shape = point
          ? sample
            ? `<path transform="translate(12,10)${scale}" d="${sample.path}" fill="${htmlEscape(fill)}"/>`
            : `<circle cx="12" cy="10" r="${weighted ? 5 : Math.min(6, radius)}" fill="${htmlEscape(fill)}"/>`
          : line || mark.type.startsWith("rule") || mark.type.startsWith("range")
            ? `<line x2="24" y1="10" y2="10" stroke="${htmlEscape(color)}" stroke-width="${mark.type.startsWith("range") ? 6 : 2}" stroke-dasharray="${dash}"/>`
            : `<rect x="3" y="5" width="18" height="10" fill="${htmlEscape(fill)}"/>`;
        return swatch(shape, name);
      };
      return {
        mark,
        series,
        data,
        order,
        color,
        fill,
        dash,
        line,
        key,
        texture,
        density,
        className,
        symbol,
        sampleSymbol,
        radius,
      };
    });
  return { layers, bars, defs: defs.length ? `<defs>${defs.join("")}</defs>` : "" };
};

const annotation = (mark: PlotMark, color: string, fill: string, className: string) => {
  const { type, value = 0, range: [lo, hi] = [0, 0] } = mark;
  const rule = {
    className,
    stroke: color,
    strokeDasharray: "4 3",
    strokeWidth: 1.5,
    opacity: mark.opacity ?? 1,
  };
  const band = { className, fill, fillOpacity: mark.opacity ?? (mark.dither ? 0.48 : 0.12) };
  if (type === "ruleX") return Plot.ruleX([value], rule);
  if (type === "ruleY") return Plot.ruleY([value], rule);
  if (type === "bandX") return Plot.rect([null], { ...band, x1: lo, x2: hi });
  return Plot.rect([null], { ...band, y1: lo, y2: hi });
};

const chartScales = (spec: PlotSpec, { bars, layers }: ReturnType<typeof layersFor>) => {
  const horizontal = spec.marks.some(horizontalMark);
  const zero = spec.marks.some(zeroBased);
  const slope = spec.marks.some((m) => m.type === "slope");
  const logPosition = !horizontal && spec.xScale === "log";
  const categories = [...new Set(spec.data.map((d) => d.x ?? d.label))];
  // A single category has no numeric interval. Use the same band as barX
  // unless a domain or reference mark requires a continuous scale.
  const singletonBand =
    bars > 0 && categories.length === 1 && !spec.xDomain && !refs(spec, "X").length && !logPosition;
  const ordinal =
    horizontal || slope || singletonBand || categories.some((c) => typeof c === "string");
  if (!slope && categories.every((c) => typeof c === "number"))
    categories.sort((a, b) => Number(a) - Number(b));
  // Preserve unequal numeric intervals. Group bars inside the smallest interval.
  const coord = logPosition ? Math.log10 : Number;
  const invert = logPosition ? (n: number) => 10 ** n : Number;
  let gap =
    bars && !ordinal && categories.length > 1
      ? categories
          .slice(1)
          .reduce<number>(
            (smallest, c, i) => Math.min(smallest, coord(Number(c)) - coord(Number(categories[i]))),
            Infinity,
          )
      : 1;
  const positions = new Map(categories.map((key, i) => [key, i]));
  const pos = (d: PlotDatum) => (ordinal ? (positions.get(d.x ?? d.label) ?? 0) : Number(d.x));
  const value = numericAxis(
    [
      ...spec.data.map((d) => d.y),
      ...refs(spec, horizontal ? "X" : "Y"),
      ...layers.flatMap((l) =>
        interval(l.mark)
          ? l.data.map((row) => row.start)
          : stacked(l.mark)
            ? l.data.map((row) => row.end)
            : [],
      ),
    ],
    horizontal ? spec.xDomain : spec.yDomain,
    zero,
    dimension(
      horizontal ? spec.xLabel : spec.yLabel,
      (horizontal ? spec.xUnit : spec.yUnit) ?? spec.unit,
    ),
    horizontal ? spec.xScale : spec.yScale,
    spec.compactTicks,
  );
  const categoryLabel = dimension(
    horizontal ? spec.yLabel : spec.xLabel,
    horizontal ? spec.yUnit : spec.xUnit,
  );
  const stride = horizontal ? 1 : Math.max(1, Math.ceil(categories.length / 6));
  const position = ordinal
    ? {
        domain:
          slope && categories.length > 1
            ? [0, categories.length - 1]
            : [-0.5, Math.max(0.5, categories.length - 0.5)],
        ticks: categories.map((_, i) => i).filter((i) => i % stride === 0),
        tickFormat: (i: number) => String(categories[i]),
        label: categoryLabel || null,
      }
    : numericAxis(
        [...spec.data.map(pos), ...refs(spec, "X")],
        spec.xDomain,
        false,
        categoryLabel,
        spec.xScale,
        spec.compactTicks,
      );
  if (bars && !ordinal && categories.length) {
    if (categories.length === 1)
      gap = coord(position.domain[1] ?? 1) - coord(position.domain[0] ?? 0);
    position.domain = [
      Math.min(position.domain[0] ?? 0, invert(coord(Number(categories[0])) - gap / 2)),
      Math.max(position.domain[1] ?? 0, invert(coord(Number(categories.at(-1))) + gap / 2)),
    ];
    if (
      !spec.xDomain &&
      categories.length <= 6 &&
      gap * 7 >= Number(categories.at(-1)) - Number(categories[0])
    ) {
      position.ticks = categories.map(Number);
      const { title, labels } = axisTicks(position.ticks, categoryLabel);
      position.tickFormat =
        (spec.compactTicks ?? logPosition)
          ? compactTick
          : (v: number) => labels[position.ticks.indexOf(v)] ?? "";
      position.label = ((spec.compactTicks ?? logPosition) ? categoryLabel : title) || null;
    }
  }
  const x = horizontal ? value : position;
  const y = horizontal ? position : value;
  const offset = (p: number, delta: number) => invert(coord(p) + delta * gap);
  return {
    x,
    y,
    pos,
    offset,
    ordinal,
    horizontal,
    slope,
    zero,
    value,
    categoryCount: categories.length,
  };
};

const directText = (spec: PlotSpec, mark: PlotMark, d: PlotDatum) => {
  if (d.valueLabel !== undefined) return d.valueLabel;
  const mode = spec.directLabels;
  const value = tickText(d.y);
  if (mode === "label" || (mode === true && mark.type === "scatter")) return d.label;
  if (mode === "both") return `${d.label} (${value})`;
  if (mark.type === "slope" && (mode === undefined || mode === "auto"))
    return `${d.series ?? d.label} (${value})`;
  return value;
};

const referenceLabels = (
  spec: PlotSpec,
  { x, y, horizontal }: ReturnType<typeof chartScales>,
): PlotLabel[] => {
  const panels = new Map(spec.data.map((d) => [JSON.stringify(facetKey(spec, d)), d]));
  const labels: PlotLabel[] = [];
  for (const { type, label, annotate, value, range } of spec.marks) {
    if (
      !label ||
      annotate === false ||
      !(type === "ruleX" || type === "ruleY" || type === "bandX" || type === "bandY")
    )
      continue;
    const vertical = type.endsWith("X");
    const log = (vertical ? spec.xScale : spec.yScale) === "log";
    const coord =
      type.startsWith("band") && range
        ? log
          ? Math.sqrt(range[0]) * Math.sqrt(range[1])
          : (range[0] + range[1]) / 2
        : (value ?? 0);
    for (const datum of panels.size ? panels.values() : [undefined])
      labels.push({
        datum,
        side: type,
        text: label,
        radius: 0,
        x: vertical ? coord : x.domain[1]!,
        y: vertical ? y.domain[horizontal ? 0 : 1]! : coord,
      });
  }
  return labels;
};

const plotLayers = (
  spec: PlotSpec,
  { layers, bars }: ReturnType<typeof layersFor>,
  scales: ReturnType<typeof chartScales>,
) => {
  const { horizontal, pos, offset, categoryCount } = scales;
  const facets = spec.facet ?? {};
  const marks: Plot.Markish[] = [];
  const points = new Map<PlotDatum, PlotLabel>();
  const markers = new Map<string, PlotPoint[]>();
  let maxRadius = 0;
  const panel = (datum: PlotDatum) => JSON.stringify(facetKey(spec, datum));
  const weights = spec.data.flatMap((d) => (d.size === undefined ? [] : [Math.sqrt(d.size)]));
  const min = weights.reduce((a, b) => Math.min(a, b), Infinity);
  const max = weights.reduce((a, b) => Math.max(a, b), 0);
  for (const {
    mark,
    color,
    fill,
    dash,
    order,
    line,
    className,
    symbol,
    sampleSymbol,
    radius,
    data: spans,
  } of layers) {
    if (reference(mark)) {
      marks.push(annotation(mark, color, fill, className));
      continue;
    }
    const span = bar(mark) ? 0.76 / bars : 0;
    const data = spans
      .map(({ datum, start, end, interior }) => {
        const p = pos(datum);
        const lo = -0.38 + span * order;
        const r =
          dot(mark) && datum.size !== undefined
            ? max === min
              ? 9
              : 4 + (10 * (Math.sqrt(datum.size) - min)) / (max - min)
            : radius;
        return {
          ...datum,
          datum,
          start,
          end,
          interior,
          r,
          pos: span ? offset(p, lo + span / 2) : p,
          lo: offset(p, lo),
          hi: offset(p, lo + span),
          title: `${datum.label}: ${interval(mark) ? start + " → " : ""}${datum.y}`,
        };
      })
      .sort((a, b) => a.pos - b.pos);
    const common = { ...facets, className, opacity: mark.opacity ?? 1 };
    const xy = { ...common, x: horizontal ? "end" : "pos", y: horizontal ? "pos" : "end" };
    if (bar(mark)) {
      const options = { ...common, fill, title: "title" };
      marks.push(
        horizontal
          ? Plot.rect(data, { ...options, x1: "start", x2: "end", y1: "lo", y2: "hi", insetTop: 1 })
          : Plot.rect(data, {
              ...options,
              x1: "lo",
              x2: "hi",
              y1: "start",
              y2: "end",
              insetLeft: 1,
            }),
      );
    } else if (mark.type === "area") {
      marks.push(
        Plot.areaY(data, { ...xy, y1: 0, y2: "y", fill, fillOpacity: 0.4, stroke: color }),
      );
    } else {
      if (line)
        marks.push(
          Plot.line(data, {
            ...xy,
            stroke: fill,
            strokeDasharray: dash,
            strokeWidth: 2.2,
            curve: mark.type === "step" ? (mark.curve ?? "step-after") : "linear",
          }),
        );
      if (interval(mark) || mark.type.startsWith("lollipop")) {
        const range = mark.type.startsWith("range");
        const options = { ...common, stroke: color, strokeWidth: range ? 7 : 2, title: "title" };
        marks.push(
          horizontal
            ? Plot.ruleY(data, { ...options, y: "pos", x1: "start", x2: "end" })
            : Plot.ruleX(data, { ...options, x: "pos", y1: "start", y2: "end" }),
        );
        if (range) continue;
        if (interval(mark))
          marks.push(
            Plot.dot(data, {
              ...common,
              x: horizontal ? "start" : "pos",
              y: horizontal ? "pos" : "start",
              r: radius,
              stroke: color,
              strokeWidth: 2,
              fill: "var(--background)",
              title: "title",
            }),
          );
      }
      marks.push(
        Plot.dot(data, {
          ...xy,
          r: dot(mark) && weights.length ? "r" : radius,
          symbol,
          ...(symbol === "circle" ? {} : { render: sampleSymbol }),
          fill: line ? color : fill,
          title: "title",
        }),
      );
    }
    for (const [i, d] of data.entries()) {
      // Plot matches symbols by area. Spiky symbols extend beyond a circle of the same area.
      const extent = symbol === "circle" || symbol === "square" ? d.r : Math.ceil(1.75 * d.r);
      const point = {
        radius: bar(mark) || mark.type === "area" ? 0 : extent,
        x: horizontal ? d.end : d.pos,
        y: horizontal ? d.pos : d.end,
      };
      if (point.radius > 0) {
        maxRadius = Math.max(maxRadius, point.radius);
        const key = panel(d.datum);
        const group = markers.get(key) ?? [];
        group.push(point);
        if (interval(mark))
          group.push({ radius, x: horizontal ? d.start : d.pos, y: horizontal ? d.pos : d.start });
        markers.set(key, group);
      }
      if (spec.directLabels === false || d.interior) continue;
      // Label each flat step once, away from the vertical join.
      if (
        mark.type === "step" &&
        !facets.fx &&
        !facets.fy &&
        data[i + (mark.curve === "step-before" ? -1 : 1)]?.y === d.y
      )
        continue;
      if (mark.type === "slope" && d.pos !== 0 && d.pos !== categoryCount - 1) continue;
      const negative = interval(mark) ? d.end < d.start : d.y < 0;
      const side =
        mark.type === "slope"
          ? d.pos === 0
            ? "before"
            : "after"
          : horizontal
            ? negative
              ? "left"
              : "right"
            : dot(mark)
              ? "point"
              : negative && (bar(mark) || interval(mark) || mark.type === "lollipop")
                ? "bottom"
                : "top";
      points.set(d.datum, {
        datum: d.datum,
        side,
        text: stacked(mark) && d.start !== 0 ? tickText(d.end) : directText(spec, mark, d),
        ...point,
      });
    }
  }
  const labels = referenceLabels(spec, scales);
  const auto = spec.directLabels === undefined || spec.directLabels === "auto";
  for (const point of points.values()) {
    if (
      point.text &&
      (!auto || points.size <= 12 || point.side === "before" || point.side === "after")
    )
      labels.push(point);
  }
  return {
    marks,
    labels,
    maxRadius,
    markers: (datum: PlotDatum | undefined) => (datum ? (markers.get(panel(datum)) ?? []) : []),
  };
};

/** Plot owns its scales and geometry. Decorate the final elements after facet layout. */
const renderPlotPoster = (
  spec: PlotSpec,
  id: string,
  motion: ReturnType<typeof chartAnimation>,
) => {
  const prepared = layersFor(spec, id);
  const { layers, bars, defs } = prepared;
  const scales = chartScales(spec, prepared);
  const { x, y, ordinal, horizontal, zero, value, categoryCount, slope } = scales;
  const { marks: content, labels, markers, maxRadius: radius } = plotLayers(spec, prepared, scales);
  const truncated = (value.domain[0] ?? 0) > 0 || (value.domain[1] ?? 0) < 0;
  const facets = spec.facet ?? {};
  const count = (field: string | undefined) =>
    field ? new Set(spec.data.map((d) => Reflect.get(d, field))).size : 1;
  const nx = Math.max(1, count(facets.fx)),
    ny = Math.max(1, count(facets.fy));
  const room = (side: PlotLabel["side"]) =>
    labels.reduce(
      (w, l) => (l.side === side ? Math.max(w, textWidth(l.text) + Math.max(12, l.radius + 7)) : w),
      0,
    );
  // Facets share margins with neighbouring panels and row titles.
  const faceted = Boolean(facets.fx || facets.fy);
  const leftSpace = Math.max(faceted ? 0 : room("left"), radius - 5),
    rightSpace = faceted ? 0 : room("right");
  const tickWidth = x.ticks.reduce((w, t) => Math.max(w, textWidth(x.tickFormat(t)) + 8), 0);
  const axisWidth = y.ticks.reduce(
    (size, t) => Math.max(size, textWidth(y.tickFormat(t)) + (y.label ? 31 : 14)),
    Math.max(40, Math.ceil(tickWidth / 2)),
  );
  const left = axisWidth + leftSpace;
  const right = Math.max(facets.fy ? 60 : 22, Math.ceil(tickWidth / 2), rightSpace, radius + 4);
  const insetLeft = slope
    ? room("before")
    : Math.max(faceted ? room("left") : 0, truncated && !ordinal ? 20 : 0);
  const insetRight = slope ? room("after") : faceted ? room("right") : 0;
  // Keep enough logical units for both signed labels, even on a narrow requested canvas.
  // The outer SVG still scales to the requested width and to its container.
  const minPanel = Math.max(
    80,
    tickWidth * (ordinal && !horizontal && !slope ? x.ticks.length : x.ticks.length - 1),
    textWidth(x.label ?? ""),
  );
  // Keep short comparisons readable when the whole SVG shrinks to a phone column.
  const preferred = slope ? 135 : horizontal ? Math.max(190, 350 - left - right) : 250;
  const panelWidth = Math.max(spec.width ? 0 : preferred, minPanel) + insetLeft + insetRight;
  const width = Math.max(spec.width ?? 0, left + panelWidth * nx + right);
  const top = Math.max(facets.fx ? 54 : 30, radius + 4);
  const extra = room("bottom")
    ? Math.max(24, radius + 12)
    : radius > 0 && !horizontal
      ? Math.max(6, radius - 4)
      : 0;
  const bottom = (x.label ? 54 : 32) + extra;
  // Leave room for the label offset and half its height at each panel edge.
  const verticalInset = (side: "top" | "bottom") =>
    faceted && !horizontal && labels.some((l) => l.side === side || l.side === "point")
      ? radius + 22
      : 0;
  const insetTop = verticalInset("top");
  const insetBottom = verticalInset("bottom");
  const minPlotHeight =
    Math.max(
      174,
      (y.label?.length ?? 0) * 8,
      horizontal ? categoryCount * Math.max(labels.length > categoryCount ? 40 : 34, bars * 25) : 0,
      slope ? labels.filter((l) => l.side === "before").length * 20 : 0,
    ) +
    insetTop +
    insetBottom;
  const height = Math.max(spec.height ?? 0, top + minPlotHeight * ny + bottom);
  const axis = {
    tickSize: 0,
    tickPadding: 9,
    labelAnchor: "center" as const,
    labelArrow: false,
    fill: "var(--viz-label)",
  };
  const grid = { stroke: "var(--viz-grid)", strokeOpacity: 1, ticks: value.ticks };
  const frame = { stroke: "var(--viz-axis)" };
  const marks: Plot.Markish[] = [
    horizontal ? Plot.gridX(grid) : Plot.gridY(grid),
    Plot.frame({ ...frame, anchor: "left" }),
    Plot.frame({ ...frame, anchor: "bottom" }),
    Plot.axisX({ ...axis, ...x, tickPadding: 9 + extra, labelOffset: 38 + extra }),
    Plot.axisY({ ...axis, ...y, tickPadding: 9 + leftSpace, labelOffset: left - 9 }),
    ...(facets.fx ? [Plot.axisFx({ ...axis, label: null })] : []),
    ...(facets.fy ? [Plot.axisFy({ ...axis, label: null })] : []),
  ];
  if (zero && (value.domain[0] ?? 0) < 0) {
    marks.push(horizontal ? Plot.ruleX([0], frame) : Plot.ruleY([0], frame));
  }
  marks.push(...content);
  if (!spec.data.length) marks.push(Plot.text(["No data"], { frameAnchor: "middle" }));
  if (labels.length) marks.push(labelMark(labels, facets, leftSpace, right - 2, markers));
  const svg = Plot.plot({
    document: parseHTML("<html></html>").document,
    className: "pb-plot",
    axis: null,
    width,
    height,
    marginLeft: left,
    marginRight: right,
    marginTop: top,
    marginBottom: bottom,
    x: { domain: x.domain, type: spec.xScale === "log" ? "log" : "linear", insetLeft, insetRight },
    y: {
      domain: y.domain,
      type: spec.yScale ?? "linear",
      reverse: horizontal,
      insetTop,
      insetBottom,
    },
    r: { type: "identity" },
    marks,
  });
  svg.querySelector("style")?.remove();
  svg.setAttribute("font-size", "12");
  svg.setAttribute("font-family", "inherit");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-labelledby", id + "-caption");
  svg.setAttribute(
    "data-pb-plot-box",
    [left, top, width - right, height - bottom, height].join(","),
  );
  svg.setAttribute("data-pb-x-mode", spec.xScale ?? "linear");
  if (spec.width) svg.setAttribute("width", String(spec.width));
  svg.setAttribute(
    "style",
    `display:block;width:100%;height:auto;${nx > 1 && width > 760 ? "min-width:" + width + "px;" : ""}max-width:${Math.round((spec.width ?? width) * 1.35)}px;margin:auto`,
  );
  for (const [selector, hook] of [
    ["[aria-label$='-grid']", "grid"],
    ["[aria-label='frame']", "axis"],
    ["[aria-label$='tick label'] text", "tick"],
  ] as const) {
    for (const el of svg.querySelectorAll(selector)) el.setAttribute("data-viz-" + hook, "");
  }
  const animate = (el: Element, ...args: Parameters<typeof motion.attributes>) => {
    // CSS fade translates the element. Keep Plot's position on an independent parent.
    const transform = el.getAttribute("transform");
    if (transform) {
      const wrapper = el.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "g");
      wrapper.setAttribute("transform", transform);
      el.removeAttribute("transform");
      el.replaceWith(wrapper);
      wrapper.append(el);
    }
    for (const [name, value] of Object.entries(motion.attributes(...args)))
      el.setAttribute(name, value);
  };
  for (const { className, mark, texture, density, data, dash, line } of layers) {
    const ordered =
      motion.enabled && bar(mark)
        ? [...data].sort((a, b) => scales.pos(a.datum) - scales.pos(b.datum))
        : [];
    for (const el of svg.querySelectorAll("." + className)) {
      el.setAttribute("data-mark", mark.type);
      el.setAttribute("data-pb-layer", className);
      if (mark.step !== undefined) el.setAttribute("data-pb-step", String(mark.step));
      if (motion.enabled) {
        const curve = line && el.getAttribute("aria-label") === "line";
        Array.from(el.querySelectorAll("rect,path,circle,line")).forEach((shape, i) => {
          if (bar(mark))
            animate(shape, horizontal ? "rise-x" : "rise-y", i, (ordered[i]?.datum.y ?? 0) < 0);
          else if (curve) animate(shape, dash === "none" ? "draw" : "reveal");
          else if (mark.type === "area" || reference(mark)) animate(shape, "reveal");
          else if (shape.localName === "line")
            animate(shape, horizontal ? "rise-x" : "rise-y", i, (data[i]?.datum.y ?? 0) < 0);
          else animate(shape, "fade", i);
        });
      }
      if (texture) {
        el.setAttribute("data-dither", texture);
        el.setAttribute("data-dither-density", String(density));
      }
    }
  }
  if (motion.enabled)
    Array.from(svg.querySelectorAll("[data-viz-value],[data-viz-annotation]")).forEach((el, i) =>
      animate(el, "label", i),
    );
  const notch = truncated
    ? `<path data-viz-break d="M${left - 4} ${height - bottom - 6}l8 -5" stroke="var(--viz-axis)" stroke-width="2"/>`
    : "";
  const poster = svg.outerHTML.replace("</svg>", () => defs + notch + "</svg>");
  const legend =
    layers.length > 1 || spec.marks.some((m) => reference(m) || m.type.startsWith("dumbbell"))
      ? `<div data-viz-legend>${layers.map((l) => l.key()).join("")}</div>`
      : "";
  const note = truncated
    ? `<p data-viz-baseline-note>Scale starts at ${value.domain[0]}, not 0.</p>`
    : "";
  return { poster, legend, note };
};

const hudMarkup = (spec: PlotSpec) => {
  const timed = spec.xScale === "time" || spec.xScale === "tradingTime";
  const horizontal = spec.marks.some(horizontalMark);
  const steps = spec.steps ?? [];
  const step0 = steps[0];
  const hasSteps =
    steps.length > 0 ||
    spec.marks.some((m) => m.step !== undefined) ||
    (spec.subPanes?.some((p) => p.step !== undefined) ?? false);
  const markVisibleAtStep1 = (m: PlotMark, index: number) => {
    if (!hasSteps) return true;
    const stepFromList = steps.findIndex((s) => s.marks?.includes(index));
    const step = m.step ?? (stepFromList >= 0 ? stepFromList + 1 : 0);
    return step <= 1;
  };
  const hasOhlc = (d: PlotDatum) =>
    d.open !== undefined && d.high !== undefined && d.low !== undefined && d.close !== undefined;
  const isCandleMark = (m: PlotMark) =>
    m.type === "candlestick" || m.type === "ohlc" || m.type === "heikinAshi";
  const eligibleMark = (m: PlotMark, d: PlotDatum) =>
    (m.series === undefined || m.series === d.series) && (!isCandleMark(m) || hasOhlc(d));
  const activeMarks = spec.marks.filter(markVisibleAtStep1);
  const dataMarks = activeMarks.filter((m) => !reference(m) && m.type !== "event");
  if (hasSteps && dataMarks.length === 0) return "<div data-pb-hud></div>";
  const staged = steps.some((s) => s.datumCount !== undefined);
  const stepSlice = staged ? spec.data.slice(0, Math.max(0, step0?.datumCount ?? 0)) : spec.data;
  const pool =
    dataMarks.length > 0
      ? stepSlice.filter((d) => dataMarks.some((m) => eligibleMark(m, d)))
      : stepSlice;
  const last = timed
    ? pool.reduce<PlotDatum | undefined>(
        (latest, d) =>
          !latest || (parseTimeValue(d.x ?? "") ?? 0) >= (parseTimeValue(latest.x ?? "") ?? 0)
            ? d
            : latest,
        undefined,
      )
    : pool.at(-1);
  if (!last) return "<div data-pb-hud></div>";
  const matchesSeries = (m: PlotMark) => m.series === undefined || m.series === last.series;
  const lastMarks = activeMarks.filter((m) => eligibleMark(m, last));
  const lastDataMarks = dataMarks.filter((m) => eligibleMark(m, last));
  const candleMark = lastDataMarks.find(isCandleMark);
  const hasCandles = candleMark !== undefined;
  const normalizeMode = spec.normalize ?? "none";
  const seriesBase = (() => {
    if (normalizeMode === "none") return undefined;
    const sameSeries = spec.data.filter((d) => d.series === last.series);
    let ordered: PlotDatum[];
    if (timed) {
      ordered = [...sameSeries].sort(
        (a, b) => (parseTimeValue(a.x ?? "") ?? 0) - (parseTimeValue(b.x ?? "") ?? 0),
      );
    } else if (!horizontal && spec.data.every((d) => typeof d.x === "number")) {
      ordered = [...sameSeries].sort((a, b) => Number(a.x) - Number(b.x));
    } else {
      const order = new Map<string | number, number>();
      for (const d of spec.data) {
        const k = d.x ?? d.label;
        if (!order.has(k)) order.set(k, order.size);
      }
      ordered = [...sameSeries].sort(
        (a, b) => order.get(a.x ?? a.label)! - order.get(b.x ?? b.label)!,
      );
    }
    for (const d of ordered) {
      if (hasCandles && !hasOhlc(d)) continue;
      const v = hasCandles ? (d.close ?? d.y) : d.y;
      if (Number.isFinite(v) && v !== 0) return v;
    }
    return undefined;
  })();
  const normVal = (n: number) =>
    seriesBase === undefined || normalizeMode === "none"
      ? n
      : normalizeMode === "base100"
        ? (n / seriesBase) * 100
        : ((n - seriesBase) / Math.abs(seriesBase)) * 100;
  const isRightRow = candleMark
    ? candleMark.axis === "right"
    : lastDataMarks.length > 0 && lastDataMarks.every((m) => m.axis === "right");
  const valueFormat =
    spec.normalize === "percentChange"
      ? ({ kind: "percentChange" } as const)
      : spec.normalize === "base100"
        ? ({ kind: "number", decimals: 1 } as const)
        : isRightRow && spec.yRight?.format
          ? spec.yRight.format
          : spec.format;
  const ts = timed ? parseTimeValue(last.x ?? "") : undefined;
  const name = ts === undefined ? last.label : formatTimeFull(ts, ts % 86400000 !== 0);
  const item = (key: string, value: string) =>
    `<span data-pb-hud-item><span>${htmlEscape(key)}</span><strong>${htmlEscape(value)}</strong></span>`;
  const paneVisibleAtStep1 = (p: PlotMark, index: number) => {
    if (!hasSteps) return true;
    const stepFromList = steps.findIndex((s) => s.subPanes?.includes(index));
    const step = p.step ?? (stepFromList >= 0 ? stepFromList + 1 : 0);
    return step <= 1;
  };
  const volumeMarks = spec.marks.filter((m) => m.type === "volume" && matchesSeries(m));
  const volumePaneIndex =
    spec.subPanes?.findIndex((p) => p.type === "volume" && matchesSeries(p)) ?? -1;
  const hasVisibleVolumeMark = lastMarks.some((m) => m.type === "volume");
  const hasVisibleVolumePane =
    volumePaneIndex >= 0
      ? paneVisibleAtStep1(spec.subPanes![volumePaneIndex]!, volumePaneIndex)
      : lastMarks.some((m) => m.showVolume);
  const volumeHiddenByStep =
    (volumePaneIndex >= 0 || volumeMarks.length > 0) &&
    !hasVisibleVolumeMark &&
    !hasVisibleVolumePane;
  const values = hasCandles
    ? (["open", "high", "low", "close", "volume"] as const).flatMap((k) => {
        if (k === "volume" && volumeHiddenByStep) return [];
        const v = last[k];
        if (v === undefined) return [];
        return [
          item(
            k === "volume" ? "Volume" : k.charAt(0).toUpperCase(),
            formatFinanceValue(
              k === "volume" ? v : normVal(v),
              k === "volume" ? { kind: "compact" } : valueFormat,
            ),
          ),
        ];
      })
    : [];
  if (!hasCandles || last.close === undefined)
    values.unshift(
      item(
        (isRightRow ? spec.yRight?.label : spec.yLabel) ?? "Value",
        formatFinanceValue(normVal(last.y), valueFormat),
      ),
    );
  return `<div data-pb-hud>${item(last.series ?? "", name)}${values.join("")}</div>`;
};

/** Split a rendered Plot figure into attributes and structural parts for inline compilation. */
export const renderPlotFigureParts = (spec: PlotSpec): PlotFigureParts => {
  const id = safeId(spec.id, "plot");
  const interactive = Boolean(spec.interactive || spec.frames?.length || spec.steps?.length);
  const sync =
    spec.syncGroup ??
    (typeof spec.interactive === "object" ? spec.interactive.syncGroup : undefined);
  const motion = chartAnimation(spec.animate);
  const initial = spec.frames?.[0] ? { ...spec, data: spec.frames[0].data } : spec;
  const { poster, legend, note } = isFinancePlot(spec)
    ? renderFinancePlot(initial, id, motion, interactive)
    : renderPlotPoster(initial, id, motion);
  const attr = (name: string, value: string | undefined) =>
    value ? ` data-${name}="${htmlEscape(value)}"` : "";
  const hooks = [
    attr("finance-palette", spec.financePalette),
    attr("pb-presentation", spec.presentation),
    attr("pb-aspect-ratio", spec.aspectRatio),
    attr("pb-chrome", spec.chrome),
    attr("pb-camera-corner", spec.cameraCorner),
    motion.figure,
    interactive ? ' data-pb-chart="1"' + attr("pb-sync-group", sync) : "",
  ].join("");
  const attrs: ReadonlyArray<readonly [string, string]> = [
    ["data-slot", "viz"],
    ["data-viz-tier", "2"],
    ["id", id],
    ...parseFigureAttrPairs(hooks),
  ];
  const stage = interactive
    ? `${hudMarkup(initial)}<div data-plot-scroll data-pb-stage tabindex="0" role="group" aria-label="${htmlEscape(spec.title)}">${poster}</div>`
    : `<div data-plot-scroll>${poster}</div>`;
  const payload = `id="${id}-data" data-viz-data>${jsonForTemplate(spec)}`;
  const data = interactive
    ? `<script type="application/json" ${payload}</script>`
    : `<template ${payload}</template>`;
  const source = spec.source
    ? `<p data-slot="chart-source">${link(spec.source.label, spec.source.href)}</p>`
    : "";
  const figcaption = `<figcaption id="${id}-caption">${htmlEscape(spec.title)}${spec.caption ? ` <span>${htmlEscape(spec.caption)}</span>` : ""}</figcaption>`;
  return {
    attrs,
    figcaption,
    body: `${legend}${stage}${note}${source}`,
    data,
    table: tableMarkup(initial),
  };
};

/** Inert JSON for static charts, a validated JSON data block for pb-chart. */
export const renderPlotFigure = (spec: PlotSpec): string => {
  const parts = renderPlotFigureParts(spec);
  const attrs = parts.attrs.map(([k, v]) => `${k}="${htmlEscape(v)}"`).join(" ");
  return `<figure ${attrs}>${parts.figcaption}${parts.body}${parts.data}${parts.table}</figure>`;
};
