import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  checkDocConsoleClean,
  checkDocContrast,
  checkDocOverflow,
  checkDocSafeBottom,
  checkDocThemeColor,
  checkDocTouchTargets,
  DOC_CONTRAST_THRESHOLDS,
  DOC_SAFE_BOTTOM_PX,
  DOC_TOUCH_TARGET_PX,
  runDocChecks,
  summarizeDocResults,
  verifyBehavioralBenchmarkHtml,
} from "../src/docs-matrix/checks.ts";
import type { DocPageLog, DocPageMeasure } from "../src/docs-matrix/checks.ts";
import { parseDevArgs } from "../src/docs-matrix/dev.ts";
import {
  BASELINE_DOC_FIXTURES,
  BITCOIN_PQ_BENCHMARK_SPEC,
  GRID_DECISION_PURE_SPACE_FIXTURE,
  WARM_EDITORIAL_LEGACY_FIXTURE,
} from "../src/docs-matrix/fixtures.ts";
import { runDocsMatrix } from "../src/docs-matrix/measure.ts";
import {
  DOC_ARCHETYPE_IDS,
  DOC_CHECK_IDS,
  DOC_FIXTURE_KINDS,
  DOC_PACK_IDS,
  DocAuditReportJson,
  DocCheckResult,
  DocFixture,
} from "../src/docs-matrix/schema.ts";
import type { DocAuditReportType } from "../src/docs-matrix/schema.ts";
import type { CanonicalViewportType } from "../src/schema.ts";

const decodeFixture = Schema.decodeUnknownSync(DocFixture);
const decodeCheckResult = Schema.decodeUnknownSync(DocCheckResult);
const decodeReportJson = Schema.decodeUnknownSync(DocAuditReportJson);
const encodeReportJson = Schema.encodeSync(DocAuditReportJson);

const desktop: CanonicalViewportType = {
  id: "desktop",
  width: 1440,
  height: 900,
  hasTouch: false,
  isMobile: false,
};
const mobile: CanonicalViewportType = {
  id: "mobile",
  width: 390,
  height: 844,
  hasTouch: true,
  isMobile: true,
};

const cleanLog: DocPageLog = { consoleErrors: [], pageErrors: [], requestErrors: [] };

const baseMeasure = (overrides: Partial<DocPageMeasure> = {}): DocPageMeasure => ({
  viewport: { width: 390, height: 844 },
  scrollWidth: 390,
  clientWidth: 390,
  htmlBackground: "rgb(250, 246, 238)",
  bodyBackground: "rgb(250, 246, 238)",
  themeColorMeta: "#faf6ee",
  safeBottomPx: 64,
  contrast: [
    {
      text: "Readable text",
      fg: "rgb(38, 53, 46)",
      bg: "rgb(250, 246, 238)",
      fontPx: 18,
      bold: false,
    },
  ],
  touchTargets: [{ label: "Read", width: 44, height: 44 }],
  ...overrides,
});

const plan = {
  fixture: WARM_EDITORIAL_LEGACY_FIXTURE.id,
  pack: WARM_EDITORIAL_LEGACY_FIXTURE.pack,
  archetype: WARM_EDITORIAL_LEGACY_FIXTURE.archetype,
  viewport: desktop,
  theme: "light" as const,
};

const GOOD_BENCHMARK_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0a0a0a">
<style>
body { margin: 0; background-color: #ffffff; color: #09090b; }
@media (prefers-color-scheme: dark) { body { background-color: #0a0a0a; color: #fafafa; } }
@media (prefers-reduced-motion: reduce) { * { animation: none !important; } }
</style>
</head>
<body>
<canvas id="pq-canvas" width="640" height="360"></canvas>
<div id="filters"></div>
<div id="presets"></div>
<div id="weights"></div>
<button id="orbit" type="button">Orbit</button>
<button id="reset" type="button">Reset</button>
<button id="zin" type="button">Zoom in</button>
<button id="zout" type="button">Zoom out</button>
<button id="insp" type="button">Inspect</button>
<table id="rankings"><tbody><tr><td>Proposal A</td></tr></tbody></table>
<script type="application/json" id="pq-data">{"proposals":[{"id":"a"}]}</script>
<script>
document.addEventListener("keydown", function (event) {
  var key = event.key;
  if (key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown") return;
  if (key === "+" || key === "-" || key === "r") return;
});
</script>
</body>
</html>`;

describe("docs matrix schema", () => {
  it("is independent of the surface rubric and decodes fixtures, checks and reports", () => {
    assert.deepStrictEqual(
      [...DOC_PACK_IDS],
      ["press", "grid", "studio", "index", "warm-editorial"],
    );
    assert.deepStrictEqual(
      [...DOC_CHECK_IDS],
      ["overflow", "contrast", "touch-targets", "safe-bottom", "theme-color", "console-clean"],
    );
    assert.ok(DOC_ARCHETYPE_IDS.includes("decision"));
    assert.ok(DOC_FIXTURE_KINDS.includes("static-html"));
    assert.strictEqual(BASELINE_DOC_FIXTURES.length, 2);
    assert.deepStrictEqual(
      BASELINE_DOC_FIXTURES.map((fixture) => fixture.id),
      ["warm-editorial-legacy", "grid-decision-pure-space"],
    );
    assert.strictEqual(WARM_EDITORIAL_LEGACY_FIXTURE.pack, "warm-editorial");
    assert.strictEqual(GRID_DECISION_PURE_SPACE_FIXTURE.archetype, "decision");

    const fixture = decodeFixture(WARM_EDITORIAL_LEGACY_FIXTURE);
    assert.strictEqual(fixture.id, "warm-editorial-legacy");
    const result = decodeCheckResult({
      fixture: fixture.id,
      pack: fixture.pack,
      archetype: fixture.archetype,
      viewport: "mobile",
      theme: "light",
      check: "overflow",
      pass: true,
      detail: "ok",
    });
    assert.strictEqual(result.check, "overflow");
    const report: DocAuditReportType = {
      runId: "r1",
      generatedAt: "2026-12-20T00:00:00.000Z",
      fixtures: [fixture.id],
      viewports: ["mobile"],
      themes: ["light"],
      results: [result],
      summary: { total: 1, passed: 1, failed: 0, passRate: 1, failedByCheck: {} },
    };
    const encoded = encodeReportJson(report);
    const decoded = decodeReportJson(encoded);
    assert.strictEqual(decoded.summary.passRate, 1);
    assert.strictEqual(decoded.results[0]?.fixture, "warm-editorial-legacy");
  });
});

describe("docs matrix pure checks", () => {
  it("checks horizontal overflow", () => {
    assert.strictEqual(checkDocOverflow(baseMeasure()).pass, true);
    assert.strictEqual(checkDocOverflow(baseMeasure({ scrollWidth: 391 })).pass, true);
    assert.strictEqual(checkDocOverflow(baseMeasure({ scrollWidth: 392 })).pass, false);
  });

  it("checks contrast for normal and large text", () => {
    assert.strictEqual(DOC_CONTRAST_THRESHOLDS.normalText, 4.5);
    assert.strictEqual(checkDocContrast(baseMeasure()).pass, true);
    const lowNormal = baseMeasure({
      contrast: [
        {
          text: "Low",
          fg: "rgb(128, 128, 128)",
          bg: "rgb(255, 255, 255)",
          fontPx: 14,
          bold: false,
        },
      ],
    });
    assert.strictEqual(checkDocContrast(lowNormal).pass, false);
    const large = baseMeasure({
      contrast: [
        {
          text: "Large",
          fg: "rgb(128, 128, 128)",
          bg: "rgb(255, 255, 255)",
          fontPx: 24,
          bold: false,
        },
      ],
    });
    assert.strictEqual(checkDocContrast(large).pass, true);
    const boldLarge = baseMeasure({
      contrast: [
        {
          text: "Bold",
          fg: "rgb(128, 128, 128)",
          bg: "rgb(255, 255, 255)",
          fontPx: 19,
          bold: true,
        },
      ],
    });
    assert.strictEqual(checkDocContrast(boldLarge).pass, true);
  });

  it("checks touch target size with a half-pixel tolerance", () => {
    assert.strictEqual(DOC_TOUCH_TARGET_PX, 44);
    assert.strictEqual(checkDocTouchTargets(baseMeasure()).pass, true);
    const small = baseMeasure({
      touchTargets: [{ label: "Tiny", width: 43, height: 44 }],
    });
    assert.strictEqual(checkDocTouchTargets(small).pass, false);
    const edge = baseMeasure({
      touchTargets: [{ label: "Edge", width: 43.6, height: 43.6 }],
    });
    assert.strictEqual(checkDocTouchTargets(edge).pass, true);
  });

  it("checks safe bottom padding and an opaque html background", () => {
    assert.strictEqual(DOC_SAFE_BOTTOM_PX, 64);
    assert.strictEqual(checkDocSafeBottom(baseMeasure()).pass, true);
    assert.strictEqual(checkDocSafeBottom(baseMeasure({ safeBottomPx: 63 })).pass, false);
    const transparent = baseMeasure({ htmlBackground: "rgba(250, 246, 238, 0)" });
    assert.strictEqual(checkDocSafeBottom(transparent).pass, false);
  });

  it("checks theme-color against the effective page background", () => {
    assert.strictEqual(checkDocThemeColor(baseMeasure(), "light").pass, true);
    const dark = baseMeasure({
      htmlBackground: "rgb(25, 24, 21)",
      themeColorMeta: "#191815",
    });
    assert.strictEqual(checkDocThemeColor(dark, "dark").pass, true);
    assert.strictEqual(
      checkDocThemeColor(baseMeasure({ themeColorMeta: null }), "light").pass,
      false,
    );
    assert.strictEqual(
      checkDocThemeColor(baseMeasure({ themeColorMeta: "not-a-color" }), "light").pass,
      false,
    );
    assert.strictEqual(
      checkDocThemeColor(baseMeasure({ themeColorMeta: "#ffffff" }), "light").pass,
      false,
    );
    assert.strictEqual(
      checkDocThemeColor(baseMeasure({ themeColorMeta: "#fbf7ef" }), "light").pass,
      true,
    );
    const transparentHtml = baseMeasure({
      htmlBackground: "rgba(0, 0, 0, 0)",
      bodyBackground: "rgb(25, 24, 21)",
      themeColorMeta: "#191815",
    });
    assert.strictEqual(checkDocThemeColor(transparentHtml, "dark").pass, true);
  });

  it("checks that console, page and request errors fail", () => {
    assert.strictEqual(checkDocConsoleClean(cleanLog).pass, true);
    assert.strictEqual(checkDocConsoleClean({ ...cleanLog, consoleErrors: ["boom"] }).pass, false);
    assert.strictEqual(checkDocConsoleClean({ ...cleanLog, pageErrors: ["boom"] }).pass, false);
    assert.strictEqual(checkDocConsoleClean({ ...cleanLog, requestErrors: ["boom"] }).pass, false);
  });

  it("runs the checks for the viewport touch capability and summarizes", () => {
    const desktopChecks = runDocChecks(plan, baseMeasure(), cleanLog);
    assert.deepStrictEqual(
      desktopChecks.map((result) => result.check),
      ["overflow", "contrast", "safe-bottom", "theme-color", "console-clean"],
    );
    assert.ok(
      desktopChecks.every(
        (result) =>
          result.pass &&
          result.fixture === WARM_EDITORIAL_LEGACY_FIXTURE.id &&
          result.viewport === "desktop" &&
          result.theme === "light",
      ),
    );
    const touchChecks = runDocChecks({ ...plan, viewport: mobile }, baseMeasure(), cleanLog);
    assert.deepStrictEqual(
      touchChecks.map((result) => result.check),
      ["overflow", "contrast", "safe-bottom", "theme-color", "console-clean", "touch-targets"],
    );
    const failed = runDocChecks(
      { ...plan, viewport: mobile },
      baseMeasure({
        scrollWidth: 500,
        touchTargets: [{ label: "Tiny", width: 20, height: 20 }],
      }),
      cleanLog,
    );
    assert.deepStrictEqual(
      failed.filter((result) => !result.pass).map((result) => result.check),
      ["overflow", "touch-targets"],
    );
    assert.deepStrictEqual(summarizeDocResults(failed), {
      total: 6,
      passed: 4,
      failed: 2,
      passRate: 4 / 6,
      failedByCheck: { overflow: 1, "touch-targets": 1 },
    });
    assert.deepStrictEqual(summarizeDocResults([]), {
      total: 0,
      passed: 0,
      failed: 0,
      passRate: 0,
      failedByCheck: {},
    });
  });
});

describe("behavioral benchmark contract", () => {
  it("accepts a self-contained benchmark document that meets every invariant", () => {
    const outcome = verifyBehavioralBenchmarkHtml(GOOD_BENCHMARK_HTML, BITCOIN_PQ_BENCHMARK_SPEC);
    assert.strictEqual(outcome.pass, true, outcome.detail);
  });

  it("rejects a document over the byte limit", () => {
    const oversized = `${GOOD_BENCHMARK_HTML}${" ".repeat(
      BITCOIN_PQ_BENCHMARK_SPEC.maxUncompressedBytes,
    )}`;
    const outcome = verifyBehavioralBenchmarkHtml(oversized, BITCOIN_PQ_BENCHMARK_SPEC);
    assert.strictEqual(outcome.pass, false);
    assert.ok(outcome.detail.includes("bytes"));
  });

  it("rejects a missing or empty inline dataset", () => {
    const missing = GOOD_BENCHMARK_HTML.replace('id="pq-data"', 'id="other-data"');
    assert.strictEqual(
      verifyBehavioralBenchmarkHtml(missing, BITCOIN_PQ_BENCHMARK_SPEC).pass,
      false,
    );
    const empty = GOOD_BENCHMARK_HTML.replace('{"proposals":[{"id":"a"}]}', "");
    assert.strictEqual(verifyBehavioralBenchmarkHtml(empty, BITCOIN_PQ_BENCHMARK_SPEC).pass, false);
  });

  it("rejects a missing canvas, fallback or control selector", () => {
    const noCanvas = GOOD_BENCHMARK_HTML.replace('id="pq-canvas"', 'id="other-canvas"');
    assert.strictEqual(
      verifyBehavioralBenchmarkHtml(noCanvas, BITCOIN_PQ_BENCHMARK_SPEC).pass,
      false,
    );
    const noFallback = GOOD_BENCHMARK_HTML.replace('id="rankings"', 'id="other"');
    assert.strictEqual(
      verifyBehavioralBenchmarkHtml(noFallback, BITCOIN_PQ_BENCHMARK_SPEC).pass,
      false,
    );
    const noControl = GOOD_BENCHMARK_HTML.replace('id="insp"', 'id="inspect"');
    assert.strictEqual(
      verifyBehavioralBenchmarkHtml(noControl, BITCOIN_PQ_BENCHMARK_SPEC).pass,
      false,
    );
  });

  it("rejects missing keyboard, reduced-motion, theme or network isolation support", () => {
    const noKeydown = GOOD_BENCHMARK_HTML.replaceAll("keydown", "keyup");
    assert.strictEqual(
      verifyBehavioralBenchmarkHtml(noKeydown, BITCOIN_PQ_BENCHMARK_SPEC).pass,
      false,
    );
    const noBinding = GOOD_BENCHMARK_HTML.replaceAll("ArrowLeft", "Left");
    assert.strictEqual(
      verifyBehavioralBenchmarkHtml(noBinding, BITCOIN_PQ_BENCHMARK_SPEC).pass,
      false,
    );
    const noMotion = GOOD_BENCHMARK_HTML.replaceAll("prefers-reduced-motion", "none");
    assert.strictEqual(
      verifyBehavioralBenchmarkHtml(noMotion, BITCOIN_PQ_BENCHMARK_SPEC).pass,
      false,
    );
    const noTheme = GOOD_BENCHMARK_HTML.replaceAll("prefers-color-scheme", "x-theme");
    assert.strictEqual(
      verifyBehavioralBenchmarkHtml(noTheme, BITCOIN_PQ_BENCHMARK_SPEC).pass,
      false,
    );
    const withCitationLink = `${GOOD_BENCHMARK_HTML}<a href="https://example.com/source">Source</a>`;
    assert.strictEqual(
      verifyBehavioralBenchmarkHtml(withCitationLink, BITCOIN_PQ_BENCHMARK_SPEC).pass,
      true,
    );
    const networkedImg = `${GOOD_BENCHMARK_HTML}<img src="https://example.com/a.png" alt="">`;
    assert.strictEqual(
      verifyBehavioralBenchmarkHtml(networkedImg, BITCOIN_PQ_BENCHMARK_SPEC).pass,
      false,
    );
    const networkedLink = `${GOOD_BENCHMARK_HTML}<link rel="stylesheet" href="https://example.com/a.css">`;
    assert.strictEqual(
      verifyBehavioralBenchmarkHtml(networkedLink, BITCOIN_PQ_BENCHMARK_SPEC).pass,
      false,
    );
  });
});

describe("docs matrix dev arguments", () => {
  it.effect("parses --out and --filter and rejects unknown arguments", () =>
    Effect.gen(function* () {
      const parsed = yield* parseDevArgs(["--out", "/tmp/docs-out", "--filter", "grid,light"]);
      assert.strictEqual(parsed.out, "/tmp/docs-out");
      assert.strictEqual(parsed.filter, "grid,light");
      const unknown = yield* Effect.exit(parseDevArgs(["--bogus", "1"]));
      assert.strictEqual(Exit.isFailure(unknown), true);
      const missing = yield* Effect.exit(parseDevArgs(["--filter"]));
      assert.strictEqual(Exit.isFailure(missing), true);
    }),
  );
});

describe("docs matrix browser run", () => {
  it.effect(
    "passes every check across both baseline fixtures, nine viewports and two themes",
    () =>
      Effect.gen(function* () {
        const report = yield* runDocsMatrix({
          runId: "test-docs-matrix",
          generatedAt: "2026-12-20T00:00:00.000Z",
        });
        assert.deepStrictEqual(report.fixtures, [
          "warm-editorial-legacy",
          "grid-decision-pure-space",
        ]);
        assert.strictEqual(report.viewports.length, 9);
        assert.deepStrictEqual(report.themes, ["light", "dark"]);
        assert.strictEqual(report.results.length, 208);
        assert.strictEqual(report.summary.total, 208);
        assert.deepStrictEqual(
          report.results.filter((result) => !result.pass),
          [],
        );
        assert.deepStrictEqual(report.summary.failedByCheck, {});
        assert.strictEqual(report.summary.failed, 0);
        assert.strictEqual(report.summary.passRate, 1);
      }),
    { timeout: 60_000 },
  );
});
