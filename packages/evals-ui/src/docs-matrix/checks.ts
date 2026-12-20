/**
 * Deterministic checks for the published-document eval matrix. Each check is a pure function of a
 * plain page measurement, so a test can inject a fault with no browser. `measure.ts` takes the
 * measurements from a real page.
 */
import { contrastRatio, isLargeText, parseColor } from "../checks.ts";
import type { ContrastSample, Outcome, TouchTarget } from "../checks.ts";
import type { CanonicalViewportType, ThemeIdType } from "../schema.ts";
import type {
  BehavioralBenchmarkSpecType,
  DocArchetypeIdType,
  DocAuditSummaryType,
  DocCheckResultType,
  DocFixtureType,
  DocPackIdType,
} from "./schema.ts";

export interface DocPageMeasure {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly scrollWidth: number;
  readonly clientWidth: number;
  /** The computed `background-color` of `<html>`, as `rgb(...)` or `rgba(...)`. */
  readonly htmlBackground: string;
  /** The computed `background-color` of `<body>`, as `rgb(...)` or `rgba(...)`. */
  readonly bodyBackground: string;
  /** The `theme-color` meta that applies to the theme under test, as written. */
  readonly themeColorMeta: string | null;
  /** The largest computed `padding-bottom` of `<body>` and `<main>` in px. */
  readonly safeBottomPx: number;
  readonly contrast: ReadonlyArray<ContrastSample>;
  readonly touchTargets: ReadonlyArray<TouchTarget>;
  readonly platform?: string | undefined;
}

export interface DocPageLog {
  readonly consoleErrors: ReadonlyArray<string>;
  readonly pageErrors: ReadonlyArray<string>;
  readonly requestErrors: ReadonlyArray<string>;
}

export interface DocContrastThresholds {
  readonly normalText: number;
  readonly largeText: number;
}

export const DOC_CONTRAST_THRESHOLDS: DocContrastThresholds = {
  normalText: 4.5,
  largeText: 3.0,
};
export const DOC_TOUCH_TARGET_PX = 44;
export const DOC_SAFE_BOTTOM_PX = 64;

const ok = (detail: string): Outcome => ({ pass: true, detail });
const fail = (detail: string): Outcome => ({ pass: false, detail });
const round = (value: number): number => Math.round(value * 100) / 100;

/** No horizontal scroll: the layout fits both its container and the planned viewport width. */
export const checkDocOverflow = (
  measure: DocPageMeasure,
  plannedWidth: number = measure.viewport.width,
): Outcome => {
  if (measure.clientWidth > plannedWidth + 1) {
    return fail(`clientWidth ${measure.clientWidth} > viewport ${plannedWidth}`);
  }
  if (measure.scrollWidth > plannedWidth + 1) {
    return fail(`scrollWidth ${measure.scrollWidth} > viewport ${plannedWidth}`);
  }
  return measure.scrollWidth > measure.clientWidth + 1
    ? fail(`scrollWidth ${measure.scrollWidth} > clientWidth ${measure.clientWidth}`)
    : ok(`scrollWidth ${measure.scrollWidth} fits ${plannedWidth}`);
};

/** WCAG AA contrast for every sampled text run: 4.5 normal, 3 large. */
export const checkDocContrast = (
  measure: DocPageMeasure,
  thresholds: DocContrastThresholds = DOC_CONTRAST_THRESHOLDS,
): Outcome => {
  const low: Array<string> = [];
  let lowest = Number.POSITIVE_INFINITY;
  for (const sample of measure.contrast) {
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
  return low.length > 0
    ? fail(`${low.length} low: ${low.slice(0, 3).join("; ")}`)
    : ok(
        `${measure.contrast.length} samples, lowest ${Number.isFinite(lowest) ? round(lowest) : "n/a"}`,
      );
};

const undersized = (
  targets: ReadonlyArray<TouchTarget>,
  minimum: number,
): ReadonlyArray<TouchTarget> =>
  targets.filter((target) => target.width < minimum - 0.5 || target.height < minimum - 0.5);

/** Every visible control is at least `minimum` px in both directions. */
export const checkDocTouchTargets = (
  measure: DocPageMeasure,
  minimum: number = DOC_TOUCH_TARGET_PX,
): Outcome => {
  const small = undersized(measure.touchTargets, minimum);
  return small.length > 0
    ? fail(
        `${small.length} of ${measure.touchTargets.length} under ${minimum}px: ` +
          small
            .slice(0, 3)
            .map(
              (target) =>
                `"${target.label.slice(0, 20)}" ${round(target.width)}x${round(target.height)}`,
            )
            .join("; "),
      )
    : ok(`${measure.touchTargets.length} targets, all ${minimum}px or more`);
};

/**
 * Safari's floating URL pill: the page leaves at least `minimum` px under its content, and the
 * `<html>` background is opaque so the side strip and overscroll match the page.
 */
export const checkDocSafeBottom = (
  measure: DocPageMeasure,
  minimum: number = DOC_SAFE_BOTTOM_PX,
): Outcome => {
  const problems: Array<string> = [];
  if (measure.safeBottomPx < minimum - 0.5) {
    problems.push(`bottom padding ${round(measure.safeBottomPx)}px, want ${minimum} or more`);
  }
  const html = parseColor(measure.htmlBackground);
  if (html === undefined || html.a < 0.99) {
    problems.push(`<html> background ${measure.htmlBackground} is not opaque`);
  }
  return problems.length > 0
    ? fail(problems.join("; "))
    : ok(`bottom padding ${round(measure.safeBottomPx)}px; html background opaque`);
};

const hex = (color: { readonly r: number; readonly g: number; readonly b: number }): string =>
  `#${[color.r, color.g, color.b]
    .map((part) => Math.round(part).toString(16).padStart(2, "0"))
    .join("")}`;

/** The `theme-color` meta matches the effective page background for the theme under test. */
export const checkDocThemeColor = (measure: DocPageMeasure, theme: ThemeIdType): Outcome => {
  if (measure.themeColorMeta === null) {
    return fail(`no theme-color meta for ${theme}`);
  }
  const meta = parseColor(measure.themeColorMeta);
  if (meta === undefined) {
    return fail(`cannot read theme-color meta ${measure.themeColorMeta}`);
  }
  const html = parseColor(measure.htmlBackground);
  const background =
    html !== undefined && html.a > 0.999 ? html : parseColor(measure.bodyBackground);
  if (background === undefined) {
    return fail(
      `cannot read colors: meta ${measure.themeColorMeta}, page ${measure.htmlBackground}`,
    );
  }
  const drift = Math.max(
    Math.abs(meta.r - background.r),
    Math.abs(meta.g - background.g),
    Math.abs(meta.b - background.b),
  );
  return drift <= 2
    ? ok(`${hex(meta)} matches the ${theme} page ${hex(background)}`)
    : fail(`meta ${hex(meta)} differs from ${theme} page ${hex(background)}`);
};

/** No console error, page error or failed request. */
export const checkDocConsoleClean = (log: DocPageLog): Outcome => {
  const all = [...log.consoleErrors, ...log.pageErrors, ...log.requestErrors];
  return all.length > 0
    ? fail(`${all.length}: ${all.slice(0, 2).join(" | ").slice(0, 160)}`)
    : ok("no console error, page error or failed request");
};

export interface DocCheckPlan {
  readonly fixture: DocFixtureType["id"];
  readonly pack: DocPackIdType;
  readonly archetype: DocArchetypeIdType;
  readonly viewport: CanonicalViewportType;
  readonly theme: ThemeIdType;
}

/** Run every check that applies to one fixture, viewport and theme cell. */
export const runDocChecks = (
  plan: DocCheckPlan,
  measure: DocPageMeasure,
  log: DocPageLog,
): ReadonlyArray<DocCheckResultType> => {
  const checks: Array<{ readonly check: DocCheckResultType["check"]; readonly outcome: Outcome }> =
    [
      { check: "overflow", outcome: checkDocOverflow(measure, plan.viewport.width) },
      { check: "contrast", outcome: checkDocContrast(measure) },
      { check: "safe-bottom", outcome: checkDocSafeBottom(measure) },
      { check: "theme-color", outcome: checkDocThemeColor(measure, plan.theme) },
      { check: "console-clean", outcome: checkDocConsoleClean(log) },
    ];
  if (plan.viewport.hasTouch) {
    checks.push({ check: "touch-targets", outcome: checkDocTouchTargets(measure) });
  }
  return checks.map(({ check, outcome }) => ({
    fixture: plan.fixture,
    pack: plan.pack,
    archetype: plan.archetype,
    viewport: plan.viewport.id,
    theme: plan.theme,
    check,
    pass: outcome.pass,
    detail: outcome.detail,
  }));
};

export const summarizeDocResults = (
  results: ReadonlyArray<DocCheckResultType>,
): DocAuditSummaryType => {
  const failed = results.filter((result) => !result.pass);
  const failedByCheck: Record<string, number> = {};
  for (const result of failed) {
    failedByCheck[result.check] = (failedByCheck[result.check] ?? 0) + 1;
  }
  return {
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.length,
    passRate: results.length === 0 ? 0 : (results.length - failed.length) / results.length,
    failedByCheck,
  };
};

// --- Behavioral benchmark contract ------------------------------------------------------------

interface HtmlTag {
  readonly tag: string;
  readonly attrs: ReadonlyMap<string, string>;
}

const TAG_PATTERN = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const ATTR_PATTERN = /([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const SCRIPT_PATTERN = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;

const parseAttrs = (raw: string): ReadonlyMap<string, string> => {
  const attrs = new Map<string, string>();
  for (const match of raw.matchAll(ATTR_PATTERN)) {
    const name = (match[1] ?? "").toLowerCase();
    if (name === "") {
      continue;
    }
    attrs.set(name, match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
};

const stripElementBodies = (html: string): string =>
  html
    .replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, "<script$1></script>")
    .replace(/<style\b([^>]*)>[\s\S]*?<\/style>/gi, "<style$1></style>");

const parseTags = (html: string): ReadonlyArray<HtmlTag> => {
  const tags: Array<HtmlTag> = [];
  for (const match of stripElementBodies(html).matchAll(TAG_PATTERN)) {
    tags.push({
      tag: (match[1] ?? "").toLowerCase(),
      attrs: parseAttrs(match[2] ?? ""),
    });
  }
  return tags;
};

const selectorMatches = (tag: HtmlTag, selector: string): boolean => {
  const text = selector.trim();
  if (text.startsWith("#")) {
    return tag.attrs.get("id") === text.slice(1);
  }
  if (text.startsWith(".")) {
    const classes = (tag.attrs.get("class") ?? "").split(/\s+/);
    return text
      .slice(1)
      .split(".")
      .every((name) => classes.includes(name));
  }
  if (text.startsWith("[") && text.endsWith("]")) {
    const body = text.slice(1, -1).trim();
    const at = body.indexOf("=");
    if (at < 0) {
      return tag.attrs.has(body.toLowerCase());
    }
    const name = body.slice(0, at).trim().toLowerCase();
    const expected = body
      .slice(at + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    return tag.attrs.get(name) === expected;
  }
  return tag.tag === text.toLowerCase();
};

const selectorPresent = (tags: ReadonlyArray<HtmlTag>, selector: string): boolean =>
  tags.some((tag) => selectorMatches(tag, selector));

const hasDatasetScript = (html: string, scriptId: string): boolean => {
  for (const match of html.matchAll(SCRIPT_PATTERN)) {
    const attrs = parseAttrs(match[1] ?? "");
    if (
      attrs.get("id") === scriptId &&
      (attrs.get("type") ?? "").toLowerCase() === "application/json" &&
      (match[2] ?? "").trim() !== ""
    ) {
      return true;
    }
  }
  return false;
};

const hasThemeSupport = (html: string, tags: ReadonlyArray<HtmlTag>): boolean => {
  if (/prefers-color-scheme/i.test(html)) {
    return true;
  }
  const dataThemes = /data-theme\s*=\s*["']?(light|dark)\b/gi;
  const seen = new Set<string>();
  for (const match of html.matchAll(dataThemes)) {
    seen.add((match[1] ?? "").toLowerCase());
  }
  if (seen.has("light") && seen.has("dark")) {
    return true;
  }
  const themeMetas = tags.filter((tag) => {
    if (tag.tag !== "meta" || (tag.attrs.get("name") ?? "").toLowerCase() !== "theme-color") {
      return false;
    }
    const media = (tag.attrs.get("media") ?? "").toLowerCase();
    return /prefers-color-scheme\s*:\s*(?:light|dark)/.test(media);
  });
  const themed = new Set(
    themeMetas.map((tag) => {
      const media = (tag.attrs.get("media") ?? "").toLowerCase();
      return media.includes("dark") ? "dark" : "light";
    }),
  );
  return themed.has("light") && themed.has("dark");
};

const hasNetworkReference = (html: string, tags: ReadonlyArray<HtmlTag>): boolean => {
  const networkAttrs = ["src", "srcset", "action", "poster", "data"];
  for (const tag of tags) {
    for (const name of networkAttrs) {
      const value = tag.attrs.get(name);
      if (value !== undefined && /^(?:https?:)?\/\//i.test(value.trim())) {
        return true;
      }
    }
    if (tag.tag === "link" || tag.tag === "base") {
      const href = tag.attrs.get("href");
      if (href !== undefined && /^(?:https?:)?\/\//i.test(href.trim())) {
        return true;
      }
    }
  }
  return /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b/i.test(html);
};

/** Static contract check of a behavioral benchmark HTML document. */
export const verifyBehavioralBenchmarkHtml = (
  html: string,
  spec: BehavioralBenchmarkSpecType,
): Outcome => {
  const problems: Array<string> = [];
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > spec.maxUncompressedBytes) {
    problems.push(`${bytes} bytes > ${spec.maxUncompressedBytes}`);
  }
  if (!hasDatasetScript(html, spec.datasetScriptId)) {
    problems.push(`missing inline JSON dataset #${spec.datasetScriptId}`);
  }
  const tags = parseTags(html);
  const selectors = [
    spec.canvasSelector,
    spec.accessibleFallbackSelector,
    ...spec.requiredControlSelectors,
  ];
  const missing = selectors.filter((selector) => !selectorPresent(tags, selector));
  if (missing.length > 0) {
    problems.push(`missing selectors: ${missing.join(", ")}`);
  }
  if (spec.keyboardBindings.length > 0) {
    if (!/keydown/i.test(html)) {
      problems.push("no keydown handler");
    }
    const absent = spec.keyboardBindings.filter((binding) => !html.includes(binding));
    if (absent.length > 0) {
      problems.push(`missing keyboard bindings: ${absent.join(", ")}`);
    }
  }
  if (spec.invariants.respectsReducedMotion && !/prefers-reduced-motion/i.test(html)) {
    problems.push("no prefers-reduced-motion handling");
  }
  if (spec.invariants.supportsLightAndDark && !hasThemeSupport(html, tags)) {
    problems.push("no light and dark theme support");
  }
  if (spec.invariants.zeroNetworkRequests && hasNetworkReference(html, tags)) {
    problems.push("external network reference or network API found");
  }
  return problems.length > 0
    ? fail(problems.slice(0, 3).join("; "))
    : ok(`${bytes} bytes, ${selectors.length} selectors, ${spec.keyboardBindings.length} keys`);
};
