import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { bundle, extractStampVersion, isNewerUiVersion, UI_VERSION } from "../src/bundler.ts";
import { contrastRatio } from "../src/color/solve.ts";
import { validateAll } from "../src/color/validate.ts";
import { lint } from "../src/lint.ts";
import { renderPlotFigure } from "../src/viz/plot-adapter.ts";

describe("product craft shift-left invariants", () => {
  it.effect("bumps UI_VERSION past 1.0.0 and compares versions accurately", () =>
    Effect.sync(() => {
      assert.isTrue(isNewerUiVersion(UI_VERSION, "1.0.0"));
      assert.isTrue(isNewerUiVersion("2.0.0", UI_VERSION));
      assert.isFalse(isNewerUiVersion(UI_VERSION, UI_VERSION));
      assert.isFalse(isNewerUiVersion("0.9.9", "1.0.0"));
      assert.strictEqual(
        extractStampVersion('<style id="tp-ui" data-tailplan-ui="9.2.1">a{}</style>'),
        "9.2.1",
      );
      assert.isUndefined(extractStampVersion("<style>a{}</style>"));
    }),
  );

  it.effect("validates all themes, dark/light finance soft surfaces, and sequential ramps", () =>
    Effect.sync(() => {
      const issues = validateAll();
      assert.deepStrictEqual(issues, []);
    }),
  );

  it.effect(
    "keeps t3-embed sequential level 4 and 5 ink WCAG-readable in light and dark modes",
    () =>
      Effect.sync(() => {
        const page = `<!doctype html><html><head><meta name="pressbed-ui" content="1 index report"><title>Embed</title></head><body><div data-slot="viz" style="color:var(--seq-ink-5);background:var(--seq-5)">x</div></body></html>`;
        const [bundled] = bundle(page, "t3-embed");
        assert.include(bundled, "--seq-ink-4:#000000");
        assert.include(bundled, "--seq-ink-5:light-dark(#ffffff,#000000)");
        assert.isAtLeast(contrastRatio("#000000", "#6fb1ff"), 4.5);
        assert.isAtLeast(contrastRatio("#ffffff", "#2563eb"), 4.5);
      }),
  );

  it.effect("scopes data-ui-mode=auto without overriding a pinned light root mode", () =>
    Effect.sync(() => {
      const page = `<!doctype html><html><head><meta name="pressbed-ui" content="1 pack=press archetype=article mode=light"><title>Pinned</title></head><body><section data-ui-mode="auto"><p>Island</p></section></body></html>`;
      const [bundled] = bundle(page, "standalone");
      assert.notInclude(bundled, ":root:not([data-ui-mode]){color-scheme:dark}");
      assert.include(bundled, '[data-ui-mode="auto"]{color-scheme:dark}');
      assert.include(bundled, '[data-ui-mode="auto"]{color-scheme:light}');
    }),
  );

  it.effect("keeps pinned theme aliases like flexoki-light pinned to light on dark systems", () =>
    Effect.sync(() => {
      const page = `<!doctype html><html><head><meta name="pressbed-ui" content="1 theme=flexoki-light"><title>Flexoki</title></head><body><main><p>Light</p></main></body></html>`;
      const [bundled] = bundle(page, "standalone");
      assert.notInclude(bundled, ":root:not([data-ui-mode]){color-scheme:dark}");
      assert.include(bundled, ":root{color-scheme:light;");
    }),
  );

  it.effect(
    "flags literal backtick markdown tokens in visible copy but ignores code elements",
    () =>
      Effect.sync(() => {
        const bad = `<!doctype html><html><head><meta name="pressbed-ui" content="1"></head><body><figure data-slot="viz"><figcaption>Palette (\`cb-safe\`)</figcaption></figure></body></html>`;
        const issues = lint(bad);
        assert.isTrue(issues.some((i) => i.code === "ui-raw-markdown"));

        const good = `<!doctype html><html><head><meta name="pressbed-ui" content="1"></head><body><p>Use <code>cb-safe</code> for CVD.</p><pre>\`verbatim\`</pre></body></html>`;
        const clean = lint(good);
        assert.isFalse(clean.some((i) => i.code === "ui-raw-markdown"));
      }),
  );

  it.effect(
    "renders mobile-legible >=12px --pb-min-w, circle dot swatch, and deduplicated legend labels",
    () =>
      Effect.sync(() => {
        const html = renderPlotFigure({
          id: "yield-curve",
          title: "Yield Curve",
          presentation: "slide",
          data: [
            { id: "2y", label: "2Y", x: "2Y", y: 4.5, series: "Treasury Curve" },
            { id: "10y", label: "10Y", x: "10Y", y: 4.2, series: "Treasury Curve" },
            { id: "30y", label: "30Y", x: "30Y", y: 4.4, series: "Treasury Curve" },
          ],
          marks: [
            { type: "line", series: "Treasury Curve", label: "Treasury Curve" },
            { type: "dot", series: "Treasury Curve", label: "Tenor Points" },
          ],
        });
        assert.include(html, "--pb-min-w:");
        assert.include(html, '<circle cx="13" cy="9" r="5"');
        assert.notInclude(html, "Treasury Curve · Treasury Curve");
        assert.notInclude(html, "Tenor Points · Tenor Points");
      }),
  );
});
