import { assert, describe, it } from "@effect/vitest";
import { parseHTML } from "linkedom/worker";
import { Effect } from "effect";
import { bundle, TARGETS } from "../src/bundler.ts";
import { SUPPORTED_PAIRINGS } from "../src/contract.ts";
import { contexts } from "../src/color/validate.ts";
import { modeTokens, vizSets } from "../src/color/tokens.ts";
import { contrastRatio, MODES, CONTRASTS } from "../src/color/solve.ts";
import { lint } from "../src/lint.ts";
import { verifyHtml } from "../src/verify.ts";
import {
  renderDotStemPlot,
  renderDitheredBarChart,
  renderMeteredComparison,
} from "../src/viz-tier1.ts";
import { renderPlotFigure } from "../src/viz/plot-adapter.ts";
import { axisTicks, niceScale, tickText } from "../src/viz/scale.ts";
import { buildEChartsSiteRecipe, buildThreeSiteRecipe } from "../src/viz-bundle.ts";

const page = (content: string, meta = "pack=index archetype=report interactive=viz") =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="pressbed-ui" content="1 ${meta}"><title>Energy</title></head><body><main>${content}</main></body></html>`;
const keys = ["grid", "axis", "track", "label"];

describe("Quantitative chart contracts", () => {
  it.effect("loads the table rules even without an explicit table slot", () =>
    Effect.sync(() => {
      for (const meta of [
        ...SUPPORTED_PAIRINGS.map((p) => `pack=${p.pack} archetype=${p.archetype}`),
        "theme=warm-editorial",
      ]) {
        const [out] = bundle(
          page(
            '<table><thead><tr><th>Cost</th></tr></thead><tbody><tr><td data-align="end">42</td></tr></tbody></table>',
            meta,
          ),
        );
        assert.include(out, "border-block-end:1px solid var(--border-strong)");
        assert.include(out, "border-block-end:1px solid var(--border-subtle)");
        assert.include(out, "tbody tr:hover");
        assert.include(out, '[data-align="end"]{text-align:end');
      }
    }),
  );
  it.effect("keeps labels legible on both planes across every palette and contrast setting", () =>
    Effect.sync(() => {
      for (const [kind, id] of contexts())
        for (const mode of MODES)
          for (const contrast of CONTRASTS)
            for (const viz of Object.keys(vizSets())) {
              const t = modeTokens(kind, id, mode, { viz, contrast });
              for (const plane of ["background", "card"]) {
                const bg = t[plane] ?? "";
                assert.isAtLeast(
                  contrastRatio(t["viz-label"] ?? "", bg),
                  contrast === "more" ? 7 : 4.5,
                );
                assert.isAbove(
                  contrastRatio(t["viz-axis"] ?? "", bg),
                  contrastRatio(t["viz-grid"] ?? "", bg),
                );
                assert.notEqual(t["viz-track"], bg);
                assert.notEqual(t["viz-grid"], bg);
              }
            }
    }),
  );
  it.effect(
    "bundles instruments for all supported layouts, legacy themes, hosts and meter-only pages",
    () =>
      Effect.sync(() => {
        for (const meta of [
          ...SUPPORTED_PAIRINGS.map((p) => `pack=${p.pack} archetype=${p.archetype}`),
          "theme=warm-editorial",
        ]) {
          for (const target of TARGETS) {
            const [out] = bundle(page('<figure data-slot="viz"></figure>', meta), target);
            for (const key of keys) assert.include(out, `--viz-${key}:`);
            assert.include(out, "[data-viz-grid]");
            assert.include(out, "[data-viz-table]");
            if (target === "t3-embed") {
              assert.notInclude(
                out.slice(
                  out.indexOf("@layer tp.tokens{"),
                  out.indexOf("@layer ", out.indexOf("@layer tp.tokens{") + 1),
                ),
                ":root{",
              );
              assert.include(out, "--viz-label:var(--foreground)");
            }
          }
        }
        for (const key of keys)
          assert.include(
            bundle(page(`<p style="color:var(--viz-${key})">Ink</p>`, "theme=warm-editorial"))[0],
            "--viz-grid:",
          );
        for (const html of [
          "<i data-viz-meter></i>",
          '<div class="dot-plot"></div>',
          '<div data-slot="timeline-track"></div>',
          '<progress data-slot="progress"></progress>',
        ]) {
          const [out] = bundle(page(html, "pack=grid archetype=spec"));
          assert.include(out, "--viz-track:");
          assert.notInclude(out, 'progress[data-slot="progress"]){block-size:1px');
        }
      }),
  );
  it.effect(
    "covers the full domain with 3–5 evenly spaced ticks including small and signed ranges",
    () =>
      Effect.sync(() => {
        for (const [a, b] of [
          [0, 0],
          [0, 100],
          [0, 61.282],
          [-14, 8],
          [0.001, 0.0018],
          [2025, 2027],
        ] as const) {
          const { min, max, ticks } = niceScale(a, b);
          assert.isAtMost(min, a);
          assert.isAtLeast(max, b);
          assert.isTrue(max > min);
          assert.isAtLeast(ticks.length, 3);
          assert.isAtMost(ticks.length, 5);
          ticks.forEach((v, i) =>
            assert.closeTo(v, min + (i * (max - min)) / (ticks.length - 1), 1e-10),
          );
        }
        assert.deepStrictEqual(niceScale(0, 61.282).ticks, [0, 20, 40, 60, 80]);
      }),
  );
  it.effect("shows exact values, tracks, benchmarks and the actual baseline without scripts", () =>
    Effect.sync(() => {
      const options = {
        id: "plans",
        title: "Plans",
        unit: "USD",
        minValue: 50,
        baselineNote: "Winter & summer",
        referenceLines: [{ value: 75, label: "Goal" }],
        rows: [
          { id: "a", label: "Fixed", value: 66.1234 },
          { id: "b", label: "Flex", value: 93 },
        ],
      };
      for (const render of [renderDotStemPlot, renderDitheredBarChart]) {
        const html = render(options);
        for (const hook of ["axis", "grid", "tick", "value", "ref", "row-label", "baseline-note"])
          assert.include(html, "data-viz-" + hook);
        assert.lengthOf([...html.matchAll(/<rect data-viz-track/gu)], 2);
        assert.notMatch(html, /<rect data-viz-track[^>]*stroke=/u);
        assert.include(
          html,
          '<th scope="col">Label</th><th scope="col" data-align="end">Value</th>',
        );
        assert.include(html, '<th scope="row">Fixed</th><td data-align="end">66.1234 USD</td>');
        assert.include(html, "Winter &amp; summer");
        assert.include(html, "<details data-viz-table><summary>Data table</summary>");
        assert.include(
          html,
          render === renderDotStemPlot ? "Scale starts at 50" : "Scale starts at 0",
        );
        assert.deepStrictEqual(verifyHtml(bundle(page(html))[0]).warnings, []);
      }
    }),
  );
  it.effect("uses one denominator for both cost columns and preserves exact numbers", () =>
    Effect.sync(() => {
      const html = renderMeteredComparison({
        id: "cost",
        title: "Costs",
        unit: "USD",
        columns: ["Year 1", "Year 2"],
        benchmark: 2000,
        rows: [{ id: "fixed", label: "Fixed", values: [1000, 4000], highlight: true }],
      });
      assert.lengthOf([...html.matchAll(/--max:4000/gu)], 2);
      assert.lengthOf([...html.matchAll(/data-viz-benchmark style="left:50%"/gu)], 2);
      assert.include(html, '<th scope="col">Option</th><th scope="col" data-align="end">Year 1');
      assert.include(html, '<td data-align="end"><span data-viz-value>1000</span>');
      assert.include(html, "data-highlight");
      assert.deepStrictEqual(lint(html), []);
    }),
  );
  it.effect(
    "discloses truncation, distinguishes line series and keeps the dataset verifiable",
    () =>
      Effect.sync(() => {
        const html = renderPlotFigure({
          id: "cost",
          title: "Costs",
          xLabel: "Month",
          yLabel: "USD",
          marks: [{ type: "line" }],
          data: [
            { id: "a", series: "A", label: "One", x: 1, y: 101.2345 },
            { id: "b", series: "A", label: "Two", x: 2, y: 115 },
            { id: "c", series: "B", label: "Three", x: 1, y: 125 },
            { id: "d", series: "B", label: "Four", x: 2, y: 140 },
          ],
        });
        for (const part of [
          "Scale starts at 100",
          "data-viz-break",
          'paint-order="stroke"',
          "data-viz-legend",
          'stroke-dasharray="6 3"',
          "data-viz-value",
          "data-viz-tick",
          "data-viz-grid",
          "data-viz-axis",
          "<details data-viz-table>",
          '<th scope="col">Label</th><th scope="col" data-align="end">Month</th><th scope="col" data-align="end">USD</th><th scope="col">Series</th>',
          '<th scope="row">One</th><td data-align="end">1</td><td data-align="end">101.2345</td><td>A</td>',
        ])
          assert.include(html, part);
        assert.notInclude(html, "Y starts at");
        const report = verifyHtml(bundle(page(html))[0]);
        assert.deepStrictEqual(report.errors, []);
        assert.deepStrictEqual(report.warnings, []);
        for (const recipe of [buildEChartsSiteRecipe, buildThreeSiteRecipe]) {
          const poster = recipe().get("index.html") ?? "";
          for (const part of [
            "data-viz-grid",
            "data-viz-axis",
            "data-viz-tick",
            "data-viz-track",
            '<th scope="col">Series</th><th scope="col" data-align="end">Value (ms)</th>',
            '<th scope="row">Render</th><td data-align="end">18</td>',
            "<details data-viz-table>",
          ])
            assert.include(poster, part);
        }
      }),
  );
  it.effect("keeps grouped bars side by side and distinguishes the second bar by texture", () =>
    Effect.sync(() => {
      const html = renderPlotFigure({
        id: "group",
        title: "Costs",
        marks: [{ type: "bar" }],
        data: [
          { id: "one", label: "Year", x: 1, y: 12, series: "First" },
          { id: "two", label: "Year", x: 1, y: 18, series: "Second" },
        ],
      });
      const bars = parseHTML(html).document.querySelectorAll('[data-mark="bar"] rect');
      assert.lengthOf(bars, 2);
      assert.isAtMost(
        Number(bars[0]?.getAttribute("x")) + Number(bars[0]?.getAttribute("width")),
        Number(bars[1]?.getAttribute("x")),
      );
      assert.include(html, 'data-dither="lattice"');
      assert.notInclude(html, "data-viz-baseline-note");
    }),
  );
  it.effect(
    "checks linked charts too and ignores decorative graphics, complete charts and direct labels",
    () =>
      Effect.sync(() => {
        const marks = "<rect/><rect/><rect/>";
        const codes = (html: string) => lint(html).map((i) => i.code);
        const chart = `<figure data-slot="viz"><svg>${marks}<text style="font-size:10px">A</text></svg><a href="#s">Source</a></figure>`;
        assert.deepStrictEqual(codes(chart), [
          "ui-chart-no-label",
          "ui-chart-unscaled",
          "ui-chart-tiny-text",
          "ui-chart-no-table",
        ]);
        assert.include(
          codes('<table><tr><td><span class="sparkbar"></span></td></tr></table>'),
          "ui-chart-unscaled",
        );
        for (const attrs of ['aria-hidden="true"', 'data-slot="icon"', 'role="presentation"'])
          assert.deepStrictEqual(codes(`<svg ${attrs}>${marks}<text>A</text></svg>`), []);
        for (const child of ["<symbol/>", "<use/>"])
          assert.deepStrictEqual(codes(`<svg role="img">${marks}${child}</svg>`), []);
        for (const labels of [
          "<line/><text>0</text><text>75</text>",
          "<text>10</text><text>20</text><text>30</text>",
        ]) {
          assert.deepStrictEqual(
            codes(
              `<figure data-slot="chart"><svg><title>Sales</title>${marks}${labels}</svg><table></table><a href="#s">Source</a></figure>`,
            ),
            [],
          );
        }
      }),
  );
});

describe("Chart review regressions", () => {
  it.effect("keeps neighboring ticks distinct on narrow large domains", () =>
    Effect.sync(() => {
      for (const start of [100000000, -100000004, 1700000000000, 1000000000000000]) {
        const ticks = niceScale(start, start + 4).ticks;
        assert.deepStrictEqual(ticks.map(tickText).map(Number), [
          start,
          start + 1,
          start + 2,
          start + 3,
          start + 4,
        ]);
      }
      assert.deepStrictEqual(axisTicks(niceScale(1e8, 1e8 + 0.004).ticks, "ms").labels, [
        "0",
        "0.001",
        "0.002",
        "0.003",
        "0.004",
      ]);
      const html = renderPlotFigure({
        id: "time",
        title: "Samples",
        xLabel: "Time (ms)",
        marks: [{ type: "dot" }],
        data: [
          { id: "a", label: "First", x: 1700000000000, y: 1 },
          { id: "b", label: "Last", x: 1700000000004, y: 2 },
        ],
      });
      const labels = [
        ...parseHTML(html).document.querySelectorAll('[aria-label="x-axis tick label"] text'),
      ].map((t) => t.textContent);
      assert.deepStrictEqual(labels, ["0", "1", "2", "3", "4"]);
      assert.include(html, "Time (ms) − 1700000000000");
    }),
  );
  it.effect("counts numeric SVG text once per label, including linked spans and entities", () =>
    Effect.sync(() => {
      const codes = (label: string, title = "<title> Sales &amp; costs </title>", count = 3) =>
        lint(
          `<svg role="img">${title}<a href="#s"><rect/><rect/><rect/></a>${`<text>${label}</text>`.repeat(count)}</svg>`,
        ).map((i) => i.code);
      for (const label of [
        "<tspan>10</tspan>",
        "<tspan>Jan</tspan><tspan>10¢</tspan>",
        '<a href="#s"><tspan>&#49;&#48;</tspan></a>',
      ])
        assert.deepStrictEqual(codes(label), []);
      for (const label of [
        "<tspan>Alpha</tspan>",
        '<tspan x="10">A&#160;B</tspan>',
        "<title>10</title>Alpha",
      ])
        assert.deepStrictEqual(codes(label), ["ui-chart-unscaled"]);
      for (const size of ['font-size="10"', 'style="font-size: 9px"'])
        assert.deepStrictEqual(codes(`<tspan ${size}>10</tspan>`), ["ui-chart-tiny-text"]);
      assert.deepStrictEqual(codes("10", "<title> &nbsp;&#32; </title>"), ["ui-chart-no-label"]);
      assert.deepStrictEqual(codes("10", "<title>&#83;ales</title>"), []);
      assert.deepStrictEqual(codes("10", "<g><title>Mark</title></g>"), ["ui-chart-no-label"]);
      assert.deepStrictEqual(codes("<tspan>1</tspan>".repeat(3), undefined, 1), [
        "ui-chart-unscaled",
      ]);
    }),
  );
  it.effect("uses the parent scale for both div and span meters", () =>
    Effect.sync(() => {
      for (const tag of ["div", "span"]) {
        const meter = `<${tag} data-viz-meter style="--n:100"></${tag}>`;
        const warnings = (header: string) =>
          lint(`<div>${header}<div>100</div>${meter}</div>`).filter(
            (i) => i.code === "ui-chart-unscaled",
          );
        assert.lengthOf(warnings("<div data-viz-scale>0 50 100</div>"), 0);
        assert.lengthOf(warnings(""), 1);
      }
    }),
  );
  it.effect("keeps nested scale headers in their own comparison containers", () =>
    Effect.sync(() => {
      const header = "<div data-viz-scale><span>0</span><span>50</span><span>100%</span></div>";
      const row =
        '<a href="#cost"><span>Peak</span><i data-part="dot-stem" style="--n:68"></i><span>68%</span></a>';
      const plot = (scale: string) => `<div class="dot-plot">${scale}${row}</div>`;
      const warnings = (html: string) => lint(html).filter((i) => i.code === "ui-chart-unscaled");
      assert.lengthOf(warnings(plot(header)), 0);
      assert.lengthOf(warnings(plot("<div>Usage</div>")), 1);
      assert.lengthOf(warnings(`<section>${plot(header)}${plot("")}</section>`), 1);
      for (const tag of ["figure", "section", "table"]) {
        assert.lengthOf(warnings(`<${tag}>${header}<${tag}></${tag}>${row}</${tag}>`), 0);
      }
    }),
  );
  it.effect("finds a chart figure around closed sibling figures", () =>
    Effect.sync(() => {
      const svg =
        '<svg aria-label="Sales"><rect/><rect/><rect/><text>1</text><text>2</text><text>3</text></svg>';
      const figure = `<figure data-slot="chart"><figure></figure>${svg}<figure></figure><a href="#s">Source</a></figure>`;
      assert.deepStrictEqual(
        lint(figure).map((i) => i.code),
        ["ui-chart-no-table"],
      );
      assert.deepStrictEqual(lint(figure.replace(svg, svg + "<table></table>")), []);
      assert.deepStrictEqual(lint(`<a href="#s"><abbr>USD</abbr>${svg}</a>`), []);
    }),
  );
  it.effect("checks a figure even when its final SVG touches the closing tag", () =>
    Effect.sync(() => {
      const svg =
        '<svg role="img" aria-label="Sales"><rect/><rect/><rect/><text>1</text><text>2</text><text>3</text></svg>';
      for (const gap of ["", "\n"]) {
        assert.deepStrictEqual(
          lint(
            `<figure data-slot="chart"><a href="#s">Source</a><table></table>${svg}${gap}</figure>`,
          ),
          [],
        );
        assert.include(
          lint(`<figure data-slot="viz">${svg}${gap}</figure>`).map((i) => i.code),
          "ui-chart-no-table",
        );
      }
    }),
  );
});
