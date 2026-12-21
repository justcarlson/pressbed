/** Wave 3: Press & Grid palettes, pure-space packs/layouts, tree-shaking, and vertical slices. */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";
import { readText, UI_DIR } from "../src/assets.ts";
import { bundle } from "../src/bundler.ts";
import * as T from "../src/color/tokens.ts";
import * as V from "../src/color/validate.ts";
import { renderDitheredBarChart, renderDotStemPlot } from "../src/viz-tier1.ts";
import { verifyHtml } from "../src/verify.ts";

const STYLE_RE = /<style id="tp-ui"[^>]*>([\s\S]*?)<\/style>/u;

const styleCss = (html: string): string => {
  const match = STYLE_RE.exec(html);
  const css = match?.[1] ?? "";
  assert.isAbove(css.length, 0, "expected bundled Pigment CSS");
  return css;
};

describe("Wave 3 Press and Grid palettes", () => {
  it.effect("solves press and grid light/dark palettes with zero WCAG or CVD failures", () =>
    Effect.sync(() => {
      for (const [id, lightBg, darkBg, viz] of [
        ["press", "#faf9f6", "#151412", "tol-muted"],
        ["grid", "#ffffff", "#0a0a0a", "okabe-ito"],
      ] as const) {
        const themeColor = T.themeColor("theme", id);
        assert.strictEqual(themeColor.light, lightBg);
        assert.strictEqual(themeColor.dark, darkBg);
        assert.strictEqual(T.contextViz("theme", id), viz);
        for (const mode of ["light", "dark"] as const) {
          for (const contrast of ["normal", "more"] as const) {
            const tokens = T.modeTokens("theme", id, mode, { contrast });
            assert.deepStrictEqual(
              V.checkMode(tokens, { contrast, label: `${id}:${mode}:${contrast}:` }),
              [],
            );
          }
          const tokens = T.modeTokens("theme", id, mode);
          assert.deepStrictEqual(V.checkCvd(V.chartColors(tokens), `${id}:${mode}:`), []);
        }
      }
    }),
  );
});

describe("Wave 3 pack/layout tree-shaking and pure-space law", () => {
  it.effect("loads only the matching pack and layout CSS chunks", () =>
    Effect.sync(() => {
      const pressHtml =
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<meta name="pressbed-ui" content="1 pack=press archetype=article"><title>P</title></head>' +
        "<body><main><h1>Essay</h1><p>Body</p></main></body></html>";
      const [pressOut, pressMeta] = bundle(pressHtml);
      const pressCss = styleCss(pressOut);
      assert.strictEqual(pressMeta.uiPack, "press");
      assert.strictEqual(pressMeta.uiArchetype, "article");
      assert.strictEqual(pressMeta.uiTheme, "press");
      assert.include(pressCss, "@layer tp.pack{");
      assert.include(pressCss, "Newsreader");
      assert.notInclude(pressCss, "IBM Plex Sans");
      assert.include(pressCss, "--article-section:");
      assert.notInclude(pressCss, "--decision-gap:");
      assert.include(pressOut, 'content="#faf9f6"');
      assert.include(pressOut, 'content="#151412"');

      const gridHtml =
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<meta name="pressbed-ui" content="1 pack=grid archetype=decision"><title>G</title></head>' +
        "<body><main><h1>Decision</h1><p>Body</p></main></body></html>";
      const [gridOut, gridMeta] = bundle(gridHtml);
      const gridCss = styleCss(gridOut);
      assert.strictEqual(gridMeta.uiPack, "grid");
      assert.strictEqual(gridMeta.uiArchetype, "decision");
      assert.strictEqual(gridMeta.uiTheme, "grid");
      assert.include(gridCss, "IBM Plex Sans");
      assert.include(gridCss, "IBM Plex Mono");
      assert.notInclude(gridCss, "Newsreader");
      assert.include(gridCss, "--decision-gap:");
      assert.notInclude(gridCss, "--article-section:");
      assert.include(gridOut, 'content="#ffffff"');
      assert.include(gridOut, 'content="#0a0a0a"');
    }),
  );

  it.effect("enforces the pure-space law across Press, Grid, Article, and Decision CSS", () =>
    Effect.sync(() => {
      for (const rel of [
        "packs/press.css",
        "packs/grid.css",
        "layouts/article.css",
        "layouts/decision.css",
      ]) {
        const css = readText(join(UI_DIR, rel));
        assert.notMatch(
          css,
          /border-(?:left|inline-start)\s*:/iu,
          `${rel} must not use left-accent borders`,
        );
        assert.notMatch(css, /box-shadow\s*:/iu, `${rel} must not add default card shadows`);
      }
    }),
  );

  it.effect(
    "verifies bundled Press/Article and Grid/Decision vertical slices with Tier-1 viz",
    () =>
      Effect.sync(() => {
        const pressSlice =
          '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">' +
          '<meta name="pressbed-ui" content="1 pack=press archetype=article"><title>Press</title></head>' +
          `<body><main><h1>Essay</h1>${renderDitheredBarChart({
            id: "press-bars",
            title: "Share",
            dither: "bayer4",
            rows: [
              { id: "a", label: "Alpha", value: 10, href: "https://example.com/a", seriesIndex: 1 },
              { id: "b", label: "Beta", value: 6, href: "https://example.com/b", seriesIndex: 2 },
            ],
          })}</main></body></html>`;
        const [bundledPress, pressMeta] = bundle(pressSlice);
        assert.deepStrictEqual(pressMeta.warnings, []);
        assert.strictEqual(pressMeta.uiViz, "tol-muted");
        assert.notInclude(bundledPress, "<script");
        assert.isTrue(verifyHtml(bundledPress).ok);

        const gridSlice =
          '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">' +
          '<meta name="pressbed-ui" content="1 pack=grid archetype=decision"><title>Grid</title></head>' +
          `<body><main><h1>Decision</h1>${renderDotStemPlot({
            id: "grid-dots",
            title: "Metrics",
            rows: [
              {
                id: "x",
                label: "X",
                value: 18,
                accent: true,
                href: "https://example.com/x",
                seriesIndex: 1,
              },
              { id: "y", label: "Y", value: 12, href: "https://example.com/y", seriesIndex: 2 },
            ],
          })}</main></body></html>`;
        const [bundledGrid, gridMeta] = bundle(gridSlice);
        assert.deepStrictEqual(gridMeta.warnings, []);
        assert.strictEqual(gridMeta.uiViz, "okabe-ito");
        assert.notInclude(bundledGrid, "<script");
        assert.isTrue(verifyHtml(bundledGrid).ok);
      }),
  );
});
