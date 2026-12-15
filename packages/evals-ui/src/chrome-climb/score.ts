/**
 * The pure half of the chrome hill-climb evaluator: the dev set, the command line, the hard
 * defects and the score. It never touches a browser, so a test can inject any measurement.
 *
 * chrome_score is 0 to 100, from seven parts that each score 0 to 1 per cell (a cell is one
 * viewport on one surface in one theme):
 *
 *   C1 25  how much of the first screen is content, and how high the first item starts
 *   C2 15  whole items above the fold
 *   C3 15  rows of controls above the first item, and orphan rows
 *   C4 15  view tabs: clipped, scrollable, with a fade
 *   C5 10  duplicate chrome: search inputs, repeated headings, two filter or sort UIs
 *   C6 10  layout, touch, contrast and Safari checks that pass
 *   C7 10  the end-to-end flows
 *
 * Any hard defect makes chrome_score 0 and mean_first_content_y_px 10000, so a candidate cannot
 * buy space by shrinking type, squashing rows or hiding a control.
 */
import type { Outcome } from "../checks.ts";
import type { ChromeFacts } from "./probe.ts";

export const WEIGHTS = { c1: 25, c2: 15, c3: 15, c4: 15, c5: 10, c6: 10, c7: 10 } as const;
export type PartId = keyof typeof WEIGHTS;

export const HARD_Y_PX = 10_000;

/** Tablets and phones have a touch screen; the 1280 and 1440 desktops do not. */
const TOUCH_MAX_WIDTH = 1024;

/** The dev set of the charter: the folded and unfolded phones, tablets and desktops. */
export const DEV_VIEWPORTS: ReadonlyArray<Viewport> = [
  [360, 780],
  [382, 580],
  [390, 844],
  [594, 368],
  [669, 867],
  [768, 1024],
  [951, 585],
  [1280, 800],
  [1440, 900],
  [430, 932],
].map(([width, height]) => viewportOf(width ?? 0, height ?? 0));

export interface Viewport {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  /** A touch screen: the touch checks and the 44px floor apply. */
  readonly touch: boolean;
}

function viewportOf(width: number, height: number): Viewport {
  return { id: `${width}x${height}`, width, height, touch: width <= TOUCH_MAX_WIDTH };
}

export const SURFACES = ["dashboard", "library"] as const;
export type SurfaceName = (typeof SURFACES)[number];
export type ThemeName = "light" | "dark";

export const SCENARIOS = [
  "filter-processing",
  "long-titles",
  "counts",
  "archived",
  "deleted",
  "empty",
  "reader",
  "safe-area",
] as const;
export type ScenarioName = (typeof SCENARIOS)[number];

export interface Options {
  readonly json: boolean;
  readonly viewports: ReadonlyArray<Viewport>;
  readonly surfaces: ReadonlyArray<SurfaceName>;
  readonly themes: ReadonlyArray<ThemeName>;
  readonly scenarios: ReadonlyArray<ScenarioName>;
  readonly candidateDir: string | undefined;
  readonly skipWebkit: boolean;
  readonly skipE2e: boolean;
}

const VIEWPORT_TEXT = /^(\d{2,5})x(\d{2,5})$/;

const valueOf = (argv: ReadonlyArray<string>, flag: string): string | undefined => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : undefined;
};

const listOf = <A extends string>(
  text: string | undefined,
  allowed: ReadonlyArray<A>,
  what: string,
): ReadonlyArray<A> | string => {
  if (text === undefined) {
    return [];
  }
  const names = text
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const bad = names.find((name) => !allowed.some((allow) => allow === name));
  if (bad !== undefined) {
    return `unknown ${what} "${bad}"; use ${allowed.join(", ")}`;
  }
  return allowed.filter((allow) => names.includes(allow));
};

/** Parse the command line. A string result is a usage error. */
export const parseOptions = (argv: ReadonlyArray<string>): Options | string => {
  let viewports = DEV_VIEWPORTS;
  const viewportText = valueOf(argv, "--viewports");
  if (viewportText !== undefined) {
    const parsed: Array<Viewport> = [];
    for (const part of viewportText.split(",")) {
      const match = VIEWPORT_TEXT.exec(part.trim());
      if (match === null) {
        return `bad viewport "${part}"; use WxH, for example 390x844`;
      }
      parsed.push(viewportOf(Number(match[1]), Number(match[2])));
    }
    viewports = parsed;
  }
  const surfaceList = listOf(valueOf(argv, "--surfaces"), SURFACES, "surface");
  if (typeof surfaceList === "string") {
    return surfaceList;
  }
  const theme = valueOf(argv, "--theme") ?? "both";
  if (theme !== "light" && theme !== "dark" && theme !== "both") {
    return `bad theme "${theme}"; use light, dark or both`;
  }
  const scenarioText = valueOf(argv, "--scenarios");
  const scenarioList =
    scenarioText === "all" ? SCENARIOS : listOf(scenarioText, SCENARIOS, "scenario");
  if (typeof scenarioList === "string") {
    return scenarioList;
  }
  return {
    json: argv.includes("--json"),
    viewports,
    surfaces: surfaceList.length === 0 ? SURFACES : surfaceList,
    themes: theme === "both" ? ["light", "dark"] : [theme],
    scenarios: scenarioList,
    candidateDir: valueOf(argv, "--candidate-dir"),
    skipWebkit: argv.includes("--skip-webkit"),
    skipE2e: argv.includes("--skip-e2e"),
  };
};

// --- The floors that no candidate may go under ----------------------------------------------------

export const ASPECT_MIN = 1.6;
export const ASPECT_MAX = 1.95;
export const TILE_MIN_WIDTH = 240;
export const TILE_MIN_WIDTH_FROM_VIEWPORT = 560;
export const ROW_MIN_TOUCH = 44;
export const ROW_MIN_COMPACT = 40;
/** The fold: the chrome of three bands, and the space that the first items would use. */
export const IDEAL_FIRST_Y = 150;
/** Pinned to the type sizes of 0a9efc6: a candidate may not shrink below them. */
export const MIN_CHROME_FONT_PX = 12;
export const MIN_ITEM_FONT_PX = 14;

/** The checks whose failure is a hard defect. Every other check feeds C6 only. */
export const HARD_CHECKS: ReadonlyArray<string> = [
  "overflow",
  "text-box-containment",
  "topbar-layout",
  "safari-safe-bottom",
  "touch-targets",
  "theme-color",
  "input-not-clipped",
  "no-inert-controls",
  "no-raw-select",
  "no-raw-details",
  "overlay-in-viewport",
];

export interface NamedOutcome {
  readonly check: string;
  readonly outcome: Outcome;
}

export type ControlName =
  | "search"
  | "filter"
  | "display"
  | "layout"
  | "favorites"
  | "nav"
  | "theme"
  | "upload";

export interface CellInput {
  readonly key: string;
  readonly viewport: Viewport;
  /** Null for an overlay cell: the open popup covers the chrome, so only the checks apply. */
  readonly facts: ChromeFacts | null;
  /** The cell counts in the score. Overlay cells only feed the hard defects and C6. */
  readonly scored: boolean;
  readonly checks: ReadonlyArray<NamedOutcome>;
  /** Touch targets that overlap each other, by label. */
  readonly overlaps: ReadonlyArray<string>;
  /** The controls that this cell must show. */
  readonly required: ReadonlyArray<ControlName>;
}

const clamp = (value: number, low = 0, high = 1): number => Math.min(high, Math.max(low, value));
const round2 = (value: number): number => Math.round(value * 100) / 100;

export const firstContentY = (facts: ChromeFacts): number =>
  facts.items[0]?.top ?? facts.chromeBottom;

/** C1: the share of the first screen below the chrome, and how near the first item sits to the ideal. */
export const scoreC1 = (facts: ChromeFacts): number => {
  const y = firstContentY(facts);
  const room = Math.max(1, facts.vh - IDEAL_FIRST_Y);
  const ratio = clamp((facts.vh - y) / room);
  const height = clamp(1 - (y - IDEAL_FIRST_Y) / 350);
  return 0.6 * ratio + 0.4 * height;
};

/** C2: whole items above the fold, against what the fold can hold. */
export const scoreC2 = (facts: ChromeFacts): number => {
  const first = facts.items[0];
  if (first === undefined) {
    return 0;
  }
  const columns = Math.max(
    1,
    facts.items.filter((item) => Math.abs(item.top - first.top) < 4).length,
  );
  const next = facts.items.find((item) => item.top > first.top + 4);
  const pitch = Math.max(24, next === undefined ? first.height + 8 : next.top - first.top);
  const cap = columns > 1 ? 4 : 6;
  const ideal = Math.min(
    cap,
    Math.max(1, Math.floor((facts.vh - IDEAL_FIRST_Y) / pitch)) * columns,
  );
  const whole = facts.items.filter((item) => item.top >= 0 && item.bottom <= facts.vh).length;
  return clamp(whole / ideal);
};

/** C3: three bands are the goal; each extra row and each orphan row costs. */
export const scoreC3 = (facts: ChromeFacts): number =>
  clamp(1 - 0.18 * Math.max(0, facts.controlRows - 3) - 0.15 * facts.orphanRows);

/** C4: tabs that fit score 1; a strip that scrolls needs a fade; a clipped strip scores 0. */
export const scoreC4 = (facts: ChromeFacts): number => {
  const { tabs } = facts;
  if (tabs.count === 0) {
    // A workspace with no draft shows no views; one with drafts must show them.
    return facts.items.length === 0 ? 1 : 0;
  }
  if (!tabs.reachable) {
    return 0;
  }
  const base = !tabs.scrolls ? 1 : tabs.fade ? 1 : 0.5;
  return tabs.activeVisible ? base : base * 0.7;
};

/** C5: duplicate chrome. Each extra search input, repeated heading or second filter or sort UI costs. */
export const scoreC5 = (facts: ChromeFacts): number => {
  const { duplicates } = facts;
  const dup =
    Math.max(0, duplicates.searchInputs - 1) +
    duplicates.repeatedTexts.length +
    Math.max(0, duplicates.filterUis - 1) +
    Math.max(0, duplicates.sortUis - 1);
  return clamp(1 - 0.25 * dup);
};

/** C6: the share of the checks that pass. */
export const scoreC6 = (checks: ReadonlyArray<NamedOutcome>): number =>
  checks.length === 0 ? 1 : checks.filter((entry) => entry.outcome.pass).length / checks.length;

export const hardDefectsOf = (cell: CellInput): ReadonlyArray<string> => {
  const { facts, viewport } = cell;
  const defects: Array<string> = [];
  const add = (name: string, detail: string): void => {
    defects.push(`${cell.key}: ${name}: ${detail}`);
  };
  if (facts === null) {
    return [...defects, ...checkDefects(cell)];
  }
  if (facts.minChromeFont > 0 && facts.minChromeFont < MIN_CHROME_FONT_PX) {
    add("shrunk-type", `chrome control text ${facts.minChromeFont}px < ${MIN_CHROME_FONT_PX}px`);
  }
  if (facts.minItemFont > 0 && facts.minItemFont < MIN_ITEM_FONT_PX) {
    add("shrunk-type", `item title ${facts.minItemFont}px < ${MIN_ITEM_FONT_PX}px`);
  }
  const rowFloor = viewport.touch ? ROW_MIN_TOUCH : ROW_MIN_COMPACT;
  const row = facts.items.find((item) => !item.tile && item.height < rowFloor - 0.5);
  if (row !== undefined) {
    add("squashed-row", `row ${row.height}px < ${rowFloor}px`);
  }
  for (const media of facts.media) {
    const aspect = media.width / Math.max(1, media.height);
    if (aspect < ASPECT_MIN || aspect > ASPECT_MAX) {
      add(
        "card-aspect",
        `${media.width}x${media.height} is ${round2(aspect)}, not ${ASPECT_MIN}-${ASPECT_MAX}`,
      );
      break;
    }
  }
  if (facts.vw >= TILE_MIN_WIDTH_FROM_VIEWPORT) {
    const tile = facts.items.find((item) => item.tile && item.width < TILE_MIN_WIDTH);
    if (tile !== undefined) {
      add("card-width", `card ${tile.width}px < ${TILE_MIN_WIDTH}px`);
    }
  }
  for (const control of cell.required) {
    if (facts.controls[control] !== true) {
      add("missing-control", control);
    }
  }
  if (facts.tabs.count === 0 && facts.items.length > 0) {
    add("missing-control", "views");
  }
  if (!facts.tabs.reachable) {
    add("unreachable-tabs", `${facts.tabs.count} tabs clipped with no scroll`);
  }
  if (viewport.touch && cell.overlaps.length > 0) {
    add("touch-overlap", cell.overlaps.slice(0, 2).join(" | "));
  }
  return [...defects, ...checkDefects(cell)];
};

const checkDefects = (cell: CellInput): ReadonlyArray<string> =>
  cell.checks
    .filter((entry) => !entry.outcome.pass && HARD_CHECKS.includes(entry.check))
    .map((entry) => `${cell.key}: ${entry.check}: ${entry.outcome.detail.slice(0, 140)}`);

export interface FlowResult {
  readonly viewport: string;
  readonly flow: string;
  readonly pass: boolean;
  readonly detail: string;
}

const mean = (values: ReadonlyArray<number>): number =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

export interface Report {
  readonly chrome_score: number;
  readonly mean_first_content_y_px: number;
  readonly hard_defects: ReadonlyArray<string>;
  readonly tests_pass: 0 | 1;
  readonly per_viewport: Readonly<
    Record<
      string,
      {
        readonly tests_pass: 0 | 1;
        readonly first_content_y_px: number;
        readonly hard_defects: number;
      }
    >
  >;
  /** The numbers before a hard defect zeroed them, so a person can see how far a defect cost. */
  readonly raw: { readonly chrome_score: number; readonly mean_first_content_y_px: number };
  readonly parts: Readonly<Record<PartId, number>>;
  readonly cells: number;
  readonly notes: ReadonlyArray<string>;
}

export interface Measured {
  readonly cells: ReadonlyArray<CellInput>;
  readonly flows: ReadonlyArray<FlowResult>;
  readonly extraDefects: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<string>;
}

export const summarize = (measured: Measured): Report => {
  const scoredCells = measured.cells.flatMap((cell) =>
    cell.scored && cell.facts !== null ? [{ ...cell, facts: cell.facts }] : [],
  );
  const defects = [...measured.cells.flatMap(hardDefectsOf), ...measured.extraDefects];
  const ys = scoredCells.map((cell) => firstContentY(cell.facts));
  const c7ByViewport = new Map<string, number>();
  for (const viewport of new Set(measured.flows.map((flow) => flow.viewport))) {
    const mine = measured.flows.filter((flow) => flow.viewport === viewport);
    c7ByViewport.set(viewport, mine.filter((flow) => flow.pass).length / mine.length);
  }
  const parts: Record<PartId, number> = {
    c1: mean(scoredCells.map((cell) => scoreC1(cell.facts))),
    c2: mean(scoredCells.map((cell) => scoreC2(cell.facts))),
    c3: mean(scoredCells.map((cell) => scoreC3(cell.facts))),
    c4: mean(scoredCells.map((cell) => scoreC4(cell.facts))),
    c5: mean(scoredCells.map((cell) => scoreC5(cell.facts))),
    c6: mean(measured.cells.map((cell) => scoreC6(cell.checks))),
    c7: c7ByViewport.size === 0 ? 1 : mean([...c7ByViewport.values()]),
  };
  const rawScore = (Object.keys(WEIGHTS) as ReadonlyArray<PartId>).reduce(
    (sum, part) => sum + WEIGHTS[part] * parts[part],
    0,
  );
  const rawY = mean(ys);
  const perViewport: Record<
    string,
    { tests_pass: 0 | 1; first_content_y_px: number; hard_defects: number }
  > = {};
  const ids = [...new Set(measured.cells.map((cell) => cell.viewport.id))].sort();
  for (const id of ids) {
    const mine = scoredCells.filter((cell) => cell.viewport.id === id);
    perViewport[id] = {
      tests_pass: measured.flows.some((flow) => flow.viewport === id && !flow.pass) ? 0 : 1,
      first_content_y_px: round2(mean(mine.map((cell) => firstContentY(cell.facts)))),
      hard_defects: defects.filter((defect) => defect.includes(`${id}/`)).length,
    };
  }
  const hard = defects.length > 0;
  return {
    chrome_score: hard ? 0 : round2(rawScore),
    mean_first_content_y_px: hard ? HARD_Y_PX : round2(rawY),
    hard_defects: defects,
    tests_pass: measured.flows.some((flow) => !flow.pass) ? 0 : 1,
    per_viewport: perViewport,
    raw: { chrome_score: round2(rawScore), mean_first_content_y_px: round2(rawY) },
    parts: {
      c1: round2(parts.c1),
      c2: round2(parts.c2),
      c3: round2(parts.c3),
      c4: round2(parts.c4),
      c5: round2(parts.c5),
      c6: round2(parts.c6),
      c7: round2(parts.c7),
    },
    cells: scoredCells.length,
    notes: measured.notes,
  };
};

/** Touch targets whose hit rects cross, unless one holds the other (a label around its box). */
export const overlapsOf = (
  targets: ReadonlyArray<{
    readonly label: string;
    readonly left?: number | undefined;
    readonly top?: number | undefined;
    readonly right?: number | undefined;
    readonly bottom?: number | undefined;
  }>,
): ReadonlyArray<string> => {
  const rects = targets.flatMap((target) =>
    target.left === undefined ||
    target.top === undefined ||
    target.right === undefined ||
    target.bottom === undefined
      ? []
      : [
          {
            label: target.label,
            left: target.left,
            top: target.top,
            right: target.right,
            bottom: target.bottom,
          },
        ],
  );
  const found: Array<string> = [];
  for (let first = 0; first < rects.length; first += 1) {
    for (let second = first + 1; second < rects.length; second += 1) {
      const a = rects[first];
      const b = rects[second];
      if (a === undefined || b === undefined) {
        continue;
      }
      const across = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const down = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      const holds = (x: typeof a, y: typeof a): boolean =>
        x.left <= y.left + 1 &&
        x.top <= y.top + 1 &&
        x.right >= y.right - 1 &&
        x.bottom >= y.bottom - 1;
      if (across > 2 && down > 2 && !holds(a, b) && !holds(b, a)) {
        found.push(`${a.label} x ${b.label}`);
      }
    }
  }
  return found;
};
