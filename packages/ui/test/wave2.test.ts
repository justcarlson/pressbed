/** Wave 2: 10-layer cascade, pack-safe density/base/print, value-aware bundler, and --viz-1..8 aliases. */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { bundle, chunks, Composer, parseCondition, scan, type Condition } from "../src/bundler.ts";
import { lint } from "../src/lint.ts";
import { knownSlots } from "../src/registry.ts";
import { verifyHtml } from "../src/verify.ts";

const STYLE_RE = /<style id="tp-ui"[^>]*>([\s\S]*?)<\/style>/u;

const styleCss = (html: string): string => {
  const match = STYLE_RE.exec(html);
  const css = match?.[1] ?? "";
  assert.isAbove(css.length, 0, "expected a Pigment style block");
  return css;
};

const page = (metaContent: string, body = "<p>Body</p>", extraHead = ""): string =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  `<meta name="pressbed-ui" content="${metaContent}">${extraHead}<title>Wave 2</title></head>` +
  `<body><main>${body}</main></body></html>`;

describe("10-layer cascade and pack-safe density/base/print", () => {
  it.effect("declares the exact 10-layer cascade with print last", () =>
    Effect.sync(() => {
      const [out] = bundle(page("1"));
      const css = styleCss(out);
      const expectedPrefix =
        "@layer tp.reset,tp.tokens,tp.pack,tp.density,tp.base,tp.primitives,tp.blocks,tp.layouts,tp.wireframes,tp.print;";
      assert.isTrue(css.startsWith(expectedPrefix));

      const layerChunks = chunks();
      const printIndex = layerChunks.findIndex((c) => c.file === "print.css");
      assert.strictEqual(printIndex, layerChunks.length - 1);
      assert.include(css, "@layer tp.print{@media print{");
      assert.include(css, "position:static;max-height:none;overflow:visible");
    }),
  );

  it.effect("keeps root typography fallbacks in tp.reset and out of tp.base", () =>
    Effect.sync(() => {
      const [out] = bundle(page("1"));
      const css = styleCss(out);
      const resetStart = css.indexOf("@layer tp.reset{");
      const tokensStart = css.indexOf("@layer tp.tokens{");
      const baseStart = css.indexOf("@layer tp.base{");
      const printStart = css.indexOf("@layer tp.print{");
      assert.isAbove(resetStart, -1);
      assert.isAbove(tokensStart, resetStart);
      assert.isAbove(baseStart, tokensStart);
      assert.isAbove(printStart, baseStart);

      const resetCss = css.slice(resetStart, tokensStart);
      const baseCss = css.slice(baseStart, printStart);
      assert.include(resetCss, "--font-serif:");
      assert.include(resetCss, "--font-body:var(--font-sans)");
      assert.include(resetCss, "--font-heading:var(--font-serif)");
      assert.include(resetCss, "--heading-weight:600");
      assert.notInclude(baseCss, ":root{");
      assert.include(baseCss, "font-family:var(--font-body,var(--font-sans))");
      assert.include(baseCss, "font-weight:var(--heading-weight,600)");
    }),
  );

  it.effect(
    "wires --pack-measure and --pack-space-base while keeping mobile density authoritative",
    () =>
      Effect.sync(() => {
        const [out] = bundle(page("1"));
        const css = styleCss(out);
        const densityStart = css.indexOf("@layer tp.density{");
        const baseStart = css.indexOf("@layer tp.base{");
        const densityCss = css.slice(densityStart, baseStart);

        assert.include(densityCss, "--space:var(--pack-space-base,1rem)");
        assert.include(densityCss, "--measure:var(--pack-measure,68ch)");
        assert.include(densityCss, "@media (max-width:480px){:root{--gutter:16px;--measure:100%}}");
        assert.include(densityCss, "@media (pointer:coarse){:root{--tap:44px}");
        assert.include(densityCss, "calc(var(--pack-space-base,1rem) * 1.125)");
        assert.include(densityCss, "calc(var(--pack-space-base,1rem) * 0.75)");
      }),
  );
});

describe("value-aware bundler and meta predicates", () => {
  it.effect("parses value-aware meta chunk conditions and rejects malformed ones", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(Option.getOrUndefined(parseCondition("meta:pack=press")), {
        kind: "meta",
        key: "pack",
        values: ["press"],
      } satisfies Condition);
      assert.deepStrictEqual(Option.getOrUndefined(parseCondition("meta:pack=press|studio")), {
        kind: "meta",
        key: "pack",
        values: ["press", "studio"],
      } satisfies Condition);
      assert.deepStrictEqual(Option.getOrUndefined(parseCondition("meta:archetype=spec")), {
        kind: "meta",
        key: "archetype",
        values: ["spec"],
      } satisfies Condition);
      assert.deepStrictEqual(Option.getOrUndefined(parseCondition("meta:interactive=viz")), {
        kind: "meta",
        key: "interactive",
        values: ["viz"],
      } satisfies Condition);
      assert.isTrue(Option.isNone(parseCondition("meta:")));
      assert.isTrue(Option.isNone(parseCondition("meta:=press")));
      assert.isTrue(Option.isNone(parseCondition("meta:pack=")));
      assert.isTrue(Option.isNone(parseCondition("meta:pack")));
    }),
  );

  it.effect(
    "matches meta predicates against resolved design values including archetype defaults",
    () =>
      Effect.sync(() => {
        const implicitGrid = new Composer(scan(page("1 archetype=decision")), "standalone");
        assert.strictEqual(implicitGrid.resolvedArchetype, "decision");
        assert.strictEqual(implicitGrid.resolvedPack, "grid");
        assert.isTrue(implicitGrid.wants({ kind: "meta", key: "pack", values: ["grid"] }));
        assert.isFalse(implicitGrid.wants({ kind: "meta", key: "pack", values: ["press"] }));
        assert.isTrue(
          implicitGrid.wants({ kind: "meta", key: "archetype", values: ["decision", "spec"] }),
        );
        assert.isTrue(implicitGrid.wants({ kind: "meta", key: "interactive", values: ["static"] }));
        assert.isFalse(implicitGrid.wants({ kind: "meta", key: "interactive", values: ["viz"] }));

        const implicitArchetype = new Composer(scan(page("1 pack=grid")), "standalone");
        assert.strictEqual(implicitArchetype.resolvedPack, "grid");
        assert.strictEqual(implicitArchetype.resolvedArchetype, "decision");
        assert.isTrue(
          implicitArchetype.wants({ kind: "meta", key: "archetype", values: ["decision"] }),
        );

        const accented = new Composer(scan(page("1 accent=cobalt")), "standalone");
        assert.isTrue(accented.wants({ kind: "meta", key: "accent", values: ["cobalt"] }));
        assert.isFalse(accented.wants({ kind: "meta", key: "seed", values: ["cobalt"] }));
        const seeded = new Composer(scan(page("1 seed=#1D4ED8")), "standalone");
        assert.isTrue(seeded.wants({ kind: "meta", key: "seed", values: ["#1d4ed8"] }));
        const hued = new Composer(scan(page("1 hue=220")), "standalone");
        assert.isTrue(hued.wants({ kind: "meta", key: "hue", values: ["220"] }));

        const explicitViz = new Composer(
          scan(page("1 pack=index archetype=report interactive=viz")),
          "standalone",
        );
        assert.strictEqual(explicitViz.resolvedPack, "index");
        assert.strictEqual(explicitViz.resolvedArchetype, "report");
        assert.strictEqual(explicitViz.rootInteractive, "viz");
        assert.isTrue(explicitViz.wants({ kind: "meta", key: "pack", values: ["index"] }));
        assert.isTrue(explicitViz.wants({ kind: "meta", key: "archetype", values: ["report"] }));
        assert.isTrue(explicitViz.wants({ kind: "meta", key: "interactive", values: ["viz"] }));
        assert.isTrue(explicitViz.vizNeeded);
      }),
  );

  it.effect("records pack, archetype, interactive, and validation warnings in BundleMeta", () =>
    Effect.sync(() => {
      const [, validMeta] = bundle(page("1 pack=grid archetype=decision"));
      assert.strictEqual(validMeta.uiPack, "grid");
      assert.strictEqual(validMeta.uiArchetype, "decision");
      assert.strictEqual(validMeta.uiInteractive, "static");
      assert.deepStrictEqual(validMeta.warnings, []);

      const [, badPair] = bundle(
        page("1 pack=grid archetype=article", '<figure data-slot="viz"></figure>'),
      );
      assert.strictEqual(badPair.uiPack, "press");
      assert.strictEqual(badPair.uiArchetype, "article");
      assert.strictEqual(badPair.uiViz, "tol-muted");
      assert.include(
        badPair.warnings.join("\n"),
        'Pack "grid" does not support archetype "article". Use pack "press" or "studio".',
      );
      const pairReport = verifyHtml(bundle(page("1 pack=grid archetype=article"))[0]);
      assert.isTrue(pairReport.warnings.some((w) => w.code === "ui-unsupported-pairing"));

      const [, legacyPack] = bundle(page("1 pack=warm-editorial"));
      assert.strictEqual(legacyPack.uiPack, "warm-editorial");
      assert.isNull(legacyPack.uiArchetype);
      assert.strictEqual(legacyPack.uiTheme, "warm-editorial");
      assert.deepStrictEqual(legacyPack.warnings, []);

      const [, conflict] = bundle(page("1 theme=graphite surface=slate"));
      assert.include(conflict.warnings, "Set theme or surface, not both.");
      const conflictReport = verifyHtml(bundle(page("1 theme=graphite surface=slate"))[0]);
      assert.isTrue(conflictReport.warnings.some((w) => w.code === "ui-context-conflict"));

      const [, badValues] = bundle(page("1 pack=nope archetype=nope interactive=nope"));
      assert.include(badValues.warnings, "Unknown root data-ui-pack: nope");
      assert.include(badValues.warnings, "Unknown root data-ui-archetype: nope");
      assert.include(badValues.warnings, "Unknown root data-ui-interactive: nope");
    }),
  );

  it.effect("preserves full legacy warm-editorial and data-ui-theme compatibility", () =>
    Effect.sync(() => {
      const legacyHtml =
        '<!doctype html><html lang="en" data-ui-theme="warm-editorial"><head>' +
        '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<meta name="tailplan-ui" content="1"><title>Legacy</title></head>' +
        "<body><main><p>Hi</p></main></body></html>";
      const [out, meta] = bundle(legacyHtml);
      assert.strictEqual(meta.uiTheme, "warm-editorial");
      assert.isNull(meta.uiPack);
      assert.isNull(meta.uiArchetype);
      assert.strictEqual(meta.uiInteractive, "static");
      assert.deepStrictEqual(meta.warnings, []);
      assert.include(out, "--background:light-dark(#faf6ee,#1c1b18)");
      assert.strictEqual(bundle(out)[0], out);
    }),
  );
});

describe("reserved viz slot and --viz-1..8 token aliases", () => {
  it.effect("recognizes data-slot=viz and emits --viz-1..8 aliases across targets", () =>
    Effect.sync(() => {
      assert.isTrue(knownSlots().has("viz"));

      const vizHtml = page("1 pack=index archetype=report", '<figure data-slot="viz"></figure>');
      const [standalone, standaloneMeta] = bundle(vizHtml, "standalone");
      assert.strictEqual(standaloneMeta.uiViz, "okabe-ito");
      assert.deepStrictEqual(standaloneMeta.warnings, []);
      for (let i = 1; i <= 8; i++) {
        assert.include(standalone, `--viz-${i}:var(--chart-${i})`);
      }

      const [embed] = bundle(vizHtml, "t3-embed");
      const embedCss = styleCss(embed);
      const embedTokens = embedCss.slice(
        embedCss.indexOf("@layer tp.tokens{"),
        embedCss.indexOf("@layer tp.density{"),
      );
      for (let i = 1; i <= 8; i++) {
        assert.include(embedTokens, `--viz-${i}:var(--chart-${i})`);
      }
      assert.notInclude(embedTokens, ":root{");
      assert.notInclude(embedTokens, ":where(body){--chart-1:");

      const issues = lint(standalone);
      assert.deepStrictEqual(issues, []);
    }),
  );

  it.effect("detects --viz-N usage in inline styles and style blocks", () =>
    Effect.sync(() => {
      const inlineViz = page("1", '<div style="color: var(--viz-3)">Data</div>');
      const [out, meta] = bundle(inlineViz);
      assert.strictEqual(meta.uiViz, "editorial");
      assert.include(out, "--viz-3:var(--chart-3)");
    }),
  );

  it.effect("skips 10-layer generated theme styles in lint without hiding authored rules", () =>
    Effect.sync(() => {
      const generated =
        "@layer tp.reset,tp.tokens,tp.pack,tp.density,tp.base,tp.primitives,tp.blocks,tp.layouts,tp.wireframes,tp.print;" +
        "@layer tp.tokens{:root{color-scheme:light}}" +
        "@layer tp.blocks { @media (max-width: 640px){p{margin:0}} }";
      const html = [
        '<!doctype html><html lang="en"><head>',
        '<meta name="pressbed-ui" content="1">',
        '<meta name="pressbed-theme" content="{}">',
        `<style>${generated}</style>`,
        "<style>@media (max-width: 640px){p{color:red}}</style>",
        "</head><body><p>ok</p></body></html>",
      ].join("\n");
      assert.deepStrictEqual(
        lint(html).map((item) => ({ code: item.code, line: item.line })),
        [{ code: "ui-breakpoint", line: 5 }],
      );
    }),
  );
});
