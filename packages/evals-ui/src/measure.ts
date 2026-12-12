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
  const root: Element = document.querySelector("#app, #pb-app") ?? document.body;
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
  const fallbackActionSelector =
    'button:not(.star):not([role="checkbox"]):not([data-row-action-ignore]), a.share-link, a.details';
  const textBoxHeight = (el: Element): number => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let minTop = Number.POSITIVE_INFINITY;
    let maxBottom = Number.NEGATIVE_INFINITY;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if ((node.textContent ?? "").trim() === "") continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getBoundingClientRect();
      if (rect.height > 0) {
        if (rect.top < minTop) minTop = rect.top;
        if (rect.bottom > maxBottom) maxBottom = rect.bottom;
      }
    }
    return minTop <= maxBottom ? maxBottom - minTop : 0;
  };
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
      const explicitActions = [...row.querySelectorAll("[data-row-action]")].filter(visible);
      const actionEls =
        explicitActions.length > 0
          ? explicitActions
          : [...row.querySelectorAll(fallbackActionSelector)].filter(visible);
      const first = actionEls[0];
      columns["actions"] = first === undefined ? null : box(first);
      return {
        id: row.getAttribute("data-draft-id") ?? `row-${index}`,
        columns,
        actions: actionEls.map((el) => {
          const style = getComputedStyle(el);
          const fontSize = Number.parseFloat(style.fontSize) || 14;
          const parsedLineHeight = Number.parseFloat(style.lineHeight);
          const lineHeight = Math.max(
            Number.isFinite(parsedLineHeight) ? parsedLineHeight : 0,
            fontSize * 1.2,
          );
          return {
            label: label(el),
            box: box(el),
            textHeight: textBoxHeight(el),
            lineHeight,
          };
        }),
      };
    });

  // Contrast: normalize CSS Color 4 values (oklch, color(srgb ...)) via 1x1 canvas when needed.
  const probeCanvas = document.createElement("canvas");
  probeCanvas.width = 1;
  probeCanvas.height = 1;
  const probeCtx = probeCanvas.getContext("2d", { willReadFrequently: true });
  const channels = (color: string): [number, number, number, number] => {
    const m = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?/.exec(color);
    if (m !== null) {
      const a =
        m[4] === undefined ? 1 : m[4].endsWith("%") ? Number.parseFloat(m[4]) / 100 : Number(m[4]);
      return [Number(m[1]), Number(m[2]), Number(m[3]), a];
    }
    if (probeCtx === null || color === "" || color === "transparent") return [0, 0, 0, 0];
    probeCtx.clearRect(0, 0, 1, 1);
    probeCtx.fillStyle = "rgba(0, 0, 0, 0)";
    probeCtx.fillStyle = color;
    probeCtx.fillRect(0, 0, 1, 1);
    const data = probeCtx.getImageData(0, 0, 1, 1).data;
    return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, (data[3] ?? 0) / 255];
  };
  const toRgbString = (c: [number, number, number, number]): string =>
    c[3] >= 0.999
      ? `rgb(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])})`
      : `rgba(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])}, ${Math.round(c[3] * 1000) / 1000})`;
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
  const contrastIn = (scope: Element, cap: number): Array<PageMeasure["contrast"][number]> => {
    const seen = new Set<string>();
    const samples: Array<PageMeasure["contrast"][number]> = [];
    const textWalker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (
      let node = textWalker.nextNode();
      node !== null && samples.length < cap;
      node = textWalker.nextNode()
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
      const fg = toRgbString(channels(style.color));
      const key = `${fg}|${bg}|${fontPx}|${bold}`;
      if (seen.has(key)) continue;
      seen.add(key);
      samples.push({ text, fg, bg, fontPx, bold });
    }
    return samples;
  };
  const contrast = contrastIn(document.body, 400);

  // Touch targets: every visible control. Inline links inside a sentence are exempt (WCAG 2.5.8).
  const targetSelector =
    "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab], [role=menuitem], [role=option]";
  // The hit rect of a control: its box united with the `::before` and `::after` hit areas that a
  // positioned control grows past its edge. A pseudo-element counts only when it renders content
  // and takes pointer events. The insets of a positioned pseudo-element resolve to used pixels
  // against the padding box of the control.
  const hitBox = (el: Element, base: DOMRect) => {
    let left = base.left;
    let top = base.top;
    let right = base.right;
    let bottom = base.bottom;
    const host = el as HTMLElement;
    if (getComputedStyle(el).position !== "static" && host.clientWidth > 0) {
      const own = el.getBoundingClientRect();
      const padLeft = own.left + host.clientLeft;
      const padTop = own.top + host.clientTop;
      for (const pseudo of ["::before", "::after"]) {
        const ps = getComputedStyle(el, pseudo);
        if (ps.content === "none" || ps.content === "normal" || ps.pointerEvents === "none") {
          continue;
        }
        if (ps.position !== "absolute") continue;
        const num = (value: string): number => {
          const parsed = Number.parseFloat(value);
          return Number.isNaN(parsed) ? 0 : parsed;
        };
        const pl = padLeft + num(ps.left);
        const pt = padTop + num(ps.top);
        const pr = padLeft + host.clientWidth - num(ps.right);
        const pb = padTop + host.clientHeight - num(ps.bottom);
        if (pr - pl <= 0 || pb - pt <= 0) continue;
        left = Math.min(left, pl);
        top = Math.min(top, pt);
        right = Math.max(right, pr);
        bottom = Math.max(bottom, pb);
      }
    }
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  };
  const targetsIn = (scope: ParentNode): Array<PageMeasure["touchTargets"][number]> =>
    [...scope.querySelectorAll(targetSelector)]
      .filter(visible)
      .filter((el) => el.tagName !== "A" || getComputedStyle(el).display !== "inline")
      .map((el) => {
        const own = el.getBoundingClientRect();
        const wrap = el.closest("label");
        const role = el.getAttribute("role");
        const wrapLabel =
          wrap !== null && (el.tagName === "INPUT" || role === "checkbox" || role === "switch");
        const hit = hitBox(el, wrapLabel ? wrap.getBoundingClientRect() : own);
        return { label: label(el), ...hit };
      });
  const touchTargets = targetsIn(document);

  // Read-only inputs, such as the share URL.
  const readonlyInputs = [
    ...new Set(
      [...document.querySelectorAll(".pb-copy-url, input[readonly]")]
        .map((el) => (el instanceof HTMLInputElement ? el : el.querySelector("input")))
        .filter((el): el is HTMLInputElement => el !== null && el.type !== "hidden"),
    ),
  ]
    .filter(visible)
    .map((input) => ({
      label: input.getAttribute("aria-label") ?? (input.value.slice(0, 60) || input.name),
      scrollWidth: input.scrollWidth,
      clientWidth: input.clientWidth,
      textOverflow: getComputedStyle(input).textOverflow,
    }));

  // The open popup: the outermost match of each overlay selector. An inline dialog is page
  // content, not an overlay. A floating .pb-popup (an open select inside a dialog) stays
  // measured even when a dialog contains it.
  const overlaySelector =
    '[role="dialog"]:not([data-inline]), [role="alertdialog"]:not([data-inline]), [role="menu"], [role="listbox"], .pb-popover-popup, .pb-drawer-popup, .pb-popup:not([hidden]):not([data-inline])';
  const matches = [...document.querySelectorAll(overlaySelector)];
  const itemSelector =
    'button, a[href], input:not([type="hidden"]), select, textarea, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="tab"]';
  const overlays = matches
    .filter(
      (el) =>
        el.matches(".pb-popup") || !matches.some((other) => other !== el && other.contains(el)),
    )
    .map((el) => {
      const rect = el.getBoundingClientRect();
      const isVisible = visible(el);
      const scrolls = (node: Element): boolean => {
        const overflowY = getComputedStyle(node).overflowY;
        return (
          (overflowY === "auto" || overflowY === "scroll") &&
          node.scrollHeight > node.clientHeight + 1
        );
      };
      const chain: Array<Element> = [];
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        chain.push(node);
      }
      // Something scrolls it: itself, a child, an ancestor, or the page when it is not fixed.
      const scrollable =
        [el, ...el.querySelectorAll("*")].some(scrolls) ||
        chain.some(scrolls) ||
        (!chain.some((node) => getComputedStyle(node).position === "fixed") &&
          document.documentElement.scrollHeight > window.innerHeight + 1);
      const items = [...el.querySelectorAll(itemSelector)]
        .filter(visible)
        .slice(0, 40)
        .map((item) => {
          const r = item.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          // A point outside the viewport has no hit; the bounds check already judges that.
          const offscreen = cy < 0 || cy > window.innerHeight || cx < 0 || cx > window.innerWidth;
          // Clipped by a user-scrollable container between the item and the popup: reachable by
          // scrolling it. `hidden` and `clip` containers do not count, so they stay occluded.
          let clipped = false;
          for (
            let node = item.parentElement;
            node !== null && node !== el;
            node = node.parentElement
          ) {
            if (scrolls(node)) {
              const box = node.getBoundingClientRect();
              if (cy < box.top || cy > box.bottom) {
                clipped = true;
              }
            }
          }
          const scrolledAway =
            offscreen ||
            clipped ||
            (scrollable &&
              (cy < rect.top || cy > rect.bottom || cx < rect.left || cx > rect.right));
          const hit = document.elementFromPoint(cx, cy);
          // An item under a nested popup (an open select inside a dialog) is covered on purpose.
          // Its positioner is a full-size outside-press layer, so every other control sits under it.
          const nested = hit === null ? null : hit.closest(overlaySelector);
          const layer = hit === null ? null : hit.closest('.pb-positioner, [role="presentation"]');
          const underNestedPopup =
            (nested !== null && nested !== el) ||
            (layer !== null &&
              layer !== el &&
              !layer.contains(el) &&
              !/backdrop/i.test(String(layer.className)));
          const covered =
            !scrolledAway &&
            !underNestedPopup &&
            (hit === null || !(item === hit || item.contains(hit) || hit.contains(item)));
          return { label: label(item), occluded: covered };
        });
      const role = el.getAttribute("role") ?? el.className.toString().split(/\s+/)[0] ?? el.tagName;
      return {
        name: `${role} "${(el.getAttribute("aria-label") ?? label(el)).slice(0, 20)}"`,
        visible: isVisible,
        rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        scrollable,
        items,
        contrast: isVisible ? contrastIn(el, 80) : [],
        touchTargets: isVisible ? targetsIn(el) : [],
      };
    });

  // Controls for the static no-inert-controls rule.
  const buttons = [...document.querySelectorAll("button")]
    .filter(visible)
    .filter((el) => !el.disabled)
    .map((el) => ({
      label: label(el),
      formSubmit:
        el.type === "submit" &&
        (el.hasAttribute("formaction") || (el.form?.getAttribute("action") ?? null) !== null),
      popoverTarget: el.hasAttribute("popovertarget"),
    }));
  const links = [...document.querySelectorAll("a")].filter(visible).map((el) => ({
    label: label(el),
    href: el.getAttribute("href"),
  }));

  const tabular = [...document.querySelectorAll(".pb-tabular")];
  const metas = [...document.querySelectorAll('meta[name="theme-color"]')];
  const themeMeta =
    metas.find((meta) => {
      const media = meta.getAttribute("media");
      return media === null || media === "" || window.matchMedia(media).matches;
    }) ?? null;
  const solid = (el: Element): string | null => {
    const c = channels(getComputedStyle(el).backgroundColor);
    return c[3] > 0 ? toRgbString(c) : null;
  };
  const rawBytesPattern = new RegExp(args.rawBytes, "g");

  // --- v3: text containment ---------------------------------------------------------------------
  const edges = (rect: DOMRect | { left: number; top: number; right: number; bottom: number }) => ({
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
  });
  const unionOf = (
    rects: ReadonlyArray<{ left: number; top: number; right: number; bottom: number }>,
  ) =>
    rects.length === 0
      ? null
      : {
          left: Math.min(...rects.map((r) => r.left)),
          top: Math.min(...rects.map((r) => r.top)),
          right: Math.max(...rects.map((r) => r.right)),
          bottom: Math.max(...rects.map((r) => r.bottom)),
        };
  /** Every painted line box of the non-empty text under `el`, as page-viewport rectangles. */
  const textRects = (el: Element) => {
    const rects: Array<{ left: number; top: number; right: number; bottom: number }> = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if ((node.textContent ?? "").trim() === "") continue;
      const parent = node.parentElement;
      if (parent === null) continue;
      const parentStyle = getComputedStyle(parent);
      if (parentStyle.visibility === "hidden" || parentStyle.display === "none") continue;
      const parentRect = parent.getBoundingClientRect();
      // Visually hidden text (a 1 px screen-reader span) is not painted.
      if (parentRect.width < 2 || parentRect.height < 2) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (rect.width > 0 && rect.height > 0) rects.push(edges(rect));
      }
    }
    return rects;
  };
  const containmentSelector =
    "kbd, .pb-badge, .pb-tag, .pb-chip, .pb-cmd-pill, .pb-button, .pb-header-bar button, .pb-header-bar a";
  const textBoxes = [...document.querySelectorAll(containmentSelector)]
    .filter(visible)
    .slice(0, 300)
    .map((el) => {
      const style = getComputedStyle(el);
      return {
        label: label(el).slice(0, 40),
        tag: el.tagName.toLowerCase(),
        isKbd: el.tagName === "KBD",
        strict: el.matches("kbd, .pb-button"),
        rect: edges(el.getBoundingClientRect()),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        overflowX: style.overflowX,
        textOverflow: style.textOverflow,
        text: unionOf(textRects(el)),
      };
    });
  const headerEscapes = [...document.querySelectorAll(".pb-header-bar button, .pb-header-bar a")]
    .filter(visible)
    .flatMap((parent) => {
      const outer = parent.getBoundingClientRect();
      return [...parent.querySelectorAll("*")].filter(visible).flatMap((child) => {
        const inner = child.getBoundingClientRect();
        const by = Math.max(
          outer.left - inner.left,
          inner.right - outer.right,
          outer.top - inner.top,
          inner.bottom - outer.bottom,
        );
        return by > 1.5
          ? [{ parent: label(parent).slice(0, 30), child: label(child).slice(0, 30), by }]
          : [];
      });
    })
    .slice(0, 20);

  // --- v3: the topbar ---------------------------------------------------------------------------
  const headerBar = [...document.querySelectorAll(".pb-header-bar")].find(visible);
  const popupSelector =
    '[role="dialog"], [role="menu"], [role="listbox"], .pb-popover-popup, .pb-drawer-popup, .pb-popup, [popover]';
  const hasChrome = (el: Element): boolean => {
    const style = getComputedStyle(el);
    const borderWidth = Number.parseFloat(style.borderTopWidth) || 0;
    return (
      channels(style.backgroundColor)[3] > 0.08 ||
      (borderWidth > 0 && channels(style.borderTopColor)[3] > 0.08)
    );
  };
  const visualOf = (el: Element) => {
    const own = edges(el.getBoundingClientRect());
    if (hasChrome(el)) return own;
    const inner = [
      ...[...el.querySelectorAll("svg, img, .pb-avatar")]
        .filter(visible)
        .map((child) => edges(child.getBoundingClientRect())),
      ...textRects(el),
    ];
    return unionOf(inner) ?? own;
  };
  let topbar: PageMeasure["topbar"] = null;
  if (headerBar !== undefined) {
    const mark = headerBar.querySelector(".pb-mark svg") ?? headerBar.querySelector(".pb-mark");
    const crumbs = headerBar.querySelector(".pb-header-crumbs");
    const firstCrumb = crumbs === null ? [] : textRects(crumbs);
    // The first painted breadcrumb text: the leftmost line box of the first text node.
    const firstCrumbRect =
      firstCrumb.length === 0
        ? null
        : (firstCrumb.reduce((best, rect) => (rect.left < best.left ? rect : best)) ?? null);
    const controls: Array<Element> = [];
    for (const child of headerBar.querySelectorAll(".pb-header-actions > *")) {
      if (!visible(child)) continue;
      const found = child.matches("button, a")
        ? [child]
        : [...child.querySelectorAll("button, a")].filter(
            (el) => visible(el) && el.closest(popupSelector) === null,
          );
      controls.push(...found);
    }
    topbar = {
      headerRect: edges(headerBar.getBoundingClientRect()),
      markGlyphRect: mark !== null && visible(mark) ? edges(mark.getBoundingClientRect()) : null,
      firstCrumbRect,
      actions: controls.map((el) => ({
        label: label(el).slice(0, 30),
        box: edges(el.getBoundingClientRect()),
        visualRect: visualOf(el),
        hasVisibleKbd: [...el.querySelectorAll(".pb-kbd, kbd")].some(visible),
      })),
    };
  }

  // --- v3: Safari chrome ------------------------------------------------------------------------
  const htmlColor = channels(getComputedStyle(document.documentElement).backgroundColor);
  const shell = document.querySelector(".pb-shell");
  const shellPadding =
    shell === null ? null : Number.parseFloat(getComputedStyle(shell).paddingBottom) || 0;

  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    jsReady: document.documentElement.classList.contains("js-ready"),
    readonlyInputs,
    overlays,
    buttons,
    links,
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    root: document.querySelector("#app, #pb-app") === null ? "body" : "app",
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
    textBoxes,
    headerEscapes,
    topbar,
    htmlBackground: toRgbString(htmlColor),
    shellPaddingBottom: shellPadding,
  };
};

export const measurePage = (page: Page, theme: ThemeIdType): Promise<PageMeasure> =>
  page.evaluate(collect, { rawBytes: RAW_BYTES.source, theme });
