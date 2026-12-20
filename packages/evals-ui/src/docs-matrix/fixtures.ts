/**
 * Baseline published-document fixtures for the docs matrix. The warm-editorial legacy fixture is
 * rendered through `@pressbed/themes` so regression checks exercise the real Markdown renderer.
 * The Grid / Decision fixture is self-contained pure-space HTML (no cards, borders or dividers).
 */
import { Effect, Schema } from "effect";
import { render } from "@pressbed/themes/render";
import type { ThemeError } from "@pressbed/themes/catalog";
import { bundle } from "@pressbed/ui/bundler";
import { renderDitheredBarChart, renderDotStemPlot } from "@pressbed/ui/viz-tier1";
import { BehavioralBenchmarkSpec, DocFixture } from "./schema.ts";
import type { BehavioralBenchmarkSpecType, DocFixtureType } from "./schema.ts";

const decodeFixture = Schema.decodeUnknownSync(DocFixture);
const decodeSpec = Schema.decodeUnknownSync(BehavioralBenchmarkSpec);

const WARM_EDITORIAL_MARKDOWN = `# Warm editorial reading baseline

A reading document should stay calm, legible and free of horizontal scroll on every viewport. See the [baseline specification](https://example.com/pressbed-baseline) for what this fixture exercises.

## Evidence {#evidence}

> Warmth is a contrast decision, not a color decision: every ink and paper pair is solved to clear WCAG AA.

| Token | Light | Dark |
| --- | --- | --- |
| Paper | #faf6ee | #1c1b18 |
| Ink | #26352e | #ece6d8 |
| Accent | #536447 | #9cb08a |

\`\`\`text
viewport-fit=cover
padding-bottom: calc(64px + env(safe-area-inset-bottom, 0px))
\`\`\`

1. Keep one paper background for the page and browser chrome.
2. Render through the live theme pipeline with zero network assets.
3. Preserve readable tables and code blocks across all nine viewports.
`;

const GRID_DECISION_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0a0a0a">
<title>Grid decision pure-space baseline</title>
<style>
:root { color-scheme: light; --paper: #ffffff; --ink: #09090b; --accent: #2159da; --on-accent: #ffffff; --muted: #52525b; }
@media (prefers-color-scheme: dark) {
  :root { color-scheme: dark; --paper: #0a0a0a; --ink: #fafafa; --accent: #78b2ff; --on-accent: #0a0a0a; --muted: #b4b4bc; }
}
*, *::before, *::after { box-sizing: border-box; }
html, body { background-color: var(--paper); }
html { max-width: 100%; }
body {
  margin: 0;
  color: var(--ink);
  font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  font-size: 17px;
  line-height: 1.55;
  padding: 24px 20px calc(64px + env(safe-area-inset-bottom, 0px));
  max-width: 100%;
  overflow-wrap: anywhere;
}
.page { max-width: 100%; min-width: 0; }
header { margin-bottom: 32px; }
.eyebrow {
  font-size: 13px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--accent);
  margin: 0 0 10px;
  font-weight: 700;
}
h1 { font-size: clamp(32px, 8vw, 64px); line-height: 1.02; letter-spacing: -0.03em; margin: 0 0 16px; }
h2 { font-size: clamp(22px, 3.4vw, 30px); line-height: 1.15; letter-spacing: -0.02em; margin: 0 0 10px; }
h3 { font-size: 18px; line-height: 1.3; margin: 20px 0 6px; }
p { margin: 0 0 14px; }
.lede { font-size: clamp(19px, 3vw, 24px); line-height: 1.35; color: var(--ink); max-width: 58ch; margin-bottom: 24px; }
.muted { color: var(--muted); }
nav, .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.actions { margin-top: 32px; }
a.action, button.action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 44px;
  min-height: 44px;
  max-width: 100%;
  padding: 8px 14px;
  border: 0;
  border-radius: 0;
  font-family: inherit;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.2;
  text-align: center;
  cursor: pointer;
}
a.action { background-color: transparent; color: var(--accent); text-decoration: underline; text-underline-offset: 3px; }
button.action { background-color: var(--accent); color: var(--on-accent); text-decoration: none; }
.grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 28px;
  align-items: start;
}
section { min-width: 0; }
ul { margin: 0 0 14px; padding-left: 20px; }
li { margin: 0 0 8px; }
@media (min-width: 480px) {
  body { padding-left: 28px; padding-right: 28px; }
  .grid { gap: 36px 28px; }
}
@media (min-width: 700px) {
  .page { max-width: 920px; margin: 0 auto; }
  header { margin-bottom: 44px; }
  .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 48px; row-gap: 40px; }
}
@media (min-width: 1024px) {
  body { padding-left: 48px; padding-right: 48px; }
  .grid { column-gap: 72px; row-gap: 56px; }
}
@media (max-height: 480px) {
  body { padding-top: 16px; }
  header { margin-bottom: 24px; }
  h1 { font-size: 30px; }
}
</style>
</head>
<body>
<article class="page">
<header>
<p class="eyebrow">Decision record</p>
<h1>Ship the pure-space grid</h1>
<p class="lede">The grid pack reads like a broadsheet: space, type and alignment do the work. There are no cards, no left-accent borders and no divider rules.</p>
<nav aria-label="Sections">
<a class="action" href="#summary">Summary</a>
<a class="action" href="#tradeoffs">Tradeoffs</a>
<a class="action" href="#rollout">Rollout</a>
</nav>
</header>
<main class="grid">
<section id="summary">
<h2>Summary</h2>
<p>We adopt an invisible two-column grid that collapses to one column on narrow screens. Generous gutters separate sections without drawing lines between them.</p>
<p class="muted">Applies to decision records, briefs and short reports in the grid pack.</p>
</section>
<section id="tradeoffs">
<h2>Tradeoffs</h2>
<p>Pure space is quiet, so hierarchy depends on type scale and measure. We accept fewer visible containers in exchange for calmer reading.</p>
<ul>
<li>No cards or boxed panels.</li>
<li>No left-accent borders or divider rules.</li>
<li>No decorative backgrounds behind sections.</li>
</ul>
</section>
<section id="rollout">
<h2>Rollout</h2>
<p>Start with the next decision record, then migrate the brief and report templates after one review cycle.</p>
<h3>First step</h3>
<p>Publish one document at every breakpoint and check overflow, contrast, touch targets and browser chrome in both themes.</p>
</section>
<section id="ownership">
<h2>Ownership</h2>
<p>The design desk owns the grid tokens. The docs team keeps the fixture current in the published-document eval matrix.</p>
<div class="actions">
<a class="action" href="#summary">Read summary</a>
<button class="action" type="button">Approve decision</button>
</div>
</section>
</main>
</article>
</body>
</html>`;

export const loadWarmEditorialLegacyFixture = (): Effect.Effect<DocFixtureType, ThemeError> =>
  Effect.map(
    render(WARM_EDITORIAL_MARKDOWN, {
      theme: "warm-editorial",
      mode: "auto",
      layout: "reading",
      filename: "warm-editorial-legacy.md",
    }),
    (rendered) =>
      decodeFixture({
        id: "warm-editorial-legacy",
        title: "Warm editorial legacy reading",
        kind: "markdown-rendered",
        pack: "warm-editorial",
        archetype: "reading",
        html: rendered.doc,
        notes: "Legacy reading baseline generated directly by @pressbed/themes.",
      }),
  );

export const GRID_DECISION_PURE_SPACE_FIXTURE: DocFixtureType = decodeFixture({
  id: "grid-decision-pure-space",
  title: "Grid decision pure space",
  kind: "static-html",
  pack: "grid",
  archetype: "decision",
  html: GRID_DECISION_HTML,
  notes: "Pure-space decision baseline: no cards, no left-accent borders, no divider rules.",
});

const PRESS_ARTICLE_SOURCE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="pressbed-ui" content="1 pack=press archetype=article">
<title>Press / Article vertical slice</title>
</head>
<body>
<main>
<header data-part="cover">
  <div data-part="folio"><em>The Pressbed Review</em><span>20 December 2026</span></div>
  <h1>Eighteen openings, one formula</h1>
  <p data-part="lead">A report and an essay asked readers to do different things. Both made them pass through a row of status labels before they could begin.</p>
  <div data-part="byline"><span>Document audit</span><span>Zero scripts</span></div>
</header>
<section data-part="body">
  <h2>Reading comes first</h2>
  <p>The press pack puts warm newsprint, restrained oxblood accents, and editorial serif type ahead of chrome. Sections separate by whitespace rather than borders or boxes. Read the <a href="#sources">audit notes</a> for the full sample count.</p>
  <blockquote><p>Space, type hierarchy, and alignment carry structure without cards or left-accent bars.</p></blockquote>
  ${renderDitheredBarChart({
    id: "press-audit-bars",
    title: "Observed styling choices across 18 documents",
    caption: "Share of audited documents using each pattern.",
    unit: "/18",
    maxValue: 18,
    dither: "bayer4",
    rows: [
      {
        id: "cream",
        label: "Cream paper",
        value: 16,
        displayValue: "16/18",
        dither: "bayer4",
        ditherDensity: 0.55,
        href: "#sources",
        title: "Sixteen of eighteen documents used cream paper",
        seriesIndex: 1,
      },
      {
        id: "serif",
        label: "Iowan serif",
        value: 15,
        displayValue: "15/18",
        dither: "bayer8",
        ditherDensity: 0.45,
        href: "#sources",
        title: "Fifteen of eighteen documents used Iowan serif",
        seriesIndex: 2,
      },
      {
        id: "olive",
        label: "Olive accent",
        value: 14,
        displayValue: "14/18",
        dither: "lattice",
        ditherDensity: 0.6,
        href: "#sources",
        title: "Fourteen of eighteen documents used olive accent",
        seriesIndex: 3,
      },
    ],
  })}
</section>
<section id="sources" data-part="sources">
  <h2>Sources</h2>
  <ul>
    <li><a href="https://example.com/pressbed-audit">December document audit ledger</a></li>
  </ul>
</section>
</main>
</body>
</html>`;

const GRID_DECISION_SLICE_SOURCE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="pressbed-ui" content="1 pack=grid archetype=decision">
<title>Grid / Decision vertical slice</title>
</head>
<body>
<main>
<header data-part="cover">
  <div>
    <h1>Start with twelve pairings</h1>
    <p data-part="lead"><strong>Recommendation</strong>Choose the layout for the reader task, pair each layout with two curated visual packs, and render both on an open canvas.</p>
  </div>
  <div>
    <h2 data-part="eyeline">Decision control</h2>
    <dl data-part="control">
      <div><dt>Status</dt><dd>Approved</dd></div>
      <div><dt>Scope</dt><dd>4 packs, 6 layouts</dd></div>
      <div><dt>Runtime</dt><dd>Zero JavaScript</dd></div>
    </dl>
  </div>
</header>
<dl data-part="metrics" aria-label="Launch scope">
  <div><dt>Visual packs</dt><dd>4</dd></div>
  <div><dt>Layouts</dt><dd>6</dd></div>
  <div><dt>Pairings</dt><dd>12</dd></div>
</dl>
<nav data-part="index" aria-label="Sections">
  <a href="#rationale"><span>01</span>Rationale</a>
  <a href="#evidence"><span>02</span>Evidence</a>
</nav>
<section id="rationale">
  <div data-part="columns">
    <div>
      <h2>Why twelve pairings</h2>
      <p>Four packs across six layouts allow twenty-four combinations. Supporting two curated packs per layout keeps variety high while testing every supported pairing across all nine viewports.</p>
    </div>
    <div>
      <h2>Pure-space law</h2>
      <p>Banish default cards, left-accent border strokes, and divider grids. Invisible columns and generous gutters keep dense decisions calm on folded phones and desktops alike.</p>
    </div>
  </div>
</section>
<section id="evidence">
  <h2>Audit signal</h2>
  ${renderDotStemPlot({
    id: "grid-audit-dots",
    title: "Repetition rates in December sample",
    caption: "Share of 18 documents sharing each default.",
    unit: "/18",
    maxValue: 18,
    rows: [
      {
        id: "opening",
        label: "Same opening",
        value: 18,
        displayValue: "18/18",
        accent: true,
        href: "#rationale",
        title: "All eighteen documents shared one opening sequence",
        seriesIndex: 1,
      },
      {
        id: "cream",
        label: "Cream paper",
        value: 16,
        displayValue: "16/18",
        href: "#rationale",
        title: "Sixteen of eighteen documents used cream paper",
        seriesIndex: 2,
      },
      {
        id: "raw",
        label: "Raw HTML",
        value: 12,
        displayValue: "12/18",
        href: "#rationale",
        title: "Twelve of eighteen documents bypassed Pigment",
        seriesIndex: 3,
      },
    ],
  })}
</section>
</main>
</body>
</html>`;

export const PRESS_ARTICLE_VERTICAL_SLICE_FIXTURE: DocFixtureType = decodeFixture({
  id: "press-article-vertical-slice",
  title: "Press / Article vertical slice",
  kind: "pigment-html",
  pack: "press",
  archetype: "article",
  html: bundle(PRESS_ARTICLE_SOURCE, "standalone")[0],
  notes: "Bundled Press / Article vertical slice with zero-JS Tier-1 dithered SVG bar chart.",
});

export const GRID_DECISION_VERTICAL_SLICE_FIXTURE: DocFixtureType = decodeFixture({
  id: "grid-decision-vertical-slice",
  title: "Grid / Decision vertical slice",
  kind: "pigment-html",
  pack: "grid",
  archetype: "decision",
  html: bundle(GRID_DECISION_SLICE_SOURCE, "standalone")[0],
  notes: "Bundled Grid / Decision vertical slice with zero-JS Tier-1 SVG dot-stem plot.",
});

export const loadBaselineDocFixtures = (): Effect.Effect<
  ReadonlyArray<DocFixtureType>,
  ThemeError
> =>
  Effect.map(loadWarmEditorialLegacyFixture(), (legacy) => [
    legacy,
    GRID_DECISION_PURE_SPACE_FIXTURE,
    PRESS_ARTICLE_VERTICAL_SLICE_FIXTURE,
    GRID_DECISION_VERTICAL_SLICE_FIXTURE,
  ]);

export const BITCOIN_PQ_BENCHMARK_SPEC: BehavioralBenchmarkSpecType = decodeSpec({
  id: "bitcoin-pq-proposals",
  title: "Post-Quantum Bitcoin Proposals",
  sourceRef: "pressbed/bitcoin-pq-proposals",
  maxUncompressedBytes: 524288,
  datasetScriptId: "pq-data",
  canvasSelector: "#pq-canvas",
  accessibleFallbackSelector: "#rankings",
  requiredControlSelectors: [
    "#filters",
    "#presets",
    "#weights",
    "#orbit",
    "#reset",
    "#zin",
    "#zout",
    "#insp",
  ],
  keyboardBindings: ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "+", "-", "r"],
  invariants: {
    zeroNetworkRequests: true,
    respectsReducedMotion: true,
    supportsLightAndDark: true,
    preservesPageScrollOutsideExplore: true,
    linksMarksAndTableByStableId: true,
  },
});
