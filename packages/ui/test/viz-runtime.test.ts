// @vitest-environment happy-dom
/** Wave 4–6 Slice 4B: pb-viz runtime, Bayer runtime, declarative Plot adapter and reference cube. */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { BAYER_4X4, BAYER_8X8, bayerThreshold } from "../src/dither.ts";
import {
  BAYER_GLSL_SNIPPET,
  bayerTextureBytes,
  createBayerTileData,
} from "../src/viz/dither-runtime.ts";
import { PlotSpecSchema, renderPlotFigure, validatePlotSpecJson } from "../src/viz/plot-adapter.ts";
import type { PlotSpec } from "../src/viz/plot-adapter.ts";
import {
  createExploreController,
  createVizStore,
  mountVizFigure,
  observeStageLifecycle,
  parseRgbColor,
  probeFigureTheme,
  rgbToLinear,
  srgbChannelToLinear,
} from "../src/viz/pb-viz.ts";
import { buildReferenceCubeHtml } from "../src/viz/reference-cube.ts";

const decodePlotSpec = Schema.decodeUnknownSync(PlotSpecSchema);
const CubeProposalSchema = Schema.Struct({
  id: Schema.String,
  short: Schema.String,
  name: Schema.String,
  category: Schema.String,
  signatureBytes: Schema.Number,
  verifyMs: Schema.Number,
  maturity: Schema.Number,
  quantumSecurity: Schema.Number,
  efficiency: Schema.Number,
  weighted: Schema.Number,
  note: Schema.String,
});
const CubeDatasetSchema = Schema.Struct({
  proposals: Schema.Array(CubeProposalSchema),
});
const decodeCubeDatasetJson = Schema.decodeUnknownOption(Schema.fromJsonString(CubeDatasetSchema));

const UI_SRC = join(import.meta.dirname, "..", "src");

const dispatchWheel = (stage: HTMLElement, deltaY: number): WheelEvent => {
  const event = new WheelEvent("wheel", { deltaY, cancelable: true, bubbles: true });
  stage.dispatchEvent(event);
  return event;
};

const dispatchKey = (target: EventTarget, key: string): KeyboardEvent => {
  const event = new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true });
  target.dispatchEvent(event);
  return event;
};

describe("pb-viz runtime bridge", () => {
  it.effect("bundles browser-safe minified ES2022 under 8192 bytes", () =>
    Effect.sync(() => {
      const result = buildSync({
        entryPoints: [join(UI_SRC, "viz/pb-viz.ts")],
        bundle: true,
        format: "esm",
        target: "es2022",
        platform: "browser",
        minify: true,
        write: false,
        logLevel: "silent",
      });
      const output = result.outputFiles[0];
      assert.isDefined(output);
      const bytes = output?.contents.length ?? 0;
      assert.isAbove(bytes, 1000);
      assert.isAtMost(bytes, 8192);
      const source = readFileSync(join(UI_SRC, "viz/pb-viz.ts"), "utf8");
      assert.notMatch(source, /from\s+["'](?:node:|effect)/u);
      assert.notMatch(source, /\brequire\s*\(/u);
    }),
  );

  it.effect("converts sRGB channels and colors to linear light with clamping", () =>
    Effect.sync(() => {
      assert.strictEqual(srgbChannelToLinear(0), 0);
      assert.strictEqual(srgbChannelToLinear(1), 1);
      assert.closeTo(srgbChannelToLinear(0.04045), 0.04045 / 12.92, 1e-12);
      assert.closeTo(srgbChannelToLinear(0.5), ((0.5 + 0.055) / 1.055) ** 2.4, 1e-12);
      assert.strictEqual(srgbChannelToLinear(-2), 0);
      assert.strictEqual(srgbChannelToLinear(3), 1);
      assert.deepStrictEqual(rgbToLinear(0, 0.5, 1), [0, ((0.5 + 0.055) / 1.055) ** 2.4, 1]);
    }),
  );

  it.effect("parses hex, rgb(), rgba(), color(srgb) and transparent colors", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(parseRgbColor("#fff"), [255, 255, 255, 1]);
      assert.deepStrictEqual(parseRgbColor("#0f08"), [0, 255, 0, 136 / 255]);
      assert.deepStrictEqual(parseRgbColor("#11223380"), [17, 34, 51, 128 / 255]);
      assert.deepStrictEqual(parseRgbColor("rgb(10, 20, 30)"), [10, 20, 30, 1]);
      assert.deepStrictEqual(parseRgbColor("rgba(10, 20, 30, 0.25)"), [10, 20, 30, 0.25]);
      assert.deepStrictEqual(parseRgbColor("rgb(10% 20% 30% / 50%)"), [25.5, 51, 76.5, 0.5]);
      assert.deepStrictEqual(parseRgbColor("color(srgb 1 0.5 0)"), [255, 127.5, 0, 1]);
      assert.deepStrictEqual(parseRgbColor("transparent"), [0, 0, 0, 0]);
      assert.deepStrictEqual(parseRgbColor("not-a-color"), [0, 0, 0, 0]);
    }),
  );

  it.effect("probes live CSS pack variables, viz aliases and dark mode", () =>
    Effect.sync(() => {
      const figure = document.createElement("div");
      figure.setAttribute(
        "style",
        "--background:#121212;--foreground:#f1f2f0;--muted-foreground:#bdbeba;" +
          "--primary:#ff8a5b;--border:#3d3d3d;--chart-1:#6fb1ff;--viz-2:#f2b544;" +
          "--mono:monospace-test;font-family:Test Sans",
      );
      document.body.appendChild(figure);
      const theme = probeFigureTheme(figure);
      assert.strictEqual(theme.background, "#121212");
      assert.strictEqual(theme.foreground, "#f1f2f0");
      assert.strictEqual(theme.primary, "#ff8a5b");
      assert.strictEqual(theme.viz.length, 8);
      assert.strictEqual(theme.viz[0], "#6fb1ff");
      assert.strictEqual(theme.viz[1], "#f2b544");
      assert.strictEqual(theme.monoFamily, "monospace-test");
      assert.strictEqual(theme.dark, true);
      assert.strictEqual(theme.colorScheme, "dark");
      assert.isBoolean(theme.reducedMotion);
      figure.remove();
    }),
  );

  it.effect("creates a reactive store with functional updates and unsubscribe", () =>
    Effect.sync(() => {
      const store = createVizStore({ selected: "a", weight: 10 });
      const seen: Array<{ readonly selected: string; readonly weight: number }> = [];
      const off = store.subscribe((value) => seen.push(value));
      assert.deepStrictEqual(store.get(), { selected: "a", weight: 10 });
      assert.deepStrictEqual(store.set({ selected: "b", weight: 20 }), {
        selected: "b",
        weight: 20,
      });
      assert.deepStrictEqual(
        store.set((previous) => ({ ...previous, weight: previous.weight + 5 })),
        { selected: "b", weight: 25 },
      );
      assert.deepStrictEqual(
        store.set((previous) => previous),
        { selected: "b", weight: 25 },
      );
      assert.strictEqual(seen.length, 2);
      off();
      store.set({ selected: "c", weight: 0 });
      assert.strictEqual(seen.length, 2);
    }),
  );

  it.effect("locks wheel and touch input to Explore mode and releases on Done/Escape", () =>
    Effect.sync(() => {
      const stage = document.createElement("div");
      const trigger = document.createElement("button");
      const done = document.createElement("button");
      stage.appendChild(trigger);
      stage.appendChild(done);
      document.body.appendChild(stage);

      const zooms: Array<number> = [];
      const orbits: Array<readonly [number, number]> = [];
      const changes: Array<boolean> = [];
      const controller = createExploreController(stage, {
        trigger,
        done,
        onZoom: (factor) => zooms.push(factor),
        onOrbit: (dx, dy) => orbits.push([dx, dy]),
        onExploreChange: (exploring) => changes.push(exploring),
      });

      assert.strictEqual(controller.exploring, false);
      assert.isFalse(dispatchWheel(stage, -100).defaultPrevented);
      const down = new PointerEvent("pointerdown", {
        pointerId: 1,
        clientX: 10,
        clientY: 10,
        cancelable: true,
        bubbles: true,
      });
      stage.dispatchEvent(down);
      assert.isFalse(down.defaultPrevented);
      assert.strictEqual(zooms.length, 0);
      assert.strictEqual(orbits.length, 0);

      trigger.click();
      assert.strictEqual(controller.exploring, true);
      assert.strictEqual(stage.getAttribute("data-exploring"), "true");
      assert.strictEqual(trigger.getAttribute("aria-pressed"), "true");
      assert.strictEqual(done.hidden, false);
      assert.deepStrictEqual(changes, [true]);

      const zoomEvent = dispatchWheel(stage, -100);
      assert.isTrue(zoomEvent.defaultPrevented);
      assert.strictEqual(zooms.length, 1);
      assert.isAbove(zooms[0] ?? 0, 1);

      const pointerDown = new PointerEvent("pointerdown", {
        pointerId: 2,
        clientX: 10,
        clientY: 10,
        cancelable: true,
        bubbles: true,
      });
      stage.dispatchEvent(pointerDown);
      assert.isTrue(pointerDown.defaultPrevented);
      stage.dispatchEvent(
        new PointerEvent("pointermove", {
          pointerId: 2,
          clientX: 25,
          clientY: 18,
          cancelable: true,
          bubbles: true,
        }),
      );
      assert.deepStrictEqual(orbits[0], [15, 8]);

      const escape = dispatchKey(stage, "Escape");
      assert.isTrue(escape.defaultPrevented);
      assert.strictEqual(controller.exploring, false);
      assert.isNull(stage.getAttribute("data-exploring"));
      assert.strictEqual(done.hidden, true);
      assert.deepStrictEqual(changes, [true, false]);

      controller.enter();
      done.click();
      assert.strictEqual(controller.exploring, false);
      controller.destroy();
      stage.remove();
    }),
  );

  it.effect("observes stage resize, keys, context loss and announcements", () =>
    Effect.sync(() => {
      const figure = document.createElement("figure");
      const stage = document.createElement("div");
      figure.appendChild(stage);
      document.body.appendChild(figure);

      const sizes: Array<{
        readonly width: number;
        readonly height: number;
        readonly dpr: number;
      }> = [];
      const orbits: Array<readonly [number, number]> = [];
      const zooms: Array<number> = [];
      let resets = 0;
      let escapes = 0;
      const lifecycle = observeStageLifecycle(figure, stage, {
        onResize: (size) => sizes.push(size),
        onOrbit: (dx, dy) => orbits.push([dx, dy]),
        onZoom: (factor) => zooms.push(factor),
        onReset: () => {
          resets += 1;
        },
        onEscape: () => {
          escapes += 1;
        },
      });

      assert.isAtLeast(sizes.length, 1);
      assert.isAtMost(lifecycle.dpr(), 2);
      assert.isTrue(dispatchKey(stage, "ArrowLeft").defaultPrevented);
      assert.isTrue(dispatchKey(stage, "ArrowRight").defaultPrevented);
      assert.isTrue(dispatchKey(stage, "ArrowUp").defaultPrevented);
      assert.isTrue(dispatchKey(stage, "ArrowDown").defaultPrevented);
      assert.isTrue(dispatchKey(stage, "+").defaultPrevented);
      assert.isTrue(dispatchKey(stage, "-").defaultPrevented);
      assert.isTrue(dispatchKey(stage, "r").defaultPrevented);
      dispatchKey(stage, "Escape");
      assert.deepStrictEqual(orbits, [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ]);
      assert.deepStrictEqual(zooms, [1.25, 0.8]);
      assert.strictEqual(resets, 1);
      assert.strictEqual(escapes, 1);

      lifecycle.announce("Selected ML-DSA");
      assert.strictEqual(
        figure.querySelector("[data-viz-announcer]")?.textContent,
        "Selected ML-DSA",
      );
      lifecycle.destroy();
      figure.remove();
    }),
  );

  it.effect("hides the poster on markReady and restores it on fail", () =>
    Effect.sync(() => {
      const figure = document.createElement("figure");
      const stage = document.createElement("div");
      stage.setAttribute("data-viz-stage", "");
      const poster = document.createElement("svg");
      poster.setAttribute("data-viz-poster", "");
      figure.appendChild(poster);
      figure.appendChild(stage);
      document.body.appendChild(figure);

      let markReady: (() => void) | undefined;
      let announce: ((text: string) => void) | undefined;
      const handle = mountVizFigure(figure, (context) => {
        assert.isNotNull(context.poster);
        assert.isNotNull(context.stage);
        markReady = context.markReady;
        announce = context.announce;
      });
      assert.strictEqual(figure.dataset.vizState, "pending");
      assert.isFalse(handle.isReady());
      assert.isNull(poster.getAttribute("hidden"));
      markReady?.();
      assert.isTrue(handle.isReady());
      assert.strictEqual(figure.dataset.vizState, "ready");
      assert.strictEqual(figure.dataset.vizReady, "true");
      assert.strictEqual(poster.getAttribute("hidden"), "");
      assert.strictEqual(poster.style.display, "none");
      window.dispatchEvent(new Event("beforeprint"));
      assert.strictEqual(figure.dataset.vizState, "print");
      assert.strictEqual(poster.style.display, "");
      window.dispatchEvent(new Event("afterprint"));
      assert.strictEqual(figure.dataset.vizState, "ready");
      assert.strictEqual(poster.style.display, "none");
      announce?.("Cube ready");
      assert.strictEqual(figure.querySelector("[data-viz-announcer]")?.textContent, "Cube ready");
      handle.restorePoster();
      assert.strictEqual(figure.dataset.vizState, "poster");
      assert.isNull(poster.getAttribute("hidden"));
      handle.destroy();
      figure.remove();
    }),
  );
});

describe("Bayer Canvas2D and WebGL runtime", () => {
  it.effect("creates Bayer tiles matching canonical thresholds at 0, 0.5 and 1", () =>
    Effect.sync(() => {
      const empty = createBayerTileData(4, 0, [255, 0, 0, 1]);
      assert.strictEqual(empty.size, 4);
      assert.strictEqual(empty.pixels.length, 64);
      assert.isTrue(empty.pixels.every((value) => value === 0));

      const half = createBayerTileData(4, 0.5, [10, 20, 30, 1]);
      let lit = 0;
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const offset = (y * 4 + x) * 4;
          const rank = BAYER_4X4[y]?.[x] ?? 0;
          const expectLit = bayerThreshold(rank, 4) <= 0.5;
          if (expectLit) lit += 1;
          assert.strictEqual(half.pixels[offset], expectLit ? 10 : 0);
          assert.strictEqual(half.pixels[offset + 1], expectLit ? 20 : 0);
          assert.strictEqual(half.pixels[offset + 2], expectLit ? 30 : 0);
          assert.strictEqual(half.pixels[offset + 3], expectLit ? 255 : 0);
        }
      }
      assert.strictEqual(lit, 8);

      const full = createBayerTileData(8, 1, [255, 128, 0, 0.5]);
      assert.strictEqual(full.size, 8);
      assert.strictEqual(full.pixels.length, 256);
      for (let offset = 0; offset < 256; offset += 4) {
        assert.strictEqual(full.pixels[offset], 255);
        assert.strictEqual(full.pixels[offset + 1], 128);
        assert.strictEqual(full.pixels[offset + 2], 0);
        assert.strictEqual(full.pixels[offset + 3], 128);
      }
    }),
  );

  it.effect("publishes threshold textures for 4x4 and 8x8 matrices", () =>
    Effect.sync(() => {
      const bytes4 = bayerTextureBytes(4);
      assert.strictEqual(bytes4.length, 16);
      const bytes8 = bayerTextureBytes(8);
      assert.strictEqual(bytes8.length, 64);
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const rank = BAYER_4X4[y]?.[x] ?? 0;
          assert.strictEqual(bytes4[y * 4 + x], Math.round(bayerThreshold(rank, 4) * 255));
        }
      }
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const rank = BAYER_8X8[y]?.[x] ?? 0;
          assert.strictEqual(bytes8[y * 8 + x], Math.round(bayerThreshold(rank, 8) * 255));
        }
      }
      assert.isAbove(new Set(bytes8).size, 60);
    }),
  );

  it.effect("ships a GLSL snippet using the canonical 4x4 Bayer ranks", () =>
    Effect.sync(() => {
      assert.include(BAYER_GLSL_SNIPPET, "uniform float uDitherPitch");
      assert.include(BAYER_GLSL_SNIPPET, "const int PB_BAYER4[16]");
      assert.include(BAYER_GLSL_SNIPPET, "0,  8,  2, 10");
      assert.include(BAYER_GLSL_SNIPPET, "15,  7, 13,  5");
      assert.include(BAYER_GLSL_SNIPPET, "float pbBayerThreshold");
      assert.include(BAYER_GLSL_SNIPPET, "vec3 pbDither");
      assert.include(BAYER_GLSL_SNIPPET, "(float(pbBayerRank(cell, size)) + 0.5)");
    }),
  );
});

describe("declarative Plot adapter", () => {
  const validSpec: PlotSpec = decodePlotSpec({
    id: "plot-alpha",
    title: "Alpha </script><script> alert(1) </script>",
    caption: "A caption",
    xLabel: "Epoch",
    yLabel: "Score",
    data: [
      { id: "a", label: "Alpha", x: 1, y: 0.4, series: "s1" },
      { id: "b", label: "Beta", x: 2, y: 0.75, series: "s1" },
      { id: "c", label: "Gamma", x: 3, y: 0.55, series: "s2" },
    ],
    marks: [
      { type: "bar", series: "s1", dither: "bayer4", ditherDensity: 0.5 },
      { type: "line", series: "s1", color: "#336699" },
      { type: "dot", series: "s2" },
      { type: "scatter", series: "s2", dither: "bayer8", ditherDensity: 0.7 },
    ],
  });

  it.effect("validates PlotSpec JSON with Effect Schema and rejects invalid input", () =>
    Effect.sync(() => {
      assert.strictEqual(validSpec.id, "plot-alpha");
      assert.strictEqual(validSpec.marks.length, 4);
      const ok = validatePlotSpecJson(JSON.stringify(validSpec));
      assert.isTrue(ok.ok);
      if (ok.ok) {
        assert.strictEqual(ok.spec.title, validSpec.title);
        assert.deepStrictEqual(ok.spec.data, validSpec.data);
      }
      const badJson = validatePlotSpecJson("{not json");
      assert.isFalse(badJson.ok);
      const badShape = validatePlotSpecJson('{"id":"x","title":"t","data":"nope","marks":[]}');
      assert.isFalse(badShape.ok);
      const badMark = validatePlotSpecJson(
        '{"id":"x","title":"t","data":[],"marks":[{"type":"pie"}]}',
      );
      assert.isFalse(badMark.ok);
      assert.isTrue(Option.isSome(decodeCubeDatasetJson('{"proposals":[]}')));
    }),
  );

  it.effect("renders inline JSON, SVG poster marks and companion table with all mark types", () =>
    Effect.sync(() => {
      const html = renderPlotFigure(validSpec);
      assert.include(html, '<figure data-slot="viz" data-viz-tier="2" id="plot-alpha">');
      const dataMatch =
        /<script type="application\/json" id="plot-alpha-data" data-viz-data>([\s\S]*?)<\/script>/u.exec(
          html,
        );
      assert.isNotNull(dataMatch);
      assert.include(dataMatch?.[1] ?? "", "\\u003c/script\\u003e");
      assert.include(html, "data-viz-companion");
      assert.include(html, "<table");
      assert.include(html, "<svg");
      assert.include(html, 'data-viz-id="a"');
      assert.include(html, 'data-viz-id="b"');
      assert.include(html, 'data-viz-id="c"');
      assert.include(html, 'data-mark="bar"');
      assert.include(html, 'data-mark="line"');
      assert.include(html, 'data-mark="dot"');
      assert.include(html, 'data-mark="scatter"');
      assert.include(html, 'data-dither="bayer4"');
      assert.include(html, 'data-dither-density="0.5"');
      assert.include(html, "url(#plot-alpha-dither-1)");
      assert.include(html, "url(#plot-alpha-dither-2)");
      assert.notInclude(html, "</script><script>");
      assert.include(html, "\\u003c/script\\u003e");
      assert.notInclude(html, "new Function");
      assert.notInclude(html, "eval(");

      // Bar chart with positive values 10 and 20 must include 0 in Y domain and keep outer bars unclipped.
      const barHtml = renderPlotFigure(
        decodePlotSpec({
          id: "bars-two",
          title: "Two bars",
          data: [
            { id: "b1", label: "First", x: 1, y: 10 },
            { id: "b2", label: "Second", x: 2, y: 20 },
          ],
          marks: [{ type: "bar" }],
        }),
      );
      const rects = [
        ...barHtml.matchAll(
          /<rect\b[^>]*x="([\d.]+)"[^>]*width="([\d.]+)"[^>]*height="([\d.]+)"/gu,
        ),
      ];
      assert.strictEqual(rects.length, 2);
      for (const rect of rects) {
        const x = Number(rect[1]);
        const width = Number(rect[2]);
        const height = Number(rect[3]);
        assert.isAbove(height, 0, "positive bar must have non-zero height");
        assert.isAtLeast(x, 64, "left bar edge must stay inside plot frame");
        assert.isAtMost(x + width, 612, "right bar edge must stay inside plot frame");
      }

      // Single negative bar (-10) must stay inside [44, 324] Y bounds (domain -10..0).
      const negBarHtml = renderPlotFigure(
        decodePlotSpec({
          id: "bar-neg",
          title: "Negative bar",
          data: [{ id: "n1", label: "Drop", x: 1, y: -10 }],
          marks: [{ type: "bar" }],
        }),
      );
      const negRect = /<rect\b[^>]*y="([\d.]+)"[^>]*height="([\d.]+)"/u.exec(negBarHtml);
      assert.isNotNull(negRect);
      const ny = Number(negRect?.[1]);
      const nh = Number(negRect?.[2]);
      assert.isAtLeast(ny, 44);
      assert.isAtMost(ny + nh, 324.01);

      // Mixed ungrouped (series: undefined) and named-series rows must render disjoint line groups without duplicate points.
      const mixedLineHtml = renderPlotFigure(
        decodePlotSpec({
          id: "line-mixed",
          title: "Mixed series",
          data: [
            { id: "u1", label: "Base 1", x: 1, y: 10 },
            { id: "u2", label: "Base 2", x: 2, y: 20 },
            { id: "s1", label: "Named 1", x: 1, y: 30, series: "named" },
            { id: "s2", label: "Named 2", x: 2, y: 40, series: "named" },
          ],
          marks: [{ type: "line" }],
        }),
      );
      const polylines = [...mixedLineHtml.matchAll(/<polyline\b[^>]*points="([^"]+)"/gu)];
      assert.strictEqual(polylines.length, 2);
      assert.strictEqual((polylines[0]?.[1] ?? "").split(" ").length, 2);
      assert.strictEqual((polylines[1]?.[1] ?? "").split(" ").length, 2);
      const lineCircles = [...mixedLineHtml.matchAll(/<circle\b[^>]*data-mark="line"/gu)];
      assert.strictEqual(lineCircles.length, 4);
    }),
  );

  it.effect("plot-adapter source contains zero new Function or eval use", () =>
    Effect.sync(() => {
      const source = readFileSync(join(UI_SRC, "viz/plot-adapter.ts"), "utf8");
      assert.notMatch(source, /new\s+Function\b/u);
      assert.notMatch(source, /\beval\s*\(/u);
      assert.notMatch(source, /\bJSON\.parse\b/u);
      assert.include(source, "Schema.fromJsonString");
    }),
  );
});

describe("reference cube fixture", () => {
  const html = buildReferenceCubeHtml();
  const bytes = Buffer.byteLength(html, "utf8");

  it.effect("stays under 512 KiB with meta, selectors and keyboard bindings", () =>
    Effect.sync(() => {
      assert.isBelow(bytes, 524288);
      assert.isAbove(bytes, 20000);
      assert.include(
        html,
        '<meta name="pressbed-ui" content="1 pack=index archetype=report interactive=viz">',
      );
      for (const id of [
        "pq-canvas",
        "rankings",
        "filters",
        "presets",
        "weights",
        "orbit",
        "reset",
        "zin",
        "zout",
        "insp",
      ]) {
        assert.include(html, `id="${id}"`, `missing #${id}`);
      }
      for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "+", "-", "r"]) {
        assert.include(html, key, `missing keyboard binding ${key}`);
      }
      assert.match(html, /keydown/iu);
      assert.match(html, /prefers-reduced-motion/iu);
      assert.match(html, /prefers-color-scheme/iu);
      assert.include(html, 'data-theme="light"');
      assert.include(html, 'data-theme="dark"');
    }),
  );

  it.effect("embeds 8–10 proposals with stable IDs and matching marks/rows", () =>
    Effect.sync(() => {
      const match =
        /<script type="application\/json" id="pq-data" data-viz-data>([\s\S]*?)<\/script>/u.exec(
          html,
        );
      assert.isNotNull(match);
      const decoded = decodeCubeDatasetJson(match?.[1] ?? "");
      assert.isTrue(Option.isSome(decoded));
      if (Option.isSome(decoded)) {
        const proposals = decoded.value.proposals;
        assert.isAtLeast(proposals.length, 8);
        assert.isAtMost(proposals.length, 10);
        assert.strictEqual(proposals.length, 10);
        const ids = proposals.map((proposal) => proposal.id);
        assert.strictEqual(new Set(ids).size, ids.length);
        for (const id of [
          "slh-dsa",
          "ml-dsa",
          "fn-dsa",
          "sphincs-plus",
          "xmss",
          "lattice-compact",
          "bip-360-p2mr",
          "shrinqs",
          "p-521-hybrid",
          "hash-compact",
        ]) {
          assert.include(ids, id);
        }
        for (const proposal of proposals) {
          assert.isAbove(proposal.signatureBytes, 0);
          assert.isAbove(proposal.verifyMs, 0);
          assert.include(
            html,
            `data-viz-id="${proposal.id}"`,
            `missing mark/row for ${proposal.id}`,
          );
        }
      }
    }),
  );

  it.effect("has zero network references and a valid sha256 for the bundle script", () =>
    Effect.sync(() => {
      assert.notMatch(
        html,
        /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b/iu,
      );
      assert.notMatch(html, /<script\b[^>]*\bsrc\s*=/iu);
      assert.notMatch(html, /<link\b/iu);
      assert.notMatch(html, /\b(?:src|href)\s*=\s*["'](?:https?:)?\/\//iu);
      const script =
        /<script data-pb-viz-bundle data-pb-viz-sha256="([0-9a-f]{64})">([\s\S]*?)<\/script>/u.exec(
          html,
        );
      assert.isNotNull(script);
      const declared = script?.[1] ?? "";
      const body = script?.[2] ?? "";
      assert.isAbove(body.length, 1000);
      const actual = createHash("sha256").update(body, "utf8").digest("hex");
      assert.strictEqual(actual, declared);
      assert.include(body, "data-exploring");
      assert.include(body, "ArrowLeft");
      assert.include(body, "prefers-reduced-motion");
      assert.include(body, "requestAnimationFrame");
    }),
  );
});
