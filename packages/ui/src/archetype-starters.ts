/**
 * Layout archetype `data-part` contracts, Pure-Space HTML5 starter skeletons,
 * and compact minimal JSON chart examples for `pressbed-ui`.
 */
import type * as C from "./contract.ts";

interface DataPartContract {
  readonly part: string;
  readonly element: string;
  readonly role: string;
  readonly required: boolean;
}

/** Styled `data-part` selectors extracted from `packages/ui/assets/layouts/*.css`. */
export const ARCHETYPE_DATA_PARTS: Readonly<
  Record<C.ArchetypeId, ReadonlyArray<DataPartContract>>
> = {
  article: [
    { part: "cover", element: "header", role: "Title, folio, lead, and byline", required: true },
    { part: "folio", element: "p", role: "Document label row above the title", required: false },
    { part: "lead", element: "p", role: "Opening summary paragraph below h1", required: true },
    { part: "byline", element: "p", role: "Author and date metadata row", required: false },
    { part: "body", element: "section", role: "Primary reading column container", required: true },
    { part: "sources", element: "section", role: "Numbered reference list", required: false },
  ],
  decision: [
    { part: "cover", element: "header", role: "Two-column title and control grid", required: true },
    { part: "lead", element: "p", role: "Recommendation lead statement", required: true },
    { part: "eyeline", element: "h2", role: "Uppercase label above controls", required: false },
    { part: "control", element: "dl", role: "Decision metadata term/value rows", required: true },
    { part: "metrics", element: "dl", role: "Three-column tabular metrics strip", required: false },
    { part: "index", element: "nav", role: "Horizontal section jump links", required: false },
    {
      part: "section-head",
      element: "header",
      role: "Heading and summary above a section",
      required: false,
    },
    {
      part: "columns",
      element: "section",
      role: "Two-column comparison prose grid",
      required: false,
    },
    { part: "reasons", element: "div", role: "Two-column rationale grid", required: false },
    { part: "body", element: "section", role: "Main decision body container", required: true },
    { part: "sources", element: "section", role: "Numbered reference list", required: false },
  ],
  spec: [
    { part: "cover", element: "header", role: "Spec title, folio, lead, controls", required: true },
    { part: "folio", element: "p", role: "Specification label above the title", required: false },
    { part: "lead", element: "p", role: "One-sentence scope summary", required: true },
    { part: "control", element: "dl", role: "Spec metadata and version controls", required: false },
    { part: "toc", element: "nav", role: "Sticky contents rail on wide screens", required: false },
    { part: "body", element: "section", role: "Specification body column", required: true },
    { part: "steps", element: "ol", role: "Leading-zero numbered procedure list", required: false },
    { part: "step", element: "li", role: "Individual spaced procedure step", required: false },
    { part: "dot-plot", element: "div", role: "Optional aligned dot-plot list", required: false },
    { part: "sources", element: "section", role: "Numbered reference list", required: false },
  ],
  comparison: [
    { part: "cover", element: "header", role: "Two-column title and lead header", required: true },
    { part: "folio", element: "p", role: "Full-width comparison label row", required: false },
    { part: "lead", element: "p", role: "Candidates and evaluation goal", required: true },
    {
      part: "candidates",
      element: "div",
      role: "Responsive candidate overview grid",
      required: false,
    },
    {
      part: "matrix",
      element: "table",
      role: "Full-width tabular comparison grid",
      required: false,
    },
    { part: "sources", element: "section", role: "Numbered reference list", required: false },
  ],
  portfolio: [
    { part: "cover", element: "header", role: "Title and optional plate spread", required: true },
    { part: "folio", element: "p", role: "Portfolio label above the title", required: false },
    { part: "edition", element: "p", role: "Issue or collection metadata line", required: false },
    { part: "lead", element: "p", role: "Short statement on the body of work", required: true },
    { part: "specimen", element: "p", role: "Lead visual plate or type specimen", required: false },
    {
      part: "annotation",
      element: "figcaption",
      role: "Caption and context for a specimen",
      required: false,
    },
    { part: "body", element: "section", role: "Selected work body container", required: false },
    { part: "gallery", element: "ul", role: "Two-column responsive work gallery", required: false },
    { part: "sources", element: "section", role: "Numbered reference list", required: false },
  ],
  report: [
    { part: "cover", element: "header", role: "Report title, folio, and headline", required: true },
    { part: "folio", element: "p", role: "Report label and date row", required: false },
    { part: "lead", element: "p", role: "Executive summary lead statement", required: true },
    { part: "finding", element: "p", role: "Prominent headline finding block", required: false },
    { part: "value", element: "span", role: "Display tabular figure in finding", required: false },
    { part: "metrics", element: "dl", role: "Auto-fit tabular KPI strip", required: false },
    { part: "index", element: "nav", role: "Horizontal report section links", required: false },
    { part: "digest", element: "nav", role: "Summary navigation band", required: false },
    {
      part: "evidence",
      element: "section",
      role: "Primary charts and evidence band",
      required: false,
    },
    { part: "body", element: "section", role: "Method and supporting narrative", required: false },
    { part: "dot-plot", element: "div", role: "Optional aligned dot-plot list", required: false },
    { part: "sources", element: "section", role: "Numbered reference list", required: false },
  ],
};

const VIZ_COMMENT =
  '<!-- Optional chart: render with `pressbed ui chart spec.json` or insert <figure data-slot="viz"><script type="application/json" data-viz-data>{"id":"summary","title":"Quarterly trend","data":[{"id":"q1","label":"Q1","x":"Q1","y":12},{"id":"q2","label":"Q2","x":"Q2","y":19}],"marks":[{"type":"bar"}]}</script></figure> and add interactive=viz to meta pressbed-ui. -->';

const referenceTable = (summary: string, heading: string): string => `<details>
<summary>${summary}</summary>
<table data-slot="table">
<thead><tr><th scope="col">${heading}</th><th scope="col" data-align="end">Baseline</th><th scope="col" data-align="end">Current</th><th scope="col" data-align="end">Delta</th></tr></thead>
<tbody>
<tr><td data-label="${heading}">Metric A</td><td data-label="Baseline" data-align="end">100.0</td><td data-label="Current" data-align="end">112.4</td><td data-label="Delta" data-align="end">+12.4%</td></tr>
<tr><td data-label="${heading}">Metric B</td><td data-label="Baseline" data-align="end">42.0</td><td data-label="Current" data-align="end">39.5</td><td data-label="Delta" data-align="end">-6.0%</td></tr>
</tbody>
</table>
</details>`;

const sourcesSection = `<section id="sources" data-part="sources">
<h2>Sources</h2>
<ol>
<li id="src-1"><a href="#top">Primary dataset or document (replace link)</a></li>
</ol>
</section>`;

/** Pure-Space HTML5 starter bodies using real `data-part` contracts from `layouts/*.css`. */
export const richStarterBodies: Readonly<Record<C.ArchetypeId, (title: string) => string>> = {
  article: (title) => `<header id="top" data-part="cover">
<p data-part="folio">Article</p>
<h1>${title}</h1>
<p data-part="lead">Opening sentence summarizing the thesis and why it matters now.</p>
<p data-part="byline"><span>Author Name</span><span>Updated 2026</span></p>
</header>
<nav aria-label="Sections">
<a href="#figures">Key figures</a>
<a href="#analysis">Analysis</a>
<a href="#data">Reference data</a>
<a href="#sources">Sources</a>
</nav>
<section data-part="body">
<section id="figures">
<h2>Key figures</h2>
<dl>
<div><dt>Primary metric</dt><dd>112.4</dd></div>
<div><dt>Baseline</dt><dd>100.0</dd></div>
<div><dt>Change</dt><dd>+12.4%</dd></div>
</dl>
</section>
<section id="analysis">
<h2>Analysis</h2>
<p>Replace this paragraph with your main argument and supporting observations.</p>
${VIZ_COMMENT}
</section>
<section id="data">
<h2>Reference data</h2>
${referenceTable("View reference table", "Item")}
</section>
</section>
${sourcesSection}`,

  decision: (title) => `<header id="top" data-part="cover">
<div>
<h1>${title}</h1>
<p data-part="lead"><strong>Recommendation</strong>State the decision and its main reason.</p>
</div>
<div>
<h2 data-part="eyeline">Decision control</h2>
<dl data-part="control">
<div><dt>Status</dt><dd>Draft</dd></div>
<div><dt>Owner</dt><dd>Author</dd></div>
<div><dt>Target date</dt><dd>TBD</dd></div>
</dl>
</div>
</header>
<dl data-part="metrics">
<div><dt>Estimated impact</dt><dd>+12.4%</dd></div>
<div><dt>Time to ship</dt><dd>2 wks</dd></div>
<div><dt>Confidence</dt><dd>High</dd></div>
</dl>
<nav data-part="index" aria-label="Sections">
<a href="#context">Context</a>
<a href="#rationale">Rationale</a>
<a href="#data">Reference data</a>
<a href="#sources">Sources</a>
</nav>
<section id="context" data-part="body">
<header data-part="section-head">
<h2>Context and tradeoffs</h2>
<p>Summarize the problem statement, constraints, and alternatives considered.</p>
</header>
<section data-part="columns">
<div><h3>Context</h3><p>Explain the problem, current baseline, and hard constraints.</p></div>
<div><h3>Tradeoffs</h3><p>Compare the alternatives and state why the chosen option wins.</p></div>
</section>
</section>
<section id="rationale">
<header data-part="section-head">
<h2>Supporting reasons</h2>
<p>List the decisive evidence and open risks that must stay visible.</p>
</header>
<div data-part="reasons">
<div><h3>Why now</h3><p>Capture the cost of waiting and the concrete trigger for action.</p></div>
<div><h3>Key risks</h3><p>Note the main failure modes and how each will be measured.</p></div>
</div>
${VIZ_COMMENT}
</section>
<section id="data">
<header data-part="section-head">
<h2>Reference data</h2>
<p>Keep exact figures in a collapsible table with end-aligned numbers.</p>
</header>
${referenceTable("View reference table", "Measure")}
</section>
${sourcesSection}`,

  spec: (title) => `<header id="top" data-part="cover">
<p data-part="folio">Spec</p>
<h1>${title}</h1>
<p data-part="lead">One sentence on what this specification defines and guarantees.</p>
<dl data-part="control">
<div><dt>Status</dt><dd>Draft</dd></div>
<div><dt>Version</dt><dd>1.0</dd></div>
<div><dt>Owner</dt><dd>Author</dd></div>
</dl>
</header>
<nav data-part="toc" aria-label="Contents">
<ol>
<li><a href="#scope">01 Scope</a></li>
<li><a href="#requirements">02 Requirements</a></li>
<li><a href="#metrics">03 Key targets</a></li>
<li><a href="#reference">04 Reference data</a></li>
<li><a href="#sources">05 Sources</a></li>
</ol>
</nav>
<section data-part="body">
<section id="scope">
<h2>Scope</h2>
<p>State what this specification covers and what remains explicitly out of scope.</p>
</section>
<section id="requirements">
<h2>Requirements</h2>
<ol data-part="steps">
<li data-part="step"><h3>First requirement</h3><p>Describe the invariant, input contract, and observable outcome.</p></li>
<li data-part="step"><h3>Second requirement</h3><p>Describe the failure mode and exact expected behavior.</p></li>
</ol>
</section>
<section id="metrics">
<h2>Key targets</h2>
<dl>
<div><dt>Latency budget</dt><dd>100 ms</dd></div>
<div><dt>Availability</dt><dd>99.9%</dd></div>
<div><dt>Error rate</dt><dd>&lt;0.1%</dd></div>
</dl>
${VIZ_COMMENT}
</section>
<section id="reference">
<h2>Reference data</h2>
${referenceTable("View specification table", "Parameter")}
</section>
</section>
${sourcesSection}`,

  comparison: (title) => `<header id="top" data-part="cover">
<p data-part="folio">Comparison</p>
<h1>${title}</h1>
<p data-part="lead">State the candidates under review and the decision this matrix supports.</p>
</header>
<nav aria-label="Sections">
<a href="#candidates">Candidates</a>
<a href="#matrix">Matrix</a>
<a href="#metrics">Metrics</a>
<a href="#data">Reference data</a>
<a href="#sources">Sources</a>
</nav>
<section id="candidates">
<h2>Candidates</h2>
<div data-part="candidates">
<article><h3>Candidate A</h3><p>One sentence summarizing strengths and primary tradeoff.</p></article>
<article><h3>Candidate B</h3><p>One sentence summarizing strengths and primary tradeoff.</p></article>
</div>
</section>
<section id="matrix">
<h2>Criteria matrix</h2>
<table data-part="matrix">
<thead><tr><th scope="col">Criterion</th><th scope="col" data-align="end">Candidate A</th><th scope="col" data-align="end">Candidate B</th></tr></thead>
<tbody>
<tr><th scope="row">Unit cost</th><td data-align="end">$1.20</td><td data-align="end">$1.45</td></tr>
<tr><th scope="row">Median latency</th><td data-align="end">42 ms</td><td data-align="end">28 ms</td></tr>
</tbody>
</table>
</section>
<section id="metrics">
<h2>Summary figures</h2>
<dl>
<div><dt>Criteria scored</dt><dd>2</dd></div>
<div><dt>Candidates</dt><dd>2</dd></div>
<div><dt>Recommended</dt><dd>TBD</dd></div>
</dl>
${VIZ_COMMENT}
</section>
<section id="data">
<h2>Reference data</h2>
${referenceTable("View benchmark table", "Benchmark")}
</section>
${sourcesSection}`,

  portfolio: (title) => `<header id="top" data-part="cover">
<p data-part="folio">Portfolio</p>
<p data-part="edition">Selected works · 2026</p>
<h1>${title}</h1>
<p data-part="lead">One sentence on the body of work and the point of view behind it.</p>
<figure>
<p data-part="specimen">Lead specimen</p>
<figcaption data-part="annotation"><strong>Plate 01</strong> Name the lead specimen, medium, and date.</figcaption>
</figure>
</header>
<nav aria-label="Sections">
<a href="#work">Selected work</a>
<a href="#metrics">Highlights</a>
<a href="#data">Index table</a>
<a href="#sources">Sources</a>
</nav>
<section id="work" data-part="body">
<h2>Selected work</h2>
<ul data-part="gallery">
<li><h3>Project one</h3><p>One line on the brief, constraint, and outcome.</p></li>
<li><h3>Project two</h3><p>One line on the brief, constraint, and outcome.</p></li>
</ul>
</section>
<section id="metrics">
<h2>Highlights</h2>
<dl>
<div><dt>Works shown</dt><dd>2</dd></div>
<div><dt>Time span</dt><dd>2024–2026</dd></div>
<div><dt>Primary medium</dt><dd>Digital</dd></div>
</dl>
${VIZ_COMMENT}
</section>
<section id="data">
<h2>Project index</h2>
${referenceTable("View project table", "Project")}
</section>
${sourcesSection}`,

  report: (title) => `<header id="top" data-part="cover">
<p data-part="folio"><span>Report</span><span>2026</span></p>
<h1>${title}</h1>
<p data-part="finding"><span data-part="value">+12.4%</span>State the headline finding in one direct sentence.</p>
<p data-part="lead">Summarize the scope, timeframe, and key takeaway for readers.</p>
</header>
<dl data-part="metrics">
<div><dt>Primary metric</dt><dd>112.4</dd></div>
<div><dt>Prior period</dt><dd>100.0</dd></div>
<div><dt>Sample size</dt><dd>1,240</dd></div>
</dl>
<nav data-part="index" aria-label="Sections">
<a href="#evidence">Evidence</a>
<a href="#method">Method</a>
<a href="#data">Reference data</a>
<a href="#sources">Sources</a>
</nav>
<section id="evidence" data-part="evidence">
<h2>Evidence</h2>
<p>Present the key observations and attach charts that verify the headline finding.</p>
${VIZ_COMMENT}
</section>
<section id="method" data-part="body">
<h2>Method</h2>
<p>Describe how observations were collected, normalized, and checked for bias.</p>
</section>
<section id="data">
<h2>Reference data</h2>
${referenceTable("View full data table", "Series")}
</section>
${sourcesSection}`,
};

/** Required keys for `PlotSpecSchema`, `PlotDatumSchema`, and `PlotMarkSchema`. */
export const CHART_REQUIRED_FIELDS = {
  spec: ["id", "title", "data", "marks"],
  datum: ["id", "label", "y"],
  mark: ["type"],
} as const;

/** Compact single-line valid JSON chart specs for core mark families. */
export const CHART_EXAMPLES = {
  bar: '{"id":"bar","title":"Share by region","data":[{"id":"a","label":"North","x":"North","y":42},{"id":"b","label":"South","x":"South","y":28}],"marks":[{"type":"bar"}]}',
  line: '{"id":"line","title":"Monthly trend","data":[{"id":"m1","label":"Jan","x":"Jan","y":12},{"id":"m2","label":"Feb","x":"Feb","y":19},{"id":"m3","label":"Mar","x":"Mar","y":24}],"marks":[{"type":"line"}]}',
  dumbbellX:
    '{"id":"dumbbell","title":"Delivery time","unit":"days","data":[{"id":"a","label":"Local","y2":4,"y":2},{"id":"b","label":"Regional","y2":6,"y":5}],"marks":[{"type":"dumbbellX","startLabel":"Before","endLabel":"After"}]}',
  waterfall:
    '{"id":"waterfall","title":"EBITDA bridge","data":[{"id":"s","label":"Start","y":40,"role":"start"},{"id":"d","label":"Volume","y":12,"role":"delta"},{"id":"c","label":"Cost","y":-4,"role":"delta"},{"id":"t","label":"End","y":48,"role":"total"}],"marks":[{"type":"waterfall"}]}',
  candlestick:
    '{"id":"candles","title":"Daily price","xScale":"tradingTime","data":[{"id":"d1","label":"Day 1","x":"2026-01-02","open":100,"high":104,"low":99,"close":103,"y":103},{"id":"d2","label":"Day 2","x":"2026-01-05","open":103,"high":105,"low":100,"close":101,"y":101},{"id":"d3","label":"Day 3","x":"2026-01-06","open":101,"high":106,"low":100,"close":105,"y":105}],"marks":[{"type":"candlestick"}]}',
  scatter:
    '{"id":"scatter","title":"Latency vs cost","data":[{"id":"a","label":"A","x":12,"y":40},{"id":"b","label":"B","x":24,"y":28},{"id":"c","label":"C","x":36,"y":18}],"marks":[{"type":"scatter"}]}',
  heatmap:
    '{"id":"heatmap","title":"Monthly returns","data":[{"id":"j1","label":"Q1 Jan","x":"Q1","row":"Jan","y":2.1},{"id":"j2","label":"Q2 Jan","x":"Q2","row":"Jan","y":-1.4},{"id":"f1","label":"Q1 Feb","x":"Q1","row":"Feb","y":0.8},{"id":"f2","label":"Q2 Feb","x":"Q2","row":"Feb","y":3.2}],"marks":[{"type":"heatmap"}]}',
} as const;
