import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import { parseHTML } from "linkedom/worker";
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
