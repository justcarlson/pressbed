/**
 * The browser half of the dynamic-UI evaluator. `runDynamicEval` boots the seeded server (a child of
 * the candidate checkout), drives Chromium over 14 device cells (7 viewports x 2 themes) and 16
 * surfaces, and returns one `DynamicMeasurement` for `scoreDynamicUi`.
 *
 * Probes D1 to D8 run as small jobs. Each job opens its own browser context, so a pool of pages
 * works in parallel and one failed probe cannot spoil another. A probe that throws adds one line to
 * `errors` and leaves its samples out, which the score reads as a failed check.
 *
 * In-page functions are serialized by Playwright, so they cannot close over names from this file.
 */
/* oxlint-disable typescript/no-explicit-any, executor/prefer-effect-predicate, executor/no-double-cast, executor/no-unknown-error-message, executor/no-effect-escape-hatch, executor/no-try-catch-or-throw, executor/no-promise-catch, executor/no-redundant-primitive-cast, executor/no-raw-fetch -- Playwright, CDP and child-process boundary */
import { Effect, Schema } from "effect";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, CDPSession, Locator, Page } from "playwright-core";
import { REPO_ROOT, describe as describeError } from "../files.ts";
import {
  D3_VIEWPORTS,
  D4_VIEWPORTS,
  D5_VIEWPORTS,
  D6_VIEWPORTS,
  D7_VIEWPORTS,
  DYNAMIC_SURFACES,
  DYNAMIC_VIEWPORTS,
  THEMES,
  resolvePath,
} from "./matrix.ts";
import type { DynamicSurface, Session, Theme, ViewportSpec } from "./matrix.ts";
import { startDynamicEvalServer } from "./seed-extra.ts";
import type { DynamicEvalServer } from "./seed-extra.ts";
import { STATIC_SCAN_FILES, scanStatic } from "./score.ts";
import type {
  ChipSample,
  ContrastSample,
  ControlSample,
  DynamicMeasurement,
  OverflowSample,
  OverlayKind,
  OverlaySample,
  PickerSample,
  SafeSample,
  TabSample,
  TouchSample,
} from "./score.ts";
import { readFileSync } from "node:fs";

export class DynamicMeasureError extends Schema.TaggedError<DynamicMeasureError>()(
  "DynamicMeasureError",
  { message: Schema.String },
) {}

const THEME_COOKIE = "tailplan_theme";
const CONCURRENCY = 8;
const NAVIGATION_MS = 15_000;

export interface DynamicEvalOptions {
  readonly candidateDir?: string | undefined;
  /** Keep only the jobs whose label (`<viewport>/<theme>:<probe>`) contains this text. */
  readonly filter?: string | undefined;
  /** Write real-pixel screenshots of the key surfaces here. */
  readonly captureScreenshotsDir?: string | undefined;
  readonly viewports?: ReadonlyArray<ViewportSpec> | undefined;
  readonly themes?: ReadonlyArray<Theme> | undefined;
}

export interface DynamicEvalRun {
  readonly measurement: DynamicMeasurement;
  readonly screenshotCount: number;
}

// --- In-page functions -------------------------------------------------------------------------

const inspectTab = () => {
  const tab = document.querySelector<HTMLElement>('.pb-view-tab[aria-current="page"]');
  if (tab === null) {
    return { present: false, transparent: false, underlinePx: 0, matches: false };
  }
  const alphaOf = (color: string): number => {
    const channels = color.match(/[\d.]+/g);
    if (channels === null || channels.length < 4) {
      return color === "transparent" ? 0 : 1;
    }
    return Number(channels[3]);
  };
  const after = getComputedStyle(tab, "::after");
  const visible = after.content !== "none" && after.display !== "none";
  const underlinePx = visible ? Number.parseFloat(after.height) || 0 : 0;
  const probe = document.createElement("i");
  probe.style.color = "var(--foreground)";
  document.body.append(probe);
  const foreground = getComputedStyle(probe).color;
  probe.remove();
  return {
    present: true,
    transparent: alphaOf(getComputedStyle(tab).backgroundColor) === 0,
    underlinePx,
    matches: visible && underlinePx > 0 && after.backgroundColor === foreground,
  };
};

const inspectChips = () => {
  const shown = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const touch = matchMedia("(pointer: coarse)").matches;
  // The hit box: the box, plus an absolute `::before` or `::after` that extends it.
  const hitBox = (el: Element) => {
    const base = el.getBoundingClientRect();
    let left = base.left;
    let top = base.top;
    let right = base.right;
    let bottom = base.bottom;
    const host = el as HTMLElement;
    if (getComputedStyle(el).position !== "static" && host.clientWidth > 0) {
      const padLeft = base.left + host.clientLeft;
      const padTop = base.top + host.clientTop;
      for (const pseudo of ["::before", "::after"]) {
        const ps = getComputedStyle(el, pseudo);
        if (
          ps.content === "none" ||
          ps.content === "normal" ||
          ps.pointerEvents === "none" ||
          ps.position !== "absolute"
        ) {
          continue;
        }
        const num = (value: string): number => Number.parseFloat(value) || 0;
        const pl = padLeft + num(ps.left);
        const pt = padTop + num(ps.top);
        const pr = padLeft + host.clientWidth - num(ps.right);
        const pb = padTop + host.clientHeight - num(ps.bottom);
        if (pr - pl > 0 && pb - pt > 0) {
          left = Math.min(left, pl);
          top = Math.min(top, pt);
          right = Math.max(right, pr);
          bottom = Math.max(bottom, pb);
        }
      }
    }
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  };
  const chips = [...document.querySelectorAll(".pb-tag-chip")].filter(shown);
  const removes = [...document.querySelectorAll(".pb-tag-remove")].filter(shown);
  const boxes = removes.map(hitBox);
  let overlaps = 0;
  for (let a = 0; a < boxes.length; a += 1) {
    for (let b = a + 1; b < boxes.length; b += 1) {
      const x =
        Math.min(boxes[a]!.right, boxes[b]!.right) - Math.max(boxes[a]!.left, boxes[b]!.left);
      const y =
        Math.min(boxes[a]!.bottom, boxes[b]!.bottom) - Math.max(boxes[a]!.top, boxes[b]!.top);
      if (x > 0.5 && y > 0.5) {
        overlaps += 1;
      }
    }
  }
  const radiusOf = (el: Element): number => {
    const value = getComputedStyle(el).borderTopLeftRadius;
    return value.endsWith("%") ? 999 : Number.parseFloat(value) || 0;
  };
  const filterChips = [...document.querySelectorAll(".pb-chip")].filter(shown);
  const tones = new Map<string, Set<string>>();
  for (const badge of document.querySelectorAll(".pb-badge")) {
    if (!shown(badge)) {
      continue;
    }
    const tone = badge.getAttribute("data-tone") ?? "";
    const cs = getComputedStyle(badge);
    const look = `${cs.backgroundColor}|${cs.color}|${cs.borderTopColor}`;
    const set = tones.get(tone) ?? new Set<string>();
    set.add(look);
    tones.set(tone, set);
  }
  const looks = new Set<string>();
  for (const set of tones.values()) {
    for (const look of set) {
      looks.add(look);
    }
  }
  return {
    chipCount: chips.length,
    maxChipHeight: Math.max(0, ...chips.map((el) => el.getBoundingClientRect().height)),
    maxChipRadius: Math.max(0, ...chips.map(radiusOf)),
    removeCount: removes.length,
    removeSvgCount: removes.filter((el) => el.querySelector("svg") !== null).length,
    minRemoveWidth: boxes.length === 0 ? 0 : Math.min(...boxes.map((box) => box.width)),
    minRemoveHeight: boxes.length === 0 ? 0 : Math.min(...boxes.map((box) => box.height)),
    removeNeed: touch ? 44 : 24,
    removeOverlaps: overlaps,
    maxFilterChipHeight: Math.max(0, ...filterChips.map((el) => el.getBoundingClientRect().height)),
    badgeTones: tones.size,
    badgeDistinct: looks.size,
  };
};

const inspectOverflow = () => {
  const root = document.documentElement;
  return Math.max(
    0,
    root.scrollWidth - root.clientWidth,
    document.body.scrollWidth - root.clientWidth,
  );
};

const inspectContrast = () => {
  const parse = (value: string): ReadonlyArray<number> | null => {
    const srgb = value.match(
      /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/,
    );
    if (srgb !== null) {
      return [
        Number(srgb[1]) * 255,
        Number(srgb[2]) * 255,
        Number(srgb[3]) * 255,
        srgb[4] === undefined ? 1 : Number(srgb[4]),
      ];
    }
    const rgb = value.match(/^rgba?\(([^)]+)\)/);
    if (rgb === null) {
      return null;
    }
    const parts = (rgb[1] ?? "")
      .split(/[,\s/]+/)
      .filter(Boolean)
      .map(Number);
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts.length > 3 ? (parts[3] ?? 1) : 1];
  };
  const canvas = matchMedia("(prefers-color-scheme: dark)").matches
    ? [18, 18, 18]
    : [255, 255, 255];
  const backdrop = (el: Element): ReadonlyArray<number> => {
    const layers: Array<ReadonlyArray<number>> = [];
    for (let node: Element | null = el; node !== null; node = node.parentElement) {
      const color = parse(getComputedStyle(node).backgroundColor);
      if (color !== null && (color[3] ?? 1) > 0) {
        layers.push(color);
        if ((color[3] ?? 1) >= 0.99) {
          break;
        }
      }
    }
    let out = [...canvas];
    for (const layer of layers.reverse()) {
      const a = layer[3] ?? 1;
      out = [0, 1, 2].map((i) => (layer[i] ?? 0) * a + (out[i] ?? 0) * (1 - a));
    }
    return out;
  };
  const luminance = (c: ReadonlyArray<number>): number => {
    const lin = (v: number): number => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(c[0] ?? 0) + 0.7152 * lin(c[1] ?? 0) + 0.0722 * lin(c[2] ?? 0);
  };
  let total = 0;
  let failing = 0;
  let worst = "";
  let worstRatio = Number.POSITIVE_INFINITY;
  for (const el of document.querySelectorAll("body *")) {
    if (total >= 220) {
      break;
    }
    const tag = el.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "svg") {
      continue;
    }
    const own = [...el.childNodes].some(
      (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim().length > 0,
    );
    if (!own) {
      continue;
    }
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (
      r.width < 1 ||
      r.height < 1 ||
      cs.visibility === "hidden" ||
      el.matches('[disabled], [aria-disabled="true"], .pb-sr-only') ||
      el.closest(".pb-sr-only") !== null
    ) {
      continue;
    }
    const fg = parse(cs.color);
    if (fg === null) {
      continue;
    }
    const bg = backdrop(el);
    const a = fg[3] ?? 1;
    const mixed = [0, 1, 2].map((i) => (fg[i] ?? 0) * a + (bg[i] ?? 0) * (1 - a));
    const l1 = luminance(mixed);
    const l2 = luminance(bg);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    const size = Number.parseFloat(cs.fontSize);
    const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
    total += 1;
    if (ratio < (large ? 3 : 4.5)) {
      failing += 1;
      if (ratio < worstRatio) {
        worstRatio = ratio;
        worst = `${tag.toLowerCase()}.${String(el.className).split(/\s+/)[0] ?? ""} ${ratio.toFixed(2)}`;
      }
    }
  }
  return { total, failing, worst };
};

const overlayState = () => {
  const selectors = ".pb-menu, .pb-filter-panel, .pb-display-panel, .pb-account-panel, .pb-popover";
  let found: HTMLElement | null = null;
  for (const el of document.querySelectorAll<HTMLElement>(selectors)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden") {
      found = el;
      break;
    }
  }
  if (found === null) {
    return null;
  }
  const rect = found.getBoundingClientRect();
  const positioner = found.closest(".pb-positioner");
  const header = document.querySelector(".pb-header")?.getBoundingClientRect() ?? null;
  const overlapX =
    header === null ? 0 : Math.min(rect.right, header.right) - Math.max(rect.left, header.left);
  const overlapY =
    header === null ? 0 : Math.min(rect.bottom, header.bottom) - Math.max(rect.top, header.top);
  return {
    fixed: positioner !== null && getComputedStyle(positioner).position === "fixed",
    intersectsHeader: overlapX > 1 && overlapY > 1,
    inViewport:
      rect.left >= -0.5 &&
      rect.top >= -0.5 &&
      rect.right <= innerWidth + 0.5 &&
      rect.bottom <= innerHeight + 0.5,
  };
};

const pickerGeometry = (scope: string) => {
  const root = document.querySelector(scope) ?? document;
  const group = root.querySelector(".pb-combobox")?.getBoundingClientRect() ?? null;
  const popup = [...document.querySelectorAll(".pb-combobox-popup")]
    .map((el) => el.getBoundingClientRect())
    .find((r) => r.width > 0 && r.height > 0);
  const input = root.querySelector("input.pb-combobox-input");
  return {
    expanded: input?.getAttribute("aria-expanded") === "true",
    group: group === null ? null : { left: group.left, width: group.width },
    popup: popup === undefined ? null : { left: popup.left, width: popup.width },
  };
};

const optionFixture = () => {
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:0;top:0;width:320px;z-index:2147483647";
  host.innerHTML =
    '<div class="pb-overlay pb-combobox-popup pb-popup"><div role="listbox">' +
    '<div class="pb-option"><span class="pb-option-text">' +
    '<span class="pb-option-label">Ada Lovelace</span>' +
    '<span class="pb-option-detail">ada@example.com</span></span>' +
    '<span class="pb-option-indicator"></span></div></div></div>';
  document.body.append(host);
  const label = host.querySelector(".pb-option-label")!.getBoundingClientRect();
  const detail = host.querySelector(".pb-option-detail")!.getBoundingClientRect();
  const option = getComputedStyle(host.querySelector(".pb-option")!);
  const out = {
    stacked: detail.top >= label.bottom - 1,
    padding: Math.min(
      Number.parseFloat(option.paddingTop) || 0,
      Number.parseFloat(option.paddingBottom) || 0,
    ),
  };
  host.remove();
  return out;
};

const selectGeometry = ([index, scope]: readonly [number, string]) => {
  const root = document.querySelector(scope) ?? document;
  const triggers = [...root.querySelectorAll(".pb-select-trigger")].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  });
  const trigger = triggers[index];
  const popup = [...document.querySelectorAll(".pb-select-popup")]
    .map((el) => el.getBoundingClientRect())
    .find((r) => r.width > 0 && r.height > 0);
  if (trigger === undefined || popup === undefined) {
    return null;
  }
  const t = trigger.getBoundingClientRect();
  return {
    widthDelta: popup.width - t.width,
    leftDelta: Math.abs(popup.left - t.left),
    clamped: popup.left < 8.5 || popup.right > innerWidth - 8.5,
    popupWidth: popup.width,
  };
};

const standaloneRules = (): ReadonlyArray<string> => {
  const out: Array<string> = [];
  const walk = (rules: CSSRuleList): void => {
    for (const rule of rules) {
      if (
        rule instanceof CSSMediaRule &&
        /display-mode\s*:\s*standalone/.test(rule.conditionText)
      ) {
        for (const inner of rule.cssRules) {
          out.push(inner.cssText);
        }
      } else if ("cssRules" in rule) {
        walk((rule as CSSGroupingRule).cssRules);
      }
    }
  };
  for (const sheet of document.styleSheets) {
    try {
      walk(sheet.cssRules);
    } catch {
      // A cross-origin sheet: skip it.
    }
  }
  return out;
};

const headerGeometry = () => {
  const header = document.querySelector(".pb-header");
  if (header === null) {
    return null;
  }
  const r = header.getBoundingClientRect();
  return {
    top: r.top,
    bottom: r.bottom,
    height: r.height,
    padTop: Number.parseFloat(getComputedStyle(header).paddingTop) || 0,
  };
};

const stickyDrift = () => {
  const header = document.querySelector(".pb-header")?.getBoundingClientRect();
  if (header === undefined) {
    return null;
  }
  let drift: number | null = null;
  for (const head of document.querySelectorAll(".pb-group-head")) {
    const r = head.getBoundingClientRect();
    const parent = head.parentElement?.getBoundingClientRect();
    if (parent === undefined || r.height === 0) {
      continue;
    }
    // Docked: the group still holds the head below the header.
    if (r.top <= header.bottom + 1 && parent.bottom - r.height > header.bottom) {
      drift = Math.max(drift ?? 0, Math.abs(r.top - header.bottom));
    }
  }
  return drift;
};

const bgOf = (selector: string): string | null => {
  const el = document.querySelector(selector);
  return el === null ? null : getComputedStyle(el).backgroundColor;
};

// --- Browser plumbing --------------------------------------------------------------------------

const sessionCookie = (server: DynamicEvalServer, session: Session) =>
  session === "owner"
    ? server.ownerCookie
    : session === "empty"
      ? server.emptyCookie
      : session === "viewer"
        ? server.viewerCookie
        : undefined;

const cellId = (viewport: ViewportSpec, theme: Theme): string => `${viewport.id}/${theme}`;

interface Env {
  readonly browser: Browser;
  readonly server: DynamicEvalServer;
}

const newContext = async (
  env: Env,
  viewport: ViewportSpec,
  theme: Theme,
  session: Session,
): Promise<BrowserContext> => {
  const context = await env.browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    hasTouch: viewport.hasTouch,
    isMobile: viewport.isMobile,
    colorScheme: theme,
    deviceScaleFactor: 1,
    reducedMotion: "no-preference",
    forcedColors: "none",
  });
  context.setDefaultTimeout(6000);
  const cookie = sessionCookie(env.server, session);
  await context.addCookies([
    { name: THEME_COOKIE, value: theme, url: env.server.baseUrl },
    ...(cookie === undefined
      ? []
      : [{ name: cookie.name, value: cookie.value, url: env.server.baseUrl }]),
  ]);
  return context;
};

const gotoSurface = async (
  env: Env,
  context: BrowserContext,
  path: string,
  hydrated: boolean,
): Promise<Page> => {
  const page = await context.newPage();
  await page.goto(`${env.server.baseUrl}${resolvePath(path, env.server.ids)}`, {
    waitUntil: "load",
    timeout: NAVIGATION_MS,
  });
  if (hydrated) {
    await page.waitForSelector("html.js-ready", { timeout: 4000 }).catch(() => undefined);
  }
  await page.waitForTimeout(150);
  return page;
};

/** Open a page in a fresh context, run `body`, and close the context. */
const withPage = async <T>(
  env: Env,
  viewport: ViewportSpec,
  theme: Theme,
  session: Session,
  path: string,
  hydrated: boolean,
  body: (page: Page, context: BrowserContext) => Promise<T>,
): Promise<T> => {
  const context = await newContext(env, viewport, theme, session);
  try {
    const page = await gotoSurface(env, context, path, hydrated);
    return await body(page, context);
  } finally {
    await context.close();
  }
};

// --- The closed bar ----------------------------------------------------------------------------

interface CdpNode {
  readonly nodeId: number;
  readonly backendNodeId: number;
  readonly nodeName: string;
  readonly attributes?: ReadonlyArray<string>;
  readonly children?: ReadonlyArray<CdpNode>;
  readonly shadowRoots?: ReadonlyArray<CdpNode>;
}

const attrOf = (node: CdpNode, name: string): string | undefined => {
  const attrs = node.attributes ?? [];
  const at = attrs.indexOf(name);
  return at < 0 ? undefined : (attrs[at + 1] ?? "");
};

const collectBar = (
  node: CdpNode,
  inBar: boolean,
  out: { bar: CdpNode | undefined; popovers: Array<CdpNode> },
): void => {
  const host = node.nodeName.toLowerCase() === "tailplan-bar";
  const here = inBar || host;
  if (
    here &&
    node.nodeName === "NAV" &&
    (attrOf(node, "class") ?? "").split(/\s+/).includes("bar")
  ) {
    out.bar ??= node;
  }
  if (here && attrOf(node, "popover") !== undefined) {
    out.popovers.push(node);
  }
  for (const child of [...(node.shadowRoots ?? []), ...(node.children ?? [])]) {
    collectBar(child, here, out);
  }
};

const findBar = async (cdp: CDPSession) => {
  const { root } = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as {
    root: CdpNode;
  };
  const out: { bar: CdpNode | undefined; popovers: Array<CdpNode> } = {
    bar: undefined,
    popovers: [],
  };
  collectBar(root, false, out);
  return out;
};

const barBox = async (
  cdp: CDPSession,
  node: CdpNode | undefined,
): Promise<{ top: number; bottom: number; left: number; right: number } | null> => {
  if (node === undefined) {
    return null;
  }
  try {
    const { model } = (await cdp.send("DOM.getBoxModel", {
      backendNodeId: node.backendNodeId,
    })) as {
      model: { border: ReadonlyArray<number> };
    };
    const b = model.border;
    return { left: b[0] ?? 0, top: b[1] ?? 0, right: b[2] ?? 0, bottom: b[5] ?? 0 };
  } catch {
    return null;
  }
};

const setInsets = async (cdp: CDPSession, top: number): Promise<void> => {
  await cdp.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top, bottom: 0, left: 0, right: 0 },
  });
};

// --- Probes ------------------------------------------------------------------------------------

type Collector = {
  tabs: Array<TabSample>;
  chips: Array<ChipSample>;
  pickers: Array<PickerSample>;
  overlays: Array<OverlaySample>;
  touch: Array<TouchSample>;
  safe: Array<SafeSample>;
  controls: Array<ControlSample>;
  overflow: Array<OverflowSample>;
  contrast: Array<ContrastSample>;
  errors: Array<string>;
};

const TAB_SURFACES = new Set(["dashboard", "dashboard-shared"]);
const CHIP_SURFACES = new Set(["draft-detail-tags6", "dashboard-filtered"]);

const surfaceVisit = async (
  env: Env,
  out: Collector,
  viewport: ViewportSpec,
  theme: Theme,
  surface: DynamicSurface,
): Promise<void> => {
  const cell = cellId(viewport, theme);
  await withPage(
    env,
    viewport,
    theme,
    surface.session,
    surface.path,
    surface.hydrated,
    async (page) => {
      out.overflow.push({
        cell,
        surface: surface.id,
        overflowPx: await page.evaluate(inspectOverflow),
      });
      const contrast = await page.evaluate(inspectContrast);
      out.contrast.push({ cell, surface: surface.id, ...contrast });
      if (CHIP_SURFACES.has(surface.id)) {
        out.chips.push({ cell, surface: surface.id, ...(await page.evaluate(inspectChips)) });
      }
      if (TAB_SURFACES.has(surface.id)) {
        const tab = await page.evaluate(inspectTab);
        let activeTranslate: boolean | null = null;
        const box = await page.locator('.pb-view-tab[aria-current="page"]').first().boundingBox();
        if (box !== null) {
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          await page.waitForTimeout(140);
          const transform = await page.evaluate(() => {
            const el = document.querySelector('.pb-view-tab[aria-current="page"]');
            return el === null ? "none" : getComputedStyle(el).transform;
          });
          await page.mouse.move(1, 1);
          await page.mouse.up();
          const ty = transform.startsWith("matrix(")
            ? Number(transform.slice(7, -1).split(",")[5] ?? 0)
            : transform.startsWith("matrix3d(")
              ? Number(transform.slice(9, -1).split(",")[13] ?? 0)
              : 0;
          activeTranslate = Math.abs(ty) > 0.01;
        }
        out.tabs.push({
          cell,
          surface: surface.id,
          present: tab.present,
          transparent: tab.transparent,
          underlinePx: tab.underlinePx,
          underlineMatchesForeground: tab.matches,
          activeTranslate,
        });
      }
    },
  );
};

const probePickers = async (
  env: Env,
  out: Collector,
  viewport: ViewportSpec,
  theme: Theme,
  where: "draft-share" | "draft-detail-modal",
): Promise<void> => {
  const cell = cellId(viewport, theme);
  const path =
    where === "draft-share" ? "/dashboard/drafts/{shared}/share" : "/dashboard/drafts/{shared}";
  const scope = where === "draft-share" ? ".pb-share-page" : ".pb-dialog";
  await withPage(env, viewport, theme, "owner", path, true, async (page) => {
    if (where === "draft-detail-modal") {
      await page.getByRole("button", { name: "Share", exact: true }).first().click();
      await page.waitForSelector(".pb-dialog", { state: "visible" });
      await page.waitForTimeout(250);
    }
    const input = page.locator(`${scope} input.pb-combobox-input`).first();
    await input.click();
    await page.waitForTimeout(350);
    const first = await page.evaluate(pickerGeometry, scope);
    await page.waitForTimeout(300);
    const later = await page.evaluate(pickerGeometry, scope);
    const comboOpened = first.expanded && first.popup !== null && first.group !== null;
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    const fixture = await page.evaluate(optionFixture);
    const selects: Array<PickerSample["selects"][number]> = [];
    const seen = new Set<string>();
    for (const index of [0, -1]) {
      const trigger = page.locator(`${scope} .pb-select-trigger:visible`);
      const count = await trigger.count();
      const at = index === -1 ? count - 1 : index;
      if (at < 0 || at >= count || seen.has(String(at))) {
        continue;
      }
      seen.add(String(at));
      await trigger
        .nth(at)
        .click({ timeout: 4000 })
        .catch(() => undefined);
      await page.waitForTimeout(350);
      const g = await page.evaluate(selectGeometry, [at, scope] as const);
      selects.push(
        g === null
          ? { opened: false, widthDelta: -9999, leftDelta: 9999, clamped: false, popupWidth: 9999 }
          : { opened: true, ...g },
      );
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
    }
    out.pickers.push({
      cell,
      surface: where,
      comboOpened,
      comboLeftDelta:
        first.popup === null || first.group === null
          ? 9999
          : Math.abs(first.popup.left - first.group.left),
      comboWidthDelta:
        first.popup === null || first.group === null
          ? 9999
          : Math.abs(first.popup.width - first.group.width),
      comboStayedOpen: later.expanded && later.popup !== null,
      optionStacked: fixture.stacked,
      optionPadding: fixture.padding,
      selects,
      twoColumn: viewport.id === "folded-landscape",
    });
  });
};

const OVERLAY_PLAN: ReadonlyArray<{
  readonly kind: OverlayKind;
  readonly surface: string;
  readonly path: string;
}> = [
  { kind: "detail-menu", surface: "draft-detail", path: "/dashboard/drafts/{livingWithGit}" },
  { kind: "row-menu", surface: "dashboard", path: "/dashboard" },
  { kind: "filter", surface: "dashboard", path: "/dashboard" },
  { kind: "display", surface: "dashboard", path: "/dashboard" },
  { kind: "account", surface: "dashboard", path: "/dashboard" },
];

const TRIGGERS: Readonly<Record<OverlayKind, (page: Page) => Locator>> = {
  "detail-menu": (page) => page.locator('button[aria-label="More actions"]').first(),
  "row-menu": (page) => page.locator('[data-row-action="more"]:visible').first(),
  filter: (page) => page.getByRole("button", { name: "Filter", exact: true }).first(),
  display: (page) => page.getByRole("button", { name: "Display", exact: true }).first(),
  account: (page) => page.locator(".pb-account-trigger").first(),
};

const triggerOf = (page: Page, kind: OverlayKind): Locator => TRIGGERS[kind](page);

const probeOverlays = async (
  env: Env,
  out: Collector,
  viewport: ViewportSpec,
  theme: Theme,
): Promise<void> => {
  const cell = cellId(viewport, theme);
  for (const plan of OVERLAY_PLAN) {
    await withPage(env, viewport, theme, "owner", plan.path, true, async (page) => {
      const trigger = triggerOf(page, plan.kind);
      const inHeader = await trigger
        .evaluate((el) => el.closest(".pb-header") !== null)
        .catch(() => false);
      await trigger.click({ timeout: 4000 }).catch(() => undefined);
      await page.waitForTimeout(400);
      const state = await page.evaluate(overlayState);
      if (state === null) {
        out.overlays.push({
          cell,
          surface: plan.surface,
          kind: plan.kind,
          opened: false,
          fixedOverride: false,
          intersectsHeader: null,
          inViewport: false,
          scrollY: 0,
          closedAfterScroll: null,
        });
        return;
      }
      const before = await page.evaluate(() => scrollY);
      await page.evaluate(() => window.scrollBy({ top: 120, left: 0, behavior: "instant" }));
      await page.waitForTimeout(120);
      const after = await page.evaluate(() => scrollY);
      const scrolled = after - before >= 24;
      const stillOpen = (await page.evaluate(overlayState)) !== null;
      out.overlays.push({
        cell,
        surface: plan.surface,
        kind: plan.kind,
        opened: true,
        fixedOverride: state.fixed,
        intersectsHeader: inHeader ? null : state.intersectsHeader,
        inViewport: state.inViewport,
        scrollY: after,
        closedAfterScroll: scrolled ? !stillOpen : null,
      });
    });
  }
};

const probeTouch = async (
  env: Env,
  out: Collector,
  viewport: ViewportSpec,
  theme: Theme,
): Promise<void> => {
  const cell = cellId(viewport, theme);
  let menuClosedByTap = false;
  let menuStuckFill = true;
  let escapeRestoresDialog = false;
  let escapeRestoresDrawer = false;
  await withPage(
    env,
    viewport,
    theme,
    "owner",
    "/dashboard/drafts/{livingWithGit}",
    true,
    async (page) => {
      const more = page.locator('button[aria-label="More actions"]').first();
      const rest = await more.evaluate((el) => getComputedStyle(el).backgroundColor);
      await more.tap();
      await page.waitForTimeout(350);
      const opened = (await page.evaluate(overlayState)) !== null;
      await more.tap().catch(() => undefined);
      await page.waitForTimeout(450);
      menuClosedByTap = opened && (await page.evaluate(overlayState)) === null;
      const now = await more.evaluate((el) => getComputedStyle(el).backgroundColor);
      menuStuckFill = now !== rest;
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
      const share = page.getByRole("button", { name: "Share", exact: true }).first();
      await share.click();
      await page
        .waitForSelector(".pb-dialog", { state: "visible", timeout: 3000 })
        .catch(() => undefined);
      await page.waitForTimeout(250);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(350);
      escapeRestoresDialog = await share.evaluate((el) => document.activeElement === el);
      const audit = page.locator('button[aria-label^="Audit"]').first();
      await audit.click({ timeout: 4000 }).catch(() => undefined);
      await page.waitForTimeout(500);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(350);
      escapeRestoresDrawer = await audit
        .evaluate((el) => document.activeElement === el)
        .catch(() => false);
    },
  );
  let rowStuckFill = true;
  let favStuckFill: boolean | null = null;
  await withPage(env, viewport, theme, "owner", "/dashboard", true, async (page) => {
    const star = page.locator(".pb-row .pb-star:visible").first();
    const id = await star.evaluate(
      (el) => el.closest(".pb-row")?.getAttribute("data-draft-id") ?? "",
    );
    const rowSelector = `.pb-row[data-draft-id="${id}"]`;
    const rest = await page.evaluate(bgOf, rowSelector);
    await star.tap();
    await page.waitForTimeout(350);
    rowStuckFill = (await page.evaluate(bgOf, rowSelector)) !== rest;
    const card = page.locator(".pb-fav-card:visible").first();
    if ((await card.count()) > 0) {
      const meta = card.locator(".pb-fav-meta").first();
      const cardRest = await card.evaluate((el) => getComputedStyle(el).backgroundColor);
      await meta.tap();
      await page.waitForTimeout(350);
      favStuckFill =
        (await card.evaluate((el) => getComputedStyle(el).backgroundColor)) !== cardRest;
    }
  });
  out.touch.push({
    cell,
    menuClosedByTap,
    menuStuckFill,
    rowStuckFill,
    favStuckFill,
    escapeRestoresDialog,
    escapeRestoresDrawer,
  });
};

const percentile = (values: ReadonlyArray<number>, p: number): number => {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
};

const probeSafe = async (
  env: Env,
  out: Collector,
  viewport: ViewportSpec,
  theme: Theme,
  surface: { readonly id: string; readonly path: string; readonly hydrated: boolean },
): Promise<void> => {
  const cell = cellId(viewport, theme);
  await withPage(
    env,
    viewport,
    theme,
    "owner",
    surface.path,
    surface.hydrated,
    async (page, context) => {
      const cdp = await context.newCDPSession(page);
      const bar = (await findBar(cdp)).bar;
      const measure = async () => ({
        header: await page.evaluate(headerGeometry),
        bar: await barBox(cdp, bar),
      });
      await setInsets(cdp, 0);
      await page.waitForTimeout(120);
      const base = await measure();
      let headerDrift: number | null = null;
      let barDrift: number | null = null;
      for (const top of [9, 33, 0]) {
        await setInsets(cdp, top);
        await page.waitForTimeout(140);
        const step = await measure();
        if (base.header !== null && step.header !== null) {
          headerDrift = Math.max(
            headerDrift ?? 0,
            Math.abs(step.header.height - base.header.height),
            Math.abs(step.header.bottom - base.header.bottom),
          );
        }
        if (base.bar !== null && step.bar !== null) {
          barDrift = Math.max(
            barDrift ?? 0,
            Math.abs(step.bar.top - base.bar.top),
            Math.abs(step.bar.bottom - base.bar.bottom),
          );
        }
      }
      // The standalone rules, cloned out of their media query and tried under a 33 px inset.
      let standalonePaddingTop: number | null = null;
      if (base.header !== null) {
        const rules = await page.evaluate(standaloneRules);
        await page.evaluate((css: string) => {
          const style = document.createElement("style");
          style.id = "__pb_standalone_probe";
          style.textContent = css;
          document.head.append(style);
        }, rules.join("\n"));
        await setInsets(cdp, 33);
        await page.waitForTimeout(160);
        const padded = await page.evaluate(headerGeometry);
        standalonePaddingTop = rules.length === 0 ? 0 : (padded?.padTop ?? 0);
        await page.evaluate(() => document.getElementById("__pb_standalone_probe")?.remove());
        await setInsets(cdp, 0);
        await page.waitForTimeout(100);
      }
      let cls: number | null = null;
      let stickyDriftPx: number | null = null;
      let frameP95Ms: number | null = null;
      if (surface.id === "dashboard") {
        await page.evaluate(() => {
          const w = window as unknown as { __cls: number; __raf: Array<number>; __on: boolean };
          w.__cls = 0;
          w.__raf = [];
          w.__on = true;
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              const shift = entry as unknown as { value: number; hadRecentInput: boolean };
              if (!shift.hadRecentInput) {
                w.__cls += shift.value;
              }
            }
          }).observe({ type: "layout-shift" });
          const tick = (t: number): void => {
            w.__raf.push(t);
            if (w.__on) {
              requestAnimationFrame(tick);
            }
          };
          requestAnimationFrame(tick);
        });
        for (const y of [0, 200, 500, 900, 0]) {
          await page.evaluate(
            (to: number) => window.scrollTo({ top: to, left: 0, behavior: "instant" }),
            y,
          );
          await page.waitForTimeout(140);
          const drift = await page.evaluate(stickyDrift);
          if (drift !== null) {
            stickyDriftPx = Math.max(stickyDriftPx ?? 0, drift);
          }
        }
        const stats = await page.evaluate(() => {
          const w = window as unknown as { __cls: number; __raf: Array<number>; __on: boolean };
          w.__on = false;
          return { cls: w.__cls, raf: w.__raf };
        });
        cls = stats.cls;
        const deltas = stats.raf.slice(1).map((t, i) => t - (stats.raf[i] ?? t));
        frameP95Ms = percentile(deltas, 0.95);
      }
      out.safe.push({
        cell,
        surface: surface.id,
        headerDriftPx: headerDrift,
        barDriftPx: barDrift,
        standalonePaddingTop,
        cls,
        stickyDriftPx,
        frameP95Ms,
      });
    },
  );
};

const OVERSCROLL_CLASSES: ReadonlyArray<readonly [string, string]> = [
  ["dialog", "pb-dialog"],
  ["drawer", "pb-drawer"],
  ["palette-list", "pb-palette-list"],
  ["menu", "pb-menu"],
  ["select-popup", "pb-select-popup"],
  ["combobox-popup", "pb-combobox-popup"],
];

const probeControls = async (
  env: Env,
  out: Collector,
  viewport: ViewportSpec,
  theme: Theme,
): Promise<void> => {
  const cell = cellId(viewport, theme);
  const checkbox = await withPage(
    env,
    viewport,
    theme,
    "owner",
    "/cli/activate?code={pendingCode}",
    true,
    (page) =>
      page.evaluate(() => {
        const el = document.querySelector<HTMLInputElement>(
          '.pb-confirm input[type="checkbox"][name="confirm"][value="1"]',
        );
        return el === null ? null : getComputedStyle(el).appearance === "none";
      }),
  );
  const overscroll = await withPage(env, viewport, theme, "owner", "/dashboard", true, (page) =>
    page.evaluate((classes: ReadonlyArray<readonly [string, string]>) => {
      const result: Record<string, boolean> = {};
      for (const [name, cls] of classes) {
        const el = document.createElement("div");
        el.className = cls;
        document.body.append(el);
        result[name] = getComputedStyle(el).overscrollBehaviorY === "contain";
        el.remove();
      }
      return result;
    }, OVERSCROLL_CLASSES),
  );
  const barInViewport = await withPage(
    env,
    viewport,
    theme,
    "owner",
    "/d/{responsive}",
    false,
    async (page, context) => {
      const cdp = await context.newCDPSession(page);
      const found = await findBar(cdp);
      const inside = (
        b: { top: number; left: number; right: number; bottom: number } | null,
      ): boolean =>
        b !== null &&
        b.left >= -0.5 &&
        b.top >= -0.5 &&
        b.right <= viewport.width + 0.5 &&
        b.bottom <= viewport.height + 0.5;
      if (found.bar === undefined) {
        return null;
      }
      let ok = inside(await barBox(cdp, found.bar));
      for (const popover of found.popovers) {
        const { object } = (await cdp.send("DOM.resolveNode", {
          backendNodeId: popover.backendNodeId,
        })) as { object: { objectId?: string } };
        if (object.objectId === undefined) {
          continue;
        }
        const result = (await cdp.send("Runtime.callFunctionOn", {
          objectId: object.objectId,
          functionDeclaration: `function(){try{this.showPopover()}catch(e){}
          const r=this.getBoundingClientRect();
          const ok=r.width>0&&r.left>=-0.5&&r.top>=-0.5&&r.right<=innerWidth+0.5&&r.bottom<=innerHeight+0.5;
          try{this.hidePopover()}catch(e){}
          return ok}`,
          returnByValue: true,
        })) as { result: { value?: boolean } };
        ok = ok && result.result.value === true;
      }
      return ok;
    },
  );
  out.controls.push({
    cell,
    checkboxPresent: checkbox !== null,
    checkboxAppearanceNone: checkbox,
    overscroll,
    barInViewport,
  });
};

// --- Screenshots -------------------------------------------------------------------------------

const SHOT_VIEWPORTS = ["folded-portrait", "folded-landscape", "mobile", "desktop"];

const captureShots = async (
  env: Env,
  dir: string,
  viewports: ReadonlyArray<ViewportSpec>,
): Promise<number> => {
  mkdirSync(dir, { recursive: true });
  let count = 0;
  for (const viewport of viewports.filter((v) => SHOT_VIEWPORTS.includes(v.id))) {
    for (const theme of THEMES) {
      const name = (shot: string): string => join(dir, `${viewport.id}-${theme}-${shot}.png`);
      const shoot = async (
        shot: string,
        session: Session,
        path: string,
        hydrated: boolean,
        act?: (page: Page) => Promise<void>,
      ): Promise<void> => {
        try {
          await withPage(env, viewport, theme, session, path, hydrated, async (page) => {
            if (act !== undefined) {
              await act(page);
            }
            await page.screenshot({ path: name(shot), fullPage: false });
            count += 1;
          });
        } catch {
          // A missed shot never fails the evaluation.
        }
      };
      await shoot("dashboard", "owner", "/dashboard", true);
      await shoot("tabs-filter", "owner", "/dashboard?view=favorites", true);
      await shoot("tags-card", "owner", "/dashboard/drafts/{tags6}", true);
      await shoot(
        "combobox-open",
        "owner",
        "/dashboard/drafts/{shared}/share",
        true,
        async (page) => {
          await page.locator("input.pb-combobox-input").first().click();
          await page.waitForTimeout(400);
        },
      );
      await shoot("menu-open", "owner", "/dashboard/drafts/{livingWithGit}", true, async (page) => {
        await page.locator('button[aria-label="More actions"]').first().click();
        await page.waitForTimeout(400);
      });
      await shoot(
        "menu-scrolled",
        "owner",
        "/dashboard/drafts/{livingWithGit}",
        true,
        async (page) => {
          await page.locator('button[aria-label="More actions"]').first().click();
          await page.waitForTimeout(400);
          await page.evaluate(() => window.scrollBy({ top: 120, left: 0, behavior: "instant" }));
          await page.waitForTimeout(250);
        },
      );
      if (viewport.hasTouch) {
        await shoot(
          "touch-dismissed",
          "owner",
          "/dashboard/drafts/{livingWithGit}",
          true,
          async (page) => {
            const more = page.locator('button[aria-label="More actions"]').first();
            await more.tap();
            await page.waitForTimeout(350);
            await more.tap();
            await page.waitForTimeout(450);
          },
        );
      }
      await shoot("tailplan-bar", "owner", "/d/{responsive}", false);
    }
  }
  return count;
};

// --- Run ---------------------------------------------------------------------------------------

const pool = async (tasks: ReadonlyArray<() => Promise<void>>, size: number): Promise<void> => {
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let at = next++; at < tasks.length; at = next++) {
      await tasks[at]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, tasks.length) }, worker));
};

const readStatic = (root: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    STATIC_SCAN_FILES.map((path) => {
      try {
        return [path, readFileSync(join(root, path), "utf8")] as const;
      } catch {
        return [path, ""] as const;
      }
    }),
  );

const SAFE_SURFACES = [
  { id: "dashboard", path: "/dashboard", hydrated: true },
  { id: "draft-detail", path: "/dashboard/drafts/{livingWithGit}", hydrated: true },
  { id: "reader-manage", path: "/d/{responsive}", hydrated: false },
] as const;

/** Run the matrix and return one measurement of every probe. */
export const runDynamicEval = (
  options: DynamicEvalOptions = {},
): Effect.Effect<DynamicEvalRun, DynamicMeasureError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = Date.now();
      const viewports = options.viewports ?? DYNAMIC_VIEWPORTS;
      const themes = options.themes ?? THEMES;
      const root = options.candidateDir ?? REPO_ROOT;
      const server = yield* startDynamicEvalServer({ candidateDir: options.candidateDir }).pipe(
        Effect.mapError((error) => new DynamicMeasureError({ message: error.message })),
      );
      const browser = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            chromium.launch({
              executablePath: process.env["PRESSBED_CHROMIUM"] ?? "/usr/bin/chromium",
              args: ["--no-sandbox"],
              headless: true,
            }),
          catch: (cause) =>
            new DynamicMeasureError({ message: `chromium: ${describeError(cause)}` }),
        }),
        (b) => Effect.promise(() => b.close()),
      );
      const env: Env = { browser, server };
      const out: Collector = {
        tabs: [],
        chips: [],
        pickers: [],
        overlays: [],
        touch: [],
        safe: [],
        controls: [],
        overflow: [],
        contrast: [],
        errors: [],
      };
      const tasks: Array<() => Promise<void>> = [];
      const add = (label: string, run: () => Promise<void>): void => {
        if (options.filter !== undefined && !label.includes(options.filter)) {
          return;
        }
        tasks.push(async () => {
          try {
            await run();
          } catch (cause) {
            out.errors.push(`${label}: ${describeError(cause).split("\n")[0]}`);
          }
        });
      };
      for (const viewport of viewports) {
        for (const theme of themes) {
          const cell = cellId(viewport, theme);
          for (const surface of DYNAMIC_SURFACES) {
            add(`${cell}:${surface.id}`, () => surfaceVisit(env, out, viewport, theme, surface));
          }
          if (D3_VIEWPORTS.includes(viewport.id)) {
            add(`${cell}:d3-share-page`, () =>
              probePickers(env, out, viewport, theme, "draft-share"),
            );
            add(`${cell}:d3-share-modal`, () =>
              probePickers(env, out, viewport, theme, "draft-detail-modal"),
            );
          }
          if (D4_VIEWPORTS.includes(viewport.id)) {
            add(`${cell}:d4-overlays`, () => probeOverlays(env, out, viewport, theme));
          }
          if (theme === "dark") {
            if (D5_VIEWPORTS.includes(viewport.id)) {
              add(`${cell}:d5-touch`, () => probeTouch(env, out, viewport, theme));
            }
            if (D6_VIEWPORTS.includes(viewport.id)) {
              for (const surface of SAFE_SURFACES) {
                add(`${cell}:d6-${surface.id}`, () =>
                  probeSafe(env, out, viewport, theme, surface),
                );
              }
            }
            if (D7_VIEWPORTS.includes(viewport.id)) {
              add(`${cell}:d7-controls`, () => probeControls(env, out, viewport, theme));
            }
          }
        }
      }
      yield* Effect.tryPromise({
        try: () => pool(tasks, CONCURRENCY),
        catch: (cause) => new DynamicMeasureError({ message: describeError(cause) }),
      });
      const shotsDir = options.captureScreenshotsDir;
      const screenshotCount =
        shotsDir === undefined
          ? 0
          : yield* Effect.tryPromise({
              try: () => captureShots(env, shotsDir, viewports),
              catch: (cause) => new DynamicMeasureError({ message: describeError(cause) }),
            });
      return {
        measurement: {
          static: scanStatic(readStatic(root)),
          tabs: out.tabs,
          chips: out.chips,
          pickers: out.pickers,
          overlays: out.overlays,
          touch: out.touch,
          safe: out.safe,
          controls: out.controls,
          overflow: out.overflow,
          contrast: out.contrast,
          errors: out.errors,
          runtimeMs: Date.now() - started,
          cells: viewports.length * themes.length,
        },
        screenshotCount,
      };
    }),
  );
