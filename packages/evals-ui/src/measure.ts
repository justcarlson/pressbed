/**
 * Take a `PageMeasure` from a live page. `collect` runs inside the browser, so it holds no import
 * and no outside name: Playwright sends its source text to the page.
 */
import type { Page } from "playwright-core";
import { RAW_BYTES } from "./checks.ts";
import type { PageMeasure } from "./checks.ts";
import type { ThemeIdType } from "./schema.ts";

interface CollectArgs {
  readonly rawBytes: string;
  readonly theme: string;
}

/** Runs in the page. Keep it free of any outside reference. */
const collect = (args: CollectArgs): PageMeasure => {
  const root: Element = document.querySelector("#app") ?? document.body;
  const box = (el: Element) => {
    const rect = el.getBoundingClientRect();
    return {
      x: rect.left + window.scrollX,
      y: rect.top + window.scrollY,
      width: rect.width,
      height: rect.height,
    };
  };
  const visible = (el: Element): boolean => {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      Number(style.opacity) > 0 &&
      rect.width >= 2 &&
      rect.height >= 2
    );
  };
  const label = (el: Element): string =>
    (el.getAttribute("aria-label") ?? el.textContent ?? el.getAttribute("name") ?? el.tagName)
      .replace(/\s+/g, " ")
      .trim();

  // Rows and their plumb-line columns.
  const columnSelectors: Record<string, string> = {
    title: '[data-col="title"], .row-title',
    version: '[data-col="version"], .ver',
    age: '[data-col="age"], time',
  };
  const actionSelector =
    "[data-row-action], button:not(.star):not([data-row-action-ignore]), a.share-link, a.details";
  const rows = [
    ...document.querySelectorAll('[data-draft-row], article.draft-row, [data-testid="draft-row"]'),
  ]
    .filter(visible)
    .map((row, index) => {
      const columns: Record<string, ReturnType<typeof box> | null> = {};
      for (const [name, selector] of Object.entries(columnSelectors)) {
        const el = [...row.querySelectorAll(selector)].find(visible);
        columns[name] = el === undefined ? null : box(el);
      }
      const actionEls = [...row.querySelectorAll(actionSelector)].filter(visible);
      const first = actionEls[0];
      columns["actions"] = first === undefined ? null : box(first);
      return {
        id: row.getAttribute("data-draft-id") ?? `row-${index}`,
        columns,
        actions: actionEls.map((el) => {
          const style = getComputedStyle(el);
          const fontSize = Number.parseFloat(style.fontSize) || 14;
          const lineHeight = Number.parseFloat(style.lineHeight);
          return {
            label: label(el),
            box: box(el),
            lineHeight: Number.isFinite(lineHeight) ? lineHeight : fontSize * 1.2,
          };
        }),
      };
    });

  // Contrast: every visible text node, with its color laid over the backgrounds behind it.
  const channels = (color: string): [number, number, number, number] => {
    const m = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?/.exec(color);
    if (m === null) return [0, 0, 0, 0];
    const a =
      m[4] === undefined ? 1 : m[4].endsWith("%") ? Number.parseFloat(m[4]) / 100 : Number(m[4]);
    return [Number(m[1]), Number(m[2]), Number(m[3]), a];
  };
  const backdrop = (el: Element): string | null => {
    const stack: Array<[number, number, number, number]> = [];
    for (let node: Element | null = el; node !== null; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.backgroundImage !== "none") return null;
      const c = channels(style.backgroundColor);
      if (c[3] > 0) stack.push(c);
      if (c[3] >= 1) break;
    }
    let [r, g, b] = [255, 255, 255];
    for (const [cr, cg, cb, ca] of stack.reverse()) {
      r = cr * ca + r * (1 - ca);
      g = cg * ca + g * (1 - ca);
      b = cb * ca + b * (1 - ca);
    }
    return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
  };
  const seen = new Set<string>();
  const contrast: Array<PageMeasure["contrast"][number]> = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (
    let node = walker.nextNode();
    node !== null && contrast.length < 400;
    node = walker.nextNode()
  ) {
    const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    const el = node.parentElement;
    if (text === "" || el === null) continue;
    if (el.closest("script, style, noscript, option, [aria-hidden='true'], [disabled], [hidden]"))
      continue;
    if (!visible(el)) continue;
    const style = getComputedStyle(el);
    const bg = backdrop(el);
    if (bg === null) continue;
    const fontPx = Number.parseFloat(style.fontSize) || 14;
    const bold = Number.parseInt(style.fontWeight, 10) >= 700;
    const key = `${style.color}|${bg}|${fontPx}|${bold}`;
    if (seen.has(key)) continue;
    seen.add(key);
    contrast.push({ text, fg: style.color, bg, fontPx, bold });
  }

  // Touch targets: every visible control. Inline links inside a sentence are exempt (WCAG 2.5.8).
  const targetSelector =
    "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab]";
  const touchTargets = [...document.querySelectorAll(targetSelector)]
    .filter(visible)
    .filter((el) => el.tagName !== "A" || getComputedStyle(el).display !== "inline")
    .map((el) => {
      const own = el.getBoundingClientRect();
      const wrap = el.closest("label");
      const rect = el.tagName === "INPUT" && wrap !== null ? wrap.getBoundingClientRect() : own;
      return { label: label(el), width: rect.width, height: rect.height };
    });

  const tabular = [...document.querySelectorAll(".pb-tabular")];
  const metas = [...document.querySelectorAll('meta[name="theme-color"]')];
  const themeMeta =
    metas.find((meta) => {
      const media = meta.getAttribute("media");
      return media === null || media === "" || window.matchMedia(media).matches;
    }) ?? null;
  const solid = (el: Element): string | null => {
    const c = channels(getComputedStyle(el).backgroundColor);
    return c[3] > 0 ? getComputedStyle(el).backgroundColor : null;
  };
  const rawBytesPattern = new RegExp(args.rawBytes, "g");

  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    root: document.querySelector("#app") === null ? "body" : "app",
    rows,
    rawSelects: root.querySelectorAll("select").length,
    rawDetails: root.querySelectorAll("details").length,
    tabularMissing: tabular.filter(
      (el) => !getComputedStyle(el).fontVariantNumeric.includes("tabular-nums"),
    ).length,
    tabularTotal: tabular.length,
    emptyCodes: [...root.querySelectorAll("code")].filter(
      (el) => (el.textContent ?? "").trim() === "",
    ).length,
    rawBytes: ((root as HTMLElement).innerText ?? "").match(rawBytesPattern) ?? [],
    themeColorMeta: themeMeta?.getAttribute("content") ?? null,
    pageBackground: solid(document.body) ?? solid(document.documentElement) ?? "rgb(255, 255, 255)",
    contrast,
    touchTargets,
  };
};

export const measurePage = (page: Page, theme: ThemeIdType): Promise<PageMeasure> =>
  page.evaluate(collect, { rawBytes: RAW_BYTES.source, theme });
