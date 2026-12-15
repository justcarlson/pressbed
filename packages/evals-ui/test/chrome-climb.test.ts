import { assert, describe, it } from "@effect/vitest";
import type { ChromeFacts } from "../src/chrome-climb/probe.ts";
import {
  DEV_VIEWPORTS,
  HARD_Y_PX,
  hardDefectsOf,
  overlapsOf,
  parseOptions,
  scoreC1,
  scoreC3,
  scoreC4,
  scoreC5,
  summarize,
} from "../src/chrome-climb/score.ts";
import type { CellInput, Viewport } from "../src/chrome-climb/score.ts";

const PHONE: Viewport = { id: "390x844", width: 390, height: 844, touch: true };
const DESKTOP: Viewport = { id: "1280x800", width: 1280, height: 800, touch: false };

const facts = (overrides: Partial<ChromeFacts> = {}): ChromeFacts => ({
  vw: 390,
  vh: 844,
  items: [{ top: 150, bottom: 200, left: 16, width: 358, height: 50, tile: false }],
  chromeBottom: 140,
  controlRows: 3,
  orphanRows: 0,
  tabs: {
    count: 8,
    scrolls: false,
    scrollable: true,
    fade: false,
    reachable: true,
    activeVisible: true,
  },
  duplicates: { searchInputs: 1, repeatedTexts: [], filterUis: 1, sortUis: 1 },
  controls: {
    search: true,
    filter: true,
    display: true,
    layout: true,
    favorites: true,
    nav: true,
    theme: true,
    upload: true,
  },
  minChromeFont: 12,
  minItemFont: 14,
  media: [],
  bandGap: 10,
  processingChip: false,
  ...overrides,
});

const cell = (overrides: Partial<CellInput> = {}): CellInput => ({
  key: "390x844/dashboard/light",
  viewport: PHONE,
  facts: facts(),
  scored: true,
  checks: [],
  overlaps: [],
  required: ["search", "filter", "display", "layout", "favorites", "nav", "theme", "upload"],
  ...overrides,
});

const report = (cells: ReadonlyArray<CellInput>, extraDefects: ReadonlyArray<string> = []) =>
  summarize({ cells, flows: [], extraDefects, notes: [] });

describe("chrome-climb options", () => {
  it("uses the ten dev viewports, both surfaces and both themes by default", () => {
    const options = parseOptions(["--json"]);
    assert.isTrue(typeof options !== "string");
    if (typeof options !== "string") {
      assert.strictEqual(options.viewports.length, 10);
      assert.deepStrictEqual(options.surfaces, ["dashboard", "library"]);
      assert.deepStrictEqual(options.themes, ["light", "dark"]);
      assert.strictEqual(options.candidateDir, undefined);
    }
    assert.deepStrictEqual(
      DEV_VIEWPORTS.map((viewport) => viewport.id),
      [
        "360x780",
        "382x580",
        "390x844",
        "594x368",
        "669x867",
        "768x1024",
        "951x585",
        "1280x800",
        "1440x900",
        "430x932",
      ],
    );
  });

  it("reads the flags", () => {
    const options = parseOptions([
      "--viewports",
      "390x844,1280x800",
      "--surfaces",
      "library",
      "--theme",
      "dark",
      "--scenarios",
      "empty,reader",
      "--candidate-dir",
      "/tmp/x",
    ]);
    assert.isTrue(typeof options !== "string");
    if (typeof options !== "string") {
      assert.deepStrictEqual(
        options.viewports.map((viewport) => [viewport.id, viewport.touch]),
        [
          ["390x844", true],
          ["1280x800", false],
        ],
      );
      assert.deepStrictEqual(options.surfaces, ["library"]);
      assert.deepStrictEqual(options.themes, ["dark"]);
      assert.deepStrictEqual(options.scenarios, ["empty", "reader"]);
      assert.strictEqual(options.candidateDir, "/tmp/x");
    }
  });

  it("answers a bad flag with a usage message", () => {
    assert.isTrue(typeof parseOptions(["--viewports", "wide"]) === "string");
    assert.isTrue(typeof parseOptions(["--surfaces", "feed"]) === "string");
    assert.isTrue(typeof parseOptions(["--theme", "sepia"]) === "string");
    assert.isTrue(typeof parseOptions(["--scenarios", "chaos"]) === "string");
  });
});

describe("chrome-climb scoring", () => {
  it("scores a lower first item higher", () => {
    const low = scoreC1(
      facts({ items: [{ top: 150, bottom: 200, left: 0, width: 300, height: 50, tile: false }] }),
    );
    const high = scoreC1(
      facts({ items: [{ top: 450, bottom: 500, left: 0, width: 300, height: 50, tile: false }] }),
    );
    assert.isTrue(low > high);
    assert.isTrue(low <= 1 && high >= 0);
  });

  it("charges each extra control row and each orphan row", () => {
    assert.strictEqual(scoreC3(facts({ controlRows: 3, orphanRows: 0 })), 1);
    assert.isTrue(scoreC3(facts({ controlRows: 5, orphanRows: 0 })) < 1);
    assert.isTrue(scoreC3(facts({ controlRows: 3, orphanRows: 2 })) < 1);
    assert.strictEqual(scoreC3(facts({ controlRows: 12, orphanRows: 6 })), 0);
  });

  it("scores clipped tabs 0 and a scroll strip with a fade 1", () => {
    const tabs = {
      count: 9,
      scrolls: true,
      scrollable: true,
      fade: true,
      reachable: true,
      activeVisible: true,
    };
    assert.strictEqual(scoreC4(facts({ tabs })), 1);
    assert.strictEqual(scoreC4(facts({ tabs: { ...tabs, fade: false } })), 0.5);
    assert.strictEqual(scoreC4(facts({ tabs: { ...tabs, reachable: false } })), 0);
    const none = { ...tabs, count: 0, scrolls: false };
    assert.strictEqual(scoreC4(facts({ tabs: none })), 0);
    assert.strictEqual(scoreC4(facts({ tabs: none, items: [] })), 1);
  });

  it("charges duplicate chrome", () => {
    assert.strictEqual(scoreC5(facts()), 1);
    assert.strictEqual(
      scoreC5(
        facts({
          duplicates: { searchInputs: 2, repeatedTexts: ["drafts"], filterUis: 2, sortUis: 2 },
        }),
      ),
      0,
    );
  });

  it("sums the parts into a score from 0 to 100", () => {
    const result = report([cell()]);
    assert.deepStrictEqual(result.hard_defects, []);
    assert.isTrue(result.chrome_score > 0 && result.chrome_score <= 100);
    assert.strictEqual(result.mean_first_content_y_px, 150);
    assert.strictEqual(result.tests_pass, 1);
  });
});

describe("chrome-climb hard defects", () => {
  it("accepts a clean cell", () => {
    assert.deepStrictEqual(hardDefectsOf(cell()), []);
  });

  it("flags shrunk type", () => {
    assert.isTrue(
      hardDefectsOf(cell({ facts: facts({ minItemFont: 11 }) })).some((text) =>
        text.includes("shrunk-type"),
      ),
    );
    assert.isTrue(
      hardDefectsOf(cell({ facts: facts({ minChromeFont: 9 }) })).some((text) =>
        text.includes("shrunk-type"),
      ),
    );
  });

  it("flags squashed rows by the touch and compact floors", () => {
    const row = (height: number) => ({
      top: 150,
      bottom: 150 + height,
      left: 0,
      width: 300,
      height,
      tile: false,
    });
    assert.isTrue(
      hardDefectsOf(cell({ facts: facts({ items: [row(43)] }) })).some((text) =>
        text.includes("squashed-row"),
      ),
    );
    assert.deepStrictEqual(hardDefectsOf(cell({ facts: facts({ items: [row(44)] }) })), []);
    const desktop = cell({ viewport: DESKTOP, facts: facts({ vw: 1280, items: [row(40)] }) });
    assert.deepStrictEqual(hardDefectsOf(desktop), []);
    assert.isTrue(
      hardDefectsOf({ ...desktop, facts: facts({ vw: 1280, items: [row(36)] }) }).some((text) =>
        text.includes("squashed-row"),
      ),
    );
  });

  it("flags a card that is not 16:9 or is too narrow", () => {
    const tile = { top: 150, bottom: 400, left: 0, width: 200, height: 250, tile: true };
    const wide = hardDefectsOf(
      cell({
        viewport: DESKTOP,
        facts: facts({ vw: 1280, items: [tile], media: [{ width: 200, height: 112 }] }),
      }),
    );
    assert.isTrue(wide.some((text) => text.includes("card-width")));
    const squashed = hardDefectsOf(
      cell({ facts: facts({ media: [{ width: 300, height: 300 }] }) }),
    );
    assert.isTrue(squashed.some((text) => text.includes("card-aspect")));
    const fine = hardDefectsOf(cell({ facts: facts({ media: [{ width: 320, height: 180 }] }) }));
    assert.deepStrictEqual(fine, []);
  });

  it("flags a missing control, clipped tabs and touch overlaps", () => {
    const missing = hardDefectsOf(
      cell({ facts: facts({ controls: { ...facts().controls, upload: false } }) }),
    );
    assert.isTrue(missing.some((text) => text.includes("missing-control: upload")));
    const clipped = hardDefectsOf(
      cell({
        facts: facts({
          tabs: {
            count: 9,
            scrolls: true,
            scrollable: false,
            fade: false,
            reachable: false,
            activeVisible: false,
          },
        }),
      }),
    );
    assert.isTrue(clipped.some((text) => text.includes("unreachable-tabs")));
    assert.isTrue(
      hardDefectsOf(cell({ overlaps: ["a x b"] })).some((text) => text.includes("touch-overlap")),
    );
    assert.deepStrictEqual(hardDefectsOf(cell({ viewport: DESKTOP, overlaps: ["a x b"] })), []);
  });

  it("flags a failed hard check but not a soft one", () => {
    const failed = (check: string) => ({ check, outcome: { pass: false, detail: "x" } });
    assert.isTrue(
      hardDefectsOf(cell({ checks: [failed("overflow")] })).some((text) =>
        text.includes("overflow"),
      ),
    );
    assert.deepStrictEqual(hardDefectsOf(cell({ checks: [failed("tabular-nums")] })), []);
  });

  it("checks an overlay cell without facts", () => {
    const failed = { check: "overlay-in-viewport", outcome: { pass: false, detail: "cut" } };
    const result = report([cell({ facts: null, scored: false, checks: [failed] })]);
    assert.strictEqual(result.hard_defects.length, 1);
  });

  it("zeroes the score and sets the Y to 10000 on any defect", () => {
    const clean = report([cell()]);
    assert.isTrue(clean.chrome_score > 0);
    const bad = report([cell()], ["webkit-overflow: 430px wide page overflows by 68px"]);
    assert.strictEqual(bad.chrome_score, 0);
    assert.strictEqual(bad.mean_first_content_y_px, HARD_Y_PX);
    assert.strictEqual(bad.raw.chrome_score, clean.chrome_score);
    assert.deepStrictEqual(bad.hard_defects, [
      "webkit-overflow: 430px wide page overflows by 68px",
    ]);
  });

  it("fails the tests when a flow fails", () => {
    const result = summarize({
      cells: [cell()],
      flows: [
        { viewport: "390x844", flow: "search", pass: true, detail: "" },
        { viewport: "390x844", flow: "filter", pass: false, detail: "no" },
      ],
      extraDefects: [],
      notes: [],
    });
    assert.strictEqual(result.tests_pass, 0);
    assert.strictEqual(result.per_viewport["390x844"]?.tests_pass, 0);
  });
});

describe("chrome-climb overlaps", () => {
  const box = (label: string, left: number, top: number, right: number, bottom: number) => ({
    label,
    left,
    top,
    right,
    bottom,
  });

  it("reports targets whose hit boxes cross", () => {
    assert.deepStrictEqual(
      overlapsOf([box("star", 33, 361, 77, 405), box("title", 61, 361, 365, 405)]),
      ["star x title"],
    );
  });

  it("ignores targets that touch, are apart, or sit inside a label", () => {
    assert.deepStrictEqual(overlapsOf([box("a", 0, 0, 44, 44), box("b", 44, 0, 88, 44)]), []);
    assert.deepStrictEqual(overlapsOf([box("a", 0, 0, 44, 44), box("b", 100, 0, 144, 44)]), []);
    assert.deepStrictEqual(overlapsOf([box("label", 0, 0, 200, 44), box("box", 4, 8, 28, 32)]), []);
  });
});
