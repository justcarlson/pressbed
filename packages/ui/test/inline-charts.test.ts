import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { bundle, hasRenderedSvgGraphics, MAX_HTML_BYTES } from "../src/bundler.ts";
import {
  PB_INTERACTIVE_RUNTIME_BYTES,
  PB_INTERACTIVE_RUNTIME_JS,
  PB_INTERACTIVE_RUNTIME_SHA256,
} from "../src/interactive-runtime-bundle.ts";
import { orderedTargets, TRUSTED_VIZ_DIGESTS, verifyHtml } from "../src/verify.ts";
import { PB_CHART_RUNTIME_JS, PB_CHART_RUNTIME_SHA256 } from "../src/viz/chart-runtime-bundle.ts";
import { decodePlotJsonEffect } from "../src/viz/plot-adapter.ts";

const page = (metaContent: string, body: string, htmlAttrs = "", extraHead = ""): string =>
  `<!doctype html><html lang="en"${htmlAttrs ? ` ${htmlAttrs}` : ""}><head>` +
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  `<meta name="pressbed-ui" content="${metaContent}">${extraHead}<title>Inline charts</title></head>` +
  `<body><main><h1>Inline charts</h1>${body}</main></body></html>`;

const BAR_SPEC = {
  id: "sales",
  title: "Quarterly sales",
  data: [
    { id: "q1", label: "Q1", x: "Q1", y: 12, series: "Actual" },
    { id: "q2", label: "Q2", x: "Q2", y: 18, series: "Actual" },
    { id: "q1p", label: "Q1", x: "Q1", y: 10, series: "Plan" },
    { id: "q2p", label: "Q2", x: "Q2", y: 15, series: "Plan" },
  ],
  marks: [{ type: "bar" }],
};

const INTERACTIVE_SPEC = {
  ...BAR_SPEC,
  id: "sales-live",
  interactive: true,
};

describe("inline chart compilation and A1", () => {
  it.effect("compiles inline script and template plot specs and preserves strict idempotency", () =>
    Effect.sync(() => {
      for (const tag of ["script", "template"] as const) {
        const specTag =
          tag === "script"
            ? `<script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script>`
            : `<template data-viz-data>${JSON.stringify(BAR_SPEC)}</template>`;
        const raw = page(
          "1 pack=grid archetype=decision",
          `<figure data-slot="viz">${specTag}</figure>`,
        );
        const [bundled, meta] = bundle(raw);
        assert.deepStrictEqual(meta.warnings, []);
        assert.strictEqual(meta.uiInteractive, "static");
        assert.include(bundled, "<svg ");
        assert.include(bundled, "data-viz-legend");
        assert.include(bundled, "<details data-viz-table>");
        assert.notInclude(bundled, 'data-pb-chart="1"');
        assert.notInclude(bundled, "data-pb-viz-bundle");
        assert.strictEqual(bundle(bundled)[0], bundled);
        const report = verifyHtml(bundled);
        assert.deepStrictEqual(report.errors, []);
        assert.deepStrictEqual(report.warnings, []);
        assert.isTrue(report.ok);
      }
    }),
  );

  it.effect("compiles interactive inline plot specs, auto-infers viz, and hydrates once", () =>
    Effect.sync(() => {
      const raw = page(
        "1 pack=grid archetype=decision",
        `<figure data-slot="viz"><script type="application/json" data-viz-data>${JSON.stringify(INTERACTIVE_SPEC)}</script></figure>`,
      );
      const [bundled, meta] = bundle(raw);
      assert.deepStrictEqual(meta.warnings, []);
      assert.strictEqual(meta.uiInteractive, "viz");
      assert.include(bundled, 'data-pb-chart="1"');
      assert.include(bundled, "<svg ");
      assert.strictEqual((bundled.match(/<script data-pb-viz-bundle/gu) ?? []).length, 1);
      assert.include(bundled, `data-pb-viz-sha256="${PB_CHART_RUNTIME_SHA256}"`);
      assert.strictEqual(bundle(bundled)[0], bundled);
      const report = verifyHtml(bundled);
      assert.deepStrictEqual(report.errors, []);
      assert.deepStrictEqual(report.warnings, []);
      assert.isTrue(report.ok);
    }),
  );

  it.effect("keeps invalid inline plot specs intact with a clear warning", () =>
    Effect.sync(() => {
      const bad = JSON.stringify({
        title: "Missing id",
        data: [{ id: "a", label: "A", y: 1 }],
        marks: [{ type: "bar" }],
      });
      const figure = `<figure data-slot="viz"><script type="application/json" data-viz-data>${bad}</script></figure>`;
      const [bundled, meta] = bundle(page("1 pack=grid archetype=decision", figure));
      assert.include(bundled, figure);
      assert.isAbove(meta.warnings.length, 0);
      assert.include(meta.warnings[0] ?? "", 'Missing required field "id" (expected string)');
      assert.include(
        meta.warnings[0] ?? "",
        'Example: {"id":"chart","title":"Title","data":[{"id":"a","label":"A","y":1}],"marks":[{"type":"bar"}]}',
      );
    }),
  );

  it.effect("flags unrendered plot specs and empty SVGs with ui-viz-unrendered", () =>
    Effect.sync(() => {
      const unrenderedScript = page(
        "1 pack=grid archetype=decision interactive=viz",
        `<figure data-slot="viz"><script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure>`,
      );
      const report1 = verifyHtml(unrenderedScript);
      const err1 = report1.errors.find((e) => e.code === "ui-viz-unrendered");
      assert.isDefined(err1);
      assert.strictEqual(
        err1?.fix,
        "Run pressbed ui bundle to compile inline data-viz-data charts into static SVG.",
      );

      const emptySvg = page(
        "1 pack=grid archetype=decision interactive=viz",
        `<figure data-slot="viz"><svg viewBox="0 0 100 100"><defs></defs></svg><template data-viz-data>${JSON.stringify(BAR_SPEC)}</template></figure>`,
      );
      assert.include(
        verifyHtml(emptySvg).errors.map((e) => e.code),
        "ui-viz-unrendered",
      );

      const rowsOnly = page(
        "1 pack=grid archetype=decision interactive=viz",
        '<figure data-slot="viz"><script type="application/json" data-viz-data>{"rows":[{"a":1}]}</script></figure>',
      );
      assert.deepStrictEqual(verifyHtml(rowsOnly).errors, []);
    }),
  );

  it.effect("ignores inert template SVGs in verifyHtml and inline chart compilation", () =>
    Effect.sync(() => {
      const cases = [
        `<figure data-slot="viz"><template><svg><rect width="10" height="10"/></svg></template><script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure>`,
        `<figure data-slot="viz"><template><svg><clipPath id="c"><rect width="10" height="10"/></clipPath></svg></template><script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure>`,
        `<figure data-slot="viz"><template><svg><mask id="m"><circle r="5"/></mask></svg></template><script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure>`,
        `<figure data-slot="viz"><template><svg aria-label="template"><rect width="10" height="10"/></svg></template><script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure>`,
        `<figure data-slot="viz"><template><template><svg aria-label="nested"><rect width="10" height="10"/></svg></template><svg aria-label="outer"><rect width="10" height="10"/></svg></template><script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure>`,
        `<figure data-slot="viz"><svg viewBox="0 0 100 100"><template><rect width="10" height="10"/></template></svg><script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure>`,
        `<figure data-slot="viz"><template><svg aria-label="template"><rect width="10" height="10"/></svg></template><template data-viz-data>${JSON.stringify(BAR_SPEC)}</template></figure>`,
      ];
      for (const figure of cases) {
        const raw = page("1 pack=grid archetype=decision interactive=viz", figure);
        const rawReport = verifyHtml(raw);
        assert.include(
          rawReport.errors.map((e) => e.code),
          "ui-viz-unrendered",
          figure,
        );
        assert.deepStrictEqual(rawReport.warnings, [], figure);
        const [bundled, meta] = bundle(raw);
        assert.deepStrictEqual(meta.warnings, [], figure);
        assert.include(bundled, "data-pb-plot-box", figure);
        assert.strictEqual(bundle(bundled)[0], bundled, figure);
        const report = verifyHtml(bundled);
        assert.deepStrictEqual(report.errors, [], figure);
        assert.deepStrictEqual(report.warnings, [], figure);
        assert.isTrue(report.ok, figure);
      }
      // Inert <template> wrapping a <figure data-slot="viz"> with a plot spec is not flagged or compiled.
      for (const spec of [
        `<script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script>`,
        `<template data-viz-data>${JSON.stringify(BAR_SPEC)}</template>`,
      ]) {
        const inertFigure = page(
          "1 pack=grid archetype=decision interactive=viz",
          `<template><figure data-slot="viz">${spec}</figure></template>`,
        );
        const inertRawReport = verifyHtml(inertFigure);
        assert.deepStrictEqual(inertRawReport.errors, [], spec);
        assert.deepStrictEqual(inertRawReport.warnings, [], spec);
        assert.isTrue(inertRawReport.ok, spec);
        const [inertBundled, inertMeta] = bundle(inertFigure);
        assert.deepStrictEqual(inertMeta.warnings, [], spec);
        assert.notInclude(inertBundled, "data-pb-plot-box", spec);
        const inertBundledReport = verifyHtml(inertBundled);
        assert.deepStrictEqual(inertBundledReport.errors, [], spec);
        assert.deepStrictEqual(inertBundledReport.warnings, [], spec);
        assert.isTrue(inertBundledReport.ok, spec);
      }
      // A live viz figure next to an inert template-wrapped viz figure compiles and verifies cleanly.
      const livePlusInert = page(
        "1 pack=grid archetype=decision interactive=viz",
        `<figure data-slot="viz"><script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure>` +
          `<template><figure data-slot="viz"><script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure></template>`,
      );
      assert.deepStrictEqual(
        verifyHtml(livePlusInert).errors.map((e) => e.code),
        ["ui-viz-unrendered"],
      );
      const [livePlusInertBundled, livePlusInertMeta] = bundle(livePlusInert);
      assert.deepStrictEqual(livePlusInertMeta.warnings, []);
      assert.include(livePlusInertBundled, "data-pb-plot-box");
      const livePlusInertReport = verifyHtml(livePlusInertBundled);
      assert.deepStrictEqual(livePlusInertReport.errors, []);
      assert.deepStrictEqual(livePlusInertReport.warnings, []);
      assert.isTrue(livePlusInertReport.ok);
      // An unclosed <figure data-slot="viz"> inside <template> never grants viz ownership outside.
      const leakedFigure = page(
        "1 pack=grid archetype=decision interactive=viz",
        `<template><figure data-slot="viz"></template><script type="application/json" data-viz-data>{"rows":[]}</script>`,
      );
      assert.deepStrictEqual(
        verifyHtml(leakedFigure).errors.map((e) => e.code),
        ["ui-script"],
      );
      // Declarative shadow-root templates render live content and keep chart lint warnings intact.
      for (const mode of ["open", "closed"] as const) {
        const shadowChart = page(
          "1 pack=grid archetype=decision",
          `<div><template shadowrootmode="${mode}">` +
            `<svg width="240" height="80"><rect width="20" height="60"/><rect x="30" width="20" height="50"/><rect x="60" width="20" height="40"/><rect x="90" width="20" height="30"/><text x="0" y="75">A</text></svg>` +
            `</template></div>`,
        );
        const shadowReport = verifyHtml(shadowChart);
        assert.isFalse(shadowReport.ok, mode);
        assert.include(
          shadowReport.warnings.map((w) => w.code),
          "ui-chart-no-label",
          mode,
        );
      }
    }),
  );

  it.effect(
    "preserves author figure attrs, figcaption, and sibling notes when compiling inline charts",
    () =>
      Effect.sync(() => {
        const raw = page(
          "1 pack=grid archetype=decision",
          `<figure id="rev-fig" class="lead-chart wide" data-slot="viz" data-track="q4" aria-label="Revenue trend">` +
            `<svg viewBox="0 0 100 100"><g></g></svg>` +
            `<figcaption>Author Q4 revenue summary</figcaption>` +
            `<script type="application/json" data-viz-data>${JSON.stringify(INTERACTIVE_SPEC)}</script>` +
            `<p class="source-note">Source: Internal ledger.</p>` +
            `</figure>`,
        );
        const [bundled, meta] = bundle(raw);
        assert.deepStrictEqual(meta.warnings, []);
        assert.include(bundled, 'id="rev-fig"');
        assert.include(bundled, 'class="lead-chart wide"');
        assert.include(bundled, 'data-track="q4"');
        assert.include(bundled, 'aria-label="Revenue trend"');
        assert.include(bundled, 'data-viz-tier="2"');
        assert.include(bundled, 'data-pb-chart="1"');
        assert.include(
          bundled,
          '<figcaption id="rev-fig-caption">Author Q4 revenue summary</figcaption>',
        );
        assert.include(bundled, 'aria-labelledby="rev-fig-caption"');
        assert.notInclude(bundled, `>${INTERACTIVE_SPEC.title}</figcaption>`);
        assert.include(bundled, '<p class="source-note">Source: Internal ledger.</p>');
        assert.notInclude(bundled, "<g></g>");
        assert.include(bundled, "data-viz-legend");
        assert.include(bundled, "<details data-viz-table>");
        assert.strictEqual(bundle(bundled)[0], bundled);
        assert.isTrue(verifyHtml(bundled).ok);
      }),
  );

  it.effect("links compiled SVG aria-labelledby to preserved figcaption id (S11)", () =>
    Effect.sync(() => {
      const noId = page(
        "1 pack=grid archetype=decision",
        `<figure data-slot="viz"><figcaption>Share by region</figcaption><template data-viz-data>${JSON.stringify(BAR_SPEC)}</template></figure>`,
      );
      const [bundledNoId, metaNoId] = bundle(noId);
      assert.deepStrictEqual(metaNoId.warnings, []);
      assert.include(
        bundledNoId,
        `<figcaption id="${BAR_SPEC.id}-caption">Share by region</figcaption>`,
      );
      assert.include(bundledNoId, `aria-labelledby="${BAR_SPEC.id}-caption"`);
      assert.isTrue(verifyHtml(bundledNoId).ok);

      const withId = page(
        "1 pack=grid archetype=decision",
        `<figure data-slot="viz"><figcaption id="regions">Share by region</figcaption><template data-viz-data>${JSON.stringify(BAR_SPEC)}</template></figure>`,
      );
      const [bundledWithId, metaWithId] = bundle(withId);
      assert.deepStrictEqual(metaWithId.warnings, []);
      assert.include(bundledWithId, '<figcaption id="regions">Share by region</figcaption>');
      assert.include(bundledWithId, 'aria-labelledby="regions"');
      assert.notInclude(bundledWithId, `aria-labelledby="${BAR_SPEC.id}-caption"`);
      assert.isTrue(verifyHtml(bundledWithId).ok);

      const gtAttr = page(
        "1 pack=grid archetype=decision",
        `<figure data-slot="viz"><figcaption title="Sales > target">Share by region</figcaption><template data-viz-data>${JSON.stringify(BAR_SPEC)}</template></figure>`,
      );
      const [bundledGt, metaGt] = bundle(gtAttr);
      assert.deepStrictEqual(metaGt.warnings, []);
      assert.include(
        bundledGt,
        `<figcaption title="Sales > target" id="${BAR_SPEC.id}-caption">Share by region</figcaption>`,
      );
      assert.include(bundledGt, `aria-labelledby="${BAR_SPEC.id}-caption"`);
      assert.isTrue(verifyHtml(bundledGt).ok);

      const selfClosingGt = page(
        "1 pack=grid archetype=decision",
        `<figure data-slot="viz"><figcaption title="Sales > target"/><template data-viz-data>${JSON.stringify(BAR_SPEC)}</template></figure>`,
      );
      const [bundledSelf, metaSelf] = bundle(selfClosingGt);
      assert.deepStrictEqual(metaSelf.warnings, []);
      assert.include(
        bundledSelf,
        `<figcaption title="Sales > target" id="${BAR_SPEC.id}-caption"/>`,
      );
      assert.include(bundledSelf, `aria-labelledby="${BAR_SPEC.id}-caption"`);
      assert.isTrue(verifyHtml(bundledSelf).ok);
    }),
  );

  it.effect("compiles nested viz figures in a single bundle pass (S12)", () =>
    Effect.sync(() => {
      const subSpec = { ...BAR_SPEC, id: "subchart", title: "Subchart" };
      const raw = page(
        "1 pack=grid archetype=decision",
        `<figure data-slot="viz">` +
          `<figure data-slot="viz"><template data-viz-data>${JSON.stringify(subSpec)}</template></figure>` +
          `<template data-viz-data>${JSON.stringify(BAR_SPEC)}</template>` +
          `</figure>`,
      );
      const [pass1, meta1] = bundle(raw);
      assert.deepStrictEqual(meta1.warnings, []);
      assert.strictEqual((pass1.match(/<svg\b[^>]*role="img"/gu) ?? []).length, 2);
      assert.include(pass1, 'id="subchart"');
      assert.include(pass1, `id="${BAR_SPEC.id}"`);
      const report = verifyHtml(pass1);
      assert.deepStrictEqual(report.errors, []);
      assert.deepStrictEqual(report.warnings, []);
      assert.isTrue(report.ok);
      assert.strictEqual(bundle(pass1)[0], pass1);
    }),
  );

  it.effect("requires visible SVG primitives outside inert containers in both bundler and A1", () =>
    Effect.sync(() => {
      const inertSvgs = [
        "<svg><g></g></svg>",
        '<svg><defs><path d="M0 0h10"/></defs></svg>',
        '<svg><clipPath id="c"><rect width="10" height="10"/></clipPath></svg>',
        '<svg><mask id="m"><circle r="5"/></mask></svg>',
        '<svg><symbol id="s"><ellipse rx="4" ry="2"/></symbol></svg>',
        '<svg><marker id="k"><polygon points="0,0 1,1 0,1"/></marker></svg>',
        '<svg><pattern id="p"><line x1="0" y1="0" x2="1" y2="1"/></pattern></svg>',
        "<svg><title>Empty</title><desc>None</desc><metadata>{}</metadata></svg>",
        '<svg viewBox="0 0 300 240"><use href="#chart-bars"/></svg>',
        '<svg><image href="data:image/png;base64,AA=="/></svg>',
        '<svg><defs><g id="empty"></g></defs><use href="#empty"/></svg>',
        '<svg><defs><svg><rect width="10" height="10"/></svg></defs></svg>',
        '<svg><defs><mask id="m"><rect width="10" height="10"/></mask></defs><use href="#m"/></svg>',
        '<svg><defs><g id="bars"><clipPath id="clip"><rect width="10" height="10"/></clipPath></g></defs><use href="#bars"/></svg>',
        '<svg><defs><g id="bars"><defs><rect width="10" height="10"/></defs></g></defs><use href="#bars"/></svg>',
        '<svg><defs id="bars"><rect width="70" height="40"/></defs><use href="#bars"/></svg>',
        '<svg><use href="#bars"/><defs id="bars"><rect width="70" height="40"/></defs></svg>',
        '<svg><defs><g id="bars"><symbol id="nested"><rect width="70" height="40"/></symbol></g></defs><use href="#bars"/></svg>',
      ];
      for (const svg of inertSvgs) {
        assert.isFalse(hasRenderedSvgGraphics(svg), svg);
        const unrendered = page(
          "1 pack=grid archetype=decision interactive=viz",
          `<figure data-slot="viz">${svg}<script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure>`,
        );
        assert.include(
          verifyHtml(unrendered).errors.map((e) => e.code),
          "ui-viz-unrendered",
          svg,
        );
        const [compiled] = bundle(unrendered);
        assert.isTrue(hasRenderedSvgGraphics(compiled), svg);
        assert.isTrue(verifyHtml(compiled).ok, svg);
      }
      const visibleSvgs = [
        '<svg><defs><path id="p" d="M0 0h10"/></defs><use href="#p"/></svg>',
        '<svg><defs><g id="bars"><rect width="70" height="40"/></g></defs><use href="#bars"/></svg>',
        '<svg><defs><symbol id="s"><rect width="4" height="4"/></symbol></defs><use href="#s"/></svg>',
        '<svg><defs><symbol id="bars"><svg><rect width="70" height="40"/></svg></symbol></defs><use href="#bars"/></svg>',
        '<svg><defs><g id="bars"><svg><rect width="70" height="40"/></svg></g></defs><use href="#bars"/></svg>',
        '<svg><defs><svg id="bars"><rect width="70" height="40"/></svg></defs><use href="#bars"/></svg>',
        '<svg><defs><rect id="inner" width="70" height="40"/><symbol id="outer"><use href="#inner"/></symbol></defs><use href="#outer"/></svg>',
        '<svg><use href="#later"/><defs><path id="later" d="M0 0h10"/></defs></svg>',
        "<svg><g><rect width='4' height='4'/></g></svg>",
        "<svg><text>Label</text></svg>",
        '<svg><path d="M0 0h10v10H0z"/></svg>',
        '<svg><polyline points="0,0 1,1"/></svg>',
      ];
      for (const svg of visibleSvgs) {
        assert.isTrue(hasRenderedSvgGraphics(svg), svg);
      }
      // Preserve authored 70x40 <g> and nested-<svg> <symbol> graphics without overwriting via bundle().
      const preservedSvgs = [
        '<svg aria-label="Sales"><defs><g id="bars"><rect width="70" height="40"/></g></defs><use href="#bars"/></svg>',
        '<svg aria-label="Sales"><defs><symbol id="bars"><svg><rect width="70" height="40"/></svg></symbol></defs><use href="#bars"/></svg>',
      ];
      for (const svg of preservedSvgs) {
        const raw = page(
          "1 pack=grid archetype=decision",
          `<figure data-slot="viz">${svg}<template data-viz-data>${JSON.stringify(BAR_SPEC)}</template></figure>`,
        );
        const [bundled, meta] = bundle(raw);
        assert.deepStrictEqual(meta.warnings, [], svg);
        assert.include(bundled, 'id="bars"', svg);
        assert.include(bundled, 'width="70" height="40"', svg);
        assert.notInclude(bundled, "data-pb-plot-box", svg);
      }
    }),
  );

  it.effect("reports field paths and compact example from decodePlotJsonEffect", () =>
    Effect.gen(function* () {
      const missingId = yield* Effect.flip(
        decodePlotJsonEffect(
          JSON.stringify({
            title: "T",
            data: [{ id: "a", label: "A", y: 1 }],
            marks: [{ type: "bar" }],
          }),
        ),
      );
      assert.include(missingId.message, 'Missing required field "id" (expected string)');
      assert.include(
        missingId.message,
        'Example: {"id":"chart","title":"Title","data":[{"id":"a","label":"A","y":1}],"marks":[{"type":"bar"}]}',
      );

      const badMark = yield* Effect.flip(
        decodePlotJsonEffect(
          JSON.stringify({
            id: "c",
            title: "T",
            data: [{ id: "a", label: "A", y: 1 }],
            marks: [{ type: "not-a-mark" }],
          }),
        ),
      );
      assert.include(badMark.message, 'Invalid field "marks[0].type"');
      assert.include(badMark.message, "Example:");
    }),
  );

  it.effect("warns when bundled HTML exceeds 512 KiB", () =>
    Effect.sync(() => {
      const oversized = page("1", `<p>${"x".repeat(MAX_HTML_BYTES + 100)}</p>`);
      const [bundled, meta] = bundle(oversized);
      assert.isTrue(meta.warnings.some((w) => w.includes("512 KiB")));
      const report = verifyHtml(bundled);
      assert.isTrue(report.warnings.some((w) => w.code === "ui-size-limit"));
    }),
  );
});

describe("narrow auto-inference and A7 script advice", () => {
  it.effect("auto-infers viz only for certified markers and honors explicit static override", () =>
    Effect.sync(() => {
      const markers = [
        '<div data-pb-chart="1"></div>',
        '<section data-pb-deck="1"></section>',
        '<section data-slot="deck"></section>',
        '<div data-pb-tabs><button data-pb-tab="a">A</button><div data-pb-panel="a">A</div></div>',
        '<input data-pb-filter="g">',
        '<input data-pb-bind="x">',
        "<table data-pb-sort><thead><tr><th>A</th></tr></thead><tbody></tbody></table>",
      ];
      for (const body of markers) {
        const [, meta] = bundle(page("1", body));
        assert.strictEqual(meta.uiInteractive, "viz", body);

        const [forcedMetaOut, forcedMeta] = bundle(page("1 interactive=static", body));
        assert.strictEqual(forcedMeta.uiInteractive, "static", body);
        assert.notInclude(forcedMetaOut, "data-pb-viz-bundle");
        assert.notInclude(forcedMetaOut, "data-pb-interactive-bundle");

        const [forcedHtmlOut, forcedHtml] = bundle(
          page("1 interactive=viz", body, 'data-ui-interactive="static"'),
        );
        assert.strictEqual(forcedHtml.uiInteractive, "static", body);
        assert.notInclude(forcedHtmlOut, "data-pb-viz-bundle");
        assert.notInclude(forcedHtmlOut, "data-pb-interactive-bundle");

        const [optedOut, optedOutMeta] = bundle(page("0", body));
        assert.strictEqual(optedOutMeta.uiInteractive, "static", body);
        assert.notInclude(optedOut, "data-pb-viz-bundle");
        assert.notInclude(optedOut, "data-pb-interactive-bundle");
      }

      const [, arbitraryMeta] = bundle(page("1", "<script>console.log(1)</script>"));
      assert.strictEqual(arbitraryMeta.uiInteractive, "static");
    }),
  );

  it.effect("gives accurate A7 fix advice for viz scripts versus author scripts", () =>
    Effect.sync(() => {
      const vizData = verifyHtml(
        page(
          "1 interactive=static",
          '<figure data-slot="viz"><script type="application/json" data-viz-data>{"rows":[]}</script></figure>',
        ),
      );
      assert.strictEqual(
        vizData.errors[0]?.fix,
        'Add interactive=viz to <meta name="pressbed-ui"> or run pressbed ui bundle.',
      );

      const vizBundle = verifyHtml(
        page(
          "1 interactive=static",
          `<script data-pb-viz-bundle data-pb-viz-sha256="${PB_CHART_RUNTIME_SHA256}">${PB_CHART_RUNTIME_JS}</script>`,
        ),
      );
      assert.strictEqual(
        vizBundle.errors[0]?.fix,
        'Add interactive=viz to <meta name="pressbed-ui"> or run pressbed ui bundle.',
      );

      const interactiveBundle = verifyHtml(
        page(
          "1 interactive=static",
          `<script data-pb-interactive-bundle data-pb-viz-sha256="${PB_INTERACTIVE_RUNTIME_SHA256}">${PB_INTERACTIVE_RUNTIME_JS}</script>`,
        ),
      );
      assert.strictEqual(
        interactiveBundle.errors[0]?.fix,
        'Add interactive=viz to <meta name="pressbed-ui"> or run pressbed ui bundle.',
      );

      const authorScript = verifyHtml(page("1", "<script>console.log(1)</script>"));
      assert.strictEqual(
        authorScript.errors[0]?.fix,
        "Remove the script, use Pressbed certified data-pb-* controls, or opt into sandboxed custom scripts with interactive=app and --allow-custom-js.",
      );
    }),
  );
});

describe("A5 offline strictness", () => {
  it.effect("rejects external asset URLs while keeping hyperlinks and data URIs allowed", () =>
    Effect.sync(() => {
      const badCases = [
        page("1", "<p>x</p>", "", '<link rel="stylesheet" href="https://example.com/a.css">'),
        page("1", "<p>x</p>", "", '<link rel="stylesheet" href="//cdn.example.com/a.css">'),
        page("1", '<img src="https://example.com/a.png" alt="a">'),
        page(
          "1",
          '<img srcset="data:image/png;base64,AAAA, https://example.test/double.png 2x" alt="b">',
        ),
        page(
          "1",
          '<img srcset="data:image/png;base64,abc,def 1x, https://example.com/b.png 2x" alt="b">',
        ),
        page("1", '<picture><source src="http://example.com/a.webp"></picture>'),
        page("1", '<picture><source srcset="//cdn.example.com/a.webp 1x"></picture>'),
        page("1", '<video src="https://example.com/v.mp4"></video>'),
        page("1", '<video poster="https://example.com/p.jpg"></video>'),
        page("1", '<audio src="https://example.com/a.mp3"></audio>'),
        page("1", '<div style="background: url(https://example.com/bg.png)">bg</div>'),
        page(
          "1",
          "<p>x</p>",
          "",
          "<style>.hero{background-image:url('https://example.com/bg.png')}</style>",
        ),
        page("1", "<p>x</p>", "", '<style>@import "https://example.test/theme.css";</style>'),
        page("1", "<p>x</p>", "", "<style>@import 'https://example.test/theme.css';</style>"),
        page("1", "<p>x</p>", "", '<style>@import "//example.test/a.css";</style>'),
        page("1", "<p>x</p>", "", '<style>@import"https://example.test/tight.css";</style>'),
        page("1", "<p>x</p>", "", '<style>@import url("https://example.test/url.css");</style>'),
        page(
          "1",
          "<p>x</p>",
          "",
          '<style>.hero{background:url("https://example.test/x.png")}</style>',
        ),
      ];
      for (const bad of badCases) {
        const report = verifyHtml(bad);
        assert.include(
          report.errors.map((e) => e.code),
          "ui-external-asset",
          bad,
        );
        assert.strictEqual(
          report.errors.find((e) => e.code === "ui-external-asset")?.fix,
          "Inline assets as data: URIs or remove external URLs to keep the page offline.",
        );
        const allowed = verifyHtml(bad, { allowExternalAssets: true });
        assert.notInclude(
          allowed.errors.map((e) => e.code),
          "ui-external-asset",
          bad,
        );
      }

      const good = page(
        "1",
        '<a href="https://example.com">Link</a>' +
          '<map name="m"><area href="https://example.com" shape="rect" coords="0,0,10,10" alt="Area"></map>' +
          '<img src="data:image/png;base64,iVBORw0KGgo=" alt="local">' +
          '<img srcset="data:image/png;base64,abc,def 1x" alt="local-set">',
        "",
        `<style>/* url(https://example.com/ignored.png) @import "https://example.com/no.css"; */ @import "local.css"; .card:before{content:'@import "https://example.test/theme.css"'} p{color:inherit}</style>`,
      );
      const goodReport = verifyHtml(good);
      assert.deepStrictEqual(goodReport.errors, []);
      assert.deepStrictEqual(goodReport.warnings, []);
    }),
  );
});

describe("A6 interactive runtime, interactive=app, and single-target verify", () => {
  it.effect("trusts and allows both viz and interactive bundles on the same page", () =>
    Effect.sync(() => {
      assert.isTrue(TRUSTED_VIZ_DIGESTS.has(PB_INTERACTIVE_RUNTIME_SHA256));
      assert.strictEqual(
        createHash("sha256").update(PB_INTERACTIVE_RUNTIME_JS, "utf8").digest("hex"),
        PB_INTERACTIVE_RUNTIME_SHA256,
      );
      assert.strictEqual(
        Buffer.byteLength(PB_INTERACTIVE_RUNTIME_JS, "utf8"),
        PB_INTERACTIVE_RUNTIME_BYTES,
      );

      const raw = page(
        "1 pack=grid archetype=decision",
        `<figure data-slot="viz"><script type="application/json" data-viz-data>${JSON.stringify(INTERACTIVE_SPEC)}</script></figure>` +
          '<div data-pb-tabs><button data-pb-tab="a">A</button><div data-pb-panel="a">A</div></div>',
      );
      for (const target of ["standalone", "t3-embed", "postplan"] as const) {
        const [bundled, meta] = bundle(raw, target);
        assert.deepStrictEqual(meta.warnings, []);
        assert.strictEqual(meta.uiInteractive, "viz");
        assert.strictEqual(orderedTargets(bundled, true)[0], target);
        assert.strictEqual((bundled.match(/<script data-pb-viz-bundle/gu) ?? []).length, 1);
        assert.strictEqual((bundled.match(/<script data-pb-interactive-bundle/gu) ?? []).length, 1);
        assert.strictEqual(bundle(bundled, target)[0], bundled);
        const report = verifyHtml(bundled);
        assert.deepStrictEqual(report.errors, []);
        assert.deepStrictEqual(report.warnings, []);
        assert.isTrue(report.ok);
      }

      const duplicate = page(
        "1 interactive=viz",
        `<script data-pb-interactive-bundle data-pb-viz-sha256="${PB_INTERACTIVE_RUNTIME_SHA256}">${PB_INTERACTIVE_RUNTIME_JS}</script>` +
          `<script data-pb-interactive-bundle data-pb-viz-sha256="${PB_INTERACTIVE_RUNTIME_SHA256}">${PB_INTERACTIVE_RUNTIME_JS}</script>`,
      );
      assert.deepStrictEqual(
        verifyHtml(duplicate).errors.map((e) => e.code),
        ["ui-viz-multiple-bundles"],
      );
    }),
  );

  it.effect(
    "gates interactive=app custom inline scripts behind allowCustomJs and blocks unsafe APIs",
    () =>
      Effect.sync(() => {
        const safeApp = page(
          "1 interactive=app",
          "<p id='out'>0</p><script>document.getElementById('out').textContent = '1';</script>",
        );
        const unapproved = verifyHtml(safeApp);
        assert.deepStrictEqual(
          unapproved.errors.map((e) => e.code),
          ["ui-custom-js-unapproved"],
        );
        assert.include(unapproved.errors[0]?.fix ?? "", "--allow-custom-js");
        assert.deepStrictEqual(verifyHtml(safeApp, { allowCustomJs: true }).errors, []);

        const externalSrc = page(
          "1 interactive=app",
          '<script src="https://example.com/app.js"></script>',
        );
        assert.deepStrictEqual(
          verifyHtml(externalSrc, { allowCustomJs: true }).errors.map((e) => e.code),
          ["ui-script"],
        );

        const unsafeBodies = [
          'eval("1")',
          'new Function("return 1")',
          'fetch("/x")',
          "new XMLHttpRequest()",
          'new WebSocket("ws://localhost")',
          'new EventSource("/ev")',
          'navigator.sendBeacon("/l", "1")',
          'localStorage.setItem("a", "b")',
          'sessionStorage.getItem("a")',
          'indexedDB.open("db")',
          'document.cookie = "a=1"',
          'import("./x.js")',
          'const u = "https://example.com";',
          'const u = "http://example.com";',
        ];
        for (const body of unsafeBodies) {
          const html = page("1 interactive=app", `<script>${body}</script>`);
          assert.deepStrictEqual(
            verifyHtml(html, { allowCustomJs: true }).errors.map((e) => e.code),
            ["ui-app-unsafe-script"],
            body,
          );
        }
      }),
  );
});
