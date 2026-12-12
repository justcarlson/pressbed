import { assert, describe, it } from "@effect/vitest";
import {
  DIMENSION_IDS,
  HARD_DEFECT_CAP,
  HARD_DEFECT_PENALTY,
  WEIGHTS,
  parseRules,
  scanStatic,
  scoreDynamicUi,
} from "../src/dynamic-ui/score.ts";
import type { DynamicMeasurement, StaticScan } from "../src/dynamic-ui/score.ts";

const CELL = "mobile/dark";

const cleanStatic: StaticScan = {
  ungatedHoverCount: 0,
  bareHoverOnlyCount: 0,
  gatedHoverCount: 5,
  ungatedFocusWithinCount: 0,
  dvhCount: 0,
  standaloneSafeTop: true,
  homeFocusVisible: true,
  fixedPositionerOverrideCount: 0,
  details: [],
};

const good = (): DynamicMeasurement => ({
  static: cleanStatic,
  tabs: [
    {
      cell: CELL,
      surface: "dashboard",
      present: true,
      transparent: true,
      underlinePx: 2,
      underlineMatchesForeground: true,
      activeTranslate: false,
    },
  ],
  chips: [
    {
      cell: CELL,
      surface: "draft-detail-tags6",
      chipCount: 6,
      maxChipHeight: 26,
      maxChipRadius: 8,
      removeCount: 6,
      removeSvgCount: 6,
      minRemoveWidth: 44,
      minRemoveHeight: 44,
      removeNeed: 44,
      removeOverlaps: 0,
      maxFilterChipHeight: 26,
      badgeTones: 3,
      badgeDistinct: 3,
    },
  ],
  pickers: [
    {
      cell: CELL,
      surface: "draft-share",
      comboOpened: true,
      comboLeftDelta: 0,
      comboWidthDelta: 0,
      comboStayedOpen: true,
      optionStacked: true,
      optionPadding: 6,
      selects: [{ opened: true, widthDelta: 0, leftDelta: 0, clamped: false, popupWidth: 300 }],
      twoColumn: false,
    },
  ],
  overlays: [
    {
      cell: CELL,
      surface: "dashboard",
      kind: "row-menu",
      opened: true,
      fixedOverride: false,
      intersectsHeader: false,
      inViewport: true,
      scrollY: 120,
      closedAfterScroll: true,
    },
  ],
  touch: [
    {
      cell: CELL,
      menuClosedByTap: true,
      menuStuckFill: false,
      rowStuckFill: false,
      favStuckFill: null,
      escapeRestoresDialog: true,
      escapeRestoresDrawer: true,
    },
  ],
  safe: [
    {
      cell: CELL,
      surface: "dashboard",
      headerDriftPx: 0,
      barDriftPx: 0,
      standalonePaddingTop: 40,
      cls: 0,
      stickyDriftPx: 0,
      frameP95Ms: 17,
    },
  ],
  controls: [
    {
      cell: CELL,
      checkboxPresent: true,
      checkboxAppearanceNone: true,
      overscroll: { dialog: true, drawer: true, menu: true },
      barInViewport: true,
    },
  ],
  overflow: [{ cell: CELL, surface: "dashboard", overflowPx: 0 }],
  contrast: [{ cell: CELL, surface: "dashboard", total: 40, failing: 0, worst: "" }],
  errors: [],
  runtimeMs: 1000,
  cells: 14,
});

describe("scoreDynamicUi", () => {
  it("weights add up to 100", () => {
    assert.strictEqual(
      DIMENSION_IDS.reduce((sum, id) => sum + WEIGHTS[id], 0),
      100,
    );
  });

  it("gives a clean measurement the full score and no hard defect", () => {
    const report = scoreDynamicUi(good());
    assert.strictEqual(report.dynamic_craft_score, 100);
    assert.strictEqual(report.hard_defect_count, 0);
    assert.isTrue(report.tests_pass);
  });

  it("fails tests_pass when a probe threw or nothing was sampled", () => {
    assert.isFalse(scoreDynamicUi({ ...good(), errors: ["boom"] }).tests_pass);
    const empty: DynamicMeasurement = {
      ...good(),
      tabs: [],
      chips: [],
      pickers: [],
      overlays: [],
      touch: [],
      safe: [],
      controls: [],
      overflow: [],
      contrast: [],
    };
    assert.isFalse(scoreDynamicUi(empty).tests_pass);
    assert.isBelow(scoreDynamicUi(empty).dynamic_craft_score, 100);
  });

  it("fires HD-1 for a filled active tab and costs score", () => {
    const m = good();
    const report = scoreDynamicUi({
      ...m,
      tabs: [
        { ...m.tabs[0]!, transparent: false, underlinePx: 0, underlineMatchesForeground: false },
      ],
    });
    assert.deepStrictEqual(
      report.hard_defects.map((d) => d.id),
      ["HD-1"],
    );
    assert.isBelow(report.dynamic_craft_score, 100 - HARD_DEFECT_PENALTY);
    assert.isBelow(report.dimensions.D1.score, WEIGHTS.D1);
  });

  it("fires HD-2 and HD-3 for a balloon chip with a text remover", () => {
    const m = good();
    const report = scoreDynamicUi({
      ...m,
      chips: [{ ...m.chips[0]!, maxChipHeight: 44, maxChipRadius: 999, removeSvgCount: 0 }],
    });
    const ids = report.hard_defects.map((d) => d.id);
    assert.include(ids, "HD-2");
    assert.include(ids, "HD-3");
  });

  it("fires HD-4 and HD-5 for a fixed card that stays open after scroll", () => {
    const m = good();
    const report = scoreDynamicUi({
      ...m,
      overlays: [{ ...m.overlays[0]!, fixedOverride: true, closedAfterScroll: false }],
    });
    const ids = report.hard_defects.map((d) => d.id);
    assert.include(ids, "HD-4");
    assert.include(ids, "HD-5");
  });

  it("fires HD-6 for a stuck touch fill", () => {
    const m = good();
    const report = scoreDynamicUi({ ...m, touch: [{ ...m.touch[0]!, rowStuckFill: true }] });
    assert.include(
      report.hard_defects.map((d) => d.id),
      "HD-6",
    );
  });

  it("fires HD-6 for ungated hover in source", () => {
    const report = scoreDynamicUi({ ...good(), static: { ...cleanStatic, ungatedHoverCount: 3 } });
    assert.include(
      report.hard_defects.map((d) => d.id),
      "HD-6",
    );
  });

  it("fires HD-7 for header drift and a missing standalone pad", () => {
    const m = good();
    const report = scoreDynamicUi({
      ...m,
      safe: [{ ...m.safe[0]!, headerDriftPx: 33, standalonePaddingTop: 0 }],
    });
    assert.include(
      report.hard_defects.map((d) => d.id),
      "HD-7",
    );
  });

  it("fires HD-8 for a misaligned combobox popup", () => {
    const m = good();
    const report = scoreDynamicUi({
      ...m,
      pickers: [{ ...m.pickers[0]!, comboLeftDelta: 118, optionStacked: false }],
    });
    assert.include(
      report.hard_defects.map((d) => d.id),
      "HD-8",
    );
  });

  it("fires HD-9 for horizontal overflow", () => {
    const report = scoreDynamicUi({
      ...good(),
      overflow: [{ cell: CELL, surface: "dashboard", overflowPx: 12 }],
    });
    assert.include(
      report.hard_defects.map((d) => d.id),
      "HD-9",
    );
  });

  it("fires HD-10 for a raw checkbox", () => {
    const m = good();
    const report = scoreDynamicUi({
      ...m,
      controls: [{ ...m.controls[0]!, checkboxAppearanceNone: false }],
    });
    assert.include(
      report.hard_defects.map((d) => d.id),
      "HD-10",
    );
  });

  it("caps the penalty and never goes below zero", () => {
    const m = good();
    const worst: DynamicMeasurement = {
      ...m,
      static: {
        ...cleanStatic,
        ungatedHoverCount: 9,
        dvhCount: 3,
        standaloneSafeTop: false,
        fixedPositionerOverrideCount: 3,
      },
      tabs: [
        {
          ...m.tabs[0]!,
          transparent: false,
          underlinePx: 0,
          underlineMatchesForeground: false,
          activeTranslate: true,
        },
      ],
      chips: [
        {
          ...m.chips[0]!,
          maxChipHeight: 44,
          maxChipRadius: 999,
          removeSvgCount: 0,
          removeOverlaps: 2,
        },
      ],
      pickers: [{ ...m.pickers[0]!, comboLeftDelta: 118, optionStacked: false }],
      overlays: [{ ...m.overlays[0]!, fixedOverride: true, closedAfterScroll: false }],
      touch: [{ ...m.touch[0]!, rowStuckFill: true }],
      safe: [{ ...m.safe[0]!, headerDriftPx: 33, standalonePaddingTop: 0 }],
      controls: [{ ...m.controls[0]!, checkboxAppearanceNone: false }],
      overflow: [{ cell: CELL, surface: "dashboard", overflowPx: 12 }],
    };
    const report = scoreDynamicUi(worst);
    assert.strictEqual(report.hard_defect_count, 10);
    assert.isAtMost(report.summary.penalty, HARD_DEFECT_CAP);
    assert.isAtLeast(report.dynamic_craft_score, 0);
  });
});

describe("scanStatic", () => {
  const files = (css: string): Readonly<Record<string, string>> => ({
    "packages/server/src/ui/css.ts": css,
  });

  it("counts a bare hover rule and ignores a fully gated one", () => {
    const scan = scanStatic(
      files(`
        .pb-view-tab:hover { background: red; }
        @media (hover: hover) { .pb-a:hover { background: red; } }
        @media (hover: hover) and (pointer: fine) { .pb-b:hover { background: red; } }
      `),
    );
    assert.strictEqual(scan.ungatedHoverCount, 2);
    assert.strictEqual(scan.bareHoverOnlyCount, 1);
    assert.strictEqual(scan.gatedHoverCount, 1);
  });

  it("counts ungated row and fav-card focus-within, not :has(:focus-visible)", () => {
    const scan = scanStatic(
      files(`
        .pb-row:focus-within { background: red; }
        .pb-fav-card:focus-within { background: red; }
        .pb-row:has(:focus-visible) { background: red; }
      `),
    );
    assert.strictEqual(scan.ungatedFocusWithinCount, 2);
  });

  it("counts bare 100dvh on the shell and finds a standalone --safe-top", () => {
    const scan = scanStatic(
      files(`
        .pb-shell { min-height: 100dvh; }
        @media (display-mode: standalone) { :root { --safe-top: env(safe-area-inset-top, 0px); } }
      `),
    );
    assert.strictEqual(scan.dvhCount, 1);
    assert.isTrue(scan.standaloneSafeTop);
  });

  it("parses nested at-rules with their headers", () => {
    const rules = parseRules("@media (hover: hover) { .a:hover { color: red; } }");
    assert.strictEqual(rules.length, 1);
    assert.deepStrictEqual(rules[0]!.at, ["@media (hover: hover)"]);
  });
});
