import { assert, describe, it } from "@effect/vitest";
import {
  TRANSPARENT,
  commandTriggerPaddingBug,
  compositeOver,
  deltaE,
  disabledInverted,
  hardDefects,
  hoverVisible,
  iconButtonPaddingBug,
  ringClipped,
  ringOf,
  rgb,
  scanStatic,
  scoreButtonEval,
  targetTooSmall,
  transitionBandOk,
} from "../src/buttons/score.ts";
import type { ButtonRecord, CellMeasurement, Rgba, StateSnap } from "../src/buttons/score.ts";

const ZINC_100 = rgb(244, 244, 245);
const ZINC_200 = rgb(228, 228, 231);
const WHITE = rgb(255, 255, 255);
const INK = rgb(24, 24, 27);

const snap = (overrides: Partial<StateSnap> = {}): StateSnap => ({
  bg: TRANSPARENT,
  color: INK,
  borderColor: TRANSPARENT,
  borderWidth: 0,
  opacity: 1,
  boxShadow: "none",
  transform: "none",
  translate: "none",
  scale: "none",
  outlineStyle: "none",
  outlineWidth: 0,
  outlineOffset: 0,
  outlineColor: TRANSPARENT,
  backdrop: [WHITE],
  focusVisible: false,
  ...overrides,
});

const record = (overrides: Partial<ButtonRecord> = {}): ButtonRecord => ({
  surface: "dashboard",
  overlay: undefined,
  family: "button",
  variant: "primary",
  size: "md",
  tag: "button",
  label: "pb-button Save",
  rect: { x: 100, y: 100, w: 96, h: 40 },
  hit: { w: 96, h: 40 },
  disabled: false,
  loading: false,
  pressed: undefined,
  popup: false,
  inRow: false,
  touchAction: "manipulation",
  userSelect: "none",
  cursor: "pointer",
  padding: { l: 16, r: 16, t: 0, b: 0 },
  fontSize: 14,
  fontWeight: 600,
  lineHeight: "20px",
  borderRadius: "8px",
  hasChrome: true,
  hasIcon: false,
  hasLabel: true,
  iconDelta: undefined,
  gap: undefined,
  contained: true,
  hasBusyIndicator: false,
  transitionMs: 120,
  reduceTransitionMs: 0,
  forcedBorderVisible: true,
  rest: snap({ bg: INK, color: WHITE }),
  probe: undefined,
  ...overrides,
});

const cell = (
  buttons: ReadonlyArray<ButtonRecord>,
  hasTouch: boolean,
  canvas: Rgba = WHITE,
): CellMeasurement => ({
  viewport: { id: hasTouch ? "mobile" : "desktop", width: hasTouch ? 390 : 1280, hasTouch },
  theme: "light",
  canvas,
  buttons,
  overflow: [],
  inventory: { dashboard: buttons.length },
  live: [],
  errors: [],
});

describe("composited Oklab ΔE", () => {
  it("is 0 for equal colors and grows with the difference", () => {
    assert.strictEqual(deltaE(ZINC_100, ZINC_100), 0);
    assert.isAbove(deltaE(ZINC_100, ZINC_200), 0.02);
  });

  it("composites a translucent color over its backdrop", () => {
    const over = compositeOver(rgb(0, 0, 0, 0.5), WHITE);
    assert.closeTo(over.r, 127.5, 0.01);
    assert.strictEqual(over.a, 1);
  });

  it("catches a light-mode ghost button that hovers to its row's hover color", () => {
    const row = snap({ backdrop: [ZINC_100, WHITE] });
    const ghostRest = snap({ bg: TRANSPARENT, backdrop: row.backdrop });
    const ghostHover = snap({ bg: ZINC_100, backdrop: row.backdrop });
    assert.strictEqual(hoverVisible(ghostRest, ghostHover, WHITE), false);
  });

  it("accepts a ghost hover that differs from its row", () => {
    const backdrop = [ZINC_100, WHITE];
    const rest = snap({ backdrop });
    const hover = snap({ bg: ZINC_200, backdrop });
    assert.strictEqual(hoverVisible(rest, hover, WHITE), true);
  });
});

describe("focus ring", () => {
  const outline = snap({
    focusVisible: true,
    outlineStyle: "solid",
    outlineWidth: 2,
    outlineOffset: 2,
    outlineColor: rgb(37, 99, 235),
  });

  it("reads the extent of an outline ring", () => {
    const ring = ringOf(outline);
    assert.strictEqual(ring.kind, "outline");
    assert.strictEqual(ring.extent, 4);
  });

  it("reads a spread box-shadow ring", () => {
    const ring = ringOf(snap({ boxShadow: "rgb(37, 99, 235) 0px 0px 0px 3px" }));
    assert.strictEqual(ring.kind, "shadow");
    assert.strictEqual(ring.thickness, 3);
  });

  it("flags a ring that an overflow-hidden ancestor cuts off", () => {
    const rect = { x: 0, y: 10, w: 80, h: 32 };
    const clip = { x: 0, y: 0, w: 200, h: 200 };
    assert.strictEqual(ringClipped(rect, 4, [clip]), true);
  });

  it("accepts a ring that fits inside its clip", () => {
    const rect = { x: 10, y: 10, w: 80, h: 32 };
    const clip = { x: 0, y: 0, w: 200, h: 200 };
    assert.strictEqual(ringClipped(rect, 4, [clip]), false);
    assert.strictEqual(ringClipped(rect, 4, []), false);
  });

  it("reports a clipped ring as a hard defect", () => {
    const clipped = record({
      rect: { x: 0, y: 10, w: 80, h: 40 },
      probe: {
        hover: undefined,
        active: undefined,
        focus: outline,
        clips: [{ x: 0, y: 0, w: 200, h: 200 }],
        pressedFlip: undefined,
        pressedShift: undefined,
        popupOpen: undefined,
        forcedFocusOutline: 2,
      },
    });
    const kinds = hardDefects(cell([clipped], false)).map((defect) => defect.kind);
    assert.deepStrictEqual(kinds, ["clipped-focus-ring"]);
  });
});

describe("disabled buttons", () => {
  it("catches a disabled ghost button that is more prominent than an enabled one", () => {
    const enabled = snap();
    const disabled = snap({ bg: ZINC_200, borderWidth: 1, borderColor: rgb(161, 161, 170) });
    assert.strictEqual(disabledInverted(enabled, disabled, WHITE), true);
  });

  it("accepts a disabled button that is quieter than its twin", () => {
    const enabled = snap({ bg: INK, color: WHITE });
    const disabled = snap({ bg: INK, color: WHITE, opacity: 0.4 });
    assert.strictEqual(disabledInverted(enabled, disabled, WHITE), false);
  });
});

describe("transition band", () => {
  it("rejects 0 ms and 1 ms under no-preference", () => {
    assert.strictEqual(transitionBandOk(0, false), false);
    assert.strictEqual(transitionBandOk(1, false), false);
  });

  it("accepts 120 ms under no-preference and rejects 400 ms", () => {
    assert.strictEqual(transitionBandOk(120, false), true);
    assert.strictEqual(transitionBandOk(400, false), false);
  });

  it("requires exactly 0 ms under reduced motion", () => {
    assert.strictEqual(transitionBandOk(0, true), true);
    assert.strictEqual(transitionBandOk(1, true), false);
    assert.strictEqual(transitionBandOk(120, true), false);
  });
});

describe("specificity padding bugs", () => {
  it("catches padding on an icon button", () => {
    assert.strictEqual(iconButtonPaddingBug({ l: 12, r: 12, t: 0, b: 0 }), true);
    assert.strictEqual(iconButtonPaddingBug({ l: 0, r: 0, t: 0, b: 0 }), false);
  });

  it("catches a command trigger that lost its 12px padding", () => {
    assert.strictEqual(commandTriggerPaddingBug({ l: 0, r: 0, t: 0, b: 0 }), true);
    assert.strictEqual(commandTriggerPaddingBug({ l: 12, r: 12, t: 0, b: 0 }), false);
  });

  it("scores an icon button with padding as a defect in S5", () => {
    const icon = record({
      family: "icon",
      label: "pb-icon-button Search",
      padding: { l: 10, r: 10, t: 0, b: 0 },
    });
    const clean = record({
      family: "icon",
      label: "pb-icon-button Search",
      padding: { l: 0, r: 0, t: 0, b: 0 },
    });
    const bad = scoreButtonEval([cell([icon], false)], { violations: 0, details: [] });
    const good = scoreButtonEval([cell([clean], false)], { violations: 0, details: [] });
    assert.isBelow(bad.S5, good.S5);
  });
});

describe("touch targets", () => {
  const small = record({ hit: { w: 36, h: 30 }, rect: { x: 0, y: 0, w: 36, h: 30 } });

  it("counts a small target as a hard defect on a touch device", () => {
    const kinds = hardDefects(cell([small], true)).map((defect) => defect.kind);
    assert.deepStrictEqual(kinds, ["touch-target"]);
  });

  it("is not applicable on a device without touch", () => {
    const kinds = hardDefects(cell([small], false)).map((defect) => defect.kind);
    assert.deepStrictEqual(kinds, []);
  });

  it("uses 44 px on touch and 24 px otherwise", () => {
    assert.strictEqual(targetTooSmall({ w: 40, h: 40 }, true), true);
    assert.strictEqual(targetTooSmall({ w: 44, h: 44 }, true), false);
    assert.strictEqual(targetTooSmall({ w: 40, h: 40 }, false), false);
    assert.strictEqual(targetTooSmall({ w: 20, h: 40 }, false), true);
  });
});

describe("score", () => {
  it("stays within 0 to 100 and charges hard defects", () => {
    const fine = scoreButtonEval([cell([record()], false)], { violations: 0, details: [] });
    const broken = scoreButtonEval([cell([record({ hit: { w: 20, h: 20 } })], true)], {
      violations: 0,
      details: [],
    });
    assert.isAtMost(fine.button_craft_score, 100);
    assert.isAtLeast(broken.button_craft_score, 0);
    assert.strictEqual(fine.button_defect_count, 0);
    assert.strictEqual(broken.button_defect_count, 1);
  });

  it("keeps static guard violations out of the score", () => {
    const first = scoreButtonEval([cell([record()], false)], { violations: 0, details: [] });
    const second = scoreButtonEval([cell([record()], false)], { violations: 9, details: [] });
    assert.strictEqual(first.button_craft_score, second.button_craft_score);
    assert.strictEqual(second.static_guard_violations, 9);
  });
});

describe("static scan", () => {
  it("counts a color literal in a button rule and exempts a custom property", () => {
    const scan = scanStatic({
      "a.ts": ".pb-button { color: #fff; --pb-x: #000; background: var(--primary); }",
    });
    assert.strictEqual(scan.violations, 1);
  });

  it("counts a raw pb-button element outside the Button component", () => {
    const raw = 'h.button.class("pb-button").children("Go")';
    assert.strictEqual(scanStatic({ "ui/static.ts": raw }).violations, 1);
    assert.strictEqual(scanStatic({ "design-system/components/button.ts": raw }).violations, 0);
  });
});
