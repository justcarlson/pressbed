import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import { parseHTML } from "linkedom/worker";
import { bundle, TARGETS } from "../src/bundler.ts";
import {
  renderPlotFigureEffect,
  renderPlotJsonEffect,
  verifyHtml,
  type PlotSpec,
} from "../src/index.ts";

const data = [
  { id: "a", label: "First", x: 1, y: 10.125, href: "https://example.org/a" },
  { id: "b", label: "Last", x: 2, y: 12 },
];
const spec = { id: "series", title: "Rate", data, marks: [{ type: "line" }] } as const;

describe("Static Plot figures", () => {
  it.effect("keeps a single year visible on both bar orientations", () =>
    Effect.gen(function* () {
      for (const type of ["bar", "barX"] as const) {
        const html = yield* renderPlotFigureEffect({
          ...spec,
          data: [{ id: "one", label: "Year", x: 2026, y: 12 }],
          marks: [{ type }],
        });
        const { document } = parseHTML(html);
        const rect = document.querySelector(`[data-mark="${type}"] rect`);
        for (const dimension of ["width", "height"])
          assert.isAbove(Number(rect?.getAttribute(dimension)), 20);
        assert.include(document.querySelector(".pb-plot")?.textContent ?? "", "2026");
        assert.isTrue(verifyHtml(html).ok);
      }
    }),
  );
  it.effect("matches monochrome point symbols to their series keys", () =>
    Effect.gen(function* () {
      for (const type of ["dot", "scatter"] as const) {
        const html = yield* renderPlotFigureEffect({
          ...spec,
          data: ["A", "B", "C"].map((series, i) => ({
            id: series,
            label: series,
            series,
            x: i,
            y: i + 1,
          })),
          marks: [{ type, color: "#333" }],
        });
        const { document } = parseHTML(html);
        const shapes = (selector: string) =>
          [...document.querySelectorAll(selector + " :is(circle,path)")].map(
            (el) => el.getAttribute("d") ?? el.localName,
          );
        const marks = shapes(`[data-mark="${type}"]`);
        assert.strictEqual(new Set(marks).size, 3);
        assert.deepStrictEqual(shapes("[data-viz-legend]"), marks);
        assert.isTrue(verifyHtml(html).ok);
      }
    }),
  );
  it.effect("keeps exact values, links and zero baselines in every quantitative mark", () =>
    Effect.gen(function* () {
      for (const type of ["bar", "barX", "area", "dot", "scatter", "step", "line"] as const) {
        const html = yield* renderPlotJsonEffect(
          JSON.stringify({ ...spec, unit: "%", marks: [{ type }] }),
        );
        const { document } = parseHTML(html);
        assert.isNotNull(document.querySelector(`[data-mark="${type}"] :is(rect,path,circle)`));
        assert.include(html, 'href="https://example.org/a"');
        assert.include(html, '<td data-align="end">10.125</td>');
        assert.strictEqual(
          document.querySelectorAll("[data-viz-break]").length,
          ["bar", "barX", "area"].includes(type) ? 0 : 1,
        );
        assert.isTrue(verifyHtml(html).ok);
      }
    }),
  );
  it.effect("preserves targets, texture, facet names and distinct line styles", () =>
    Effect.gen(function* () {
      const chart: PlotSpec = {
        ...spec,
        data: [
          ...data.map((d) => ({ ...d, series: "Actual", fx: "North" })),
          ...data.map((d) => ({ ...d, series: "Plan", fx: "South" })),
        ],
        facet: { fx: "fx" },
        source: { label: "Forecast", href: "https://example.org" },
        directLabels: false,
        marks: [
          { type: "bandY", range: [10, 11], dither: "lattice" },
          { type: "bandX", range: [1, 1.5] },
          { type: "step", curve: "step-before" },
          { type: "ruleY", value: 11, label: "Target" },
          { type: "ruleX", value: 1.5 },
        ],
      };
      const html = yield* renderPlotFigureEffect(chart);
      const { document } = parseHTML(html);
      for (const type of ["bandX", "bandY", "step", "ruleX", "ruleY"])
        assert.isNotNull(document.querySelector(`[data-mark="${type}"]`));
      assert.include(document.querySelector(".pb-plot")?.textContent ?? "", "North");
      assert.include(html, 'stroke-dasharray="6 3"');
      assert.include(html, "url(#series-dither-1)");
      assert.include(html, "Target");
      assert.include(html, 'href="https://example.org"');
      assert.notInclude(html, "data-viz-value");
      assert.isTrue(verifyHtml(html).ok);
    }),
  );
  it.effect(
    "keeps unequal numeric bar intervals and includes zero despite a cropped value domain",
    () =>
      Effect.gen(function* () {
        const html = yield* renderPlotFigureEffect({
          ...spec,
          marks: [{ type: "bar" }],
          yDomain: [10, 14],
          data: [...data, { id: "c", label: "Later", x: 5, y: 13 }],
        });
        const { document } = parseHTML(html);
        const xs = [...document.querySelectorAll('[data-mark="bar"] rect')].map((el) =>
          Number(el.getAttribute("x")),
        );
        assert.lengthOf(xs, 3);
        assert.closeTo((xs[2] ?? 0) - (xs[1] ?? 0), 3 * ((xs[1] ?? 0) - (xs[0] ?? 0)), 0.01);
        assert.include(
          [...document.querySelectorAll('[aria-label="y-axis tick label"] text')].map(
            (el) => el.textContent,
          ),
          "0",
        );
        assert.isTrue(verifyHtml(html).ok);
      }),
  );
  it.effect("rejects unsafe links, malformed JSON, reversed scales and incomplete targets", () =>
    Effect.gen(function* () {
      for (const raw of [
        "{",
        JSON.stringify({ ...spec, source: { href: "javascript:alert(1)", label: "Source" } }),
      ])
        assert.isTrue(
          Predicate.isTagged(yield* Effect.flip(renderPlotJsonEffect(raw)), "PlotSpecDecodeError"),
        );
      for (const invalid of [
        { ...spec, yDomain: [2, 1] },
        { ...spec, marks: [{ type: "ruleY" }] },
      ] as const)
        assert.isTrue(
          Predicate.isTagged(
            yield* Effect.flip(renderPlotFigureEffect(invalid)),
            "PlotRenderError",
          ),
        );
    }),
  );
});

const paired = [
  { id: "a", label: "East", y2: 5.125, y: 12, valueLabel: "3,670 tok/pt", note: "A & B" },
  { id: "b", label: "West", y2: 2, y: -4, valueLabel: "−211 KB" },
];
const series = [
  { id: "a", label: "A", series: "A", x: "May", y: 3 },
  { id: "b", label: "B", series: "B", x: "May", y: 7 },
  { id: "c", label: "C", series: "C", x: "May", y: -5 },
  { id: "d", label: "D", series: "D", x: "May", y: -2 },
];

describe("Comparison charts", () => {
  it.effect("keeps long signed labels beyond grouped bar ends on a narrow canvas", () =>
    Effect.gen(function* () {
      const rows = Array.from({ length: 7 }, (_, i) => [
        {
          id: "a" + i,
          label: "Set " + i,
          series: "A",
          y: -20,
          valueLabel: "−12,345 hours per member",
        },
        {
          id: "b" + i,
          label: "Set " + i,
          series: "B",
          y: 20,
          valueLabel: "1,234 tokens per request",
        },
      ]).flat();
      const html = yield* renderPlotFigureEffect({
        ...spec,
        data: rows,
        width: 280,
        directLabels: true,
        marks: [{ type: "barX" }],
      });
      const { document } = parseHTML(html);
      const labels = [...document.querySelectorAll("[data-viz-value]")];
      assert.lengthOf(labels, rows.length);
      assert.strictEqual(document.querySelector(".pb-plot")?.getAttribute("width"), "280");
      assert.deepStrictEqual(
        labels.map((el) => el.getAttribute("dx") + " " + el.textContent).sort(),
        rows.map((d) => (d.y < 0 ? "-7 " : "7 ") + d.valueLabel).sort(),
      );
      for (const rect of document.querySelectorAll("[data-mark] rect"))
        assert.isAbove(Number(rect.getAttribute("width")), 0);
      assertStrict(html);
    }),
  );

  it.effect("preserves paired endpoints, exact values and notes across output targets", () =>
    Effect.gen(function* () {
      for (const type of [
        "dumbbell",
        "dumbbellX",
        "range",
        "rangeX",
        "lollipop",
        "lollipopX",
        "stackedBar",
        "stackedBarX",
        "dotX",
      ] as const) {
        const html = yield* renderPlotJsonEffect(
          JSON.stringify({
            ...spec,
            data: paired,
            marks: [{ type, startLabel: "Previous", endLabel: "Current" }],
          }),
        );
        const { document } = parseHTML(html);
        assert.isNotNull(
          document.querySelector(`[data-mark="${type}"] :is(line,rect,circle,path)`),
        );
        assert.include(html, '<td data-align="end">5.125</td>');
        assert.include(html, "<td>A &amp; B</td>");
        if (type.startsWith("dumbbell")) {
          assert.lengthOf(document.querySelectorAll("[data-mark] circle"), 4);
          const legend = document.querySelector("[data-viz-legend]")?.textContent ?? "";
          assert.include(legend, "Previous");
          assert.include(legend, "Current");
        }
        if (type.endsWith("X") && type !== "rangeX") {
          const labels = [...document.querySelectorAll("[data-viz-value]")];
          assert.deepStrictEqual(
            labels.map((el) => el.textContent),
            ["3,670 tok/pt", "−211 KB"],
          );
          assert.deepStrictEqual(
            labels.map((el) => el.getAttribute("text-anchor")),
            ["start", "end"],
          );
        }
        assertStrict(html);
      }
    }),
  );

  it.effect("layers a shared span, replicates, means and target on the same horizontal axis", () =>
    Effect.gen(function* () {
      const html = yield* renderPlotFigureEffect({
        ...spec,
        data: series,
        width: 520,
        height: 240,
        directLabels: false,
        marks: [
          { type: "bandX", range: [-2, 2], label: "Window" },
          { type: "rangeX" },
          { type: "dotX", series: "A", radius: 3, opacity: 0.45 },
          { type: "dotX", series: "B", radius: 5.5 },
          { type: "ruleX", value: 4, label: "Limit" },
          { type: "ruleX", value: 6, label: "Hidden", annotate: false },
        ],
      });
      const { document } = parseHTML(html);
      const svg = document.querySelector(".pb-plot")!;
      assert.strictEqual(svg.getAttribute("viewBox"), "0 0 520 240");
      assert.notInclude(svg.getAttribute("style") ?? "", "min-width");
      const spans = svg.querySelectorAll('[data-mark="rangeX"] line');
      assert.lengthOf(spans, 1);
      assert.isAbove(
        Number(spans[0]?.getAttribute("x2")) - Number(spans[0]?.getAttribute("x1")),
        250,
      );
      assert.lengthOf(svg.querySelectorAll('[data-mark="dotX"] :is(circle,path)'), 2);
      assert.include(html, 'opacity="0.45"');
      assert.include(svg.textContent ?? "", "Window");
      assert.include(svg.textContent ?? "", "Limit");
      assert.notInclude(svg.textContent ?? "", "Hidden");
      assertStrict(html);
    }),
  );

  it.effect("stacks both signs from zero and keeps implicit ranges inside each facet", () =>
    Effect.gen(function* () {
      for (const type of ["stackedBar", "stackedBarX"] as const) {
        const html = yield* renderPlotFigureEffect({ ...spec, data: series, marks: [{ type }] });
        const { document } = parseHTML(html);
        const bars = [...document.querySelectorAll("[data-mark] rect")];
        const [offset, extent] = type === "stackedBarX" ? ["x", "width"] : ["y", "height"];
        const intervals = bars
          .map((b) => [Number(b.getAttribute(offset)), Number(b.getAttribute(extent))] as const)
          .sort(([a], [b]) => a - b);
        assert.lengthOf(intervals, 4);
        assert.deepStrictEqual(
          [...document.querySelectorAll("[data-viz-value]")].map((el) => el.textContent).sort(),
          ["-7", "10"],
        );
        for (const [i, [start, len]] of intervals.slice(0, -1).entries())
          assert.closeTo(start + len, intervals[i + 1]![0], 0.01);
        assert.strictEqual(new Set(bars.map((b) => b.parentElement?.getAttribute("fill"))).size, 4);
        assertStrict(html);
      }
      const html = yield* renderPlotFigureEffect({
        ...spec,
        data: series.map((d, i) => ({ ...d, fx: i < 2 ? "North" : "South" })),
        facet: { fx: "fx" },
        marks: [{ type: "dumbbellX" }],
      });
      assert.lengthOf(parseHTML(html).document.querySelectorAll("[data-mark] circle"), 4);
    }),
  );

  it.effect("keeps callouts and long signed labels inside their own facet", () =>
    Effect.gen(function* () {
      const grid = ["East", "West"].flatMap((fx, i) =>
        ["Spring", "Fall"].map((fy) => ({
          id: fx + fy,
          label: "A",
          fx,
          fy,
          y: i ? -10 : 10,
          valueLabel: i ? "−10 months" : "+10 months",
        })),
      );
      for (const facet of [{ fx: "fx", fy: "fy" }, { fy: "fy" }] as const) {
        const data = "fx" in facet ? grid : [grid[0]!, grid[3]!];
        const html = yield* renderPlotFigureEffect({
          ...spec,
          data,
          facet,
          marks: [{ type: "barX" }, { type: "ruleX", value: 0, label: "Reference" }],
        });
        const { document } = parseHTML(html);
        const refs = document.querySelectorAll("[data-viz-annotation]");
        assert.lengthOf(refs, data.length);
        for (const ref of refs) assert.isAtLeast(Number(ref.getAttribute("dy")), 9);
        const frame = document.querySelectorAll('[aria-label="frame"]')[1]!.querySelector("line")!;
        const labels = document.querySelectorAll("[data-viz-value]");
        assert.lengthOf(labels, data.length);
        for (const label of labels) {
          const x = Number(label.getAttribute("transform")!.slice(10).split(",")[0]);
          const right = label.getAttribute("text-anchor") === "start";
          const edge = Number(frame.getAttribute(right ? "x2" : "x1"));
          assert.isAbove(right ? edge - x : x - edge, 70);
        }
      }
    }),
  );

  it.effect(
    "keeps vertical extrema inside facet frames and clear of titles and adjacent rows",
    () =>
      Effect.gen(function* () {
        const seasons = ["Spring", "Fall"];
        const peaks = ["East", "West"].flatMap((fx) =>
          seasons.flatMap((fy) =>
            [5, 10, 5].map((y, i) => ({ id: fx + fy + i, label: "Peak", x: i + 1, fx, fy, y })),
          ),
        );
        const stacks = seasons.flatMap((fy) =>
          [6, 4, -6, -4].map((y, i) => ({ id: fy + i, label: "May", series: String(i), fy, y })),
        );
        for (const type of ["line", "area", "dot", "stackedBar"] as const) {
          const stacked = type === "stackedBar";
          const corners =
            type === "area"
              ? ["East", "West"].flatMap((fx) =>
                  seasons.flatMap((fy) =>
                    [0, 10, 0].map((y, i) => ({
                      id: fx + fy + i,
                      label: "Edge",
                      x: i + 1,
                      fx,
                      fy,
                      y,
                    })),
                  ),
                )
              : peaks;
          const html = yield* renderPlotFigureEffect({
            ...spec,
            directLabels: true,
            facet: stacked ? { fy: "fy" } : { fx: "fx", fy: "fy" },
            data: stacked ? stacks : corners,
            marks: [type === "dot" ? { type, radius: 14 } : { type }],
          });
          const { document } = parseHTML(html);
          const frame = document.querySelector('[aria-label="frame"] line')!;
          const top = Number(frame.getAttribute("y1"));
          const bottom = Number(frame.getAttribute("y2"));
          const labels = document.querySelectorAll("[data-viz-value]");
          assert.lengthOf(labels, stacked ? 4 : corners.length);
          for (const label of labels) {
            const y = Number(label.getAttribute("transform")!.split(",")[1]!.slice(0, -1));
            const dy = Number(label.getAttribute("dy"));
            assert.isAtLeast(y + dy, top + 9);
            assert.isAtMost(y + dy, bottom - 9);
            if (label.textContent === "10") assert.isBelow(dy, 0);
            if (label.textContent === "-10") assert.isAbove(dy, 0);
          }
        }
      }),
  );

  it.effect("rejects numeric rules and bands on categorical axes", () =>
    Effect.gen(function* () {
      for (const [type, axis] of [
        ["barX", "Y"],
        ["dotX", "Y"],
        ["bar", "X"],
        ["slope", "X"],
      ] as const)
        for (const reference of [
          { type: "rule" + axis, value: 20 },
          { type: "band" + axis, range: [20, 30] },
        ]) {
          const raw = JSON.stringify({
            ...spec,
            data: type === "slope" ? data : paired,
            marks: [{ type }, reference],
          });
          assert.isTrue(
            Predicate.isTagged(yield* Effect.flip(renderPlotJsonEffect(raw)), "PlotRenderError"),
          );
        }
    }),
  );

  it.effect("normalizes a small square bubble in the legend independently of other series", () =>
    Effect.gen(function* () {
      const html = yield* renderPlotFigureEffect({
        ...spec,
        marks: [{ type: "scatter" }],
        data: data.map((d, i) => ({ ...d, series: d.label, size: i ? 1 : 100 })),
      });
      const key = parseHTML(html).document.querySelector("[data-viz-legend] path")!;
      const side = Number(/h([\d.]+)/u.exec(key.getAttribute("d")!)?.[1]);
      const scale = Number(/scale\(([\d.]+)/u.exec(key.getAttribute("transform")!)?.[1] ?? 1);
      assert.closeTo(side * scale, 5 * Math.sqrt(Math.PI), 0.01);
    }),
  );

  it.effect("preserves increasing values and distinct ticks in short facet rows", () =>
    Effect.gen(function* () {
      const html = yield* renderPlotFigureEffect({
        ...spec,
        height: 160,
        xLabel: "Month",
        yLabel: "Count",
        facet: { fx: "fx", fy: "fy" },
        data: ["First", "Second", "Third"].flatMap((fy) =>
          data.map((d) => ({ ...d, fx: "Region", fy })),
        ),
      });
      const { document } = parseHTML(html);
      const ticks = document.querySelectorAll('[aria-label="y-axis tick label"] g');
      assert.lengthOf(ticks, 3);
      for (const panel of ticks) {
        const ys = [...panel.querySelectorAll("text")].map((el) =>
          Number(el.getAttribute("transform")!.split(",")[1]!.slice(0, -1)),
        );
        assert.isAtLeast(ys.length, 2);
        for (const [i, y] of ys.slice(1).entries()) assert.isAtLeast(ys[i]! - y, 16);
      }
    }),
  );

  it.effect("groups slopes by label and labels only the endpoints across three stages", () =>
    Effect.gen(function* () {
      const html = yield* renderPlotFigureEffect({
        ...spec,
        marks: [{ type: "slope" }],
        yDomain: [10, 15],
        data: ["North", "South"].flatMap((label, i) =>
          ["Before", "During", "After"].map((x, j) => ({
            label,
            id: label + x,
            x,
            y: 10 + j * (i + 1) + 0.01 * i,
          })),
        ),
      });
      const { document } = parseHTML(html);
      assert.lengthOf(document.querySelectorAll('[data-mark="slope"] path'), 2);
      const labels = [...document.querySelectorAll("[data-viz-value]")];
      assert.lengthOf(labels, 4);
      for (const name of ["North", "South"])
        assert.lengthOf(
          labels.filter((el) => el.textContent?.includes(name)),
          2,
        );
      assertStrict(html);
    }),
  );

  it.effect("keeps log coordinates, bubble areas, reference labels and compact ticks legible", () =>
    Effect.gen(function* () {
      const html = yield* renderPlotFigureEffect({
        ...spec,
        xScale: "log",
        yScale: "log",
        directLabels: "label",
        data: [10, 100, 104, 10000].map((x, i) => ({
          id: String(i),
          x,
          label: "Plan " + i,
          y: 101 + i * 0.05,
          size: (i + 1) ** 2,
        })),
        marks: [
          { type: "bandY", range: [101, 101.05], label: "Floor" },
          { type: "scatter" },
          { type: "ruleY", value: 101.1, label: "Goal" },
        ],
      });
      const { document } = parseHTML(html);
      const ticks = (axis: string) =>
        [...document.querySelectorAll(`[aria-label="${axis}-axis tick label"] text`)].map(
          (t) => t.textContent,
        );
      assert.deepStrictEqual(ticks("x"), ["10", "100", "1k", "10k"]);
      assert.isAtLeast(new Set(ticks("y")).size, 2);
      assert.lengthOf(document.querySelectorAll("[data-viz-value]"), 4);
      const circles = [...document.querySelectorAll("[data-mark] circle")].sort(
        (a, b) => Number(a.getAttribute("cx")) - Number(b.getAttribute("cx")),
      );
      const [a, b, , c] = circles.map((c) => Number(c.getAttribute("cx")));
      assert.closeTo((b! - a!) / (c! - a!), 1 / 3, 0.001);
      assert.deepStrictEqual(
        circles.map((c) => Number(c.getAttribute("r"))).filter((n) => n === 4 || n === 14),
        [4, 14],
      );
      for (const s of ["Plan 1", "Floor", "Goal"])
        assert.include(document.querySelector(".pb-plot")?.textContent ?? "", s);
      assertStrict(html);
      const compact = yield* renderPlotFigureEffect({
        ...spec,
        compactTicks: true,
        xDomain: [0, 1200000],
        directLabels: "both",
      });
      assert.include(compact, ">1.2M<");
      assert.include(compact, ">First (10.125)<");
    }),
  );

  it.effect(
    "rejects mixed orientations, out-of-bounds starts and totals, and nonpositive log inputs",
    () =>
      Effect.gen(function* () {
        for (const patch of [
          { marks: [{ type: "dotX" }, { type: "bar" }] },
          { marks: [{ type: "rangeX" }], data: paired, xDomain: [-4, 4] },
          { marks: [{ type: "range" }], data: [{ ...paired[0], y: 1, y2: 8 }], yDomain: [0, 5] },
          { marks: [{ type: "stackedBarX" }], data: series, xDomain: [-7, 9] },
          { xScale: "log", xDomain: [0, 10] },
          { xScale: "log", data: paired },
          { yScale: "log", marks: [{ type: "lollipop" }] },
          { yScale: "log", marks: [{ type: "ruleY", value: 0 }, { type: "dot" }] },
          { xScale: "log", marks: [{ type: "bandX", range: [-2, 1] }, { type: "scatter" }] },
          { xScale: "log", marks: [{ type: "dumbbellX" }], data: [{ ...paired[0], y2: 0 }] },
          { height: 159 },
          { width: 1201 },
          { data: [{ ...paired[0], size: 0 }] },
          { marks: [{ type: "dotX", opacity: 1.1 }] },
          { marks: [{ type: "scatter", radius: 25 }] },
        ])
          assert.isTrue(
            yield* Effect.isFailure(renderPlotJsonEffect(JSON.stringify({ ...spec, ...patch }))),
          );
      }),
  );
});

const assertStrict = (html: string) => {
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="pressbed-ui" content="1 pack=grid archetype=decision"><title>Results</title></head><body><main>${html}</main></body></html>`;
  for (const output of [html, ...TARGETS.map((target) => bundle(page, target)[0])]) {
    const report = verifyHtml(output);
    assert.deepStrictEqual(report.errors, []);
    assert.deepStrictEqual(report.warnings, []);
  }
};
