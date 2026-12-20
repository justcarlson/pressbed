/**
 * Published-document fixtures for the docs matrix: the legacy `warm-editorial` Markdown baseline,
 * all 12 curated Pressbed pairings (4 launch packs × 6 archetypes bundled through `@pressbed/ui`),
 * the pure-space standalone baseline, and the `Index / Report` 3D Canvas2D reference cube.
 */
import { Effect, Schema } from "effect";
import { render } from "@pressbed/themes/render";
import type { ThemeError } from "@pressbed/themes/catalog";
import { bundle } from "@pressbed/ui/bundler";
import { buildReferenceCubeHtml } from "@pressbed/ui/viz/reference-cube";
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

const wrapDoc = (pack: string, archetype: string, title: string, body: string): string =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="pressbed-ui" content="1 pack=${pack} archetype=${archetype}">
<title>${title}</title>
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;

const articleBody = (chartId: string, masthead: string): string => `<header data-part="cover">
  <div data-part="folio"><em>${masthead}</em><span>20 December 2026</span></div>
  <h1>Eighteen openings, one formula</h1>
  <p data-part="lead">A report and an essay asked readers to do different things. Both made them pass through a row of status labels before they could begin.</p>
  <div data-part="byline"><span>Document audit</span><span>Zero scripts</span></div>
</header>
<section data-part="body">
  <h2>Reading comes first</h2>
  <p>Sections separate by whitespace rather than borders or boxes. Read the <a href="#sources">audit notes</a> for the sample count and methodology.</p>
  <blockquote><p>Space, type hierarchy, and alignment carry structure without cards or left-accent bars.</p></blockquote>
  ${renderDitheredBarChart({
    id: chartId,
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
</section>`;

const decisionBody = (chartId: string): string => `<header data-part="cover">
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
    id: chartId,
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
</section>`;

const specBody = (foldId: string): string => `<header data-part="cover">
  <div data-part="folio"><span>Specification · PB-204</span></div>
  <h1>Cascade and viewport contract</h1>
  <p data-part="lead">Ten CSS layers order reset, solved tokens, pack voice, density, base typography, primitives, blocks, layouts, wireframes, and print.</p>
  <dl data-part="control">
    <div><dt>Status</dt><dd>Normative</dd></div>
    <div><dt>Breakpoints</dt><dd>480 / 700 / 1024 px</dd></div>
    <div><dt>Touch floor</dt><dd>44 px</dd></div>
  </dl>
</header>
<nav data-part="toc" class="pb-fold" aria-label="Contents">
  <input class="pb-fold-toggle" id="${foldId}" type="checkbox">
  <label class="pb-fold-label" for="${foldId}">Contents</label>
  <div class="pb-fold-panel">
    <ol>
      <li><a href="#sequence">01 · Layer order</a></li>
      <li><a href="#rules">02 · Guard rails</a></li>
      <li><a href="#sources">03 · Sources</a></li>
    </ol>
  </div>
</nav>
<section id="sequence">
  <h2>Layer order</h2>
  <ol data-part="steps">
    <li>Declare all ten layers in <code>layers.css</code> before importing any rule.</li>
    <li>Keep pack voice in <code>tp.pack</code> so density overrides remain authoritative on narrow screens.</li>
    <li>Reset sticky positioning and container queries inside <code>tp.print</code>.</li>
  </ol>
</section>
<section id="rules">
  <h2>Guard rails</h2>
  <table>
    <thead>
      <tr>
        <th scope="col">Condition</th>
        <th scope="col">Behavior</th>
        <th scope="col" data-align="end">Threshold</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <th scope="row">Sticky TOC rail</th>
        <td>Enabled only on wide desktop hover pointers</td>
        <td data-align="end">1024 px</td>
      </tr>
      <tr>
        <th scope="row">Mobile measure</th>
        <td>Full width with safe-area padding</td>
        <td data-align="end">480 px</td>
      </tr>
    </tbody>
  </table>
</section>
<section id="sources" data-part="sources">
  <h2>Sources</h2>
  <ul>
    <li><a href="https://example.com/pressbed-cascade">Pressbed 10-layer cascade specification</a></li>
  </ul>
</section>`;

const comparisonBody = (): string => `<header data-part="cover">
  <div>
    <p data-part="folio">Candidate matrix · Q4</p>
    <h1>Choose the chart delivery tier</h1>
  </div>
  <p data-part="lead">Compare zero-script SVG, bundled Canvas2D, and local WebGL sites by byte cost, scroll safety, and print fidelity.</p>
</header>
<section>
  <h2>Candidates</h2>
  <div data-part="candidates">
    <div>
      <h3>Tier 1 · Inline SVG</h3>
      <p>Zero scripts, direct CSS token inheritance, and crisp print output for editorial bars and dot-stem plots.</p>
    </div>
    <div>
      <h3>Tier 2 · Bundled Canvas2D</h3>
      <p>Single hash-certified script under 64 KiB with Explore mode and an inline static SVG poster.</p>
    </div>
  </div>
</section>
<section>
  <h2>Criteria</h2>
  <table data-part="matrix">
    <caption>Comparison across delivery constraints.</caption>
    <thead>
      <tr>
        <th scope="col">Criterion</th>
        <th scope="col" data-recommended>Tier 1 SVG</th>
        <th scope="col">Tier 2 Canvas2D</th>
        <th scope="col">Tier 3 WebGL /s/</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <th scope="row">Runtime script</th>
        <td data-label="Tier 1 SVG">0 B</td>
        <td data-label="Tier 2 Canvas2D">Under 64 KiB</td>
        <td data-label="Tier 3 WebGL /s/">Local module</td>
      </tr>
      <tr>
        <th scope="row">Print fallback</th>
        <td data-label="Tier 1 SVG">Native vector</td>
        <td data-label="Tier 2 Canvas2D">Inline SVG poster</td>
        <td data-label="Tier 3 WebGL /s/">Inline SVG poster</td>
      </tr>
      <tr>
        <th scope="row">Scroll safety</th>
        <td data-label="Tier 1 SVG">Native scroll</td>
        <td data-label="Tier 2 Canvas2D">Explore lock</td>
        <td data-label="Tier 3 WebGL /s/">Explore lock</td>
      </tr>
    </tbody>
  </table>
</section>
<section data-part="sources">
  <h2>Sources</h2>
  <ul>
    <li><a href="https://example.com/pressbed-viz-ladder">Visualization tier architecture</a></li>
  </ul>
</section>`;

const portfolioSpecimenSvg = (
  title: string,
): string => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" role="img" aria-label="${title}">
  <rect width="640" height="360" fill="var(--muted)"/>
  <circle cx="190" cy="180" r="96" fill="var(--viz-1)" fill-opacity="0.88"/>
  <rect x="270" y="92" width="160" height="176" fill="var(--viz-2)" fill-opacity="0.82"/>
  <polygon points="450,268 530,96 592,268" fill="var(--viz-3)" fill-opacity="0.84"/>
</svg>`;

const portfolioBody = (edition: string): string => `<header data-part="cover">
  <p data-part="folio">${edition}</p>
  <h1>Mineral &amp; ink plate study</h1>
  <p data-part="lead">Vector plates rendered directly against solved pack tokens without box borders, shadows, or external assets.</p>
</header>
<figure data-part="specimen">
  ${portfolioSpecimenSvg("Primary specimen composition")}
  <figcaption><strong>Plate 01</strong> — Three geometric forms balanced against open ground tokens in both light and dark modes.</figcaption>
</figure>
<section>
  <h2>Plates</h2>
  <ul data-part="gallery">
    <li>
      <figure>
        ${portfolioSpecimenSvg("Secondary plate A")}
        <figcaption><h3><a href="#notes">Plate 02 · Proportions</a></h3><p>Container queries shift from a two-column spread to a single column below 700 px.</p></figcaption>
      </figure>
    </li>
    <li>
      <figure>
        ${portfolioSpecimenSvg("Secondary plate B")}
        <figcaption><h3><a href="#notes">Plate 03 · Contrast</a></h3><p>Every plate inherits pack palette tokens so dark parity remains automatic.</p></figcaption>
      </figure>
    </li>
  </ul>
</section>
<section id="notes" data-part="sources">
  <h2>Studio notes</h2>
  <ul>
    <li><a href="https://example.com/pressbed-plates">Plate archive and color audit</a></li>
  </ul>
</section>`;

const reportBody = (chartId: string, useDots: boolean): string => `<header data-part="cover">
  <div data-part="folio"><span>Quarterly instrument report</span><span>20 December 2026</span></div>
  <h1>Multi-pack matrix parity</h1>
  <p data-part="lead">Every curated pairing clears zero overflow, WCAG contrast, 44 px touch targets, and matching Safari theme chrome across nine viewports.</p>
</header>
<dl data-part="metrics" aria-label="Matrix totals">
  <div><dt>Curated pairings</dt><dd>12</dd></div>
  <div><dt>Viewport renders</dt><dd>216</dd></div>
  <div><dt>Network requests</dt><dd>0</dd></div>
</dl>
<nav data-part="index" aria-label="Report sections">
  <a href="#evidence"><span>01</span>Measurements</a>
  <a href="#sources"><span>02</span>Sources</a>
</nav>
<section id="evidence" data-part="evidence">
  <h2>Measurements</h2>
  ${
    useDots
      ? renderDotStemPlot({
          id: chartId,
          title: "Bundle size budget utilization",
          caption: "Measured KiB against architecture ceiling.",
          unit: "KiB",
          maxValue: 64,
          rows: [
            {
              id: "pb-viz",
              label: "pb-viz bridge",
              value: 7,
              displayValue: "7 KiB",
              accent: true,
              href: "#sources",
              title: "pb-viz minified bridge is 7 KiB",
              seriesIndex: 1,
            },
            {
              id: "ref-cube",
              label: "Reference cube",
              value: 48,
              displayValue: "48 KiB",
              href: "#sources",
              title: "Reference cube HTML is 48 KiB",
              seriesIndex: 2,
            },
            {
              id: "tier1-svg",
              label: "Tier 1 SVG",
              value: 4,
              displayValue: "4 KiB",
              href: "#sources",
              title: "Tier 1 inline SVG is 4 KiB",
              seriesIndex: 3,
            },
          ],
        })
      : renderDitheredBarChart({
          id: chartId,
          title: "Pairings verified per pack",
          caption: "Curated layouts supported by each launch pack.",
          unit: "layouts",
          maxValue: 6,
          dither: "bayer4",
          rows: [
            {
              id: "press",
              label: "Press",
              value: 4,
              displayValue: "4",
              dither: "bayer4",
              ditherDensity: 0.55,
              href: "#sources",
              title: "Press supports four archetypes",
              seriesIndex: 1,
            },
            {
              id: "grid",
              label: "Grid",
              value: 3,
              displayValue: "3",
              dither: "bayer8",
              ditherDensity: 0.45,
              href: "#sources",
              title: "Grid supports three archetypes",
              seriesIndex: 2,
            },
            {
              id: "studio",
              label: "Studio",
              value: 3,
              displayValue: "3",
              dither: "lattice",
              ditherDensity: 0.6,
              href: "#sources",
              title: "Studio supports three archetypes",
              seriesIndex: 3,
            },
            {
              id: "index",
              label: "Index",
              value: 2,
              displayValue: "2",
              dither: "halftone",
              ditherDensity: 0.5,
              href: "#sources",
              title: "Index supports two archetypes",
              seriesIndex: 4,
            },
          ],
        })
  }
</section>
<section id="sources" data-part="sources">
  <h2>Sources</h2>
  <ul>
    <li><a href="https://example.com/pressbed-matrix">Pressbed 216-render docs-matrix ledger</a></li>
  </ul>
</section>`;

const makePairingFixture = (
  id: string,
  title: string,
  pack: "press" | "grid" | "studio" | "index",
  archetype: "article" | "decision" | "spec" | "comparison" | "portfolio" | "report",
  body: string,
  notes: string,
): DocFixtureType =>
  decodeFixture({
    id,
    title,
    kind: "pigment-html",
    pack,
    archetype,
    html: bundle(wrapDoc(pack, archetype, title, body), "standalone")[0],
    notes,
  });

export const PRESS_ARTICLE_VERTICAL_SLICE_FIXTURE: DocFixtureType = makePairingFixture(
  "press-article",
  "Press / Article",
  "press",
  "article",
  articleBody("press-audit-bars", "The Pressbed Review"),
  "Bundled Press / Article pairing with zero-JS Tier-1 dithered SVG bar chart.",
);

export const STUDIO_ARTICLE_FIXTURE: DocFixtureType = makePairingFixture(
  "studio-article",
  "Studio / Article",
  "studio",
  "article",
  articleBody("studio-audit-bars", "Studio Monograph"),
  "Bundled Studio / Article pairing on limestone ground with dithered bar chart.",
);

export const GRID_DECISION_VERTICAL_SLICE_FIXTURE: DocFixtureType = makePairingFixture(
  "grid-decision",
  "Grid / Decision",
  "grid",
  "decision",
  decisionBody("grid-audit-dots"),
  "Bundled Grid / Decision pairing with zero-JS Tier-1 SVG dot-stem plot.",
);

export const PRESS_DECISION_FIXTURE: DocFixtureType = makePairingFixture(
  "press-decision",
  "Press / Decision",
  "press",
  "decision",
  decisionBody("press-decision-dots"),
  "Bundled Press / Decision pairing on warm newsprint with dot-stem plot.",
);

export const GRID_SPEC_FIXTURE: DocFixtureType = makePairingFixture(
  "grid-spec",
  "Grid / Spec",
  "grid",
  "spec",
  specBody("grid-spec-toc"),
  "Bundled Grid / Spec pairing with .pb-fold TOC disclosure and guarded sticky rail.",
);

export const INDEX_SPEC_FIXTURE: DocFixtureType = makePairingFixture(
  "index-spec",
  "Index / Spec",
  "index",
  "spec",
  specBody("index-spec-toc"),
  "Bundled Index / Spec pairing with .pb-fold TOC disclosure and industrial grotesk type.",
);

export const GRID_COMPARISON_FIXTURE: DocFixtureType = makePairingFixture(
  "grid-comparison",
  "Grid / Comparison",
  "grid",
  "comparison",
  comparisonBody(),
  "Bundled Grid / Comparison pairing with open matrix and responsive mobile reflow.",
);

export const STUDIO_COMPARISON_FIXTURE: DocFixtureType = makePairingFixture(
  "studio-comparison",
  "Studio / Comparison",
  "studio",
  "comparison",
  comparisonBody(),
  "Bundled Studio / Comparison pairing with mineral palette and responsive mobile reflow.",
);

export const STUDIO_PORTFOLIO_FIXTURE: DocFixtureType = makePairingFixture(
  "studio-portfolio",
  "Studio / Portfolio",
  "studio",
  "portfolio",
  portfolioBody("Studio Archive · Edition 04"),
  "Bundled Studio / Portfolio pairing with inline SVG specimen and gallery plates.",
);

export const PRESS_PORTFOLIO_FIXTURE: DocFixtureType = makePairingFixture(
  "press-portfolio",
  "Press / Portfolio",
  "press",
  "portfolio",
  portfolioBody("Broadsheet Folio · Edition 04"),
  "Bundled Press / Portfolio pairing with inline SVG specimen and gallery plates.",
);

export const INDEX_REPORT_FIXTURE: DocFixtureType = makePairingFixture(
  "index-report",
  "Index / Report",
  "index",
  "report",
  reportBody("index-report-dots", true),
  "Bundled Index / Report pairing with Dieter Rams / Tufte dot-stem evidence.",
);

export const PRESS_REPORT_FIXTURE: DocFixtureType = makePairingFixture(
  "press-report",
  "Press / Report",
  "press",
  "report",
  reportBody("press-report-bars", false),
  "Bundled Press / Report pairing with dithered bar evidence.",
);

/** All 12 curated pairings (4 launch packs × 6 archetypes → 216 renders across 9 viewports × 2 modes). */
export const CURATED_PAIRING_FIXTURES: ReadonlyArray<DocFixtureType> = [
  PRESS_ARTICLE_VERTICAL_SLICE_FIXTURE,
  STUDIO_ARTICLE_FIXTURE,
  GRID_DECISION_VERTICAL_SLICE_FIXTURE,
  PRESS_DECISION_FIXTURE,
  GRID_SPEC_FIXTURE,
  INDEX_SPEC_FIXTURE,
  GRID_COMPARISON_FIXTURE,
  STUDIO_COMPARISON_FIXTURE,
  STUDIO_PORTFOLIO_FIXTURE,
  PRESS_PORTFOLIO_FIXTURE,
  INDEX_REPORT_FIXTURE,
  PRESS_REPORT_FIXTURE,
];

/** Interactive Index / Report Canvas2D 3D reference cube matching the behavioral benchmark. */
export const REFERENCE_CUBE_FIXTURE: DocFixtureType = decodeFixture({
  id: "index-report-reference-cube",
  title: "Index / Report 3D Reference Cube",
  kind: "pigment-html",
  pack: "index",
  archetype: "report",
  html: buildReferenceCubeHtml(),
  notes:
    "Interactive Index / Report Canvas2D 3D reference cube with linked table, Explore mode, and poster fallback.",
});

export const loadBaselineDocFixtures = (): Effect.Effect<
  ReadonlyArray<DocFixtureType>,
  ThemeError
> =>
  Effect.map(loadWarmEditorialLegacyFixture(), (legacy) => [legacy, ...CURATED_PAIRING_FIXTURES]);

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
