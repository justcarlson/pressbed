/**
 * Browser-side DOM, geometry, computed-style, and interaction probe for the Pressbed End-User
 * Verification Engine. Self-contained so Playwright can serialize and execute it cleanly in both
 * Chromium and WebKit.
 */

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MarkProbe {
  readonly markType: string;
  readonly tag: string;
  readonly fillAttr: string;
  readonly computedFill: string;
  readonly strokeAttr: string;
  readonly computedStroke: string;
  readonly box: Box;
  readonly isFilledCell: boolean;
}

export interface SvgTextProbe {
  readonly text: string;
  readonly fillAttr: string;
  readonly computedFill: string;
  readonly box: Box;
  readonly effectiveFontPx: number;
  readonly parentTileBox: Box | null;
  readonly clippedByContainer: boolean;
  readonly usesUnsupportedContrastColor: boolean;
}

export interface LegendProbe {
  readonly text: string;
  readonly box: Box;
  readonly svgBox: Box | null;
  readonly hasCircle: boolean;
  readonly hasLine: boolean;
  readonly hasRect: boolean;
  readonly borderWidth: number;
  readonly markType: string;
}

export interface ControlProbe {
  readonly kind: "slot-button" | "pb-toolbar" | "pb-playback" | "deck-control" | "legend";
  readonly label: string;
  readonly sizeAttr: string;
  readonly variantAttr: string;
  readonly box: Box;
  readonly appearance: string;
  readonly borderWidth: number;
  readonly borderRadius: number;
  readonly opacity: number;
  readonly pointerEvents: string;
  readonly clippedRight: boolean;
  readonly clippedBottom: boolean;
  readonly hasShortcutSuffix: boolean;
}

export interface CollisionFinding {
  readonly kind: string;
  readonly a: string;
  readonly b: string;
  readonly overlapArea: number;
}

export interface TextSpacingFinding {
  readonly container: string;
  readonly detail: string;
}

export interface PageProbeResult {
  readonly viewport: { readonly width: number; readonly height: number };
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly bodyBgCss: string;
  readonly marks: ReadonlyArray<MarkProbe>;
  readonly svgTexts: ReadonlyArray<SvgTextProbe>;
  readonly legends: ReadonlyArray<LegendProbe>;
  readonly controls: ReadonlyArray<ControlProbe>;
  readonly collisions: ReadonlyArray<CollisionFinding>;
  readonly textSpacingIssues: ReadonlyArray<TextSpacingFinding>;
  readonly rawMarkdownLeaks: ReadonlyArray<string>;
  readonly deckCounterMismatch: string | null;
  readonly playbackWrapIssues: ReadonlyArray<string>;
  readonly droppedCssHints: ReadonlyArray<string>;
  readonly streamMobileCrushed: boolean;
  readonly hiddenVizCount: number;
  readonly hiddenMarkCount: number;
}

/** Runs inside the browser page. Must not reference any outer module bindings. */
export const probePageInBrowser = (): PageProbeResult => {
  const vw = document.documentElement.clientWidth;
  const vh = window.innerHeight;
  const toBox = (r: DOMRect): Box => ({
    x: Math.round(r.left * 10) / 10,
    y: Math.round(r.top * 10) / 10,
    width: Math.round(r.width * 10) / 10,
    height: Math.round(r.height * 10) / 10,
  });
  const isVisible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    const tag = el.tagName.toLowerCase();
    const isLineLike = tag === "line" || tag === "path" || el.hasAttribute("data-mark");
    if (isLineLike ? r.width < 1 && r.height < 1 : r.width < 1 || r.height < 1) return false;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      if (Number.parseFloat(cs.opacity) === 0 && !cur.matches("[data-pb-toolbar]")) return false;
      if (cur.hasAttribute("hidden")) return false;
      if (cur.getAttribute("aria-hidden") === "true" && !cur.closest("[data-viz-legend]")) {
        return false;
      }
    }
    return true;
  };
  const chromeBar = document.querySelector<HTMLElement>("tailplan-bar, pressbed-bar");
  const chromeBottom =
    chromeBar && isVisible(chromeBar) ? chromeBar.getBoundingClientRect().bottom + 2 : 0;
  const fullyInScrollBand = (b: Box): boolean =>
    b.x >= 0 && b.x + b.width <= vw && b.y >= chromeBottom && b.y + b.height <= vh;
  const overlapArea = (a: Box, b: Box): number => {
    const ox = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
    const oy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
    return Math.round(ox * oy);
  };

  // Scope slide-specific checks to the active slide when in presenter mode.
  const activeSlide = document.querySelector<HTMLElement>(
    '[data-slot="deck"][data-deck-ready="true"] [data-slot="slide"][data-slide-active="true"]',
  );
  const scope: ParentNode = activeSlide ?? document;

  const collectMarks = (): MarkProbe[] => {
    const out: MarkProbe[] = [];
    const filledTypes = new Set([
      "heatmap",
      "treemap",
      "histogram",
      "bar",
      "barX",
      "variance",
      "varianceX",
      "bullet",
      "bulletX",
    ]);
    for (const g of scope.querySelectorAll<SVGGElement>("svg [data-mark]")) {
      if (!isVisible(g)) continue;
      const markType = g.getAttribute("data-mark") ?? "";
      const clipRects = [
        g.closest<HTMLElement>("[data-plot-scroll]"),
        g.closest<HTMLElement>('[data-slot="slide"]'),
      ]
        .filter((el): el is HTMLElement => el !== null)
        .filter((el) => {
          const ov = getComputedStyle(el);
          return ov.overflowX !== "visible" || ov.overflowY !== "visible";
        })
        .map((el) => el.getBoundingClientRect());
      let count = 0;
      for (const shape of g.querySelectorAll<SVGElement>("rect, path, circle, line")) {
        if (count >= 40) break;
        if (!isVisible(shape)) continue;
        const box = toBox(shape.getBoundingClientRect());
        if ((box.width < 2 && box.height < 2) || !fullyInScrollBand(box)) continue;
        if (
          clipRects.some(
            (r) =>
              box.y + box.height > r.bottom - 2 ||
              box.y < r.top + 2 ||
              box.x + box.width > r.right - 2 ||
              box.x < r.left + 2,
          )
        ) {
          continue;
        }
        const cs = getComputedStyle(shape);
        const tag = shape.tagName.toLowerCase();
        const fillAttr = shape.getAttribute("fill") ?? "";
        const isBackdropBand = fillAttr.includes("--viz-track") || fillAttr.includes("--viz-grid");
        out.push({
          markType,
          tag,
          fillAttr,
          computedFill: cs.fill ?? "",
          strokeAttr: shape.getAttribute("stroke") ?? "",
          computedStroke: cs.stroke ?? "",
          box,
          isFilledCell:
            tag === "rect" &&
            !isBackdropBand &&
            filledTypes.has(markType) &&
            box.width >= 10 &&
            box.height >= 8,
        });
        count++;
      }
    }
    return out;
  };

  const collectSvgTexts = (): SvgTextProbe[] => {
    const out: SvgTextProbe[] = [];
    for (const svg of scope.querySelectorAll<SVGSVGElement>(
      "figure[data-slot='viz'] svg.pb-plot, figure[data-slot='chart'] svg",
    )) {
      if (!isVisible(svg)) continue;
      const clipParent = svg.closest<HTMLElement>("[data-slide-body], [data-plot-scroll], figure");
      const clipRect = clipParent ? clipParent.getBoundingClientRect() : null;
      const clipOverflowY = clipParent ? getComputedStyle(clipParent).overflowY : "visible";
      let sampled = 0;
      for (const t of svg.querySelectorAll<SVGTextElement>("text")) {
        if (sampled >= 50) break;
        if (!isVisible(t)) continue;
        const content = (t.textContent ?? "").trim();
        if (!content) continue;
        const box = toBox(t.getBoundingClientRect());
        if (!fullyInScrollBand(box)) continue;
        const cs = getComputedStyle(t);
        const ctm = t.getScreenCTM();
        const svgScale = ctm ? Math.min(Math.hypot(ctm.a, ctm.b), Math.hypot(ctm.c, ctm.d)) : 1;
        const fontPx = Number.parseFloat(cs.fontSize) || 12;
        const effectiveFontPx = Math.round(fontPx * svgScale * 100) / 100;
        const tileRect = t.parentElement?.querySelector<SVGRectElement>(":scope > rect");
        const parentTileBox = tileRect ? toBox(tileRect.getBoundingClientRect()) : null;
        const clippedByContainer =
          clipRect !== null &&
          (clipOverflowY === "hidden" || clipOverflowY === "clip") &&
          (box.y < clipRect.top - 1 || box.y + box.height > clipRect.bottom + 1);
        out.push({
          text: content,
          fillAttr: t.getAttribute("fill") ?? "",
          computedFill: cs.fill ?? "",
          box,
          effectiveFontPx,
          parentTileBox,
          clippedByContainer,
          usesUnsupportedContrastColor: (t.getAttribute("style") ?? "").includes("contrast-color("),
        });
        sampled++;
      }
    }
    return out;
  };

  const collectLegends = (): LegendProbe[] => {
    const out: LegendProbe[] = [];
    for (const item of scope.querySelectorAll<HTMLElement>("[data-viz-legend] > *")) {
      if (!isVisible(item)) continue;
      const box = toBox(item.getBoundingClientRect());
      if (!fullyInScrollBand(box)) continue;
      const svg = item.querySelector<SVGSVGElement>("svg");
      const rawSvgBox = svg ? toBox(svg.getBoundingClientRect()) : null;
      const svgBox = rawSvgBox && fullyInScrollBand(rawSvgBox) ? rawSvgBox : null;
      const layer = item.getAttribute("data-pb-layer") ?? "";
      const fig = item.closest("figure");
      const markType =
        layer && fig
          ? (fig
              .querySelector(`[data-pb-layer="${layer}"][data-mark]`)
              ?.getAttribute("data-mark") ?? "")
          : "";
      const cs = getComputedStyle(item);
      out.push({
        text: (item.textContent ?? "").replace(/\s+/g, " ").trim(),
        box,
        svgBox,
        hasCircle: Boolean(svg?.querySelector("circle")),
        hasLine: Boolean(svg?.querySelector("line")),
        hasRect: Boolean(svg?.querySelector("rect")),
        borderWidth: Number.parseFloat(cs.borderTopWidth) || 0,
        markType,
      });
    }
    return out;
  };

  const collectControls = (): ControlProbe[] => {
    const out: ControlProbe[] = [];
    const push = (el: HTMLElement, kind: ControlProbe["kind"]): void => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return;
      const label = (el.textContent ?? el.getAttribute("aria-label") ?? "")
        .replace(/\s+/g, " ")
        .trim();
      const box = toBox(r);
      const parentStyle = el.parentElement ? getComputedStyle(el.parentElement) : cs;
      out.push({
        kind,
        label,
        sizeAttr: el.getAttribute("data-size") ?? "",
        variantAttr: el.getAttribute("data-variant") ?? "",
        box,
        appearance: cs.appearance || cs.getPropertyValue("-webkit-appearance") || "",
        borderWidth: Number.parseFloat(cs.borderTopWidth) || 0,
        borderRadius: Number.parseFloat(cs.borderTopLeftRadius) || 0,
        opacity: Math.min(
          Number.parseFloat(cs.opacity) || 0,
          Number.parseFloat(parentStyle.opacity) || 0,
        ),
        pointerEvents: parentStyle.pointerEvents === "none" ? "none" : cs.pointerEvents,
        clippedRight: box.x + box.width > vw + 1,
        clippedBottom: box.y + box.height > vh + 1,
        hasShortcutSuffix: /^(?:Replay R|Theme T|Grid G|HUD H|Fullscreen F)$/.test(label),
      });
    };
    const queries: ReadonlyArray<readonly [ParentNode, string, ControlProbe["kind"]]> = [
      [scope, '[data-slot="button"]', "slot-button"],
      [scope, "[data-pb-toolbar] button", "pb-toolbar"],
      [scope, "[data-pb-playback] button", "pb-playback"],
      [scope, "[data-pb-legend-btn]", "legend"],
      [document, "[data-deck-controls] button", "deck-control"],
    ];
    for (const [root, sel, kind] of queries) {
      for (const el of root.querySelectorAll<HTMLElement>(sel)) push(el, kind);
    }
    return out;
  };

  const collectCollisions = (): CollisionFinding[] => {
    const out: CollisionFinding[] = [];
    if (!activeSlide) return out;
    const bar = document.querySelector<HTMLElement>("tailplan-bar, pressbed-bar");
    const header = activeSlide.querySelector<HTMLElement>("[data-slide-header]");
    const body = activeSlide.querySelector<HTMLElement>("[data-slide-body]");
    const footer = activeSlide.querySelector<HTMLElement>("[data-slide-footer]");
    const deckControls = document.querySelector<HTMLElement>("[data-deck-controls]");
    const barBox = bar && isVisible(bar) ? toBox(bar.getBoundingClientRect()) : null;
    const headerBox = header && isVisible(header) ? toBox(header.getBoundingClientRect()) : null;
    const footerBox = footer && isVisible(footer) ? toBox(footer.getBoundingClientRect()) : null;
    const ctrlBox =
      deckControls && isVisible(deckControls) ? toBox(deckControls.getBoundingClientRect()) : null;

    if (barBox && headerBox && activeSlide.scrollTop === 0 && overlapArea(barBox, headerBox) > 40) {
      out.push({
        kind: "chrome-header-overlap",
        a: "tailplan-bar",
        b: "slide-header",
        overlapArea: overlapArea(barBox, headerBox),
      });
    }
    if (headerBox && body) {
      for (const child of body.querySelectorAll<HTMLElement>(
        "figcaption, [data-pb-hud], [data-viz-legend], svg",
      )) {
        if (!isVisible(child)) continue;
        const area = overlapArea(headerBox, toBox(child.getBoundingClientRect()));
        if (area > 40) {
          out.push({
            kind: "header-body-overlap",
            a: "slide-header",
            b: child.tagName.toLowerCase(),
            overlapArea: area,
          });
          break;
        }
      }
    }
    if (footerBox && ctrlBox && overlapArea(footerBox, ctrlBox) > 40) {
      out.push({
        kind: "footer-controls-overlap",
        a: "slide-footer",
        b: "deck-controls",
        overlapArea: overlapArea(footerBox, ctrlBox),
      });
    }
    if (footerBox && body) {
      for (const child of body.querySelectorAll<HTMLElement>("figure svg, [data-pb-hud]")) {
        if (!isVisible(child)) continue;
        const area = overlapArea(footerBox, toBox(child.getBoundingClientRect()));
        if (area > 40) {
          out.push({
            kind: "body-footer-overlap",
            a: child.tagName.toLowerCase(),
            b: "slide-footer",
            overlapArea: area,
          });
          break;
        }
      }
    }
    return out;
  };

  const collectTextSpacing = (): TextSpacingFinding[] => {
    const out: TextSpacingFinding[] = [];
    for (const container of scope.querySelectorAll<HTMLElement>(
      '[data-pb-hud], [data-slide-footer], [data-part="folio"], [data-slot="doc-meta"]',
    )) {
      if (!isVisible(container)) continue;
      const tag = container.hasAttribute("data-pb-hud")
        ? "pb-hud"
        : container.hasAttribute("data-slide-footer")
          ? "slide-footer"
          : "meta";
      const children = [...container.children].filter((c): c is HTMLElement => isVisible(c));
      for (let i = 1; i < children.length; i++) {
        const prev = children[i - 1]!.getBoundingClientRect();
        const curr = children[i]!.getBoundingClientRect();
        const sameLine = Math.abs(prev.top - curr.top) < Math.min(prev.height, curr.height) * 0.7;
        if (sameLine && curr.left - prev.right < 3.5) {
          out.push({
            container: tag,
            detail: `smashed siblings "${children[i - 1]!.textContent?.trim()}" and "${children[i]!.textContent?.trim()}" (gap=${(curr.left - prev.right).toFixed(1)}px)`,
          });
        }
      }
      if (tag !== "pb-hud") continue;
      const full = (container.textContent ?? "").replace(/\s+/g, " ").trim();
      if (/^(\d{4})\s+([A-Za-z]+)\s*\1\s*×\s*\2/u.test(full)) {
        out.push({ container: "pb-hud", detail: `redundant heatmap HUD readout "${full}"` });
      }
      if (
        container.closest("figure")?.querySelector('[data-mark="histogram"]') &&
        /Sessions\s+[-+]?\d+\.\d+/u.test(full)
      ) {
        out.push({
          container: "pb-hud",
          detail: `histogram HUD labels non-integer return as Sessions ("${full}")`,
        });
      }
      const rawConcat = container.textContent ?? "";
      if (
        /[a-z0-9][A-Z][a-z]+/u.test(rawConcat) &&
        /[0-9](?:Weight|Change|Sessions|Yield|Actual|Target)/u.test(rawConcat)
      ) {
        out.push({
          container: "pb-hud",
          detail: `DOM text smashed without whitespace: "${rawConcat}"`,
        });
      }
    }
    return out;
  };

  const collectPlaybackWraps = (): string[] => {
    const out: string[] = [];
    for (const pb of scope.querySelectorAll<HTMLElement>("[data-pb-playback]")) {
      if (!isVisible(pb)) continue;
      const labelEl = pb.querySelector<HTMLElement>("[data-pb-frame]");
      const slider = pb.querySelector<HTMLElement>("input[type='range']");
      const buttons = [...pb.querySelectorAll<HTMLElement>("button")].filter(isVisible);
      const rateBtn = buttons.at(-1);
      if (!labelEl || !rateBtn || !slider) continue;
      const lr = labelEl.getBoundingClientRect();
      const rr = rateBtn.getBoundingClientRect();
      const playTop = buttons[0]?.getBoundingClientRect().top ?? slider.getBoundingClientRect().top;
      if (Math.abs(rr.top - playTop) > 10 && Math.abs(rr.height - lr.height) > 14) {
        out.push(
          `rate button wrapped onto label row with misaligned height (btn=${Math.round(rr.height)}px vs label=${Math.round(lr.height)}px)`,
        );
      }
      if (lr.height > 36 && lr.width < pb.getBoundingClientRect().width * 0.6) {
        out.push(
          `frame label "${labelEl.textContent?.trim()}" cramped and wrapped (h=${Math.round(lr.height)}px)`,
        );
      }
    }
    return out;
  };

  const collectRawMarkdown = (): string[] => {
    const out: string[] = [];
    const walker = document.createTreeWalker(activeSlide ?? document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (
        !parent ||
        parent.closest("code, pre, script, style, template, tailplan-bar, pressbed-bar")
      ) {
        continue;
      }
      if (!isVisible(parent)) continue;
      const match = /`[^`\n]{1,60}`/u.exec(node.textContent ?? "");
      if (match) out.push(match[0]);
    }
    return out;
  };

  const checkDeckCounter = (): string | null => {
    const deck = document.querySelector<HTMLElement>('[data-slot="deck"]');
    if (!deck) return null;
    const slides = [...deck.querySelectorAll<HTMLElement>('[data-slot="slide"]')];
    const activeIdx = slides.findIndex((s) => s.getAttribute("data-slide-active") === "true");
    const counterText =
      document.querySelector<HTMLElement>("[data-deck-counter]")?.textContent?.trim() ?? "";
    const expected = `${String(activeIdx + 1).padStart(2, "0")} / ${String(slides.length).padStart(2, "0")}`;
    return activeIdx >= 0 && counterText && counterText !== expected
      ? `active slide ${activeIdx + 1}/${slides.length} but counter shows "${counterText}"`
      : null;
  };

  const collectDroppedCss = (): string[] => {
    const out: string[] = [];
    const rootStyle = getComputedStyle(document.documentElement);
    if (
      scope.querySelector(
        '[data-mark="heatmap"], [data-mark="treemap"], [data-mark="variance"], [data-mark="candlestick"]',
      )
    ) {
      for (const token of [
        "--viz-up",
        "--viz-down",
        "--viz-up-soft",
        "--viz-down-soft",
        "--viz-up-cb",
        "--viz-down-cb",
      ]) {
        if (!rootStyle.getPropertyValue(token).trim()) out.push(`missing CSS token ${token}`);
      }
    }
    const deck = document.querySelector<HTMLElement>('[data-slot="deck"]');
    if (deck && getComputedStyle(deck).display === "block") {
      out.push("deck.css dropped: [data-slot='deck'] has display:block");
    }
    const hudEl = scope.querySelector<HTMLElement>("[data-pb-hud]");
    if (hudEl && getComputedStyle(hudEl).display !== "flex") {
      out.push("chart.css dropped: [data-pb-hud] is not display:flex");
    }
    return out;
  };

  let streamMobileCrushed = false;
  if (vw <= 700) {
    for (const fig of scope.querySelectorAll<HTMLElement>(
      'figure[data-pb-presentation="stream"][data-pb-camera-corner]',
    )) {
      if (!isVisible(fig)) continue;
      const cs = getComputedStyle(fig);
      if (
        (Number.parseFloat(cs.paddingRight) || 0) > 24 ||
        (Number.parseFloat(cs.paddingLeft) || 0) > 24
      ) {
        streamMobileCrushed = true;
      }
    }
  }

  const countHiddenViz = (): { hiddenVizCount: number; hiddenMarkCount: number } => {
    let hiddenVizCount = 0;
    let hiddenMarkCount = 0;
    for (const fig of scope.querySelectorAll<HTMLElement>(
      "figure[data-slot='viz'], figure[data-slot='chart']",
    )) {
      const svg = fig.querySelector<SVGSVGElement>(
        "svg.pb-plot, [data-plot-scroll] svg, :scope > svg",
      );
      if (!svg) continue;
      if (!isVisible(fig) || !isVisible(svg)) {
        hiddenVizCount++;
        continue;
      }
      const r = svg.getBoundingClientRect();
      if (r.width < 16 || r.height < 16) {
        hiddenVizCount++;
        continue;
      }
      for (const g of svg.querySelectorAll<SVGGElement>(
        '[data-mark]:not([data-pb-step-hidden="true"]):not([data-pb-hidden="true"])',
      )) {
        if (!isVisible(g)) {
          hiddenMarkCount++;
          continue;
        }
        const shapes = g.querySelectorAll<SVGElement>("rect, path, circle, line");
        if (shapes.length > 0 && ![...shapes].some((s) => isVisible(s))) {
          hiddenMarkCount++;
        }
      }
    }
    return { hiddenVizCount, hiddenMarkCount };
  };
  const hiddenViz = countHiddenViz();

  return {
    viewport: { width: vw, height: vh },
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    bodyBgCss: getComputedStyle(document.body).backgroundColor,
    marks: collectMarks(),
    svgTexts: collectSvgTexts(),
    legends: collectLegends(),
    controls: collectControls(),
    collisions: collectCollisions(),
    textSpacingIssues: collectTextSpacing(),
    rawMarkdownLeaks: collectRawMarkdown(),
    deckCounterMismatch: checkDeckCounter(),
    playbackWrapIssues: collectPlaybackWraps(),
    droppedCssHints: collectDroppedCss(),
    streamMobileCrushed,
    hiddenVizCount: hiddenViz.hiddenVizCount,
    hiddenMarkCount: hiddenViz.hiddenMarkCount,
  };
};
