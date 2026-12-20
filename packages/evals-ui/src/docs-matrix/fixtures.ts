/**
 * Baseline published-document fixtures for the docs matrix. Both fixtures are self-contained
 * HTML with no external assets, so they run with all network requests blocked. They encode two
 * packs: warm editorial reading and grid decision (pure space: no cards, borders or dividers).
 */
import { Schema } from "effect";
import { BehavioralBenchmarkSpec, DocFixture } from "./schema.ts";
import type { BehavioralBenchmarkSpecType, DocFixtureType } from "./schema.ts";

const decodeFixture = Schema.decodeUnknownSync(DocFixture);
const decodeSpec = Schema.decodeUnknownSync(BehavioralBenchmarkSpec);

const WARM_EDITORIAL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#faf6ee">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#191815">
<title>Warm editorial reading baseline</title>
<style>
:root { color-scheme: light; --paper: #faf6ee; --ink: #26352e; --accent: #536447; --on-accent: #faf6ee; --surface: #f1eadb; }
@media (prefers-color-scheme: dark) {
  :root { color-scheme: dark; --paper: #191815; --ink: #efeae0; --accent: #a4be92; --on-accent: #191815; --surface: #221f1a; }
}
*, *::before, *::after { box-sizing: border-box; }
html, body { background-color: var(--paper); }
html { max-width: 100%; }
body {
  margin: 0;
  color: var(--ink);
  font-family: ui-serif, Georgia, "Times New Roman", serif;
  font-size: 18px;
  line-height: 1.6;
  padding: 20px 16px calc(64px + env(safe-area-inset-bottom, 0px));
  max-width: 100%;
  overflow-wrap: anywhere;
}
.page { max-width: 72ch; margin: 0 auto; min-width: 0; }
.kicker {
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 13px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--accent);
  margin: 0 0 8px;
}
h1 { font-size: clamp(30px, 7vw, 52px); line-height: 1.08; margin: 0 0 12px; letter-spacing: -0.01em; }
h2 { font-size: clamp(22px, 4vw, 30px); line-height: 1.2; margin: 36px 0 12px; }
h3 { font-size: 20px; line-height: 1.3; margin: 24px 0 8px; }
p { margin: 0 0 16px; }
.byline {
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 15px;
  color: var(--accent);
  margin: 0 0 20px;
}
nav { display: flex; flex-wrap: wrap; gap: 8px; margin: 0 0 28px; }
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
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.2;
  text-align: center;
  cursor: pointer;
}
a.action { background-color: transparent; color: var(--accent); text-decoration: underline; text-underline-offset: 3px; }
nav a.action, button.action { background-color: var(--accent); color: var(--on-accent); text-decoration: none; }
figure { margin: 24px 0; }
blockquote { margin: 0; padding: 20px; background-color: var(--surface); }
blockquote p { margin: 0; font-size: 20px; line-height: 1.45; }
figcaption {
  margin-top: 10px;
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 14px;
  color: var(--accent);
}
dl { margin: 0 0 16px; }
dt {
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 14px;
  font-weight: 700;
  color: var(--accent);
  margin-top: 14px;
}
dd { margin: 4px 0 0; }
ol { margin: 0 0 16px; padding-left: 24px; }
li { margin: 0 0 8px; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; margin: 16px 0; }
caption {
  text-align: left;
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-size: 14px;
  color: var(--accent);
  margin-bottom: 8px;
}
th, td { text-align: left; padding: 8px 6px; vertical-align: top; overflow-wrap: anywhere; }
th { font-family: ui-sans-serif, system-ui, sans-serif; font-size: 14px; color: var(--accent); }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; background-color: var(--surface); padding: 2px 4px; }
details { margin: 20px 0; }
summary {
  display: flex;
  align-items: center;
  min-width: 44px;
  min-height: 44px;
  font-family: ui-sans-serif, system-ui, sans-serif;
  font-weight: 700;
  cursor: pointer;
}
details p { margin: 8px 0 0; }
footer { margin-top: 32px; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
</style>
</head>
<body>
<article class="page">
<header>
<p class="kicker">Field note</p>
<h1>Warm editorial reading layout</h1>
<p class="byline">By the Pressbed design desk · 8 min read</p>
<nav aria-label="Sections">
<a class="action" href="#overview">Overview</a>
<a class="action" href="#evidence">Evidence</a>
<a class="action" href="#decision">Decision</a>
<a class="action" href="#details">Details</a>
</nav>
</header>
<main>
<section id="overview">
<h2>Overview</h2>
<p>A reading document should feel like paper without losing the speed of a clean screen. This baseline keeps long-form prose calm, legible and free of horizontal scroll on every viewport.</p>
<figure>
<blockquote><p>“Warmth is a contrast decision, not a colour decision: every ink and paper pair is chosen to clear WCAG AA.”</p></blockquote>
<figcaption>Design note: paper and ink in both light and dark.</figcaption>
</figure>
</section>
<section id="evidence">
<h2>Evidence</h2>
<p>The layout uses a single readable column, generous line height and one soft surface for quotations and code.</p>
<h3>What we measured</h3>
<dl>
<dt>Contrast</dt>
<dd>Body ink, accent labels and button text all clear 4.5:1 in light and dark.</dd>
<dt>Touch targets</dt>
<dd>Every link, button and summary is at least 44 by 44 pixels.</dd>
<dt>Safe bottom</dt>
<dd>The page reserves 64 pixels plus the device safe-area inset under its content.</dd>
</dl>
<table>
<caption>Baseline tokens</caption>
<thead><tr><th scope="col">Token</th><th scope="col">Light</th><th scope="col">Dark</th></tr></thead>
<tbody>
<tr><td>Paper</td><td>#faf6ee</td><td>#191815</td></tr>
<tr><td>Ink</td><td>#26352e</td><td>#efeae0</td></tr>
<tr><td>Accent</td><td>#536447</td><td>#a4be92</td></tr>
</tbody>
</table>
</section>
<section id="decision">
<h2>Decision</h2>
<p>Keep the reading baseline as the legacy reference for the warm editorial pack.</p>
<ol>
<li>Use one paper colour for the page and the browser chrome.</li>
<li>Keep decorative rules out of the prose column.</li>
<li>Keep the fallback readable with no script at all.</li>
</ol>
<button class="action" type="button">Copy citation</button>
</section>
<section id="details">
<h2>Details</h2>
<details>
<summary>Show implementation notes</summary>
<p>The document is one self-contained HTML file. It uses system fonts, one inline stylesheet and <code>viewport-fit=cover</code>, so the safe-area inset resolves on real devices.</p>
</details>
</section>
</main>
<footer>
<a class="action" href="#overview">Back to top</a>
</footer>
</article>
</body>
</html>`;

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

export const WARM_EDITORIAL_LEGACY_FIXTURE: DocFixtureType = decodeFixture({
  id: "warm-editorial-legacy",
  title: "Warm editorial legacy reading",
  kind: "markdown-rendered",
  pack: "warm-editorial",
  archetype: "reading",
  html: WARM_EDITORIAL_HTML,
  notes: "Legacy reading baseline: warm paper, serif prose, one soft quotation surface.",
});

export const GRID_DECISION_PURE_SPACE_FIXTURE: DocFixtureType = decodeFixture({
  id: "grid-decision-pure-space",
  title: "Grid decision pure space",
  kind: "static-html",
  pack: "grid",
  archetype: "decision",
  html: GRID_DECISION_HTML,
  notes: "Pure-space decision baseline: no cards, no left-accent borders, no divider rules.",
});

export const BASELINE_DOC_FIXTURES: ReadonlyArray<DocFixtureType> = [
  WARM_EDITORIAL_LEGACY_FIXTURE,
  GRID_DECISION_PURE_SPACE_FIXTURE,
];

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
