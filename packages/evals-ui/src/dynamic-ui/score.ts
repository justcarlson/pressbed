/**
 * The scoring half of the dynamic-UI evaluator. `scoreDynamicUi` is a pure function of a
 * `DynamicMeasurement`: the browser run in `measure.ts` produces the measurement, this file turns it
 * into one 0-100 score, eight dimension scores and up to ten hard defects.
 *
 * Each dimension is a list of checks. A check holds `passed` and `total` counts across the samples
 * it saw, and the dimension score is its weight times the mean pass fraction of its checks. A check
 * with `total = 0` has nothing to judge and counts as zero, unless it is marked `optional`. Each
 * hard defect (HD-1 to HD-10) takes 2.5 points off the sum, up to 35 points in all. The score never
 * goes below 0.
 */

export type DimensionId = "D1" | "D2" | "D3" | "D4" | "D5" | "D6" | "D7" | "D8";

export const DIMENSION_IDS: ReadonlyArray<DimensionId> = [
  "D1",
  "D2",
  "D3",
  "D4",
  "D5",
  "D6",
  "D7",
  "D8",
];

export const WEIGHTS: Readonly<Record<DimensionId, number>> = {
  D1: 12,
  D2: 14,
  D3: 16,
  D4: 14,
  D5: 14,
  D6: 14,
  D7: 10,
  D8: 6,
};

export const DIMENSION_TITLES: Readonly<Record<DimensionId, string>> = {
  D1: "View tabs",
  D2: "Tags, chips and badges",
  D3: "Dropdowns, combobox and select",
  D4: "Floating overlays and scroll",
  D5: "Touch and pointer state",
  D6: "Pinned elements and safe area",
  D7: "Cross-page controls",
  D8: "Overflow and contrast",
};

export const HARD_DEFECT_PENALTY = 2.5;
export const HARD_DEFECT_CAP = 35;

// --- Limits ------------------------------------------------------------------------------------

export const LIMITS = {
  underlineMinPx: 1.5,
  chipMaxHeightPx: 28,
  chipMaxRadiusPx: 10,
  removeFinePx: 24,
  removeTouchPx: 44,
  comboLeftPx: 2,
  comboWidthPx: 4,
  optionPadPx: 4,
  selectWidthSlackPx: 2,
  selectLeftPx: 2,
  selectMaxWidthTwoColumnPx: 520,
  selectMaxWidthPx: 360,
  scrollMinPx: 24,
  safeDriftPx: 1,
  stickyDriftPx: 1.5,
  clsMax: 0.02,
  frameP95Ms: 50,
  standalonePadMinPx: 32,
} as const;

// --- Measurement -------------------------------------------------------------------------------

/** What the static scan of the four source files found. */
export interface StaticScan {
  /** `:hover` rules outside an `@media` that has both `hover: hover` and `pointer: fine`. */
  readonly ungatedHoverCount: number;
  /** The ungated rules that sit in an `@media (hover: hover)` with no `pointer: fine`. */
  readonly bareHoverOnlyCount: number;
  readonly gatedHoverCount: number;
  /** Ungated `.pb-row:focus-within` and `.pb-fav-card:focus-within` rules. */
  readonly ungatedFocusWithinCount: number;
  /** Declarations of `100dvh` as a bare height on `.pb-shell`, `.pb-auth-page` and `.pb-palette`. */
  readonly dvhCount: number;
  /** A `display-mode: standalone` rule that sets `--safe-top` from `env(safe-area-inset-top`. */
  readonly standaloneSafeTop: boolean;
  /** `web/home.ts` has a `:focus-visible` rule. */
  readonly homeFocusVisible: boolean;
  /** Fixed-position overrides on a `.pb-positioner` that holds a menu or a filter or display panel. */
  readonly fixedPositionerOverrideCount: number;
  readonly details: ReadonlyArray<string>;
}

export interface TabSample {
  readonly cell: string;
  readonly surface: string;
  readonly present: boolean;
  /** The active tab has no fill (a fully transparent background). */
  readonly transparent: boolean;
  readonly underlinePx: number;
  /** The underline has the color of `--foreground`. */
  readonly underlineMatchesForeground: boolean;
  /** `:active` moved the tab. `null` when the tab could not be pressed. */
  readonly activeTranslate: boolean | null;
}

export interface ChipSample {
  readonly cell: string;
  readonly surface: string;
  readonly chipCount: number;
  readonly maxChipHeight: number;
  readonly maxChipRadius: number;
  readonly removeCount: number;
  readonly removeSvgCount: number;
  readonly minRemoveWidth: number;
  readonly minRemoveHeight: number;
  readonly removeNeed: number;
  readonly removeOverlaps: number;
  /** The tallest `.pb-chip`. 0 when the page has none. */
  readonly maxFilterChipHeight: number;
  /** The `data-tone` values of the `.pb-badge` elements, and how many looked different. */
  readonly badgeTones: number;
  readonly badgeDistinct: number;
}

export interface PickerSample {
  readonly cell: string;
  readonly surface: string;
  readonly comboOpened: boolean;
  readonly comboLeftDelta: number;
  readonly comboWidthDelta: number;
  readonly comboStayedOpen: boolean;
  /** The label and the detail of an option sit on two lines. */
  readonly optionStacked: boolean;
  readonly optionPadding: number;
  readonly selects: ReadonlyArray<{
    readonly opened: boolean;
    readonly widthDelta: number;
    readonly leftDelta: number;
    readonly clamped: boolean;
    readonly popupWidth: number;
  }>;
  readonly twoColumn: boolean;
}

export type OverlayKind = "detail-menu" | "row-menu" | "filter" | "display" | "account";

export interface OverlaySample {
  readonly cell: string;
  readonly surface: string;
  readonly kind: OverlayKind;
  readonly opened: boolean;
  /** The positioner is `position: fixed`: a bottom card, cut loose from its trigger. */
  readonly fixedOverride: boolean;
  /** `null` when the trigger sits inside the header, where the check does not apply. */
  readonly intersectsHeader: boolean | null;
  readonly inViewport: boolean;
  readonly scrollY: number;
  /** The overlay was gone 120 ms after the page scrolled. `null` when the page did not scroll. */
  readonly closedAfterScroll: boolean | null;
}

export interface TouchSample {
  readonly cell: string;
  readonly menuClosedByTap: boolean;
  readonly menuStuckFill: boolean;
  readonly rowStuckFill: boolean;
  /** `null` where the favorite cards are hidden. */
  readonly favStuckFill: boolean | null;
  readonly escapeRestoresDialog: boolean;
  readonly escapeRestoresDrawer: boolean;
}

export interface SafeSample {
  readonly cell: string;
  readonly surface: string;
  readonly headerDriftPx: number | null;
  readonly barDriftPx: number | null;
  /** The `.pb-header` padding that the cloned standalone rules gave under a 33 px inset. */
  readonly standalonePaddingTop: number | null;
  readonly cls: number | null;
  readonly stickyDriftPx: number | null;
  readonly frameP95Ms: number | null;
}

export interface ControlSample {
  readonly cell: string;
  /** `null` when the checkbox is missing. */
  readonly checkboxAppearanceNone: boolean | null;
  readonly checkboxPresent: boolean;
  readonly overscroll: Readonly<Record<string, boolean>>;
  /** `null` when the page has no bar. */
  readonly barInViewport: boolean | null;
}

export interface OverflowSample {
  readonly cell: string;
  readonly surface: string;
  readonly overflowPx: number;
}

export interface ContrastSample {
  readonly cell: string;
  readonly surface: string;
  readonly total: number;
  readonly failing: number;
  readonly worst: string;
}

export interface DynamicMeasurement {
  readonly static: StaticScan;
  readonly tabs: ReadonlyArray<TabSample>;
  readonly chips: ReadonlyArray<ChipSample>;
  readonly pickers: ReadonlyArray<PickerSample>;
  readonly overlays: ReadonlyArray<OverlaySample>;
  readonly touch: ReadonlyArray<TouchSample>;
  readonly safe: ReadonlyArray<SafeSample>;
  readonly controls: ReadonlyArray<ControlSample>;
  readonly overflow: ReadonlyArray<OverflowSample>;
  readonly contrast: ReadonlyArray<ContrastSample>;
  /** Probes that threw. A failed probe leaves its checks empty, which scores zero. */
  readonly errors: ReadonlyArray<string>;
  readonly runtimeMs: number;
  readonly cells: number;
}

// --- Report ------------------------------------------------------------------------------------

export interface CheckResult {
  readonly id: string;
  readonly passed: number;
  readonly total: number;
  readonly fraction: number;
  readonly samples: ReadonlyArray<string>;
}

export interface DimensionScore {
  readonly title: string;
  readonly weight: number;
  readonly score: number;
  readonly checks: ReadonlyArray<CheckResult>;
}

export interface HardDefect {
  readonly id: string;
  readonly title: string;
  readonly count: number;
  readonly evidence: ReadonlyArray<string>;
}

export interface DynamicUiScoreReport {
  readonly dynamic_craft_score: number;
  readonly hard_defect_count: number;
  readonly tests_pass: boolean;
  readonly dimensions: Readonly<Record<DimensionId, DimensionScore>>;
  readonly hard_defects: ReadonlyArray<HardDefect>;
  readonly summary: {
    readonly rawScore: number;
    readonly penalty: number;
    readonly runtimeMs: number;
    readonly cells: number;
    readonly samples: number;
    readonly errors: ReadonlyArray<string>;
    readonly static: StaticScan;
  };
}

// --- Static scan -------------------------------------------------------------------------------

export const STATIC_SCAN_FILES: ReadonlyArray<string> = [
  "packages/server/src/design-system/tokens.ts",
  "packages/server/src/ui/css.ts",
  "packages/core/src/chrome-assets.ts",
  "packages/server/src/web/home.ts",
];

interface Rule {
  readonly header: string;
  readonly body: string;
  /** The `@media` and `@supports` headers around the rule, outermost first. */
  readonly at: ReadonlyArray<string>;
}

/** Drop `/* ... *\/` comments and the `${...}` holes of a template string. */
const strip = (source: string): string => {
  const noComments = source.replace(/\/\*[\s\S]*?\*\//g, " ");
  let out = "";
  let depth = 0;
  for (let index = 0; index < noComments.length; index += 1) {
    const ch = noComments[index] ?? "";
    if (depth === 0 && ch === "$" && noComments[index + 1] === "{") {
      depth = 1;
      index += 1;
      out += "X";
    } else if (depth > 0) {
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
      }
    } else {
      out += ch;
    }
  }
  return out;
};

/** Split CSS text into its leaf rules, each with the at-rule headers around it. */
export const parseRules = (source: string): ReadonlyArray<Rule> => {
  const text = strip(source);
  const rules: Array<Rule> = [];
  interface Open {
    header: string;
    start: number;
    hasChild: boolean;
  }
  const stack: Array<Open> = [];
  let mark = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "{") {
      const header = text.slice(mark, index).trim();
      const parent = stack[stack.length - 1];
      if (parent !== undefined) {
        parent.hasChild = true;
      }
      stack.push({ header, start: index + 1, hasChild: false });
      mark = index + 1;
    } else if (ch === "}") {
      const open = stack.pop();
      if (open !== undefined && !open.hasChild) {
        rules.push({
          header: open.header,
          body: text.slice(open.start, index),
          at: stack.map((entry) => entry.header).filter((header) => header.startsWith("@")),
        });
      }
      mark = index + 1;
    } else if (ch === ";") {
      mark = index + 1;
    }
  }
  return rules;
};

const gates = (
  at: ReadonlyArray<string>,
): { readonly full: boolean; readonly hoverOnly: boolean } => {
  const media = at.filter((header) => header.startsWith("@media"));
  const full = media.some(
    (header) => /hover\s*:\s*hover/.test(header) && /pointer\s*:\s*fine/.test(header),
  );
  const hoverOnly =
    !full &&
    media.some((header) => /hover\s*:\s*hover/.test(header) && !/pointer\s*:\s*fine/.test(header));
  return { full, hoverOnly };
};

export const scanStatic = (files: Readonly<Record<string, string>>): StaticScan => {
  let ungated = 0;
  let bare = 0;
  let gated = 0;
  let focusWithin = 0;
  let dvh = 0;
  let standalone = false;
  let fixedOverrides = 0;
  const details: Array<string> = [];
  for (const [path, source] of Object.entries(files)) {
    for (const rule of parseRules(source)) {
      if (rule.header.startsWith("@")) {
        continue;
      }
      const { full, hoverOnly } = gates(rule.at);
      if (/:hover\b/.test(rule.header)) {
        if (full) {
          gated += 1;
        } else {
          ungated += 1;
          if (hoverOnly) {
            bare += 1;
          }
          if (details.length < 12) {
            details.push(`${path}: ungated ${rule.header.replace(/\s+/g, " ").slice(0, 80)}`);
          }
        }
      }
      if (
        /\.pb-(?:row|fav-card):focus-within/.test(rule.header) &&
        !/:has\(\s*:focus-visible/.test(rule.header) &&
        !full
      ) {
        focusWithin += 1;
        if (details.length < 12) {
          details.push(`${path}: ungated ${rule.header.replace(/\s+/g, " ").slice(0, 80)}`);
        }
      }
      if (
        /\.pb-(?:shell|auth-page|palette)\b/.test(rule.header) &&
        /(?:^|[;\s{])(?:min-|max-)?height\s*:\s*100dvh\b/.test(rule.body)
      ) {
        dvh += 1;
      }
      if (
        rule.at.some((header) => /display-mode\s*:\s*standalone/.test(header)) &&
        /--safe-top\s*:[^;]*env\(\s*safe-area-inset-top/.test(rule.body)
      ) {
        standalone = true;
      }
      if (
        /\.pb-positioner/.test(rule.header) &&
        /\.pb-(?:menu|filter-panel|display-panel)\b/.test(rule.header) &&
        /position\s*:\s*fixed/.test(rule.body)
      ) {
        fixedOverrides += 1;
      }
    }
  }
  const home = Object.entries(files).find(([path]) => path.endsWith("web/home.ts"))?.[1] ?? "";
  const homeFocusVisible = parseRules(home).some((rule) => /:focus-visible/.test(rule.header));
  return {
    ungatedHoverCount: ungated,
    bareHoverOnlyCount: bare,
    gatedHoverCount: gated,
    ungatedFocusWithinCount: focusWithin,
    dvhCount: dvh,
    standaloneSafeTop: standalone,
    homeFocusVisible,
    fixedPositionerOverrideCount: fixedOverrides,
    details,
  };
};

// --- Checks ------------------------------------------------------------------------------------

interface Tally {
  readonly id: string;
  passed: number;
  total: number;
  readonly samples: Array<string>;
  readonly optional: boolean;
}

const tally = (id: string, optional = false): Tally => ({
  id,
  passed: 0,
  total: 0,
  samples: [],
  optional,
});

const note = (check: Tally, ok: boolean, label: string): void => {
  check.total += 1;
  if (ok) {
    check.passed += 1;
  } else if (check.samples.length < 6) {
    check.samples.push(label);
  }
};

const finish = (check: Tally): CheckResult => ({
  id: check.id,
  passed: check.passed,
  total: check.total,
  fraction: check.total === 0 ? (check.optional ? 1 : 0) : check.passed / check.total,
  samples: check.samples,
});

const round = (value: number, places = 2): number => {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
};

const dimension = (
  id: DimensionId,
  checks: ReadonlyArray<Tally>,
): readonly [DimensionId, DimensionScore] => {
  const results = checks.map(finish);
  const mean =
    results.length === 0
      ? 0
      : results.reduce((sum, check) => sum + check.fraction, 0) / results.length;
  return [
    id,
    {
      title: DIMENSION_TITLES[id],
      weight: WEIGHTS[id],
      score: round(WEIGHTS[id] * mean),
      checks: results,
    },
  ];
};

export const scoreDynamicUi = (m: DynamicMeasurement): DynamicUiScoreReport => {
  const s = m.static;

  // D1 - view tabs
  const d1 = [
    tally("tab-no-fill"),
    tally("tab-underline"),
    tally("tab-underline-color"),
    tally("tab-no-press-shift"),
  ];
  for (const t of m.tabs) {
    const label = `${t.cell} ${t.surface}`;
    note(d1[0]!, t.present && t.transparent, label);
    note(
      d1[1]!,
      t.present && t.underlinePx >= LIMITS.underlineMinPx,
      `${label} underline ${t.underlinePx}px`,
    );
    note(d1[2]!, t.present && t.underlineMatchesForeground, label);
    if (t.activeTranslate !== null) {
      note(d1[3]!, t.present && !t.activeTranslate, label);
    }
  }

  // D2 - tags, chips, badges
  const d2 = [
    tally("tag-chip-height"),
    tally("tag-chip-radius"),
    tally("tag-remove-icon"),
    tally("tag-remove-hit-box"),
    tally("tag-remove-no-overlap"),
    tally("tag-chips-present"),
    tally("filter-chip-height", true),
    tally("badge-tones", true),
  ];
  for (const c of m.chips) {
    const label = `${c.cell} ${c.surface}`;
    if (c.surface === "draft-detail-tags6") {
      note(d2[5]!, c.chipCount >= 6, `${label} chips ${c.chipCount}`);
    }
    if (c.chipCount > 0) {
      note(
        d2[0]!,
        c.maxChipHeight <= LIMITS.chipMaxHeightPx,
        `${label} chip ${round(c.maxChipHeight, 1)}px tall`,
      );
      note(
        d2[1]!,
        c.maxChipRadius <= LIMITS.chipMaxRadiusPx,
        `${label} chip radius ${round(c.maxChipRadius, 0)}px`,
      );
    }
    if (c.removeCount > 0) {
      note(
        d2[2]!,
        c.removeSvgCount === c.removeCount,
        `${label} ${c.removeCount - c.removeSvgCount} text remove`,
      );
      note(
        d2[3]!,
        c.minRemoveWidth >= c.removeNeed && c.minRemoveHeight >= c.removeNeed,
        `${label} hit box ${round(c.minRemoveWidth, 0)}x${round(c.minRemoveHeight, 0)} < ${c.removeNeed}`,
      );
      note(d2[4]!, c.removeOverlaps === 0, `${label} ${c.removeOverlaps} overlaps`);
    }
    if (c.maxFilterChipHeight > 0) {
      note(
        d2[6]!,
        c.maxFilterChipHeight <= LIMITS.chipMaxHeightPx,
        `${label} .pb-chip ${round(c.maxFilterChipHeight, 1)}px`,
      );
    }
    if (c.badgeTones > 1) {
      note(
        d2[7]!,
        c.badgeDistinct >= c.badgeTones,
        `${label} ${c.badgeDistinct}/${c.badgeTones} tones`,
      );
    }
  }

  // D3 - pickers
  const d3 = [
    tally("combo-left-aligned"),
    tally("combo-width-matches"),
    tally("combo-stays-open"),
    tally("option-stacked"),
    tally("option-padding"),
    tally("select-width"),
    tally("select-left-aligned"),
    tally("select-max-width"),
  ];
  for (const p of m.pickers) {
    const label = `${p.cell} ${p.surface}`;
    note(
      d3[0]!,
      p.comboOpened && p.comboLeftDelta <= LIMITS.comboLeftPx,
      `${label} left off by ${round(p.comboLeftDelta, 0)}px`,
    );
    note(
      d3[1]!,
      p.comboOpened && p.comboWidthDelta <= LIMITS.comboWidthPx,
      `${label} width off by ${round(p.comboWidthDelta, 0)}px`,
    );
    note(d3[2]!, p.comboOpened && p.comboStayedOpen, label);
    note(d3[3]!, p.optionStacked, label);
    note(
      d3[4]!,
      p.optionPadding >= LIMITS.optionPadPx,
      `${label} padding ${round(p.optionPadding, 1)}px`,
    );
    for (const sel of p.selects) {
      const max = p.twoColumn ? LIMITS.selectMaxWidthTwoColumnPx : LIMITS.selectMaxWidthPx;
      note(
        d3[5]!,
        sel.opened && sel.widthDelta >= -LIMITS.selectWidthSlackPx,
        `${label} select narrower by ${round(-sel.widthDelta, 0)}px`,
      );
      if (sel.clamped) {
        note(d3[6]!, sel.opened, label);
      } else {
        note(
          d3[6]!,
          sel.opened && sel.leftDelta <= LIMITS.selectLeftPx,
          `${label} select left off by ${round(sel.leftDelta, 0)}px`,
        );
      }
      note(
        d3[7]!,
        sel.opened && sel.popupWidth <= max,
        `${label} select ${round(sel.popupWidth, 0)}px > ${max}`,
      );
    }
  }

  // D4 - overlays
  const d4 = [
    tally("overlay-opens"),
    tally("overlay-anchored"),
    tally("overlay-clear-of-header"),
    tally("overlay-in-viewport"),
    tally("overlay-closes-on-scroll"),
    tally("no-fixed-override-source"),
  ];
  for (const o of m.overlays) {
    const label = `${o.cell} ${o.surface} ${o.kind}`;
    note(d4[0]!, o.opened, label);
    if (o.opened) {
      note(d4[1]!, !o.fixedOverride, `${label} fixed bottom card`);
      if (o.intersectsHeader !== null) {
        note(d4[2]!, !o.intersectsHeader, `${label} under the header`);
      }
      note(d4[3]!, o.inViewport, `${label} off screen`);
      if (o.closedAfterScroll !== null) {
        note(d4[4]!, o.closedAfterScroll, `${label} open after scroll to ${o.scrollY}px`);
      }
    }
  }
  note(
    d4[5]!,
    s.fixedPositionerOverrideCount === 0,
    `${s.fixedPositionerOverrideCount} fixed overrides in css.ts`,
  );

  // D5 - touch
  const d5 = [
    tally("menu-closes-by-tap"),
    tally("no-menu-stuck-fill"),
    tally("no-row-stuck-fill"),
    tally("no-fav-stuck-fill", true),
    tally("escape-restores-dialog-focus"),
    tally("escape-restores-drawer-focus"),
    tally("hover-gated-in-source"),
    tally("focus-within-gated-in-source"),
  ];
  for (const t of m.touch) {
    note(d5[0]!, t.menuClosedByTap, t.cell);
    note(d5[1]!, !t.menuStuckFill, t.cell);
    note(d5[2]!, !t.rowStuckFill, t.cell);
    if (t.favStuckFill !== null) {
      note(d5[3]!, !t.favStuckFill, t.cell);
    }
    note(d5[4]!, t.escapeRestoresDialog, t.cell);
    note(d5[5]!, t.escapeRestoresDrawer, t.cell);
  }
  note(d5[6]!, s.ungatedHoverCount === 0, `${s.ungatedHoverCount} ungated :hover rules`);
  note(
    d5[7]!,
    s.ungatedFocusWithinCount === 0,
    `${s.ungatedFocusWithinCount} ungated :focus-within rules`,
  );

  // D6 - pinned elements and safe area
  const d6 = [
    tally("header-safe-area-drift", true),
    tally("bar-safe-area-drift", true),
    tally("standalone-pads-header", true),
    tally("layout-shift", true),
    tally("sticky-dock", true),
    tally("frame-p95", true),
    tally("standalone-safe-top-in-source"),
    tally("no-dvh-shell"),
  ];
  for (const x of m.safe) {
    const label = `${x.cell} ${x.surface}`;
    if (x.headerDriftPx !== null) {
      note(
        d6[0]!,
        x.headerDriftPx <= LIMITS.safeDriftPx,
        `${label} header moved ${round(x.headerDriftPx, 1)}px`,
      );
    }
    if (x.barDriftPx !== null) {
      note(
        d6[1]!,
        x.barDriftPx <= LIMITS.safeDriftPx,
        `${label} bar moved ${round(x.barDriftPx, 1)}px`,
      );
    }
    if (x.standalonePaddingTop !== null) {
      note(
        d6[2]!,
        x.standalonePaddingTop >= LIMITS.standalonePadMinPx,
        `${label} standalone pad ${round(x.standalonePaddingTop, 0)}px`,
      );
    }
    if (x.cls !== null) {
      note(d6[3]!, x.cls <= LIMITS.clsMax, `${label} CLS ${round(x.cls, 3)}`);
    }
    if (x.stickyDriftPx !== null) {
      note(
        d6[4]!,
        x.stickyDriftPx <= LIMITS.stickyDriftPx,
        `${label} sticky off by ${round(x.stickyDriftPx, 1)}px`,
      );
    }
    if (x.frameP95Ms !== null) {
      note(d6[5]!, x.frameP95Ms <= LIMITS.frameP95Ms, `${label} p95 ${round(x.frameP95Ms, 0)}ms`);
    }
  }
  note(d6[6]!, s.standaloneSafeTop, "no standalone --safe-top from env(safe-area-inset-top)");
  note(d6[7]!, s.dvhCount === 0, `${s.dvhCount} bare 100dvh declarations`);

  // D7 - cross-page controls
  const d7 = [
    tally("checkbox-present"),
    tally("checkbox-appearance-none"),
    tally("overscroll-contain"),
    tally("bar-popover-in-viewport", true),
  ];
  for (const c of m.controls) {
    note(d7[0]!, c.checkboxPresent, c.cell);
    note(d7[1]!, c.checkboxAppearanceNone === true, c.cell);
    for (const [name, ok] of Object.entries(c.overscroll)) {
      note(d7[2]!, ok, `${c.cell} ${name}`);
    }
    if (c.barInViewport !== null) {
      note(d7[3]!, c.barInViewport, c.cell);
    }
  }

  // D8 - overflow and contrast
  const d8 = [tally("no-horizontal-overflow"), tally("contrast"), tally("home-focus-visible")];
  for (const o of m.overflow) {
    note(d8[0]!, o.overflowPx <= 1, `${o.cell} ${o.surface} +${o.overflowPx}px`);
  }
  for (const c of m.contrast) {
    note(d8[1]!, c.failing === 0, `${c.cell} ${c.surface} ${c.failing}/${c.total} (${c.worst})`);
  }
  note(d8[2]!, s.homeFocusVisible, "home.ts has no :focus-visible rule");

  const dims = Object.fromEntries([
    dimension("D1", d1),
    dimension("D2", d2),
    dimension("D3", d3),
    dimension("D4", d4),
    dimension("D5", d5),
    dimension("D6", d6),
    dimension("D7", d7),
    dimension("D8", d8),
  ]) as Record<DimensionId, DimensionScore>;

  // Hard defects
  const evidence = (items: ReadonlyArray<string>): ReadonlyArray<string> => items.slice(0, 6);
  const defect = (id: string, title: string, items: ReadonlyArray<string>): HardDefect => ({
    id,
    title,
    count: items.length,
    evidence: evidence(items),
  });
  const hd1 = m.tabs
    .filter((t) => t.present && !t.transparent)
    .map((t) => `${t.cell} ${t.surface}`);
  const hd2 = m.chips
    .filter(
      (c) =>
        c.chipCount > 0 &&
        (c.maxChipHeight > LIMITS.chipMaxHeightPx || c.maxChipRadius > LIMITS.chipMaxRadiusPx),
    )
    .map(
      (c) =>
        `${c.cell} ${c.surface} ${round(c.maxChipHeight, 0)}px tall, radius ${round(c.maxChipRadius, 0)}px`,
    );
  const hd3 = m.chips
    .filter(
      (c) =>
        c.removeCount > 0 &&
        (c.removeSvgCount < c.removeCount ||
          c.minRemoveWidth < c.removeNeed ||
          c.minRemoveHeight < c.removeNeed ||
          c.removeOverlaps > 0),
    )
    .map(
      (c) =>
        `${c.cell} ${c.surface} remove ${c.removeSvgCount}/${c.removeCount} svg, ${round(c.minRemoveWidth, 0)}px, ${c.removeOverlaps} overlaps`,
    );
  const hd4 = [
    ...m.overlays
      .filter((o) => o.opened && o.fixedOverride)
      .map((o) => `${o.cell} ${o.surface} ${o.kind} fixed bottom card`),
    ...(s.fixedPositionerOverrideCount > 0
      ? [`css.ts has ${s.fixedPositionerOverrideCount} fixed positioner overrides`]
      : []),
  ];
  const hd5 = m.overlays
    .filter((o) => o.opened && o.closedAfterScroll === false)
    .map((o) => `${o.cell} ${o.surface} ${o.kind} open at scrollY ${o.scrollY}`);
  const hd6 = [
    ...m.touch
      .filter((t) => t.menuStuckFill || t.rowStuckFill || t.favStuckFill === true)
      .map((t) => `${t.cell} stuck fill after tap`),
    ...(s.ungatedHoverCount > 0 ? [`${s.ungatedHoverCount} ungated :hover rules`] : []),
    ...(s.ungatedFocusWithinCount > 0
      ? [`${s.ungatedFocusWithinCount} ungated :focus-within rules`]
      : []),
  ];
  const hd7 = [
    ...m.safe
      .filter(
        (x) =>
          (x.headerDriftPx ?? 0) > LIMITS.safeDriftPx || (x.barDriftPx ?? 0) > LIMITS.safeDriftPx,
      )
      .map(
        (x) =>
          `${x.cell} ${x.surface} moved ${round(Math.max(x.headerDriftPx ?? 0, x.barDriftPx ?? 0), 1)}px in browser mode`,
      ),
    ...m.safe
      .filter(
        (x) =>
          x.standalonePaddingTop !== null && x.standalonePaddingTop < LIMITS.standalonePadMinPx,
      )
      .map(
        (x) => `${x.cell} ${x.surface} standalone pad ${round(x.standalonePaddingTop ?? 0, 0)}px`,
      ),
    ...(s.standaloneSafeTop ? [] : ["no standalone --safe-top"]),
  ];
  const hd8 = m.pickers
    .filter(
      (p) =>
        !p.comboOpened ||
        p.comboLeftDelta > LIMITS.comboLeftPx ||
        p.comboWidthDelta > LIMITS.comboWidthPx ||
        !p.optionStacked,
    )
    .map(
      (p) =>
        `${p.cell} ${p.surface} popup off by ${round(p.comboLeftDelta, 0)}px, stacked ${p.optionStacked}`,
    );
  const hd9 = m.overflow
    .filter((o) => o.overflowPx > 1)
    .map((o) => `${o.cell} ${o.surface} +${o.overflowPx}px`);
  const hd10 = [
    ...m.controls
      .filter((c) => c.checkboxPresent && c.checkboxAppearanceNone !== true)
      .map((c) => `${c.cell} raw checkbox`),
    ...m.controls
      .filter((c) => Object.values(c.overscroll).some((ok) => !ok))
      .map(
        (c) =>
          `${c.cell} no overscroll containment: ${Object.entries(c.overscroll)
            .filter(([, ok]) => !ok)
            .map(([name]) => name)
            .join(",")}`,
      ),
    ...m.controls
      .filter((c) => c.barInViewport === false)
      .map((c) => `${c.cell} bar popover off screen`),
  ];
  const hard = [
    defect("HD-1", "Active view tab is a filled rectangle", hd1),
    defect("HD-2", "Tag chip is a balloon", hd2),
    defect("HD-3", "Tag remove is bare text, too small or overlapping", hd3),
    defect("HD-4", "Anchored overlay forced into a fixed bottom card", hd4),
    defect("HD-5", "Overlay stays open and detached after the page scrolls", hd5),
    defect("HD-6", "Hover or focus fill sticks after a touch tap", hd6),
    defect("HD-7", "Safe-area inset moves the pinned header or bar in browser mode", hd7),
    defect("HD-8", "Combobox popup is misaligned or its option runs on one line", hd8),
    defect("HD-9", "Horizontal overflow", hd9),
    defect("HD-10", "Raw checkbox, no overscroll containment, or bar popover off screen", hd10),
  ];
  const fired = hard.filter((entry) => entry.count > 0);
  const penalty = Math.min(HARD_DEFECT_CAP, fired.length * HARD_DEFECT_PENALTY);
  const raw = DIMENSION_IDS.reduce((sum, id) => sum + dims[id].score, 0);
  const samples =
    m.tabs.length +
    m.chips.length +
    m.pickers.length +
    m.overlays.length +
    m.touch.length +
    m.safe.length +
    m.controls.length +
    m.overflow.length +
    m.contrast.length;
  return {
    dynamic_craft_score: round(Math.max(0, raw - penalty)),
    hard_defect_count: fired.length,
    tests_pass: m.errors.length === 0 && samples > 0,
    dimensions: dims,
    hard_defects: fired,
    summary: {
      rawScore: round(raw),
      penalty,
      runtimeMs: m.runtimeMs,
      cells: m.cells,
      samples,
      errors: m.errors.slice(0, 12),
      static: s,
    },
  };
};
