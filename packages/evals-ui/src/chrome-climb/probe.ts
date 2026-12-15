/**
 * The in-page probe of the chrome hill-climb. `inspectChrome` runs inside the page and reads only
 * what a person sees: boxes, computed styles, roles and the data attributes. It never relies on a
 * class that only one version of the dashboard has, so it reads today's chrome and the merged one.
 *
 * `factsOf` is the same function with a typed result. The scorer in `score.ts` is pure.
 */
import type { Page } from "playwright-core";

export interface ItemBox {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
  readonly tile: boolean;
}

export interface TabFacts {
  readonly count: number;
  /** The tab strip is wider than its box. */
  readonly scrolls: boolean;
  /** The strip scrolls on its own: `overflow-x` is auto or scroll. */
  readonly scrollable: boolean;
  /** A mask, a gradient pseudo-element or a fade sibling hints that more tabs sit off screen. */
  readonly fade: boolean;
  /** Every tab is inside the viewport, or the strip can scroll to it. */
  readonly reachable: boolean;
  readonly activeVisible: boolean;
}

export interface DuplicateFacts {
  readonly searchInputs: number;
  /** Texts that two or more visible leaves of the page chrome repeat. */
  readonly repeatedTexts: ReadonlyArray<string>;
  readonly filterUis: number;
  readonly sortUis: number;
}

export interface ChromeFacts {
  readonly vw: number;
  readonly vh: number;
  readonly items: ReadonlyArray<ItemBox>;
  /** The bottom edge of the lowest chrome control or band above the first item. */
  readonly chromeBottom: number;
  /** Rows of controls above the first item: each is one horizontal band. */
  readonly controlRows: number;
  /** Rows that hold one control narrower than half of the viewport. */
  readonly orphanRows: number;
  readonly tabs: TabFacts;
  readonly duplicates: DuplicateFacts;
  /** Which required controls a person can reach. */
  readonly controls: Readonly<Record<string, boolean>>;
  readonly minChromeFont: number;
  readonly minItemFont: number;
  /** Width and height of each visible card media. */
  readonly media: ReadonlyArray<{ readonly width: number; readonly height: number }>;
  /** The gap between the lowest chrome control and the first item. */
  readonly bandGap: number | null;
  readonly processingChip: boolean;
}

/**
 * Runs in the page. Everything it needs is defined inside, because Playwright sends its source
 * text to the browser.
 */
export const inspectChrome = (): ChromeFacts => {
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const round = (value: number): number => Math.round(value * 100) / 100;
  const shows = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) {
      return false;
    }
    if (rect.right <= 0 || rect.left >= vw || rect.bottom <= 0) {
      return false;
    }
    for (let node: Element | null = element; node !== null; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        return false;
      }
      if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true") {
        return false;
      }
    }
    return true;
  };
  const all = (selector: string): ReadonlyArray<Element> =>
    [...document.querySelectorAll(selector)].filter(shows);
  const textOf = (element: Element): string =>
    (element.textContent ?? "").replace(/\s+/g, " ").trim();
  const labelOf = (element: Element): string =>
    `${element.getAttribute("aria-label") ?? ""} ${textOf(element)}`.trim();

  // Items: the draft rows and the cards.
  const itemElements = all(".pb-row, .pb-tile, [data-draft-row]").filter(
    (element) => element.closest(".pb-sr-only") === null,
  );
  const seen = new Set<Element>();
  const items: Array<ItemBox> = [];
  for (const element of itemElements) {
    if (
      seen.has(element) ||
      itemElements.some((other) => other !== element && other.contains(element))
    ) {
      continue;
    }
    seen.add(element);
    const rect = element.getBoundingClientRect();
    items.push({
      top: round(rect.top),
      bottom: round(rect.bottom),
      left: round(rect.left),
      width: round(rect.width),
      height: round(rect.height),
      tile: element.matches(".pb-tile") || element.querySelector(".pb-card-media") !== null,
    });
  }
  items.sort((a, b) => a.top - b.top || a.left - b.left);
  const firstTop = items[0]?.top ?? null;

  // Controls above the first item (or all of the page chrome when there is no item).
  const CONTROLS =
    'a[href], button, input:not([type="hidden"]), select, textarea, [role="tab"], [role="button"], [tabindex]:not([tabindex="-1"])';
  const limit = firstTop ?? vh;
  const above = all(CONTROLS).filter((element) => {
    if (
      element.closest(
        '.pb-sr-only, .pb-row, .pb-tile, .pb-list, .pb-grid, .pb-fav, [role="dialog"], dialog',
      ) !== null
    ) {
      return false;
    }
    if (element.closest("input, textarea") !== null && !element.matches("input, textarea")) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return (
      rect.bottom <= limit + 1 &&
      rect.height >= 16 &&
      getComputedStyle(element).position !== "fixed"
    );
  });
  const boxes = above
    .filter((element) => !above.some((other) => other !== element && other.contains(element)))
    .map((element) => element.getBoundingClientRect());
  boxes.sort((a, b) => a.top - b.top);
  const rows: Array<Array<DOMRect>> = [];
  for (const rect of boxes) {
    const last = rows[rows.length - 1];
    const lastCenter =
      last === undefined
        ? 0
        : last.reduce((sum, box) => sum + box.top + box.height / 2, 0) / last.length;
    const center = rect.top + rect.height / 2;
    const height = last === undefined ? 0 : Math.max(...last.map((box) => box.height));
    if (last !== undefined && Math.abs(center - lastCenter) <= Math.max(10, height / 2)) {
      last.push(rect);
    } else {
      rows.push([rect]);
    }
  }
  const orphanRows = rows.filter(
    (row) => row.length === 1 && (row[0]?.width ?? vw) < vw * 0.5,
  ).length;
  const chromeBottom = boxes.length === 0 ? 0 : Math.max(...boxes.map((rect) => rect.bottom));

  // View tabs.
  const tabLinks = all('.pb-view-tab, [role="tab"]');
  const strip = tabLinks[0]?.parentElement ?? null;
  let tabs: TabFacts = {
    count: tabLinks.length,
    scrolls: false,
    scrollable: false,
    fade: false,
    reachable: true,
    activeVisible: true,
  };
  if (strip !== null && tabLinks.length > 0) {
    const style = getComputedStyle(strip);
    const scrolls = strip.scrollWidth > strip.clientWidth + 1;
    const scrollable = style.overflowX === "auto" || style.overflowX === "scroll";
    const stripRect = strip.getBoundingClientRect();
    const hasMask = (element: Element): boolean => {
      const cs = getComputedStyle(element);
      const mask = cs.maskImage || cs.getPropertyValue("-webkit-mask-image");
      return mask !== "" && mask !== "none";
    };
    const hasGradient = (element: Element, pseudo: string): boolean => {
      const cs = getComputedStyle(element, pseudo);
      return (
        cs.content !== "none" && cs.content !== "normal" && cs.backgroundImage.includes("gradient")
      );
    };
    const holders: Array<Element> = [strip];
    if (strip.parentElement !== null) {
      holders.push(strip.parentElement);
    }
    const fade =
      holders.some(
        (element) =>
          hasMask(element) || hasGradient(element, "::before") || hasGradient(element, "::after"),
      ) ||
      [...(strip.parentElement?.children ?? [])].some(
        (sibling) =>
          sibling !== strip &&
          /fade|shadow|mask/i.test(String(sibling.className)) &&
          shows(sibling),
      );
    const outside = tabLinks.some((tab) => {
      const rect = tab.getBoundingClientRect();
      return rect.left < -1 || rect.right > vw + 1;
    });
    const active = tabLinks.find(
      (tab) =>
        tab.getAttribute("aria-current") !== null || tab.getAttribute("aria-selected") === "true",
    );
    const activeRect = active?.getBoundingClientRect();
    const activeVisible =
      activeRect === undefined ||
      (activeRect.left >= stripRect.left - 1 && activeRect.right <= stripRect.right + 1);
    // The strip can lose tabs only when it scrolls or clips them without a way to the rest.
    const clipped = scrolls && !scrollable;
    tabs = {
      count: tabLinks.length,
      scrolls,
      scrollable,
      fade,
      reachable: !clipped && (!outside || scrollable),
      activeVisible,
    };
  }

  // Duplicates.
  const searchInputs = all('input[type="search"], [role="searchbox"], input[name="q"]').filter(
    (element) => element.closest('[role="dialog"], dialog, .pb-palette') === null,
  ).length;
  const regions = all('header, .pb-subnav, .pb-page-head, h1, h2, [role="banner"]');
  const counts = new Map<string, number>();
  // A region can sit inside another one (the sub navigation inside the header): count a leaf once.
  const counted = new Set<Element>();
  for (const region of regions) {
    for (const leaf of [region, ...region.querySelectorAll("*")]) {
      if (counted.has(leaf)) {
        continue;
      }
      counted.add(leaf);
      if (leaf.children.length > 0 || !shows(leaf) || leaf.closest(".pb-view-tabs") !== null) {
        continue;
      }
      const text = textOf(leaf).toLowerCase();
      if (text.length >= 3 && text.length <= 40) {
        counts.set(text, (counts.get(text) ?? 0) + 1);
      }
    }
  }
  const repeatedTexts = [...counts.entries()]
    .filter(([, n]) => n > 1)
    .map(([text]) => text)
    .sort();
  const buttons = all('button, [role="button"]');
  const filterUis = buttons.filter((button) =>
    /^(tags?|filter)\b/i.test(labelOf(button).replace(/^\W+/, "")),
  ).length;
  const sortUis =
    all(".pb-order").length +
    buttons.filter((button) => /^display\b/i.test(labelOf(button).replace(/^\W+/, ""))).length;

  // Required controls.
  const any = (selector: string): boolean => all(selector).length > 0;
  const named = (pattern: RegExp): boolean =>
    buttons.some((button) => pattern.test(labelOf(button).replace(/^\W+/, "")));
  const accountMenu = any(".pb-account-trigger");
  const controls: Record<string, boolean> = {
    search:
      searchInputs > 0 ||
      any('button[aria-label*="search" i]:not(.pb-command-trigger), [data-action="search"]'),
    filter: named(/^filter/i) || named(/^tags?\b/i),
    display: named(/^display/i),
    layout:
      any('.pb-layout, [data-layout-toggle], button[aria-label*="layout" i]') || named(/^display/i),
    favorites:
      tabLinks.some((tab) => /favorite|★/i.test(labelOf(tab))) ||
      any(".pb-fav, .pb-star, [data-favorites]"),
    nav: any('a[href*="/connect"]') || accountMenu,
    theme: any("[data-theme-toggle]") || accountMenu,
    upload: any('[data-action="upload"]'),
  };

  // Type.
  const fontOf = (element: Element): number => parseFloat(getComputedStyle(element).fontSize);
  const textual = above.filter((element) => textOf(element) !== "" || element.matches("input"));
  const minChromeFont = textual.length === 0 ? 0 : Math.min(...textual.map(fontOf));
  const titles = [...seen]
    .slice(0, 12)
    .map((element) => element.querySelector("a[href]"))
    .filter((link): link is Element => link !== null && textOf(link) !== "");
  const minItemFont = titles.length === 0 ? 0 : Math.min(...titles.map(fontOf));
  const media = all(".pb-card-media").map((element) => {
    const rect = element.getBoundingClientRect();
    return { width: round(rect.width), height: round(rect.height) };
  });

  return {
    vw,
    vh,
    items,
    chromeBottom: round(chromeBottom),
    controlRows: rows.length,
    orphanRows,
    tabs,
    duplicates: { searchInputs, repeatedTexts, filterUis, sortUis },
    controls,
    minChromeFont,
    minItemFont,
    media,
    bandGap: firstTop === null ? null : round(firstTop - chromeBottom),
    processingChip: any('.pb-chip, [data-status="processing"], .pb-pill'),
  };
};

export const factsOf = (page: Page): Promise<ChromeFacts> => page.evaluate(inspectChrome);
