/**
 * The pure half of the button evaluator. It holds the color math (composited Oklab ΔE, WCAG
 * contrast), the per-button predicates (hover, press, focus ring, transition band, disabled
 * prominence, touch target) and `scoreButtonEval`, which turns the measurements of every
 * viewport and theme cell into one score. Nothing here touches a browser or a file, so every
 * rule has an offline fault-injection test.
 *
 * The score is seven components, S1 to S7 (16, 20, 10, 14, 14, 16 and 10 points). Each cell
 * (viewport x theme) scores each component as the weighted share of the criteria that apply to
 * it. A cell total is the sum of its components minus 1.5 per hard defect (at most 25).
 * `button_craft_score` is the unweighted mean of the cell totals, on a 0 to 100 scale.
 * `button_defect_count` counts only hard defects. `static_guard_violations` is a separate scan
 * of the source and is not part of the score.
 */

// --- Color -------------------------------------------------------------------------------------

export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  /** 0 to 1. */
  readonly a: number;
}

export const rgb = (r: number, g: number, b: number, a = 1): Rgba => ({ r, g, b, a });
export const TRANSPARENT: Rgba = rgb(0, 0, 0, 0);

/** `top` over `bottom`. */
export const compositeOver = (top: Rgba, bottom: Rgba): Rgba => {
  const a = top.a + bottom.a * (1 - top.a);
  if (a <= 0) {
    return TRANSPARENT;
  }
  const mix = (t: number, b: number): number => (t * top.a + b * bottom.a * (1 - top.a)) / a;
  return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a };
};

const withAlpha = (color: Rgba, factor: number): Rgba => ({ ...color, a: color.a * factor });

const linear = (channel: number): number => {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};

/** WCAG relative luminance of an opaque color. */
export const luminance = (color: Rgba): number =>
  0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b);

/** WCAG contrast ratio of two opaque colors. */
export const contrastRatio = (first: Rgba, second: Rgba): number => {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};

/** Oklab of an opaque color. */
export const toOklab = (color: Rgba): readonly [number, number, number] => {
  const r = linear(color.r);
  const g = linear(color.g);
  const b = linear(color.b);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};

/** Euclidean distance in Oklab. About 0.02 is a just-noticeable difference. */
export const deltaE = (first: Rgba, second: Rgba): number => {
  const [l1, a1, b1] = toOklab(first);
  const [l2, a2, b2] = toOklab(second);
  return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
};

// --- Measurements ------------------------------------------------------------------------------

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** What the page says about one button in one state. */
export interface StateSnap {
  readonly bg: Rgba;
  readonly color: Rgba;
  readonly borderColor: Rgba;
  readonly borderWidth: number;
  readonly opacity: number;
  readonly boxShadow: string;
  readonly transform: string;
  readonly translate: string;
  readonly scale: string;
  readonly outlineStyle: string;
  readonly outlineWidth: number;
  readonly outlineOffset: number;
  readonly outlineColor: Rgba;
  /** The backgrounds of the ancestors, nearest first. The button itself is not in it. */
  readonly backdrop: ReadonlyArray<Rgba>;
  readonly focusVisible: boolean;
}

export type ButtonFamily =
  | "button"
  | "icon"
  | "trigger"
  | "chip"
  | "tag-remove"
  | "choice"
  | "segmented"
  | "toggle"
  | "toast"
  | "link-row"
  | "bar"
  | "other";

/** What the interaction probe learned about a representative button. */
export interface Probe {
  /** `undefined`: the device has no fine pointer, or the button is disabled and unreachable. */
  readonly hover: StateSnap | undefined;
  readonly active: StateSnap | undefined;
  readonly focus: StateSnap | undefined;
  /** The padding boxes of the ancestors that clip overflow. */
  readonly clips: ReadonlyArray<Rect>;
  /** With `aria-pressed` flipped by the probe. */
  readonly pressedFlip: StateSnap | undefined;
  /** The horizontal shift of the content when `aria-pressed` flips, in px. */
  readonly pressedShift: number | undefined;
  /** With `data-popup-open` set by the probe. */
  readonly popupOpen: StateSnap | undefined;
  /** The same button in forced-colors mode. */
  readonly forcedFocusOutline: number | undefined;
}

export interface ButtonRecord {
  readonly surface: string;
  readonly overlay: string | undefined;
  readonly family: ButtonFamily;
  readonly variant: string;
  readonly size: string;
  readonly tag: string;
  readonly label: string;
  readonly rect: Rect;
  /** The pointer hit box: the rect plus a touch-only `::after` expansion. */
  readonly hit: { readonly w: number; readonly h: number };
  readonly disabled: boolean;
  readonly loading: boolean;
  readonly pressed: "true" | "false" | undefined;
  readonly popup: boolean;
  readonly inRow: boolean;
  readonly touchAction: string;
  readonly userSelect: string;
  readonly cursor: string;
  readonly padding: {
    readonly l: number;
    readonly r: number;
    readonly t: number;
    readonly b: number;
  };
  readonly fontSize: number;
  readonly fontWeight: number;
  readonly lineHeight: string;
  readonly borderRadius: string;
  readonly hasChrome: boolean;
  readonly hasIcon: boolean;
  readonly hasLabel: boolean;
  /** Icon center minus text center, in px, for a button with both. */
  readonly iconDelta: number | undefined;
  readonly gap: number | undefined;
  readonly contained: boolean;
  readonly hasBusyIndicator: boolean;
  readonly transitionMs: number;
  readonly reduceTransitionMs: number;
  readonly forcedBorderVisible: boolean;
  readonly rest: StateSnap;
  readonly probe: Probe | undefined;
}

export interface LiveLoading {
  readonly surface: string;
  readonly pressed: boolean;
  readonly indicated: boolean;
}

/** Everything measured for one viewport and theme. */
export interface CellMeasurement {
  readonly viewport: {
    readonly id: string;
    readonly width: number;
    readonly hasTouch: boolean;
  };
  readonly theme: string;
  /** The page background, for a button with no opaque ancestor. */
  readonly canvas: Rgba;
  readonly buttons: ReadonlyArray<ButtonRecord>;
  readonly overflow: ReadonlyArray<{ readonly surface: string; readonly px: number }>;
  readonly inventory: Readonly<Record<string, number>>;
  readonly live: ReadonlyArray<LiveLoading>;
  readonly errors: ReadonlyArray<string>;
}

// --- Predicates --------------------------------------------------------------------------------

export const HOVER_MIN_DELTA = 0.02;
export const TEXT_MIN_DELTA = 0.04;

const backdropOf = (snap: StateSnap, canvas: Rgba): Rgba =>
  snap.backdrop.reduceRight<Rgba>((under, layer) => compositeOver(layer, under), canvas);

/** The composited surface of a button: its background over its backdrop, with its opacity. */
export const surfaceOf = (snap: StateSnap, canvas: Rgba): Rgba =>
  compositeOver(withAlpha(snap.bg, snap.opacity), backdropOf(snap, canvas));

/** The composited text color on that surface. */
export const textOf = (snap: StateSnap, canvas: Rgba): Rgba =>
  compositeOver(withAlpha(snap.color, snap.opacity), surfaceOf(snap, canvas));

export const textContrast = (snap: StateSnap, canvas: Rgba): number =>
  contrastRatio(textOf(snap, canvas), surfaceOf(snap, canvas));

/**
 * How much a button stands out from what is behind it: the larger of its fill and its border,
 * as Oklab ΔE against the backdrop.
 */
export const prominence = (snap: StateSnap, canvas: Rgba): number => {
  const backdrop = backdropOf(snap, canvas);
  const fill = deltaE(surfaceOf(snap, canvas), backdrop);
  const border =
    snap.borderWidth > 0
      ? deltaE(compositeOver(withAlpha(snap.borderColor, snap.opacity), backdrop), backdrop)
      : 0;
  return Math.max(fill, border);
};

const hasTransform = (snap: StateSnap): boolean =>
  snap.transform !== "none" || snap.translate !== "none" || snap.scale !== "none";

/**
 * Does the hover state look different from rest? The hover fill is composited over the hovered
 * backdrop, so a ghost button on a hovered row that picks the row's own hover color scores 0.
 */
export const hoverVisible = (rest: StateSnap, hover: StateSnap, canvas: Rgba): boolean => {
  const backdrop = backdropOf(hover, canvas);
  const restOnBackdrop = compositeOver(withAlpha(rest.bg, rest.opacity), backdrop);
  const fill = deltaE(surfaceOf(hover, canvas), restOnBackdrop);
  const border =
    hover.borderWidth > 0
      ? deltaE(
          compositeOver(withAlpha(hover.borderColor, hover.opacity), backdrop),
          compositeOver(withAlpha(rest.borderColor, rest.opacity), backdrop),
        )
      : 0;
  const text = deltaE(textOf(hover, canvas), compositeOver(rest.color, restOnBackdrop));
  return (
    fill >= HOVER_MIN_DELTA ||
    border >= HOVER_MIN_DELTA ||
    text >= TEXT_MIN_DELTA ||
    hover.boxShadow !== rest.boxShadow ||
    hover.transform !== rest.transform
  );
};

/** Does the pressed state differ from the state before it? A transform, a fill change or a shadow change. */
export const activeVisible = (before: StateSnap, active: StateSnap, canvas: Rgba): boolean =>
  (hasTransform(active) &&
    (active.transform !== before.transform ||
      active.translate !== before.translate ||
      active.scale !== before.scale)) ||
  deltaE(surfaceOf(active, canvas), surfaceOf(before, canvas)) >= HOVER_MIN_DELTA ||
  active.boxShadow !== before.boxShadow;

/** A state set by an attribute (`aria-pressed`, `data-popup-open`) must differ from rest. */
export const stateVisible = (rest: StateSnap, state: StateSnap, canvas: Rgba): boolean =>
  deltaE(surfaceOf(state, canvas), surfaceOf(rest, canvas)) >= HOVER_MIN_DELTA ||
  (state.borderWidth > 0 && deltaE(state.borderColor, rest.borderColor) >= HOVER_MIN_DELTA) ||
  deltaE(textOf(state, canvas), textOf(rest, canvas)) >= TEXT_MIN_DELTA ||
  state.boxShadow !== rest.boxShadow;

export interface Ring {
  readonly kind: "outline" | "shadow" | "none";
  /** The visible thickness in px. */
  readonly thickness: number;
  /** How far the ring reaches beyond the border box, in px. */
  readonly extent: number;
  readonly color: Rgba;
}

const NO_RING: Ring = { kind: "none", thickness: 0, extent: 0, color: TRANSPARENT };

const parseColorToken = (token: string): Rgba | undefined => {
  const match = /^rgba?\(([^)]+)\)$/.exec(token);
  if (match === null) {
    return undefined;
  }
  const parts = (match[1] ?? "").split(/[\s,/]+/).filter((part) => part !== "");
  const [r, g, b, a] = parts.map(Number);
  return r === undefined || g === undefined || b === undefined || [r, g, b].some(Number.isNaN)
    ? undefined
    : rgb(r, g, b, a === undefined || Number.isNaN(a) ? 1 : a);
};

/** The widest non-inset ring in a computed `box-shadow`: no blur, no offset, a spread. */
export const parseShadowRing = (shadow: string): Ring => {
  if (shadow === "none" || shadow === "") {
    return NO_RING;
  }
  let best: Ring = NO_RING;
  for (const layer of shadow.split(/,(?![^(]*\))/)) {
    const text = layer.trim();
    if (text.includes("inset")) {
      continue;
    }
    const color = /rgba?\([^)]*\)/.exec(text)?.[0];
    const rest = text.replace(/rgba?\([^)]*\)/, "").trim();
    const numbers = (rest.match(/-?[\d.]+px/g) ?? []).map((token) => Number.parseFloat(token));
    const [x = 0, y = 0, blur = 0, spread = 0] = numbers;
    const parsed = color === undefined ? undefined : parseColorToken(color);
    if (parsed === undefined || parsed.a === 0 || spread <= 0) {
      continue;
    }
    if (spread > best.thickness) {
      best = {
        kind: "shadow",
        thickness: spread,
        extent: spread + Math.max(Math.abs(x), Math.abs(y)) + blur,
        color: parsed,
      };
    }
  }
  return best;
};

/** The focus ring of a focused button: its outline, else its shadow ring. */
export const ringOf = (snap: StateSnap): Ring => {
  if (snap.outlineStyle !== "none" && snap.outlineWidth > 0 && snap.outlineColor.a > 0) {
    return {
      kind: "outline",
      thickness: snap.outlineWidth,
      extent: Math.max(0, snap.outlineWidth + snap.outlineOffset),
      color: snap.outlineColor,
    };
  }
  return parseShadowRing(snap.boxShadow);
};

/**
 * Is the ring cut off? The ring reaches `extent` px beyond the button. An ancestor that clips
 * overflow cuts it when its padding box does not contain the grown rect.
 */
export const ringClipped = (
  rect: Rect,
  extent: number,
  clips: ReadonlyArray<Rect>,
  tolerance = 0.5,
): boolean =>
  extent > 0 &&
  clips.some(
    (clip) =>
      rect.x - extent < clip.x - tolerance ||
      rect.y - extent < clip.y - tolerance ||
      rect.x + rect.w + extent > clip.x + clip.w + tolerance ||
      rect.y + rect.h + extent > clip.y + clip.h + tolerance,
  );

export const BAND_MIN_MS = 80;
export const BAND_MAX_MS = 250;

/** A transition runs 80 to 250 ms. With reduced motion it is 0 ms. */
export const transitionBandOk = (ms: number, reduced: boolean): boolean =>
  reduced ? ms === 0 : ms >= BAND_MIN_MS && ms <= BAND_MAX_MS;

/** A disabled button must not stand out more than its enabled twin. */
export const disabledInverted = (enabled: StateSnap, disabled: StateSnap, canvas: Rgba): boolean =>
  prominence(disabled, canvas) > prominence(enabled, canvas) + 0.005;

/** `.pb-icon-button` has no padding. A size rule with more specificity gives it some. */
export const iconButtonPaddingBug = (padding: ButtonRecord["padding"]): boolean =>
  padding.l !== 0 || padding.r !== 0;

export const COMMAND_TRIGGER_PADDING = 12;
export const commandTriggerPaddingBug = (padding: ButtonRecord["padding"]): boolean =>
  padding.l !== COMMAND_TRIGGER_PADDING;

export const TOUCH_MIN_PX = 44;
export const POINTER_MIN_PX = 24;

/** The shorter side of the hit box is under the minimum for the device. */
export const targetTooSmall = (hit: ButtonRecord["hit"], touch: boolean): boolean =>
  Math.min(hit.w, hit.h) < (touch ? TOUCH_MIN_PX : POINTER_MIN_PX) - 0.5;

/** WCAG AA: 4.5 for text under 18 px (or 14 px bold), else 3. */
export const contrastMin = (
  record: Pick<ButtonRecord, "fontSize" | "fontWeight" | "hasLabel">,
): number =>
  !record.hasLabel ||
  record.fontSize >= 24 ||
  (record.fontSize >= 18.66 && record.fontWeight >= 700)
    ? 3
    : 4.5;

// --- Defects -----------------------------------------------------------------------------------

export type DefectKind =
  | "touch-target"
  | "text-contrast"
  | "clipped-focus-ring"
  | "horizontal-overflow"
  | "text-containment"
  | "mobile-chrome"
  | "inventory-drop";

export interface Defect {
  readonly kind: DefectKind;
  readonly surface: string;
  readonly viewport: string;
  readonly theme: string;
  readonly label: string;
  readonly detail: string;
}

const name = (record: ButtonRecord): string =>
  `${record.tag}.${record.family}${record.variant === "" ? "" : `[${record.variant}/${record.size}]`} "${record.label}"`;

/** The hard defects of a cell. A touch target is a defect only on a touch device. */
export const hardDefects = (
  cell: CellMeasurement,
  floors: Readonly<Record<string, number>> = {},
): ReadonlyArray<Defect> => {
  const defects: Array<Defect> = [];
  const at = (kind: DefectKind, surface: string, label: string, detail: string): void => {
    defects.push({ kind, surface, viewport: cell.viewport.id, theme: cell.theme, label, detail });
  };
  for (const record of cell.buttons) {
    if (cell.viewport.hasTouch && targetTooSmall(record.hit, true)) {
      at(
        "touch-target",
        record.surface,
        name(record),
        `${record.hit.w.toFixed(0)}x${record.hit.h.toFixed(0)} under ${TOUCH_MIN_PX}px`,
      );
    }
    if (
      !record.disabled &&
      (record.hasLabel || record.hasIcon) &&
      textContrast(record.rest, cell.canvas) < contrastMin(record)
    ) {
      at(
        "text-contrast",
        record.surface,
        name(record),
        `${textContrast(record.rest, cell.canvas).toFixed(2)}:1 under ${contrastMin(record)}:1`,
      );
    }
    const focus = record.probe?.focus;
    if (focus !== undefined && record.probe !== undefined) {
      const ring = ringOf(focus);
      if (ringClipped(record.rect, ring.extent, record.probe.clips)) {
        at("clipped-focus-ring", record.surface, name(record), `${ring.extent}px ring is cut off`);
      }
    }
    if (!record.contained) {
      at("text-containment", record.surface, name(record), "text spills out of the button box");
    }
    if (
      cell.viewport.width < 768 &&
      (record.label.includes("trigger") || record.family === "trigger") &&
      record.hasChrome
    ) {
      at("mobile-chrome", record.surface, name(record), "bordered chrome under 768px");
    }
  }
  for (const entry of cell.overflow) {
    at("horizontal-overflow", entry.surface, entry.surface, `${entry.px}px past the viewport`);
  }
  for (const [surface, count] of Object.entries(cell.inventory)) {
    const floor = floors[`${surface}/${cell.viewport.id}`] ?? 0;
    if (count < floor) {
      at("inventory-drop", surface, surface, `${count} buttons, floor ${floor}`);
    }
  }
  return defects;
};

// --- Score -------------------------------------------------------------------------------------

export interface Criterion {
  readonly id: string;
  readonly weight: number;
  readonly pass: number;
  readonly total: number;
}

const criterion = <T>(
  id: string,
  weight: number,
  items: ReadonlyArray<T>,
  test: (item: T) => boolean,
): Criterion => ({
  id,
  weight,
  total: items.length,
  pass: items.filter(test).length,
});

/** The weighted share of the criteria that apply, times `max`. No applicable criterion: full marks. */
export const componentScore = (max: number, criteria: ReadonlyArray<Criterion>): number => {
  const live = criteria.filter((entry) => entry.total > 0);
  const weight = live.reduce((sum, entry) => sum + entry.weight, 0);
  if (weight === 0) {
    return max;
  }
  return (
    (max * live.reduce((sum, entry) => sum + (entry.weight * entry.pass) / entry.total, 0)) / weight
  );
};

export const COMPONENT_MAX = { S1: 16, S2: 20, S3: 10, S4: 14, S5: 14, S6: 16, S7: 10 } as const;
export type ComponentId = keyof typeof COMPONENT_MAX;

const mode = (values: ReadonlyArray<number>): number | undefined => {
  const counts = new Map<number, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
};

const isSolid = (record: ButtonRecord): boolean =>
  (record.family === "button" || record.family === "icon") &&
  record.variant !== "ghost" &&
  !record.disabled;

interface CellScore {
  readonly components: Readonly<Record<ComponentId, number>>;
  readonly criteria: ReadonlyArray<Criterion>;
}

const scoreCell = (cell: CellMeasurement): CellScore => {
  const { canvas } = cell;
  const touch = cell.viewport.hasTouch;
  const buttons = cell.buttons;
  const enabled = buttons.filter((record) => !record.disabled);
  const probed = buttons.filter((record) => record.probe !== undefined);
  const probes = (record: ButtonRecord): Probe | undefined => record.probe;
  const all: Array<Criterion> = [];
  const add = (criteria: ReadonlyArray<Criterion>): ReadonlyArray<Criterion> => {
    all.push(...criteria);
    return criteria;
  };

  // S1: tactile surface and variant hierarchy.
  const bySurface = new Map<string, Array<ButtonRecord>>();
  for (const record of enabled.filter((entry) => entry.family === "button")) {
    bySurface.set(record.surface, [...(bySurface.get(record.surface) ?? []), record]);
  }
  const orderings: Array<boolean> = [];
  for (const group of bySurface.values()) {
    const level = (variant: string): number | undefined => {
      const members = group.filter((record) => record.variant === variant);
      return members.length === 0
        ? undefined
        : Math.max(...members.map((record) => prominence(record.rest, canvas)));
    };
    const primary = level("primary");
    const secondary = level("secondary");
    const ghost = level("ghost");
    if (primary !== undefined && secondary !== undefined) {
      orderings.push(primary > secondary + 0.02);
    }
    if (secondary !== undefined && ghost !== undefined) {
      orderings.push(secondary > ghost + 0.01);
    }
    if (primary !== undefined && ghost !== undefined) {
      orderings.push(primary > ghost + 0.02);
    }
  }
  const s1 = componentScore(
    COMPONENT_MAX.S1,
    add([
      criterion(
        "rest-affordance",
        6,
        buttons.filter(isSolid),
        (r) => prominence(r.rest, canvas) >= (r.variant === "primary" ? 0.2 : 0.08),
      ),
      criterion("variant-hierarchy", 5, orderings, (ok) => ok),
      criterion("depth", 5, buttons.filter(isSolid), (r) => r.rest.boxShadow !== "none"),
    ]),
  );

  // S2: interactive state choreography.
  const hovered = probed.filter((r) => !r.disabled && probes(r)?.hover !== undefined);
  const pressedProbes = probed.filter(
    (r) => r.pressed !== undefined && probes(r)?.pressedFlip !== undefined,
  );
  const popupProbes = probed.filter((r) => r.popup && probes(r)?.popupOpen !== undefined);
  const stateAttr = [
    ...pressedProbes.map((r) => stateVisible(r.rest, probes(r)?.pressedFlip ?? r.rest, canvas)),
    ...popupProbes.map((r) => stateVisible(r.rest, probes(r)?.popupOpen ?? r.rest, canvas)),
  ];
  const choices = probed.filter(
    (r) => r.family === "choice" && probes(r)?.pressedShift !== undefined,
  );
  const s2 = componentScore(
    COMPONENT_MAX.S2,
    add([
      criterion("hover", 6, hovered, (r) =>
        hoverVisible(r.rest, probes(r)?.hover ?? r.rest, canvas),
      ),
      criterion(
        "active",
        5,
        probed.filter((r) => !r.disabled && probes(r)?.active !== undefined),
        (r) => activeVisible(probes(r)?.hover ?? r.rest, probes(r)?.active ?? r.rest, canvas),
      ),
      criterion("transition", 3, enabled, (r) => transitionBandOk(r.transitionMs, false)),
      criterion("reduce-motion", 2, buttons, (r) => transitionBandOk(r.reduceTransitionMs, true)),
      criterion("state-attr", 3, stateAttr, (ok) => ok),
      criterion("choice-shift", 1, choices, (r) => Math.abs(probes(r)?.pressedShift ?? 0) < 0.5),
    ]),
  );

  // S3: disabled and loading integrity.
  const disabled = buttons.filter((r) => r.disabled && r.tag === "button");
  const twinOf = (record: ButtonRecord): ButtonRecord | undefined =>
    enabled.find(
      (other) =>
        other.surface === record.surface &&
        other.family === record.family &&
        other.variant === record.variant &&
        other.size === record.size &&
        !other.loading,
    ) ??
    enabled.find(
      (other) =>
        other.family === record.family &&
        other.variant === record.variant &&
        other.size === record.size &&
        !other.loading,
    );
  const loading = buttons.filter((r) => r.loading && r.tag === "button");
  const s3 = componentScore(
    COMPONENT_MAX.S3,
    add([
      criterion(
        "disabled-quiet",
        3,
        disabled.filter((r) => probes(r)?.hover !== undefined),
        (r) => !hoverVisible(r.rest, probes(r)?.hover ?? r.rest, canvas) && r.cursor !== "pointer",
      ),
      criterion(
        "disabled-prominence",
        3,
        disabled.filter((r) => twinOf(r) !== undefined),
        (r) => !disabledInverted((twinOf(r) ?? r).rest, r.rest, canvas),
      ),
      criterion("disabled-legible", 1, disabled, (r) => textContrast(r.rest, canvas) >= 2),
      criterion(
        "loading-indicator",
        2,
        [...loading.map((r) => r.hasBusyIndicator), ...cell.live.map((entry) => entry.indicated)],
        (ok) => ok,
      ),
      criterion(
        "loading-stable",
        1,
        loading.filter((r) => twinOf(r) !== undefined),
        (r) => Math.abs(r.rect.w - (twinOf(r)?.rect.w ?? r.rect.w)) <= 1,
      ),
    ]),
  );

  // S4: contrast and forced colors.
  const labeled = enabled.filter((r) => r.hasLabel || r.hasIcon);
  const s4 = componentScore(
    COMPONENT_MAX.S4,
    add([
      criterion("text-contrast", 5, labeled, (r) => textContrast(r.rest, canvas) >= contrastMin(r)),
      criterion(
        "hover-contrast",
        3,
        hovered,
        (r) => textContrast(probes(r)?.hover ?? r.rest, canvas) >= contrastMin(r),
      ),
      criterion(
        "ring-contrast",
        3,
        probed.filter((r) => probes(r)?.focus !== undefined),
        (r) => {
          const focus = probes(r)?.focus ?? r.rest;
          const ring = ringOf(focus);
          const against = backdropOf(focus, canvas);
          return (
            ring.kind !== "none" && contrastRatio(compositeOver(ring.color, against), against) >= 3
          );
        },
      ),
      criterion(
        "ring-unclipped",
        3,
        probed.filter((r) => probes(r)?.focus !== undefined),
        (r) =>
          !ringClipped(r.rect, ringOf(probes(r)?.focus ?? r.rest).extent, probes(r)?.clips ?? []),
      ),
      criterion(
        "forced-border",
        2,
        buttons.filter((r) => r.family === "button" || r.family === "icon"),
        (r) => r.forcedBorderVisible,
      ),
      criterion(
        "forced-focus",
        1,
        probed.filter((r) => probes(r)?.forcedFocusOutline !== undefined),
        (r) => (probes(r)?.forcedFocusOutline ?? 0) >= 2,
      ),
    ]),
  );

  // S5: geometry, optical alignment and specificity purity.
  const withBoth = buttons.filter((r) => r.iconDelta !== undefined);
  const gapModes = new Map<string, number | undefined>();
  for (const size of ["sm", "md", "lg"]) {
    gapModes.set(
      size,
      mode(withBoth.filter((r) => r.size === size && r.gap !== undefined).map((r) => r.gap ?? 0)),
    );
  }
  const pairs: Array<boolean> = [];
  const anchors = enabled.filter(
    (r) => r.family === "button" && (r.tag === "a" || r.tag === "button") && r.hasLabel,
  );
  for (const link of anchors.filter((r) => r.tag === "a")) {
    const twin = anchors.find(
      (r) =>
        r.tag === "button" &&
        r.variant === link.variant &&
        r.size === link.size &&
        r.padding.l === link.padding.l,
    );
    const alike = anchors.find(
      (r) => r.tag === "button" && r.variant === link.variant && r.size === link.size,
    );
    const other = twin ?? alike;
    if (other !== undefined) {
      pairs.push(
        other.rect.h === link.rect.h &&
          other.padding.l === link.padding.l &&
          other.padding.r === link.padding.r &&
          other.fontSize === link.fontSize &&
          other.fontWeight === link.fontWeight &&
          other.borderRadius === link.borderRadius &&
          other.lineHeight === link.lineHeight,
      );
    }
  }
  const s5 = componentScore(
    COMPONENT_MAX.S5,
    add([
      criterion("icon-center", 3, withBoth, (r) => Math.abs(r.iconDelta ?? 0) <= 1),
      criterion(
        "icon-gap",
        2,
        withBoth.filter((r) => r.gap !== undefined),
        (r) => r.gap === gapModes.get(r.size),
      ),
      criterion(
        "icon-padding",
        3,
        buttons.filter((r) => r.family === "icon" && r.tag === "button"),
        (r) => !iconButtonPaddingBug(r.padding),
      ),
      criterion(
        "command-padding",
        2,
        cell.viewport.width >= 768
          ? buttons.filter((r) => r.label.includes("command-trigger"))
          : [],
        (r) => !commandTriggerPaddingBug(r.padding),
      ),
      criterion("tag-parity", 2, pairs, (ok) => ok),
      criterion("containment", 2, buttons, (r) => r.contained),
    ]),
  );

  // S6: touch ergonomics and responsive discipline.
  const triggers = buttons.filter(
    (r) => r.label.includes("account-trigger") || r.label.includes("command-trigger"),
  );
  const s6 = componentScore(
    COMPONENT_MAX.S6,
    add([
      criterion("touch-target", 6, buttons, (r) => !targetTooSmall(r.hit, touch)),
      criterion("touch-action", 3, buttons, (r) => r.touchAction === "manipulation"),
      criterion("user-select", 2, buttons, (r) => r.userSelect === "none"),
      criterion("mobile-chrome", 2, cell.viewport.width < 768 ? triggers : [], (r) => !r.hasChrome),
      criterion(
        "no-overflow",
        3,
        Object.keys(cell.inventory),
        (surface) => !cell.overflow.some((entry) => entry.surface === surface),
      ),
    ]),
  );

  // S7: the reader bar and standalone page parity.
  const bar = buttons.filter((r) => r.family === "bar");
  const standalone = buttons.find(
    (r) => r.family === "button" && r.size === "md" && r.tag === "button",
  );
  const s7 = componentScore(
    COMPONENT_MAX.S7,
    add([
      criterion("bar-touch", 3, bar, (r) => !targetTooSmall(r.hit, touch)),
      criterion(
        "bar-ring",
        3,
        bar.filter((r) => probes(r)?.focus !== undefined),
        (r) => {
          const probe = probes(r);
          const focus = probe?.focus ?? r.rest;
          const ring = ringOf(focus);
          return (
            ring.thickness >= 2 &&
            !ringClipped(r.rect, ring.extent, probe?.clips ?? []) &&
            contrastRatio(
              compositeOver(ring.color, backdropOf(focus, canvas)),
              backdropOf(focus, canvas),
            ) >= 3
          );
        },
      ),
      criterion("bar-transition", 2, bar, (r) => transitionBandOk(r.transitionMs, false)),
      criterion(
        "bar-parity",
        2,
        standalone === undefined ? [] : bar,
        (r) => r.borderRadius === standalone?.borderRadius,
      ),
    ]),
  );

  return { components: { S1: s1, S2: s2, S3: s3, S4: s4, S5: s5, S6: s6, S7: s7 }, criteria: all };
};

// --- Static scan -------------------------------------------------------------------------------

export interface StaticScan {
  readonly violations: number;
  readonly details: ReadonlyArray<string>;
}

const COLOR_LITERAL = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(/g;
const BUTTON_SELECTOR =
  /\.pb-(?:button|icon-button|chip|tag-remove|star|choice|segmented|toast-action|toast-close|link-row|checkbox|tab)\b|\bbutton\b/;

/** The source files the static scan reads, relative to a checkout. */
export const STATIC_SCAN_FILES: ReadonlyArray<string> = [
  "packages/server/src/design-system/tokens.ts",
  "packages/server/src/design-system/components/toast.ts",
  "packages/server/src/ui/css.ts",
  "packages/core/src/chrome-assets.ts",
  "packages/server/src/ui/views.ts",
  "packages/server/src/ui/detail.ts",
  "packages/server/src/ui/share.ts",
  "packages/server/src/ui/connect.ts",
  "packages/server/src/ui/static.ts",
];

const BUTTON_COMPONENT = "design-system/components/button.ts";

/**
 * Count what a button rule must not contain: a hardcoded color in a button rule (a custom
 * property declaration is the token and is exempt), an orphaned `.pb-fav-head` rule, and a raw
 * `h.button.class("pb-button")` outside the button component.
 */
export const scanStatic = (files: Readonly<Record<string, string>>): StaticScan => {
  const details: Array<string> = [];
  let violations = 0;
  let favRules = 0;
  let favUses = 0;
  for (const [path, text] of Object.entries(files)) {
    for (const block of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = (block[1] ?? "").split(/[;`]/).pop()?.trim() ?? "";
      if (
        !BUTTON_SELECTOR.test(selector) ||
        /=>|\breturn\b|\bconst\b|\bfunction\b|\$\{/.test(selector) ||
        /^(?::root|\.bar\b|\[data-theme)/.test(selector)
      ) {
        continue;
      }
      for (const declaration of (block[2] ?? "").split(";")) {
        const line = declaration.trim();
        if (line === "" || line.startsWith("--")) {
          continue;
        }
        const literals = line.match(COLOR_LITERAL)?.length ?? 0;
        if (literals > 0) {
          violations += literals;
          details.push(
            `${path}: color literal in "${selector.slice(0, 60)}": ${line.slice(0, 60)}`,
          );
        }
      }
    }
    favRules += text.match(/\.pb-fav-head\b/g)?.length ?? 0;
    favUses += text.match(/(?<![.\w-])pb-fav-head\b/g)?.length ?? 0;
    if (!path.endsWith(BUTTON_COMPONENT)) {
      const raw = text.match(/\bh\.(?:button|a)\s*\.class\(\s*["'`]pb-button/g)?.length ?? 0;
      if (raw > 0) {
        violations += raw;
        details.push(`${path}: ${raw} raw pb-button element(s) outside the Button component`);
      }
    }
  }
  if (favRules > 0 && favUses === 0) {
    violations += favRules;
    details.push(`.pb-fav-head: ${favRules} orphaned rule(s) with no markup`);
  }
  return { violations, details };
};

// --- Report ------------------------------------------------------------------------------------

export interface CellReport {
  readonly viewport: string;
  readonly theme: string;
  readonly score: number;
  readonly components: Readonly<Record<ComponentId, number>>;
  readonly buttons: number;
}

export interface ButtonEvalScore {
  /** The mean cell total, 0 to 100. */
  readonly button_craft_score: number;
  readonly button_defect_count: number;
  readonly static_guard_violations: number;
  readonly S1: number;
  readonly S2: number;
  readonly S3: number;
  readonly S4: number;
  readonly S5: number;
  readonly S6: number;
  readonly S7: number;
  readonly cells: ReadonlyArray<CellReport>;
  /** Pass rate of each criterion over all cells, 0 to 1. */
  readonly criteria: Readonly<Record<string, number>>;
  readonly defectsByKind: Readonly<Record<string, number>>;
  readonly topDefects: ReadonlyArray<{ readonly defect: string; readonly count: number }>;
  readonly defects: ReadonlyArray<Defect>;
  readonly staticDetails: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
}

const round = (value: number, places = 2): number => {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
};

const mean = (values: ReadonlyArray<number>): number =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

export const DEFECT_COST = 1.5;
export const DEFECT_PENALTY_CAP = 25;

/** Each hard defect of a cell costs 1.5 points of its total, up to 25. */
export const defectPenalty = (count: number): number =>
  Math.min(DEFECT_PENALTY_CAP, count * DEFECT_COST);

export const scoreButtonEval = (
  measurements: ReadonlyArray<CellMeasurement>,
  staticScan: StaticScan,
  floors: Readonly<Record<string, number>> = {},
): ButtonEvalScore => {
  const scored = measurements.map((cell) => ({ cell, result: scoreCell(cell) }));
  const component = (id: ComponentId): number =>
    round(mean(scored.map((entry) => entry.result.components[id])));
  const cells = scored.map(({ cell, result }): CellReport => ({
    viewport: cell.viewport.id,
    theme: cell.theme,
    score: round(
      Math.max(
        0,
        Object.values(result.components).reduce((sum, value) => sum + value, 0) -
          defectPenalty(hardDefects(cell, floors).length),
      ),
    ),
    components: Object.fromEntries(
      Object.entries(result.components).map(([id, value]) => [id, round(value)]),
    ) as Readonly<Record<ComponentId, number>>,
    buttons: cell.buttons.length,
  }));
  const totals = new Map<string, { pass: number; total: number }>();
  for (const entry of scored) {
    for (const item of entry.result.criteria) {
      const seen = totals.get(item.id) ?? { pass: 0, total: 0 };
      totals.set(item.id, { pass: seen.pass + item.pass, total: seen.total + item.total });
    }
  }
  const defects = measurements.flatMap((cell) => hardDefects(cell, floors));
  const defectsByKind: Record<string, number> = {};
  const grouped = new Map<string, number>();
  for (const defect of defects) {
    defectsByKind[defect.kind] = (defectsByKind[defect.kind] ?? 0) + 1;
    const key = `${defect.kind} ${defect.surface} ${defect.label}`;
    grouped.set(key, (grouped.get(key) ?? 0) + 1);
  }
  return {
    button_craft_score: round(mean(cells.map((cell) => cell.score))),
    button_defect_count: defects.length,
    static_guard_violations: staticScan.violations,
    S1: component("S1"),
    S2: component("S2"),
    S3: component("S3"),
    S4: component("S4"),
    S5: component("S5"),
    S6: component("S6"),
    S7: component("S7"),
    cells,
    criteria: Object.fromEntries(
      [...totals.entries()].map(([id, { pass, total }]) => [
        id,
        total === 0 ? 1 : round(pass / total, 3),
      ]),
    ),
    defectsByKind,
    topDefects: [...grouped.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 24)
      .map(([defect, count]) => ({ defect, count })),
    defects,
    staticDetails: staticScan.details,
    errors: measurements.flatMap((cell) => cell.errors),
  };
};
