import { assert, describe, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { build as esbuildBuild } from "esbuild";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect, Schema, Sink, Stdio, Stream } from "effect";
import { parseHTML } from "linkedom/worker";
import { bundle, TARGETS } from "../src/bundler.ts";
import { execute } from "../src/cli.ts";
import { TRUSTED_VIZ_DIGESTS, verifyHtml } from "../src/verify.ts";
import { VizManifestSchema, buildFinanceSiteRecipe, sha256Hex } from "../src/viz-bundle.ts";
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
  type OhlcPoint,
} from "../src/viz/finance-math.ts";
import {
  formatFinanceDelta,
  formatFinanceValue,
  formatTimeFull,
  formatTimeTick,
  selectTimeTickIndices,
} from "../src/viz/finance-format.ts";
import { FINANCE_MARK_TYPES } from "../src/viz/finance-marks.ts";
import {
  renderPlotFigureEffect,
  validatePlotSpecJson,
  type PlotSpec,
} from "../src/viz/plot-adapter.ts";
import {
  PB_CHART_RUNTIME_BYTES,
  PB_CHART_RUNTIME_JS,
  PB_CHART_RUNTIME_SHA256,
} from "../src/viz/chart-runtime-bundle.ts";

const UI_SRC = join(import.meta.dirname, "..", "src");
const REPO_ROOT = join(UI_SRC, "..", "..", "..");
const DAY_MS = 86_400_000;
const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(VizManifestSchema));

const round2 = (value: number): number => Math.round(value * 100) / 100;

const isoDate = (index: number): string =>
  new Date(Date.UTC(2026, 0, 2) + index * DAY_MS).toISOString().slice(0, 10);

const makeBars = (count: number): PlotSpec["data"] => {
  const closes = Array.from({ length: count }, (_, index) =>
    round2(100 + index * 0.6 + Math.sin(index / 2.5) * 6),
  );
  return closes.map((close, index) => {
    const previous = closes[index - 1] ?? round2(close - 0.8);
    const open = previous;
    return {
      id: `bar-${index + 1}`,
      label: `Session ${index + 1}`,
      x: isoDate(index),
      open,
      high: round2(Math.max(open, close) + 1.4 + (index % 3) * 0.4),
      low: round2(Math.min(open, close) - 1.1 - (index % 2) * 0.35),
      close,
      y: close,
      volume: 1_000_000 + index * 45_000,
    };
  });
};

const lineData = (count: number): PlotSpec["data"] =>
  Array.from({ length: count }, (_, index) => ({
    id: `p-${index + 1}`,
    label: `T${index + 1}`,
    x: index + 1,
    y: round2(100 + Math.sin(index / 3) * 12 + index * 0.8),
  }));

const BARS = makeBars(40);

const financePage = (
  body: string,
  meta = "1 pack=index archetype=report interactive=viz",
): string =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  `<meta name="pressbed-ui" content="${meta}"><title>Finance charts</title></head>` +
  `<body><main><h1>Finance charts</h1>${body}</main></body></html>`;

const renderFinanceFigure = (spec: PlotSpec): ReturnType<typeof renderPlotFigureEffect> =>
  renderPlotFigureEffect(spec);

const assertPageClean = (html: string): void => {
  const report = verifyHtml(html);
  assert.deepStrictEqual(report.errors, []);
  assert.deepStrictEqual(report.warnings, []);
  assert.isTrue(report.ok);
};

const cliRun = (
  args: ReadonlyArray<string>,
  stdin = "",
): Effect.Effect<{ readonly code: number; readonly stdout: string; readonly stderr: string }> =>
  Effect.gen(function* () {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    const capture = (target: Array<string>) =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          target.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        }),
      );
    const testStdio = Stdio.layerTest({
      args: Effect.succeed(args),
      stdin: Stream.make(new TextEncoder().encode(stdin)),
      stdout: () => capture(stdout),
      stderr: () => capture(stderr),
    });
    const code = yield* execute.pipe(Effect.provide(testStdio), Effect.provide(NodeServices.layer));
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  }).pipe(Effect.orDie);

describe("finance math and formatting", () => {
  it.effect("parses timestamps deterministically in UTC and rejects invalid dates", () =>
    Effect.sync(() => {
      assert.strictEqual(parseTimeValue("2026-03-14"), Date.UTC(2026, 2, 14));
      assert.strictEqual(parseTimeValue("2026-Q2"), Date.UTC(2026, 3, 1));
      assert.strictEqual(parseTimeValue("2026-03-14T14:30:00Z"), Date.UTC(2026, 2, 14, 14, 30));
      assert.strictEqual(
        parseTimeValue("2026-03-14T16:30:00+02:00"),
        Date.UTC(2026, 2, 14, 14, 30),
      );
      assert.strictEqual(parseTimeValue("2026/03/14"), Date.UTC(2026, 2, 14));
      const epochMs = Date.UTC(2026, 2, 14);
      assert.strictEqual(parseTimeValue(epochMs), epochMs);
      assert.strictEqual(parseTimeValue(""), undefined);
      assert.strictEqual(parseTimeValue("   "), undefined);
      assert.strictEqual(parseTimeValue("not-a-date"), undefined);
      assert.strictEqual(parseTimeValue("2026-02-30"), undefined);
      assert.strictEqual(parseTimeValue("2026-13-01"), undefined);
      assert.strictEqual(parseTimeValue(Number.NaN), undefined);
      assert.strictEqual(parseTimeValue(Number.POSITIVE_INFINITY), undefined);
    }),
  );

  it.effect("computes SMA and EMA with seeded windows and smoothing", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(computeSma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
      assert.deepStrictEqual(computeSma([2, 4], 1), [2, 4]);
      assert.deepStrictEqual(computeSma([1, 2], 5), [null, null]);
      assert.deepStrictEqual(computeEma([10, 20, 30, 40, 50], 3), [null, null, 20, 30, 40]);
      assert.deepStrictEqual(computeEma([1, 2], 5), [null, null]);
      const values = [5, 7, 6, 9, 12, 10, 14];
      const period = 3;
      const sma = computeSma(values, period);
      const ema = computeEma(values, period);
      assert.strictEqual(ema[period - 1], sma[period - 1]);
      const alpha = 2 / (period + 1);
      assert.closeTo(
        Number(ema[period]),
        Number(values[period]) * alpha + Number(ema[period - 1]) * (1 - alpha),
        1e-12,
      );
    }),
  );

  it.effect("computes cumulative VWAP and population-standard-deviation Bollinger bands", () =>
    Effect.sync(() => {
      const bars: ReadonlyArray<OhlcPoint> = [
        { open: 10, high: 12, low: 8, close: 10, volume: 0 },
        { open: 10, high: 12, low: 8, close: 10, volume: 100 },
        { open: 12, high: 14, low: 10, close: 13, volume: 200 },
      ];
      const vwap = computeVwap(bars);
      assert.strictEqual(vwap[0], null);
      assert.closeTo(Number(vwap[1]), 10, 1e-12);
      assert.closeTo(Number(vwap[2]), (10 * 100 + ((14 + 10 + 13) / 3) * 200) / 300, 1e-12);

      const values = [1, 2, 3, 4, 5];
      const bands = computeBollinger(values, 3, 2);
      assert.deepStrictEqual(bands[0], { middle: null, upper: null, lower: null });
      assert.deepStrictEqual(bands[1], { middle: null, upper: null, lower: null });
      const third = bands[2];
      assert.isDefined(third);
      const deviation = Math.sqrt(2 / 3);
      assert.closeTo(Number(third?.middle), 2, 1e-12);
      assert.closeTo(Number(third?.upper), 2 + 2 * deviation, 1e-12);
      assert.closeTo(Number(third?.lower), 2 - 2 * deviation, 1e-12);
      assert.isAbove(Number(third?.upper), Number(third?.middle));
      assert.isAbove(Number(third?.middle), Number(third?.lower));
    }),
  );

  it.effect("computes Heikin-Ashi candles, Wilder RSI, MACD and drawdown", () =>
    Effect.sync(() => {
      const bars: ReadonlyArray<OhlcPoint> = [
        { open: 10, high: 12, low: 9, close: 11 },
        { open: 11, high: 13, low: 10, close: 12 },
      ];
      const heikin = computeHeikinAshi(bars);
      assert.deepStrictEqual(heikin[0], { open: 10.5, high: 12, low: 9, close: 10.5 });
      assert.deepStrictEqual(heikin[1], { open: 10.5, high: 13, low: 10, close: 11.5 });

      const rising = Array.from({ length: 16 }, (_, index) => index + 1);
      const risingRsi = computeRsi(rising, 14);
      assert.strictEqual(risingRsi[13], null);
      assert.strictEqual(risingRsi[14], 100);
      assert.strictEqual(risingRsi[15], 100);
      const flat = computeRsi(
        Array.from({ length: 16 }, () => 5),
        14,
      );
      assert.strictEqual(flat[14], 50);
      const wave = computeRsi([1, 2, 1, 2, 1, 2], 2);
      assert.deepStrictEqual(wave.slice(0, 2), [null, null]);
      assert.closeTo(Number(wave[2]), 50, 1e-12);
      assert.closeTo(Number(wave[3]), 75, 1e-12);
      assert.closeTo(Number(wave[4]), 37.5, 1e-12);
      assert.closeTo(Number(wave[5]), 68.75, 1e-12);

      const macd = computeMacd(
        lineData(45).map((datum) => datum.y),
        6,
        12,
        5,
      );
      assert.isNull(macd[10]?.macd ?? null);
      assert.isNotNull(macd[15]?.macd ?? null);
      let histograms = 0;
      for (const point of macd) {
        assert.strictEqual(
          point.histogram,
          point.macd !== null && point.signal !== null ? point.macd - point.signal : null,
        );
        if (point.histogram !== null) histograms += 1;
      }
      assert.isAbove(histograms, 10);

      const drawdown = computeDrawdown([100, 120, 90, 110, 60]);
      assert.deepStrictEqual(drawdown.slice(0, 2), [0, 0]);
      assert.closeTo(Number(drawdown[2]), -25, 1e-12);
      assert.closeTo(Number(drawdown[3]), ((110 - 120) / 120) * 100, 1e-12);
      assert.closeTo(Number(drawdown[4]), -50, 1e-12);
      for (const value of drawdown) assert.isAtMost(value, 0);
    }),
  );

  it.effect(
    "normalizes series, spans waterfalls, bins histograms, boxes data and tiles a treemap",
    () =>
      Effect.sync(() => {
        assert.deepStrictEqual(normalizeSeries([50, 75, 25], "base100"), [100, 150, 50]);
        assert.deepStrictEqual(normalizeSeries([50, 75, 25], "percentChange"), [0, 50, -50]);
        assert.deepStrictEqual(normalizeSeries([0, 10, 20], "base100"), [0, 100, 200]);
        assert.deepStrictEqual(normalizeSeries([0, 10, 20], "percentChange"), [-100, 0, 100]);
        assert.deepStrictEqual(normalizeSeries([0, 0], "percentChange"), [0, 0]);
        const source = [1, 2, 3];
        const copy = normalizeSeries(source, "none");
        assert.deepStrictEqual(copy, source);
        assert.notStrictEqual(copy, source);

        const spans = computeWaterfallSpans([
          { y: 100, role: "start" },
          { y: 20 },
          { y: -30 },
          { y: 110, role: "subtotal" },
          { y: 10 },
          { y: 120, role: "total" },
        ]);
        assert.deepStrictEqual(spans[0], { start: 0, end: 100, delta: 100, role: "start" });
        assert.deepStrictEqual(spans[1], { start: 100, end: 120, delta: 20, role: "delta" });
        assert.deepStrictEqual(spans[2], { start: 120, end: 90, delta: -30, role: "delta" });
        assert.deepStrictEqual(spans[3], { start: 0, end: 110, delta: 110, role: "subtotal" });
        assert.deepStrictEqual(spans[4], { start: 110, end: 120, delta: 10, role: "delta" });
        assert.deepStrictEqual(spans[5], { start: 0, end: 120, delta: 120, role: "total" });

        const histogramInput = [1, 2, 2, 3, 4, 5, 5, 6, 7, 8, 9, 10];
        const bins = computeHistogramBins(histogramInput, 2);
        assert.lengthOf(bins, 2);
        assert.strictEqual(
          bins.reduce((total, bin) => total + bin.count, 0),
          histogramInput.length,
        );
        assert.closeTo(
          bins.reduce((total, bin) => total + bin.freq, 0),
          1,
          1e-12,
        );
        assert.deepStrictEqual(
          bins.flatMap((bin) => bin.indices).sort((a, b) => a - b),
          histogramInput.map((_, index) => index),
        );
        const constant = computeHistogramBins([4, 4, 4]);
        assert.lengthOf(constant, 1);
        assert.strictEqual(constant[0]?.count, 3);
        assert.strictEqual(constant[0]?.freq, 1);
        assert.deepStrictEqual(computeHistogramBins([]), []);

        const stats = computeBoxplotStats([1, 2, 3, 4, 5, 100]);
        assert.closeTo(stats.q1, 2.25, 1e-12);
        assert.closeTo(stats.median, 3.5, 1e-12);
        assert.closeTo(stats.q3, 4.75, 1e-12);
        assert.strictEqual(stats.min, 1);
        assert.strictEqual(stats.max, 5);
        assert.deepStrictEqual(stats.outliers, [100]);
        assert.deepStrictEqual(computeBoxplotStats([]), {
          min: 0,
          q1: 0,
          median: 0,
          q3: 0,
          max: 0,
          outliers: [],
        });

        const rects = squarifyTreemap(
          [
            { datum: "a", value: 6, group: "x" },
            { datum: "b", value: 6, group: "x" },
            { datum: "c", value: 4, group: "y" },
            { datum: "d", value: 1, group: "y" },
          ],
          0,
          0,
          100,
          50,
        );
        assert.lengthOf(rects, 4);
        const area = rects.reduce((total, rect) => total + rect.width * rect.height, 0);
        assert.closeTo(area, 100 * 50, 1e-6);
        for (const rect of rects) {
          assert.isAtLeast(rect.x, 0);
          assert.isAtLeast(rect.y, 0);
          assert.isAtLeast(rect.width, 0);
          assert.isAtLeast(rect.height, 0);
          assert.isAtMost(rect.x + rect.width, 100 + 1e-6);
          assert.isAtMost(rect.y + rect.height, 50 + 1e-6);
        }
      }),
  );

  it.effect("formats finance values, deltas and UTC time ticks across spans", () =>
    Effect.sync(() => {
      assert.strictEqual(
        formatFinanceValue(1234.5, { kind: "currency", currencyCode: "USD" }),
        "$1,234.50",
      );
      assert.strictEqual(
        formatFinanceValue(1.25e9, { kind: "compact", currencyCode: "USD" }),
        "$1.25B",
      );
      assert.strictEqual(
        formatFinanceValue(-12_400, { kind: "currency", currencyCode: "USD", compact: true }),
        "−$12.4k",
      );
      assert.strictEqual(formatFinanceValue(0.5, { kind: "percent" }), "0.5%");
      assert.strictEqual(formatFinanceValue(0.125, { kind: "percent", scale: "ratio" }), "12.5%");
      assert.strictEqual(
        formatFinanceValue(0.0425, { kind: "percentChange", scale: "ratio" }),
        "+4.25%",
      );
      assert.strictEqual(
        formatFinanceValue(-0.018, { kind: "percentChange", scale: "ratio" }),
        "−1.80%",
      );
      assert.strictEqual(formatFinanceValue(25, { kind: "bps" }), "25 bps");
      assert.strictEqual(formatFinanceValue(2.5, { kind: "multiple" }), "2.5x");
      assert.strictEqual(formatFinanceDelta(5, { kind: "number" }), "+5");
      assert.strictEqual(formatFinanceDelta(-5, { kind: "number" }), "−5");
      assert.strictEqual(formatFinanceDelta(0, { kind: "number" }), "0");
      assert.strictEqual(formatFinanceValue(Number.NaN, { kind: "number" }), "—");
      assert.strictEqual(formatFinanceValue(Number.POSITIVE_INFINITY, { kind: "number" }), "—");

      const intraday = Date.UTC(2026, 2, 14, 14, 30);
      assert.strictEqual(formatTimeTick(intraday, 60 * 60 * 1000), "14:30");
      assert.strictEqual(
        formatTimeTick(intraday, 60 * 60 * 1000, Date.UTC(2026, 2, 13, 20, 0)),
        "Mar 14 14:30",
      );
      assert.strictEqual(formatTimeTick(intraday, 10 * DAY_MS), "Mar 14");
      assert.strictEqual(
        formatTimeTick(intraday, 10 * DAY_MS, Date.UTC(2025, 11, 31)),
        "Mar 14 '26",
      );
      assert.strictEqual(formatTimeTick(intraday, 300 * DAY_MS), "Mar '26");
      assert.strictEqual(formatTimeTick(intraday, 1000 * DAY_MS), "2026");
      assert.strictEqual(formatTimeTick(intraday, 1000 * DAY_MS, Date.UTC(2026, 0, 1)), "Mar '26");
      assert.strictEqual(formatTimeTick(intraday, 1000 * DAY_MS, Date.UTC(2025, 0, 1)), "2026");
      assert.strictEqual(formatTimeFull(intraday, true), "2026-03-14 14:30 UTC");
      assert.strictEqual(formatTimeFull(intraday, false), "2026-03-14");
      assert.deepStrictEqual(selectTimeTickIndices([], 6), []);
      assert.deepStrictEqual(selectTimeTickIndices([1, 2, 3], 6), [0, 1, 2]);
      const ticks = selectTimeTickIndices(
        Array.from({ length: 24 }, (_, index) => Date.UTC(2025, index, 1)),
        5,
      );
      assert.strictEqual(ticks[0], 0);
      assert.strictEqual(ticks.at(-1), 23);
      assert.isAtMost(ticks.length, 5);
    }),
  );
});

const OHLCV_EVENT_DATA = BARS.map((datum, index) =>
  index === 20 ? { ...datum, eventKind: "earnings" as const, badge: "Earnings" } : datum,
);

const OHLCV_SPEC: PlotSpec = {
  id: "ohlcv-multi",
  title: "OHLCV multi-pane",
  xLabel: "Session",
  yLabel: "Price",
  xScale: "tradingTime",
  format: { kind: "currency", currencyCode: "USD" },
  animate: "auto",
  interactive: true,
  data: OHLCV_EVENT_DATA,
  marks: [
    { type: "candlestick" },
    { type: "sma", period: 10 },
    { type: "ema", period: 12 },
    { type: "vwap" },
    { type: "bollinger", period: 12, stdDev: 1.5 },
    { type: "event" },
  ],
  subPanes: [
    { type: "volume" },
    { type: "rsi", period: 8 },
    { type: "macd", fast: 6, slow: 12, signal: 5 },
    { type: "drawdown" },
  ],
};

describe("finance chart rendering", () => {
  it.effect(
    "renders an animated multi-pane OHLCV figure that verifies cleanly across every bundle target",
    () =>
      Effect.gen(function* () {
        const html = yield* renderFinanceFigure(OHLCV_SPEC);
        const { document } = parseHTML(html);
        assert.include(html, 'data-pb-chart="1"');
        assert.include(html, "data-pb-plot-box=");
        assert.include(html, 'data-pb-animate="auto"');
        assert.include(html, 'data-pb-anim="rise-y"');
        for (const mark of ["candlestick", "sma", "ema", "vwap", "bollinger", "event"])
          assert.isNotNull(document.querySelector(`[data-mark="${mark}"]`), mark);
        for (const pane of ["volume", "rsi", "macd", "drawdown"])
          assert.isNotNull(document.querySelector(`[data-pb-pane="${pane}"]`), pane);
        assert.lengthOf(document.querySelectorAll("[data-pb-pane]"), 4);
        assert.isNotNull(document.querySelector('[data-pb-pane-index="3"]'));
        const headers = [...document.querySelectorAll("[data-viz-companion] thead th")].map(
          (node) => node.textContent,
        );
        for (const heading of ["Label", "Open", "High", "Low", "Close", "Volume"])
          assert.includeMembers(headers, [heading]);
        assert.include(html, "$");
        const rows = document.querySelectorAll("[data-viz-companion] tbody tr");
        assert.lengthOf(rows, OHLCV_EVENT_DATA.length);
        assert.isNotNull(document.querySelector('script[type="application/json"][data-viz-data]'));

        const page = financePage(html);
        for (const target of TARGETS) {
          const [bundled] = bundle(page, target);
          const report = verifyHtml(bundled);
          assert.deepStrictEqual(report.errors, [], `${target} errors`);
          assert.deepStrictEqual(report.warnings, [], `${target} warnings`);
          assert.isTrue(report.ok, `${target} ok`);
        }
      }),
  );

  it.effect("renders OHLC, Heikin-Ashi, bands, oscillators and standalone indicators", () =>
    Effect.gen(function* () {
      const ohlc = yield* renderFinanceFigure({
        id: "ohlc",
        title: "OHLC",
        xScale: "tradingTime",
        data: makeBars(8),
        marks: [{ type: "ohlc" }],
      });
      assert.isNotNull(parseHTML(ohlc).document.querySelector('[data-mark="ohlc"]'));
      assert.isAtLeast(
        parseHTML(ohlc).document.querySelectorAll('[data-mark="ohlc"] line').length,
        24,
      );

      const timeSeries = yield* renderFinanceFigure({
        id: "time-scale",
        title: "Time scale",
        xScale: "time",
        data: [
          { id: "a", label: "Jan", x: "2025-12-15", y: 10 },
          { id: "b", label: "Feb", x: "2026-01-15", y: 20 },
          { id: "c", label: "Mar", x: "2026-03-15", y: 15 },
        ],
        marks: [{ type: "line" }],
      });
      const timeDoc = parseHTML(timeSeries).document;
      assert.strictEqual(timeDoc.querySelector(".pb-plot")?.getAttribute("data-pb-x-mode"), "time");
      assert.deepStrictEqual(
        [...timeDoc.querySelectorAll('[data-pb-axis="x"] [data-viz-tick]')].map((tick) =>
          tick.textContent?.trim(),
        ),
        ["Dec 15", "Jan 15 '26", "Mar 15"],
      );

      const heikin = yield* renderFinanceFigure({
        id: "heikin",
        title: "Heikin-Ashi",
        xScale: "tradingTime",
        data: makeBars(8),
        marks: [{ type: "heikinAshi" }],
      });
      assert.lengthOf(
        parseHTML(heikin).document.querySelectorAll('[data-mark="heikinAshi"] rect'),
        8,
      );

      const bandData = [
        { id: "a", label: "Q1", x: 1, y: 12, y2: 10 },
        { id: "b", label: "Q2", x: 2, y: 15, y2: 12 },
        { id: "c", label: "Q3", x: 3, y: 18, y2: 15 },
      ];
      for (const type of ["areaBand", "confidenceBand"] as const) {
        const html = yield* renderFinanceFigure({
          id: type,
          title: type,
          data: bandData,
          marks: [{ type }],
        });
        const { document } = parseHTML(html);
        assert.isNotNull(document.querySelector(`[data-mark="${type}"]`));
        assert.lengthOf(document.querySelectorAll(`[data-mark="${type}"] path`), 2);
        assert.include(html, 'fill-opacity="0.20"');
      }

      const series = lineData(45);
      const rsi = yield* renderFinanceFigure({
        id: "rsi",
        title: "RSI",
        data: series,
        marks: [{ type: "rsi", period: 14 }],
      });
      const rsiDoc = parseHTML(rsi).document;
      assert.isNotNull(rsiDoc.querySelector('[data-mark="rsi"] path'));
      assert.include(rsiDoc.querySelector(".pb-plot")?.textContent ?? "", "70");
      assert.include(rsiDoc.querySelector(".pb-plot")?.textContent ?? "", "30");

      const macd = yield* renderFinanceFigure({
        id: "macd",
        title: "MACD",
        data: series,
        marks: [{ type: "macd", fast: 6, slow: 12, signal: 5 }],
      });
      const macdDoc = parseHTML(macd).document;
      assert.isNotNull(macdDoc.querySelector('[data-mark="macd"]'));
      assert.isAtLeast(macdDoc.querySelectorAll('[data-mark="macd"] rect').length, 1);
      assert.isAtLeast(macdDoc.querySelectorAll('[data-mark="macd"] path').length, 2);

      const drawdown = yield* renderFinanceFigure({
        id: "drawdown",
        title: "Drawdown",
        data: [
          { id: "a", label: "A", x: 1, y: 100 },
          { id: "b", label: "B", x: 2, y: 120 },
          { id: "c", label: "C", x: 3, y: 60 },
          { id: "d", label: "D", x: 4, y: 90 },
        ],
        marks: [{ type: "drawdown" }],
      });
      const drawdownDoc = parseHTML(drawdown).document;
      assert.lengthOf(drawdownDoc.querySelectorAll('[data-mark="drawdown"] path'), 2);
      assert.include(drawdown, "var(--viz-down-soft)");
      assert.include(drawdownDoc.querySelector(".pb-plot")?.textContent ?? "", "%");
    }),
  );

  it.effect(
    "renders corporate finance marks with bridges, stacks, bullets, variance and fans",
    () =>
      Effect.gen(function* () {
        const bridgeRows = [
          { id: "start", label: "FY25", x: "FY25", y: 100, role: "start" as const },
          { id: "vol", label: "Volume", x: "Volume", y: 20, role: "delta" as const },
          { id: "cost", label: "COGS", x: "COGS", y: -30, role: "delta" as const },
          { id: "end", label: "FY26", x: "FY26", y: 90, role: "total" as const },
        ];
        for (const type of ["waterfall", "waterfallX"] as const) {
          const html = yield* renderFinanceFigure({
            id: type,
            title: type,
            format: { kind: "currency", currencyCode: "USD", compact: true },
            data: bridgeRows,
            marks: [{ type }],
          });
          const { document } = parseHTML(html);
          assert.isNotNull(document.querySelector(`[data-mark="${type}"]`), type);
          assert.lengthOf(
            document.querySelectorAll(`[data-mark="${type}"] line[stroke-dasharray="3 3"]`),
            3,
          );
          assert.include(html, "+$20");
          assert.include(html, "−$30");
          assert.include(html, 'data-dither="lattice"');
        }

        const stacked = ["A", "B"].flatMap((series) =>
          ["Q1", "Q2"].map((x, index) => ({
            id: `${series}-${x}`,
            label: x,
            x,
            series,
            y: series === "A" ? 10 + index * 5 : 6 + index * 3,
          })),
        );
        for (const type of ["stackedArea", "stackedArea100"] as const) {
          const html = yield* renderFinanceFigure({
            id: type,
            title: type,
            data: stacked,
            marks: [{ type }],
          });
          const { document } = parseHTML(html);
          assert.lengthOf(document.querySelectorAll(`[data-mark="${type}"] path`), 2);
        }

        const stackedBar = yield* renderFinanceFigure({
          id: "stackedBar100",
          title: "Stacked bar 100",
          data: stacked,
          marks: [{ type: "stackedBar100" }],
        });
        assert.lengthOf(
          parseHTML(stackedBar).document.querySelectorAll('[data-mark="stackedBar100"] rect'),
          4,
        );

        const bulletRows = [
          { id: "a", label: "Sales", x: 1, y: 120, target: 100, ranges: [80, 100, 140] },
          { id: "b", label: "Costs", x: 2, y: 70, target: 90, ranges: [60, 90, 120] },
        ];
        for (const type of ["bullet", "bulletX"] as const) {
          const html = yield* renderFinanceFigure({
            id: type,
            title: type,
            data:
              type === "bulletX"
                ? bulletRows.map((row, index) => ({ ...row, x: `KPI ${index + 1}` }))
                : bulletRows,
            marks: [{ type }],
          });
          const { document } = parseHTML(html);
          assert.isNotNull(document.querySelector(`[data-mark="${type}"]`), type);
          assert.isAtLeast(document.querySelectorAll(`[data-mark="${type}"] rect`).length, 2);
          assert.isAtLeast(document.querySelectorAll(`[data-mark="${type}"] line`).length, 2);
          assert.isAtLeast(document.querySelectorAll("[data-viz-value]").length, 2);
        }

        const varianceRows = [
          { id: "rev", label: "Revenue", x: "Revenue", y: 24 },
          { id: "fx", label: "FX", x: "FX", y: -9 },
        ];
        for (const type of ["variance", "varianceX"] as const) {
          const html = yield* renderFinanceFigure({
            id: type,
            title: type,
            data: varianceRows,
            marks: [{ type }],
          });
          const { document } = parseHTML(html);
          assert.isNotNull(document.querySelector(`[data-mark="${type}"]`), type);
          assert.include(html, 'data-dither="lattice"');
          assert.include(html, "+24");
          assert.include(html, "−9");
        }

        const fan = yield* renderFinanceFigure({
          id: "fan",
          title: "Forecast fan",
          data: [
            {
              id: "a",
              label: "Q1",
              x: 1,
              y: 100,
              p5: 85,
              p10: 90,
              p25: 95,
              p50: 100,
              p75: 105,
              p90: 110,
              p95: 115,
            },
            {
              id: "b",
              label: "Q2",
              x: 2,
              y: 104,
              p5: 86,
              p10: 91,
              p25: 97,
              p50: 104,
              p75: 111,
              p90: 118,
              p95: 123,
            },
            {
              id: "c",
              label: "Q3",
              x: 3,
              y: 108,
              p5: 87,
              p10: 93,
              p25: 99,
              p50: 108,
              p75: 117,
              p90: 126,
              p95: 132,
            },
          ],
          marks: [{ type: "fan" }],
        });
        const fanDoc = parseHTML(fan).document;
        assert.lengthOf(fanDoc.querySelectorAll('[data-mark="fan"] path'), 4);
        assert.include(fan, "P5–P95");
      }),
  );

  it.effect("renders portfolio, risk and matrix marks plus dual axes and normalization", () =>
    Effect.gen(function* () {
      const heat = yield* renderFinanceFigure({
        id: "heat",
        title: "Monthly returns",
        format: { kind: "percent" },
        data: ["Jan", "Feb", "Mar"].flatMap((row, r) =>
          ["2025", "2026"].map((year, c) => ({
            id: `${year}-${row}`,
            label: `${year} ${row}`,
            x: year,
            row,
            y: ((r + c) % 5) - 2,
          })),
        ),
        marks: [{ type: "heatmap" }],
      });
      const heatDoc = parseHTML(heat).document;
      assert.lengthOf(heatDoc.querySelectorAll('[data-mark="heatmap"] rect'), 6);
      assert.include(heatDoc.querySelector(".pb-plot")?.textContent ?? "", "Jan");
      assert.include(heatDoc.querySelector(".pb-plot")?.textContent ?? "", "2026");

      const tree = yield* renderFinanceFigure({
        id: "tree",
        title: "Allocation",
        format: { kind: "percentChange", scale: "ratio" },
        data: [
          { id: "eq1", label: "Tech", group: "Equities", y: 0.124, change: 0.124, size: 40 },
          { id: "eq2", label: "Energy", group: "Equities", y: -0.082, change: -0.082, size: 18 },
          { id: "bd1", label: "Treasuries", group: "Bonds", y: 0.015, change: 0.015, size: 30 },
          { id: "bd2", label: "Credit", group: "Bonds", y: -0.024, change: -0.024, size: 12 },
        ],
        marks: [{ type: "treemap" }],
      });
      const treeDoc = parseHTML(tree).document;
      assert.lengthOf(treeDoc.querySelectorAll('[data-mark="treemap"] rect'), 4);
      assert.include(tree, "+12.40%");
      assert.include(tree, "−8.20%");
      assert.include(tree, "Equities");
      assert.include(tree, "Bonds");
      assert.include(tree, "Total weight");

      const histogram = yield* renderFinanceFigure({
        id: "hist",
        title: "Returns histogram",
        data: [-5, -3, -2, -1, 0, 1, 1, 2, 2, 3, 4, 6, 8, 10, 12].map((y, index) => ({
          id: `r-${index}`,
          label: `R${index}`,
          y,
        })),
        marks: [
          { type: "histogram", bins: 8 },
          { type: "ruleX", value: -2.5, label: "VaR 95%" },
        ],
      });
      const histDoc = parseHTML(histogram).document;
      assert.lengthOf(histDoc.querySelectorAll('[data-mark="histogram"] rect'), 8);
      assert.isNotNull(histDoc.querySelector('[data-mark="ruleX"]'));
      assert.include(histogram, "VaR 95%");

      const boxplot = yield* renderFinanceFigure({
        id: "box",
        title: "Dispersion",
        data: [
          ...[2, 3, 4, 5, 6, 100].map((y, index) => ({
            id: `raw-${index}`,
            label: "Control",
            x: "Control",
            y,
          })),
          {
            id: "pre",
            label: "Treatment",
            x: "Treatment",
            y: 6,
            min: 2,
            q1: 3,
            median: 5,
            q3: 7,
            max: 9,
            outliers: [15],
          },
        ],
        marks: [{ type: "boxplot" }],
      });
      const boxDoc = parseHTML(boxplot).document;
      assert.lengthOf(boxDoc.querySelectorAll('[data-mark="boxplot"] > g'), 2);
      assert.lengthOf(boxDoc.querySelectorAll('[data-mark="boxplot"] circle'), 2);
      const boxHeaders = [...boxDoc.querySelectorAll("[data-viz-companion] thead th")].map(
        (node) => node.textContent,
      );
      for (const heading of ["Min", "Q1", "Median", "Q3", "Max", "Outliers"])
        assert.includeMembers(boxHeaders, [heading]);

      const spark = yield* renderFinanceFigure({
        id: "spark",
        title: "Trend",
        format: { kind: "currency", currencyCode: "USD" },
        data: [1, 2, 3, 4, 5].map((x, index) => ({
          id: `s-${index}`,
          label: `S${index}`,
          x,
          y: 100 + index * 12,
        })),
        marks: [{ type: "sparkline" }],
      });
      const sparkDoc = parseHTML(spark).document;
      assert.isNotNull(sparkDoc.querySelector('[data-mark="sparkline"] path'));
      assert.isNotNull(sparkDoc.querySelector('[data-mark="sparkline"] circle'));
      assert.include(spark, "$");

      const dual = yield* renderFinanceFigure({
        id: "dual",
        title: "Price and rate",
        yRight: { label: "Rate", unit: "%", format: { kind: "percent" } },
        data: [
          { id: "a", label: "Q1", x: 1, y: 100, series: "Price" },
          { id: "b", label: "Q2", x: 2, y: 112, series: "Price" },
          { id: "c", label: "Q1", x: 1, y: 4, series: "Rate" },
          { id: "d", label: "Q2", x: 2, y: 5, series: "Rate" },
        ],
        marks: [
          { type: "line", series: "Price" },
          { type: "line", series: "Rate", axis: "right" },
        ],
      });
      const dualDoc = parseHTML(dual).document;
      assert.isNotNull(dualDoc.querySelector('[data-pb-axis="right"]'));
      assert.isNotNull(dualDoc.querySelector('[data-pb-axis="left"]'));
      assert.isNotNull(dualDoc.querySelector('[data-mark="line"][data-pb-axis-side="right"]'));
      assert.include(dualDoc.querySelector(".pb-plot")?.textContent ?? "", "Rate");

      const base100 = yield* renderFinanceFigure({
        id: "base",
        title: "Base 100",
        normalize: "base100",
        data: [
          { id: "a", label: "Jan", x: 1, y: 100 },
          { id: "b", label: "Feb", x: 2, y: 120 },
          { id: "c", label: "Mar", x: 3, y: 80 },
        ],
        marks: [{ type: "area" }],
      });
      assert.include(
        parseHTML(base100).document.querySelector(".pb-plot")?.textContent ?? "",
        "100",
      );

      const percentChange = yield* renderFinanceFigure({
        id: "pct",
        title: "Percent change",
        normalize: "percentChange",
        data: [
          { id: "a", label: "Jan", x: 1, y: 100 },
          { id: "b", label: "Feb", x: 2, y: 120 },
          { id: "c", label: "Mar", x: 3, y: 80 },
        ],
        marks: [{ type: "area" }],
      });
      const pctText =
        parseHTML(percentChange).document.querySelector(".pb-plot")?.textContent ?? "";
      assert.include(pctText, "+20.00%");
      assert.include(pctText, "−20.00%");
    }),
  );

  it.effect("renders every finance mark type with a companion table and valid spec", () =>
    Effect.gen(function* () {
      assert.lengthOf(FINANCE_MARK_TYPES, 29);
      const simple = [
        { id: "a", label: "A", x: 1, y: 10 },
        { id: "b", label: "B", x: 2, y: 14 },
        { id: "c", label: "C", x: 3, y: 12 },
      ];
      const specs: ReadonlyArray<readonly [string, PlotSpec]> = [
        [
          "candlestick",
          {
            id: "m-candlestick",
            title: "candlestick",
            xScale: "tradingTime",
            data: makeBars(6),
            marks: [{ type: "candlestick" }],
          },
        ],
        [
          "ohlc",
          {
            id: "m-ohlc",
            title: "ohlc",
            xScale: "tradingTime",
            data: makeBars(6),
            marks: [{ type: "ohlc" }],
          },
        ],
        [
          "heikinAshi",
          {
            id: "m-heikin",
            title: "heikinAshi",
            xScale: "tradingTime",
            data: makeBars(6),
            marks: [{ type: "heikinAshi" }],
          },
        ],
        [
          "volume",
          { id: "m-volume", title: "volume", data: makeBars(6), marks: [{ type: "volume" }] },
        ],
        [
          "sma",
          { id: "m-sma", title: "sma", data: lineData(12), marks: [{ type: "sma", period: 3 }] },
        ],
        [
          "ema",
          { id: "m-ema", title: "ema", data: lineData(12), marks: [{ type: "ema", period: 3 }] },
        ],
        ["vwap", { id: "m-vwap", title: "vwap", data: makeBars(6), marks: [{ type: "vwap" }] }],
        [
          "bollinger",
          {
            id: "m-bollinger",
            title: "bollinger",
            data: lineData(24),
            marks: [{ type: "bollinger", period: 10 }],
          },
        ],
        [
          "areaBand",
          {
            id: "m-areaband",
            title: "areaBand",
            data: simple.map((d) => ({ ...d, y2: d.y - 2 })),
            marks: [{ type: "areaBand" }],
          },
        ],
        [
          "confidenceBand",
          {
            id: "m-confidence",
            title: "confidenceBand",
            data: simple.map((d) => ({ ...d, y2: d.y - 2 })),
            marks: [{ type: "confidenceBand" }],
          },
        ],
        [
          "rsi",
          { id: "m-rsi", title: "rsi", data: lineData(24), marks: [{ type: "rsi", period: 8 }] },
        ],
        [
          "macd",
          {
            id: "m-macd",
            title: "macd",
            data: lineData(24),
            marks: [{ type: "macd", fast: 4, slow: 6, signal: 3 }],
          },
        ],
        [
          "drawdown",
          { id: "m-dd", title: "drawdown", data: lineData(8), marks: [{ type: "drawdown" }] },
        ],
        [
          "waterfall",
          {
            id: "m-waterfall",
            title: "waterfall",
            data: [
              { id: "a", label: "Start", x: "Start", y: 10, role: "start" },
              { id: "b", label: "Step", x: "Step", y: 4, role: "delta" },
              { id: "c", label: "End", x: "End", y: 14, role: "total" },
            ],
            marks: [{ type: "waterfall" }],
          },
        ],
        [
          "waterfallX",
          {
            id: "m-waterfallx",
            title: "waterfallX",
            data: [
              { id: "a", label: "Start", x: "Start", y: 10, role: "start" },
              { id: "b", label: "Step", x: "Step", y: -4, role: "delta" },
              { id: "c", label: "End", x: "End", y: 6, role: "total" },
            ],
            marks: [{ type: "waterfallX" }],
          },
        ],
        [
          "stackedArea",
          {
            id: "m-stackarea",
            title: "stackedArea",
            data: ["A", "B"].flatMap((seriesName) =>
              ["Q1", "Q2"].map((x) => ({
                id: `${seriesName}-${x}`,
                label: x,
                x,
                series: seriesName,
                y: 5,
              })),
            ),
            marks: [{ type: "stackedArea" }],
          },
        ],
        [
          "stackedArea100",
          {
            id: "m-stackarea100",
            title: "stackedArea100",
            data: ["A", "B"].flatMap((seriesName) =>
              ["Q1", "Q2"].map((x) => ({
                id: `${seriesName}-${x}`,
                label: x,
                x,
                series: seriesName,
                y: 5,
              })),
            ),
            marks: [{ type: "stackedArea100" }],
          },
        ],
        [
          "stackedBar100",
          {
            id: "m-stackbar100",
            title: "stackedBar100",
            data: ["A", "B"].flatMap((seriesName) =>
              ["Q1", "Q2"].map((x) => ({
                id: `${seriesName}-${x}`,
                label: x,
                x,
                series: seriesName,
                y: 5,
              })),
            ),
            marks: [{ type: "stackedBar100" }],
          },
        ],
        [
          "bullet",
          {
            id: "m-bullet",
            title: "bullet",
            data: [{ id: "a", label: "A", x: 1, y: 12, target: 10, ranges: [8, 10, 14] }],
            marks: [{ type: "bullet" }],
          },
        ],
        [
          "bulletX",
          {
            id: "m-bulletx",
            title: "bulletX",
            data: [{ id: "a", label: "A", x: "A", y: 12, target: 10, ranges: [8, 10, 14] }],
            marks: [{ type: "bulletX" }],
          },
        ],
        [
          "variance",
          {
            id: "m-variance",
            title: "variance",
            data: simple.map((d, i) => ({ ...d, y: i === 1 ? -3 : d.y })),
            marks: [{ type: "variance" }],
          },
        ],
        [
          "varianceX",
          {
            id: "m-variancex",
            title: "varianceX",
            data: simple.map((d, i) => ({ ...d, x: d.label, y: i === 1 ? -3 : d.y })),
            marks: [{ type: "varianceX" }],
          },
        ],
        [
          "fan",
          {
            id: "m-fan",
            title: "fan",
            data: simple.map((d) => ({
              ...d,
              p5: d.y - 4,
              p10: d.y - 3,
              p25: d.y - 2,
              p50: d.y,
              p75: d.y + 2,
              p90: d.y + 3,
              p95: d.y + 4,
            })),
            marks: [{ type: "fan" }],
          },
        ],
        [
          "heatmap",
          {
            id: "m-heat",
            title: "heatmap",
            data: simple.map((d) => ({ ...d, row: "Row" })),
            marks: [{ type: "heatmap" }],
          },
        ],
        [
          "treemap",
          {
            id: "m-tree",
            title: "treemap",
            data: simple.map((d) => ({
              ...d,
              group: d.id === "a" ? "G1" : "G2",
              size: d.y,
              change: d.y,
            })),
            marks: [{ type: "treemap" }],
          },
        ],
        [
          "histogram",
          {
            id: "m-hist",
            title: "histogram",
            data: simple,
            marks: [{ type: "histogram", bins: 4 }],
          },
        ],
        [
          "boxplot",
          {
            id: "m-box",
            title: "boxplot",
            data: simple.map((d) => ({ ...d, x: d.label })),
            marks: [{ type: "boxplot" }],
          },
        ],
        [
          "event",
          {
            id: "m-event",
            title: "event",
            data: simple.map((d, i) =>
              i === 1 ? { ...d, eventKind: "dividend" as const, badge: "Dividend" } : d,
            ),
            marks: [{ type: "event" }],
          },
        ],
        [
          "sparkline",
          { id: "m-spark", title: "sparkline", data: simple, marks: [{ type: "sparkline" }] },
        ],
      ];
      assert.deepStrictEqual(specs.map(([name]) => name).sort(), [...FINANCE_MARK_TYPES].sort());
      for (const [name, spec] of specs) {
        assert.strictEqual(spec.marks[0]?.type, name);
        const html = yield* renderFinanceFigure(spec);
        const { document } = parseHTML(html);
        assert.isNotNull(document.querySelector(`[data-mark="${name}"]`), name);
        assert.isNotNull(document.querySelector("[data-viz-companion]"), name);
        assertPageClean(financePage(html));
      }
    }),
  );

  it.effect("applies finance presentation options, steps, frames and cb-safe palette", () =>
    Effect.gen(function* () {
      const styled = yield* renderFinanceFigure({
        id: "stream-bridge",
        title: "Stream bridge",
        financePalette: "cb-safe",
        presentation: "stream",
        chrome: "minimal",
        cameraCorner: "bottom-right",
        animate: "reveal",
        data: [
          { id: "start", label: "FY25", x: "FY25", y: 100, role: "start" },
          { id: "a", label: "Volume", x: "Volume", y: 20, role: "delta" },
          { id: "b", label: "Price", x: "Price", y: -10, role: "delta" },
          { id: "end", label: "FY26", x: "FY26", y: 110, role: "total" },
        ],
        marks: [{ type: "waterfall" }],
        steps: [
          { label: "Start", datumCount: 1 },
          { label: "Drivers", datumCount: 3 },
          { label: "End" },
        ],
      });
      assert.include(styled, 'data-finance-palette="cb-safe"');
      assert.include(styled, 'data-pb-presentation="stream"');
      assert.include(styled, 'data-pb-chrome="minimal"');
      assert.include(styled, 'data-pb-camera-corner="bottom-right"');
      assert.include(styled, 'data-pb-chart="1"');
      assert.include(styled, 'data-pb-animate="reveal"');
      assert.include(styled, 'data-pb-step="1"');
      assert.include(styled, 'data-pb-step="2"');
      assert.include(styled, 'data-pb-step="3"');
      assertPageClean(financePage(styled));

      const framed = yield* renderFinanceFigure({
        id: "frames",
        title: "Frame scrubber",
        animate: "draw",
        data: [],
        marks: [{ type: "line" }],
        frames: [
          { id: "fy25", label: "FY25", data: [{ id: "a", label: "Q1", x: 1, y: 10 }] },
          { id: "fy26", label: "FY26", data: [{ id: "a", label: "Q1", x: 1, y: 14 }] },
        ],
      });
      assert.include(framed, '"frames"');
      assert.include(framed, "FY26");
      assert.include(framed, 'data-pb-chart="1"');
      assert.include(framed, 'data-pb-animate="draw"');
      assertPageClean(financePage(framed));
    }),
  );
});

describe("certified chart runtime, finance recipe and CLI flags", () => {
  it.effect("compiles the certified runtime byte-for-byte to the shipped bundle", () =>
    Effect.gen(function* () {
      const result = yield* Effect.promise<{ outputFiles: { text: string }[] }>(() =>
        esbuildBuild({
          absWorkingDir: REPO_ROOT,
          entryPoints: [join(UI_SRC, "viz", "chart-runtime.ts")],
          bundle: true,
          platform: "browser",
          format: "iife",
          target: "es2022",
          charset: "utf8",
          minify: true,
          mangleProps:
            /^(?:on[A-Z].*|sourceId|index|layer|pane|mark|announce|destroy|toggle|pause|reset|stop|reducedMotion|exploring|handleKey|primary|foreground|mutedForeground|monoFamily|dark|dpr|trigger|done|suffix|divisor|compactSuffix|text)$/,
          write: false,
        }),
      );
      const compiled = result.outputFiles[0]?.text.trim().replace(/<\/script/giu, "<\\/script");
      assert.isDefined(compiled);
      assert.strictEqual(compiled, PB_CHART_RUNTIME_JS);
      const digest = createHash("sha256")
        .update(compiled ?? "", "utf8")
        .digest("hex");
      assert.strictEqual(digest, PB_CHART_RUNTIME_SHA256);
      assert.strictEqual(Buffer.byteLength(compiled ?? "", "utf8"), PB_CHART_RUNTIME_BYTES);
      assert.isAtMost(PB_CHART_RUNTIME_BYTES, 40_000);
      assert.isTrue(TRUSTED_VIZ_DIGESTS.has(PB_CHART_RUNTIME_SHA256));
      assert.notMatch(compiled ?? "", /https?:\/\//u);
      assert.notMatch(compiled ?? "", /\b(?:new\s+Function|eval|fetch)\s*\(/u);
    }),
  );

  it.effect(
    "injects one certified script for multi-chart pages, deduplicates and stays idempotent",
    () =>
      Effect.gen(function* () {
        const first = yield* renderFinanceFigure({
          id: "chart-one",
          title: "Chart one",
          interactive: true,
          data: [
            { id: "start", label: "FY25", x: "FY25", y: 100, role: "start" },
            { id: "delta", label: "Volume", x: "Volume", y: 20, role: "delta" },
            { id: "end", label: "FY26", x: "FY26", y: 120, role: "total" },
          ],
          marks: [{ type: "waterfall" }],
        });
        const second = yield* renderFinanceFigure({
          id: "chart-two",
          title: "Chart two",
          interactive: true,
          data: [
            { id: "a", label: "Q1", x: 1, y: 10 },
            { id: "b", label: "Q2", x: 2, y: 14 },
          ],
          marks: [{ type: "line" }],
        });
        const page = financePage(first + second);
        const [bundled, meta] = bundle(page);
        assert.deepStrictEqual(meta.warnings, []);
        assert.strictEqual((bundled.match(/<script data-pb-viz-bundle/gu) ?? []).length, 1);
        assert.include(bundled, `data-pb-viz-sha256="${PB_CHART_RUNTIME_SHA256}"`);
        assert.strictEqual(bundle(bundled)[0], bundled);
        assertPageClean(bundled);

        const runtimeTag = `<script data-pb-viz-bundle data-pb-viz-sha256="${PB_CHART_RUNTIME_SHA256}">${PB_CHART_RUNTIME_JS}</script>`;
        const duplicated = financePage(first + second).replace(
          "</body>",
          `${runtimeTag}${runtimeTag}</body>`,
        );
        const [deduped] = bundle(duplicated);
        assert.strictEqual((deduped.match(/<script data-pb-viz-bundle/gu) ?? []).length, 1);
        assertPageClean(deduped);

        const staticPage = financePage(first, "1 pack=index archetype=report");
        const [staticBundled] = bundle(staticPage);
        assert.include(staticBundled, "data-pb-viz-bundle");
        assert.include(staticBundled, PB_CHART_RUNTIME_SHA256);
        assertPageClean(staticBundled);

        const optedOut = financePage(second, "0");
        assert.notInclude(bundle(optedOut)[0], "data-pb-viz-bundle");
      }),
  );

  it.effect("builds a local finance site recipe with no external URLs and a valid manifest", () =>
    Effect.sync(() => {
      const files = buildFinanceSiteRecipe({ title: "Q4 Finance", pack: "studio" });
      assert.deepStrictEqual([...files.keys()], ["index.html", "workbench.js", "manifest.json"]);
      for (const [name, content] of files) {
        assert.notMatch(content, /https?:\/\//iu, `${name} has an external URL`);
        assert.isAbove(content.length, 0, `${name} is empty`);
      }
      const html = files.get("index.html") ?? "";
      const script = files.get("workbench.js") ?? "";
      const manifestText = files.get("manifest.json") ?? "";
      assert.include(html, 'data-slot="viz"');
      assert.include(html, "Q4 Finance");
      assert.include(html, "data-viz-poster");
      assert.include(html, "<svg ");
      assert.include(html, "<table data-viz-companion");
      assert.include(html, "workbench.js");
      assert.include(html, "data-viz-data");
      const manifest = decodeManifest(manifestText);
      assert.strictEqual(manifest.schemaVersion, 1);
      assert.strictEqual(manifest.profile, "viz");
      assert.strictEqual(manifest.entry, "workbench.js");
      assert.strictEqual(manifest.sha256, sha256Hex(script));
      assert.strictEqual(manifest.bytes, Buffer.byteLength(script, "utf8"));
      assert.isAbove(manifest.gzipBytes, 0);
      assert.strictEqual(manifest.route, "/s/");
      assert.strictEqual(manifest.renderer, "finance-workbench");
      const moduleTag = '<script type="module" src="./workbench.js"></script>';
      assert.include(html, moduleTag);
      const inlinePage = html.replace(moduleTag, "");
      assert.notStrictEqual(inlinePage, html);
      assertPageClean(inlinePage);
      assert.deepStrictEqual(
        verifyHtml(html).errors.map((issue) => issue.code),
        ["ui-script"],
      );
    }),
  );

  it.effect("renders verified interactive slide chart pages and deck starters from the CLI", () =>
    Effect.gen(function* () {
      const chartSpec = {
        id: "cli-bridge",
        title: "FY26 bridge",
        format: { kind: "currency", currencyCode: "USD", compact: true },
        data: [
          { id: "start", label: "FY25", y: 42_000_000, role: "start" },
          { id: "vol", label: "Volume", y: 11_500_000, role: "delta" },
          { id: "cost", label: "COGS", y: -6_300_000, role: "delta" },
          { id: "end", label: "FY26", y: 47_200_000, role: "total" },
        ],
        marks: [{ type: "waterfall" }],
      };
      const chart = yield* cliRun(
        ["chart", "-", "--interactive", "--animate", "--slide", "--palette", "cb-safe", "--page"],
        JSON.stringify(chartSpec),
      );
      assert.strictEqual(chart.code, 0, chart.stderr);
      assert.include(chart.stdout, 'data-pb-chart="1"');
      assert.include(chart.stdout, 'data-pb-presentation="slide"');
      assert.include(chart.stdout, 'data-pb-aspect-ratio="16:9"');
      assert.include(chart.stdout, 'data-finance-palette="cb-safe"');
      assert.include(chart.stdout, 'data-pb-animate="auto"');
      assert.include(chart.stdout, `data-pb-viz-sha256="${PB_CHART_RUNTIME_SHA256}"`);
      assert.strictEqual((chart.stdout.match(/<script data-pb-viz-bundle/gu) ?? []).length, 1);
      assertPageClean(chart.stdout);

      const deck = yield* cliRun(["init", "-", "--deck", "--title", "Q4 Review"]);
      assert.strictEqual(deck.code, 0, deck.stderr);
      assert.include(deck.stdout, 'data-slot="deck"');
      assert.include(deck.stdout, 'data-pb-deck="1"');
      assert.include(deck.stdout, "Q4 Review");
      assert.include(deck.stdout, "interactive=viz");
      const [bundledDeck] = bundle(deck.stdout);
      assert.strictEqual((bundledDeck.match(/<script data-pb-viz-bundle/gu) ?? []).length, 1);
      assert.include(bundledDeck, `data-pb-viz-sha256="${PB_CHART_RUNTIME_SHA256}"`);
      assertPageClean(bundledDeck);
    }),
  );

  it.effect(
    "rejects unsupported facet/interactive and non-cartesian frame playback specs, preserves full audit table precision, and scopes SSR HUD to step 1",
    () =>
      Effect.gen(function* () {
        const facetData = [10, 20, 100, 200].map((y, i) => ({
          id: `f-${i}`,
          label: `Q${1 + (i % 2)}`,
          x: 1 + (i % 2),
          y,
          fx: i < 2 ? "North" : "South",
        }));
        const staticFacet = yield* renderFinanceFigure({
          id: "facet-static",
          title: "Regional revenue",
          facet: { fx: "fx" },
          data: facetData,
          marks: [{ type: "line" }],
        });
        const staticDoc = parseHTML(staticFacet).document;
        assert.lengthOf(staticDoc.querySelectorAll('[data-mark="line"] path'), 2);
        assert.include(staticDoc.querySelector("svg")?.textContent ?? "", "North");
        assert.include(staticDoc.querySelector("svg")?.textContent ?? "", "South");

        const rejectedInteractiveFacet = validatePlotSpecJson(
          JSON.stringify({
            id: "facet-live",
            title: "Regional revenue",
            interactive: true,
            facet: { fx: "fx" },
            data: facetData,
            marks: [{ type: "line" }],
          }),
        );
        assert.isFalse(rejectedInteractiveFacet.ok);

        const rejectedFinanceFacet = validatePlotSpecJson(
          JSON.stringify({
            id: "bad-facet",
            title: "Unsupported faceted candle",
            facet: { fx: "fx" },
            data: makeBars(4).map((bar, i) => ({ ...bar, fx: i < 2 ? "North" : "South" })),
            marks: [{ type: "candlestick" }],
          }),
        );
        assert.isFalse(rejectedFinanceFacet.ok);

        const rejectedHeatmapFrames = validatePlotSpecJson(
          JSON.stringify({
            id: "bad-heatmap-frames",
            title: "Unsupported heatmap frames",
            interactive: true,
            data: [],
            marks: [{ type: "heatmap" }],
            frames: [
              {
                id: "f1",
                label: "F1",
                data: [{ id: "a", label: "Q1", x: "Q1", row: "Sales", y: 20 }],
              },
              {
                id: "f2",
                label: "F2",
                data: [{ id: "a", label: "Q1", x: "Q1", row: "Sales", y: 200 }],
              },
            ],
          }),
        );
        assert.isFalse(rejectedHeatmapFrames.ok);

        const auditHtml = yield* renderFinanceFigure({
          id: "audit-exact",
          title: "Exact audit values",
          xScale: "time",
          format: { kind: "currency", currencyCode: "USD", compact: true, decimals: 1 },
          data: [
            {
              id: "d1",
              label: "Day 1",
              x: "2026-01-02",
              y: 1_234_567.89,
              open: 1_234_560,
              high: 1_234_570,
              low: 1_234_555,
              close: 1_234_567.89,
              volume: 1_234_567,
            },
            {
              id: "d2",
              label: "Day 2",
              x: "2026-01-03",
              y: 1.2e-7,
              open: 1.2e-7,
              high: 1.2e-7,
              low: 1.2e-7,
              close: 1.2e-7,
              volume: 987,
            },
          ],
          marks: [{ type: "candlestick" }],
        });
        const auditText =
          parseHTML(auditHtml).document.querySelector("[data-viz-companion]")?.textContent ?? "";
        assert.include(auditText, "$1,234,567.89");
        assert.include(auditText, "$0.00000012");
        assert.include(auditText, "1,234,567");
        assert.notInclude(auditText, "$1.23M");

        const dualAuditHtml = yield* renderFinanceFigure({
          id: "audit-dual",
          title: "Price vs Yield",
          format: { kind: "currency", currencyCode: "USD" },
          yRight: { label: "Yield", format: { kind: "percent" } },
          data: [
            { id: "p1", label: "Q1", x: 1, y: 40, series: "Price" },
            { id: "y1", label: "Q1", x: 1, y: 4, series: "Yield" },
          ],
          marks: [
            { type: "line", series: "Price" },
            { type: "line", series: "Yield", axis: "right" },
          ],
        });
        const dualRows = [
          ...parseHTML(dualAuditHtml).document.querySelectorAll("[data-viz-companion] tbody tr"),
        ].map((row) => row.textContent ?? "");
        assert.include(dualRows[0] ?? "", "$40.00");
        assert.include(dualRows[1] ?? "", "4%");
        assert.notInclude(dualRows[1] ?? "", "$4");

        const stagedSeriesHtml = yield* renderFinanceFigure({
          id: "staged-series",
          title: "Actual vs Forecast",
          interactive: true,
          xScale: "time",
          marks: [
            { type: "line", series: "Actual" },
            { type: "line", series: "Forecast" },
          ],
          data: [
            { id: "a1", label: "M1", x: "2026-01-01", y: 10, series: "Actual" },
            { id: "f1", label: "M1", x: "2026-01-01", y: 100, series: "Forecast" },
            { id: "a2", label: "M2", x: "2026-02-01", y: 40, series: "Actual" },
            { id: "f2", label: "M2", x: "2026-02-01", y: 400, series: "Forecast" },
          ],
          steps: [{ marks: [0] }, { marks: [0, 1] }],
        });
        const stagedHud =
          parseHTML(stagedSeriesHtml).document.querySelector("[data-pb-hud]")?.textContent ?? "";
        assert.include(stagedHud, "Actual");
        assert.notInclude(stagedHud, "Forecast");
        assert.notInclude(stagedHud, "400");

        const stagedVolHtml = yield* renderFinanceFigure({
          id: "staged-vol",
          title: "Price then Volume",
          interactive: true,
          xScale: "time",
          marks: [{ type: "candlestick" }],
          subPanes: [{ type: "volume" }],
          data: makeBars(3),
          steps: [{ marks: [0] }, { subPanes: [0] }],
        });
        const volHud =
          parseHTML(stagedVolHtml).document.querySelector("[data-pb-hud]")?.textContent ?? "";
        assert.notInclude(volHud, "Volume");

        const rebasedDualHtml = yield* renderFinanceFigure({
          id: "rebased-dual",
          title: "Rebased Price vs Yield",
          interactive: true,
          xScale: "time",
          normalize: "percentChange",
          format: { kind: "currency", currencyCode: "USD" },
          yRight: { label: "Yield", format: { kind: "percent", scale: "ratio" } },
          data: [
            { id: "p1", label: "M1", x: "2026-01-01", y: 10, series: "Price" },
            { id: "y1", label: "M1", x: "2026-01-01", y: 0.02, series: "Yield" },
            { id: "p2", label: "M2", x: "2026-02-01", y: 40, series: "Price" },
            { id: "y2", label: "M2", x: "2026-02-01", y: 0.04, series: "Yield" },
          ],
          marks: [
            { type: "line", series: "Price" },
            { type: "line", series: "Yield", axis: "right" },
          ],
        });
        assert.include(rebasedDualHtml, "+100.00%");
        assert.notInclude(rebasedDualHtml, "10,000%");
        const rebasedDualHud =
          parseHTML(rebasedDualHtml).document.querySelector("[data-pb-hud]")?.textContent ?? "";
        assert.include(rebasedDualHud, "+100.00%");
        assert.notInclude(rebasedDualHud, "+0.04%");

        const extremeAuditHtml = yield* renderFinanceFigure({
          id: "audit-extreme",
          title: "Extreme precision",
          format: { kind: "currency", currencyCode: "USD", compact: true, decimals: 1 },
          data: [
            { id: "big", label: "Global", x: 1, y: Number("123456789012345.62") },
            { id: "tiny", label: "Tiny", x: 2, y: 1.2e-101 },
          ],
          marks: [{ type: "line" }],
        });
        const extremeAuditText =
          parseHTML(extremeAuditHtml).document.querySelector("[data-viz-companion]")?.textContent ??
          "";
        assert.include(extremeAuditText, "$123,456,789,012,345.62");
        assert.include(extremeAuditText, `$0.${"0".repeat(100)}12`);

        const prefixStepHtml = yield* renderFinanceFigure({
          id: "prefix-step",
          title: "Prefix then series",
          interactive: true,
          xScale: "time",
          marks: [
            { type: "line", series: "Actual" },
            { type: "line", series: "Forecast" },
          ],
          data: [
            { id: "a1", label: "Jan", x: "2026-01-01", y: 10, series: "Actual" },
            { id: "f1", label: "Jan", x: "2026-01-01", y: 100, series: "Forecast" },
            { id: "a2", label: "Feb", x: "2026-02-01", y: 20, series: "Actual" },
            { id: "f2", label: "Feb", x: "2026-02-01", y: 200, series: "Forecast" },
          ],
          steps: [
            { marks: [0], datumCount: 2 },
            { marks: [0, 1], datumCount: 4 },
          ],
        });
        const prefixHud =
          parseHTML(prefixStepHtml).document.querySelector("[data-pb-hud]")?.textContent ?? "";
        assert.include(prefixHud, "2026-01-01");
        assert.notInclude(prefixHud, "2026-02-01");

        for (const unsupported of ["event", "heikinAshi", "ohlc", "area", "volume"] as const) {
          const bad = validatePlotSpecJson(
            JSON.stringify({
              id: `bad-frame-${unsupported}`,
              title: "Unsupported frame mark",
              interactive: true,
              data: [],
              marks: [{ type: unsupported }],
              frames: [
                { id: "f1", label: "F1", data: makeBars(2) },
                { id: "f2", label: "F2", data: makeBars(2) },
              ],
            }),
          );
          assert.isFalse(bad.ok, unsupported);
        }

        const horizNormHtml = yield* renderFinanceFigure({
          id: "horiz-norm",
          title: "Horizontal normalized",
          interactive: true,
          normalize: "percentChange",
          data: [
            { id: "a", label: "Base", x: 2, y: 100 },
            { id: "b", label: "YoY", x: 1, y: 150 },
            { id: "c", label: "Now", x: 3, y: 120 },
          ],
          marks: [{ type: "barX" }],
        });
        assert.include(
          parseHTML(horizNormHtml).document.querySelector("[data-pb-hud]")?.textContent ?? "",
          "+20.00%",
        );

        const refStepHtml = yield* renderFinanceFigure({
          id: "ref-step",
          title: "Step with ruleY",
          interactive: true,
          xScale: "time",
          marks: [
            { type: "line", series: "Actual" },
            { type: "line", series: "Forecast" },
            { type: "ruleY", value: 25, label: "Goal" },
          ],
          data: [
            { id: "a1", label: "Jan", x: "2026-01-01", y: 10, series: "Actual" },
            { id: "f1", label: "Jan", x: "2026-01-01", y: 100, series: "Forecast" },
          ],
          steps: [
            { marks: [0, 2], datumCount: 2 },
            { marks: [0, 1, 2], datumCount: 2 },
          ],
        });
        assert.notInclude(
          parseHTML(refStepHtml).document.querySelector("[data-pb-hud]")?.textContent ?? "",
          "Forecast",
        );

        const explicitStepHtml = yield* renderFinanceFigure({
          id: "explicit-step",
          title: "Explicit mark step",
          interactive: true,
          xScale: "time",
          marks: [
            { type: "line", series: "Actual", step: 1 },
            { type: "line", series: "Forecast", step: 2 },
          ],
          data: [
            { id: "a1", label: "Jan", x: "2026-01-01", y: 10, series: "Actual" },
            { id: "f1", label: "Jan", x: "2026-01-01", y: 100, series: "Forecast" },
          ],
          steps: [{ datumCount: 2 }, { datumCount: 2 }],
        });
        assert.notInclude(
          parseHTML(explicitStepHtml).document.querySelector("[data-pb-hud]")?.textContent ?? "",
          "Forecast",
        );

        const badGroupedBarFrames = validatePlotSpecJson(
          JSON.stringify({
            id: "bad-bar-frames",
            title: "Grouped bars",
            interactive: true,
            data: [],
            marks: [{ type: "bar" }],
            frames: [
              {
                id: "f1",
                label: "F1",
                data: [
                  { id: "a", label: "Jan", x: "Jan", y: 20, series: "Actual" },
                  { id: "b", label: "Jan", x: "Jan", y: 50, series: "Budget" },
                ],
              },
              {
                id: "f2",
                label: "F2",
                data: [
                  { id: "a", label: "Jan", x: "Jan", y: 30, series: "Actual" },
                  { id: "b", label: "Jan", x: "Jan", y: 60, series: "Budget" },
                ],
              },
            ],
          }),
        );
        assert.isFalse(badGroupedBarFrames.ok);

        const badLogXFrames = validatePlotSpecJson(
          JSON.stringify({
            id: "bad-logx-frames",
            title: "Log X frames",
            interactive: true,
            xScale: "log",
            data: [],
            marks: [{ type: "line" }],
            frames: [
              {
                id: "f1",
                label: "F1",
                data: [
                  { id: "a", label: "1", x: 1, y: 10 },
                  { id: "b", label: "10", x: 10, y: 20 },
                ],
              },
              {
                id: "f2",
                label: "F2",
                data: [
                  { id: "a", label: "1", x: 1, y: 20 },
                  { id: "b", label: "10", x: 10, y: 40 },
                ],
              },
            ],
          }),
        );
        assert.isFalse(badLogXFrames.ok);

        const badWeightedScatterFrames = validatePlotSpecJson(
          JSON.stringify({
            id: "bad-scatter-frames",
            title: "Weighted scatter frames",
            interactive: true,
            data: [],
            marks: [{ type: "scatter" }],
            frames: [
              { id: "f1", label: "F1", data: [{ id: "a", label: "A", x: 1, y: 10, size: 16 }] },
              { id: "f2", label: "F2", data: [{ id: "a", label: "A", x: 1, y: 20, size: 64 }] },
            ],
          }),
        );
        assert.isFalse(badWeightedScatterFrames.ok);

        const emptyStepHud = yield* renderFinanceFigure({
          id: "empty-step-hud",
          title: "Target then forecast",
          interactive: true,
          marks: [
            { type: "ruleY", value: 25, label: "Goal" },
            { type: "line", series: "Forecast", step: 2 },
          ],
          data: [{ id: "a", label: "Now", x: 1, y: 120, series: "Forecast" }],
          steps: [{ marks: [0] }, { marks: [0, 1] }],
        });
        assert.strictEqual(
          parseHTML(emptyStepHud).document.querySelector("[data-pb-hud]")?.textContent,
          "",
        );

        const markOnlyStepHud = yield* renderFinanceFigure({
          id: "mark-only-step",
          title: "Explicit mark step without steps array",
          interactive: true,
          marks: [
            { type: "line", series: "Actual", step: 1 },
            { type: "line", series: "Forecast", step: 2 },
          ],
          data: [
            { id: "a", label: "Jan", x: 1, y: 40, series: "Actual" },
            { id: "f", label: "Jan", x: 1, y: 400, series: "Forecast" },
          ],
        });
        const markOnlyText =
          parseHTML(markOnlyStepHud).document.querySelector("[data-pb-hud]")?.textContent ?? "";
        assert.include(markOnlyText, "Actual");
        assert.notInclude(markOnlyText, "Forecast");

        const groupedBarX = yield* renderFinanceFigure({
          id: "grouped-barx-norm",
          title: "Grouped barX shared order",
          interactive: true,
          normalize: "percentChange",
          marks: [{ type: "barX" }],
          data: [
            { id: "a1", label: "Base", x: 2, y: 100, series: "Actual" },
            { id: "a2", label: "YoY", x: 1, y: 130, series: "Actual" },
            { id: "a3", label: "Now", x: 3, y: 110, series: "Actual" },
            { id: "f2", label: "YoY", x: 1, y: 150, series: "Forecast" },
            { id: "f1", label: "Base", x: 2, y: 100, series: "Forecast" },
            { id: "f3", label: "Now", x: 3, y: 120, series: "Forecast" },
          ],
        });
        assert.include(
          parseHTML(groupedBarX).document.querySelector("[data-pb-hud]")?.textContent ?? "",
          "+20.00%",
        );

        const typedOrdinalBarX = yield* renderFinanceFigure({
          id: "typed-ordinal-barx",
          title: "Typed ordinal keys",
          interactive: true,
          normalize: "percentChange",
          marks: [{ type: "barX" }],
          data: [
            { id: "a1", label: "Num1", x: 1, y: 100, series: "Actual" },
            { id: "a2", label: "Str1", x: "1", y: 130, series: "Actual" },
            { id: "a3", label: "Now", x: "3", y: 110, series: "Actual" },
            { id: "f2", label: "Str1", x: "1", y: 150, series: "Forecast" },
            { id: "f1", label: "Num1", x: 1, y: 100, series: "Forecast" },
            { id: "f3", label: "Now", x: "3", y: 120, series: "Forecast" },
          ],
        });
        assert.include(
          parseHTML(typedOrdinalBarX).document.querySelector("[data-pb-hud]")?.textContent ?? "",
          "+20.00%",
        );

        const explicitVolPane = yield* renderFinanceFigure({
          id: "explicit-vol-pane",
          title: "Explicit volume pane step",
          interactive: true,
          xScale: "time",
          marks: [{ type: "candlestick" }],
          subPanes: [{ type: "volume", step: 2 }],
          data: makeBars(3),
        });
        assert.notInclude(
          parseHTML(explicitVolPane).document.querySelector("[data-pb-hud]")?.textContent ?? "",
          "Volume",
        );

        const candleAndBench = yield* renderFinanceFigure({
          id: "candle-and-bench",
          title: "Candle + Bench line",
          interactive: true,
          normalize: "percentChange",
          marks: [
            { type: "candlestick", series: "OHLC" },
            { type: "line", series: "Bench" },
          ],
          data: [
            {
              id: "o1",
              label: "Q1",
              x: 1,
              y: 10,
              open: 10,
              high: 30,
              low: 10,
              close: 30,
              series: "OHLC",
            },
            {
              id: "o2",
              label: "Q2",
              x: 2,
              y: 30,
              open: 10,
              high: 30,
              low: 10,
              close: 10,
              series: "OHLC",
            },
            {
              id: "b1",
              label: "Q1",
              x: 1,
              y: 10,
              open: 10,
              high: 30,
              low: 10,
              close: 30,
              series: "Bench",
            },
            {
              id: "b2",
              label: "Q2",
              x: 2,
              y: 30,
              open: 10,
              high: 30,
              low: 10,
              close: 10,
              series: "Bench",
            },
          ],
        });
        const benchHud =
          parseHTML(candleAndBench).document.querySelector("[data-pb-hud]")?.textContent ?? "";
        assert.include(benchHud, "+200.00%");
        assert.notInclude(benchHud, "−66.67%");

        const showVolWithStepPane = yield* renderFinanceFigure({
          id: "showvol-step-pane",
          title: "showVolume with step-2 explicit pane",
          interactive: true,
          xScale: "time",
          marks: [{ type: "candlestick", showVolume: true }],
          subPanes: [{ type: "volume", step: 2 }],
          data: makeBars(3),
        });
        assert.notInclude(
          parseHTML(showVolWithStepPane).document.querySelector("[data-pb-hud]")?.textContent ?? "",
          "Volume",
        );

        const stagedVolMark = yield* renderFinanceFigure({
          id: "staged-vol-mark",
          title: "Staged volume mark",
          interactive: true,
          xScale: "time",
          marks: [{ type: "candlestick" }, { type: "volume", step: 2 }],
          data: makeBars(3),
        });
        assert.notInclude(
          parseHTML(stagedVolMark).document.querySelector("[data-pb-hud]")?.textContent ?? "",
          "Volume",
        );

        const incompleteOhlcBench = yield* renderFinanceFigure({
          id: "incomplete-ohlc-bench",
          title: "Unscoped candle + incomplete OHLC bench",
          interactive: true,
          normalize: "percentChange",
          marks: [{ type: "candlestick" }, { type: "line", series: "Bench" }],
          data: [
            {
              id: "o1",
              label: "Q1",
              x: 1,
              y: 10,
              open: 10,
              high: 30,
              low: 10,
              close: 30,
              series: "OHLC",
            },
            {
              id: "o2",
              label: "Q2",
              x: 2,
              y: 30,
              open: 10,
              high: 30,
              low: 10,
              close: 10,
              series: "OHLC",
            },
            { id: "b1", label: "Q1", x: 1, y: 10, close: 30, series: "Bench" },
            { id: "b2", label: "Q2", x: 2, y: 30, close: 10, series: "Bench" },
          ],
        });
        assert.include(
          parseHTML(incompleteOhlcBench).document.querySelector("[data-pb-hud]")?.textContent ?? "",
          "+200.00%",
        );

        const scopedVolOther = yield* renderFinanceFigure({
          id: "scoped-vol-other",
          title: "Scoped volume other series",
          interactive: true,
          xScale: "time",
          marks: [
            { type: "candlestick", series: "Bench" },
            { type: "volume", series: "Other" },
            { type: "volume", series: "Bench", step: 2 },
          ],
          data: [
            ...makeBars(2).map((d) => ({ ...d, id: `o-${d.id}`, series: "Other" })),
            ...makeBars(2).map((d) => ({ ...d, id: `b-${d.id}`, series: "Bench" })),
          ],
        });
        assert.notInclude(
          parseHTML(scopedVolOther).document.querySelector("[data-pb-hud]")?.textContent ?? "",
          "Volume",
        );

        const annualBand = yield* renderFinanceFigure({
          id: "annual-band-time",
          title: "Annual time bandX",
          xScale: "time",
          marks: [{ type: "dot" }, { type: "bandX", range: [2026, 2027], label: "Target" }],
          data: [
            { id: "a", label: "2025", x: 2025, y: 10 },
            { id: "b", label: "2026", x: 2026, y: 30 },
          ],
        });
        const bandRect = parseHTML(annualBand).document.querySelector('[data-mark="bandX"] rect');
        assert.isAbove(Number(bandRect?.getAttribute("width") ?? 0), 100);

        const incompleteCandleBase = yield* renderFinanceFigure({
          id: "incomplete-candle-base",
          title: "Complete OHLC base",
          interactive: true,
          normalize: "percentChange",
          marks: [{ type: "candlestick" }],
          data: [
            { id: "q0", label: "Q0", x: 0, y: 90, close: 90 },
            { id: "q1", label: "Q1", x: 10, y: 100, open: 100, high: 115, low: 95, close: 100 },
            { id: "q2", label: "Q2", x: 20, y: 110, open: 100, high: 115, low: 95, close: 110 },
          ],
        });
        const icHud =
          parseHTML(incompleteCandleBase).document.querySelector("[data-pb-hud]")?.textContent ??
          "";
        assert.include(icHud, "+10.00%");
        assert.notInclude(icHud, "+22.22%");

        const unscopedCandleStep = yield* renderFinanceFigure({
          id: "unscoped-candle-step",
          title: "Unscoped candle step filter",
          interactive: true,
          marks: [{ type: "candlestick" }, { type: "line", series: "Bench", step: 2 }],
          data: [
            {
              id: "o1",
              label: "Q1",
              x: 10,
              y: 10,
              open: 10,
              high: 30,
              low: 10,
              close: 30,
              series: "OHLC",
            },
            { id: "b1", label: "Q3 forecast", x: 30, y: 71, series: "Bench" },
          ],
        });
        const ucHud =
          parseHTML(unscopedCandleStep).document.querySelector("[data-pb-hud]")?.textContent ?? "";
        assert.include(ucHud, "Q1");
        assert.notInclude(ucHud, "Q3 forecast");
      }),
  );
});
