/**
 * Capability-agnostic specimen registry for the Pressbed End-User Verification Engine.
 *
 * Every specimen flows through Pressbed's real end-user HTML bundler + `/d/<id>` viewer chrome bar
 * (`chromeBarHtml` + `injectChromeBar`). Adding a new Pressbed capability adds one specimen entry
 * here and automatically inherits pixel-visibility, contrast, alignment, spacing, control-craft,
 * WebKit/Chromium, light/dark, and mobile/desktop/stream checks.
 */
import { chromeBarHtml, injectChromeBar } from "@pressbed/core/html-rewriters";
import { bundle } from "@pressbed/ui/bundler";
import { renderPlotFigure } from "@pressbed/ui/viz/plot-adapter";
import type { PlotSpec } from "@pressbed/ui/viz/plot-adapter";

export type EngineName = "chromium" | "webkit";
export type ColorMode = "light" | "dark";

export interface ViewportSpec {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly isMobile: boolean;
}

export interface SpecimenStep {
  readonly id: string;
  readonly slideIndex?: number | undefined;
  readonly toggleTheme?: boolean | undefined;
}

export interface VerificationSpecimen {
  readonly id: string;
  readonly capability: string;
  readonly pack: string;
  readonly archetype: string;
  readonly title: string;
  /** Raw unbundled HTML document opted in via `<meta name="pressbed-ui">`. */
  readonly rawHtml: string;
  /** Inject Pressbed's real `/d/<id>` viewer `<tailplan-bar>` top chrome. */
  readonly withViewerChrome: boolean;
  readonly engines: ReadonlyArray<EngineName>;
  readonly modes: ReadonlyArray<ColorMode>;
  readonly viewports: ReadonlyArray<ViewportSpec>;
  readonly steps?: ReadonlyArray<SpecimenStep> | undefined;
}

export const VP_MOBILE: ViewportSpec = {
  id: "mobile-390",
  width: 390,
  height: 844,
  isMobile: true,
};
export const VP_DESKTOP: ViewportSpec = {
  id: "desktop-1440",
  width: 1440,
  height: 900,
  isMobile: false,
};
export const VP_STREAM: ViewportSpec = {
  id: "stream-1920",
  width: 1920,
  height: 1080,
  isMobile: false,
};

const wrapPage = (meta: string, title: string, body: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="pressbed-ui" content="${meta}">
<title>${title}</title>
</head>
<body>
${body}
</body>
</html>`;

const heatmapSpec = (): PlotSpec => {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
    "YTD",
  ];
  const grid: ReadonlyArray<readonly [string, ReadonlyArray<number>]> = [
    ["2022", [-4.2, -2.8, 3.1, -6.4, 0.4, -7.1, 6.8, -3.5, -6.9, 5.4, 4.1, -3.8, -14.8]],
    ["2023", [5.8, -1.9, 3.4, 1.6, 0.8, 5.2, 3.1, -1.4, -4.1, -1.8, 7.6, 4.3, 23.8]],
    ["2024", [2.1, 4.8, 2.9, -3.2, 4.5, 3.3, 1.4, 2.2, 1.9, -0.8, 5.4, -1.6, 24.6]],
    ["2025", [3.0, -1.1, -2.4, 1.8, 4.2, 3.6, 2.5, 0.9, -1.7, 3.8, 2.9, 1.4, 20.1]],
    ["2026", [2.6, 1.4, 3.2, -0.9, 2.8, 4.1, 1.9, 2.4, -1.2, 3.5, 2.7, 1.8, 26.9]],
  ];
  return {
    id: "monthly-returns-heatmap",
    title: "Flagship Quant Fund — Monthly Net Returns Calendar",
    caption: "Tabular high-contrast percentage cells across 5 calendar years + YTD",
    format: { kind: "percentChange", decimals: 1 },
    presentation: "slide",
    chrome: "minimal",
    interactive: { crosshair: true, zoom: true },
    data: grid.flatMap(([year, vals]) =>
      vals.map((y, i) => ({
        id: `${year}-${months[i]}`,
        label: `${year} ${months[i]}`,
        row: year,
        x: months[i]!,
        y,
      })),
    ),
    marks: [{ type: "heatmap", scale: "diverging" }],
  };
};

const treemapSpec = (): PlotSpec => ({
  id: "portfolio-treemap",
  title: "Core Equity Allocation & YTD Return",
  caption: "CVD-safe blue/vermilion palette (cb-safe), squarified by weight",
  financePalette: "cb-safe",
  format: { kind: "percentChange", decimals: 1 },
  presentation: "slide",
  chrome: "minimal",
  interactive: { crosshair: true, zoom: true },
  data: [
    { id: "nvda", label: "Semis", group: "Tech", size: 22, y: 38.4, change: 38.4 },
    { id: "msft", label: "Cloud", group: "Tech", size: 18, y: 19.2, change: 19.2 },
    { id: "crwd", label: "Cyber", group: "Tech", size: 10, y: 14.5, change: 14.5 },
    { id: "jpm", label: "Banks", group: "Financials", size: 14, y: 11.8, change: 11.8 },
    { id: "v", label: "Payments", group: "Financials", size: 11, y: 8.6, change: 8.6 },
    { id: "lly", label: "Biotech", group: "Healthcare", size: 12, y: -4.2, change: -4.2 },
    { id: "xom", label: "Energy", group: "Energy", size: 8, y: -7.5, change: -7.5 },
    { id: "pld", label: "REITs", group: "Real Estate", size: 5, y: -2.1, change: -2.1 },
  ],
  marks: [{ type: "treemap" }],
});

const bulletSpec = (): PlotSpec => ({
  id: "fpna-bullets",
  title: "Q4 Operating KPIs vs Annual Plan",
  caption: "Qualitative bands, actual bar, and high-contrast target markers",
  format: { kind: "percent", decimals: 0 },
  presentation: "slide",
  chrome: "minimal",
  interactive: { crosshair: true },
  data: [
    {
      id: "arr",
      label: "ARR Attainment",
      x: "ARR Attainment",
      y: 108,
      target: 100,
      ranges: [60, 90, 120],
    },
    { id: "gm", label: "Gross Margin", x: "Gross Margin", y: 82, target: 80, ranges: [55, 75, 95] },
    {
      id: "nrr",
      label: "Net Retention",
      x: "Net Retention",
      y: 118,
      target: 115,
      ranges: [80, 105, 130],
    },
    { id: "fcf", label: "FCF Margin", x: "FCF Margin", y: 27, target: 30, ranges: [15, 25, 40] },
  ],
  marks: [{ type: "bulletX" }],
});

const yieldCurveSpec = (): PlotSpec => {
  const tenors = ["3M", "6M", "1Y", "2Y", "3Y", "5Y", "7Y", "10Y", "20Y", "30Y"];
  const frameData = (vals: ReadonlyArray<number>) =>
    tenors.map((x, i) => ({ id: `t-${i}`, label: x, x, y: vals[i]! }));
  const q1_24 = [5.4, 5.32, 5.01, 4.62, 4.41, 4.22, 4.24, 4.21, 4.47, 4.35];
  const q1_25 = [4.28, 4.22, 4.08, 3.96, 3.99, 4.06, 4.18, 4.29, 4.58, 4.54];
  const q4_26 = [2.95, 3.01, 3.12, 3.28, 3.49, 3.79, 4.08, 4.36, 4.74, 4.8];
  return {
    id: "treasury-yield-curve",
    title: "US Treasury Yield Curve Evolution (2024 → 2026)",
    caption: "Press Play or scrub timeline to animate from deep inversion to a normal steep curve",
    xLabel: "Maturity Tenor",
    yLabel: "Yield",
    yDomain: [2.5, 5.8],
    format: { kind: "percent", decimals: 2 },
    presentation: "slide",
    chrome: "minimal",
    interactive: { crosshair: true, playback: true, scaleToggle: true },
    data: frameData(q1_24),
    frames: [
      { id: "2024-q1", label: "Q1 2024 (Deep Inversion)", data: frameData(q1_24) },
      { id: "2025-q1", label: "Q1 2025 (Flat Normalization)", data: frameData(q1_25) },
      { id: "2026-q4", label: "Q4 2026 (Steep +138bp 2s10s)", data: frameData(q4_26) },
    ],
    marks: [
      { type: "line", label: "Treasury Curve" },
      { type: "dot", label: "Tenor Points", radius: 4 },
    ],
  };
};

const histogramSpec = (): PlotSpec => {
  const returns = [
    -3.2, -2.7, -2.5, -2.1, -1.8, -1.5, -1.3, -1.1, -0.9, -0.7, -0.6, -0.5, -0.4, -0.3, -0.2, -0.1,
    0.0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.3, 1.5, 1.8, 2.2, 2.6, 3.1,
  ];
  return {
    id: "daily-return-dist",
    title: "Daily Return Distribution & 95% Value-at-Risk",
    caption: "Stream presentation with bottom-right webcam safe zone",
    xLabel: "Daily Return (%)",
    yLabel: "Sessions",
    xFormat: { kind: "percentChange", decimals: 1 },
    presentation: "stream",
    chrome: "minimal",
    cameraCorner: "bottom-right",
    interactive: { crosshair: true, zoom: true },
    data: returns.map((y, i) => ({ id: `d-${i}`, label: `D${i + 1}`, x: i + 1, y })),
    marks: [
      { type: "histogram", bins: 12, label: "Return frequency" },
      { type: "ruleX", value: -2.1, label: "95% VaR (−2.1%)" },
    ],
  };
};

const sequentialHeatmapSpec = (): PlotSpec => ({
  id: "latency-matrix",
  title: "Regional P95 Latency (ms)",
  caption: "Sequential intensity scale across regions and services",
  format: { kind: "number", decimals: 0 },
  data: [
    { id: "us-api", label: "US-East API", row: "US-East", x: "API", y: 18 },
    { id: "us-db", label: "US-East DB", row: "US-East", x: "DB", y: 42 },
    { id: "us-cdn", label: "US-East Edge", row: "US-East", x: "Edge", y: 11 },
    { id: "eu-api", label: "EU-West API", row: "EU-West", x: "API", y: 31 },
    { id: "eu-db", label: "EU-West DB", row: "EU-West", x: "DB", y: 74 },
    { id: "eu-cdn", label: "EU-West Edge", row: "EU-West", x: "Edge", y: 16 },
    { id: "ap-api", label: "AP-South API", row: "AP-South", x: "API", y: 58 },
    { id: "ap-db", label: "AP-South DB", row: "AP-South", x: "DB", y: 112 },
    { id: "ap-cdn", label: "AP-South Edge", row: "AP-South", x: "Edge", y: 24 },
  ],
  marks: [{ type: "heatmap", scale: "sequential" }],
});

const varianceBarSpec = (): PlotSpec => ({
  id: "budget-variance",
  title: "Quarterly Operating Variance",
  caption: "Signed budget deltas by department",
  format: { kind: "currency", decimals: 0, compact: true },
  interactive: { crosshair: true },
  data: [
    { id: "eng", label: "Engineering", x: "Eng", y: -140000 },
    { id: "sales", label: "Sales", x: "Sales", y: 290000 },
    { id: "infra", label: "Infra", x: "Infra", y: -65000 },
    { id: "mkt", label: "Marketing", x: "Mkt", y: 115000 },
  ],
  marks: [{ type: "variance" }],
});

const multiLineSpec = (): PlotSpec => ({
  id: "adoption-trends",
  title: "Weekly Active Workspaces",
  caption: "Multi-series trend comparison",
  xLabel: "Week",
  yLabel: "Workspaces",
  interactive: { crosshair: true, legendToggle: true },
  data: [
    { id: "a1", label: "W1", x: "W1", y: 120, series: "Self-Hosted" },
    { id: "a2", label: "W2", x: "W2", y: 148, series: "Self-Hosted" },
    { id: "a3", label: "W3", x: "W3", y: 185, series: "Self-Hosted" },
    { id: "a4", label: "W4", x: "W4", y: 214, series: "Self-Hosted" },
    { id: "b1", label: "W1", x: "W1", y: 90, series: "Cloud" },
    { id: "b2", label: "W2", x: "W2", y: 112, series: "Cloud" },
    { id: "b3", label: "W3", x: "W3", y: 131, series: "Cloud" },
    { id: "b4", label: "W4", x: "W4", y: 162, series: "Cloud" },
  ],
  marks: [
    { type: "line", series: "Self-Hosted", label: "Self-Hosted" },
    { type: "line", series: "Cloud", label: "Cloud" },
  ],
});

/** Build the default Pressbed product-wide verification specimen suite. */
export const devSpecimens = (): ReadonlyArray<VerificationSpecimen> => {
  const deckBody = `
<main data-slot="deck" data-pb-deck="1">
  <section data-slot="slide">
    <header data-slide-header>
      <p data-slide-kicker>01 · Performance Attribution</p>
      <h2>Monthly Net Returns Calendar Heatmap</h2>
    </header>
    <div data-slide-body>${renderPlotFigure(heatmapSpec())}</div>
    <footer data-slide-footer><span>Auto-contrasting tabular labels across light &amp; dark modes</span><span>01 / 04</span></footer>
  </section>
  <section data-slot="slide">
    <header data-slide-header>
      <p data-slide-kicker>02 · Portfolio &amp; Operating KPIs</p>
      <h2>Allocation Treemap (CB-Safe) &amp; Bullet KPIs</h2>
    </header>
    <div data-slide-body>
      <div data-slide-grid>
        ${renderPlotFigure(treemapSpec())}
        ${renderPlotFigure(bulletSpec())}
      </div>
    </div>
    <footer data-slide-footer><span>Hierarchical squarified treemap (cb-safe) · Stephen Few KPI bullets</span><span>02 / 04</span></footer>
  </section>
  <section data-slot="slide">
    <header data-slide-header>
      <p data-slide-kicker>03 · Macro &amp; Fixed Income Replay</p>
      <h2>Animated US Treasury Yield Curve Scrubber</h2>
    </header>
    <div data-slide-body>${renderPlotFigure(yieldCurveSpec())}</div>
    <footer data-slide-footer><span>Hit Play or drag scrubber · Smooth cubic-out geometry interpolation</span><span>03 / 04</span></footer>
  </section>
  <section data-slot="slide">
    <header data-slide-header>
      <p data-slide-kicker>04 · Risk &amp; OBS Stream Safe-Zone</p>
      <h2>Daily Return Distribution &amp; 95% Value-at-Risk</h2>
    </header>
    <div data-slide-body>${renderPlotFigure(histogramSpec())}</div>
    <footer data-slide-footer><span>Stream safe-zone reserves bottom-right corner for live camera PiP</span><span>04 / 04</span></footer>
  </section>
</main>`;

  const pressArticleBody = `
<main data-layout="article">
  <header data-part="cover">
    <div data-part="folio"><span>Pressbed Quarterly</span><span>Vol. 4 · Issue 12</span></div>
    <h1 data-slot="doc-title">Editorial Typography &amp; Interactive Controls</h1>
    <p data-slot="doc-subtitle">Verifying Press pack button hierarchy, disclosure states, badges, and Tol Muted multi-series charts across light and dark modes.</p>
  </header>
  <section>
    <div style="display:flex;flex-wrap:wrap;gap:0.5rem;align-items:center;margin-block:1rem;">
      <button data-slot="button" data-variant="primary" type="button">Publish Draft</button>
      <button data-slot="button" data-variant="secondary" type="button">Preview</button>
      <button data-slot="button" data-variant="outline" data-size="sm" type="button">Export JSON</button>
      <button data-slot="button" data-variant="ghost" data-size="sm" type="button">Reset View</button>
      <span data-slot="badge" data-variant="success">Verified</span>
      <span data-slot="badge" data-variant="outline">Tol Muted</span>
    </div>
    ${renderPlotFigure(multiLineSpec())}
    <details data-slot="disclosure" open>
      <summary>Methodology notes</summary>
      <p>All counts reflect unique active workspaces per seven-day rolling window.</p>
    </details>
  </section>
</main>`;

  const gridDecisionBody = `
<main data-layout="decision">
  <header data-part="cover">
    <div>
      <p data-part="eyeline">Architecture Decision Record · ADR-42</p>
      <h1 data-slot="doc-title">Adopt Declarative Verification Engine</h1>
      <p data-part="lead"><strong>Recommendation</strong> Gate every Pressbed UI capability with pixel-level light/dark verification in Chromium and WebKit.</p>
    </div>
    <dl data-part="control">
      <div><dt>Status</dt><dd>Approved</dd></div>
      <div><dt>Owner</dt><dd>Platform UI</dd></div>
      <div><dt>Pack</dt><dd>Grid · Blue-Amber</dd></div>
    </dl>
  </header>
  <section>
    <div style="display:flex;flex-wrap:wrap;gap:0.5rem;align-items:center;margin-block:1rem;">
      <button data-slot="button" data-variant="primary" type="button">Approve ADR</button>
      <button data-slot="button" data-variant="outline" type="button">Request Changes</button>
      <button data-slot="button" data-variant="ghost" data-size="sm" type="button">Copy Link</button>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(12rem,1fr));gap:0.75rem;margin-block:1rem;">
      <input data-slot="input" type="text" value="Release 0.14.0" aria-label="Target release">
      <select data-slot="select" aria-label="Gate level"><option>Strict visual gate</option></select>
    </div>
    ${renderPlotFigure(varianceBarSpec())}
  </section>
</main>`;

  const studioPortfolioBody = `
<main data-layout="portfolio">
  <header data-part="cover">
    <p data-part="edition">Specimen 04 · Studio Pack</p>
    <h1 data-slot="doc-title">Sequential &amp; Diverging Color Surfaces</h1>
    <p data-part="lead">Testing sequential heatmap contrast, button restraint, and dark-mode surface clarity in Studio pack.</p>
  </header>
  <section>
    <div style="display:flex;flex-wrap:wrap;gap:0.5rem;align-items:center;margin-block:1rem;">
      <button data-slot="button" data-variant="primary" type="button">Open Gallery</button>
      <button data-slot="button" data-variant="outline" data-size="sm" type="button">Download SVG</button>
      <button data-slot="button" data-variant="ghost" data-size="sm" type="button">Inspect Tokens</button>
    </div>
    ${renderPlotFigure(sequentialHeatmapSpec())}
  </section>
</main>`;

  return [
    {
      id: "index-report-deck",
      capability: "finance-charts+deck+cb-safe+viewer-chrome",
      pack: "index",
      archetype: "report",
      title: "Pressbed Finance Presentation Deck",
      rawHtml: wrapPage(
        "1 pack=index archetype=report interactive=viz",
        "Pressbed Finance Presentation Deck",
        deckBody,
      ),
      withViewerChrome: true,
      engines: ["chromium", "webkit"],
      modes: ["dark", "light"],
      viewports: [VP_MOBILE, VP_STREAM],
      steps: [
        { id: "s1-heatmap", slideIndex: 1 },
        { id: "s2-treemap-bullets", slideIndex: 2 },
        { id: "s3-yield-scrubber", slideIndex: 3 },
        { id: "s4-histogram-stream", slideIndex: 4, toggleTheme: true },
      ],
    },
    {
      id: "press-article-controls",
      capability: "pack-press+archetype-article+buttons+disclosure+tol-muted",
      pack: "press",
      archetype: "article",
      title: "Press Article Controls",
      rawHtml: wrapPage(
        "1 pack=press archetype=article interactive=viz",
        "Press Article Controls",
        pressArticleBody,
      ),
      withViewerChrome: true,
      engines: ["chromium", "webkit"],
      modes: ["dark", "light"],
      viewports: [VP_MOBILE, VP_DESKTOP],
    },
    {
      id: "grid-decision-forms",
      capability: "pack-grid+archetype-decision+buttons+forms+blue-amber",
      pack: "grid",
      archetype: "decision",
      title: "Grid Decision ADR",
      rawHtml: wrapPage(
        "1 pack=grid archetype=decision viz=blue-amber interactive=viz",
        "Grid Decision ADR",
        gridDecisionBody,
      ),
      withViewerChrome: true,
      engines: ["chromium"],
      modes: ["dark", "light"],
      viewports: [VP_MOBILE, VP_DESKTOP],
    },
    {
      id: "studio-portfolio-viz",
      capability: "pack-studio+archetype-portfolio+sequential-heatmap+editorial",
      pack: "studio",
      archetype: "portfolio",
      title: "Studio Portfolio Specimen",
      rawHtml: wrapPage(
        "1 pack=studio archetype=portfolio viz=editorial",
        "Studio Portfolio Specimen",
        studioPortfolioBody,
      ),
      withViewerChrome: true,
      engines: ["webkit", "chromium"],
      modes: ["dark", "light"],
      viewports: [VP_MOBILE, VP_DESKTOP],
    },
  ];
};

/** Render one specimen through the exact end-user Pressbed bundler + viewer chrome pipeline. */
export const renderEndUserSpecimenHtml = (specimen: VerificationSpecimen): string => {
  const [bundled] = bundle(specimen.rawHtml, "standalone");
  if (!specimen.withViewerChrome) return bundled;
  const bar = chromeBarHtml({
    base: "https://pressbed.local",
    manage: true,
    draftId: specimen.id,
    title: specimen.title,
    version: 1,
    returnPath: `/d/${specimen.id}`,
    shareUrl: `https://pressbed.local/d/${specimen.id}/share`,
  });
  return injectChromeBar(bundled, bar) ?? bundled;
};
