/** Finance marks share one horizontal coordinate system, including all lower panes. */
import type { PlotDatum, PlotMark, PlotSpec } from "./plot-adapter.ts";
import { svgDitherPattern } from "../dither.ts";
import { htmlEscape as escape } from "../py.ts";
import { textWidth } from "./plot-labels.ts";
import { niceScale, tickText } from "./scale.ts";
import {
  computeBollinger,
  computeBoxplotStats,
  computeDrawdown,
  computeEma,
  computeHeikinAshi,
  computeHistogramBins,
  computeMacd,
  computeRsi,
  computeSma,
  computeVwap,
  computeWaterfallSpans,
  normalizeSeries,
  parseTimeValue,
  squarifyTreemap,
  type BoxplotStats,
  type HistogramBin,
  type OhlcPoint,
} from "./finance-math.ts";
import {
  formatFinanceDelta,
  formatFinanceValue,
  formatTimeTick,
  selectTimeTickIndices,
  type NumberFormatConfig,
} from "./finance-format.ts";

export const FINANCE_MARK_TYPES = [
  "candlestick",
  "ohlc",
  "heikinAshi",
  "volume",
  "sma",
  "ema",
  "vwap",
  "bollinger",
  "areaBand",
  "confidenceBand",
  "rsi",
  "macd",
  "drawdown",
  "waterfall",
  "waterfallX",
  "stackedArea",
  "stackedArea100",
  "stackedBar100",
  "bullet",
  "bulletX",
  "variance",
  "varianceX",
  "fan",
  "heatmap",
  "treemap",
  "histogram",
  "boxplot",
  "event",
  "sparkline",
] as const;

const financeTypes = new Set<string>(FINANCE_MARK_TYPES);
export const validColor =
  /^(?:#[a-f0-9]{3,8}|[a-z]+|var\(--[\w-]+\)|(?:rgb|hsl|oklch)a?\([\d.% ,/+-]+\))$/iu;
const timeAxis = (spec: PlotSpec) => spec.xScale === "time" || spec.xScale === "tradingTime";
const hasFinanceFeature = (spec: PlotSpec) =>
  Boolean(
    spec.marks.some((m) => financeTypes.has(m.type) || m.axis === "right" || m.showVolume) ||
    spec.subPanes?.length ||
    spec.yRight ||
    timeAxis(spec) ||
    (spec.normalize && spec.normalize !== "none") ||
    spec.format ||
    spec.xFormat ||
    spec.frames ||
    spec.steps ||
    (spec.presentation && spec.presentation !== "document") ||
    (spec.aspectRatio && spec.aspectRatio !== "auto"),
  );
export const isFinancePlot = (spec: PlotSpec) =>
  hasFinanceFeature(spec) || Boolean(spec.interactive && !spec.facet?.fx && !spec.facet?.fy);

type AnimationKind = "draw" | "rise-x" | "rise-y" | "fade" | "reveal" | "label";
const safeEasing =
  /^(?:ease(?:-in|-out|-in-out)?|linear|cubic-bezier\([-+.\d ,]+\)|steps\(\d+(?:, *(?:start|end))?\))$/u;

/** Both renderers use the same delays and preserve dashed strokes. */
export const chartAnimation = (option: PlotSpec["animate"]) => {
  const config = typeof option === "object" ? option : {};
  const mode = typeof option === "string" ? option : (config.mode ?? "auto");
  const enabled = Boolean(option && mode !== "none");
  const ease =
    config.easing && safeEasing.test(config.easing) ? config.easing : "cubic-bezier(0.22,1,0.36,1)";
  const attributes = (kind: AnimationKind, index = 0, negative = false): Record<string, string> => {
    if (!enabled) return {};
    const anim = kind === "label" || mode === "fade" ? "fade" : mode === "reveal" ? "reveal" : kind;
    const dur = config.duration ?? (anim.startsWith("rise") ? 520 : anim === "fade" ? 420 : 650);
    const delay = Math.min(index * (config.stagger ?? 24), 280) + (kind === "label" ? 160 : 0);
    const origin =
      anim === "rise-x"
        ? negative
          ? "right center"
          : "left center"
        : anim === "rise-y"
          ? negative
            ? "center top"
            : "center bottom"
          : "";
    return {
      "data-pb-anim": anim,
      ...(anim === "draw" ? { pathLength: "1" } : {}),
      style: `--pb-dur:${dur}ms;--pb-delay:${delay}ms;--pb-ease:${ease};${origin ? `--pb-origin:${origin};` : ""}`,
    };
  };
  return {
    enabled,
    attributes,
    figure: enabled
      ? ` data-pb-animate="${escape(mode)}" data-pb-anim-trigger="${escape(config.trigger ?? "load")}"`
      : "",
    svg: (kind: AnimationKind, index = 0, negative = false) =>
      enabled
        ? Object.entries(attributes(kind, index, negative))
            .map(([k, v]) => ` ${k}="${escape(v)}"`)
            .join("")
        : "",
  };
};

type Data = PlotSpec["data"];
type Bounds = PlotSpec["yDomain"];
const isCandle = (m: PlotMark) => ["candlestick", "heikinAshi", "ohlc"].includes(m.type);
const hasBar = (d: PlotDatum): d is PlotDatum & OhlcPoint =>
  d.open !== undefined && d.high !== undefined && d.low !== undefined && d.close !== undefined;
const rule = (m: PlotMark) => m.type.startsWith("rule") || m.type.startsWith("band");
const horizontal = (m: PlotMark) => !rule(m) && m.type.endsWith("X");
const band = (m: PlotMark) => m.type === "areaBand" || m.type === "confidenceBand";
const oscillator = (m: PlotMark) => ["macd", "drawdown", "rsi"].includes(m.type);
const interval = (m: PlotMark) => m.type.startsWith("dumbbell") || m.type.startsWith("range");
const stacking = (m: PlotMark) => m.type.startsWith("stacked");
const zeroBased = (m: PlotMark) =>
  stacking(m) ||
  [
    "bar",
    "barX",
    "area",
    "waterfall",
    "waterfallX",
    "volume",
    "variance",
    "varianceX",
    "bullet",
    "bulletX",
    "lollipop",
    "lollipopX",
    "histogram",
  ].includes(m.type) ||
  oscillator(m);
const groupBy = <T, K>(items: readonly T[], key: (item: T) => K) => {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const name = key(item);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups;
};
const select = (data: Data, m: PlotMark) => {
  const rows = m.series === undefined ? data : data.filter((d) => d.series === m.series);
  if (m.type === "event" && rows.some((d) => d.eventKind || d.badge))
    return rows.filter((d) => d.eventKind || d.badge);
  if (isCandle(m)) return rows.filter(hasBar);
  return rows;
};
const percentiles = [
  ["p5", "p95", 0.1],
  ["p10", "p90", 0.16],
  ["p25", "p75", 0.28],
] as const;
const boxKeys = ["min", "q1", "median", "q3", "max"] as const;
const increasing = (values: readonly number[]) => values.every((v, i) => !i || v >= values[i - 1]!);
const requiredFields = (m: PlotMark, data: Data) => {
  const rows = select(data, m);
  if (isCandle(m) && !rows.length) return m.type + " requires open, high, low and close.";
  if (
    isCandle(m) &&
    rows.some((d) => d.low! > Math.min(d.open!, d.close!) || d.high! < Math.max(d.open!, d.close!))
  )
    return "OHLC values must fit between low and high.";
  if (m.type === "vwap" && !rows.some((d) => (d.volume ?? 0) > 0))
    return "VWAP requires positive volume.";
  if (band(m) && !rows.some((d) => d.y2 !== undefined)) return m.type + " requires y2.";
  if (m.type.startsWith("bullet") && rows.some((d) => d.target === undefined))
    return "Bullet charts require a target.";
  if (m.type === "heatmap" && rows.some((d) => d.row === undefined)) return "Heatmap requires row.";
  if (
    m.type === "fan" &&
    !rows.some((d) => percentiles.some(([lo, hi]) => d[lo] !== undefined && d[hi] !== undefined))
  )
    return "Fan requires a percentile pair.";
  if (
    m.type === "boxplot" &&
    rows.some(
      (d) =>
        boxKeys.some((k) => d[k] !== undefined) &&
        (!boxKeys.every((k) => d[k] !== undefined) || !increasing(boxKeys.map((k) => d[k]!))),
    )
  )
    return "Boxplot requires an ordered five-number summary.";
  if (m.type.endsWith("100") && rows.some((d) => d.y < 0))
    return "Percentage stacks require nonnegative values.";
  return undefined;
};

/** Keep the source row through every transform for HUD snapping and the exact table. */
interface Sample {
  d: PlotDatum;
  x: number;
  value: number;
  start?: number;
  bar?: OhlcPoint;
  upper?: number;
  lower?: number;
  signal?: number | null;
  histogram?: number | null;
  bin?: HistogramBin;
  stats?: BoxplotStats;
  members?: Data;
}
const minOf = (values: readonly number[], initial = Infinity) =>
  values.reduce((a, b) => Math.min(a, b), initial);
const maxOf = (values: readonly number[], initial = -Infinity) =>
  values.reduce((a, b) => Math.max(a, b), initial);
const category = (d: PlotDatum) => d.x ?? d.label;
const positions = (spec: PlotSpec) => {
  const timed = timeAxis(spec);
  const matrix = spec.marks.some((m) => m.type === "heatmap");
  const histogram = spec.marks.some((m) => m.type === "histogram");
  const ordinal =
    !histogram &&
    !timed &&
    (matrix ||
      spec.marks.some((m) => horizontal(m) || m.type === "slope" || m.type === "boxplot") ||
      spec.data.some((d) => typeof d.x !== "number"));
  const categories = [...new Set(spec.data.map(category))];
  const slots = new Map(categories.map((k, i) => [k, i]));
  const value = (d: PlotDatum) =>
    timed
      ? (parseTimeValue(category(d)) ?? 0)
      : ordinal
        ? (slots.get(category(d)) ?? 0)
        : Number(d.x ?? 0);
  const keys = [...new Set(spec.data.map(value))].sort((a, b) => a - b);
  return { keys, categories, ordinal, timed, histogram, value };
};
type Positions = ReturnType<typeof positions>;

const summaries = (samples: Sample[]) =>
  [...groupBy(samples, (s) => s.x).values()].map((group) => {
    const first = group[0]!;
    const { min, q1, median, q3, max, outliers = [] } = first.d;
    const stats =
      min !== undefined &&
      q1 !== undefined &&
      median !== undefined &&
      q3 !== undefined &&
      max !== undefined
        ? { min, q1, median, q3, max, outliers }
        : computeBoxplotStats(group.map((s) => s.value));
    return { ...first, value: stats.median, stats, members: group.map((s) => s.d) };
  });

const binsFor = (rows: Data, bins: number | undefined): Sample[] => {
  const values = rows.map((d) => d.y);
  // A remote outlier can make the automatic bin width imply billions of empty SVG bars.
  const { q1, q3 } = computeBoxplotStats(values);
  const width = (2 * (q3 - q1)) / Math.cbrt(values.length);
  const limit = width > 0 && (maxOf(values) - minOf(values)) / width > 100 ? 100 : undefined;
  return computeHistogramBins(values, bins ?? limit).map((bin) => {
    const members = bin.indices.map((i) => rows[i]!);
    return {
      bin,
      members,
      d: members[0] ?? rows[0]!,
      x: bin.x0 / 2 + bin.x1 / 2,
      value: bin.count,
      start: 0,
    };
  });
};

const transform = (spec: PlotSpec, m: PlotMark, rows: Data, pos: Positions): Sample[] => {
  const { type, period, fast, slow, signal } = m;
  if (type === "histogram") return binsFor(rows, m.bins);
  const samples: Sample[] = rows
    .map((d) => ({ d, x: pos.value(d), value: d.y }))
    .sort((a, b) => a.x - b.x);
  if (type === "boxplot") return summaries(samples);
  if (type === "volume")
    return samples.map((s) => ({ ...s, value: s.d.volume ?? s.value, start: 0 }));
  if (type.startsWith("waterfall")) {
    const spans = computeWaterfallSpans(samples.map((s) => s.d));
    return samples.map((s, i) => ({ ...s, start: spans[i]!.start, value: spans[i]!.end }));
  }
  if (interval(m)) {
    const paired = samples
      .filter((s) => s.d.y2 !== undefined)
      .map((s) => ({ ...s, start: s.d.y2! }));
    const groups = groupBy(
      samples.filter((s) => s.d.y2 === undefined),
      (s) => s.x,
    );
    return [
      ...paired,
      ...[...groups.values()].map((group) => ({
        ...group[0]!,
        start: minOf(group.map((s) => s.value)),
        value: maxOf(group.map((s) => s.value)),
        members: group.map((s) => s.d),
      })),
    ];
  }
  const price = samples.map((s) => s.d.close ?? s.value);
  const mode = spec.normalize ?? "none";
  const values = normalizeSeries(price, mode);
  const base = price.find((v) => v !== 0);
  const adjusted = (n: number) =>
    !base || mode === "none"
      ? n
      : mode === "base100"
        ? (n / base) * 100
        : ((n - base) / Math.abs(base)) * 100;
  if (band(m))
    return samples.flatMap((s) =>
      s.d.y2 === undefined ? [] : [{ ...s, start: adjusted(s.d.y2), value: adjusted(s.value) }],
    );
  if (type === "fan") return samples.map((s) => ({ ...s, value: s.d.p50 ?? s.value }));
  if (isCandle(m) || type === "vwap") {
    const bars = samples.map(({ d }, i) => ({
      open: d.open ?? price[i]!,
      high: d.high ?? price[i]!,
      low: d.low ?? price[i]!,
      close: price[i]!,
      volume: d.volume,
    }));
    if (type === "vwap") {
      const vwap = computeVwap(bars);
      return samples.flatMap((s, i) =>
        typeof vwap[i] !== "number" ? [] : [{ ...s, value: adjusted(vwap[i]!) }],
      );
    }
    const candles = type === "heikinAshi" ? computeHeikinAshi(bars) : bars;
    return samples.map((s, i) => {
      const { open, high, low, close } = candles[i]!;
      const bar = {
        open: adjusted(open),
        high: adjusted(high),
        low: adjusted(low),
        close: adjusted(close),
      };
      return { ...s, bar, value: bar.close };
    });
  }
  if (type === "bollinger") {
    const bands = computeBollinger(values, period, m.stdDev);
    return samples.flatMap((s, i) => {
      const { middle, upper, lower } = bands[i]!;
      return middle === null || upper === null || lower === null
        ? []
        : [{ ...s, value: middle, upper, lower }];
    });
  }
  if (type === "macd") {
    const macd = computeMacd(price, fast, slow, signal);
    return samples.flatMap((s, i) => {
      const point = macd[i]!;
      return point.macd === null
        ? []
        : [{ ...s, value: point.macd, signal: point.signal, histogram: point.histogram }];
    });
  }
  if (["sma", "ema", "rsi", "drawdown"].includes(type)) {
    const result =
      type === "sma"
        ? computeSma(values, period ?? 20)
        : type === "ema"
          ? computeEma(values, period ?? 20)
          : type === "rsi"
            ? computeRsi(price, period)
            : computeDrawdown(price);
    return samples.flatMap((s, i) =>
      typeof result[i] === "number" ? [{ ...s, value: result[i] }] : [],
    );
  }
  const normalized =
    mode !== "none"
      ? normalizeSeries(
          samples.map((s) => s.value),
          mode,
        )
      : undefined;
  return samples.map((s, i) => ({
    ...s,
    value: normalized?.[i] ?? s.value,
    ...(zeroBased(m) ? { start: 0 } : {}),
  }));
};

const stack = (groups: Sample[][], percent: boolean) => {
  const totals = new Map<number, number>();
  const positive = new Map<number, number>();
  const negative = new Map<number, number>();
  if (percent)
    for (const rows of groups)
      for (const s of rows) totals.set(s.x, (totals.get(s.x) ?? 0) + s.value);
  for (const rows of groups)
    for (const s of rows) {
      const running = s.value < 0 ? negative : positive;
      s.start = running.get(s.x) ?? 0;
      s.value = s.start + (percent ? (s.value / (totals.get(s.x) || 1)) * 100 : s.value);
      running.set(s.x, s.value);
    }
};

const nameOf = (m: PlotMark) => {
  if (m.label) return m.label;
  const { type, period = 20 } = m;
  if (type === "sma" || type === "ema") return `${type.toUpperCase()} ${period}`;
  if (type === "bollinger") return `Bollinger (${period}, ${m.stdDev ?? 2}σ)`;
  if (type === "rsi") return `RSI (${m.period ?? 14})`;
  if (type === "macd") return `MACD (${m.fast ?? 12}, ${m.slow ?? 26}, ${m.signal ?? 9})`;
  if (type === "drawdown") return "Drawdown %";
  if (type === "vwap" || type === "ohlc") return type.toUpperCase();
  return type.charAt(0).toUpperCase() + type.slice(1).replace(/[A-Z]/gu, " $&");
};
const overlayDash = new Map([
  ["sma", "none"],
  ["ema", "6 3"],
  ["vwap", "2 3"],
  ["bollinger", "8 3 2 3"],
]);
const palette = (slot: number) => `var(--viz-${(slot % 8) + 1})`;
const layersFor = (spec: PlotSpec, pos: Positions, marks: readonly PlotMark[], pane = -1) => {
  let slot = 0;
  return marks.flatMap((m, index) => {
    const rows = select(spec.data, m);
    const single =
      rule(m) || interval(m) || ["event", "heatmap", "treemap", "boxplot"].includes(m.type);
    const grouped = single
      ? new Map([[m.series, rule(m) ? [] : rows]])
      : groupBy(rows, (d) => (m.type === "slope" ? (d.series ?? d.label) : d.series));
    const groups = [...grouped].map(([series, data]) => ({
      series,
      samples: transform(spec, m, data, pos),
    }));
    if (stacking(m))
      stack(
        groups.map((g) => g.samples),
        m.type.endsWith("100"),
      );
    return groups.map(({ series, samples }, i) => {
      const n = rule(m) ? 0 : slot++;
      const color =
        m.color && validColor.test(m.color)
          ? m.color
          : rule(m)
            ? "var(--viz-annotation)"
            : palette(n);
      const label = series && !m.label && !overlayDash.has(m.type) ? series : nameOf(m);
      const name =
        series && series.toLowerCase() !== label.toLowerCase() ? `${label} · ${series}` : label;
      const step = spec.steps?.findIndex((s) =>
        pane >= 0 ? s.subPanes?.includes(pane) : s.marks?.includes(index),
      );
      const key = pane >= 0 ? `pane-${pane}-${i}` : `mark-${index}-${i}`;
      return {
        m,
        index,
        samples,
        key,
        name: name + (m.axis === "right" ? " (R)" : ""),
        color,
        step: m.step ?? (step !== undefined && step >= 0 ? step + 1 : undefined),
        dash: overlayDash.get(m.type) ?? ["none", "6 3", "2 3", "8 3 2 3"][n % 4] ?? "none",
        order: i,
        count: groups.length,
      };
    });
  });
};
type Layer = ReturnType<typeof layersFor>[number];
const extent = ({ m, samples }: Layer) => {
  if (rule(m)) return m.range ? [...m.range] : [m.value ?? 0];
  if (m.type === "event") return [];
  const values = samples.flatMap((s) => {
    if (s.bar) return [s.bar.high, s.bar.low];
    if (s.stats) return [s.stats.min, s.stats.max, ...s.stats.outliers];
    if (m.type.startsWith("bullet")) return [s.value, s.d.target ?? 0, ...(s.d.ranges ?? [])];
    if (m.type === "fan")
      return [s.value, ...percentiles.flatMap(([a, b]) => [s.d[a] ?? s.value, s.d[b] ?? s.value])];
    if (m.type === "bollinger") return [s.lower!, s.upper!];
    if (m.type === "macd") return [s.value, s.signal ?? 0, s.histogram ?? 0];
    if (interval(m) || band(m) || m.type.startsWith("waterfall")) return [s.value, s.start ?? 0];
    return [s.value];
  });
  if (m.baseline !== undefined) values.push(m.baseline);
  return values;
};

const frameSupportedMarks = new Set<string>([
  "line",
  "sparkline",
  "bar",
  "dot",
  "scatter",
  "candlestick",
  "sma",
  "ema",
  "vwap",
  "waterfall",
  "variance",
  "ruleY",
  "ruleX",
  "bandY",
  "bandX",
  "rsi",
  "macd",
  "drawdown",
]);

export const financeIssue = (spec: PlotSpec) => {
  if (spec.facet?.fx || spec.facet?.fy)
    return "Facets are not supported with finance marks, sub-panes, or finance layouts.";
  if (spec.frames?.length) {
    if (spec.xScale === "log") return "Frame playback does not support logarithmic X scales.";
    if (spec.marks.some((m) => !frameSupportedMarks.has(m.type)) || spec.marks.every(rule))
      return "Frame playback is not supported for this mark type.";
    const frameRows = spec.frames.flatMap((f) => f.data);
    if (
      spec.marks.some((m) => m.type === "bar" || m.type === "variance" || m.type === "waterfall") &&
      spec.frames.some((f) => new Set(f.data.map((d) => d.series)).size > 1)
    )
      return "Frame playback for bar, variance, and waterfall marks supports a single series.";
    if (
      spec.marks.some((m) => m.type === "dot" || m.type === "scatter") &&
      frameRows.some((d) => d.size !== undefined)
    )
      return "Frame playback does not support size-encoded scatter or dot marks.";
  }
  for (const m of spec.marks) {
    const problem = requiredFields(m, spec.data);
    if (problem) return problem;
  }
  const flipped = spec.marks.some(horizontal);
  if (flipped && (timeAxis(spec) || spec.subPanes?.length || spec.yRight))
    return "Time scales, right axes and lower panes require vertical marks.";
  const pos = positions(spec);
  const toTimeX = (v: number) => (pos.timed ? (parseTimeValue(v) ?? v) : v);
  if (
    pos.timed &&
    spec.xDomain &&
    pos.keys.some((t) => t < toTimeX(spec.xDomain![0]) || t > toTimeX(spec.xDomain![1]))
  )
    return "X domain excludes dates.";
  if (
    !spec.yDomain &&
    !spec.xDomain &&
    !spec.yRight?.domain &&
    spec.yScale !== "log" &&
    spec.xScale !== "log" &&
    spec.yRight?.scale !== "log"
  )
    return undefined;
  for (const layer of layersFor(spec, pos, spec.marks)) {
    const { m } = layer;
    if (rule(m)) continue;
    const right = m.axis === "right";
    const bounds = flipped ? spec.xDomain : right ? spec.yRight?.domain : spec.yDomain;
    const scale = flipped ? spec.xScale : right ? spec.yRight?.scale : spec.yScale;
    const values = extent(layer);
    if (scale === "log" && (zeroBased(m) || values.some((n) => n <= 0)))
      return "Log scales require positive values and cannot start at zero.";
    if (bounds && values.some((n) => n < bounds[0] || n > bounds[1]))
      return "Value domain excludes data.";
    if (
      m.type === "histogram" &&
      layer.samples.some(
        (s) =>
          (spec.xScale === "log" && s.bin!.x0 <= 0) ||
          (spec.xDomain && (s.bin!.x0 < spec.xDomain[0] || s.bin!.x1 > spec.xDomain[1])),
      )
    )
      return "Invalid histogram domain.";
  }
  return undefined;
};

type Tick = { v: number; label: string };
interface Axis {
  low: number;
  high: number;
  ticks: Tick[];
  ratio: (n: number) => number;
  format: NumberFormatConfig | undefined;
}
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
const numberText = (n: number, format?: NumberFormatConfig) =>
  format ? formatFinanceValue(n, format) : tickText(n);
const tickLabels = (ticks: number[], format?: NumberFormatConfig) => {
  let labels = ticks.map((v) => numberText(v, format));
  // Preserve units on tight ranges even when the normal readout rounds two ticks together.
  if (format && new Set(labels).size < ticks.length) {
    for (let decimals = (format.decimals ?? 0) + 1; decimals <= 6; decimals++) {
      labels = ticks.map((v) => formatFinanceValue(v, { ...format, decimals }));
      if (new Set(labels).size === ticks.length) break;
    }
  }
  const exact = new Set(labels).size !== ticks.length;
  return ticks.map((v, i) => ({ v, label: exact ? tickText(v) : labels[i]! }));
};

const numericAxis = (
  values: number[],
  bounds: Bounds,
  log: boolean,
  zero: boolean,
  format?: NumberFormatConfig,
): Axis => {
  const valid = values.filter((v) => Number.isFinite(v) && (!log || v > 0));
  let low = bounds?.[0] ?? (valid.length ? minOf(valid) : log ? 1 : 0);
  let high = bounds?.[1] ?? (valid.length ? maxOf(valid) : log ? 10 : 1);
  if (zero && !log) {
    low = Math.min(0, low);
    high = Math.max(0, high);
  }
  if (low === high) {
    if (!zero) low -= Math.abs(low) * 0.05 || 1;
    high += Math.abs(high) * 0.05 || 1;
  }
  const nice = niceScale(low, high);
  if (!bounds && !log) {
    low = nice.min;
    high = nice.max;
  }
  const coord = log ? Math.log : Number;
  const ratio = (v: number) => (coord(v) - coord(low)) / (coord(high) - coord(low));
  const ticks = log
    ? [low, Number((Math.sqrt(low) * Math.sqrt(high)).toPrecision(6)), high]
    : [low, ...nice.ticks.filter((v) => ratio(v) > 0.15 && ratio(v) < 0.85), high];
  return { low, high, ratio, format, ticks: tickLabels(ticks, format) };
};

const compact = { kind: "compact" } as const;
const percent = { kind: "percent" } as const;
const valueAxis = (spec: PlotSpec, layers: Layer[], right = false, pane = false) => {
  const flipped = !pane && spec.marks.some(horizontal);
  const axis = right
    ? spec.yRight
    : flipped
      ? { domain: spec.xDomain, scale: spec.xScale, format: spec.xFormat ?? spec.format }
      : { domain: spec.yDomain, scale: spec.yScale, format: spec.format };
  const data = layers.filter((l) => !rule(l.m) && l.m.type !== "event");
  const single = data[0]?.m;
  const isPercent = single?.type.endsWith("100");
  const isRsi = single?.type === "rsi";
  const drawdown = single?.type === "drawdown";
  const format =
    isPercent || drawdown
      ? percent
      : single?.type === "volume"
        ? compact
        : single?.type === "histogram" || isRsi || pane
          ? undefined
          : spec.normalize === "percentChange"
            ? ({ kind: "percentChange" } as const)
            : spec.normalize === "base100"
              ? ({ kind: "number", decimals: 1 } as const)
              : (axis?.format ?? (!right && spec.compactTicks ? compact : undefined));
  const relevant = layers.filter((l) => !rule(l.m) || l.m.type.endsWith(flipped ? "X" : "Y"));
  const values = relevant.flatMap(extent);
  const bounds: Bounds =
    isPercent || isRsi
      ? [0, 100]
      : drawdown
        ? [Math.min(-0.01, minOf(values)), 0]
        : pane
          ? undefined
          : axis?.domain;
  const scale = numericAxis(
    values,
    bounds,
    !pane && axis?.scale === "log",
    data.some((l) => zeroBased(l.m)),
    format,
  );
  if (isRsi) scale.ticks = tickLabels([0, 30, 70, 100]);
  return scale;
};

const positionAxis = (spec: PlotSpec, layers: Layer[], pos: Positions, flipped: boolean): Axis => {
  const { keys, ordinal, timed, histogram } = pos;
  const toX = (v: number) => (timed ? (parseTimeValue(v) ?? v) : v);
  const references = layers.flatMap((l) =>
    rule(l.m) && l.m.type.endsWith("X") ? extent(l).map(toX) : [],
  );
  if (histogram) {
    const edges = layers.flatMap((l) =>
      l.samples.flatMap((s) => (s.bin ? [s.bin.x0, s.bin.x1] : [])),
    );
    return numericAxis(
      [...edges, ...references],
      spec.xDomain,
      spec.xScale === "log",
      false,
      spec.xFormat ?? spec.format,
    );
  }
  const categoryCount = Math.max(1, keys.length);
  if (ordinal)
    return {
      low: 0,
      high: keys.length - 1,
      ratio: (v) => (v + 0.5) / categoryCount,
      format: undefined,
      ticks: pos.categories.map((v, i) => ({ v: i, label: String(v) })),
    };
  const trading = spec.xScale === "tradingTime";
  const log = spec.xScale === "log";
  const all = [...keys, ...references];
  const low = spec.xDomain ? toX(spec.xDomain[0]) : minOf(all);
  const high = spec.xDomain ? toX(spec.xDomain[1]) : maxOf(all);
  const padded =
    !flipped &&
    (trading ||
      layers.some(
        ({ m }) =>
          isCandle(m) ||
          m.type === "volume" ||
          m.type === "macd" ||
          m.type.startsWith("bar") ||
          m.type === "stackedBar100" ||
          m.type.startsWith("variance") ||
          m.type.startsWith("bullet") ||
          m.type.startsWith("waterfall"),
      ) ||
      spec.subPanes?.some((p) => p.type === "macd" || p.type === "volume") ||
      layers.some((l) => l.m.showVolume));
  if (!timed && !padded)
    return numericAxis(
      all,
      spec.xDomain,
      log,
      false,
      spec.xFormat ?? (spec.compactTicks ? compact : undefined),
    );
  const slots = new Map(keys.map((k, i) => [k, i]));
  const coord = log ? Math.log : Number;
  const spacing = minOf(
    keys.slice(1).map((k, i) => coord(k) - coord(keys[i]!)),
    coord(high) - coord(low),
  );
  const pad = padded ? spacing / 2 : 0;
  const ratio = (v: number) => {
    if (trading) return ((slots.get(v) ?? keys.filter((k) => k < v).length) + 0.5) / categoryCount;
    return high > low ? (coord(v) - coord(low) + pad) / (coord(high) - coord(low) + 2 * pad) : 0.5;
  };
  const indices = selectTimeTickIndices(keys, 9);
  const ticks = indices.map((index, i) => {
    const v = keys[index]!;
    const previous = i ? keys[indices[i - 1]!] : undefined;
    const span = high - low;
    const label = timed ? formatTimeTick(v, span, previous) : numberText(v, spec.xFormat);
    return { v, label };
  });
  return { low, high, ticks, ratio, format: spec.xFormat };
};

const round = (v: number) => Math.round(v * 1000) / 1000;
const fg = "var(--foreground)",
  bg = "var(--background)",
  up = "var(--viz-up)",
  down = "var(--viz-down)";
const flat = "var(--viz-flat)",
  track = "var(--viz-track)",
  grid = "var(--viz-grid)",
  annotation = "var(--viz-annotation)";
const direction = (value: number) => (value < 0 ? down : value > 0 ? up : flat);
const rect = (x1: number, y1: number, x2: number, y2: number, fill: string, attrs = "") =>
  `<rect x="${round(Math.min(x1, x2))}" y="${round(Math.min(y1, y2))}" width="${round(Math.abs(x2 - x1))}" height="${round(Math.abs(y2 - y1))}" fill="${fill}"${attrs}/>`;
const line = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  stroke: string,
  width = 1,
  attrs = "",
) =>
  `<line x1="${round(x1)}" y1="${round(y1)}" x2="${round(x2)}" y2="${round(y2)}" stroke="${stroke}" stroke-width="${width}"${attrs}/>`;
const dot = (x: number, y: number, r: number, fill: string, attrs = "") =>
  `<circle cx="${round(x)}" cy="${round(y)}" r="${r}" fill="${fill}"${attrs}/>`;
const label = (x: number, y: number, content: string, anchor = "middle", attrs = "", color = fg) =>
  `<text x="${round(x)}" y="${round(y)}" text-anchor="${anchor}" dominant-baseline="middle" fill="${color}"${attrs}>${escape(content)}</text>`;
const measure = (s: string, font: number) => Math.ceil((textWidth(s) * font) / 12);
const widest = (values: string[], font: number) =>
  maxOf(
    values.map((v) => measure(v, font)),
    0,
  );
const axisLine = "var(--viz-axis)";
const axisLabel = "var(--viz-label)";
const tick = (x: number, y: number, content: string, anchor = "middle") =>
  label(x, y, content, anchor, ' data-viz-tick="" style="font-size:inherit"', axisLabel);
const title = (x: number, y: number, content: string, anchor = "start") =>
  content
    ? label(
        x,
        y,
        content,
        anchor,
        ' data-viz-axis-label="" style="font-size:inherit" font-weight="600"',
        axisLabel,
      )
    : "";

const labelFor = (s: Sample, m: PlotMark, spec: PlotSpec, format?: NumberFormatConfig) => {
  const { d } = s;
  if (d.valueLabel !== undefined) return d.valueLabel;
  if (
    m.type.startsWith("variance") ||
    (m.type.startsWith("waterfall") && (d.role ?? "delta") === "delta")
  )
    return formatFinanceDelta(d.y, format);
  const value = formatFinanceValue(s.value, format);
  if (m.type.startsWith("bullet"))
    return `${value} (${formatFinanceDelta(d.y - (d.target ?? 0), format)})`;
  if (spec.directLabels === "label") return d.label;
  if (spec.directLabels === "both" || m.type === "slope") return `${d.label} (${value})`;
  return value;
};

const paneList = (spec: PlotSpec, pos: Positions, broadcast: boolean) => {
  const panes = [...(spec.subPanes ?? [])];
  if (spec.marks.some((m) => m.showVolume) && !panes.some((p) => p.type === "volume"))
    panes.push({ type: "volume" });
  return panes.map((m, i) => {
    const layers = layersFor(spec, pos, [m], i);
    return {
      m,
      layers,
      axis: valueAxis(spec, layers, false, true),
      height: m.height ?? (broadcast ? clamp(Math.floor(225 / panes.length), 60, 88) : 100),
    };
  });
};

const eventLabels = (
  layers: Layer[],
  x: (n: number) => number,
  left: number,
  right: number,
  font: number,
) => {
  const badges = new Map<Sample, { x: number; row: number; width: number; text: string }>();
  const ends: number[] = [];
  const events = layers
    .flatMap((l) => (l.m.type === "event" ? l.samples : []))
    .sort((a, b) => a.x - b.x);
  for (const s of events) {
    const text = s.d.badge ?? s.d.label;
    const width = measure(text, font) + 16;
    const center = clamp(x(s.x), left + width / 2, right - width / 2);
    const slot = ends.findIndex((end) => end + 4 <= center - width / 2);
    const row = slot < 0 ? ends.length : slot;
    ends[row] = center + width / 2;
    badges.set(s, { x: center, row, width, text });
  }
  return { badges, height: ends.length * (font + 12) };
};

const layout = (spec: PlotSpec, pos: Positions, layers: Layer[]) => {
  const flipped = spec.marks.some(horizontal);
  const spark = spec.marks.some((m) => m.type === "sparkline");
  const matrix = spec.marks.some((m) => m.type === "heatmap");
  const tree = spec.marks.some((m) => m.type === "treemap");
  const broadcast = spec.presentation === "slide" || spec.presentation === "stream";
  const font = broadcast ? 15 : 12;
  const stroke = broadcast ? 2.75 : 2.1;
  const primary = valueAxis(
    spec,
    layers.filter((l) => l.m.axis !== "right"),
  );
  const secondary =
    spec.yRight || layers.some((l) => l.m.axis === "right")
      ? valueAxis(
          spec,
          layers.filter((l) => l.m.axis === "right"),
          true,
        )
      : undefined;
  const position = positionAxis(spec, layers, pos, flipped);
  const panes = paneList(spec, pos, broadcast);
  const rowNames = [...new Set(spec.data.map((d) => d.row ?? d.label))];
  const yTitle = [spec.yLabel, spec.yUnit ?? (flipped ? undefined : spec.unit)]
    .filter(Boolean)
    .join(" · ");
  const rTitle = [spec.yRight?.label, spec.yRight?.unit].filter(Boolean).join(" · ");
  const xTitle = [spec.xLabel, spec.xUnit ?? (flipped ? spec.unit : undefined)]
    .filter(Boolean)
    .join(" · ");
  const span = (axis: Axis) =>
    widest(
      axis.ticks.map((t) => t.label),
      font,
    );
  const yTicks = flipped
    ? span(position)
    : matrix
      ? widest(rowNames, font)
      : tree || spark
        ? 0
        : span(primary);
  const left = Math.max(yTicks, ...panes.map((p) => span(p.axis))) + 16;
  const captions = layers.flatMap((l) => {
    if (l.m.type === "event") return l.samples.map((s) => s.d.badge ?? s.d.label);
    if (
      l.m.type.startsWith("bullet") ||
      l.m.type.startsWith("waterfall") ||
      l.m.type.startsWith("variance")
    )
      return l.samples.map((s) => labelFor(s, l.m, spec, primary.format));
    if (rule(l.m) && l.m.label) return [l.m.label];
    return [];
  });
  const directWidth = widest(captions, font) + 20;
  const bulletLabels = spec.directLabels !== false && layers.some((l) => l.m.type === "bulletX");
  const marginRight = (secondary ? span(secondary) + 18 : 16) + (bulletLabels ? directWidth : 0);
  const cellWidth = matrix
    ? Math.max(
        span(position),
        widest(
          spec.data.map((d) => formatFinanceValue(d.y, spec.format)),
          font,
        ),
      ) + 16
    : 0;
  const columns =
    cellWidth ||
    (!flipped && captions.length && !layers.some((l) => rule(l.m) || l.m.type === "event")
      ? directWidth
      : 0);
  const minimum = Math.max(
    160,
    columns * pos.keys.length,
    span(flipped ? primary : position) + 12,
    measure(yTitle + rTitle, font) + 30,
    measure(xTitle, font) + 12,
    directWidth,
    ...panes.map((p) => measure(nameOf(p.m), font)),
  );
  const requestedWidth = Math.ceil(
    Math.max(spec.width ?? (broadcast ? 960 : spark ? 380 : 720), minimum + left + marginRight),
  );
  const placeEvents = (edge: number) =>
    eventLabels(layers, (v) => left + position.ratio(v) * (edge - left), left, edge, font);
  const packed = placeEvents(requestedWidth - marginRight);
  const header = yTitle || rTitle || spark || tree ? font + 14 : 0;
  const top =
    14 +
    (matrix ? font + 6 : 0) +
    header +
    packed.height +
    (captions.length && !flipped && !packed.height ? font + 5 : 0);
  const bottomSpace =
    ((spark || tree || matrix) && !panes.length ? 12 : font + 20) +
    (xTitle ? font + 8 : 0) +
    (captions.length && !flipped ? font + 5 : 0);
  const paneHeight = panes.reduce((n, p) => n + p.height + font + 22, 0);
  const ratio =
    spec.aspectRatio === "4:3"
      ? 4 / 3
      : spec.aspectRatio === "16:10"
        ? 1.6
        : broadcast || spec.aspectRatio === "16:9"
          ? 16 / 9
          : 0;
  const minPlot = flipped
    ? Math.max(120, pos.keys.length * (font + 22))
    : matrix
      ? Math.max(60, rowNames.length * (font + 22))
      : spark
        ? 64
        : 120;
  const minHeight = minPlot + top + bottomSpace + paneHeight;
  const width =
    ratio && !spec.height ? Math.max(requestedWidth, Math.ceil(minHeight * ratio)) : requestedWidth;
  const right = width - marginRight;
  const mapX = (v: number) => left + position.ratio(v) * (right - left);
  const events = width === requestedWidth ? packed : placeEvents(right);
  const matrixCap = matrix ? rowNames.length * (font + 44) + top + bottomSpace : Infinity;
  const height = Math.ceil(
    Math.max(
      spec.height ??
        (ratio ? Math.min(width / ratio, matrixCap) : spark ? 140 : matrix ? 0 : 360 + paneHeight),
      minHeight,
    ),
  );
  const bottom = height - bottomSpace - paneHeight;
  const positionAt = flipped ? (v: number) => top + position.ratio(v) * (bottom - top) : mapX;
  const gaps = pos.keys.slice(1).map((v, i) => Math.abs(positionAt(v) - positionAt(pos.keys[i]!)));
  const slot = minOf(gaps, flipped ? bottom - top : right - left);
  return {
    font,
    stroke,
    primary,
    secondary,
    position,
    panes,
    left,
    right,
    top,
    bottom,
    height,
    width,
    slot,
    yTitle,
    rTitle,
    xTitle,
    flipped,
    positionAt,
    spark,
    tree,
    matrix,
    events,
    rowNames,
    broadcast,
  };
};
type Layout = ReturnType<typeof layout>;

type Motion = ReturnType<typeof chartAnimation>;
type Frame = { top: number; bottom: number; axis: Axis };
const mapValue = (box: Layout, frame: Frame, n: number) => {
  const ratio = frame.axis.ratio(n);
  return box.flipped
    ? box.left + ratio * (box.right - box.left)
    : frame.bottom - ratio * (frame.bottom - frame.top);
};
const axisMarkup = (b: Layout, frame: Frame, rightSide = false) => {
  const { left, right, font, flipped } = b;
  const { top, bottom, axis } = frame;
  const parts: string[] = [];
  const edge = rightSide ? right : left;
  const yAxis = flipped ? b.position : axis;
  const y = flipped ? b.positionAt : (v: number) => mapValue(b, frame, v);
  let previous = Infinity;
  for (const t of yAxis.ticks) {
    const pos = y(t.v);
    if (Math.abs(previous - pos) < font + 4) continue;
    if (!flipped && !rightSide)
      parts.push(line(left, pos, right, pos, grid, 1, ' data-viz-grid=""'));
    parts.push(tick(edge + (rightSide ? 9 : -9), pos, t.label, rightSide ? "start" : "end"));
    previous = pos;
  }
  parts.push(line(edge, top, edge, bottom, axisLine, 1, ' data-viz-axis=""'));
  if (flipped)
    for (const t of axis.ticks) {
      const pos = mapValue(b, frame, t.v);
      parts.push(line(pos, top, pos, bottom, grid, 1, ' data-viz-grid=""'));
    }
  if (!rightSide && axis.low <= 0 && axis.high >= 0) {
    const at = mapValue(b, frame, 0);
    parts.push(
      flipped
        ? line(at, top, at, bottom, axisLine, 1.25)
        : line(left, at, right, at, axisLine, 1.25),
    );
  }
  return `<g data-pb-axis="${rightSide ? "right" : "left"}">${parts.join("")}</g>`;
};
const horizontalAxis = (b: Layout, bottom: number) => {
  const { left, right, font, flipped, primary, position } = b;
  const frame = { ...b, axis: primary };
  const axis = flipped ? primary : position;
  const labels: string[] = [];
  let end = left - 10;
  for (const t of axis.ticks) {
    const x = flipped ? mapValue(b, frame, t.v) : b.positionAt(t.v);
    const half = measure(t.label, font) * 0.43;
    const center = clamp(x, left + half, right - half);
    if (center - half < end + 4) continue;
    labels.push(tick(center, bottom + font + 6, t.label));
    end = center + half;
  }
  return `<g data-pb-axis="x">${line(left, bottom, right, bottom, axisLine, 1, ' data-viz-axis=""')}${labels.join("")}</g>`;
};

type LabelBox = { x: number; y: number; half: number };
const stepAttr = (step: number | undefined) =>
  step === undefined ? "" : ` data-pb-step="${step}"`;

/** A step's datumCount describes a prefix of the source data, before sorting or filtering. */
const revealSteps = (spec: PlotSpec) => {
  const steps = spec.steps;
  const result = new Map<PlotDatum, number>();
  if (!steps?.some((s) => s.datumCount !== undefined)) return result;
  let cursor = 0;
  for (const [i, step] of steps.entries()) {
    const count = i === steps.length - 1 ? spec.data.length : (step.datumCount ?? cursor);
    while (cursor < Math.min(count, spec.data.length)) result.set(spec.data[cursor++]!, i + 1);
  }
  return result;
};
interface Scene {
  spec: PlotSpec;
  id: string;
  b: Layout;
  anim: Motion["svg"];
  defs: string[];
  points: Map<PlotDatum, { x: number; y: number; key: string }>;
  interactive: boolean;
  steps: Map<PlotDatum, number>;
  labels: LabelBox[];
}
const shapeContext = (scene: Scene, layer: Layer, frame: Frame) => {
  const { b, anim, points, spec } = scene;
  const { m, samples, key } = layer;
  const { top, bottom, axis } = frame;
  const { left, right, flipped } = b;
  const grouped =
    m.type === "bar" ||
    m.type === "barX" ||
    m.type.startsWith("bullet") ||
    m.type.startsWith("variance");
  const span = (b.slot * 0.76) / (grouped ? layer.count : 1);
  const w = Math.max(0.2, Math.min(span * 0.88, flipped ? 32 : 72));
  const position = (s: Sample) =>
    b.positionAt(s.x) + (grouped ? (layer.order - (layer.count - 1) / 2) * span : 0);
  const value = (n: number) => mapValue(b, frame, n);
  const x = (s: Sample) => (flipped ? value(s.value) : position(s));
  const y = (s: Sample) => (flipped ? position(s) : value(s.value));
  const record = (s: Sample, cx: number, cy: number) => {
    if (!scene.interactive) return;
    for (const d of s.members ?? [s.d]) {
      if (!points.has(d)) points.set(d, { x: cx, y: cy, key });
    }
  };
  const datumAttrs = (s: Sample) =>
    scene.interactive ? ` data-viz-id="${escape(s.d.id)}"${stepAttr(scene.steps.get(s.d))}` : "";
  if (!b.matrix && !b.tree)
    for (const s of samples) record(s, x(s), m.type === "event" ? top : y(s));
  const rise = (i: number, negative: boolean) => anim(flipped ? "rise-x" : "rise-y", i, negative);
  const block = (pos: number, from: number, to: number, half: number, fill: string, attrs = "") =>
    flipped
      ? rect(value(from), pos - half, value(to), pos + half, fill, attrs)
      : rect(pos - half, value(from), pos + half, value(to), fill, attrs);
  return {
    ...scene,
    ...layer,
    top,
    bottom,
    axis,
    left,
    right,
    flipped,
    w,
    position,
    value,
    x,
    y,
    record,
    datumAttrs,
    rise,
    block,
    format: axis.format,
    spec,
  };
};
type Context = ReturnType<typeof shapeContext>;

/** Text never leaves its pane. When a label cannot fit, its exact value stays in the table. */
const direct = (c: Context, x: number, y: number, text: string, i: number, callout = false) => {
  const { b, labels, top, bottom, left, right, anim } = c;
  const half = measure(text, b.font) / 2 + 3;
  if (half * 2 > right - left) return "";
  const cx = clamp(x, left + half, right - half);
  const cy = clamp(y, top + b.font / 2 + 1, bottom - b.font / 2 - 1);
  if (labels.some((l) => Math.abs(cx - l.x) < l.half + half && Math.abs(cy - l.y) < b.font + 5))
    return "";
  labels.push({ x: cx, y: cy, half });
  return label(
    cx,
    cy,
    text,
    "middle",
    ` data-viz-${callout ? "annotation" : "value"}="" font-weight="600" paint-order="stroke" stroke="${bg}" stroke-width="3"${callout ? "" : stepAttr(c.steps.get(c.samples[i]!.d))}${anim("label", i)}`,
  );
};
const directValues = (c: Context) => {
  const { m, samples, spec, b, flipped, x, y, format } = c;
  const financial = ["waterfall", "bullet", "variance"].some((type) => m.type.startsWith(type));
  const legacy = !financeTypes.has(m.type) && !rule(m);
  if (
    (!legacy && !financial) ||
    spec.directLabels === false ||
    (!financial && !spec.directLabels && samples.length > 12)
  )
    return "";
  return samples
    .map((s, i) => {
      if (m.type === "slope" && i && i !== samples.length - 1) return "";
      const text = labelFor(s, m, spec, format);
      if (m.type === "bulletX")
        return label(
          b.right + 10,
          y(s),
          text,
          "start",
          ' data-viz-value="" font-weight="600"' + c.datumAttrs(s) + c.anim("label", i),
        );
      if (m.type === "bullet")
        return label(
          x(s),
          c.top - b.font - 2,
          text,
          "middle",
          ' data-viz-value="" font-weight="600"' + c.datumAttrs(s) + c.anim("label", i),
        );
      const dir = s.value < (s.start ?? 0) ? -1 : 1;
      return direct(
        c,
        x(s) + (flipped ? dir * (measure(text, b.font) / 2 + 8) : 0),
        y(s) - (flipped ? 0 : dir * (b.font + 2)),
        text,
        i,
      );
    })
    .join("");
};

// Adjacent pieces share their boundary vertex so revealing a new step never leaves a gap.
const sections = (c: Context, draw: (samples: Sample[]) => string) => {
  if (!c.steps.size) return draw(c.samples);
  const parts: string[] = [];
  let start = 0;
  for (const [i, s] of c.samples.entries()) {
    const step = c.steps.get(s.d);
    const next = c.samples[i + 1];
    if (next && c.steps.get(next.d) === step) continue;
    parts.push(`<g${stepAttr(step)}>${draw(c.samples.slice(Math.max(0, start - 1), i + 1))}</g>`);
    start = i + 1;
  }
  return parts.join("");
};
const curve = (
  c: Context,
  read: (s: Sample) => number | null | undefined,
  color = c.color,
  dash = c.dash,
  width = c.b.stroke,
) =>
  sections(c, (samples) => {
    const { anim, m, x, value } = c;
    const parts: string[] = [];
    for (const s of samples) {
      const v = read(s);
      if (typeof v !== "number") continue;
      const cx = round(x(s)),
        cy = round(value(v));
      if (!parts.length) parts.push(`M${cx},${cy}`);
      else if (m.type === "step")
        parts.push(m.curve === "step-before" ? `V${cy}H${cx}` : `H${cx}V${cy}`);
      else parts.push(`L${cx},${cy}`);
    }
    if (!parts.length) return "";
    if (parts.length === 1) parts.push("h0.01");
    return `<path d="${parts.join("")}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round" stroke-dasharray="${dash}"${anim(dash === "none" ? "draw" : "reveal")}/>`;
  });

const envelope = (
  c: Context,
  lo: (s: Sample) => number | undefined,
  hi: (s: Sample) => number | undefined,
  opacity: number,
  color = c.color,
  stroke = "none",
) =>
  sections(c, (samples) => {
    const upper: string[] = [],
      lower: string[] = [];
    for (const s of samples) {
      const a = lo(s),
        b = hi(s);
      if (a === undefined || b === undefined) continue;
      const x = round(c.x(s));
      upper.push(`${x},${round(c.value(b))}`);
      lower.push(`${x},${round(c.value(a))}`);
    }
    return upper.length
      ? `<path d="M${upper.join("L")}L${lower.reverse().join("L")}Z" fill="${color}" fill-opacity="${opacity.toFixed(2)}" stroke="${stroke}" stroke-width="1"${c.anim("reveal")}/>`
      : "";
  });
const end = (s: Sample) => s.value;
const curves = (c: Context) => {
  const { m, b, color, anim, samples, x, y, value, left, right, format } = c;
  const { type } = m;
  if (type === "bollinger")
    return (
      envelope(
        c,
        (s) => s.lower,
        (s) => s.upper,
        0.14,
      ) +
      curve(c, (s) => s.upper, color, c.dash, 1.5) +
      curve(c, end) +
      curve(c, (s) => s.lower, color, c.dash, 1.5)
    );
  if (type === "fan")
    return (
      percentiles
        .map(([a, z, opacity]) =>
          envelope(
            c,
            (s) => s.d[a],
            (s) => s.d[z],
            opacity,
          ),
        )
        .join("") + curve(c, end, color, "none", b.stroke + 0.6)
    );
  if (band(m))
    return (
      envelope(c, (s) => s.start, end, 0.2) +
      (m.annotate === false
        ? ""
        : curve(c, (s) => s.d.p50 ?? ((s.start ?? s.value) + s.value) / 2, color, "6 3"))
    );
  if (type.startsWith("stackedArea")) return envelope(c, (s) => s.start, end, 0.86, color, bg);
  if (type === "area") return envelope(c, () => 0, end, 0.32) + curve(c, end);
  if (type === "sparkline") {
    const first = samples[0],
      last = samples.at(-1);
    if (!first || !last) return "";
    const values = samples.map(end);
    const text = `${formatFinanceValue(last.value, format)}   ${formatFinanceDelta(last.value - first.value, format)}`;
    const indices = new Set([
      values.indexOf(minOf(values)),
      values.indexOf(maxOf(values)),
      samples.length - 1,
    ]);
    const marks = [...indices]
      .map((i) =>
        dot(
          x(samples[i]!),
          y(samples[i]!),
          i === samples.length - 1 ? 4 : 2.75,
          color,
          anim("fade", i),
        ),
      )
      .join("");
    const baseline =
      m.baseline === undefined
        ? ""
        : line(
            left,
            value(m.baseline),
            right,
            value(m.baseline),
            axisLine,
            1,
            ' stroke-dasharray="4 3"',
          );
    return (
      label(left, 15, text, "start", ' data-viz-tick="" font-weight="600"' + anim("label")) +
      envelope(c, () => c.axis.low, end, 0.12) +
      baseline +
      curve(c, end) +
      marks
    );
  }
  if (type === "rsi")
    return (
      rect(left, value(70), right, value(30), track, ' fill-opacity="0.6"') +
      [30, 70]
        .map((n) => line(left, value(n), right, value(n), axisLine, 1, ' stroke-dasharray="4 3"'))
        .join("") +
      curve(c, end)
    );
  if (type === "macd")
    return (
      samples
        .map((s, i) =>
          typeof s.histogram === "number"
            ? c.block(
                x(s),
                0,
                s.histogram,
                c.w / 2,
                direction(s.histogram),
                c.datumAttrs(s) + c.rise(i, s.histogram < 0),
              )
            : "",
        )
        .join("") +
      line(left, value(0), right, value(0), axisLine) +
      curve(c, end) +
      curve(c, (s) => s.signal, palette(1), "6 3")
    );
  if (type === "drawdown")
    return envelope(c, end, () => 0, 1, "var(--viz-down-soft)") + curve(c, end, down);
  if (overlayDash.has(type)) return curve(c, end);
  const dots =
    samples.length > 32 && m.radius === undefined
      ? ""
      : samples
          .map((s, i) => dot(x(s), y(s), m.radius ?? 3, color, c.datumAttrs(s) + anim("fade", i)))
          .join("");
  return curve(c, end) + dots;
};

const candles = (c: Context) =>
  c.samples
    .map((s, i) => {
      const { open, high, low, close } = s.bar!;
      const x = c.x(s),
        y = c.value;
      const half = Math.min(16, c.w / 2);
      const color = direction(close - open);
      const stem = line(x, y(high), x, y(low), color, 1.35);
      const ticks =
        line(x - half, y(open), x, y(open), color, 1.8) +
        line(x, y(close), x + half, y(close), color, 1.8);
      const top = Math.min(y(open), y(close));
      const body = rect(
        x - half,
        top,
        x + half,
        Math.max(top + 1.5, y(open), y(close)),
        close > open ? "var(--viz-up-soft)" : color,
        ` stroke="${color}" stroke-width="1.5"`,
      );
      return `<g${c.datumAttrs(s)}${c.rise(i, close < open)}>${stem}${c.m.type === "ohlc" ? ticks : body}</g>`;
    })
    .join("");

const patternFor = (c: Context, negative: boolean) => {
  const style = negative ? "lattice" : c.m.dither;
  if (!style) return "";
  const id = `${c.id}-${c.key}-${style}`;
  c.defs.push(svgDitherPattern({ id, style, ink: bg, density: c.m.ditherDensity ?? 0.28 }));
  return `url(#${id})`;
};
const barMarks = (c: Context) => {
  const { m, flipped, position, value, block, w, rise, samples } = c;
  const waterfall = m.type.startsWith("waterfall");
  const signed = waterfall || m.type.startsWith("variance");
  const pattern = patternFor(c, signed);
  const half = w / 2;
  const links: string[] = [];
  const bars = samples
    .map((s, i) => {
      const pos = position(s);
      const previous = samples[i - 1];
      if (waterfall && previous) {
        const a = position(previous) + half,
          z = pos - half;
        const level = value(previous.value);
        const dashed = ' stroke-dasharray="3 3"' + stepAttr(c.steps.get(s.d));
        links.push(
          flipped
            ? line(level, a, level, z, axisLine, 1, dashed)
            : line(a, level, z, level, axisLine, 1, dashed),
        );
      }
      const role = s.d.role ?? "delta";
      const anchor = waterfall && role !== "delta";
      const color = anchor
        ? role === "total"
          ? "var(--primary)"
          : fg
        : signed
          ? direction(s.d.y)
          : m.type === "volume" && s.d.close !== undefined && s.d.open !== undefined
            ? s.d.close >= s.d.open
              ? up
              : down
            : c.color;
      const attrs = stacking(m) ? ` stroke="${bg}" stroke-width="1"` : "";
      const bar = block(pos, s.start ?? 0, s.value, half, color, attrs);
      const texture =
        pattern && (!signed || (!anchor && s.d.y < 0))
          ? block(
              pos,
              s.start ?? 0,
              s.value,
              half,
              pattern,
              ` data-dither="${signed ? "lattice" : m.dither}" fill-opacity="0.55"`,
            )
          : "";
      return `<g${c.datumAttrs(s)}${rise(i, s.value < (s.start ?? 0))}>${bar}${texture}</g>`;
    })
    .join("");
  return links.join("") + bars;
};

const bullets = (c: Context) =>
  c.samples
    .map((s, i) => {
      const { position, value, block, w, flipped } = c;
      const pos = position(s),
        target = value(s.d.target ?? 0);
      const ranges = [...(s.d.ranges ?? [])].sort((a, b) => Math.abs(b) - Math.abs(a));
      const bands = ranges
        .map((v, j) =>
          block(
            pos,
            0,
            v,
            w / 2,
            j % 2 ? grid : track,
            ` fill-opacity="${0.48 + (0.5 * (j + 1)) / ranges.length}"`,
          ),
        )
        .join("");
      const actual = block(pos, 0, s.value, w * 0.22, c.color, c.rise(i, s.value < 0));
      const marker = flipped
        ? line(target, pos - w * 0.45, target, pos + w * 0.45, fg, 2.5)
        : line(pos - w * 0.45, target, pos + w * 0.45, target, fg, 2.5);
      return `<g${c.datumAttrs(s)}>${bands}${actual}${marker}</g>`;
    })
    .join("");

const histogramBars = (c: Context) =>
  c.samples
    .map((s, i) => {
      const { x0, x1 } = s.bin!;
      const a = x0 === x1 ? c.x(s) - c.w / 2 : c.b.positionAt(x0);
      const z = x0 === x1 ? c.x(s) + c.w / 2 : c.b.positionAt(x1);
      const pad = Math.min(0.75, (z - a) / 6);
      return rect(a + pad, c.value(0), z - pad, c.y(s), c.color, c.rise(i, false));
    })
    .join("");

const boxes = (c: Context) =>
  c.samples
    .map((s, i) => {
      const { min, q1, median, q3, max, outliers } = s.stats!;
      const { value: y, color, anim } = c;
      const x = c.x(s),
        half = Math.min(34, c.w / 2);
      const whiskers =
        line(x, y(min), x, y(q1), color, 1.5) +
        line(x, y(q3), x, y(max), color, 1.5) +
        [min, max].map((n) => line(x - half / 2, y(n), x + half / 2, y(n), color, 1.5)).join("");
      const box = rect(
        x - half,
        y(q3),
        x + half,
        y(q1),
        "var(--viz-up-soft)",
        ` fill-opacity="0.22" stroke="${color}" stroke-width="1.5"`,
      );
      const mid = line(x - half, y(median), x + half, y(median), fg, 2.75);
      const points = outliers
        .map((v) => dot(x, y(v), 3.25, bg, ` stroke="${color}" stroke-width="1.5"`))
        .join("");
      return `<g${c.datumAttrs(s)}${anim("fade", i)}>${whiskers}${box}${mid}${points}</g>`;
    })
    .join("");

const badges = (c: Context) => {
  const stems: string[] = [];
  const pills = c.samples
    .map((s, i) => {
      const badge = c.b.events.badges.get(s)!;
      const x = c.x(s),
        half = badge.width / 2,
        h = c.b.font + 8;
      const y = c.top - 6 - h / 2 - badge.row * (h + 4);
      stems.push(
        line(
          x,
          y + h / 2,
          x,
          c.bottom,
          annotation,
          1,
          ' stroke-dasharray="2 2"' + stepAttr(c.steps.get(s.d)),
        ),
      );
      const pill = rect(
        badge.x - half,
        y - h / 2,
        badge.x + half,
        y + h / 2,
        bg,
        ` rx="${h / 2}" stroke="${annotation}"`,
      );
      return `<g${c.datumAttrs(s)}${c.anim("fade", i)}>${pill}${label(badge.x, y, badge.text, "middle", "", annotation)}</g>`;
    })
    .join("");
  return stems.join("") + pills;
};

const reference = (c: Context) => {
  const { m, top, bottom, left, right, color, b } = c;
  const vertical = m.type.endsWith("X");
  const coord = vertical && !c.flipped ? b.positionAt : c.value;
  const toCoord = (v: number) =>
    vertical && !c.flipped && timeAxis(c.spec) ? (parseTimeValue(v) ?? v) : v;
  const [lo, hi] = m.range ?? [m.value ?? 0, m.value ?? 0];
  const a = coord(toCoord(lo)),
    z = coord(toCoord(hi));
  const pattern = patternFor(c, false);
  const attrs = ' stroke-dasharray="4 3"' + c.anim("reveal");
  const area = ` fill-opacity="${pattern ? 0.45 : 0.14}"${c.anim("reveal")}`;
  const shape = m.type.startsWith("band")
    ? vertical
      ? rect(a, top, z, bottom, pattern || color, area)
      : rect(left, a, right, z, pattern || color, area)
    : vertical
      ? line(a, top, a, bottom, color, 1.5, attrs)
      : line(left, a, right, a, color, 1.5, attrs);
  if (!m.label || m.annotate === false) return shape;
  const center = (a + z) / 2;
  const textX = vertical ? center : right - measure(m.label, b.font) / 2 - 7;
  const textY = vertical ? top + b.font : center;
  const callout =
    direct(c, textX, textY, m.label, 0, true) ||
    direct(c, textX, textY + b.font + 7, m.label, 0, true);
  return shape + callout;
};

const samplesAsDots = (c: Context) => {
  const { m, value, color, samples } = c;
  const weights = samples.flatMap((s) => (s.d.size === undefined ? [] : [Math.sqrt(s.d.size)]));
  const min = minOf(weights),
    max = maxOf(weights);
  return samples
    .map((s, i) => {
      const cx = c.x(s),
        cy = c.y(s);
      const radius =
        s.d.size === undefined
          ? (m.radius ?? 4)
          : min === max
            ? 9
            : 4 + (10 * (Math.sqrt(s.d.size) - min)) / (max - min);
      const start = value(s.start ?? 0);
      const range = m.type.startsWith("range");
      const stem =
        interval(m) || m.type.startsWith("lollipop")
          ? c.flipped
            ? line(start, cy, cx, cy, color, range ? 7 : 2, c.rise(i, cx < start))
            : line(cx, start, cx, cy, color, range ? 7 : 2, c.rise(i, cy > start))
          : "";
      if (range) return `<g${c.datumAttrs(s)}>${stem}</g>`;
      const hollow = m.type.startsWith("dumbbell")
        ? dot(
            c.flipped ? start : cx,
            c.flipped ? cy : start,
            radius,
            bg,
            ` stroke="${color}" stroke-width="2"${c.anim("fade", i)}`,
          )
        : "";
      return `<g${c.datumAttrs(s)}>${stem}${hollow}${dot(cx, cy, radius, color, c.anim("fade", i))}</g>`;
    })
    .join("");
};

const tone = (value: number, extent: number) => {
  if (!value) return { fill: track, ink: fg };
  const deep = Math.abs(value) >= extent * 0.55;
  return {
    fill: deep ? direction(value) : value > 0 ? "var(--viz-up-soft)" : "var(--viz-down-soft)",
    // The token solver checks the directional ink against its own tint in every theme.
    ink: deep ? bg : direction(value),
  };
};

const heatmap = (c: Context) => {
  const { b, samples, top, bottom, left } = c;
  const row = new Map(b.rowNames.map((name, i) => [name, i]));
  const h = (bottom - top) / Math.max(row.size, 1);
  const values = samples.map(end);
  const min = minOf(values),
    max = maxOf(values);
  const extent = Math.max(Math.abs(min), Math.abs(max));
  const sequential = c.m.scale === "sequential";
  const columns = b.position.ticks
    .map((t) => tick(b.positionAt(t.v), top - b.font, t.label))
    .join("");
  const headers = b.rowNames
    .map((name, i) => tick(left - 8, top + (i + 0.5) * h, name, "end"))
    .join("");
  const cells = samples
    .map((s, i) => {
      const x = c.x(s),
        y = top + ((row.get(s.d.row ?? s.d.label) ?? 0) + 0.5) * h;
      const level = max === min ? 3 : Math.round(((s.value - min) / (max - min)) * 4) + 1;
      const { fill, ink } = sequential
        ? { fill: `var(--seq-${level})`, ink: `var(--seq-ink-${level})` }
        : tone(s.value, extent);
      c.record(s, x, y);
      const shape = rect(
        x - b.slot / 2 + 1,
        y - h / 2 + 1,
        x + b.slot / 2 - 1,
        y + h / 2 - 1,
        fill,
        ' rx="2"',
      );
      const text = label(
        x,
        y,
        formatFinanceValue(s.value, c.spec.format),
        "middle",
        ' font-weight="600"',
        ink,
      );
      return `<g${c.datumAttrs(s)}${c.anim("fade", i)}>${shape}${text}</g>`;
    })
    .join("");
  return columns + headers + cells;
};

const treemap = (c: Context) => {
  const { samples, b, left, right, top, bottom, anim } = c;
  const weight = (s: Sample) => s.d.size ?? Math.abs(s.value);
  const groups = [...groupBy(samples, (s) => s.d.group ?? "")].map(([group, rows]) => ({
    datum: rows,
    group,
    value: rows.reduce((total, s) => total + weight(s), 0),
  }));
  const max = maxOf(samples.map((s) => Math.abs(s.d.change ?? s.value)));
  const textFormat = c.spec.format ?? percent;
  let index = 0;
  const tiles = squarifyTreemap(groups, left, top, right - left, bottom - top)
    .map((group) => {
      const { width, height, x, y } = group;
      const header =
        group.group && measure(group.group, b.font) + 10 < width && height > b.font * 3
          ? b.font + 10
          : 0;
      const heading = header ? title(x + 5, y + header / 2, group.group ?? "") : "";
      const items = group.datum.map((datum) => ({ datum, value: weight(datum) }));
      return (
        heading +
        squarifyTreemap(items, x, y + header, width, height - header)
          .map((tile) => {
            const { datum: s, width: w, height: h } = tile;
            const cx = tile.x + w / 2,
              cy = tile.y + h / 2;
            const change = s.d.change ?? s.value;
            const text = formatFinanceDelta(change, textFormat);
            const { fill, ink } = tone(change, max);
            c.record(s, cx, cy);
            const pad = Math.min(1.5, w / 4, h / 4);
            const shape = rect(
              tile.x + pad,
              tile.y + pad,
              tile.x + w - pad,
              tile.y + h - pad,
              fill,
              ` stroke="${direction(change)}" stroke-width="1"`,
            );
            const fits = widest([s.d.label, text], b.font) + 14 < w && h > b.font * 2 + 20;
            const caption = fits
              ? label(cx, cy - b.font * 0.7, s.d.label, "middle", ' font-weight="600"', ink) +
                label(cx, cy + b.font * 0.7, text, "middle", "", ink)
              : "";
            return `<g${c.datumAttrs(s)}${anim("fade", index++)}>${shape}${caption}</g>`;
          })
          .join("")
      );
    })
    .join("");
  const total = groups.reduce((n, g) => n + g.value, 0);
  return tick(left, 15, `Total weight  ${formatFinanceValue(total, compact)}`, "start") + tiles;
};
const dotTypes = new Set(["scatter", "dot", "dotX"]);
const shapes = (c: Context) => {
  const { m } = c;
  if (rule(m)) return reference(c);
  if (isCandle(m)) return candles(c);
  if (m.type === "event") return badges(c);
  if (m.type === "treemap") return treemap(c);
  if (m.type === "heatmap") return heatmap(c);
  if (m.type === "histogram") return histogramBars(c);
  if (m.type === "boxplot") return boxes(c);
  if (m.type.startsWith("bullet")) return bullets(c);
  if (interval(m) || m.type.startsWith("lollipop") || dotTypes.has(m.type)) return samplesAsDots(c);
  if (zeroBased(m) && !oscillator(m) && m.type !== "area" && !m.type.startsWith("stackedArea"))
    return barMarks(c);
  return curves(c);
};
const paint = (scene: Scene, l: Layer, frame: Frame) => {
  const c = shapeContext(scene, l, frame);
  const { m, key, step } = l;
  const body = shapes(c);
  const warmup =
    !body &&
    scene.spec.data.length &&
    (scene.spec.marks.length === 1 || frame.top !== scene.b.top) &&
    l.order === 0 &&
    (oscillator(m) || overlayDash.has(m.type))
      ? label((c.left + c.right) / 2, (c.top + c.bottom) / 2, "Insufficient history")
      : "";
  return `<g data-mark="${m.type}" data-pb-layer="${key}" data-pb-axis-side="${m.axis ?? "left"}"${stepAttr(step)} opacity="${m.opacity ?? 1}">${body}${warmup}${directValues(c)}</g>`;
};
const legendMarkup = (layers: Layer[]) => {
  const keys = layers
    .map((l) => {
      const { m, name, key, color, dash } = l;
      if (
        layers.length === 1 &&
        !overlayDash.has(m.type) &&
        !oscillator(m) &&
        m.type !== "fan" &&
        !m.label &&
        m.axis !== "right" &&
        !isCandle(m)
      )
        return "";
      const swatch = (shape: string, text: string) =>
        `<svg width="26" height="18" aria-hidden="true">${shape}</svg>${escape(text)}`;
      const candle = (x: number, fill: string, stroke: string) =>
        rect(x, 3, x + 7, 15, fill, ` stroke="${stroke}" stroke-width="1.5"`);
      const symbol = isCandle(m)
        ? candle(3, "var(--viz-up-soft)", up) + candle(16, down, down)
        : dotTypes.has(m.type)
          ? dot(13, 9, 5, color)
          : zeroBased(m) && !oscillator(m)
            ? rect(2, 4, 24, 14, color)
            : line(1, 9, 25, 9, color, 2.5, ` stroke-dasharray="${dash}"`);
      const fan =
        m.type === "fan"
          ? percentiles
              .filter(([a, z]) =>
                l.samples.some((s) => s.d[a] !== undefined && s.d[z] !== undefined),
              )
              .map(([a, z, opacity]) =>
                swatch(
                  rect(2, 3, 24, 15, color, ` fill-opacity="${opacity}"`),
                  `${a.toUpperCase()}–${z.toUpperCase()}`,
                ),
              )
              .join("")
          : "";
      const signal =
        m.type === "macd"
          ? swatch(line(1, 9, 25, 9, palette(1), 2, ' stroke-dasharray="6 3"'), "Signal")
          : "";
      return `<span data-pb-layer="${key}"${stepAttr(l.step)}>${swatch(symbol, m.type === "fan" ? name + " median" : name)}${fan}${signal}</span>`;
    })
    .join("");
  return keys ? `<div data-viz-legend>${keys}</div>` : "";
};

const pointMetadata = (scene: Scene, pos: Positions) => {
  const { points, spec, b } = scene;
  const layers = new Map<string, string[]>();
  spec.data.forEach((d, i) => {
    const at = pos.value(d);
    const pt = points.get(d) ?? { x: b.positionAt(at), y: b.bottom, key: "" };
    const ts = pos.timed ? ` data-pb-ts="${at}"` : "";
    const rows = layers.get(pt.key) ?? [];
    rows.push(
      `<circle data-pb-pt="" data-viz-id="${escape(d.id)}" data-pb-index="${i}" data-pb-x="${round(pt.x)}" data-pb-y="${round(pt.y)}"${ts} r="0" opacity="0"/>`,
    );
    layers.set(pt.key, rows);
  });
  return `<g data-pb-points="" aria-hidden="true" pointer-events="none">${[...layers].map(([key, rows]) => `<g data-pb-layer="${key}">${rows.join("")}</g>`).join("")}</g>`;
};

/** All scales and marks are resolved before serialization. No client measurement is needed. */
export const renderFinancePlot = (
  spec: PlotSpec,
  id: string,
  motion: Motion,
  interactive: boolean,
) => {
  const pos = positions(spec);
  const layers = layersFor(spec, pos, spec.marks);
  const b = layout(spec, pos, layers);
  const { font, width, height, left, right, top, bottom, primary, secondary } = b;
  const scene: Scene = {
    id,
    spec,
    b,
    anim: motion.svg,
    points: new Map(),
    interactive,
    steps: revealSteps(spec),
    defs: [],
    labels: [],
  };
  const out: string[] = [];
  const regular = !b.spark && !b.matrix && !b.tree;
  if (regular) {
    out.push(title(left, font, b.yTitle), axisMarkup(b, { top, bottom, axis: primary }));
    if (secondary)
      out.push(
        title(right, font, b.rTitle, "end"),
        axisMarkup(b, { top, bottom, axis: secondary }, true),
      );
  }
  for (const l of layers) {
    const axis = l.m.axis === "right" && secondary ? secondary : primary;
    out.push(paint(scene, l, { top, bottom, axis }));
  }
  if (!spec.data.length) out.push(label((left + right) / 2, (top + bottom) / 2, "No data"));
  let floor = bottom;
  for (const [i, pane] of b.panes.entries()) {
    const start = floor + font + 22;
    const frame = { top: start, bottom: start + pane.height, axis: pane.axis };
    const separator = line(left, floor + 8, right, floor + 8, axisLine, 1);
    const heading = title(left, floor + font + 10, nameOf(pane.m));
    const content = pane.layers.map((l) => paint(scene, l, frame)).join("");
    out.push(
      `<g data-pb-pane="${pane.m.type}" data-pb-pane-index="${i}"${stepAttr(pane.layers[0]?.step)}>${separator}${heading}${axisMarkup(b, frame)}${content}</g>`,
    );
    floor = frame.bottom;
  }
  if (regular || b.panes.length) out.push(horizontalAxis(b, floor));
  if (b.xTitle) out.push(title((left + right) / 2, height - font, b.xTitle, "middle"));
  if (interactive) out.push(pointMetadata(scene, pos));
  const defs = scene.defs.length ? `<defs>${scene.defs.join("")}</defs>` : "";
  const box = [left, top, right, bottom, height].join(",");
  const minWidth =
    !b.broadcast && (b.matrix || width > (spec.width ?? 960)) ? `min-width:${width}px;` : "";
  const minReadableWidth = Math.ceil((width * 12) / font);
  const mobileWidth = minReadableWidth > 300 ? `--pb-min-w:${minReadableWidth}px;` : "";
  const poster = `<svg class="pb-plot" xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="${id}-caption" width="${spec.width ?? width}" height="${height}" viewBox="0 0 ${width} ${height}" font-size="${font}" font-family="inherit" style="display:block;width:100%;height:auto;${minWidth}${mobileWidth}margin:auto;font-variant-numeric:tabular-nums" data-pb-plot-box="${box}" data-pb-x-mode="${spec.xScale ?? "linear"}">${defs}${out.join("")}</svg>`;
  return { poster, legend: legendMarkup(layers), note: "" };
};
