/** Waves 4–6: Studio & Index palettes, 12 curated pairings, pure-space CSS, Postplan/T3 targets, and Reference Cube verification. */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { join } from "node:path";
import { readText, UI_DIR } from "../src/assets.ts";
import { bundle } from "../src/bundler.ts";
import * as T from "../src/color/tokens.ts";
import * as V from "../src/color/validate.ts";
import { SUPPORTED_PAIRINGS } from "../src/contract.ts";
import { verifyHtml } from "../src/verify.ts";
import { buildReferenceCubeHtml } from "../src/viz/reference-cube.ts";

const STYLE_RE = /<style id="tp-ui"[^>]*>([\s\S]*?)<\/style>/u;

const styleCss = (html: string): string => {
  const match = STYLE_RE.exec(html);
  const css = match?.[1] ?? "";
  assert.isAbove(css.length, 0, "expected bundled Pigment CSS");
  return css;
};

describe("Waves 4–6 Studio and Index palettes", () => {
  it.effect("solves studio and index light/dark palettes with zero WCAG or CVD failures", () =>
    Effect.sync(() => {
      for (const [id, lightBg, darkBg, viz] of [
        ["studio", "#f3f0ea", "#1f2428", "tol-muted"],
        ["index", "#f1f2f0", "#121212", "okabe-ito"],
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

describe("Waves 4–6 full 12 curated pairings and pure-space law", () => {
  it.effect(
    "bundles all 12 curated pairings cleanly with matching pack/layout chunks and zero warnings",
    () =>
      Effect.sync(() => {
        assert.strictEqual(SUPPORTED_PAIRINGS.length, 12);
        for (const pairing of SUPPORTED_PAIRINGS) {
          const source =
            '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
            '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">' +
            `<meta name="pressbed-ui" content="1 pack=${pairing.pack} archetype=${pairing.archetype}">` +
            `<title>${pairing.pack}/${pairing.archetype}</title></head>` +
            "<body><main><h1>Title</h1><p>Body paragraph.</p></main></body></html>";
          const [bundled, meta] = bundle(source, "standalone");
          assert.deepStrictEqual(
            meta.warnings,
            [],
            `${pairing.pack}/${pairing.archetype} warnings`,
          );
          assert.strictEqual(meta.uiPack, pairing.pack);
          assert.strictEqual(meta.uiArchetype, pairing.archetype);
          assert.strictEqual(meta.uiTheme, pairing.pack);
          const css = styleCss(bundled);
          assert.include(css, "@layer tp.pack{");
          assert.include(css, "@layer tp.layouts{");
          assert.isTrue(verifyHtml(bundled).ok, `${pairing.pack}/${pairing.archetype} verifyHtml`);
        }
      }),
  );

  it.effect(
    "enforces pure-space CSS across Studio, Index, Spec, Comparison, Portfolio, and Report",
    () =>
      Effect.sync(() => {
        for (const rel of [
          "packs/studio.css",
          "packs/index.css",
          "layouts/spec.css",
          "layouts/comparison.css",
          "layouts/portfolio.css",
          "layouts/report.css",
        ]) {
          const css = readText(join(UI_DIR, rel));
          assert.notMatch(
            css,
            /border-(?:left|inline-start)\s*:/iu,
            `${rel} must not use left-accent borders`,
          );
          assert.notMatch(css, /box-shadow\s*:/iu, `${rel} must not add default card shadows`);
        }
        const specCss = readText(join(UI_DIR, "layouts/spec.css"));
        assert.include(specCss, ".pb-fold-toggle");
        assert.include(
          specCss,
          "@media (min-width: 1024px) and (min-height: 481px) and (hover: hover)",
        );
      }),
  );

  it.effect("supports Postplan flattening and T3-embed targets across all 4 launch packs", () =>
    Effect.sync(() => {
      for (const pack of ["press", "grid", "studio", "index"] as const) {
        const archetype = pack === "index" ? "report" : pack === "grid" ? "decision" : "article";
        const source =
          '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
          '<meta name="viewport" content="width=device-width, initial-scale=1">' +
          `<meta name="pressbed-ui" content="1 pack=${pack} archetype=${archetype}"><title>${pack}</title></head>` +
          "<body><main><h1>Heading</h1><p>Copy</p></main></body></html>";
        const [postplanHtml, postplanMeta] = bundle(source, "postplan");
        assert.deepStrictEqual(postplanMeta.warnings, []);
        assert.include(postplanHtml, "Content-Security-Policy");
        assert.isTrue(verifyHtml(postplanHtml).ok, `${pack} postplan verify`);

        const [embedHtml, embedMeta] = bundle(source, "t3-embed");
        assert.deepStrictEqual(embedMeta.warnings, []);
        assert.notInclude(styleCss(embedHtml), "--background:light-dark(");
        assert.isTrue(verifyHtml(embedHtml).ok, `${pack} t3-embed verify`);
      }
    }),
  );

  it.effect("verifies Index / Report Reference Cube under interactive=viz profile", () =>
    Effect.sync(() => {
      const cubeHtml = buildReferenceCubeHtml();
      const report = verifyHtml(cubeHtml);
      assert.deepStrictEqual(report.errors, []);
      assert.deepStrictEqual(report.warnings, []);
      assert.isTrue(report.ok);
      assert.isTrue(report.optedIn);
      assert.strictEqual(report.slots["viz"], 1);
    }),
  );
});
