import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  aggregate,
  agreedDefects,
  blockerOrMajorDefects,
  CouncilError,
  countRegressions,
  missingAuditCells,
  missingAuditFlows,
  median,
  mean,
  renderScorecard,
  validateScorecards,
} from "../src/council-eval.ts";
import { summarize, matchesFilter, fileName } from "../src/capture-and-audit.ts";
import { FLOW_RUNNERS } from "../src/flows.ts";
import {
  checkConsoleClean,
  checkContrast,
  checkInputNotClipped,
  checkNoEmptyCode,
  checkNoInertControls,
  checkNoRawBytes,
  checkNoRawDetails,
  checkNoRawSelect,
  checkOverflow,
  checkOverlayInViewport,
  checkPlumbLine,
  checkRowActionWrap,
  checkSafariSafeBottom,
  checkTabularNums,
  checkTextBoxContainment,
  checkThemeColor,
  checkTopbarLayout,
  checkTouchTargets,
  contrastRatio,
  findRawBytes,
  parseColor,
  runCaptureChecks,
} from "../src/checks.ts";
import type {
  Edges,
  OverlayMeasure,
  PageMeasure,
  RowGeometry,
  TextBoxMeasure,
  TopbarAction,
  TopbarMeasure,
} from "../src/checks.ts";
import { readJson, loadRubric, loadViewports, loadViewportsSync, REPO_ROOT } from "../src/files.ts";
import { VIEWPORTS as GALLERY_VIEWPORTS } from "../src/artifacts-v1/audit.ts";
import { failuresFor, renderContactSheet } from "../src/contact-sheet.ts";
import {
  CouncilMemberScorecard,
  CouncilRoundSummary,
  DeterministicAuditReport,
  DIMENSION_IDS,
  FLOW_IDS,
  OVERLAY_STATE_IDS,
  Rubric,
  AuditReportJson,
  RoundSummaryJson,
  SURFACE_IDS,
  VIEWPORT_IDS,
} from "../src/schema.ts";
import type {
  CouncilMemberScorecardType,
  DefectType,
  DeterministicAuditReportType,
  StateIdType,
  SurfaceCheckResultType,
  SurfaceIdType,
  ViewportIdType,
} from "../src/schema.ts";
import { DRAFT_COUNT, PROBE_BYTES, startSeeded } from "../src/seed.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const rubric = Effect.runSync(loadRubric());
const decodeSummary = Schema.decodeUnknownSync(CouncilRoundSummary);
const BASELINE = join(REPO_ROOT, "evals", "ui", "runs", "baseline-r0");

// --- The rubric and the baseline ---------------------------------------------------------------

describe("rubric", () => {
  it("has six dimensions, six benchmarks, nine viewports, two themes and nineteen surfaces", () => {
    assert.deepStrictEqual(
      rubric.dimensions.map((dimension) => dimension.id),
      [...DIMENSION_IDS],
    );
    assert.deepStrictEqual(rubric.benchmarks.map((benchmark) => benchmark.id).sort(), [
      "github",
      "linear",
      "notion",
      "raycast",
      "stripe",
      "vercel",
    ]);
    assert.strictEqual(rubric.viewports.length, 9);
    assert.deepStrictEqual(
      rubric.viewports.map((viewport) => viewport.id),
      [...VIEWPORT_IDS],
    );
    assert.deepStrictEqual(
      rubric.viewports.map((viewport) => `${viewport.width}x${viewport.height}`),
      [
        "1440x900",
        "1280x800",
        "768x1024",
        "951x585",
        "669x867",
        "594x368",
        "390x844",
        "382x580",
        "360x780",
      ],
    );
    // Each display size reports the platform of the device it stands for.
    assert.deepStrictEqual(
      rubric.viewports.map((viewport) => viewport.platform),
      ["MacIntel", "MacIntel", "iPad", "iPhone", "iPhone", "iPhone", "iPhone", "iPhone", "iPhone"],
    );
    assert.deepStrictEqual([...rubric.themes].sort(), ["dark", "light"]);
    assert.deepStrictEqual(
      rubric.surfaces.map((surface) => surface.id),
      [...SURFACE_IDS],
    );
  });

  it("is version 3.1.0 with eleven overlay states and every flow", () => {
    assert.strictEqual(rubric.version, "3.1.0");
    assert.deepStrictEqual(
      rubric.states.map((state) => state.id),
      [...OVERLAY_STATE_IDS],
    );
    assert.strictEqual(rubric.states.length, 11);
    assert.deepStrictEqual(
      rubric.flows.map((flow) => flow.id),
      [...FLOW_IDS],
    );
    const flow = (id: string) => rubric.flows.find((entry) => entry.id === id)?.viewports;
    const duo: ReadonlyArray<ViewportIdType> = [
      "desktop",
      "unfolded-landscape",
      "unfolded-portrait",
      "folded-landscape",
      "mobile",
      "folded-portrait",
    ];
    for (const id of [
      "flow-share-page-nav",
      "flow-share-modal-nested",
      "flow-overlay-exclusivity-and-cmdk",
      "flow-draft-detail-chrome",
      "flow-nav-matrix-all-pages",
    ]) {
      assert.deepStrictEqual(flow(id), duo, id);
    }
    assert.deepStrictEqual(flow("flow-dashboard-interactions"), ["desktop"]);
    // Only the sign-in page stays unhydrated; connect and the CLI pages hydrate.
    assert.deepStrictEqual(
      rubric.surfaces.filter((surface) => !surface.hydrated).map((surface) => surface.id),
      ["sign-in"],
    );
  });

  it("sets the exit predicate: target 10, every floor 9.5, no defect", () => {
    const { thresholds } = rubric;
    assert.strictEqual(thresholds.target, 10);
    assert.strictEqual(thresholds.convergenceFloor, 9.5);
    assert.strictEqual(thresholds.dimensionFloor, 9.5);
    assert.strictEqual(thresholds.viewportFloor, 9.5);
    assert.strictEqual(thresholds.minReviewers, 3);
    assert.strictEqual(thresholds.deterministicPassRate, 1);
    assert.strictEqual(thresholds.maxAgreedDefects, 0);
    assert.strictEqual(thresholds.maxBlockerOrMajorDefects, 0);
    assert.strictEqual(thresholds.agreedDefectMinReviewers, 2);
    assert.strictEqual(thresholds.maxDeterministicRegression, 0);
    assert.strictEqual(thresholds.plumbLinePx, 2);
    assert.strictEqual(thresholds.touchTargetPx, 44);
    assert.deepStrictEqual(thresholds.contrast, { normalText: 4.5, largeText: 3 });
  });

  it("rejects a rubric with five dimensions", () => {
    const broken = { ...rubric, dimensions: rubric.dimensions.slice(0, 5) };
    assert.isTrue(Exit.isSuccess(Schema.decodeUnknownExit(Rubric)(rubric)));
    assert.isTrue(Exit.isFailure(Schema.decodeUnknownExit(Rubric)(broken)));
  });
});

describe("canonical viewports", () => {
  it("loads the nine canonical viewports with exact metadata", () => {
    const viewports = Effect.runSync(loadViewports());
    assert.deepStrictEqual(viewports, [
      {
        id: "desktop",
        width: 1440,
        height: 900,
        hasTouch: false,
        isMobile: false,
        platform: "MacIntel",
      },
      {
        id: "laptop",
        width: 1280,
        height: 800,
        hasTouch: false,
        isMobile: false,
        platform: "MacIntel",
      },
      {
        id: "tablet",
        width: 768,
        height: 1024,
        hasTouch: true,
        isMobile: false,
        platform: "iPad",
      },
      {
        id: "unfolded-landscape",
        width: 951,
        height: 585,
        hasTouch: true,
        isMobile: true,
        platform: "iPhone",
      },
      {
        id: "unfolded-portrait",
        width: 669,
        height: 867,
        hasTouch: true,
        isMobile: true,
        platform: "iPhone",
      },
      {
        id: "folded-landscape",
        width: 594,
        height: 368,
        hasTouch: true,
        isMobile: true,
        platform: "iPhone",
      },
      {
        id: "mobile",
        width: 390,
        height: 844,
        hasTouch: true,
        isMobile: true,
        platform: "iPhone",
      },
      {
        id: "folded-portrait",
        width: 382,
        height: 580,
        hasTouch: true,
        isMobile: true,
        platform: "iPhone",
      },
      {
        id: "compact",
        width: 360,
        height: 780,
        hasTouch: true,
        isMobile: true,
        platform: "iPhone",
      },
    ]);
    assert.deepStrictEqual(loadViewportsSync(), viewports);
  });

  it("hydrates rubric.viewports from evals/ui/viewports.json identically", () => {
    assert.deepStrictEqual(rubric.viewports, Effect.runSync(loadViewports()));
  });

  it("points the artifacts-v1 audit at the canonical viewports with no drift", () => {
    const viewports = Effect.runSync(loadViewports());
    assert.deepStrictEqual(
      GALLERY_VIEWPORTS,
      viewports.map((viewport) => ({
        id: viewport.id,
        width: viewport.width,
        height: viewport.height,
        touch: viewport.hasTouch,
        isMobile: viewport.isMobile,
        platform: viewport.platform ?? "MacIntel",
      })),
    );
    const auditViewport = (id: string) => GALLERY_VIEWPORTS.find((viewport) => viewport.id === id);
    assert.deepStrictEqual(auditViewport("unfolded-landscape"), {
      id: "unfolded-landscape",
      width: 951,
      height: 585,
      touch: true,
      isMobile: true,
      platform: "iPhone",
    });
    assert.deepStrictEqual(auditViewport("compact"), {
      id: "compact",
      width: 360,
      height: 780,
      touch: true,
      isMobile: true,
      platform: "iPhone",
    });
  });
});

describe("baseline round 0", () => {
  it("decodes, scores 4.9 and holds no private text", () => {
    const summary = Effect.runSync(readJson(RoundSummaryJson, join(BASELINE, "scorecard.json")));
    assert.strictEqual(summary.round, 0);
    assert.strictEqual(summary.overall.mean, 4.9);
    assert.deepStrictEqual(
      summary.reviewers.map((reviewer) => reviewer.overall),
      [4.7, 5, 5],
    );
    assert.isFalse(summary.stop.pass);
    const text =
      readFileSync(join(BASELINE, "scorecard.json"), "utf8") +
      readFileSync(join(BASELINE, "README.md"), "utf8");
    assert.isFalse(/@|https?:\/\//.test(text));
  });
});

describe("committed v1 runs still decode", () => {
  const R4 = join(REPO_ROOT, "evals", "ui", "runs", "r4");
  it("decodes the r4 audit with every result on the base state", () => {
    assert.isTrue(existsSync(join(R4, "audit.json")));
    const audit = Effect.runSync(readJson(AuditReportJson, join(R4, "audit.json")));
    assert.isAbove(audit.results.length, 0);
    assert.isTrue(audit.results.every((entry) => entry.state === "base"));
  });

  it("decodes the baseline-r0 scorecard and r4 summary as previous runs", () => {
    const base = Effect.runSync(readJson(RoundSummaryJson, join(BASELINE, "scorecard.json")));
    assert.strictEqual(base.overall.mean, 4.9);
    const r4 = Effect.runSync(readJson(RoundSummaryJson, join(R4, "summary.json")));
    assert.isAbove(r4.overall.mean, base.overall.mean);
  });
});

// --- Deterministic checks: fault injection -----------------------------------------------------

const row = (id: string, x: number, overrides: Partial<RowGeometry> = {}): RowGeometry => ({
  id,
  columns: {
    title: { x, y: 0, width: 300, height: 20 },
    version: { x: x + 400, y: 0, width: 30, height: 20 },
    age: { x: x + 480, y: 0, width: 50, height: 20 },
  },
  actions: [
    { label: "Share", box: { x: x + 600, y: 0, width: 60, height: 20 }, lineHeight: 20 },
    { label: "Archive", box: { x: x + 670, y: 0, width: 70, height: 20 }, lineHeight: 20 },
  ],
  ...overrides,
});

const CLEAN: PageMeasure = {
  viewport: { width: 1440, height: 900 },
  jsReady: true,
  readonlyInputs: [
    { label: "Draft link", scrollWidth: 300, clientWidth: 320, textOverflow: "clip" },
  ],
  overlays: [],
  buttons: [{ label: "Share", formSubmit: false, popoverTarget: false }],
  links: [{ label: "Drafts", href: "/dashboard" }],
  scrollWidth: 1440,
  clientWidth: 1440,
  root: "app",
  rows: [row("a", 100), row("b", 100), row("c", 100)],
  rawSelects: 0,
  rawDetails: 0,
  tabularMissing: 0,
  tabularTotal: 3,
  emptyCodes: 0,
  rawBytes: [],
  themeColorMeta: "#0a0a0a",
  pageBackground: "rgb(10, 10, 10)",
  contrast: [
    { text: "Drafts", fg: "rgb(240, 240, 240)", bg: "rgb(10, 10, 10)", fontPx: 14, bold: false },
  ],
  touchTargets: [{ label: "Open", width: 120, height: 48 }],
  textBoxes: [],
  headerEscapes: [],
  topbar: null,
  htmlBackground: "rgb(10, 10, 10)",
  shellPaddingBottom: 96,
};
const measure = (overrides: Partial<PageMeasure>): PageMeasure => ({ ...CLEAN, ...overrides });

describe("checks pass on clean geometry", () => {
  it("passes every check", () => {
    assert.isTrue(checkOverflow(CLEAN).pass);
    assert.isTrue(checkPlumbLine(CLEAN, 2).pass);
    assert.isTrue(checkRowActionWrap(CLEAN).pass);
    assert.isTrue(checkNoRawSelect(CLEAN).pass);
    assert.isTrue(checkNoRawDetails(CLEAN).pass);
    assert.isTrue(checkTabularNums(CLEAN).pass);
    assert.isTrue(checkNoEmptyCode(CLEAN).pass);
    assert.isTrue(checkNoRawBytes(CLEAN).pass);
    assert.isTrue(checkThemeColor(CLEAN, "dark").pass);
    assert.isTrue(checkContrast(CLEAN, rubric.thresholds.contrast).pass);
    assert.isTrue(checkTouchTargets(CLEAN, 44).pass);
    assert.isTrue(checkConsoleClean({ consoleErrors: [], pageErrors: [], httpErrors: [] }).pass);
    assert.isTrue(checkInputNotClipped(CLEAN, "desktop").pass);
    assert.isTrue(checkNoInertControls(CLEAN).pass);
  });
});

const POPUP: OverlayMeasure = {
  name: 'dialog "Share"',
  visible: true,
  rect: { left: 100, top: 100, right: 500, bottom: 400 },
  scrollable: false,
  items: [{ label: "Copy", occluded: false }],
  contrast: [],
  touchTargets: [],
};
const withPopup = (overrides: Partial<OverlayMeasure> = {}) =>
  measure({ overlays: [{ ...POPUP, ...overrides }] });

describe("checks fail on an injected fault", () => {
  it("fails on horizontal overflow", () => {
    assert.isFalse(checkOverflow(measure({ scrollWidth: 1520 })).pass);
    assert.isTrue(checkOverflow(measure({ scrollWidth: 1441 })).pass);
  });

  it("fails on plumb-line drift over 2px and passes at 2px", () => {
    const drifted = measure({ rows: [row("a", 100), row("b", 103.5), row("c", 100)] });
    assert.isFalse(checkPlumbLine(drifted, 2).pass);
    const close = measure({ rows: [row("a", 100), row("b", 102), row("c", 100)] });
    assert.isTrue(checkPlumbLine(close, 2).pass);
  });

  it("fails when a row action label wraps", () => {
    const wrapped = row("a", 100, {
      actions: [{ label: "Archive", box: { x: 700, y: 0, width: 40, height: 44 }, lineHeight: 20 }],
    });
    assert.isFalse(checkRowActionWrap(measure({ rows: [wrapped] })).pass);
  });

  it("fails when the actions of a row sit on two lines on a wide page", () => {
    const stacked = row("a", 100, {
      actions: [
        { label: "Share", box: { x: 700, y: 0, width: 60, height: 20 }, lineHeight: 20 },
        { label: "Archive", box: { x: 700, y: 30, width: 70, height: 20 }, lineHeight: 20 },
      ],
    });
    assert.isFalse(checkRowActionWrap(measure({ rows: [stacked] })).pass);
    // On a phone the actions may stack.
    assert.isTrue(
      checkRowActionWrap(measure({ viewport: { width: 390, height: 844 }, rows: [stacked] })).pass,
    );
  });

  it("fails on a raw select and a raw details", () => {
    assert.isFalse(checkNoRawSelect(measure({ rawSelects: 1 })).pass);
    assert.isFalse(checkNoRawDetails(measure({ rawDetails: 2 })).pass);
  });

  it("fails on a raw byte count and finds it in text", () => {
    assert.deepStrictEqual(findRawBytes(`Size ${PROBE_BYTES} bytes`), ["63951 bytes"]);
    assert.deepStrictEqual(findRawBytes("Size 62.5 KB, 512 bytes"), []);
    assert.isFalse(checkNoRawBytes(measure({ rawBytes: ["63951 bytes"] })).pass);
  });

  it("fails on an empty code element", () => {
    assert.isFalse(checkNoEmptyCode(measure({ emptyCodes: 1 })).pass);
  });

  it("fails on contrast under 4.5 and allows 3 for large text", () => {
    const grey = {
      text: "Muted",
      fg: "rgb(130, 130, 130)",
      bg: "rgb(255, 255, 255)",
      fontPx: 14,
      bold: false,
    };
    const ratio = contrastRatio(parseColor(grey.fg)!, parseColor(grey.bg)!);
    assert.isTrue(ratio < 4.5 && ratio > 3);
    assert.isFalse(checkContrast(measure({ contrast: [grey] }), rubric.thresholds.contrast).pass);
    assert.isTrue(
      checkContrast(measure({ contrast: [{ ...grey, fontPx: 28 }] }), rubric.thresholds.contrast)
        .pass,
    );
  });

  it("fails on a tabular, theme-color, touch and console fault", () => {
    assert.isFalse(checkTabularNums(measure({ tabularMissing: 1 })).pass);
    assert.isFalse(checkThemeColor(measure({ themeColorMeta: "#ffffff" }), "dark").pass);
    assert.isFalse(checkThemeColor(measure({ themeColorMeta: null }), "dark").pass);
    assert.isFalse(
      checkTouchTargets(measure({ touchTargets: [{ label: "Star", width: 30, height: 30 }] }), 44)
        .pass,
    );
    assert.isFalse(
      checkConsoleClean({ consoleErrors: ["boom"], pageErrors: [], httpErrors: [] }).pass,
    );
    assert.isFalse(
      checkConsoleClean({ consoleErrors: [], pageErrors: [], httpErrors: ["404 /x"] }).pass,
    );
  });
});

describe("checks fail on an injected v2 fault", () => {
  const thresholds = rubric.thresholds;

  it("input-not-clipped fails on a clipped share URL and tolerates an ellipsis on a phone", () => {
    const clipped = measure({
      readonlyInputs: [
        { label: "Draft link", scrollWidth: 335, clientWidth: 285, textOverflow: "clip" },
      ],
    });
    assert.isFalse(checkInputNotClipped(clipped, "desktop").pass);
    assert.isFalse(checkInputNotClipped(clipped, "tablet").pass);
    const phone = measure({
      viewport: { width: 390, height: 844 },
      readonlyInputs: [
        { label: "Draft link", scrollWidth: 335, clientWidth: 298, textOverflow: "clip" },
      ],
    });
    assert.isFalse(checkInputNotClipped(phone, "mobile").pass);
    const ellipsis = measure({
      viewport: { width: 390, height: 844 },
      readonlyInputs: [
        { label: "Draft link", scrollWidth: 335, clientWidth: 298, textOverflow: "ellipsis" },
      ],
    });
    assert.isTrue(checkInputNotClipped(ellipsis, "mobile").pass);
  });

  it("overlay-in-viewport fails on a popup off the top, off a side and with nothing open", () => {
    assert.isTrue(checkOverlayInViewport(withPopup(), thresholds, false).pass);
    const high = withPopup({ rect: { left: 37, top: -198, right: 557, bottom: 402 } });
    assert.isFalse(checkOverlayInViewport(high, thresholds, false).pass);
    const wide = withPopup({ rect: { left: 100, top: 100, right: 1600, bottom: 400 } });
    assert.isFalse(checkOverlayInViewport(wide, thresholds, false).pass);
    assert.isFalse(checkOverlayInViewport(measure({ overlays: [] }), thresholds, false).pass);
    assert.isFalse(
      checkOverlayInViewport(withPopup({ visible: false }), thresholds, false).pass,
      "a hidden popup is not an open one",
    );
  });

  it("overlay-in-viewport allows a tall popup only when it scrolls", () => {
    const tall = { left: 100, top: 100, right: 500, bottom: 1200 };
    assert.isFalse(checkOverlayInViewport(withPopup({ rect: tall }), thresholds, false).pass);
    assert.isTrue(
      checkOverlayInViewport(withPopup({ rect: tall, scrollable: true }), thresholds, false).pass,
    );
  });

  it("overlay-in-viewport fails on a covered control and on small touch targets on a phone", () => {
    const covered = withPopup({ items: [{ label: "Archive", occluded: true }] });
    assert.isFalse(checkOverlayInViewport(covered, thresholds, false).pass);
    const small = withPopup({
      touchTargets: [{ label: "Launch checklist", width: 374, height: 40 }],
    });
    assert.isFalse(checkOverlayInViewport(small, thresholds, true).pass);
    assert.isTrue(checkOverlayInViewport(small, thresholds, false).pass);
  });

  it("no-inert-controls fails on a dead button before hydration and on a link with no href", () => {
    const dead = measure({
      jsReady: false,
      buttons: [{ label: "Share", formSubmit: false, popoverTarget: false }],
    });
    assert.isFalse(checkNoInertControls(dead).pass);
    const submit = measure({
      jsReady: false,
      buttons: [
        { label: "Sign in", formSubmit: true, popoverTarget: false },
        { label: "Menu", formSubmit: false, popoverTarget: true },
      ],
    });
    assert.isTrue(checkNoInertControls(submit).pass);
    // After hydration script owns the button, so it is not inert.
    assert.isTrue(
      checkNoInertControls(
        measure({ buttons: [{ label: "Share", formSubmit: false, popoverTarget: false }] }),
      ).pass,
    );
    for (const href of [null, "", "#", "javascript:void(0)"]) {
      assert.isFalse(
        checkNoInertControls(measure({ links: [{ label: "Go", href }] })).pass,
        `href ${String(href)}`,
      );
    }
  });
});

const edges = (left: number, top: number, width: number, height: number): Edges => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
});

describe("checks fail on an injected v3 fault", () => {
  const kbd = (over: Partial<TextBoxMeasure> = {}): TextBoxMeasure => ({
    label: "⌘K",
    tag: "kbd",
    isKbd: true,
    strict: true,
    rect: edges(1200, 20, 28, 20),
    scrollWidth: 28,
    clientWidth: 28,
    overflowX: "hidden",
    textOverflow: "clip",
    text: edges(1206, 24, 16, 12),
    ...over,
  });

  it("text-box-containment fails on a glyph that spills past its pill and passes inside", () => {
    assert.isTrue(checkTextBoxContainment(measure({ textBoxes: [kbd()] })).pass);
    // The ⌘K glyph runs 6px past the right border of its 28px pill.
    const spill = measure({ textBoxes: [kbd({ text: edges(1210, 24, 24, 12) })] });
    const outcome = checkTextBoxContainment(spill);
    assert.isFalse(outcome.pass);
    assert.include(outcome.detail, "spills");
    // A clipped kbd still fails: `overflow: hidden` only hides the spill.
    assert.isFalse(
      checkTextBoxContainment(
        measure({ textBoxes: [kbd({ scrollWidth: 40, text: edges(1206, 24, 16, 12) })] }),
      ).pass,
    );
    // A kbd under 12px is too small to read.
    assert.isFalse(
      checkTextBoxContainment(
        measure({
          textBoxes: [kbd({ rect: edges(1200, 20, 10, 10), text: edges(1201, 21, 8, 8) })],
        }),
      ).pass,
    );
    // A tolerance of one pixel for sub-pixel rounding.
    assert.isTrue(
      checkTextBoxContainment(measure({ textBoxes: [kbd({ text: edges(1206, 24, 22.8, 12) })] }))
        .pass,
    );
  });

  it("text-box-containment fails on a header child that pokes out of its control", () => {
    const escaped = measure({
      headerEscapes: [{ parent: "Search", child: "kbd ⌘K", by: 9 }],
    });
    const outcome = checkTextBoxContainment(escaped);
    assert.isFalse(outcome.pass);
    assert.include(outcome.detail, "escapes");
  });

  const action = (label: string, left: number, width: number, over: Partial<TopbarAction> = {}) => {
    const box = edges(left, 12, width, 36);
    return { label, box, visualRect: box, hasVisibleKbd: false, ...over };
  };
  const bar = (over: Partial<TopbarMeasure> = {}): TopbarMeasure => ({
    headerRect: edges(0, 0, 1440, 60),
    markGlyphRect: edges(24, 20, 20, 20),
    firstCrumbRect: edges(56, 22, 80, 16),
    actions: [action("Search", 1100, 140), action("Theme", 1256, 36), action("Account", 1308, 108)],
    ...over,
  });
  const desktop = (over: Partial<TopbarMeasure> = {}) => measure({ topbar: bar(over) });
  // 1440 - (1308 + 108) = 24: the right inset equals the left inset.

  it("topbar-layout passes on a balanced bar and on a page with no bar", () => {
    assert.isTrue(checkTopbarLayout(desktop()).pass);
    assert.isTrue(checkTopbarLayout(CLEAN).pass);
  });

  it("topbar-layout fails when the brand sits far from the first crumb", () => {
    const far = desktop({ firstCrumbRect: edges(110, 22, 80, 16) });
    assert.isFalse(checkTopbarLayout(far).pass);
    assert.include(checkTopbarLayout(far).detail, "brand-to-crumb");
  });

  it("topbar-layout fails when an item is off the shared center line", () => {
    const low = desktop({ firstCrumbRect: edges(56, 32, 80, 16) });
    assert.isFalse(checkTopbarLayout(low).pass);
    assert.include(checkTopbarLayout(low).detail, "centers");
  });

  it("topbar-layout fails on overlapping controls", () => {
    const overlap = desktop({
      actions: [
        action("Search", 1100, 140),
        action("Theme", 1230, 36),
        action("Account", 1308, 108),
      ],
    });
    assert.isFalse(checkTopbarLayout(overlap).pass);
    assert.include(checkTopbarLayout(overlap).detail, "overlaps");
  });

  it("topbar-layout fails on uneven control heights on a desktop and not on a tablet", () => {
    const uneven = {
      actions: [
        action("Search", 1100, 140, { box: edges(1100, 12, 140, 36) }),
        action("Theme", 1256, 36, { box: edges(1256, 14, 36, 32) }),
        action("Account", 1308, 108),
      ],
    };
    assert.isFalse(checkTopbarLayout(desktop(uneven)).pass);
    const tablet = measure({
      viewport: { width: 768, height: 1024 },
      topbar: bar({
        headerRect: edges(0, 0, 768, 60),
        actions: [
          action("Search", 400, 140, { box: edges(400, 12, 140, 36) }),
          action("Theme", 556, 36, { box: edges(556, 14, 36, 32) }),
          action("Account", 608, 136),
        ],
      }),
    });
    assert.isTrue(checkTopbarLayout(tablet).pass);
  });

  it("topbar-layout fails on uneven gaps and on edge insets that do not match", () => {
    const gaps = desktop({
      actions: [
        action("Search", 1100, 140),
        action("Theme", 1270, 36),
        action("Account", 1308, 108),
      ],
    });
    assert.isFalse(checkTopbarLayout(gaps).pass);
    assert.include(checkTopbarLayout(gaps).detail, "gaps");
    const inset = desktop({
      actions: [
        action("Search", 1100, 140),
        action("Theme", 1256, 36),
        action("Account", 1308, 80),
      ],
    });
    assert.isFalse(checkTopbarLayout(inset).pass);
    assert.include(checkTopbarLayout(inset).detail, "edge insets");
  });

  it("topbar-layout fails on a wrapped control and on a shortcut badge on a phone", () => {
    const wrapped = desktop({
      actions: [
        action("Search", 1100, 140, { box: edges(1100, 12, 140, 72) }),
        action("Theme", 1256, 36),
        action("Account", 1308, 108),
      ],
    });
    assert.isFalse(checkTopbarLayout(wrapped).pass);
    const phoneBar = (hasVisibleKbd: boolean) =>
      measure({
        viewport: { width: 390, height: 844 },
        topbar: {
          headerRect: edges(0, 0, 390, 60),
          markGlyphRect: edges(16, 20, 20, 20),
          firstCrumbRect: edges(48, 22, 60, 16),
          actions: [action("Search", 306, 68, { hasVisibleKbd })],
        },
      });
    assert.isTrue(checkTopbarLayout(phoneBar(false)).pass);
    const badge = checkTopbarLayout(phoneBar(true));
    assert.isFalse(badge.pass);
    assert.include(badge.detail, "shortcut badge");
  });

  it("safari-safe-bottom fails on an html background that differs from theme-color", () => {
    assert.isTrue(checkSafariSafeBottom(CLEAN, "dark").pass);
    const off = measure({ htmlBackground: "rgb(20, 20, 20)" });
    assert.isFalse(checkSafariSafeBottom(off, "dark").pass);
    assert.include(checkSafariSafeBottom(off, "dark").detail, "differs");
    const clear = measure({ htmlBackground: "rgba(0, 0, 0, 0)" });
    assert.isFalse(checkSafariSafeBottom(clear, "dark").pass);
    assert.include(checkSafariSafeBottom(clear, "dark").detail, "not solid");
    assert.isFalse(checkSafariSafeBottom(measure({ themeColorMeta: null }), "dark").pass);
  });

  it("safari-safe-bottom fails when the shell leaves under 64px for the URL pill", () => {
    const tight = measure({ shellPaddingBottom: 24 });
    assert.isFalse(checkSafariSafeBottom(tight, "dark").pass);
    assert.include(checkSafariSafeBottom(tight, "dark").detail, "padding-bottom");
    assert.isTrue(checkSafariSafeBottom(measure({ shellPaddingBottom: 64 }), "dark").pass);
    assert.isTrue(checkSafariSafeBottom(measure({ shellPaddingBottom: null }), "dark").pass);
  });
});

describe("check plan", () => {
  const plan = (
    surfaceId: string,
    viewportId: string,
    hydrated: boolean,
    state: StateIdType = "base",
  ) => ({
    rubric,
    theme: "dark" as const,
    viewportId,
    surfaceId,
    state,
    hydrated,
  });
  const names = (
    surfaceId: string,
    viewportId: string,
    hydrated: boolean,
    state: StateIdType = "base",
    over: Partial<PageMeasure> = {},
  ) =>
    runCaptureChecks(plan(surfaceId, viewportId, hydrated, state), measure(over), {
      consoleErrors: [],
      pageErrors: [],
      httpErrors: [],
    }).map((entry) => entry.check);

  it("adds overlay-in-viewport on a state capture only, with a small check set", () => {
    assert.notInclude(names("dashboard", "desktop", true), "overlay-in-viewport");
    const state = names("dashboard", "desktop", true, "dashboard-palette-open", {
      overlays: [POPUP],
    });
    assert.include(state, "overlay-in-viewport");
    assert.include(state, "input-not-clipped");
    assert.include(state, "no-inert-controls");
    assert.notInclude(state, "plumb-line");
    assert.notInclude(state, "contrast");
  });

  it("runs the pure checks over the measure and never clicks", () => {
    assert.include(names("draft-share", "desktop", true), "input-not-clipped");
    assert.include(names("connect", "desktop", true), "no-inert-controls");
  });

  it("runs plumb-line and row-action-wrap on the dashboard only", () => {
    assert.include(names("dashboard", "desktop", true), "plumb-line");
    assert.include(names("dashboard", "desktop", true), "row-action-wrap");
    assert.notInclude(names("dashboard-favorites", "desktop", true), "plumb-line");
  });

  it("runs the purity checks on hydrated surfaces only", () => {
    assert.include(names("draft-detail", "desktop", true), "no-raw-select");
    assert.notInclude(names("connect", "desktop", false), "no-raw-select");
  });

  it("runs the touch check on every touch viewport and not on the desktop", () => {
    for (const viewport of rubric.viewports) {
      assert.strictEqual(
        names("connect", viewport.id, false).includes("touch-targets"),
        viewport.hasTouch,
        viewport.id,
      );
    }
    assert.notInclude(names("connect", "desktop", false), "touch-targets");
    assert.include(names("connect", "unfolded-portrait", false), "touch-targets");
    assert.include(names("connect", "folded-landscape", false), "touch-targets");
  });

  it("runs the glyph, topbar and Safari checks on a base capture", () => {
    const base = names("connect", "folded-portrait", false);
    for (const check of ["text-box-containment", "topbar-layout", "safari-safe-bottom"]) {
      assert.include(base, check);
    }
    // An open overlay dims the page: only the glyph check still runs there.
    const state = names("dashboard", "desktop", true, "dashboard-palette-open", {
      overlays: [POPUP],
    });
    assert.include(state, "text-box-containment");
    assert.notInclude(state, "topbar-layout");
    assert.notInclude(state, "safari-safe-bottom");
  });

  it("has a browser runner for every rubric flow and a distinct file for every state", () => {
    for (const flow of rubric.flows) {
      assert.isFunction(FLOW_RUNNERS[flow.id], flow.id);
    }
    const base = fileName({
      surface: { id: "dashboard" },
      state: "base",
      viewport: { id: "desktop" },
      theme: "dark",
    });
    const open = fileName({
      surface: { id: "dashboard" },
      state: "dashboard-palette-open",
      viewport: { id: "desktop" },
      theme: "dark",
    });
    assert.notStrictEqual(base, open);
    assert.include(open, "dashboard-palette-open");
  });

  it("matches a filter by substring", () => {
    assert.isTrue(matchesFilter([], "dashboard/mobile/dark"));
    assert.isTrue(matchesFilter(["mobile"], "dashboard/mobile/dark"));
    assert.isFalse(matchesFilter(["tablet"], "dashboard/mobile/dark"));
  });
});

// --- Council scoring ---------------------------------------------------------------------------

const all = <A>(value: A) => ({ D1: value, D2: value, D3: value, D4: value, D5: value, D6: value });

const card = (
  reviewer: string,
  score: number,
  defects: Partial<Record<SurfaceIdType, ReadonlyArray<DefectType>>> = {},
  viewportDefects: Partial<Record<ViewportIdType, ReadonlyArray<DefectType>>> = {},
): CouncilMemberScorecardType => ({
  reviewer,
  model: "Test model",
  round: 1,
  rubricVersion: rubric.version,
  surfaces: rubric.surfaces.map((surface) => ({
    surface: surface.id,
    scores: all(score),
    evidence: all("Seen in the capture."),
    defects: defects[surface.id] ?? [],
  })),
  viewports: rubric.viewports.map((viewport) => ({
    viewport: viewport.id,
    scores: all(score),
    evidence: all("Seen at this display size."),
    defects: viewportDefects[viewport.id] ?? [],
  })),
  viewedStates: [...OVERLAY_STATE_IDS],
});

/** The same card with the scores of one display size replaced. */
const withViewportScores = (
  base: CouncilMemberScorecardType,
  viewport: ViewportIdType,
  scores: Partial<Record<(typeof DIMENSION_IDS)[number], number>>,
): CouncilMemberScorecardType => ({
  ...base,
  viewports: (base.viewports ?? []).map((entry) =>
    entry.viewport === viewport ? { ...entry, scores: { ...entry.scores, ...scores } } : entry,
  ),
});

const auditOf = (results: ReadonlyArray<SurfaceCheckResultType>): DeterministicAuditReportType => ({
  runId: "test",
  baseUrl: "http://127.0.0.1:1",
  rubricVersion: rubric.version,
  generatedAt: "2026-01-01T00:00:00.000Z",
  results,
  summary: summarize(results),
});
const result = (check: SurfaceCheckResultType["check"], pass: boolean): SurfaceCheckResultType => ({
  surface: "dashboard",
  state: "base",
  viewport: "desktop",
  theme: "dark",
  check,
  pass,
  detail: pass ? "ok" : "bad",
});

const defect = (key: string, severity: DefectType["severity"] = "major"): DefectType => ({
  key,
  dimension: "D2",
  severity,
  summary: `Defect ${key}.`,
});

const baseline = Effect.runSync(readJson(RoundSummaryJson, join(BASELINE, "scorecard.json")));

describe("council scorecard validation", () => {
  const patched = (patch: (surface: CouncilMemberScorecardType["surfaces"][number]) => unknown) => {
    const base = card("a", 8);
    const [first, ...rest] = base.surfaces;
    return {
      ...base,
      surfaces: [patch(first as CouncilMemberScorecardType["surfaces"][number]), ...rest],
    };
  };
  const rejects = (input: unknown) =>
    Exit.isFailure(Schema.decodeUnknownExit(CouncilMemberScorecard)(input));

  it("rejects a score over 10 or under 0", () => {
    assert.isTrue(rejects(patched((s) => ({ ...s, scores: { ...s.scores, D3: 11 } }))));
    assert.isTrue(rejects(patched((s) => ({ ...s, scores: { ...s.scores, D3: -1 } }))));
    assert.isFalse(rejects(patched((s) => ({ ...s, scores: { ...s.scores, D3: 10 } }))));
  });

  it("rejects a missing dimension, missing evidence and a malformed defect", () => {
    assert.isTrue(
      rejects(patched((s) => ({ ...s, scores: { D1: 8, D2: 8, D3: 8, D4: 8, D5: 8 } }))),
    );
    assert.isTrue(rejects(patched((s) => ({ ...s, evidence: { ...s.evidence, D1: "" } }))));
    assert.isTrue(
      rejects(
        patched((s) => ({
          ...s,
          defects: [{ key: "Not A Slug", dimension: "D1", severity: "major", summary: "x" }],
        })),
      ),
    );
  });

  it("reports a missing surface, a duplicate reviewer and too few reviewers", () => {
    const short = { ...card("a", 8), surfaces: card("a", 8).surfaces.slice(1) };
    assert.isTrue(
      validateScorecards(rubric, [short, card("b", 8)]).some((issue) =>
        issue.includes("no scores for surface dashboard"),
      ),
    );
    assert.isTrue(
      validateScorecards(rubric, [card("a", 8), card("a", 8)]).some((issue) =>
        issue.includes("twice"),
      ),
    );
    assert.isTrue(
      validateScorecards(rubric, [card("a", 8), card("b", 8)]).some((issue) =>
        issue.includes("at least 3"),
      ),
    );
    assert.deepStrictEqual(
      validateScorecards(rubric, [card("a", 8), card("b", 9), card("c", 9)]),
      [],
    );
  });

  it("rejects a v3 scorecard with no viewports, a missing viewport or a duplicate one", () => {
    const { viewports: _omit, ...bare } = card("a", 9);
    const none = validateScorecards(rubric, [bare, card("b", 9), card("c", 9)]);
    assert.isTrue(none.some((issue) => issue.includes("a: no per-viewport scorecards")));
    const six = { ...card("a", 9), viewports: (card("a", 9).viewports ?? []).slice(1) };
    const missing = validateScorecards(rubric, [six, card("b", 9), card("c", 9)]);
    assert.isTrue(missing.some((issue) => issue.includes("no scores for viewport desktop")));
    const first = card("a", 9).viewports?.[0];
    const twice = { ...card("a", 9), viewports: [...(card("a", 9).viewports ?? []), first!] };
    const dup = validateScorecards(rubric, [twice, card("b", 9), card("c", 9)]);
    assert.isTrue(dup.some((issue) => issue.includes("viewport desktop appears twice")));
  });

  it("rejects a scorecard with no viewedStates, or one that misses a state", () => {
    const { viewedStates: _omit, ...bare } = card("a", 9);
    const issues = validateScorecards(rubric, [bare, card("b", 9), card("c", 9)]);
    assert.isTrue(issues.some((issue) => issue.includes("a: no viewedStates attestation")));
    const partial = { ...card("a", 9), viewedStates: OVERLAY_STATE_IDS.slice(1) };
    const missing = validateScorecards(rubric, [partial, card("b", 9), card("c", 9)]);
    assert.isTrue(missing.some((issue) => issue.includes("misses dashboard-palette-open")));
  });

  it.effect("fails the round with a CouncilError that lists the issues", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(aggregate({ rubric, scorecards: [card("a", 8)] }));
      assert.instanceOf(error, CouncilError);
      assert.isAbove(error.issues.length, 0);
    }),
  );
});

describe("council aggregation", () => {
  it("computes mean and median", () => {
    assert.strictEqual(mean([5, 5, 10]), 20 / 3);
    assert.strictEqual(median([5, 5, 10]), 5);
    assert.strictEqual(median([8, 9, 9, 10]), 9);
    assert.strictEqual(median([]), 0);
  });

  it.effect("scores by surface, by dimension and overall, and the median is not the mean", () =>
    Effect.gen(function* () {
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 5), card("b", 5), card("c", 10)],
      });
      assert.strictEqual(summary.overall.mean, 6.67);
      assert.strictEqual(summary.overall.median, 5);
      assert.strictEqual(summary.byDimension?.D4.mean, 6.67);
      assert.strictEqual(summary.byDimension?.D4.median, 5);
      assert.strictEqual(summary.bySurface?.["connect"]?.median, 5);
      assert.strictEqual(summary.bySurface?.["connect"]?.byDimension.D1.mean, 6.67);
      assert.deepStrictEqual(
        summary.reviewers.map((entry) => entry.overall),
        [5, 5, 10],
      );
      // The output decodes through its own schema.
      decodeSummary(summary);
    }),
  );

  it.effect("computes the change since the previous run", () =>
    Effect.gen(function* () {
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 7), card("b", 7), card("c", 7)],
        prev: baseline,
      });
      assert.strictEqual(summary.deltaVsPrev?.overall, 2.1);
    }),
  );

  it("agrees on a defect only when two reviewers give it the same surface and key", () => {
    const found = agreedDefects(
      [
        card("a", 8, { dashboard: [defect("plumb-drift", "minor"), defect("solo")] }),
        card("b", 8, {
          dashboard: [defect("plumb-drift", "blocker")],
          connect: [defect("plumb-drift")],
        }),
      ],
      2,
    );
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0]?.key, "plumb-drift");
    assert.strictEqual(found[0]?.surface, "dashboard");
    assert.strictEqual(found[0]?.severity, "blocker");
    assert.deepStrictEqual(found[0]?.reviewers, ["a", "b"]);
  });

  const fullResults = (): Array<SurfaceCheckResultType> => {
    const out: Array<SurfaceCheckResultType> = [];
    const cells = [
      ...rubric.surfaces.map((surface) => ({ surface: surface.id, state: "base" as StateIdType })),
      ...rubric.states.map((entry) => ({ surface: entry.surface, state: entry.id as StateIdType })),
    ];
    for (const cell of cells) {
      for (const viewport of rubric.viewports) {
        for (const theme of rubric.themes) {
          out.push({
            surface: cell.surface,
            state: cell.state,
            viewport: viewport.id,
            theme,
            check: "overflow",
            pass: true,
            detail: "ok",
          });
        }
      }
    }
    for (const flow of rubric.flows) {
      for (const viewport of flow.viewports) {
        for (const theme of flow.themes) {
          out.push({
            surface: flow.surface,
            state: "base",
            viewport,
            theme,
            check: flow.id,
            pass: true,
            detail: "ok",
          });
        }
      }
    }
    return out;
  };
  const cleanAudit = auditOf(fullResults());

  it.effect("rejects a partial filtered audit missing rubric cells", () =>
    Effect.gen(function* () {
      const partial = auditOf([result("overflow", true)]);
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 10), card("b", 10), card("c", 10)],
        audit: partial,
      });
      assert.isFalse(summary.stop.pass);
      assert.isTrue(summary.stop.reasons.some((reason) => reason.includes("missing")));
    }),
  );

  it.effect("passes at 10 with a clean audit and no agreed defect", () =>
    Effect.gen(function* () {
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 10), card("b", 10), card("c", 10)],
        audit: cleanAudit,
        prev: baseline,
        prevAudit: cleanAudit,
      });
      assert.isTrue(summary.stop.pass);
      assert.isTrue(summary.stop.reachedTarget);
      assert.deepStrictEqual(summary.stop.reasons, []);
      assert.include(renderScorecard(summary, rubric), "PASS");
    }),
  );

  it.effect("passes between the floor and the target, without reaching the target", () =>
    Effect.gen(function* () {
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 9.9), card("b", 9.9), card("c", 9.9)],
        audit: cleanAudit,
      });
      assert.isTrue(summary.stop.pass);
      assert.isFalse(summary.stop.reachedTarget);
    }),
  );

  it.effect("stops the pass under the floor", () =>
    Effect.gen(function* () {
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 9.4), card("b", 9.4), card("c", 9.4)],
        audit: cleanAudit,
      });
      assert.isFalse(summary.stop.pass);
      assert.isTrue(summary.stop.reasons.some((reason) => reason.includes("floor")));
    }),
  );

  it.effect("scores every viewport and renders the Viewports table", () =>
    Effect.gen(function* () {
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 5), card("b", 5), card("c", 10)],
      });
      assert.deepStrictEqual(Object.keys(summary.byViewport ?? {}), [...VIEWPORT_IDS]);
      assert.strictEqual(summary.byViewport?.["folded-portrait"]?.mean, 6.67);
      assert.strictEqual(summary.byViewport?.["folded-portrait"]?.median, 5);
      assert.strictEqual(summary.byViewport?.["desktop"]?.byDimension.D3.mean, 6.67);
      decodeSummary(summary);
      const text = renderScorecard(summary, rubric);
      assert.include(text, "## Viewports");
      for (const id of VIEWPORT_IDS) {
        assert.include(text, `| ${id} |`);
      }
    }),
  );

  it.effect("fails the exit predicate when one viewport is under 9.5, and names it", () =>
    Effect.gen(function* () {
      // Every surface and every other viewport scores 10. Only unfolded-portrait is weak.
      const weak = (reviewer: string) =>
        withViewportScores(card(reviewer, 10), "unfolded-portrait", {
          D1: 9.4,
          D2: 9.4,
          D3: 9.4,
          D4: 9.4,
          D5: 9.4,
          D6: 9.4,
        });
      const summary = yield* aggregate({
        rubric,
        scorecards: [weak("a"), weak("b"), weak("c")],
        audit: cleanAudit,
      });
      // The surface consensus is perfect, so only the viewport rule can stop the pass.
      assert.strictEqual(summary.overall.mean, 10);
      assert.isAtLeast(summary.byDimension?.D1.mean ?? 0, rubric.thresholds.dimensionFloor);
      assert.isFalse(summary.stop.pass);
      assert.isTrue(
        summary.stop.reasons.some(
          (reason) => reason.includes("unfolded-portrait") && reason.includes("viewport floor"),
        ),
      );
      assert.isFalse(summary.stop.reasons.some((reason) => reason.includes("desktop")));
      assert.include(renderScorecard(summary, rubric), "| unfolded-portrait | 9.4 |");
    }),
  );

  it.effect("fails on one weak viewport x dimension even when the viewport mean clears 9.5", () =>
    Effect.gen(function* () {
      // folded-landscape D4 is 9.0 and the other five are 10: the viewport mean is 9.83.
      const weak = (reviewer: string) =>
        withViewportScores(card(reviewer, 10), "folded-landscape", { D4: 9 });
      const summary = yield* aggregate({
        rubric,
        scorecards: [weak("a"), weak("b"), weak("c")],
        audit: cleanAudit,
      });
      assert.isAtLeast(summary.byViewport?.["folded-landscape"]?.mean ?? 0, 9.5);
      assert.isFalse(summary.stop.pass);
      assert.strictEqual(summary.stop.reasons.length, 1);
      const reason = summary.stop.reasons[0] ?? "";
      assert.include(reason, "folded-landscape");
      assert.include(reason, "D4 9");
    }),
  );

  it.effect("holds a viewport at exactly 9.5 and averages across reviewers", () =>
    Effect.gen(function* () {
      const at = (reviewer: string, score: number) =>
        withViewportScores(card(reviewer, 10), "mobile", {
          D1: score,
          D2: score,
          D3: score,
          D4: score,
          D5: score,
          D6: score,
        });
      // Mean of 9, 10 and 10 is 9.67: the viewport passes although one reviewer is under 9.5.
      const pass = yield* aggregate({
        rubric,
        scorecards: [at("a", 9), at("b", 10), at("c", 10)],
        audit: cleanAudit,
      });
      assert.isTrue(pass.stop.pass);
      // Mean of 9, 9.5 and 10 is exactly 9.5: still a pass at the floor.
      const edge = yield* aggregate({
        rubric,
        scorecards: [at("a", 9), at("b", 9.5), at("c", 10)],
        audit: cleanAudit,
      });
      assert.strictEqual(edge.byViewport?.["mobile"]?.mean, 9.5);
      assert.isTrue(edge.stop.pass);
      const under = yield* aggregate({
        rubric,
        scorecards: [at("a", 9), at("b", 9), at("c", 10)],
        audit: cleanAudit,
      });
      assert.isFalse(under.stop.pass);
    }),
  );

  it.effect("counts a lone viewport blocker and an agreed viewport defect", () =>
    Effect.gen(function* () {
      const lone = yield* aggregate({
        rubric,
        scorecards: [
          card("a", 10, {}, { "folded-portrait": [defect("topbar-wraps", "blocker")] }),
          card("b", 10),
          card("c", 10),
        ],
        audit: cleanAudit,
      });
      assert.isFalse(lone.stop.pass);
      assert.strictEqual(lone.blockerOrMajorDefects, 1);
      assert.deepStrictEqual(
        blockerOrMajorDefects([
          card("a", 10, {}, { "folded-portrait": [defect("topbar-wraps", "major")] }),
        ]),
        ["viewport:folded-portrait/topbar-wraps"],
      );
      const agreed = agreedDefects(
        [
          card("a", 10, {}, { "unfolded-landscape": [defect("kbd-spill", "minor")] }),
          card("b", 10, {}, { "unfolded-landscape": [defect("kbd-spill", "minor")] }),
          card("c", 10, {}, { mobile: [defect("kbd-spill", "minor")] }),
        ],
        2,
      );
      assert.strictEqual(agreed.length, 1);
      assert.strictEqual(agreed[0]?.viewport, "unfolded-landscape");
      assert.isUndefined(agreed[0]?.surface);
      assert.deepStrictEqual(agreed[0]?.reviewers, ["a", "b"]);
    }),
  );

  it.effect("still accepts a v2 scorecard against a v2 rubric with no viewports", () =>
    Effect.gen(function* () {
      const v2 = { ...rubric, version: "2.0.0" };
      const { viewports: _drop, ...bare } = card("a", 10);
      const cards = ["a", "b", "c"].map((reviewer) => ({
        ...bare,
        reviewer,
        rubricVersion: "2.0.0",
      }));
      const summary = yield* aggregate({ rubric: v2, scorecards: cards, audit: cleanAudit });
      assert.isUndefined(summary.byViewport);
      assert.notInclude(renderScorecard(summary, v2), "## Viewports");
    }),
  );

  it.effect("stops the pass on an agreed defect but not on a lone one", () =>
    Effect.gen(function* () {
      const agreed = yield* aggregate({
        rubric,
        scorecards: [
          card("a", 10, { dashboard: [defect("x", "minor")] }),
          card("b", 10, { dashboard: [defect("x", "minor")] }),
          card("c", 10),
        ],
        audit: cleanAudit,
      });
      assert.isFalse(agreed.stop.pass);
      assert.strictEqual(agreed.agreedDefects?.length, 1);
      const lone = yield* aggregate({
        rubric,
        scorecards: [
          card("a", 10, { dashboard: [defect("x", "minor")] }),
          card("b", 10),
          card("c", 10),
        ],
        audit: cleanAudit,
      });
      assert.isTrue(lone.stop.pass);
    }),
  );

  it.effect("stops the pass on a failed deterministic check, a regression or a missing audit", () =>
    Effect.gen(function* () {
      const cards = [card("a", 10), card("b", 10), card("c", 10)];
      const failing = auditOf([result("overflow", false), result("contrast", true)]);
      const failed = yield* aggregate({ rubric, scorecards: cards, audit: failing });
      assert.isFalse(failed.stop.pass);
      assert.strictEqual(failed.deterministic?.failed, 1);
      assert.strictEqual(failed.deterministic?.regressions, 0);
      // One passing key turns red in an otherwise complete audit: exactly one regression.
      const oneRed = auditOf(
        fullResults().map((entry, index) => (index === 0 ? { ...entry, pass: false } : entry)),
      );
      const regressed = yield* aggregate({
        rubric,
        scorecards: cards,
        audit: oneRed,
        prevAudit: cleanAudit,
      });
      assert.strictEqual(regressed.deterministic?.regressions, 1);
      assert.isTrue(regressed.stop.reasons.some((reason) => reason.includes("regressed")));
      const missing = yield* aggregate({ rubric, scorecards: cards });
      assert.isFalse(missing.stop.pass);
    }),
  );

  it.effect("fails when the dimension floor is missed even if the consensus clears its floor", () =>
    Effect.gen(function* () {
      // D1 averages 9.0 and the other five dimensions 10, so the overall mean is 9.83.
      const lowD1 = (reviewer: string) => {
        const base = card(reviewer, 10);
        return {
          ...base,
          surfaces: base.surfaces.map((entry) => ({
            ...entry,
            scores: { ...entry.scores, D1: 9 },
          })),
        };
      };
      const summary = yield* aggregate({
        rubric,
        scorecards: [lowD1("a"), lowD1("b"), lowD1("c")],
        audit: cleanAudit,
      });
      assert.isAtLeast(summary.overall.mean, rubric.thresholds.convergenceFloor);
      assert.isFalse(summary.stop.pass);
      assert.isTrue(
        summary.stop.reasons.some(
          (reason) => reason.includes("D1") && reason.includes("dimension floor"),
        ),
      );
      assert.strictEqual(summary.stop.reasons.length, 1);
    }),
  );

  it.effect("fails on a lone blocker or major defect and passes with a lone minor one", () =>
    Effect.gen(function* () {
      for (const severity of ["blocker", "major"] as const) {
        const summary = yield* aggregate({
          rubric,
          scorecards: [
            card("a", 10, { connect: [defect("lone", severity)] }),
            card("b", 10),
            card("c", 10),
          ],
          audit: cleanAudit,
        });
        assert.isFalse(summary.stop.pass, severity);
        assert.strictEqual(summary.agreedDefects?.length, 0);
        assert.strictEqual(summary.blockerOrMajorDefects, 1);
        assert.isTrue(summary.stop.reasons.some((reason) => reason.includes("blocker or major")));
      }
      const minor = yield* aggregate({
        rubric,
        scorecards: [
          card("a", 10, { connect: [defect("lone", "minor")] }),
          card("b", 10),
          card("c", 10),
        ],
        audit: cleanAudit,
      });
      assert.isTrue(minor.stop.pass);
      assert.strictEqual(minor.blockerOrMajorDefects, 0);
      assert.deepStrictEqual(
        blockerOrMajorDefects([card("a", 10, { connect: [defect("k"), defect("k", "blocker")] })]),
        ["connect/k"],
      );
    }),
  );

  it.effect("rejects the round when a scorecard has no viewedStates", () =>
    Effect.gen(function* () {
      const { viewedStates: _omit, ...bare } = card("c", 10);
      const error = yield* Effect.flip(
        aggregate({ rubric, scorecards: [card("a", 10), card("b", 10), bare], audit: cleanAudit }),
      );
      assert.isTrue(error.issues.some((issue) => issue.includes("no viewedStates")));
    }),
  );

  it.effect("fails when an audit key is missing: a state cell or a flow", () =>
    Effect.gen(function* () {
      const cards = [card("a", 10), card("b", 10), card("c", 10)];
      const noState = auditOf(
        fullResults().filter((entry) => entry.state !== "detail-share-modal-open"),
      );
      // One state on every viewport and theme.
      const stateCells = rubric.viewports.length * rubric.themes.length;
      assert.strictEqual(missingAuditCells(rubric, noState).length, stateCells);
      const state = yield* aggregate({ rubric, scorecards: cards, audit: noState });
      assert.isFalse(state.stop.pass);
      assert.strictEqual(state.deterministic?.missingCells, stateCells);
      assert.isTrue(
        state.stop.reasons.some((reason) => reason.includes("detail-share-modal-open")),
      );

      const noFlow = auditOf(
        fullResults().filter(
          (entry) => !(entry.check === "flow-share-page-nav" && entry.viewport === "mobile"),
        ),
      );
      assert.deepStrictEqual(missingAuditFlows(rubric, noFlow), [
        "flow-share-page-nav/mobile/dark",
      ]);
      const flow = yield* aggregate({ rubric, scorecards: cards, audit: noFlow });
      assert.isFalse(flow.stop.pass);
      assert.strictEqual(flow.deterministic?.missingFlows, 1);
      assert.isTrue(flow.stop.reasons.some((reason) => reason.includes("flow-share-page-nav")));

      // A v1 audit has only base cells and the four v1 flows: it cannot pass v2.
      const v1 = auditOf(
        fullResults().filter(
          (entry) =>
            entry.state === "base" &&
            ["flow-search", "flow-theme", "flow-share", "flow-delete", "overflow"].includes(
              entry.check,
            ),
        ),
      );
      assert.isFalse((yield* aggregate({ rubric, scorecards: cards, audit: v1 })).stop.pass);
      assert.isTrue((yield* aggregate({ rubric, scorecards: cards, audit: cleanAudit })).stop.pass);
    }),
  );

  it("counts a passing key that now fails or disappeared as a regression", () => {
    const before = auditOf(fullResults());
    assert.strictEqual(countRegressions(before, before), 0);
    assert.strictEqual(countRegressions(before, undefined), 0);
    const dropped = auditOf(
      fullResults().filter(
        (entry) => !(entry.state === "detail-audit-drawer-open" && entry.viewport === "mobile"),
      ),
    );
    // 2 themes of the overflow check on one state and viewport.
    assert.strictEqual(countRegressions(dropped, before), 2);
    const failing = auditOf(
      fullResults().map((entry) =>
        entry.check === "flow-draft-detail-chrome" && entry.viewport === "mobile"
          ? { ...entry, pass: false }
          : entry,
      ),
    );
    assert.strictEqual(countRegressions(failing, before), 1);
    // A key that is new, or that failed before, is not a regression.
    assert.strictEqual(countRegressions(before, dropped), 0);
    assert.strictEqual(countRegressions(failing, failing), 0);
  });

  it.effect("holds a disappearing key against the round through the exit predicate", () =>
    Effect.gen(function* () {
      const cards = [card("a", 10), card("b", 10), card("c", 10)];
      const dropped = auditOf(fullResults().filter((entry) => entry.check !== "flow-delete"));
      const summary = yield* aggregate({
        rubric,
        scorecards: cards,
        audit: dropped,
        prevAudit: cleanAudit,
      });
      assert.isFalse(summary.stop.pass);
      assert.isAbove(summary.deterministic?.regressions ?? 0, 0);
      assert.isTrue(summary.stop.reasons.some((reason) => reason.includes("went missing")));
    }),
  );

  it("keeps a v1 prev audit decodable and comparable", () => {
    const r4 = Effect.runSync(
      readJson(AuditReportJson, join(REPO_ROOT, "evals", "ui", "runs", "r4", "audit.json")),
    );
    assert.strictEqual(countRegressions(r4, r4), 0);
    assert.isAtLeast(countRegressions(auditOf([]), r4), 1);
  });

  it("summarizes an audit", () => {
    const summary = summarize([result("overflow", true), result("contrast", false)]);
    assert.deepStrictEqual(summary, {
      total: 2,
      passed: 1,
      failed: 1,
      passRate: 0.5,
      failedByCheck: { contrast: 1 },
    });
    assert.isTrue(
      Exit.isSuccess(
        Schema.decodeUnknownExit(DeterministicAuditReport)(auditOf([result("overflow", true)])),
      ),
    );
  });

  it("isolates an overlay failure to its own card: the base card stays passing", () => {
    const overlayFail: SurfaceCheckResultType = {
      ...result("overlay-in-viewport", false),
      state: "dashboard-palette-open",
    };
    const audit = auditOf([result("overflow", true), overlayFail]);
    const thumb = { surface: "dashboard", viewport: "desktop", theme: "dark" } as const;
    assert.strictEqual(failuresFor(audit.results, thumb).length, 0);
    assert.strictEqual(
      failuresFor(audit.results, { ...thumb, state: "dashboard-palette-open" }).length,
      1,
    );
    const html = renderContactSheet(audit, [
      { ...thumb, file: "base.png", dataUri: "data:image/jpeg;base64,AAAA" },
      {
        ...thumb,
        state: "dashboard-palette-open",
        file: "palette.png",
        dataUri: "data:image/jpeg;base64,BBBB",
      },
    ]);
    const cards = html.split("<figure").slice(1);
    const base = cards.find((card) => card.includes("AAAA")) ?? "";
    const overlay = cards.find((card) => card.includes("BBBB")) ?? "";
    assert.include(base, '<span class="good">pass</span>');
    assert.notInclude(base, "overlay-in-viewport");
    assert.include(overlay, '<span class="bad">1 failed</span>');
    assert.include(overlay, "overlay-in-viewport");
  });

  it("keeps a flow failure out of every card and lists it under Flows", () => {
    const flow: SurfaceCheckResultType = {
      ...result("flow-share-page-nav", false),
      surface: "draft-share",
    };
    const thumb = { surface: "draft-share", viewport: "desktop", theme: "dark" } as const;
    assert.strictEqual(failuresFor([flow], thumb).length, 0);
    const html = renderContactSheet(auditOf([flow]), [
      { ...thumb, file: "a.png", dataUri: "data:image/jpeg;base64,AAAA" },
    ]);
    assert.include(html, "flow-share-page-nav");
    assert.include(html, "Flows");
  });

  it("renders a contact sheet that links to nothing outside itself", () => {
    const html = renderContactSheet(auditOf([result("overflow", false)]), [
      {
        surface: "dashboard",
        viewport: "desktop",
        theme: "dark",
        file: "a.png",
        dataUri: "data:image/jpeg;base64,AAAA",
      },
    ]);
    assert.include(html, "data:image/jpeg;base64,AAAA");
    assert.include(html, "overflow");
    assert.isFalse(/(?:src|href)="https?:/.test(html));
  });
});

// --- The seeded server -------------------------------------------------------------------------

describe("seeded server", () => {
  it.live(
    "boots in-process and serves the six core surfaces",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* startSeeded;
          assert.strictEqual(server.ids.all.length, DRAFT_COUNT);
          assert.strictEqual(server.ids.favorites.length, 4);
          assert.strictEqual(server.ids.archived.length, 2);
          const owner = `${server.ownerCookie.name}=${server.ownerCookie.value}`;
          const paths: ReadonlyArray<readonly [string, string | undefined]> = [
            ["/dashboard", owner],
            ["/connect", owner],
            [`/dashboard/drafts/${server.ids.livingWithGit}`, owner],
            [`/dashboard/drafts/${server.ids.shared}/share`, owner],
            ["/auth/sign-in", undefined],
            ["/cli/auth", owner],
          ];
          const statuses = yield* Effect.forEach(paths, ([path, cookie]) =>
            Effect.tryPromise(() =>
              fetch(`${server.baseUrl}${path}`, {
                redirect: "manual",
                headers: cookie === undefined ? {} : { cookie },
              }).then((response) => `${response.status} ${path}`),
            ),
          );
          assert.deepStrictEqual(
            statuses,
            paths.map(([path]) => `200 ${path}`),
          );
        }),
      ),
    30_000,
  );
});
