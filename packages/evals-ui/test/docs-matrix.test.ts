import { assert, describe, it } from "@effect/vitest";
import { validateHtml } from "@pressbed/core/html-validator";
import { render } from "@pressbed/themes";
import { SUPPORTED_PAIRINGS } from "@pressbed/ui/contract";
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
  BITCOIN_PQ_BENCHMARK_SPEC,
  CURATED_PAIRING_FIXTURES,
  GRID_DECISION_PURE_SPACE_FIXTURE,
  REFERENCE_CUBE_FIXTURE,
  loadBaselineDocFixtures,
  loadWarmEditorialLegacyFixture,
} from "../src/docs-matrix/fixtures.ts";
import { measureDocPage, runDocsMatrix } from "../src/docs-matrix/measure.ts";
import { findChromium } from "../src/artifacts-v1/audit.ts";
import { describe as describeError, loadViewportsSync } from "../src/files.ts";
import { chromium } from "playwright-core";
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
  fixture: "warm-editorial-legacy",
  pack: "warm-editorial" as const,
  archetype: "reading" as const,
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
  it.effect("is independent of the surface rubric and decodes fixtures, checks and reports", () =>
    Effect.gen(function* () {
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
      const baselines = yield* loadBaselineDocFixtures();
      const legacy = yield* loadWarmEditorialLegacyFixture();
      assert.strictEqual(CURATED_PAIRING_FIXTURES.length, 12);
      assert.strictEqual(baselines.length, 13);
      assert.deepStrictEqual(
        baselines.map((fixture) => fixture.id),
        [
          "warm-editorial-legacy",
          "press-article",
          "studio-article",
          "grid-decision",
          "press-decision",
          "grid-spec",
          "index-spec",
          "grid-comparison",
          "studio-comparison",
          "studio-portfolio",
          "press-portfolio",
          "index-report",
          "press-report",
        ],
      );
      assert.strictEqual(legacy.pack, "warm-editorial");
      assert.include(legacy.html, 'name="tailplan-theme"');
      assert.include(legacy.html, "#1c1b18");
      assert.include(legacy.html, 'href="https://example.com/pressbed-baseline"');
      assert.strictEqual(GRID_DECISION_PURE_SPACE_FIXTURE.archetype, "decision");

      const fixture = decodeFixture(legacy);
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
    }),
  );
});

describe("docs matrix pure checks", () => {
  it("checks horizontal overflow against both layout width and planned viewport width", () => {
    assert.strictEqual(checkDocOverflow(baseMeasure(), 390).pass, true);
    assert.strictEqual(checkDocOverflow(baseMeasure({ scrollWidth: 391 }), 390).pass, true);
    assert.strictEqual(checkDocOverflow(baseMeasure({ scrollWidth: 392 }), 390).pass, false);
    const missingViewport = baseMeasure({
      viewport: { width: 980, height: 1800 },
      scrollWidth: 980,
      clientWidth: 980,
    });
    assert.strictEqual(checkDocOverflow(missingViewport, 390).pass, false);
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
          result.fixture === "warm-editorial-legacy" &&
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
    "aligns Markdown prose and fits five columns or labelled mobile rows across layouts",
    () =>
      Effect.gen(function* () {
        const markdown = [
          "# Field notes",
          "**Bed** A  ",
          "**Season** Spring\\",
          "In progress",
          "## Trials",
          "Ready.",
          "",
          "| Bed | Seed | Batch | Sown | Observations |",
          "| --- | --- | --- | --- | --- |",
          "| A | Pea | P104 | Mar 3 | The first vines reached the lower wire. Tie the tallest shoots to the frame before the next round of watering. |",
          "",
          "### Next",
          "- [x] Prepare the beds",
          "    1. Turn the soil",
        ].join("\n");
        const browser = yield* Effect.acquireRelease(
          Effect.promise(() => chromium.launch({ executablePath: findChromium() })),
          (b) => Effect.promise(() => b.close()),
        );
        const page = yield* Effect.promise(() => browser.newPage());
        for (const options of [{}, ...SUPPORTED_PAIRINGS, { pack: "warm-editorial" }]) {
          const { doc } = yield* render(markdown, options);
          const [ok, errors] = validateHtml(doc);
          assert.isTrue(ok, errors.join("\n"));
          yield* Effect.promise(() => page.setContent(doc));
          for (const { width, height } of [desktop, mobile]) {
            const name = JSON.stringify(options) + " " + width;
            const result = yield* Effect.promise(async () => {
              await page.setViewportSize({ width, height });
              return page.evaluate(() => {
                const prose = document.querySelectorAll("main > :not(.table-wrap)");
                const wrap = document.querySelector(".table-wrap")!;
                const row = document.querySelector("tbody tr")!;
                const box = document.querySelector<HTMLInputElement>(
                  'li input[type="checkbox"]:disabled:checked',
                );
                return {
                  edges: new Set(Array.from(prose, (el) => el.getBoundingClientRect().left)).size,
                  prose: document.querySelector("p")!.clientWidth,
                  width: wrap.clientWidth,
                  clipping: wrap.scrollWidth - wrap.clientWidth,
                  overflow: document.documentElement.scrollWidth - innerWidth,
                  lines: row.clientHeight / parseFloat(getComputedStyle(row).lineHeight),
                  labels: row.querySelectorAll(".table-cell-label").length,
                  stacked:
                    getComputedStyle(row.querySelector(".table-cell-label")!).display === "block",
                  breaks: document.querySelectorAll("p br").length,
                  child: document.querySelector("ul > li > ol > li")?.textContent,
                  marker: getComputedStyle(document.querySelector("li")!).listStyleType,
                  checkbox: box?.clientWidth ?? 0,
                };
              });
            });
            assert.strictEqual(result.edges, 1, name);
            assert.strictEqual(result.clipping, 0, name);
            assert.strictEqual(result.overflow, 0, name);
            assert.strictEqual(result.labels, 5, name);
            assert.strictEqual(result.stacked, width === mobile.width, name);
            assert.strictEqual(result.breaks, 2, name);
            assert.strictEqual(result.child, "Turn the soil", name);
            assert.strictEqual(result.marker, "none", name);
            assert.isAbove(result.checkbox, 0, name);
            assert.isAtMost(result.checkbox, 22, name);
            if (width === desktop.width) {
              assert.isAbove(result.width, result.prose, name);
              assert.isAtMost(result.width, 1104, name);
              assert.isBelow(result.lines, 4, name);
            }
          }
        }
      }),
    { timeout: 15_000 },
  );

  it.effect(
    "passes every check across legacy baseline and all 12 curated pairings (216 pairing renders)",
    () =>
      Effect.gen(function* () {
        const report = yield* runDocsMatrix({
          runId: "test-docs-matrix",
          generatedAt: "2026-12-20T00:00:00.000Z",
        });
        assert.deepStrictEqual(report.fixtures, [
          "warm-editorial-legacy",
          "press-article",
          "studio-article",
          "grid-decision",
          "press-decision",
          "grid-spec",
          "index-spec",
          "grid-comparison",
          "studio-comparison",
          "studio-portfolio",
          "press-portfolio",
          "index-report",
          "press-report",
        ]);
        assert.strictEqual(report.viewports.length, 9);
        assert.deepStrictEqual(report.themes, ["light", "dark"]);
        assert.strictEqual(report.results.length, 1352);
        assert.strictEqual(report.summary.total, 1352);
        assert.deepStrictEqual(
          report.results.filter((result) => !result.pass),
          [],
        );
        assert.deepStrictEqual(report.summary.failedByCheck, {});
        assert.strictEqual(report.summary.failed, 0);
        assert.strictEqual(report.summary.passRate, 1);
      }),
    { timeout: 120_000 },
  );

  it.effect(
    "verifies the Index / Report 3D reference cube live behavior and no-script fallback in Chromium",
    () =>
      Effect.gen(function* () {
        const staticOutcome = verifyBehavioralBenchmarkHtml(
          REFERENCE_CUBE_FIXTURE.html,
          BITCOIN_PQ_BENCHMARK_SPEC,
        );
        assert.strictEqual(staticOutcome.pass, true, staticOutcome.detail);

        const behavior = yield* Effect.acquireUseRelease(
          Effect.promise(() =>
            chromium.launch({
              executablePath: findChromium(),
              args: ["--no-sandbox"],
              headless: true,
            }),
          ),
          (browser) =>
            Effect.promise(async () => {
              const context = await browser.newContext({
                viewport: { width: 1280, height: 800 },
                colorScheme: "light",
                reducedMotion: "no-preference",
              });
              const page = await context.newPage();
              const errors: Array<string> = [];
              page.on("pageerror", (err) => errors.push(describeError(err)));
              await page.route("**/*", (route) =>
                route.request().url().startsWith("http") ? route.abort() : route.continue(),
              );
              await page.setContent(REFERENCE_CUBE_FIXTURE.html, { waitUntil: "load" });
              await page.waitForSelector('#cube-figure[data-viz-ready="true"]');

              const posterHidden = await page.locator("[data-viz-poster]").isHidden();
              const hudBefore = (await page.locator("#hud").textContent()) ?? "";

              // Wheel outside Explore mode must NOT prevent default
              const wheelOutside = await page.evaluate(() => {
                const cv = document.getElementById("pq-canvas");
                const ev = new WheelEvent("wheel", { deltaY: -100, cancelable: true });
                cv?.dispatchEvent(ev);
                return ev.defaultPrevented;
              });

              // Enter Explore mode, test wheel lock + keyboard orbit + Escape exit
              await page.locator("#orbit").click();
              const exploringOn = await page.locator("#cube-figure").getAttribute("data-exploring");
              const wheelInside = await page.evaluate(() => {
                const cv = document.getElementById("pq-canvas");
                const ev = new WheelEvent("wheel", { deltaY: -100, cancelable: true });
                cv?.dispatchEvent(ev);
                return ev.defaultPrevented;
              });
              await page.keyboard.press("ArrowLeft");
              const hudAfterKey = (await page.locator("#hud").textContent()) ?? "";
              await page.keyboard.press("Escape");
              const exploringAfterEsc = await page
                .locator("#cube-figure")
                .getAttribute("data-exploring");

              // Filter & preset & inspector sync
              await page.locator('#filters [data-filter="Lattice"]').click();
              const visibleRows = await page.locator("#rankings tbody tr:not([hidden])").count();
              await page.locator('#filters [data-filter="All"]').click();
              await page.locator('#presets [data-preset="security"]').click();
              await page.locator('button[data-select="slh-dsa"]').click();
              const inspId = await page.locator("#insp").getAttribute("data-viz-id");
              const slhCurrent = await page.locator("#row-slh-dsa").getAttribute("aria-current");
              const mlCurrent = await page.locator("#row-ml-dsa").getAttribute("aria-current");

              // Dark mode switch
              await page.locator('[data-set-theme="dark"]').click();
              const darkTheme = await page.evaluate(() =>
                document.documentElement.getAttribute("data-theme"),
              );
              await context.close();

              // Reduced-motion keeps poster visible until explicit user interaction
              const rmContext = await browser.newContext({
                viewport: { width: 1280, height: 800 },
                colorScheme: "light",
                reducedMotion: "reduce",
              });
              const rmPage = await rmContext.newPage();
              await rmPage.setContent(REFERENCE_CUBE_FIXTURE.html, { waitUntil: "load" });
              const rmInitialPosterVisible = await rmPage.locator("[data-viz-poster]").isVisible();
              await rmPage.locator("#orbit").click();
              const rmPosterHiddenAfterInteract = await rmPage
                .locator("[data-viz-poster]")
                .isHidden();
              await rmContext.close();

              // No-script fallback check
              const noJsContext = await browser.newContext({
                viewport: { width: 390, height: 844 },
                javaScriptEnabled: false,
              });
              const noJsPage = await noJsContext.newPage();
              await noJsPage.setContent(REFERENCE_CUBE_FIXTURE.html, { waitUntil: "load" });
              const noJsPosterVisible = await noJsPage.locator("[data-viz-poster]").isVisible();
              const noJsRowCount = await noJsPage.locator("#rankings tbody tr").count();
              await noJsContext.close();

              return {
                errors,
                posterHidden,
                hudBefore,
                hudAfterKey,
                wheelOutside,
                exploringOn,
                wheelInside,
                exploringAfterEsc,
                visibleRows,
                inspId,
                slhCurrent,
                mlCurrent,
                darkTheme,
                rmInitialPosterVisible,
                rmPosterHiddenAfterInteract,
                noJsPosterVisible,
                noJsRowCount,
              };
            }),
          (browser) =>
            Effect.promise(() => browser.close()).pipe(Effect.catchCause(() => Effect.void)),
        );

        assert.deepStrictEqual(behavior.errors, []);
        assert.isTrue(behavior.posterHidden);
        assert.isFalse(behavior.wheelOutside);
        assert.strictEqual(behavior.exploringOn, "true");
        assert.isTrue(behavior.wheelInside);
        assert.notStrictEqual(behavior.hudAfterKey, behavior.hudBefore);
        assert.isNull(behavior.exploringAfterEsc);
        assert.strictEqual(behavior.visibleRows, 3);
        assert.strictEqual(behavior.inspId, "slh-dsa");
        assert.strictEqual(behavior.slhCurrent, "true");
        assert.strictEqual(behavior.mlCurrent, "false");
        assert.strictEqual(behavior.darkTheme, "dark");
        assert.isTrue(behavior.rmInitialPosterVisible);
        assert.isTrue(behavior.rmPosterHiddenAfterInteract);
        assert.isTrue(behavior.noJsPosterVisible);
        assert.strictEqual(behavior.noJsRowCount, 10);
      }),
    { timeout: 60_000 },
  );

  it.effect(
    "catches missing viewport overflow, low opacity contrast, unmatched theme-color, and sets navigator.platform",
    () =>
      Effect.gen(function* () {
        const mobileViewport = loadViewportsSync().find((v) => v.id === "mobile");
        assert.isDefined(mobileViewport);
        const noViewportHtml = GRID_DECISION_PURE_SPACE_FIXTURE.html
          .replace(/<meta name="viewport"[^>]*>/u, "")
          .replace("</style>", ".page{min-width:700px}</style>");
        const lowOpacityHtml = GRID_DECISION_PURE_SPACE_FIXTURE.html.replace(
          ".muted { color: var(--muted); }",
          ".muted { color: var(--muted); opacity: 0.4; }",
        );
        const narrowMissThemeHtml = GRID_DECISION_PURE_SPACE_FIXTURE.html.replace(
          'media="(prefers-color-scheme: light)"',
          'media="(prefers-color-scheme: light) and (min-width: 1024px)"',
        );
        const standaloneTinyLinkHtml = GRID_DECISION_PURE_SPACE_FIXTURE.html.replace(
          "</main>",
          '<p><a href="https://example.com/go">Go</a></p></main>',
        );
        const legacyHtml = (yield* loadWarmEditorialLegacyFixture()).html;
        const hiddenMetaContrastHtml = legacyHtml.replace(
          "</style>",
          ".meta, .table-cell-value { color: var(--background); }</style>",
        );
        const hiddenTableLabelContrastHtml = legacyHtml.replace(
          "</style>",
          ".table-cell-label { color: var(--background); }</style>",
        );
        const standaloneTableLinkHtml = legacyHtml.replace(
          '<span class="table-cell-value">Paper</span>',
          '<span class="table-cell-value"><a href="https://example.com/go">Go</a></span>',
        );
        const opaqueBoxLowOpacityHtml = GRID_DECISION_PURE_SPACE_FIXTURE.html.replace(
          "</main>",
          '<div style="background:#000;color:#fff;opacity:0.5;padding:8px;font-size:14px">Faded badge</div></main>',
        );

        const faultReport = yield* runDocsMatrix({
          fixtures: [
            { ...GRID_DECISION_PURE_SPACE_FIXTURE, id: "fault-no-viewport", html: noViewportHtml },
            { ...GRID_DECISION_PURE_SPACE_FIXTURE, id: "fault-low-opacity", html: lowOpacityHtml },
            {
              ...GRID_DECISION_PURE_SPACE_FIXTURE,
              id: "fault-narrow-theme",
              html: narrowMissThemeHtml,
            },
            {
              ...GRID_DECISION_PURE_SPACE_FIXTURE,
              id: "fault-standalone-link",
              html: standaloneTinyLinkHtml,
            },
            {
              ...GRID_DECISION_PURE_SPACE_FIXTURE,
              id: "fault-hidden-meta",
              html: hiddenMetaContrastHtml,
            },
            {
              ...GRID_DECISION_PURE_SPACE_FIXTURE,
              id: "fault-hidden-table-label",
              html: hiddenTableLabelContrastHtml,
            },
            {
              ...GRID_DECISION_PURE_SPACE_FIXTURE,
              id: "fault-table-link",
              html: standaloneTableLinkHtml,
            },
            {
              ...GRID_DECISION_PURE_SPACE_FIXTURE,
              id: "fault-opaque-box-opacity",
              html: opaqueBoxLowOpacityHtml,
            },
          ],
          viewports: [mobileViewport],
          themes: ["light"],
        });

        const check = (fixture: string, name: string) =>
          faultReport.results.find((r) => r.fixture === fixture && r.check === name);
        assert.strictEqual(check("fault-no-viewport", "overflow")?.pass, false);
        assert.strictEqual(check("fault-low-opacity", "contrast")?.pass, false);
        assert.strictEqual(check("fault-narrow-theme", "theme-color")?.pass, false);
        assert.strictEqual(check("fault-standalone-link", "touch-targets")?.pass, false);
        assert.strictEqual(check("fault-hidden-meta", "contrast")?.pass, false);
        assert.strictEqual(check("fault-hidden-table-label", "contrast")?.pass, false);
        assert.strictEqual(check("fault-table-link", "touch-targets")?.pass, false);
        assert.strictEqual(check("fault-opaque-box-opacity", "contrast")?.pass, false);

        const measuredPlatform = yield* Effect.acquireUseRelease(
          Effect.promise(() =>
            chromium.launch({
              executablePath: findChromium(),
              args: ["--no-sandbox"],
              headless: true,
            }),
          ),
          (browser) =>
            Effect.promise(async () => {
              const context = await browser.newContext({
                viewport: { width: mobileViewport.width, height: mobileViewport.height },
                hasTouch: mobileViewport.hasTouch,
                isMobile: mobileViewport.isMobile,
                colorScheme: "light",
              });
              await context.addInitScript((platform: string) => {
                Object.defineProperty(navigator, "platform", {
                  get: () => platform,
                  configurable: true,
                });
              }, mobileViewport.platform ?? "iPhone");
              const page = await context.newPage();
              await page.setContent(GRID_DECISION_PURE_SPACE_FIXTURE.html, { waitUntil: "load" });
              const measured = await measureDocPage(page);
              await context.close();
              return measured.platform;
            }),
          (browser) =>
            Effect.promise(() => browser.close()).pipe(Effect.catchCause(() => Effect.void)),
        );
        assert.strictEqual(measuredPlatform, "iPhone");
      }),
    { timeout: 60_000 },
  );
});
