/** The starter page that `pressbed ui init` writes. Same text as the Python `tailplan_ui` starter. */
export const starterHtml = (attrs: string, title: string): string => `<!doctype html>
<html lang="en"${attrs}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="pressbed-ui" content="1">
<title>${title}</title>
<style>
main { max-width: 72rem; margin: 0 auto; padding: var(--gutter); display: grid; gap: calc(var(--space) * 2); }
</style>
</head>
<body>
<main>
<header data-slot="doc-header">
<p data-slot="doc-eyebrow">Plan</p>
<h1 data-slot="doc-title">${title}</h1>
<p data-slot="doc-subtitle">One sentence on the problem and the proposed change.</p>
<ul data-slot="doc-meta"><li>Owner: you</li><li>Status: draft</li></ul>
</header>
<section data-slot="verdict" data-variant="success">
<span data-slot="verdict-label">Recommendation</span>
<h2 data-slot="verdict-title">Ship option A in two waves</h2>
<p data-slot="verdict-body">State the decision and the main reason.</p>
</section>
<div data-slot="stat-strip">
<div data-slot="stat"><span data-slot="stat-label">Pages</span><span data-slot="stat-value">12</span><span data-slot="stat-delta" data-trend="up" data-variant="success">+3</span></div>
<div data-slot="stat"><span data-slot="stat-label">Risk</span><span data-slot="stat-value">Low</span></div>
</div>
<ul data-slot="option-grid">
<li data-slot="option" data-recommended><span data-slot="option-tag">Pick</span><h3 data-slot="option-title">Option A</h3><p data-slot="option-body">Small change, fast rollout.</p></li>
<li data-slot="option"><h3 data-slot="option-title">Option B</h3><p data-slot="option-body">Larger change, more control.</p></li>
</ul>
<ol data-slot="wave-flow">
<li data-slot="wave" data-state="active"><span data-slot="wave-label">Wave 1</span><strong data-slot="wave-title">Foundation</strong><p data-slot="wave-body">Tokens and tests.</p></li>
<li data-slot="wave"><span data-slot="wave-label">Wave 2</span><strong data-slot="wave-title">Rollout</strong><p data-slot="wave-body">Ship to every page.</p></li>
</ol>
<aside data-slot="callout" data-variant="info"><strong data-slot="callout-title">Next step</strong><p>Run tailplan ui verify on this file, then publish it.</p></aside>
<ol data-slot="decisions">
<li data-slot="decision" data-state="accepted"><span data-slot="decision-title">Use Pressbed UI</span><span data-slot="decision-meta">Today</span><p data-slot="decision-reason">Solved contrast in light and dark mode.</p></li>
</ol>
<ol data-slot="sources">
<li data-slot="source" id="src-1"><a data-slot="source-title" href="https://example.com">Source title</a><span data-slot="source-meta">Publisher, 2026</span></li>
</ol>
</main>
</body>
</html>
`;
