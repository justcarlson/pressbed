/**
 * Pure deterministic scoring of real-browser pixel + geometry probes for the Pressbed End-User
 * Verification Engine. Produces three orthogonal 0..1 objectives plus exact itemized defects.
 */
import type { DecodedPng, Rgb } from "./png.ts";
import {
  parseCssRgb,
  rgbContrast,
  rgbDeltaE,
  sampleRectMedian,
  sampleRectPeakDiff,
} from "./png.ts";
import type { PageProbeResult } from "./probe.ts";

export interface ViewObservation {
  readonly viewId: string;
  readonly engine: string;
  readonly mode: "light" | "dark";
  readonly isMobile: boolean;
  readonly probe: PageProbeResult;
  readonly png: DecodedPng;
  readonly themeToggleOk: boolean | null;
}

export interface ScoreExtras {
  readonly serverPreservesNewerStamp?: boolean | undefined;
  readonly uiVersionBumped?: boolean | undefined;
  readonly lintCatchesRawBackticks?: boolean | undefined;
}

export interface Defect {
  readonly category: "pixel_visibility" | "layout_alignment" | "control_craft";
  readonly viewId: string;
  readonly code: string;
  readonly detail: string;
  readonly penalty: number;
}

export interface VerificationScore {
  readonly pixel_visibility_score: number;
  readonly layout_alignment_score: number;
  readonly control_craft_score: number;
  readonly overall_score: number;
  readonly defect_count: number;
  readonly defects: ReadonlyArray<Defect>;
}

const round4 = (n: number): number => Math.round(n * 10000) / 10000;

/** Smooth hyperbolic score in (0, 1] that never saturates at 0 and reaches 1.0 only at 0 penalty. */
const scoreFromPenalties = (earnedPenalty: number, budget: number): number =>
  round4(1 / (1 + Math.max(0, earnedPenalty) / Math.max(1, budget)));

/** Score all captured browser views plus optional product-level server/bundler integrity checks. */
export const scoreObservations = (
  views: ReadonlyArray<ViewObservation>,
  extras?: ScoreExtras,
): VerificationScore => {
  const defects: Defect[] = [];
  let visPenalty = 0;
  let layPenalty = 0;
  let ctlPenalty = 0;

  const add = (
    category: Defect["category"],
    viewId: string,
    code: string,
    detail: string,
    penalty: number,
  ): void => {
    defects.push({ category, viewId, code, detail, penalty });
    if (category === "pixel_visibility") visPenalty += penalty;
    else if (category === "layout_alignment") layPenalty += penalty;
    else ctlPenalty += penalty;
  };

  if (extras?.serverPreservesNewerStamp === false) {
    add(
      "pixel_visibility",
      "server-pipeline",
      "server-downgrade-clobber",
      "Server upload bundler strips and downgrades a stamped newer UI_VERSION style block",
      12,
    );
  }
  if (extras?.uiVersionBumped === false) {
    add(
      "pixel_visibility",
      "server-pipeline",
      "ui-version-unbumped",
      "UI_VERSION is still 1.0.0 despite deck/finance token expansion",
      6,
    );
  }
  if (extras?.lintCatchesRawBackticks === false) {
    add(
      "layout_alignment",
      "static-lint",
      "lint-misses-raw-backticks",
      "packages/ui/src/lint.ts does not flag literal markdown backticks in visible HTML captions",
      4,
    );
  }

  for (const v of views) {
    const { viewId, mode, isMobile, probe, png } = v;
    const bgRgb: Rgb =
      parseCssRgb(probe.bodyBgCss) ?? (mode === "dark" ? [18, 18, 18] : [245, 245, 245]);

    // 1. Pixel visibility & contrast on rendered PNG pixels.
    if (probe.hiddenVizCount > 0) {
      add(
        "pixel_visibility",
        viewId,
        "hidden-viz-plot",
        `${probe.hiddenVizCount} chart figure(s) hidden or collapsed (<16px)`,
        Math.min(12, probe.hiddenVizCount * 6),
      );
    }
    if (probe.hiddenMarkCount > 0) {
      add(
        "pixel_visibility",
        viewId,
        "hidden-viz-marks",
        `${probe.hiddenMarkCount} chart mark group(s) hidden or invisible`,
        Math.min(12, probe.hiddenMarkCount * 6),
      );
    }
    let blackMarkCount = 0;
    let muddySoftCount = 0;
    let totalFilled = 0;
    for (const m of probe.marks) {
      if (!m.isFilledCell) continue;
      totalFilled++;
      const sample = sampleRectMedian(png, m.box.x, m.box.y, m.box.width, m.box.height, 0.2);
      const cr = rgbContrast(sample, bgRgb);
      const de = rgbDeltaE(sample, bgRgb);
      if (cr < 1.15 && de < 0.045) {
        blackMarkCount++;
      } else if (cr < 1.55 && de < 0.13) {
        muddySoftCount++;
      }
    }
    if (blackMarkCount > 0) {
      add(
        "pixel_visibility",
        viewId,
        "invisible-filled-marks",
        `${blackMarkCount}/${totalFilled} filled SVG marks blend invisibly into background`,
        Math.min(10, 4 + blackMarkCount * 0.5),
      );
    }
    if (muddySoftCount > 0) {
      add(
        "pixel_visibility",
        viewId,
        "low-separation-soft-marks",
        `${muddySoftCount}/${totalFilled} filled SVG marks have murky separation from canvas (cr<1.55, dE<0.13)`,
        Math.min(6, 1.5 + (muddySoftCount / Math.max(1, totalFilled)) * 4),
      );
    }

    let lowContrastTileText = 0;
    let unsupportedContrastColor = 0;
    let clippedSvgText = 0;
    let tinySvgText = 0;
    let minEffectiveFontPx = Infinity;
    for (const t of probe.svgTexts) {
      if (t.usesUnsupportedContrastColor) unsupportedContrastColor++;
      if (t.clippedByContainer) clippedSvgText++;
      if (t.effectiveFontPx < 10.5) {
        tinySvgText++;
        if (t.effectiveFontPx < minEffectiveFontPx) minEffectiveFontPx = t.effectiveFontPx;
      }
      const inkRgb = parseCssRgb(t.computedFill);
      if (!inkRgb) continue;
      if (t.parentTileBox) {
        const tileRgb = sampleRectMedian(
          png,
          t.parentTileBox.x,
          t.parentTileBox.y,
          t.parentTileBox.width,
          t.parentTileBox.height,
          0.12,
        );
        const cr = rgbContrast(inkRgb, tileRgb);
        if (cr < 4.5) lowContrastTileText++;
      } else {
        const cr = rgbContrast(inkRgb, bgRgb);
        if (cr < 4.3) lowContrastTileText++;
      }
    }
    if (lowContrastTileText > 0) {
      add(
        "pixel_visibility",
        viewId,
        "low-contrast-svg-text",
        `${lowContrastTileText} SVG labels fail WCAG 4.5:1 against actual rendered tile/canvas pixels`,
        Math.min(8, 2 + lowContrastTileText * 0.8),
      );
    }
    if (unsupportedContrastColor > 0) {
      add(
        "pixel_visibility",
        viewId,
        "unsupported-contrast-color",
        `${unsupportedContrastColor} SVG text nodes emit experimental contrast-color() inline style`,
        3,
      );
    }
    if (tinySvgText > 0) {
      add(
        "layout_alignment",
        viewId,
        "tiny-svg-text",
        `${tinySvgText} SVG label(s) render below 10.5px (min ${minEffectiveFontPx}px)`,
        Math.min(8, 2 + tinySvgText * 0.6),
      );
    }

    // Legend swatch pixel visibility & mark shape accuracy.
    for (const leg of probe.legends) {
      if (leg.svgBox) {
        const peak = sampleRectPeakDiff(
          png,
          leg.svgBox.x,
          leg.svgBox.y,
          leg.svgBox.width,
          leg.svgBox.height,
          bgRgb,
        );
        if (peak.deltaE < 0.1 || peak.contrast < 1.8) {
          add(
            "pixel_visibility",
            viewId,
            "invisible-legend-swatch",
            `legend swatch for "${leg.text}" has invisible pixels (dE=${peak.deltaE.toFixed(3)}, cr=${peak.contrast.toFixed(2)})`,
            3.5,
          );
        }
      }
      if ((leg.markType === "dot" || leg.markType === "scatter") && !leg.hasCircle) {
        add(
          "control_craft",
          viewId,
          "dot-legend-uses-line",
          `legend swatch for dot/scatter mark "${leg.text}" renders a line instead of a circle`,
          2.5,
        );
      }
    }

    // 2. Layout, alignment, spacing & text integrity.
    for (const c of probe.collisions) {
      add(
        "layout_alignment",
        viewId,
        c.kind,
        `${c.a} overlaps ${c.b} (${c.overlapArea}px²)`,
        c.kind === "header-body-overlap" ? 6 : 4,
      );
    }
    if (clippedSvgText > 0) {
      add(
        "layout_alignment",
        viewId,
        "clipped-svg-label",
        `${clippedSvgText} SVG text labels clipped by parent overflow:hidden container`,
        3.5,
      );
    }
    for (const issue of probe.textSpacingIssues) {
      add("layout_alignment", viewId, "text-spacing", `${issue.container}: ${issue.detail}`, 2.5);
    }
    for (const wrap of probe.playbackWrapIssues) {
      add("layout_alignment", viewId, "playback-wrap", wrap, 2.5);
    }
    if (probe.scrollWidth > probe.clientWidth + 1) {
      add(
        "layout_alignment",
        viewId,
        "horizontal-overflow",
        `page overflows horizontally (${probe.scrollWidth}px > ${probe.clientWidth}px)`,
        4,
      );
    }
    if (probe.rawMarkdownLeaks.length > 0) {
      add(
        "layout_alignment",
        viewId,
        "raw-markdown-leak",
        `raw markdown backticks rendered in visible DOM: ${probe.rawMarkdownLeaks.join(", ")}`,
        3,
      );
    }
    if (probe.deckCounterMismatch) {
      add("layout_alignment", viewId, "deck-counter-mismatch", probe.deckCounterMismatch, 5);
    }
    if (probe.streamMobileCrushed) {
      add(
        "layout_alignment",
        viewId,
        "stream-mobile-padding-crush",
        "stream cameraCorner padding shrinks chart width on mobile viewport",
        3,
      );
    }
    if (v.themeToggleOk === false) {
      add(
        "layout_alignment",
        viewId,
        "theme-toggle-noop",
        "clicking Theme toggle in deck controls failed to flip light/dark color-scheme on first click",
        3.5,
      );
    }

    // 3. Button, legend, toolbar & Pure-Space control craft.
    for (const hint of probe.droppedCssHints) {
      add("control_craft", viewId, "dropped-css", hint, 6);
    }
    let bloatedDesktopButtons = 0;
    let borderedLegends = 0;
    let clippedDeckControls = 0;
    let mobileShortcutClutter = 0;
    let unreachableTouchControls = 0;
    let nativeAppearanceLeaks = 0;

    for (const ctl of probe.controls) {
      if (ctl.appearance && ctl.appearance !== "none" && ctl.appearance !== "auto") {
        // Non-none explicit native appearance like push-button / button
        if (ctl.appearance.includes("button")) nativeAppearanceLeaks++;
      }
      if (!isMobile) {
        if (ctl.kind === "slot-button" && ctl.sizeAttr === "sm" && ctl.box.height > 36) {
          bloatedDesktopButtons++;
        }
        if (
          (ctl.kind === "pb-toolbar" ||
            ctl.kind === "deck-control" ||
            ctl.kind === "pb-playback") &&
          ctl.box.height > 36
        ) {
          bloatedDesktopButtons++;
        }
        if (ctl.kind === "legend" && (ctl.borderWidth > 0 || ctl.box.height > 34)) {
          borderedLegends++;
        }
      } else {
        if (ctl.kind === "deck-control" && ctl.clippedRight) clippedDeckControls++;
        if (ctl.kind === "deck-control" && ctl.hasShortcutSuffix) mobileShortcutClutter++;
        if (ctl.kind === "pb-toolbar" && ctl.opacity === 0 && ctl.pointerEvents === "none") {
          unreachableTouchControls++;
        }
      }
    }
    if (bloatedDesktopButtons > 0) {
      add(
        "control_craft",
        viewId,
        "bloated-desktop-controls",
        `${bloatedDesktopButtons} desktop buttons/controls bloated past 36px height`,
        Math.min(5, 1.5 + bloatedDesktopButtons * 0.4),
      );
    }
    if (borderedLegends > 0) {
      add(
        "control_craft",
        viewId,
        "heavy-legend-buttons",
        `${borderedLegends} legend items styled as heavy bordered or oversized (>34px) buttons`,
        Math.min(4, 1.5 + borderedLegends * 0.5),
      );
    }
    if (clippedDeckControls > 0) {
      add(
        "control_craft",
        viewId,
        "clipped-mobile-deck-bar",
        `${clippedDeckControls} deck control buttons clip off the right edge on mobile`,
        4,
      );
    }
    if (mobileShortcutClutter > 0) {
      add(
        "control_craft",
        viewId,
        "mobile-shortcut-clutter",
        `${mobileShortcutClutter} mobile deck buttons display raw desktop keyboard shortcut suffixes`,
        2.5,
      );
    }
    if (unreachableTouchControls > 0) {
      add(
        "control_craft",
        viewId,
        "unreachable-mobile-toolbar",
        `${unreachableTouchControls} minimal-chrome chart toolbar buttons stay opacity:0 / pointer-events:none on mobile`,
        2.5,
      );
    }
    if (nativeAppearanceLeaks > 0) {
      add(
        "control_craft",
        viewId,
        "native-button-appearance",
        `${nativeAppearanceLeaks} Pressbed buttons inherit native browser button appearance`,
        3,
      );
    }
  }

  // Scale penalty budgets proportionally to view count so scores stay well-calibrated in (0, 1].
  const scale = Math.max(1, views.length);
  const pixel_visibility_score = scoreFromPenalties(visPenalty, scale * 2.0);
  const layout_alignment_score = scoreFromPenalties(layPenalty, scale * 2.0);
  const control_craft_score = scoreFromPenalties(ctlPenalty, scale * 2.0);
  const overall_score = round4(
    (pixel_visibility_score + layout_alignment_score + control_craft_score) / 3,
  );

  return {
    pixel_visibility_score,
    layout_alignment_score,
    control_craft_score,
    overall_score,
    defect_count: defects.length,
    defects,
  };
};
