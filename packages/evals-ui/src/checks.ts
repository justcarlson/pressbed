/**
 * The deterministic checks. Each one is a pure function of a plain measurement, so a test can
 * inject a fault with no browser. `measure.ts` takes the measurements from a real page.
 *
 * A check returns `{ pass, detail }`. `detail` is one short line: what was measured, or what failed.
 */
import type { CheckIdType, RubricType, StateIdType, ThemeIdType } from "./schema.ts";

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Outcome {
  readonly pass: boolean;
  readonly detail: string;
}

const ok = (detail: string): Outcome => ({ pass: true, detail });
const fail = (detail: string): Outcome => ({ pass: false, detail });
const round = (value: number): number => Math.round(value * 100) / 100;

// --- Measurements ------------------------------------------------------------------------------

export interface RowAction {
  readonly label: string;
  readonly box: Box;
  readonly textHeight?: number | undefined;
  readonly lineHeight: number;
}

export interface RowGeometry {
  readonly id: string;
  /** The box of each plumb-line column in this row, or null when the row has no such column. */
  readonly columns: Readonly<Record<string, Box | null>>;
  readonly actions: ReadonlyArray<RowAction>;
}

export interface ContrastSample {
  readonly text: string;
  readonly fg: string;
  readonly bg: string;
  readonly fontPx: number;
  readonly bold: boolean;
}

export interface TouchTarget {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  /** The full hit rect in viewport pixels: the box united with its `::before` and `::after` hit areas. */
  readonly left?: number;
  readonly top?: number;
  readonly right?: number;
  readonly bottom?: number;
}

/** A visible read-only input, such as the share URL: how wide its text is against its box. */
export interface ReadonlyInput {
  readonly label: string;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  /** The computed `text-overflow`. */
  readonly textOverflow: string;
}

/** The open popup of an overlay state: dialog, drawer, menu, listbox or popover. */
export interface OverlayMeasure {
  readonly name: string;
  readonly visible: boolean;
  /** Viewport coordinates, not page coordinates. */
  readonly rect: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  };
  /** The popup, or a child of it, scrolls inside itself. */
  readonly scrollable: boolean;
  /** Controls and items inside the popup. `occluded` is true when another element covers the center. */
  readonly items: ReadonlyArray<{ readonly label: string; readonly occluded: boolean }>;
  readonly contrast: ReadonlyArray<ContrastSample>;
  readonly touchTargets: ReadonlyArray<TouchTarget>;
}

export interface ButtonMeasure {
  readonly label: string;
  /** A submit button inside a `<form action>`, or with its own `formaction`. */
  readonly formSubmit: boolean;
  /** It carries `popovertarget`, so the browser opens the popover with no script. */
  readonly popoverTarget: boolean;
}

export interface LinkMeasure {
  readonly label: string;
  /** The `href` attribute as written, or null when the link has none. */
  readonly href: string | null;
}

/** A rectangle by its four edges, in viewport coordinates. */
export interface Edges {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** A small text-bearing control (kbd, badge, pill, button) with the extent of its painted text. */
export interface TextBoxMeasure {
  readonly label: string;
  readonly tag: string;
  readonly isKbd: boolean;
  /** A `<kbd>` or `.pb-button`: its text must stay inside the box even when `overflow` clips. */
  readonly strict: boolean;
  readonly rect: Edges;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly overflowX: string;
  readonly textOverflow: string;
  /** The union of every non-empty text line box, or null when the element paints no text. */
  readonly text: Edges | null;
}

/** A visible child that pokes out of the header button or link that holds it. */
export interface HeaderEscape {
  readonly parent: string;
  readonly child: string;
  readonly by: number;
}

export interface TopbarAction {
  readonly label: string;
  /** The outer border box of the control. */
  readonly box: Edges;
  /** What a person sees: the box when the control has a fill or border, else its icon and text. */
  readonly visualRect: Edges;
  /** A `.pb-kbd` inside the control is painted. */
  readonly hasVisibleKbd: boolean;
}

export interface TopbarMeasure {
  readonly headerRect: Edges;
  readonly markGlyphRect: Edges | null;
  readonly firstCrumbRect: Edges | null;
  readonly actions: ReadonlyArray<TopbarAction>;
}

export interface PageMeasure {
  readonly viewport: { readonly width: number; readonly height: number };
  /** `html.js-ready`: the page hydrated, so script owns its controls. */
  readonly jsReady: boolean;
  readonly readonlyInputs: ReadonlyArray<ReadonlyInput>;
  readonly overlays: ReadonlyArray<OverlayMeasure>;
  readonly buttons: ReadonlyArray<ButtonMeasure>;
  readonly links: ReadonlyArray<LinkMeasure>;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  /** `#app` when the page hydrated into one, else `body`: the root that purity checks read. */
  readonly root: "app" | "body";
  readonly rows: ReadonlyArray<RowGeometry>;
  readonly rawSelects: number;
  readonly rawDetails: number;
  /** `.pb-tabular` elements whose computed `font-variant-numeric` has no `tabular-nums`. */
  readonly tabularMissing: number;
  readonly tabularTotal: number;
  readonly emptyCodes: number;
  readonly rawBytes: ReadonlyArray<string>;
  /** The `theme-color` meta that applies to the theme under test, as written. */
  readonly themeColorMeta: string | null;
  /** The computed page background, as `rgb(...)`. */
  readonly pageBackground: string;
  readonly contrast: ReadonlyArray<ContrastSample>;
  readonly touchTargets: ReadonlyArray<TouchTarget>;
  readonly textBoxes: ReadonlyArray<TextBoxMeasure>;
  readonly headerEscapes: ReadonlyArray<HeaderEscape>;
  /** Null when the page has no visible `.pb-header-bar`. */
  readonly topbar: TopbarMeasure | null;
  /** The computed `background-color` of `<html>`, as `rgb(...)`; `rgba(..., 0)` when transparent. */
  readonly htmlBackground: string;
  /** The computed `padding-bottom` of `.pb-shell` in px, or null when the page has no shell. */
  readonly shellPaddingBottom: number | null;
}

// --- Colors ------------------------------------------------------------------------------------

export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/** Parse `rgb()`, `rgba()`, `#rgb` or `#rrggbb`. Anything else is undefined. */
export const parseColor = (input: string): Rgba | undefined => {
  const text = input.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text)?.[1];
  if (hex !== undefined) {
    const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
    return {
      r: Number.parseInt(full.slice(0, 2), 16),
      g: Number.parseInt(full.slice(2, 4), 16),
      b: Number.parseInt(full.slice(4, 6), 16),
      a: 1,
    };
  }
  const match = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(
    text,
  );
  if (match === null) {
    return undefined;
  }
  const alpha = match[4];
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a:
      alpha === undefined
        ? 1
        : alpha.endsWith("%")
          ? Number.parseFloat(alpha) / 100
          : Number(alpha),
  };
};

/** Lay `top` over an opaque `bottom`. */
export const composite = (top: Rgba, bottom: Rgba): Rgba => ({
  r: top.r * top.a + bottom.r * (1 - top.a),
  g: top.g * top.a + bottom.g * (1 - top.a),
  b: top.b * top.a + bottom.b * (1 - top.a),
  a: 1,
});

const channel = (value: number): number => {
  const unit = value / 255;
  return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
};

export const luminance = (color: Rgba): number =>
  0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);

/** The WCAG contrast ratio of two colors. A translucent `fg` is laid over `bg` first. */
export const contrastRatio = (fg: Rgba, bg: Rgba): number => {
  const solidBg = composite(bg, { r: 255, g: 255, b: 255, a: 1 });
  const solidFg = composite(fg, solidBg);
  const a = luminance(solidFg);
  const b = luminance(solidBg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};

/** WCAG large text: 24 px, or 18.66 px and bold. */
export const isLargeText = (fontPx: number, bold: boolean): boolean =>
  fontPx >= 24 || (bold && fontPx >= 18.66);

// --- Checks ------------------------------------------------------------------------------------

/** No horizontal scroll: the page is no wider than the viewport. */
export const checkOverflow = (measure: PageMeasure): Outcome =>
  measure.scrollWidth > measure.clientWidth + 1
    ? fail(`scrollWidth ${measure.scrollWidth} > clientWidth ${measure.clientWidth}`)
    : ok(`scrollWidth ${measure.scrollWidth} fits ${measure.clientWidth}`);

/**
 * Plumb line: in each column, the left edge is the same in every row, within `tolerance` px.
 * Rows that lack the column are skipped. Under 2 rows there is nothing to compare.
 */
export const checkPlumbLine = (measure: PageMeasure, tolerance: number): Outcome => {
  const names = [...new Set(measure.rows.flatMap((row) => Object.keys(row.columns)))].sort();
  if (measure.rows.length < 2) {
    return ok("fewer than 2 rows: nothing to align");
  }
  const worst: Array<string> = [];
  let drift = 0;
  for (const name of names) {
    const lefts = measure.rows
      .map((row) => row.columns[name])
      .filter((box): box is Box => box !== null && box !== undefined)
      .map((box) => box.x);
    if (lefts.length < 2) {
      continue;
    }
    const spread = Math.max(...lefts) - Math.min(...lefts);
    drift = Math.max(drift, spread);
    if (spread > tolerance) {
      worst.push(`${name} ${round(spread)}px`);
    }
  }
  return worst.length > 0
    ? fail(`drift over ${tolerance}px: ${worst.join(", ")}`)
    : ok(`${names.length} columns within ${tolerance}px (max ${round(drift)}px)`);
};

/**
 * Row actions never wrap. No label breaks onto a second line, and from `stackBelow` px up every
 * action of a row sits on one line (the centers differ by at most 4 px).
 */
export const checkRowActionWrap = (measure: PageMeasure, stackBelow = 768): Outcome => {
  const broken: Array<string> = [];
  const sameLine = measure.viewport.width >= stackBelow;
  for (const row of measure.rows) {
    for (const action of row.actions) {
      const measured = action.textHeight ?? action.box.height;
      if (action.lineHeight > 0 && measured > action.lineHeight * 1.6) {
        broken.push(`${row.id}: "${action.label}" wraps (${round(measured)}px tall)`);
      }
    }
    if (sameLine && row.actions.length > 1) {
      const centers = row.actions.map((action) => action.box.y + action.box.height / 2);
      const spread = Math.max(...centers) - Math.min(...centers);
      if (spread > 4) {
        broken.push(`${row.id}: actions on ${round(spread)}px of height`);
      }
    }
  }
  return broken.length > 0
    ? fail(`${broken.length} wrapped: ${broken.slice(0, 3).join("; ")}`)
    : ok(`${measure.rows.length} rows, no wrap`);
};

export const checkNoRawSelect = (measure: PageMeasure): Outcome =>
  measure.rawSelects > 0
    ? fail(`${measure.rawSelects} raw <select> in ${measure.root}`)
    : ok(`no raw <select> in ${measure.root}`);

export const checkNoRawDetails = (measure: PageMeasure): Outcome =>
  measure.rawDetails > 0
    ? fail(`${measure.rawDetails} raw <details> in ${measure.root}`)
    : ok(`no raw <details> in ${measure.root}`);

export const checkTabularNums = (measure: PageMeasure): Outcome =>
  measure.tabularMissing > 0
    ? fail(`${measure.tabularMissing} of ${measure.tabularTotal} .pb-tabular lack tabular-nums`)
    : ok(`${measure.tabularTotal} .pb-tabular use tabular-nums`);

export const checkNoEmptyCode = (measure: PageMeasure): Outcome =>
  measure.emptyCodes > 0 ? fail(`${measure.emptyCodes} empty <code>`) : ok("no empty <code>");

/** A byte count of 4 or more digits must be humanized, as `62.5 KB`. */
export const RAW_BYTES = /\b\d{4,}\s+bytes\b/g;

export const findRawBytes = (text: string): ReadonlyArray<string> => text.match(RAW_BYTES) ?? [];

export const checkNoRawBytes = (measure: PageMeasure): Outcome =>
  measure.rawBytes.length > 0
    ? fail(`raw byte count: ${measure.rawBytes.slice(0, 3).join(", ")}`)
    : ok("no raw byte counts");

const hex = (color: Rgba): string =>
  `#${[color.r, color.g, color.b]
    .map((part) => Math.round(part).toString(16).padStart(2, "0"))
    .join("")}`;

/** The `theme-color` meta equals the page background, so the browser bar matches the page. */
export const checkThemeColor = (measure: PageMeasure, theme: ThemeIdType): Outcome => {
  if (measure.themeColorMeta === null) {
    return fail(`no theme-color meta for ${theme}`);
  }
  const meta = parseColor(measure.themeColorMeta);
  const page = parseColor(measure.pageBackground);
  if (meta === undefined || page === undefined) {
    return fail(
      `cannot read colors: meta ${measure.themeColorMeta}, page ${measure.pageBackground}`,
    );
  }
  const solid = composite(page, { r: 255, g: 255, b: 255, a: 1 });
  return hex(meta) === hex(solid)
    ? ok(`${hex(meta)} matches the ${theme} page`)
    : fail(`meta ${hex(meta)} differs from ${theme} page ${hex(solid)}`);
};

/** WCAG AA: 4.5 for normal text, 3 for large text. */
export const checkContrast = (
  measure: PageMeasure,
  thresholds: RubricType["thresholds"]["contrast"],
): Outcome => {
  const { low, lowest } = lowContrast(measure.contrast, thresholds);
  return low.length > 0
    ? fail(`${low.length} low: ${low.slice(0, 3).join("; ")}`)
    : ok(
        `${measure.contrast.length} samples, lowest ${Number.isFinite(lowest) ? round(lowest) : "n/a"}`,
      );
};

const lowContrast = (
  samples: ReadonlyArray<ContrastSample>,
  thresholds: RubricType["thresholds"]["contrast"],
): { readonly low: ReadonlyArray<string>; readonly lowest: number } => {
  const low: Array<string> = [];
  let lowest = Number.POSITIVE_INFINITY;
  for (const sample of samples) {
    const fg = parseColor(sample.fg);
    const bg = parseColor(sample.bg);
    if (fg === undefined || bg === undefined) {
      continue;
    }
    const ratio = contrastRatio(fg, bg);
    const need = isLargeText(sample.fontPx, sample.bold)
      ? thresholds.largeText
      : thresholds.normalText;
    lowest = Math.min(lowest, ratio);
    if (ratio < need) {
      low.push(`${round(ratio)} < ${need} "${sample.text.slice(0, 24)}"`);
    }
  }
  return { low, lowest };
};

const undersized = (
  targets: ReadonlyArray<TouchTarget>,
  minimum: number,
): ReadonlyArray<TouchTarget> =>
  targets.filter((target) => target.width < minimum - 0.5 || target.height < minimum - 0.5);

const describeTargets = (targets: ReadonlyArray<TouchTarget>): string =>
  targets
    .slice(0, 3)
    .map(
      (target) => `"${target.label.slice(0, 20)}" ${round(target.width)}x${round(target.height)}`,
    )
    .join("; ");

/** Touch targets are at least `minimum` px in both directions. */
export const checkTouchTargets = (measure: PageMeasure, minimum: number): Outcome => {
  const small = undersized(measure.touchTargets, minimum);
  return small.length > 0
    ? fail(
        `${small.length} of ${measure.touchTargets.length} under ${minimum}px: ${describeTargets(small)}`,
      )
    : ok(`${measure.touchTargets.length} targets, all ${minimum}px or more`);
};

// --- v2 checks: inputs, overlays, inert controls -----------------------------------------------

/** From this width up a viewport is "wide"; below it, "narrow" (folded-landscape counts as wide). */
export const WIDE_MIN_PX = 768;

export const isNarrowViewport = (width: number, viewportId: string): boolean =>
  width < WIDE_MIN_PX && viewportId !== "folded-landscape";

/**
 * A read-only URL input shows its text. On a wide viewport the whole text fits (no scroll). On a
 * narrow viewport it may overflow only when it ends in an ellipsis, so it never cuts mid-glyph.
 */
export const checkInputNotClipped = (measure: PageMeasure, viewportId: string): Outcome => {
  const narrow = isNarrowViewport(measure.viewport.width, viewportId);
  const clipped = measure.readonlyInputs.filter((input) =>
    input.scrollWidth > input.clientWidth + 1
      ? narrow
        ? input.textOverflow !== "ellipsis"
        : true
      : false,
  );
  return clipped.length > 0
    ? fail(
        `${clipped.length} clipped: ` +
          clipped
            .slice(0, 3)
            .map(
              (input) =>
                `"${input.label.slice(0, 24)}" ${input.scrollWidth}>${input.clientWidth}` +
                (narrow ? ` (text-overflow ${input.textOverflow})` : ""),
            )
            .join("; "),
      )
    : ok(`${measure.readonlyInputs.length} read-only inputs, none clipped`);
};

/**
 * The open popup of an overlay state is visible, inside the viewport (unless it scrolls inside
 * itself), unoccluded, readable, and on a touch viewport its targets are big enough.
 */
export const checkOverlayInViewport = (
  measure: PageMeasure,
  thresholds: RubricType["thresholds"],
  touch: boolean,
): Outcome => {
  const open = measure.overlays.filter((overlay) => overlay.visible);
  if (open.length === 0) {
    return fail("no open popup found in the state");
  }
  const problems: Array<string> = [];
  const slack = 1;
  for (const overlay of open) {
    const { left, top, right, bottom } = overlay.rect;
    const { width, height } = measure.viewport;
    const sidesOut = left < -slack || right > width + slack;
    // A top above the viewport cannot be scrolled to; a bottom below it can, when something scrolls.
    const endsOut = top < -slack || (bottom > height + slack && !overlay.scrollable);
    if (sidesOut || endsOut) {
      problems.push(
        `${overlay.name} outside viewport (${Math.round(left)},${Math.round(top)} to ${Math.round(right)},${Math.round(bottom)} in ${width}x${height})`,
      );
    }
    const covered = overlay.items.filter((item) => item.occluded);
    if (covered.length > 0) {
      problems.push(
        `${overlay.name}: ${covered.length} covered ("${covered[0]?.label.slice(0, 20) ?? ""}")`,
      );
    }
    const { low } = lowContrast(overlay.contrast, thresholds.contrast);
    if (low.length > 0) {
      problems.push(`${overlay.name}: ${low.length} low contrast (${low[0]})`);
    }
    if (touch) {
      const small = undersized(overlay.touchTargets, thresholds.touchTargetPx);
      if (small.length > 0) {
        problems.push(
          `${overlay.name}: ${small.length} touch targets under ${thresholds.touchTargetPx}px (${describeTargets(small)})`,
        );
      }
    }
  }
  return problems.length > 0
    ? fail(problems.slice(0, 3).join("; "))
    : ok(`${open.length} open popup, in view, clear, readable`);
};

/**
 * A static structural rule, with no click. Before script runs (no `html.js-ready`) a button works
 * only as a form submit or a `popovertarget`. On every page a link needs a real `href`.
 */
export const checkNoInertControls = (measure: PageMeasure): Outcome => {
  const problems: Array<string> = [];
  if (!measure.jsReady) {
    const dead = measure.buttons.filter((button) => !button.formSubmit && !button.popoverTarget);
    if (dead.length > 0) {
      problems.push(
        `${dead.length} inert button before hydration: ` +
          dead
            .slice(0, 3)
            .map((button) => `"${button.label.slice(0, 20)}"`)
            .join(", "),
      );
    }
  }
  const badLinks = measure.links.filter((link) => {
    const href = link.href?.trim() ?? "";
    return href === "" || href === "#" || href.toLowerCase().startsWith("javascript:");
  });
  if (badLinks.length > 0) {
    problems.push(
      `${badLinks.length} link with no real href: ` +
        badLinks
          .slice(0, 3)
          .map((link) => `"${link.label.slice(0, 20)}" href=${link.href ?? "none"}`)
          .join(", "),
    );
  }
  return problems.length > 0
    ? fail(problems.join("; "))
    : ok(`${measure.buttons.length} buttons, ${measure.links.length} links, none inert`);
};

// --- v3 checks: glyph containment, topbar, Safari chrome ---------------------------------------

/** Text may leave its box by this many px (sub-pixel rounding) before it counts as spill. */
const SPILL_PX = 1.5;

const spillOf = (rect: Edges, text: Edges): number =>
  Math.max(
    rect.left - text.left,
    text.right - rect.right,
    rect.top - text.top,
    text.bottom - rect.bottom,
  );

/**
 * Text stays inside the box that holds it. Every kbd, badge, tag, chip, pill, button and header
 * control is measured. A `⌘K` that spills past its pill border fails here.
 */
export const checkTextBoxContainment = (measure: PageMeasure): Outcome => {
  const problems: Array<string> = [];
  for (const item of measure.textBoxes) {
    const width = item.rect.right - item.rect.left;
    const height = item.rect.bottom - item.rect.top;
    if (item.text !== null && (item.overflowX === "visible" || item.strict)) {
      const spill = spillOf(item.rect, item.text);
      if (spill > SPILL_PX) {
        problems.push(`<${item.tag}> "${item.label}" text spills ${round(spill)}px past its box`);
      }
    }
    if (item.isKbd) {
      if (item.scrollWidth > item.clientWidth + 1) {
        problems.push(
          `<kbd> "${item.label}" scrollWidth ${item.scrollWidth} > ${item.clientWidth}`,
        );
      }
      if (width < 12 || height < 12) {
        problems.push(`<kbd> "${item.label}" is ${round(width)}x${round(height)}, under 12px`);
      }
    }
  }
  for (const escape of measure.headerEscapes) {
    problems.push(
      `header "${escape.parent}": child "${escape.child}" escapes by ${round(escape.by)}px`,
    );
  }
  return problems.length > 0
    ? fail(`${problems.length}: ${problems.slice(0, 3).join("; ")}`)
    : ok(`${measure.textBoxes.length} text boxes contain their text`);
};

const centerY = (rect: Edges): number => (rect.top + rect.bottom) / 2;

/** From this width up the header shows the search pill with its shortcut badge. */
export const TOPBAR_FULL_MIN_PX = 768;
/** From this width up the controls share one height. */
export const TOPBAR_DESKTOP_MIN_PX = 1025;

/**
 * The topbar is one balanced row. The brand sits close to the first crumb, every item shares a
 * center line, controls do not overlap or wrap, the right controls are spaced alike and the left
 * and right edge insets match. A phone shows no shortcut badge.
 */
export const checkTopbarLayout = (measure: PageMeasure): Outcome => {
  const bar = measure.topbar;
  if (bar === null) {
    return ok("no header bar on this page");
  }
  const problems: Array<string> = [];
  const width = measure.viewport.width;
  const { actions, markGlyphRect: mark, firstCrumbRect: crumb, headerRect } = bar;

  if (width < TOPBAR_FULL_MIN_PX) {
    const shown = actions.filter((action) => action.hasVisibleKbd);
    if (shown.length > 0) {
      problems.push(`shortcut badge visible on a ${width}px viewport ("${shown[0]?.label ?? ""}")`);
    }
  }
  if (mark !== null && crumb !== null) {
    const gap = crumb.left - mark.right;
    if (gap < 6 || gap > 20) {
      problems.push(`brand-to-crumb gap ${round(gap)}px, want 6 to 20`);
    }
  }
  const centers = [
    ...(mark === null ? [] : [centerY(mark)]),
    ...(crumb === null ? [] : [centerY(crumb)]),
    ...actions.map((action) => centerY(action.box)),
  ];
  if (centers.length > 1) {
    const spread = Math.max(...centers) - Math.min(...centers);
    if (spread > 3) {
      problems.push(`item centers differ by ${round(spread)}px, want 3 or less`);
    }
  }
  const byLeft = [...actions].sort((a, b) => a.box.left - b.box.left);
  for (let index = 1; index < byLeft.length; index += 1) {
    const prev = byLeft[index - 1];
    const next = byLeft[index];
    if (prev !== undefined && next !== undefined && next.box.left < prev.box.right - 1) {
      problems.push(
        `"${next.label}" overlaps "${prev.label}" by ${round(prev.box.right - next.box.left)}px`,
      );
    }
  }
  if (width >= TOPBAR_DESKTOP_MIN_PX && actions.length > 1) {
    const heights = actions.map((action) => action.box.bottom - action.box.top);
    const spread = Math.max(...heights) - Math.min(...heights);
    if (spread > 2) {
      problems.push(
        `control heights differ by ${round(spread)}px (${heights.map(round).join(", ")})`,
      );
    }
  }
  if (byLeft.length > 1) {
    const outer = byLeft
      .slice(1)
      .map((next, index) => next.box.left - (byLeft[index]?.box.right ?? 0));
    const visual = byLeft
      .slice(1)
      .map((next, index) => next.visualRect.left - (byLeft[index]?.visualRect.right ?? 0));
    const outerSpread = Math.max(...outer) - Math.min(...outer);
    if (outerSpread > 2) {
      problems.push(
        `outer gaps differ by ${round(outerSpread)}px (${outer.map(round).join(", ")})`,
      );
    }
    const visualSpread = Math.max(...visual) - Math.min(...visual);
    if (visual.some((gap) => gap < 6 || gap > 32) || visualSpread > 10) {
      problems.push(
        `visual gaps ${visual.map(round).join(", ")}px, want 6 to 32 within 10px of each other`,
      );
    }
  }
  if (mark !== null && actions.length > 0) {
    const right = Math.max(...actions.map((action) => action.visualRect.right));
    const leftInset = mark.left;
    const rightInset = width - right;
    if (Math.abs(rightInset - leftInset) > 5) {
      problems.push(`edge insets differ: left ${round(leftInset)}px, right ${round(rightInset)}px`);
    }
  }
  const limit = headerRect.bottom - headerRect.top + 1;
  const tall = [
    ...(mark === null ? [] : [{ name: "brand", height: mark.bottom - mark.top }]),
    ...(crumb === null ? [] : [{ name: "breadcrumb", height: crumb.bottom - crumb.top }]),
    ...actions.map((action) => ({
      name: action.label,
      height: action.box.bottom - action.box.top,
    })),
  ].filter((item) => item.height > limit);
  if (tall.length > 0) {
    problems.push(
      `"${tall[0]?.name ?? ""}" wraps: ${round(tall[0]?.height ?? 0)}px in a ${round(limit - 1)}px bar`,
    );
  }
  return problems.length > 0
    ? fail(`${problems.length}: ${problems.slice(0, 3).join("; ")}`)
    : ok(`${actions.length} controls aligned and balanced at ${width}px`);
};

/** The floating Safari URL pill needs this much room under the content. */
export const SAFE_BOTTOM_MIN_PX = 64;

/**
 * Safari's chrome: the `<html>` background equals `theme-color`, so the 84 pt side strip and the
 * overscroll area match the page, and a page with a shell leaves room for the floating URL pill.
 */
export const checkSafariSafeBottom = (measure: PageMeasure, theme: ThemeIdType): Outcome => {
  const problems: Array<string> = [];
  const meta = measure.themeColorMeta === null ? undefined : parseColor(measure.themeColorMeta);
  const html = parseColor(measure.htmlBackground);
  if (measure.themeColorMeta === null || meta === undefined) {
    problems.push(`no readable theme-color meta for ${theme}`);
  } else if (html === undefined || html.a < 0.999) {
    problems.push(
      `<html> background ${measure.htmlBackground} is not solid; theme-color is ${hex(meta)}`,
    );
  } else if (hex(meta) !== hex(html)) {
    problems.push(`<html> background ${hex(html)} differs from theme-color ${hex(meta)}`);
  }
  if (
    measure.shellPaddingBottom !== null &&
    measure.shellPaddingBottom < SAFE_BOTTOM_MIN_PX - 0.5
  ) {
    problems.push(
      `.pb-shell padding-bottom ${round(measure.shellPaddingBottom)}px, want ${SAFE_BOTTOM_MIN_PX} or more`,
    );
  }
  return problems.length > 0
    ? fail(problems.join("; "))
    : ok(
        `html matches theme-color; ${
          measure.shellPaddingBottom === null
            ? "no shell"
            : `shell clears ${round(measure.shellPaddingBottom)}px`
        }`,
      );
};

// --- Page console ------------------------------------------------------------------------------

export interface PageLog {
  readonly consoleErrors: ReadonlyArray<string>;
  readonly pageErrors: ReadonlyArray<string>;
  readonly httpErrors: ReadonlyArray<string>;
}

export const checkConsoleClean = (log: PageLog): Outcome => {
  const all = [...log.consoleErrors, ...log.pageErrors, ...log.httpErrors];
  return all.length > 0
    ? fail(`${all.length}: ${all.slice(0, 2).join(" | ").slice(0, 160)}`)
    : ok("no console error, page error or HTTP 400+");
};

// --- The set that runs on every capture --------------------------------------------------------

export interface CaptureCheck {
  readonly check: CheckIdType;
  readonly outcome: Outcome;
}

export interface CheckPlan {
  readonly rubric: RubricType;
  readonly theme: ThemeIdType;
  readonly viewportId: string;
  readonly surfaceId: string;
  /** `base` for the page at rest; any other id is an open-overlay state. */
  readonly state: StateIdType;
  readonly hydrated: boolean;
}

/** The viewports where touch targets count: every viewport with `hasTouch`. */
export const TOUCH_VIEWPORTS: ReadonlyArray<string> = [
  "tablet",
  "unfolded-landscape",
  "unfolded-portrait",
  "folded-landscape",
  "mobile",
  "folded-portrait",
  "compact",
];

/** Run every check that applies to one capture. */
export const runCaptureChecks = (
  plan: CheckPlan,
  measure: PageMeasure,
  log: PageLog,
): ReadonlyArray<CaptureCheck> => {
  const { thresholds } = plan.rubric;
  if (plan.state !== "base") {
    // An open overlay dims and covers the page, so the page-wide checks would read the backdrop.
    // The overlay's own contrast, touch targets and bounds are in `overlay-in-viewport`.
    return [
      { check: "overflow", outcome: checkOverflow(measure) },
      { check: "console-clean", outcome: checkConsoleClean(log) },
      { check: "input-not-clipped", outcome: checkInputNotClipped(measure, plan.viewportId) },
      { check: "no-inert-controls", outcome: checkNoInertControls(measure) },
      { check: "text-box-containment", outcome: checkTextBoxContainment(measure) },
      {
        check: "overlay-in-viewport",
        outcome: checkOverlayInViewport(
          measure,
          thresholds,
          TOUCH_VIEWPORTS.includes(plan.viewportId),
        ),
      },
    ];
  }
  const checks: Array<CaptureCheck> = [
    { check: "overflow", outcome: checkOverflow(measure) },
    { check: "console-clean", outcome: checkConsoleClean(log) },
    { check: "contrast", outcome: checkContrast(measure, thresholds.contrast) },
    { check: "theme-color", outcome: checkThemeColor(measure, plan.theme) },
    { check: "input-not-clipped", outcome: checkInputNotClipped(measure, plan.viewportId) },
    { check: "no-inert-controls", outcome: checkNoInertControls(measure) },
    { check: "text-box-containment", outcome: checkTextBoxContainment(measure) },
    { check: "topbar-layout", outcome: checkTopbarLayout(measure) },
    { check: "safari-safe-bottom", outcome: checkSafariSafeBottom(measure, plan.theme) },
  ];
  if (plan.surfaceId === "dashboard") {
    checks.push(
      { check: "plumb-line", outcome: checkPlumbLine(measure, thresholds.plumbLinePx) },
      { check: "row-action-wrap", outcome: checkRowActionWrap(measure) },
    );
  }
  if (plan.hydrated) {
    checks.push(
      { check: "no-raw-select", outcome: checkNoRawSelect(measure) },
      { check: "no-raw-details", outcome: checkNoRawDetails(measure) },
      { check: "tabular-nums", outcome: checkTabularNums(measure) },
      { check: "no-empty-code", outcome: checkNoEmptyCode(measure) },
      { check: "no-raw-bytes", outcome: checkNoRawBytes(measure) },
    );
  }
  if (TOUCH_VIEWPORTS.includes(plan.viewportId)) {
    checks.push({
      check: "touch-targets",
      outcome: checkTouchTargets(measure, thresholds.touchTargetPx),
    });
  }
  return checks;
};
