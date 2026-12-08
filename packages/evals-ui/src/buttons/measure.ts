/**
 * The browser half of the button evaluator. `runButtonEval` boots the seeded server (a child of
 * the candidate checkout), drives Chromium over every surface at every viewport and theme, and
 * returns one `CellMeasurement` per cell for `scoreButtonEval`.
 *
 * Every button is described at rest. A few representatives of each kind are also probed with a
 * real pointer and keyboard: `:hover`, `:active`, `:focus-visible`, then the attribute states
 * (`aria-pressed`, `data-popup-open`). Colors cross to Node as raw channels plus the list of
 * ancestor backgrounds, so the composite and the Oklab ΔE are computed in `score.ts`.
 *
 * The buttons of the closed `<tailplan-bar>` shadow root are reached over CDP
 * (`DOM.getDocument` with `pierce`, `DOM.resolveNode`, `Runtime.callFunctionOn`).
 */
/* oxlint-disable typescript/no-explicit-any, executor/prefer-effect-predicate, executor/no-double-cast, executor/no-unknown-error-message, executor/no-effect-escape-hatch, executor/no-try-catch-or-throw, executor/no-promise-catch, executor/no-redundant-primitive-cast, executor/no-raw-fetch -- Playwright, CDP and child-process boundary */
import { Effect, Schema } from "effect";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";
import { REPO_ROOT, describe as describeError } from "../files.ts";
import { HYDRATE_MS, NAVIGATION_MS, openState, waitReady } from "../flows.ts";
import type { OverlayStateIdType } from "../schema.ts";
import { DEV_SURFACES, DEV_VIEWPORTS, THEMES, resolvePath } from "./matrix.ts";
import type { ButtonSurface, Theme, ViewportSpec } from "./matrix.ts";
import { startButtonEvalServer } from "./seed-extra.ts";
import type { ButtonEvalServer } from "./seed-extra.ts";
import type { ButtonRecord, CellMeasurement, LiveLoading, Probe, Rgba } from "./score.ts";

export class ButtonMeasureError extends Schema.TaggedError<ButtonMeasureError>()(
  "ButtonMeasureError",
  { message: Schema.String },
) {}

const THEME_COOKIE = "tailplan_theme";
const CONCURRENCY = 8;
/** Representatives probed per page and kind. */
const PROBE_CAP = 14;
const MAX_BUTTONS_PER_SURFACE = 400;

export interface ButtonEvalOptions {
  readonly viewports?: ReadonlyArray<ViewportSpec> | undefined;
  readonly themes?: ReadonlyArray<Theme> | undefined;
  readonly candidateDir?: string | undefined;
  /** Keep only the surfaces whose id contains this text. */
  readonly filter?: string | undefined;
  /** Write a 1:1 PNG crop of each probed button here. */
  readonly captureCropsDir?: string | undefined;
}

export interface ButtonEvalRun {
  readonly cells: ReadonlyArray<CellMeasurement>;
  readonly runtimeMs: number;
  readonly cropCount: number;
}

// --- Page side ---------------------------------------------------------------------------------
// These functions are serialised with `toString()` and run in the page. They must not close over
// anything. Node strips the types before it runs this file, so the source is plain JavaScript.

/* eslint-disable */
const installLib = (): void => {
  const w = window as unknown as Record<string, any>;
  if (w["__pb"] !== undefined) {
    return;
  }
  const els: Array<Element> = [];
  const seen = new WeakSet<Element>();
  const canvas2d = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const parseColor = (text: string): { r: number; g: number; b: number; a: number } => {
    const t = (text || "").trim();
    if (t === "" || t === "transparent") {
      return { r: 0, g: 0, b: 0, a: 0 };
    }
    let m = /^rgba?\(([^)]+)\)$/.exec(t);
    if (m) {
      const p = m[1]!.split(/[\s,/]+/).filter((x) => x !== "");
      const num = (s: string | undefined, d: number): number => {
        if (s === undefined) return d;
        return s.endsWith("%") ? (parseFloat(s) / 100) * (d === 1 ? 1 : 255) : parseFloat(s);
      };
      return {
        r: num(p[0], 0),
        g: num(p[1], 0),
        b: num(p[2], 0),
        a: p[3] === undefined ? 1 : num(p[3], 1),
      };
    }
    m = /^color\(srgb\s+([^)]+)\)$/.exec(t);
    if (m) {
      const p = m[1]!.split(/[\s/]+/).filter((x) => x !== "");
      return {
        r: parseFloat(p[0]!) * 255,
        g: parseFloat(p[1]!) * 255,
        b: parseFloat(p[2]!) * 255,
        a: p[3] === undefined ? 1 : parseFloat(p[3]),
      };
    }
    if (canvas2d) {
      canvas2d.clearRect(0, 0, 1, 1);
      canvas2d.fillStyle = "#000";
      canvas2d.fillStyle = t;
      canvas2d.fillRect(0, 0, 1, 1);
      const d = canvas2d.getImageData(0, 0, 1, 1).data;
      return { r: d[0]!, g: d[1]!, b: d[2]!, a: d[3]! / 255 };
    }
    return { r: 0, g: 0, b: 0, a: 1 };
  };
  const parentOf = (n: Node): Element | null => {
    const p = (n as Element).parentElement;
    if (p) return p;
    const root = n.parentNode as ShadowRoot | null;
    return root && (root as ShadowRoot).host ? (root as ShadowRoot).host : null;
  };
  const px = (s: string): number => {
    const v = parseFloat(s);
    return Number.isNaN(v) ? 0 : v;
  };
  const backdrop = (el: Element): Array<{ r: number; g: number; b: number; a: number }> => {
    const out: Array<{ r: number; g: number; b: number; a: number }> = [];
    let n = parentOf(el);
    while (n) {
      const c = parseColor(getComputedStyle(n).backgroundColor);
      if (c.a > 0) {
        out.push(c);
        if (c.a >= 0.999) break;
      }
      n = parentOf(n);
    }
    return out;
  };
  const clips = (el: Element): Array<{ x: number; y: number; w: number; h: number }> => {
    const out: Array<{ x: number; y: number; w: number; h: number }> = [];
    let n = parentOf(el);
    while (n && n !== document.documentElement) {
      const cs = getComputedStyle(n);
      if (cs.overflowX !== "visible" || cs.overflowY !== "visible") {
        const r = n.getBoundingClientRect();
        const bl = (n as HTMLElement).clientLeft || 0;
        const bt = (n as HTMLElement).clientTop || 0;
        out.push({
          x: r.left + bl,
          y: r.top + bt,
          w: (n as HTMLElement).clientWidth,
          h: (n as HTMLElement).clientHeight,
        });
      }
      n = parentOf(n);
    }
    return out;
  };
  const snap = (el: Element) => {
    const cs = getComputedStyle(el);
    return {
      bg: parseColor(cs.backgroundColor),
      color: parseColor(cs.color),
      borderColor: parseColor(cs.borderTopColor),
      borderWidth: cs.borderTopStyle === "none" ? 0 : px(cs.borderTopWidth),
      opacity: parseFloat(cs.opacity),
      boxShadow: cs.boxShadow,
      transform: cs.transform,
      translate: cs.translate,
      scale: cs.scale,
      outlineStyle: cs.outlineStyle,
      outlineWidth: px(cs.outlineWidth),
      outlineOffset: px(cs.outlineOffset),
      outlineColor: parseColor(cs.outlineColor),
      backdrop: backdrop(el),
      focusVisible: el.matches(":focus-visible"),
    };
  };
  const settle = (): void => {
    for (const a of document.getAnimations()) {
      try {
        if (a.effect && a.effect.getTiming().iterations !== Infinity) a.finish();
      } catch {
        /* an infinite or cancelled animation */
      }
    }
  };
  const durations = (el: Element): number => {
    const cs = getComputedStyle(el);
    const ds = cs.transitionDuration
      .split(",")
      .map((s) => (s.trim().endsWith("ms") ? parseFloat(s) : parseFloat(s) * 1000));
    const props = cs.transitionProperty.split(",").map((s) => s.trim());
    let max = 0;
    ds.forEach((d, i) => {
      if (props[i % props.length] !== "none" && !Number.isNaN(d) && d > max) max = d;
    });
    return max;
  };
  const visibleEl = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none";
  };
  const familyOf = (el: Element): string => {
    const c = (el as HTMLElement).classList;
    if (c.contains("pb-icon-button") || (c.contains("pb-toast-close") && c.contains("pb-button")))
      return c.contains("pb-toast-close") ? "toast" : "icon";
    if (c.contains("pb-toast-action") || c.contains("pb-toast-close")) return "toast";
    if (c.contains("pb-account-trigger") || c.contains("pb-command-trigger")) return "trigger";
    if (c.contains("pb-tag-remove")) return "tag-remove";
    if (c.contains("pb-choice")) return "choice";
    if (c.contains("pb-star")) return "toggle";
    if (c.contains("pb-link-row")) return "link-row";
    if (el.closest(".pb-segmented") && el.hasAttribute("aria-pressed")) return "segmented";
    if (c.contains("pb-button") || el.getAttribute("data-slot") === "button") return "button";
    if (el.parentElement && el.parentElement.classList.contains("pb-chip")) return "chip";
    if (c.contains("pb-chip")) return "chip";
    if (el.hasAttribute("aria-pressed")) return "toggle";
    return "other";
  };
  const hitBox = (el: Element, rect: DOMRect): { w: number; h: number } => {
    let w = rect.width;
    let h = rect.height;
    for (const pseudo of ["::after", "::before"]) {
      const ps = getComputedStyle(el, pseudo);
      if (ps.content !== "none" && ps.content !== "normal" && ps.position === "absolute") {
        const e = el as HTMLElement;
        const t = px(ps.top);
        const b = px(ps.bottom);
        const l = px(ps.left);
        const r = px(ps.right);
        w = Math.max(w, e.clientWidth - l - r);
        h = Math.max(h, e.clientHeight - t - b);
      }
    }
    return { w, h };
  };
  const textMetrics = (
    el: Element,
  ): {
    contained: boolean;
    iconDelta: number | undefined;
    gap: number | undefined;
    hasIcon: boolean;
    hasLabel: boolean;
  } => {
    const e = el as HTMLElement;
    const icon = e.querySelector("svg, .pb-icon");
    const text = (e.textContent || "").trim();
    const hasLabel = text !== "" && !(icon !== null && e.classList.contains("pb-icon-button"));
    let contained = true;
    const box = e.getBoundingClientRect();
    if (hasLabel) {
      const range = document.createRange();
      range.selectNodeContents(e);
      for (const r of Array.from(range.getClientRects())) {
        if (r.width < 1) continue;
        if (
          r.left < box.left - 1 ||
          r.right > box.right + 1 ||
          r.top < box.top - 1 ||
          r.bottom > box.bottom + 1
        )
          contained = false;
      }
    }
    if (
      e.scrollWidth > e.clientWidth + 1 &&
      getComputedStyle(e).overflow === "visible" &&
      hasLabel
    ) {
      // content wider than the box that the rects missed
      const pr = getComputedStyle(e);
      if (pr.whiteSpace === "nowrap" && e.scrollWidth > box.width + 1) contained = false;
    }
    let iconDelta: number | undefined;
    let gap: number | undefined;
    if (icon && hasLabel) {
      const ir = icon.getBoundingClientRect();
      let textRect: DOMRect | undefined;
      const walker = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        if ((node.textContent || "").trim() !== "") {
          const range = document.createRange();
          range.selectNodeContents(node);
          const r = range.getBoundingClientRect();
          if (r.width > 0) {
            textRect = r;
            break;
          }
        }
        node = walker.nextNode();
      }
      if (textRect) {
        iconDelta = ir.top + ir.height / 2 - (textRect.top + textRect.height / 2);
        gap = ir.right <= textRect.left ? textRect.left - ir.right : ir.left - textRect.right;
      }
    }
    return { contained, iconDelta, gap, hasIcon: icon !== null, hasLabel };
  };
  const describeEl = (
    el: Element,
    surface: string,
    overlay: string,
    forceFamily: string,
    index: number,
  ) => {
    const e = el as HTMLElement;
    const cs = getComputedStyle(e);
    const rect = e.getBoundingClientRect();
    const tm = textMetrics(e);
    const aria = e.getAttribute("aria-pressed");
    const firstClass =
      Array.from(e.classList).find((c) => c.startsWith("pb-")) ||
      e.className.toString().split(" ")[0] ||
      "";
    const text = (e.getAttribute("aria-label") || e.textContent || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 40);
    const before = getComputedStyle(e, "::before");
    void before;
    return {
      index,
      surface,
      overlay: overlay === "" ? undefined : overlay,
      family: forceFamily !== "" ? forceFamily : familyOf(e),
      variant: e.getAttribute("data-variant") || "",
      size: e.getAttribute("data-size") || "",
      tag: e.tagName.toLowerCase(),
      label: `${firstClass} ${text}`.trim(),
      rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
      hit: hitBox(e, rect),
      disabled:
        (e as HTMLButtonElement).disabled === true ||
        e.hasAttribute("data-disabled") ||
        e.getAttribute("aria-disabled") === "true",
      loading: e.hasAttribute("data-loading") || e.getAttribute("aria-busy") === "true",
      pressed: aria === "true" || aria === "false" ? aria : undefined,
      popup:
        e.hasAttribute("data-popup-open") ||
        e.hasAttribute("aria-haspopup") ||
        e.hasAttribute("aria-expanded"),
      inRow: e.closest(".pb-row, [data-draft-row]") !== null,
      touchAction: cs.touchAction,
      userSelect: cs.userSelect || cs.webkitUserSelect,
      cursor: cs.cursor,
      padding: {
        l: px(cs.paddingLeft),
        r: px(cs.paddingRight),
        t: px(cs.paddingTop),
        b: px(cs.paddingBottom),
      },
      fontSize: px(cs.fontSize),
      fontWeight: parseInt(cs.fontWeight, 10) || 400,
      lineHeight: cs.lineHeight,
      borderRadius: cs.borderTopLeftRadius,
      hasChrome:
        (cs.borderTopStyle !== "none" &&
          px(cs.borderTopWidth) > 0 &&
          parseColor(cs.borderTopColor).a > 0.02) ||
        parseColor(cs.backgroundColor).a > 0.02,
      hasIcon: tm.hasIcon,
      hasLabel: tm.hasLabel,
      iconDelta: tm.iconDelta,
      gap: tm.gap,
      contained: tm.contained,
      hasBusyIndicator:
        e.hasAttribute("data-loading") ||
        e.getAttribute("aria-busy") === "true" ||
        e.querySelector("[data-spinner], .pb-spinner, [role=progressbar]") !== null,
      transitionMs: durations(e),
      rest: snap(e),
    };
  };
  w["__pb"] = {
    els,
    parseColor,
    snap,
    settle,
    /** Register every visible button not yet seen. Returns the new indices. */
    collect(selector: string, surface: string, overlay: string): Array<unknown> {
      const out: Array<unknown> = [];
      for (const el of Array.from(document.querySelectorAll(selector))) {
        if (seen.has(el) || !visibleEl(el)) continue;
        seen.add(el);
        els.push(el);
        out.push(describeEl(el, surface, overlay, "", els.length - 1));
      }
      return out;
    },
    /** Register one element from the closed bar (`this` of `Runtime.callFunctionOn`). */
    register(el: Element, surface: string): unknown {
      if (seen.has(el) || !visibleEl(el)) return null;
      seen.add(el);
      els.push(el);
      return describeEl(el, surface, "", "bar", els.length - 1);
    },
    prepare(i: number): { x: number; y: number } {
      const el = els[i] as HTMLElement;
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    },
    rect(i: number) {
      const r = (els[i] as HTMLElement).getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    },
    restSnap(i: number) {
      settle();
      return snap(els[i]!);
    },
    hoverInfo(i: number) {
      settle();
      const el = els[i]!;
      return { hovered: el.matches(":hover"), snap: snap(el) };
    },
    activeInfo(i: number) {
      settle();
      const el = els[i]!;
      return { active: el.matches(":active"), snap: snap(el) };
    },
    focusInfo(i: number) {
      const el = els[i] as HTMLElement;
      el.focus({ preventScroll: true });
      settle();
      const out = {
        focused: el.matches(":focus"),
        snap: snap(el),
        clips: clips(el),
        rect: el.getBoundingClientRect(),
      };
      return {
        focused: out.focused,
        snap: out.snap,
        clips: out.clips,
        rect: { x: out.rect.left, y: out.rect.top, w: out.rect.width, h: out.rect.height },
      };
    },
    blur(i: number): void {
      (els[i] as HTMLElement).blur();
    },
    /** Flip an attribute, read the state and the content shift, and restore the attribute. */
    flip(i: number, attr: string, value: string) {
      const el = els[i] as HTMLElement;
      const had = el.getAttribute(attr);
      const before = (() => {
        const r = el.getBoundingClientRect();
        return r.left;
      })();
      const beforeW = el.getBoundingClientRect().width;
      el.setAttribute(attr, value);
      settle();
      const after = el.getBoundingClientRect();
      const out = {
        snap: snap(el),
        shift: Math.abs(after.width - beforeW) + Math.abs(after.left - before),
      };
      if (had === null) el.removeAttribute(attr);
      else el.setAttribute(attr, had);
      settle();
      return out;
    },
    pointerKind(): { hover: boolean } {
      return { hover: matchMedia("(hover:hover) and (pointer:fine)").matches };
    },
    transitions(): Array<number> {
      return els.map((el) => durations(el));
    },
    forced(): Array<boolean> {
      return els.map((el) => {
        const cs = getComputedStyle(el);
        const border = cs.borderTopStyle !== "none" && px(cs.borderTopWidth) >= 1;
        const outline = cs.outlineStyle !== "none" && px(cs.outlineWidth) >= 1;
        return border || outline;
      });
    },
    forcedFocus(i: number): number {
      const el = els[i] as HTMLElement;
      el.focus({ preventScroll: true });
      const cs = getComputedStyle(el);
      const width = cs.outlineStyle === "none" ? 0 : px(cs.outlineWidth);
      el.blur();
      return width;
    },
    overflowX(): number {
      const doc = document.documentElement;
      return Math.max(
        0,
        Math.round(
          Math.max(doc.scrollWidth, document.body ? document.body.scrollWidth : 0) -
            doc.clientWidth,
        ),
      );
    },
    visibleCount(selector: string): number {
      return Array.from(document.querySelectorAll(selector)).filter((el) => visibleEl(el)).length;
    },
    busy(selector: string): { found: boolean; indicated: boolean } {
      const el = document.querySelector(selector);
      if (!el) return { found: false, indicated: false };
      return {
        found: true,
        indicated:
          el.hasAttribute("data-loading") ||
          el.getAttribute("aria-busy") === "true" ||
          el.querySelector("[data-spinner], .pb-spinner, [role=progressbar]") !== null,
      };
    },
  };
};
/* eslint-enable */

const INSTALL = `(${installLib.toString()})()`;

const BUTTON_SELECTOR =
  'button, a.pb-button, a.pb-link-row, a[data-slot="button"], [role="button"]';

// --- Raw shapes from the page ------------------------------------------------------------------

interface RawRecord extends Omit<
  ButtonRecord,
  "reduceTransitionMs" | "forcedBorderVisible" | "probe"
> {
  readonly index: number;
}

interface RawSnap {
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
  readonly backdrop: ReadonlyArray<Rgba>;
  readonly focusVisible: boolean;
}

interface Entry {
  readonly raw: RawRecord;
  probe: Probe | undefined;
  reduceMs: number;
  forced: boolean;
}

const evalPage = <T>(page: Page, expression: string): Promise<T> =>
  page.evaluate(expression) as Promise<T>;

const call = <T>(page: Page, name: string, ...args: ReadonlyArray<unknown>): Promise<T> =>
  evalPage<T>(page, `window.__pb.${name}(${args.map((arg) => JSON.stringify(arg)).join(",")})`);

// --- The closed bar ----------------------------------------------------------------------------

interface CdpNode {
  readonly nodeId: number;
  readonly backendNodeId: number;
  readonly nodeName: string;
  readonly attributes?: ReadonlyArray<string>;
  readonly children?: ReadonlyArray<CdpNode>;
  readonly shadowRoots?: ReadonlyArray<CdpNode>;
  readonly contentDocument?: CdpNode;
}

const classOf = (node: CdpNode): ReadonlyArray<string> => {
  const attrs = node.attributes ?? [];
  const at = attrs.indexOf("class");
  return at < 0 ? [] : (attrs[at + 1] ?? "").split(/\s+/);
};

const collectBarNodes = (node: CdpNode, inBar: boolean, out: Array<CdpNode>): void => {
  const isHost =
    node.nodeName.toLowerCase() === "tailplan-bar" ||
    node.nodeName.toLowerCase() === "pressbed-bar";
  const here = inBar || isHost;
  if (here && (node.nodeName === "BUTTON" || node.nodeName === "A")) {
    const classes = classOf(node);
    if (classes.includes("btn") || classes.includes("brand")) {
      out.push(node);
    }
  }
  for (const child of [...(node.shadowRoots ?? []), ...(node.children ?? [])]) {
    collectBarNodes(child, here, out);
  }
  if (node.contentDocument !== undefined) {
    collectBarNodes(node.contentDocument, here, out);
  }
};

/** Register each button of the closed bar. Returns the raw records. */
const collectBar = async (
  page: Page,
  cdp: CDPSession,
  surface: string,
): Promise<Array<RawRecord>> => {
  const { root } = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as {
    root: CdpNode;
  };
  const nodes: Array<CdpNode> = [];
  collectBarNodes(root, false, nodes);
  const out: Array<RawRecord> = [];
  for (const node of nodes) {
    const { object } = (await cdp.send("DOM.resolveNode", {
      backendNodeId: node.backendNodeId,
    })) as {
      object: { objectId?: string };
    };
    if (object.objectId === undefined) {
      continue;
    }
    const result = (await cdp.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: `function(){return window.__pb.register(this, ${JSON.stringify(surface)})}`,
      returnByValue: true,
    })) as { result: { value?: RawRecord | null } };
    const value = result.result.value;
    if (value !== undefined && value !== null) {
      out.push(value);
    }
  }
  void page;
  return out;
};

// --- Probing -----------------------------------------------------------------------------------

const signature = (record: RawRecord): string =>
  [
    record.family,
    record.variant,
    record.size,
    record.tag,
    record.inRow,
    record.disabled,
    record.loading,
    record.pressed ?? "-",
    record.hasIcon,
    record.hasLabel,
  ].join("|");

const toSnap = (raw: RawSnap): ButtonRecord["rest"] => raw;

const settleFrames = (page: Page): Promise<void> => page.waitForTimeout(30);

const probeOne = async (
  page: Page,
  entry: Entry,
  fine: boolean,
  cropsDir: string | undefined,
  cropName: string,
): Promise<number> => {
  const { index, disabled } = entry.raw;
  const at = await call<{ x: number; y: number }>(page, "prepare", index);
  const x = Math.round(at.x);
  const y = Math.round(at.y);
  let hover: ButtonRecord["rest"] | undefined;
  let active: ButtonRecord["rest"] | undefined;
  await page.mouse.move(1, 1);
  await settleFrames(page);
  await call<RawSnap>(page, "restSnap", index);
  let crops = 0;
  {
    if (fine) {
      await page.mouse.move(x, y);
      const info = await call<{ hovered: boolean; snap: RawSnap }>(page, "hoverInfo", index);
      hover = info.hovered ? toSnap(info.snap) : undefined;
      if (cropsDir !== undefined && info.hovered) {
        const r = await call<{ x: number; y: number; w: number; h: number }>(page, "rect", index);
        await page
          .screenshot({
            path: join(cropsDir, `${cropName}__hover.png`),
            clip: {
              x: Math.max(0, r.x - 8),
              y: Math.max(0, r.y - 8),
              width: Math.max(1, r.w + 16),
              height: Math.max(1, r.h + 16),
            },
          })
          .then(
            () => {
              crops += 1;
            },
            () => undefined,
          );
      }
    } else {
      await page.mouse.move(x, y);
    }
    await page.mouse.down();
    const act = await call<{ active: boolean; snap: RawSnap }>(page, "activeInfo", index);
    active = act.active ? toSnap(act.snap) : undefined;
    await page.mouse.move(1, 1);
    await page.mouse.up();
    await page.mouse.move(1, 1);
  }
  // Keyboard modality, then focus.
  let focus: ButtonRecord["rest"] | undefined;
  let clips: Probe["clips"] = [];
  let rectNow = entry.raw.rect;
  if (!disabled) {
    await page.keyboard.press("Shift");
    const info = await call<{
      focused: boolean;
      snap: RawSnap;
      clips: typeof clips;
      rect: typeof rectNow;
    }>(page, "focusInfo", index);
    if (info.focused && info.snap.focusVisible) {
      focus = toSnap(info.snap);
      clips = info.clips;
      rectNow = info.rect;
      if (cropsDir !== undefined) {
        await page
          .screenshot({
            path: join(cropsDir, `${cropName}__focus.png`),
            clip: {
              x: Math.max(0, rectNow.x - 10),
              y: Math.max(0, rectNow.y - 10),
              width: Math.max(1, rectNow.w + 20),
              height: Math.max(1, rectNow.h + 20),
            },
          })
          .then(
            () => {
              crops += 1;
            },
            () => undefined,
          );
      }
    }
    await call<void>(page, "blur", index);
  }
  let pressedFlip: ButtonRecord["rest"] | undefined;
  let pressedShift: number | undefined;
  if (entry.raw.pressed !== undefined && !disabled) {
    const flipped = await call<{ snap: RawSnap; shift: number }>(
      page,
      "flip",
      index,
      "aria-pressed",
      entry.raw.pressed === "true" ? "false" : "true",
    );
    // The other state of the toggle: pressed and unpressed must differ, and must not shift.
    pressedFlip = toSnap(flipped.snap);
    pressedShift = flipped.shift;
  }
  let popupOpen: ButtonRecord["rest"] | undefined;
  if (entry.raw.popup && !disabled && entry.raw.pressed === undefined) {
    const flipped = await call<{ snap: RawSnap; shift: number }>(
      page,
      "flip",
      index,
      "data-popup-open",
      "",
    );
    popupOpen = toSnap(flipped.snap);
  }
  entry.probe = {
    hover,
    active,
    focus,
    clips,
    pressedFlip,
    pressedShift,
    popupOpen,
    forcedFocusOutline: undefined,
  };
  return crops;
};

/** Pick the representatives: the first of each signature, up to the cap. */
const pickReps = (entries: ReadonlyArray<Entry>, probed: Set<string>): ReadonlyArray<Entry> => {
  const picked: Array<Entry> = [];
  for (const entry of entries) {
    const key = signature(entry.raw);
    if (!probed.has(key) && picked.length < PROBE_CAP) {
      probed.add(key);
      picked.push(entry);
    }
  }
  return picked;
};

// --- One job -----------------------------------------------------------------------------------

interface Job {
  readonly viewport: ViewportSpec;
  readonly theme: Theme;
  readonly surface: ButtonSurface;
}

interface JobResult {
  readonly job: Job;
  readonly entries: ReadonlyArray<Entry>;
  readonly overflow: number;
  readonly live: ReadonlyArray<LiveLoading>;
  readonly errors: ReadonlyArray<string>;
  readonly crops: number;
}

const sessionOf = (server: ButtonEvalServer, surface: ButtonSurface) =>
  surface.session === "owner"
    ? server.ownerCookie
    : surface.session === "empty"
      ? server.emptyCookie
      : surface.session === "viewer"
        ? server.viewerCookie
        : undefined;

const newContext = async (
  browser: Browser,
  server: ButtonEvalServer,
  job: Job,
): Promise<BrowserContext> => {
  const context = await browser.newContext({
    viewport: { width: job.viewport.width, height: job.viewport.height },
    hasTouch: job.viewport.hasTouch,
    isMobile: job.viewport.isMobile,
    colorScheme: job.theme,
    deviceScaleFactor: 1,
    reducedMotion: "no-preference",
    forcedColors: "none",
  });
  await context.addInitScript((platform: string) => {
    Object.defineProperty(navigator, "platform", { get: () => platform, configurable: true });
  }, job.viewport.platform);
  const session = sessionOf(server, job.surface);
  await context.addCookies([
    { name: THEME_COOKIE, value: job.theme, url: server.baseUrl },
    ...(session === undefined
      ? []
      : [{ name: session.name, value: session.value, url: server.baseUrl }]),
  ]);
  return context;
};

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

const OVERLAY_STEPS: Readonly<
  Record<NonNullable<ButtonSurface["overlay"]>, ReadonlyArray<OverlayStateIdType>>
> = {
  dashboard: [
    "dashboard-account-open",
    "dashboard-filter-open",
    "dashboard-row-menu-open",
    "dashboard-palette-open",
  ],
  "draft-detail": ["detail-delete-dialog-open", "detail-audit-drawer-open"],
};

const closeOverlays = async (page: Page): Promise<void> => {
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(60);
};

const STATIC_PAGES = async (
  candidateDir: string,
  server: ButtonEvalServer,
  theme: Theme,
): Promise<ReadonlyArray<string>> => {
  const url = pathToFileURL(
    join(candidateDir, "packages", "server", "src", "ui", "document.ts"),
  ).href;
  const doc = (await import(url)) as Record<
    string,
    (...args: ReadonlyArray<unknown>) => Effect.Effect<string | undefined>
  >;
  const base = server.baseUrl;
  const run = (name: string, ...args: ReadonlyArray<unknown>): Promise<string | undefined> =>
    Effect.runPromise(doc[name]!(base, theme, ...args));
  const pages = await Promise.all([
    run("renderKeyOnce", { name: "Evals key", token: "pb_evals_token_0123456789abcdef" }),
    run("renderConnectCode", {
      csrf: "csrf",
      account: "Owner Example",
      expiresInMinutes: 10,
      expiresAt: "in 10 minutes",
      expiresExact: "12:00",
      agentCode: "pressbed connect ABCD-1234",
      npxCode: "npx pressbed connect ABCD-1234",
      uvxCode: "uvx pressbed connect ABCD-1234",
    }),
    run("renderConnectRefused", { readable: ["Evals workspace"] }),
    run("renderNotice", {
      title: "Link expired",
      body: "Ask the owner for a new link.",
      backLabel: "Back to sign in",
    }),
    run("renderSignIn", {
      csrf: "csrf",
      next: "/dashboard",
      tailscale: true,
      apiKey: true,
      oidc: true,
    }),
  ]);
  return pages.filter((page): page is string => page !== undefined);
};

const SPECIMEN = async (candidateDir: string, theme: Theme): Promise<string> => {
  const designUrl = pathToFileURL(
    join(candidateDir, "packages", "server", "src", "design-system", "index.ts"),
  ).href;
  const cssUrl = pathToFileURL(
    join(candidateDir, "packages", "server", "src", "ui", "css.ts"),
  ).href;
  const design = (await import(designUrl)) as {
    Button: (h: unknown, options: Record<string, unknown>) => any;
    IconButton: (h: unknown, options: Record<string, unknown>) => any;
    DESIGN_SYSTEM_CSS: string;
  };
  const css = (await import(cssUrl)) as { MANAGEMENT_CSS: string };
  const { Html, HtmlServer } = await import("effect/ui/html");
  const variants = ["primary", "secondary", "ghost", "destructive", "destructive-outline"] as const;
  const sizes = ["sm", "md", "lg"] as const;
  const Specimen = Html.component({
    name: "ButtonSpecimen",
    props: Schema.Struct({}),
    model: Schema.Null,
    message: Schema.Never,
  }).make({
    init: () => null,
    update: ($: { model: null }) => $.model,
    view: (h: any) => {
      const rows = [] as Array<unknown>;
      for (const state of ["rest", "disabled", "loading"] as const) {
        for (const variant of variants) {
          const cells = sizes.map((size) => {
            const button = design
              .Button(h, { variant, size, disabled: state === "disabled" })
              .attrs(state === "loading" ? { "data-loading": "true", "aria-busy": "true" } : {})
              .children(`${variant} ${size}`);
            return button;
          });
          const icon = design
            .IconButton(h, {
              variant: variant === "ghost" ? "ghost" : variant,
              size: "md",
              icon: "search",
              label: `${variant} icon`,
              disabled: state === "disabled",
            })
            .attrs(state === "loading" ? { "data-loading": "true", "aria-busy": "true" } : {});
          rows.push(
            h.div
              .attrs({
                style: "display:flex;flex-wrap:wrap;gap:12px;align-items:center;padding:6px 0",
              })
              .children(...cells, icon),
          );
        }
      }
      return h.div
        .attrs({ style: "padding:24px;background:var(--background);color:var(--foreground)" })
        .children(...rows);
    },
  });
  const rendered = await Effect.runPromise(
    HtmlServer.renderToHtml(Specimen, {}, { static: true }) as unknown as Effect.Effect<{
      html: string;
      head: string;
    }>,
  );
  const dataTheme = ` data-theme="${theme}"`;
  return (
    `<!doctype html><html lang="en"${dataTheme}><head><meta charset="utf-8">` +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">' +
    `<title>Button specimen</title><style>${design.DESIGN_SYSTEM_CSS}${css.MANAGEMENT_CSS}</style>${rendered.head}</head>` +
    `<body>${rendered.html}</body></html>`
  );
};

const runJob = async (
  browser: Browser,
  server: ButtonEvalServer,
  candidateDir: string,
  job: Job,
  cropsDir: string | undefined,
): Promise<JobResult> => {
  const context = await newContext(browser, server, job);
  const page = await context.newPage();
  const errors: Array<string> = [];
  const entries: Array<Entry> = [];
  const live: Array<LiveLoading> = [];
  let overflow = 0;
  let crops = 0;
  const probed = new Set<string>();
  const surface = job.surface;
  const tag = `${surface.id}/${job.viewport.id}/${job.theme}`;
  page.on("pageerror", (error) => {
    errors.push(`${tag}: page error: ${describeError(error).split("\n")[0]}`);
  });
  try {
    const collect = async (overlay: string): Promise<Array<Entry>> => {
      const raws = await call<Array<RawRecord>>(
        page,
        "collect",
        BUTTON_SELECTOR,
        surface.id,
        overlay,
      );
      const fresh = raws
        .slice(0, MAX_BUTTONS_PER_SURFACE)
        .map((raw): Entry => ({ raw, probe: undefined, reduceMs: 0, forced: true }));
      entries.push(...fresh);
      return fresh;
    };
    const probe = async (fresh: ReadonlyArray<Entry>, fine: boolean): Promise<void> => {
      for (const entry of pickReps(fresh, probed)) {
        const name =
          `${surface.id}__${job.viewport.id}__${job.theme}__${entry.raw.index}-${entry.raw.family}-${entry.raw.variant || "none"}`.replace(
            /[^\w.-]+/g,
            "_",
          );
        crops += await probeOne(page, entry, fine, cropsDir, name).catch((cause: unknown) => {
          errors.push(`${tag}: probe ${entry.raw.label}: ${describeError(cause).split("\n")[0]}`);
          return 0;
        });
      }
    };
    if (surface.kind === "page") {
      const url = `${server.baseUrl}${resolvePath(surface.path, { ...server.ids, pendingCode: server.pendingCode })}`;
      await page.goto(url, { waitUntil: "load", timeout: NAVIGATION_MS });
      if (surface.hydrated) {
        await waitReady(page);
      } else {
        await page.waitForTimeout(120);
      }
    } else if (surface.kind === "specimen") {
      await page.setContent(await SPECIMEN(candidateDir, job.theme), { waitUntil: "load" });
    }
    const sets =
      surface.kind === "static-suite"
        ? await STATIC_PAGES(candidateDir, server, job.theme)
        : [undefined];
    for (const html of sets) {
      if (html !== undefined) {
        await page.setContent(html, { waitUntil: "load" });
      }
      await page.evaluate("document.fonts ? document.fonts.ready.then(() => 0) : 0");
      await page.evaluate(INSTALL);
      const docStart = entries.length;
      const fine = (await call<{ hover: boolean }>(page, "pointerKind")).hover;
      overflow = Math.max(overflow, await call<number>(page, "overflowX"));
      const fresh = await collect("");
      if (surface.id.startsWith("reader")) {
        const cdp = await context.newCDPSession(page);
        const bar = await collectBar(page, cdp, surface.id);
        const barEntries = bar.map((raw): Entry => ({
          raw,
          probe: undefined,
          reduceMs: 0,
          forced: true,
        }));
        entries.push(...barEntries);
        await probe(barEntries, fine);
        await cdp.detach().catch(() => undefined);
      }
      await probe(fresh, fine);
      if (surface.overlay !== undefined) {
        for (const state of OVERLAY_STEPS[surface.overlay]) {
          await closeOverlays(page);
          const opened = await openState(page, state).then(
            () => true,
            (cause: unknown) => {
              errors.push(`${tag}: ${state}: ${describeError(cause).split("\n")[0]}`);
              return false;
            },
          );
          if (!opened) {
            continue;
          }
          await page.waitForTimeout(80);
          const more = await collect(state);
          await probe(more, fine);
        }
        await closeOverlays(page);
      }
      if (surface.liveLoading === true) {
        let release: (() => void) | undefined;
        await page.route("**/*", async (route) => {
          if (route.request().method() === "GET" || route.request().method() === "HEAD") {
            await route.continue();
            return;
          }
          await new Promise<void>((done) => {
            release = done;
            setTimeout(done, 2_500);
          });
          await route.abort().catch(() => undefined);
        });
        const inviteInput = page.locator("form.pb-share-invite input").first();
        if ((await inviteInput.count()) > 0) {
          await inviteInput.fill("alex@example.com").catch(() => undefined);
          await wait(50);
        }
        const submitSelector = 'form.pb-share-invite button[type="submit"]';
        const fallbackSelector = 'main .pb-button[data-variant="primary"]';
        const hasInviteSubmit = (await page.locator(submitSelector).count()) > 0;
        const targetSelector = hasInviteSubmit ? submitSelector : fallbackSelector;
        const handle = page.locator(`${targetSelector}:not(:disabled)`).first();
        if ((await handle.count()) > 0) {
          await handle.click({ timeout: 2_000, noWaitAfter: true }).catch(() => undefined);
          await wait(250);
          const state = await call<{ found: boolean; indicated: boolean }>(
            page,
            "busy",
            targetSelector,
          );
          live.push({ surface: surface.id, pressed: true, indicated: state.indicated });
        } else {
          live.push({ surface: surface.id, pressed: false, indicated: false });
        }
        release?.();
        await page.unroute("**/*").catch(() => undefined);
      }
      // Reduced motion and forced colors read the same elements again.
      const mine = entries.slice(docStart);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.waitForTimeout(30);
      const reduce = await call<Array<number>>(page, "transitions");
      await page.emulateMedia({ reducedMotion: "no-preference", forcedColors: "active" });
      await page.waitForTimeout(30);
      const forced = await call<Array<boolean>>(page, "forced");
      const forcedFocus = new Map<number, number>();
      for (const entry of mine) {
        if (entry.probe?.focus !== undefined) {
          await page.keyboard.press("Shift");
          forcedFocus.set(
            entry.raw.index,
            await call<number>(page, "forcedFocus", entry.raw.index).catch(() => 0),
          );
        }
      }
      await page.emulateMedia({ forcedColors: "none" });
      for (const entry of mine) {
        entry.reduceMs = Math.round(reduce[entry.raw.index] ?? 0);
        entry.forced = forced[entry.raw.index] ?? false;
        if (entry.probe !== undefined) {
          entry.probe = { ...entry.probe, forcedFocusOutline: forcedFocus.get(entry.raw.index) };
        }
      }
    }
  } catch (cause) {
    errors.push(`${tag}: ${describeError(cause).split("\n")[0]}`);
  } finally {
    await context.close().catch(() => undefined);
  }
  return { job, entries, overflow, live, errors, crops };
};

// --- Assembly ----------------------------------------------------------------------------------

const asRecord = (entry: Entry): ButtonRecord => {
  const { index: _index, ...rest } = entry.raw;
  return {
    ...rest,
    transitionMs: Math.round(entry.raw.transitionMs),
    reduceTransitionMs: entry.reduceMs,
    forcedBorderVisible: entry.forced,
    probe: entry.probe,
  };
};

const canvasOf = (theme: Theme): Rgba =>
  theme === "dark" ? { r: 18, g: 18, b: 18, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };

/** Run the matrix. Returns one measurement per viewport and theme. */
export const runButtonEval = (
  options: ButtonEvalOptions = {},
): Effect.Effect<ButtonEvalRun, ButtonMeasureError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = Date.now();
      const viewports = options.viewports ?? DEV_VIEWPORTS;
      const themes = options.themes ?? THEMES;
      const candidate = options.candidateDir ?? REPO_ROOT;
      const surfaces = DEV_SURFACES.filter(
        (surface) => options.filter === undefined || surface.id.includes(options.filter),
      );
      const server = yield* startButtonEvalServer({ candidateDir: options.candidateDir }).pipe(
        Effect.mapError((error) => new ButtonMeasureError({ message: error.message })),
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
            new ButtonMeasureError({ message: `chromium: ${describeError(cause)}` }),
        }),
        (b) => Effect.promise(() => b.close()),
      );
      const cropsDir = options.captureCropsDir;
      if (cropsDir !== undefined) {
        mkdirSync(cropsDir, { recursive: true });
      }
      const jobs: Array<Job> = [];
      for (const viewport of viewports) {
        for (const theme of themes) {
          for (const surface of surfaces) {
            jobs.push({ viewport, theme, surface });
          }
        }
      }
      void HYDRATE_MS;
      const results = yield* Effect.forEach(
        jobs,
        (job) =>
          Effect.tryPromise({
            try: () => runJob(browser, server, candidate, job, cropsDir),
            catch: (cause) =>
              new ButtonMeasureError({ message: `${job.surface.id}: ${describeError(cause)}` }),
          }),
        { concurrency: CONCURRENCY },
      );
      const cells: Array<CellMeasurement> = [];
      for (const viewport of viewports) {
        for (const theme of themes) {
          const mine = results.filter(
            (result) => result.job.viewport.id === viewport.id && result.job.theme === theme,
          );
          const inventory: Record<string, number> = {};
          const overflowList: Array<{ surface: string; px: number }> = [];
          for (const result of mine) {
            inventory[result.job.surface.id] = result.entries.length;
            if (result.overflow > 0) {
              overflowList.push({ surface: result.job.surface.id, px: result.overflow });
            }
          }
          cells.push({
            viewport: { id: viewport.id, width: viewport.width, hasTouch: viewport.hasTouch },
            theme,
            canvas: canvasOf(theme),
            buttons: mine.flatMap((result) => result.entries.map(asRecord)),
            overflow: overflowList,
            inventory,
            live: mine.flatMap((result) => result.live),
            errors: mine.flatMap((result) => result.errors),
          });
        }
      }
      return {
        cells,
        runtimeMs: Date.now() - started,
        cropCount: results.reduce((sum, result) => sum + result.crops, 0),
      };
    }),
  );
