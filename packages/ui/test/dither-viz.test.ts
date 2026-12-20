/** Wave 3 Slice 3B: Tier-1 SVG/CSS visualization helpers and editorial dither patterns. */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { bundle } from "../src/bundler.ts";
import {
  BAYER_4X4,
  BAYER_8X8,
  DITHER_STYLES,
  DitherOptionsSchema,
  DitherStyleSchema,
  bayerMask,
  bayerThreshold,
  ditherDataAttrs,
  svgDitherPattern,
} from "../src/dither.ts";
import type { DitherOptions, DitherStyle } from "../src/dither.ts";
import { verifyHtml } from "../src/verify.ts";
import {
  BarSeriesItemSchema,
  DotPlotRowSchema,
  renderDitheredBarChart,
  renderDotStemPlot,
} from "../src/viz-tier1.ts";
import type {
  BarSeriesItem,
  DitheredBarChartOptions,
  DotPlotRow,
  DotStemPlotOptions,
} from "../src/viz-tier1.ts";

const decodeStyle = Schema.decodeUnknownSync(DitherStyleSchema);
const decodeDitherOptions = Schema.decodeUnknownSync(DitherOptionsSchema);
const decodeDotRow = Schema.decodeUnknownSync(DotPlotRowSchema);
const decodeBarItem = Schema.decodeUnknownSync(BarSeriesItemSchema);
const decodeDitherOption = Schema.decodeUnknownOption(DitherOptionsSchema);
const decodeDotRowOption = Schema.decodeUnknownOption(DotPlotRowSchema);
const decodeBarItemOption = Schema.decodeUnknownOption(BarSeriesItemSchema);

const flat = <A>(matrix: ReadonlyArray<ReadonlyArray<A>>): ReadonlyArray<A> => matrix.flat();

const countMasks = (mask: ReadonlyArray<ReadonlyArray<boolean>>): number =>
  flat(mask).filter((cell) => cell).length;

describe("canonical dither ranks and Bayer thresholds", () => {
  it.effect("publishes the exact 4x4 and recursively derived 8x8 Bayer rank matrices", () =>
    Effect.sync(() => {
      const styles: ReadonlyArray<DitherStyle> = DITHER_STYLES;
      assert.deepStrictEqual(styles, ["lattice", "bayer4", "bayer8", "halftone"]);
      for (const style of styles) assert.strictEqual(decodeStyle(style), style);

      assert.deepStrictEqual(BAYER_4X4, [
        [0, 8, 2, 10],
        [12, 4, 14, 6],
        [3, 11, 1, 9],
        [15, 7, 13, 5],
      ]);
      const ranks4 = [...flat(BAYER_4X4)].sort((a, b) => a - b);
      assert.deepStrictEqual(
        ranks4,
        Array.from({ length: 16 }, (_, index) => index),
      );

      const ranks8 = [...flat(BAYER_8X8)].sort((a, b) => a - b);
      assert.deepStrictEqual(
        ranks8,
        Array.from({ length: 64 }, (_, index) => index),
      );
      assert.strictEqual(BAYER_8X8.length, 8);
      for (let y = 0; y < 8; y++) {
        const row = BAYER_8X8[y] ?? [];
        assert.strictEqual(row.length, 8);
        for (let x = 0; x < 8; x++) {
          const base = BAYER_4X4[y % 4]?.[x % 4] ?? 0;
          const offset = y < 4 ? (x < 4 ? 0 : 2) : x < 4 ? 3 : 1;
          assert.strictEqual(row[x], base * 4 + offset);
        }
      }
    }),
  );

  it.effect("thresholds are monotonic and equal (rank + 0.5) / N squared", () =>
    Effect.sync(() => {
      const sizes: ReadonlyArray<4 | 8> = [4, 8];
      for (const size of sizes) {
        for (let rank = 0; rank < size * size; rank++) {
          assert.strictEqual(bayerThreshold(rank, size), (rank + 0.5) / (size * size));
          if (rank > 0) {
            assert.isAbove(bayerThreshold(rank, size), bayerThreshold(rank - 1, size));
          }
        }
      }
    }),
  );

  it.effect("masks cover edge densities 0, 0.5 and 1 and match per-cell thresholds", () =>
    Effect.sync(() => {
      for (const size of [4, 8] as const) {
        const zero = bayerMask(size, 0);
        const half = bayerMask(size, 0.5);
        const full = bayerMask(size, 1);
        assert.strictEqual(zero.length, size);
        assert.strictEqual(countMasks(zero), 0);
        assert.strictEqual(countMasks(half), (size * size) / 2);
        assert.strictEqual(countMasks(full), size * size);
        assert.strictEqual(countMasks(bayerMask(size, -1)), 0);
        assert.strictEqual(countMasks(bayerMask(size, 2)), size * size);

        const matrix = size === 4 ? BAYER_4X4 : BAYER_8X8;
        for (let y = 0; y < size; y++) {
          for (let x = 0; x < size; x++) {
            const rank = matrix[y]?.[x] ?? 0;
            assert.strictEqual(half[y]?.[x], bayerThreshold(rank, size) <= 0.5);
          }
        }
      }
    }),
  );
});

describe("dither options, SVG patterns and data attributes", () => {
  it.effect("validates DitherOptionsSchema and rejects out-of-range density or pitch", () =>
    Effect.sync(() => {
      const options: DitherOptions = decodeDitherOptions({
        style: "bayer4",
        id: "ink",
        density: 0.5,
      });
      assert.strictEqual(options.style, "bayer4");
      assert.isTrue(
        Option.isSome(
          decodeDitherOption({
            style: "halftone",
            id: "dots",
            density: 1,
            pitch: 6,
            ink: "var(--viz-2)",
          }),
        ),
      );
      for (const invalid of [
        { style: "noise", id: "a", density: 0.5 },
        { style: "lattice", id: "a", density: -0.1 },
        { style: "lattice", id: "a", density: 1.1 },
        { style: "lattice", id: "a", density: 0.5, pitch: 0 },
      ]) {
        assert.isTrue(Option.isNone(decodeDitherOption(invalid)));
      }
    }),
  );

  it.effect("emits all four pattern styles with deterministic geometry and defaults", () =>
    Effect.sync(() => {
      const lattice = svgDitherPattern({ style: "lattice", id: "lat", density: 0.25 });
      assert.include(
        lattice,
        '<pattern id="lat" width="4" height="4" patternUnits="userSpaceOnUse">',
      );
      assert.include(lattice, '<circle cx="2" cy="2" r="1" fill="currentColor"/>');
      assert.include(lattice, "</pattern>");
      const latticeFull = svgDitherPattern({ style: "lattice", id: "lat", density: 1 });
      assert.include(latticeFull, 'r="2"');

      const bayer4 = svgDitherPattern({ style: "bayer4", id: "b4", density: 0.5 });
      assert.include(
        bayer4,
        '<pattern id="b4" width="4" height="4" patternUnits="userSpaceOnUse">',
      );
      assert.include(bayer4, "M0 0h1v1h-1Z");
      assert.strictEqual(bayer4.match(/M/gu)?.length, 8);
      assert.notInclude(svgDitherPattern({ style: "bayer4", id: "b4", density: 0 }), "<path");
      assert.strictEqual(
        svgDitherPattern({ style: "bayer4", id: "b4", density: 1 }).match(/M/gu)?.length,
        16,
      );
      const scaledBayer4 = svgDitherPattern({
        style: "bayer4",
        id: "b4-scaled",
        density: 1,
        pitch: 8,
      });
      assert.include(scaledBayer4, 'width="8" height="8"');
      assert.include(scaledBayer4, "M0 0h2v2h-2Z");

      const bayer8 = svgDitherPattern({
        style: "bayer8",
        id: "b8",
        density: 0.5,
        ink: "var(--viz-3)",
      });
      assert.include(
        bayer8,
        '<pattern id="b8" width="8" height="8" patternUnits="userSpaceOnUse">',
      );
      assert.include(bayer8, 'fill="var(--viz-3)"');
      assert.strictEqual(bayer8.match(/M/gu)?.length, 32);
      assert.strictEqual(
        svgDitherPattern({ style: "bayer8", id: "b8", density: 1 }).match(/M/gu)?.length,
        64,
      );

      const halftone = svgDitherPattern({ style: "halftone", id: "ht", density: 0.25 });
      assert.include(
        halftone,
        '<pattern id="ht" width="4" height="4" patternUnits="userSpaceOnUse">',
      );
      assert.strictEqual(halftone.match(/<circle\b/gu)?.length, 5);
      assert.include(halftone, 'cx="0" cy="0"');
      assert.include(halftone, 'cx="2" cy="2" r="1"');
    }),
  );

  it.effect("escapes untrusted ids and ink in pattern markup", () =>
    Effect.sync(() => {
      const escaped = svgDitherPattern({
        style: "lattice",
        id: 'p"><script>alert(1)</script>',
        density: 0.5,
        ink: '"><img src=x onerror=alert(1)>',
      });
      assert.include(escaped, 'id="p&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
      assert.include(escaped, "&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
      assert.notInclude(escaped, "<script");
      assert.notInclude(escaped, "<img");
      assert.notInclude(escaped, '" onerror=');
    }),
  );

  it.effect("emits canonical data-dither attributes with optional overrides", () =>
    Effect.sync(() => {
      assert.strictEqual(ditherDataAttrs({ style: "lattice" }), 'data-dither="lattice"');
      assert.strictEqual(
        ditherDataAttrs({ style: "bayer8", density: 0.5, pitch: 6, ink: '"x"' }),
        'data-dither="bayer8" data-dither-density="0.5" data-dither-pitch="6" data-dither-ink="&quot;x&quot;"',
      );
    }),
  );
});

describe("Tier-1 dot-stem and dithered bar charts", () => {
  it.effect("validates dot and bar row schemas with 1..8 series indices", () =>
    Effect.sync(() => {
      const dot: DotPlotRow = decodeDotRow({
        id: "row-a",
        label: "A",
        value: 12,
        accent: true,
        seriesIndex: 8,
      });
      assert.strictEqual(dot.seriesIndex, 8);
      const bar: BarSeriesItem = decodeBarItem({
        id: "bar-b",
        label: "B",
        value: 4,
        dither: "bayer8",
        ditherDensity: 0.25,
        seriesIndex: 3,
      });
      assert.strictEqual(bar.dither, "bayer8");

      assert.isTrue(
        Option.isNone(
          decodeDotRowOption({
            id: "row-a",
            label: "A",
            value: 1,
            seriesIndex: 0,
          }),
        ),
      );
      assert.isTrue(
        Option.isNone(
          decodeDotRowOption({
            id: "row-a",
            label: "A",
            value: 1,
            seriesIndex: 9,
          }),
        ),
      );
      assert.isTrue(
        Option.isNone(
          decodeBarItemOption({
            id: "bar-b",
            label: "B",
            value: 1,
            dither: "noise",
          }),
        ),
      );
      assert.isTrue(
        Option.isNone(
          decodeBarItemOption({
            id: "bar-b",
            label: "B",
            value: 1,
            ditherDensity: 1.5,
          }),
        ),
      );
    }),
  );

  it.effect("renders a directly labeled dot-stem plot with links, accents and companion rows", () =>
    Effect.sync(() => {
      const rows: ReadonlyArray<DotPlotRow> = [
        {
          id: "alpha",
          label: "Alpha <1>",
          value: 80,
          displayValue: "80 ms",
          href: "https://example.com/a",
          title: "Open alpha",
          seriesIndex: 2,
        },
        { id: "beta", label: "Beta & Co", value: 40, accent: true, seriesIndex: 3 },
        {
          id: "gamma",
          label: "Gamma",
          value: 0,
          displayValue: "0",
          href: "javascript:alert(1)",
        },
        { id: "delta", label: "Delta", value: 20, seriesIndex: 4 },
      ];
      const options: DotStemPlotOptions = {
        id: "dot-plot",
        title: "Dot <Plot>",
        caption: "Values",
        unit: "ms",
        maxValue: 100,
        rows,
      };
      const html = renderDotStemPlot(options);
      assert.include(html, '<figure data-slot="viz" data-viz-tier="1" id="dot-plot">');
      assert.include(
        html,
        '<figcaption id="dot-plot-caption">Dot &lt;Plot&gt; <span>Values</span></figcaption>',
      );
      assert.include(html, '<svg xmlns="http://www.w3.org/2000/svg"');
      assert.include(html, 'role="img"');
      assert.include(
        html,
        '<div data-viz-companion-wrap style="position:absolute;width:1px;height:1px;',
      );
      assert.include(html, "<table data-viz-companion>");
      assert.include(html, 'title="Open alpha" tabindex="-1">Alpha &lt;1&gt;</a>');
      assert.include(html, "var(--viz-2)");
      assert.include(html, "var(--primary)");
      assert.include(html, "var(--viz-4)");
      for (const id of ["alpha", "beta", "gamma", "delta"]) {
        assert.include(html, `data-viz-id="${id}"`);
      }
      assert.strictEqual(html.match(/data-viz-id="alpha"/gu)?.length, 2);
      assert.include(
        html,
        'href="https://example.com/a" target="_blank" rel="noopener noreferrer" title="Open alpha"',
      );
      assert.include(html, "Alpha &lt;1&gt;");
      assert.include(html, "Beta &amp; Co");
      assert.include(html, "80 ms");
      assert.notInclude(html, "javascript:");
      assert.notInclude(html, "<script");
      assert.notInclude(html, "onerror=");
    }),
  );

  it.effect(
    "renders dithered bars with defs patterns, color tokens, links and companion rows",
    () =>
      Effect.sync(() => {
        const rows: ReadonlyArray<BarSeriesItem> = [
          {
            id: "one",
            label: "One <x>",
            value: 120,
            displayValue: "120 GB",
            dither: "bayer4",
            ditherDensity: 0.5,
            href: "https://example.com/one",
            title: "Open one",
            seriesIndex: 1,
          },
          {
            id: "two",
            label: "Two",
            value: 80,
            dither: "bayer8",
            ditherDensity: 0.75,
            href: "https://example.com/two",
            seriesIndex: 2,
          },
          {
            id: "three",
            label: "Three",
            value: 60,
            href: "javascript:alert(1)",
            seriesIndex: 3,
          },
        ];
        const options: DitheredBarChartOptions = {
          id: "bar-chart",
          title: "Storage",
          caption: "By share",
          unit: "GB",
          maxValue: 120,
          dither: "halftone",
          rows,
        };
        const html = renderDitheredBarChart(options);
        assert.include(html, '<figure data-slot="viz" data-viz-tier="1" id="bar-chart">');
        assert.include(html, "<defs>");
        assert.include(
          html,
          '<pattern id="bar-chart-pattern-0-one" width="4" height="4" patternUnits="userSpaceOnUse">',
        );
        assert.include(html, 'fill="var(--viz-1)"');
        assert.include(html, 'fill="var(--viz-2)"');
        assert.include(html, 'fill="var(--viz-3)"');
        assert.include(html, 'fill="url(#bar-chart-pattern-0-one)"');
        assert.include(html, 'data-dither="bayer4"');
        assert.include(html, 'data-dither="bayer8"');
        assert.include(html, 'data-dither="halftone"');
        assert.include(html, 'data-dither-density="0.5"');
        assert.include(html, 'data-dither-ink="var(--viz-1)"');
        assert.include(
          html,
          '<div data-viz-companion-wrap style="position:absolute;width:1px;height:1px;',
        );
        assert.include(html, "<table data-viz-companion>");
        assert.include(html, 'title="Open one" tabindex="-1">One &lt;x&gt;</a>');
        for (const id of ["one", "two", "three"]) {
          assert.include(html, `data-viz-id="${id}"`);
        }
        assert.strictEqual(html.match(/data-viz-id="one"/gu)?.length, 2);
        assert.include(
          html,
          'href="https://example.com/one" target="_blank" rel="noopener noreferrer" title="Open one"',
        );
        assert.include(html, "One &lt;x&gt;");
        assert.notInclude(html, "javascript:");
        assert.notInclude(html, "<script");
        assert.notInclude(html, "onerror=");

        const dotId = renderDitheredBarChart({
          id: "chart.a",
          title: "Dot",
          rows: [{ id: "r1", label: "R1", value: 10, seriesIndex: 1 }],
        });
        const colonId = renderDitheredBarChart({
          id: "chart:a",
          title: "Colon",
          rows: [{ id: "r1", label: "R1", value: 10, seriesIndex: 2 }],
        });
        const dotPat = /<pattern id="([^"]+)"/u.exec(dotId)?.[1];
        const colonPat = /<pattern id="([^"]+)"/u.exec(colonId)?.[1];
        assert.isDefined(dotPat);
        assert.isDefined(colonPat);
        assert.notStrictEqual(dotPat, colonPat);
      }),
  );

  it.effect("bundles both charts with zero verify errors and warnings", () =>
    Effect.sync(() => {
      const dotHtml = renderDotStemPlot({
        id: "dot-plot",
        title: "Latency",
        unit: "ms",
        rows: [
          {
            id: "alpha",
            label: "Alpha",
            value: 80,
            href: "https://example.com/alpha",
            seriesIndex: 1,
          },
          { id: "beta", label: "Beta", value: 40, accent: true, href: "https://example.com/beta" },
        ],
      });
      const barHtml = renderDitheredBarChart({
        id: "bar-chart",
        title: "Storage",
        unit: "GB",
        rows: [
          {
            id: "one",
            label: "One",
            value: 120,
            dither: "bayer4",
            ditherDensity: 0.5,
            href: "https://example.com/one",
            seriesIndex: 1,
          },
          {
            id: "two",
            label: "Two",
            value: 80,
            dither: "halftone",
            ditherDensity: 0.75,
            href: "https://example.com/two",
            seriesIndex: 2,
          },
        ],
      });
      const page =
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<meta name="pressbed-ui" content="1 pack=index archetype=report">' +
        `<title>Viz</title></head><body><main>${dotHtml}${barHtml}</main></body></html>`;

      const [bundled, meta] = bundle(page);
      assert.deepStrictEqual(meta.warnings, []);
      assert.include(bundled, "--viz-1:var(--chart-1)");
      assert.include(bundled, "--viz-8:var(--chart-8)");

      const report = verifyHtml(page);
      assert.deepStrictEqual(report.errors, []);
      assert.deepStrictEqual(report.warnings, []);
      assert.isTrue(report.ok);
      assert.isTrue(report.optedIn);
      assert.strictEqual(report.slots["viz"], 2);
    }),
  );
});
