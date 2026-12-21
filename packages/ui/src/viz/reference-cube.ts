/**
 * Reference Cube fixture: Index / Report Canvas2D 3D proposal cube.
 *
 * Self-contained HTML matching the `bitcoin-pq-proposals` behavioral benchmark contract:
 * stable proposal IDs, live pack color probing, Explore-mode scroll preservation, keyboard
 * bindings, reduced-motion handling, an inline SVG poster, and an accessible rankings table.
 */
import { createHash } from "node:crypto";
import { htmlEscape } from "../py.ts";

type PqCategory = "Hash-Based" | "Lattice" | "Hybrid" | "Stateful";

interface PqProposal {
  readonly id: string;
  readonly short: string;
  readonly name: string;
  readonly category: PqCategory;
  readonly signatureBytes: number;
  readonly verifyMs: number;
  readonly maturity: number;
  readonly quantumSecurity: number;
  readonly efficiency: number;
  readonly note: string;
}

interface WeightSet {
  readonly maturity: number;
  readonly quantumSecurity: number;
  readonly efficiency: number;
}

interface CubeOptions {
  readonly title?: string;
}

const DEFAULT_WEIGHTS: WeightSet = { maturity: 35, quantumSecurity: 40, efficiency: 25 };

const PRESETS: ReadonlyArray<{
  readonly id: string;
  readonly label: string;
  readonly w: WeightSet;
}> = [
  { id: "balanced", label: "Balanced 35/40/25", w: DEFAULT_WEIGHTS },
  {
    id: "equal",
    label: "Equal 34/33/33",
    w: { maturity: 34, quantumSecurity: 33, efficiency: 33 },
  },
  {
    id: "maturity",
    label: "Maturity-first 55/20/25",
    w: { maturity: 55, quantumSecurity: 20, efficiency: 25 },
  },
  {
    id: "security",
    label: "Security-first 25/55/20",
    w: { maturity: 25, quantumSecurity: 55, efficiency: 20 },
  },
];

const CATEGORIES: ReadonlyArray<"All" | PqCategory> = [
  "All",
  "Hash-Based",
  "Lattice",
  "Hybrid",
  "Stateful",
];

const PROPOSALS: ReadonlyArray<PqProposal> = [
  {
    id: "slh-dsa",
    short: "SLH-DSA",
    name: "SLH-DSA (FIPS 205)",
    category: "Hash-Based",
    signatureBytes: 7856,
    verifyMs: 1.15,
    maturity: 8.6,
    quantumSecurity: 10,
    efficiency: 3.2,
    note: "Standardized stateless hash-based signatures with conservative security assumptions and large signatures.",
  },
  {
    id: "ml-dsa",
    short: "ML-DSA",
    name: "ML-DSA (FIPS 204)",
    category: "Lattice",
    signatureBytes: 2420,
    verifyMs: 0.42,
    maturity: 8.9,
    quantumSecurity: 9.2,
    efficiency: 6.8,
    note: "Standardized lattice signatures with balanced sizes, fast verification, and broad implementation support.",
  },
  {
    id: "fn-dsa",
    short: "FN-DSA / Falcon",
    name: "FN-DSA (FIPS 206 / Falcon)",
    category: "Lattice",
    signatureBytes: 666,
    verifyMs: 0.18,
    maturity: 6.9,
    quantumSecurity: 9,
    efficiency: 8.2,
    note: "Compact lattice signatures with the smallest keys among standardized PQC schemes; floating-point signer complexity.",
  },
  {
    id: "sphincs-plus",
    short: "SPHINCS+",
    name: "SPHINCS+ Stateless Hash",
    category: "Hash-Based",
    signatureBytes: 7856,
    verifyMs: 1.48,
    maturity: 8.8,
    quantumSecurity: 10,
    efficiency: 2.8,
    note: "Stateless hash-based baseline with minimal cryptographic assumptions and higher verification cost.",
  },
  {
    id: "xmss",
    short: "XMSS",
    name: "XMSS (RFC 8391)",
    category: "Stateful",
    signatureBytes: 2500,
    verifyMs: 0.75,
    maturity: 7.4,
    quantumSecurity: 10,
    efficiency: 5.9,
    note: "Mature stateful hash-based signatures; state management adds wallet and backup complexity.",
  },
  {
    id: "lattice-compact",
    short: "Lattice-Compact",
    name: "Lattice-Compact (Dilithium variant)",
    category: "Lattice",
    signatureBytes: 1280,
    verifyMs: 0.35,
    maturity: 7.8,
    quantumSecurity: 8.6,
    efficiency: 7.9,
    note: "Reduced-size lattice parameter set trading a small margin of security for Bitcoin script weight.",
  },
  {
    id: "bip-360-p2mr",
    short: "BIP 360 P2MR",
    name: "BIP 360 Pay-to-Merkle-Root",
    category: "Hybrid",
    signatureBytes: 1216,
    verifyMs: 0.5,
    maturity: 7.2,
    quantumSecurity: 8,
    efficiency: 7.1,
    note: "Output container hiding keys at rest and hosting PQ script leaves; combines with a signature scheme.",
  },
  {
    id: "shrinqs",
    short: "SHRINCS",
    name: "SHRINCS Hybrid Signature",
    category: "Hybrid",
    signatureBytes: 3792,
    verifyMs: 0.95,
    maturity: 6.5,
    quantumSecurity: 8.8,
    efficiency: 4.6,
    note: "Hybrid stateful/stateless construction pairing a fast path with a stateless fallback leaf.",
  },
  {
    id: "p-521-hybrid",
    short: "P-521 Hybrid",
    name: "P-521 Hybrid (ECDSA + PQ)",
    category: "Hybrid",
    signatureBytes: 256,
    verifyMs: 0.08,
    maturity: 5.8,
    quantumSecurity: 6.5,
    efficiency: 9.1,
    note: "Transitional hybrid keeping a classic curve signature beside a PQ signature for defence in depth.",
  },
  {
    id: "hash-compact",
    short: "Hash-Based Compact",
    name: "Hash-Based Compact (stateless)",
    category: "Hash-Based",
    signatureBytes: 4096,
    verifyMs: 1.05,
    maturity: 6.1,
    quantumSecurity: 9.4,
    efficiency: 4.2,
    note: "Intermediate stateless hash-based parameter set aimed at smaller witnesses without lattice assumptions.",
  },
];

const CATEGORY_COLOR: Readonly<Record<PqCategory, string>> = {
  "Hash-Based": "var(--viz-1)",
  Lattice: "var(--viz-2)",
  Hybrid: "var(--viz-3)",
  Stateful: "var(--viz-4)",
};

const weightedScore = (proposal: PqProposal, w: WeightSet): number =>
  Math.round(
    ((proposal.maturity * w.maturity +
      proposal.quantumSecurity * w.quantumSecurity +
      proposal.efficiency * w.efficiency) /
      100) *
      100,
  ) / 100;

const sortedProposals = (w: WeightSet): ReadonlyArray<PqProposal> =>
  PROPOSALS.map((proposal, index) => ({ proposal, index }))
    .sort(
      (a, b) => weightedScore(b.proposal, w) - weightedScore(a.proposal, w) || a.index - b.index,
    )
    .map((entry) => entry.proposal);

const formatNumber = (value: number, digits = 1): string =>
  value.toFixed(digits).replace(/\.0+$/u, "");

const renderPosterSvg = (): string => {
  const width = 640;
  const height = 380;
  const left = 70;
  const top = 30;
  const plotWidth = 520;
  const plotHeight = 290;
  const sx = (maturity: number): number => left + (maturity / 10) * plotWidth;
  const sy = (quantum: number): number => top + plotHeight - (quantum / 10) * plotHeight;
  const grid: Array<string> = [];
  for (let tick = 0; tick <= 10; tick += 2) {
    const gx = sx(tick);
    const gy = sy(tick);
    grid.push(
      `<line data-viz-grid x1="${gx}" y1="${top}" x2="${gx}" y2="${top + plotHeight}" stroke="var(--viz-grid)"/>` +
        `<line data-viz-grid x1="${left}" y1="${gy}" x2="${left + plotWidth}" y2="${gy}" stroke="var(--viz-grid)"/>` +
        `<text data-viz-tick x="${gx}" y="${top + plotHeight + 20}" text-anchor="middle" font-size="12" fill="var(--viz-label)">${tick}</text>` +
        `<text data-viz-tick x="${left - 12}" y="${gy + 4}" text-anchor="end" font-size="12" fill="var(--viz-label)">${tick}</text>`,
    );
  }
  const marks = PROPOSALS.map((proposal) => {
    const cx = sx(proposal.maturity);
    const cy = sy(proposal.quantumSecurity);
    const radius = 4 + proposal.efficiency / 5;
    const color = CATEGORY_COLOR[proposal.category];
    return (
      `<g data-viz-id="${htmlEscape(proposal.id)}">` +
      `<circle cx="${formatNumber(cx)}" cy="${formatNumber(cy)}" r="${formatNumber(radius)}" fill="${color}" stroke="var(--background)" stroke-width="1.5"/>` +
      `<text x="${formatNumber(cx + radius + 4)}" y="${formatNumber(cy + 3)}" font-size="12" fill="currentColor">${htmlEscape(proposal.short)}</text>` +
      `</g>`
    );
  }).join("");
  return (
    `<svg aria-details="rankings" data-viz-poster class="viz-poster" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="poster-title poster-desc">` +
    `<title id="poster-title">Static scatter poster: post-quantum Bitcoin proposals by maturity and quantum security</title>` +
    `<desc id="poster-desc">Ten proposals plotted by maturity and quantum security. Marker size follows efficiency and color follows category. The canvas score cube replaces this poster once the runtime paints its first frame.</desc>` +
    `<rect width="${width}" height="${height}" fill="var(--background)"/>` +
    `<text x="${left}" y="20" font-size="12" font-weight="600" fill="currentColor">Maturity × quantum security · size = efficiency</text>` +
    grid.join("") +
    `<line x1="${left}" y1="${top + plotHeight}" x2="${left + plotWidth}" y2="${top + plotHeight}" data-viz-axis stroke="var(--viz-axis)" stroke-width="1.2"/>` +
    `<line x1="${left}" y1="${top}" x2="${left}" y2="${top + plotHeight}" data-viz-axis stroke="var(--viz-axis)" stroke-width="1.2"/>` +
    `<text x="${left + plotWidth / 2}" y="${height - 18}" text-anchor="middle" font-size="12" fill="currentColor">Maturity (0–10)</text>` +
    `<text x="18" y="${top + plotHeight / 2}" text-anchor="middle" font-size="12" fill="currentColor" transform="rotate(-90 18 ${top + plotHeight / 2})">Quantum security (0–10)</text>` +
    marks +
    `</svg>`
  );
};

const renderTableRows = (): string =>
  sortedProposals(DEFAULT_WEIGHTS)
    .map((proposal, index) => {
      const score = weightedScore(proposal, DEFAULT_WEIGHTS);
      return (
        `<tr id="row-${htmlEscape(proposal.id)}" data-viz-id="${htmlEscape(proposal.id)}" data-category="${htmlEscape(proposal.category)}">` +
        `<td class="rk">${index + 1}</td>` +
        `<th scope="row"><button type="button" class="row-btn" data-select="${htmlEscape(proposal.id)}">${htmlEscape(proposal.short)}</button><span class="cat">${htmlEscape(proposal.category)}</span></th>` +
        `<td class="num">${proposal.signatureBytes.toLocaleString("en-US")}</td>` +
        `<td class="num">${formatNumber(proposal.verifyMs, 2)}</td>` +
        `<td class="num">${formatNumber(proposal.maturity)}</td>` +
        `<td class="num">${formatNumber(proposal.quantumSecurity)}</td>` +
        `<td class="num">${formatNumber(proposal.efficiency)}</td>` +
        `<td class="num wt">${score.toFixed(2)}</td>` +
        `</tr>`
      );
    })
    .join("");

const renderInspectorFallback = (): string => {
  const proposal = sortedProposals(DEFAULT_WEIGHTS)[0];
  if (proposal === undefined) return `<p>No proposals.</p>`;
  return (
    `<p class="insp-kicker">Selected proposal</p>` +
    `<h3>${htmlEscape(proposal.name)}</h3>` +
    `<p class="insp-cat">${htmlEscape(proposal.category)}</p>` +
    `<p>${htmlEscape(proposal.note)}</p>` +
    `<dl class="insp-stats"><dt>Signature</dt><dd>${proposal.signatureBytes.toLocaleString("en-US")} B</dd>` +
    `<dt>Verify</dt><dd>${formatNumber(proposal.verifyMs, 2)} ms</dd>` +
    `<dt>Maturity</dt><dd>${formatNumber(proposal.maturity)} / 10</dd>` +
    `<dt>Quantum security</dt><dd>${formatNumber(proposal.quantumSecurity)} / 10</dd></dl>`
  );
};

const renderFilterButtons = (): string =>
  CATEGORIES.map(
    (category) =>
      `<button type="button" class="seg" data-filter="${htmlEscape(category)}" aria-pressed="${category === "All" ? "true" : "false"}">${htmlEscape(category)}</button>`,
  ).join("");

const renderPresetButtons = (): string =>
  PRESETS.map(
    (preset) =>
      `<button type="button" class="seg" data-preset="${htmlEscape(preset.id)}" aria-pressed="${preset.id === "balanced" ? "true" : "false"}">${htmlEscape(preset.label)}</button>`,
  ).join("");

const renderWeightSliders = (): string => {
  const rows: ReadonlyArray<readonly [string, string, number]> = [
    ["maturity", "Maturity", DEFAULT_WEIGHTS.maturity],
    ["quantumSecurity", "Quantum security", DEFAULT_WEIGHTS.quantumSecurity],
    ["efficiency", "Efficiency", DEFAULT_WEIGHTS.efficiency],
  ];
  return rows
    .map(
      ([key, label, value]) =>
        `<div class="w-row"><label for="w-${key}">${htmlEscape(label)}</label>` +
        `<input id="w-${key}" data-weight="${key}" type="range" min="0" max="100" step="1" value="${value}"/>` +
        `<output for="w-${key}" data-weight-out="${key}">${value}%</output></div>`,
    )
    .join("");
};

const CSS = `
:root{color-scheme:light dark;--background:#F1F2F0;--foreground:#121212;--muted-foreground:#535552;--primary:#D9480F;--border:#B9B6AC;--surface:#E7E8E5;--chart-1:#2B6CB0;--chart-2:#B7791F;--chart-3:#805AD5;--chart-4:#2F855A;--chart-5:#C53030;--chart-6:#0E7490;--chart-7:#9D4E9A;--chart-8:#4A5568;--viz-1:var(--chart-1);--viz-2:var(--chart-2);--viz-3:var(--chart-3);--viz-4:var(--chart-4);--viz-5:var(--chart-5);--viz-6:var(--chart-6);--viz-7:var(--chart-7);--viz-8:var(--chart-8);--sans:"Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media screen and (prefers-color-scheme:dark){:root{--background:#121212;--foreground:#F1F2F0;--muted-foreground:#BDBEBA;--primary:#FF8A5B;--border:#3D3D3D;--surface:#1C1C1C;--chart-1:#6FB1FF;--chart-2:#F2B544;--chart-3:#C79BFF;--chart-4:#4FD6B0;--chart-5:#FF7A7A;--chart-6:#4CC9E8;--chart-7:#E5A1E0;--chart-8:#A0AEC0}}
:root[data-theme="light"]{color-scheme:light;--background:#F1F2F0;--foreground:#121212;--muted-foreground:#535552;--primary:#D9480F;--border:#B9B6AC;--surface:#E7E8E5;--chart-1:#2B6CB0;--chart-2:#B7791F;--chart-3:#805AD5;--chart-4:#2F855A;--chart-5:#C53030;--chart-6:#0E7490;--chart-7:#9D4E9A;--chart-8:#4A5568}
:root[data-theme="dark"]{color-scheme:dark;--background:#121212;--foreground:#F1F2F0;--muted-foreground:#BDBEBA;--primary:#FF8A5B;--border:#3D3D3D;--surface:#1C1C1C;--chart-1:#6FB1FF;--chart-2:#F2B544;--chart-3:#C79BFF;--chart-4:#4FD6B0;--chart-5:#FF7A7A;--chart-6:#4CC9E8;--chart-7:#E5A1E0;--chart-8:#A0AEC0}
*{box-sizing:border-box}
html,body{margin:0;padding:0;max-width:100%;background:var(--background);color:var(--foreground)}
body{font-family:var(--sans);line-height:1.45;padding-bottom:calc(64px + env(safe-area-inset-bottom,0px))}
button,input{font:inherit;color:inherit}
button{min-height:44px;cursor:pointer}
.wrap{max-width:940px;margin:0 auto;padding:1.25rem 1rem 0}
header .top{display:flex;flex-wrap:wrap;gap:.75rem 1rem;align-items:baseline;justify-content:space-between}
.kicker{font:500 .74rem/1.4 var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--muted-foreground);margin:0}
h1{font-size:clamp(1.7rem,5vw,2.5rem);font-weight:300;letter-spacing:-.04em;line-height:1.05;margin:.35rem 0 .5rem}
h2{font-size:1.05rem;font-weight:600;letter-spacing:-.01em;margin:1.75rem 0 .65rem}
.dek{max-width:62ch;margin:0 0 1rem;color:var(--muted-foreground)}
.theme-sw{display:flex;gap:.35rem}
.theme-sw button{border:1px solid var(--border);background:transparent;border-radius:999px;padding:0 .85rem;font:500 .78rem/1 var(--mono)}
.theme-sw button[aria-pressed="true"]{background:var(--foreground);color:var(--background);border-color:var(--foreground)}
figure[data-slot="viz"]{margin:0;position:relative}
figcaption{font:500 .78rem/1.4 var(--mono);letter-spacing:.04em;text-transform:uppercase;color:var(--muted-foreground);margin-bottom:.5rem}
.stage{position:relative;border:1px solid var(--border);background:var(--background);touch-action:pan-y;border-radius:2px;overflow:hidden}
.stage[data-exploring="true"]{touch-action:none;cursor:grabbing;box-shadow:0 0 0 2px var(--primary)}
#pq-canvas{display:block;width:100%;height:clamp(340px,min(86vw,62vh),540px);height:clamp(340px,min(86svw,62svh),540px);cursor:grab;user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent}
#pq-canvas:focus-visible{outline:2px solid var(--primary);outline-offset:-2px}
.viz-poster{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.viz-poster[hidden]{display:none}
.hint{position:absolute;left:.65rem;bottom:.5rem;margin:0;font:400 .72rem/1.35 var(--mono);color:var(--muted-foreground);pointer-events:none}
.cube-bar{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem;margin-top:.55rem}
.sbtn{border:1px solid var(--border);background:transparent;border-radius:2px;padding:0 .85rem;font:500 .78rem/1 var(--mono)}
.sbtn[aria-pressed="true"]{background:var(--primary);border-color:var(--primary);color:var(--background)}
.sbtn.zb{min-width:44px;padding:0;font-size:1.1rem}
#explore-done{background:var(--foreground);color:var(--background);border-color:var(--foreground)}
#hud{margin-left:auto;font:400 .72rem/1.3 var(--mono);color:var(--muted-foreground)}
.controls{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr);gap:1rem 1.5rem;margin:.9rem 0}
.control-label{display:block;font:500 .74rem/1.4 var(--mono);letter-spacing:.05em;text-transform:uppercase;color:var(--muted-foreground);margin-bottom:.4rem}
.chips,.presets{display:flex;flex-wrap:wrap;gap:.35rem}
.seg{border:1px solid var(--border);background:transparent;border-radius:999px;padding:0 .8rem;font:500 .76rem/1 var(--mono)}
.seg[aria-pressed="true"]{background:var(--foreground);color:var(--background);border-color:var(--foreground)}
#weights{display:grid;gap:.45rem;margin-top:.6rem}
.w-row{display:grid;grid-template-columns:8.5rem minmax(0,1fr) 3rem;gap:.5rem;align-items:center;font:400 .78rem/1.3 var(--mono)}
.w-row input{width:100%;accent-color:var(--primary);min-height:44px}
.w-row output{text-align:right;color:var(--muted-foreground)}
#insp{border:1px solid var(--border);padding:.85rem .95rem;margin-top:1.1rem;background:var(--surface);border-radius:2px}
#insp h3{margin:.1rem 0 .35rem;font-size:1.1rem;font-weight:600;letter-spacing:-.01em}
#insp p{margin:.35rem 0;font-size:.9rem}
.insp-kicker{font:500 .72rem/1.3 var(--mono);text-transform:uppercase;letter-spacing:.05em;color:var(--muted-foreground)}
.insp-cat{font:500 .76rem/1.3 var(--mono);color:var(--primary)}
.insp-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:.25rem .9rem;margin:.65rem 0 0}
.insp-stats dt{font:500 .7rem/1.3 var(--mono);text-transform:uppercase;color:var(--muted-foreground)}
.insp-stats dd{margin:0 0 .35rem;font:500 .84rem/1.3 var(--mono)}
.table-wrap{overflow-x:auto}
#rankings{width:100%;min-width:640px;border-collapse:collapse;font-size:.84rem}
#rankings caption{text-align:left;font:500 .74rem/1.4 var(--mono);color:var(--muted-foreground);padding:.25rem 0 .55rem}
#rankings th,#rankings td{padding:.55rem .45rem;border-bottom:1px solid var(--border);text-align:left;vertical-align:middle}
#rankings thead th{font:500 .72rem/1.3 var(--mono);color:var(--muted-foreground);text-transform:uppercase;letter-spacing:.03em}
#rankings .num{text-align:right;font-family:var(--mono);white-space:nowrap}
#rankings .wt{font-weight:600}
#rankings tbody tr[aria-current="true"]{background:var(--surface)}
#rankings tbody tr[hidden]{display:none}
.row-btn{border:0;background:transparent;padding:0;text-align:left;font-weight:600;min-height:44px;text-decoration:underline;text-decoration-color:transparent;text-underline-offset:.18em}
.row-btn:hover,.row-btn:focus-visible{text-decoration-color:currentColor}
.cat{display:block;font:400 .7rem/1.3 var(--mono);color:var(--muted-foreground)}
.sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
@media screen and (max-width:700px){.controls{grid-template-columns:minmax(0,1fr)}.w-row{grid-template-columns:7.5rem minmax(0,1fr) 2.75rem}#hud{width:100%;margin-left:0}}
@media screen and (max-height:480px) and (orientation:landscape){#pq-canvas{height:clamp(240px,72vh,340px);height:clamp(240px,72svh,340px)}}
@media print{.viz-poster{position:static;height:auto}.cube-bar,.controls{display:none}body{padding-bottom:0}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}.stage{transition:none}}
`;

const RUNTIME_SCRIPT = String.raw`(function () {
'use strict';
var DATA = null;
try { DATA = JSON.parse(document.getElementById('pq-data').textContent); } catch (_err) { return; }
if (!DATA || typeof DATA !== 'object' || !Array.isArray(DATA.proposals) || !Array.isArray(DATA.presets)) return;
var P = DATA.proposals;
var PRESETS = DATA.presets;
var KEYS = ['maturity', 'quantumSecurity', 'efficiency'];
var KLABEL = { maturity: 'Maturity', quantumSecurity: 'Quantum security', efficiency: 'Efficiency' };
var DEFAULT_W = { maturity: 35, quantumSecurity: 40, efficiency: 25 };
var byId = {}, rankOf = {};
P.forEach(function (p, i) { p.i = i; byId[p.id] = p; });
var fig = document.getElementById('cube-figure');
var cv = document.getElementById('pq-canvas');
var ctx = cv.getContext('2d');
var poster = fig.querySelector('[data-viz-poster]');
var stage = fig.querySelector('[data-viz-stage]');
var insp = document.getElementById('insp');
var live = document.getElementById('pq-live');
var tbody = document.getElementById('rankings').querySelector('tbody');
var hud = document.getElementById('hud');
var orbitBtn = document.getElementById('orbit');
var doneBtn = document.getElementById('explore-done');
var reduceMq = window.matchMedia('(prefers-reduced-motion: reduce)');
var darkMq = window.matchMedia('(prefers-color-scheme: dark)');
var reduce = reduceMq.matches;
var st = { w: { maturity: 35, quantumSecurity: 40, efficiency: 25 }, filter: 'All', sel: 'ml-dsa', exploring: false };
var T = {};
var B4 = bayer(4), B8 = bayer(8);
var W = 600, H = 420, DPR = 1, DIST = 6.5;
var cam = { yaw: -0.72, pitch: 0.42, zoom: 1 };
var HOME = { yaw: -0.72, pitch: 0.42, zoom: 1 };
var drawn = [], off = document.createElement('canvas');
var raf = 0, onScreen = true, dragging = false, dragMoved = false;
var lastPtr = null, lastT = 0, firstFrame = false, userActivated = false;

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function bayer(size) {
  var m = [[0]];
  for (var s = 1; s < size; s *= 2) {
    var n = [];
    for (var y = 0; y < s * 2; y++) {
      n[y] = [];
      for (var x = 0; x < s * 2; x++) n[y][x] = m[y % s][x % s] * 4 + [0, 2, 3, 1][(y < s ? 0 : 2) + (x < s ? 0 : 1)];
    }
    m = n;
  }
  return m.map(function (row) { return row.map(function (v) { return (v + 0.5) / (size * size); }); });
}
function probeColor(name, fallback) {
  var host = document.createElement('span');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none';
  host.style.color = fallback ? 'var(' + name + ', var(' + fallback + '))' : 'var(' + name + ')';
  fig.appendChild(host);
  var color = getComputedStyle(host).color;
  host.remove();
  return color || '#000';
}
function parseColor(str) {
  var s = String(str || '').trim().toLowerCase();
  if (s.charAt(0) === '#') {
    var h = s.slice(1);
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h.slice(0, 6), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
  }
  var m = s.match(/^rgba?\(([^)]*)\)$/);
  if (m) {
    var parts = m[1].replace(/\//g, ' ').split(/[\s,]+/).filter(function (x) { return x.length > 0; });
    return [parseFloat(parts[0]) || 0, parseFloat(parts[1]) || 0, parseFloat(parts[2]) || 0, parts[3] === undefined ? 1 : parseFloat(parts[3])];
  }
  var srgb = s.match(/^color\(srgb ([^)]*)\)$/);
  if (srgb) {
    var sp = srgb[1].replace(/\//g, ' ').split(/\s+/).filter(function (x) { return x.length > 0; });
    return [parseFloat(sp[0]) * 255 || 0, parseFloat(sp[1]) * 255 || 0, parseFloat(sp[2]) * 255 || 0, sp[3] === undefined ? 1 : parseFloat(sp[3])];
  }
  return [0, 0, 0, 1];
}
function probeTheme() {
  var viz = [];
  for (var i = 1; i <= 8; i++) viz.push(parseColor(probeColor('--viz-' + i, '--chart-' + i)));
  T = {
    bg: probeColor('--background'),
    ink: probeColor('--foreground'),
    muted: probeColor('--muted-foreground'),
    primary: probeColor('--primary'),
    border: probeColor('--border'),
    viz: viz,
    vizStr: [],
    bgRgb: parseColor(probeColor('--background')),
    inkRgb: parseColor(probeColor('--foreground')),
    primaryRgb: parseColor(probeColor('--primary'))
  };
  for (var j = 1; j <= 8; j++) T.vizStr.push(probeColor('--viz-' + j, '--chart-' + j));
}
function categoryColor(p) {
  var map = { 'Hash-Based': 0, 'Lattice': 1, 'Hybrid': 2, 'Stateful': 3 };
  return T.vizStr[map[p.category] || 0];
}
function categoryRgb(p) {
  var map = { 'Hash-Based': 0, 'Lattice': 1, 'Hybrid': 2, 'Stateful': 3 };
  return T.viz[map[p.category] || 0];
}
function isDefaultWeights() { return st.w.maturity === 35 && st.w.quantumSecurity === 40 && st.w.efficiency === 25; }
function score(p) {
  if (isDefaultWeights() && typeof p.weighted === 'number') return p.weighted;
  return Math.round(p.maturity * st.w.maturity + p.quantumSecurity * st.w.quantumSecurity + p.efficiency * st.w.efficiency) / 100;
}
function vis(p) { return st.filter === 'All' || p.category === st.filter; }
function rerank() {
  var order = P.slice().sort(function (a, b) { return score(b) - score(a) || a.i - b.i; });
  order.forEach(function (p, i) { rankOf[p.id] = i + 1; });
  return order;
}
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function announce(text) { live.textContent = text; }

/* Table, inspector and controls */
function renderTable(order) {
  order.forEach(function (p) {
    var row = document.getElementById('row-' + p.id);
    if (!row) return;
    tbody.appendChild(row);
    row.hidden = !vis(p);
    row.setAttribute('aria-current', p.id === st.sel ? 'true' : 'false');
    var rk = row.querySelector('.rk');
    if (rk) rk.textContent = String(rankOf[p.id]);
    var wt = row.querySelector('.wt');
    if (wt) wt.textContent = score(p).toFixed(2);
  });
}
function renderInsp() {
  var p = byId[st.sel];
  if (!p) return;
  insp.setAttribute('data-viz-id', p.id);
  insp.innerHTML = '<p class="insp-kicker">Selected proposal</p>' +
    '<h3>' + esc(p.name) + '</h3>' +
    '<p class="insp-cat">' + esc(p.category) + ' · Rank #' + rankOf[p.id] + ' of ' + P.length + '</p>' +
    '<p>' + esc(p.note) + '</p>' +
    '<dl class="insp-stats">' +
    '<dt>Weighted score</dt><dd>' + score(p).toFixed(2) + '</dd>' +
    '<dt>Signature</dt><dd>' + p.signatureBytes.toLocaleString('en-US') + ' B</dd>' +
    '<dt>Verify time</dt><dd>' + p.verifyMs.toFixed(2) + ' ms</dd>' +
    '<dt>Maturity</dt><dd>' + p.maturity.toFixed(1) + ' / 10</dd>' +
    '<dt>Quantum security</dt><dd>' + p.quantumSecurity.toFixed(1) + ' / 10</dd>' +
    '<dt>Efficiency</dt><dd>' + p.efficiency.toFixed(1) + ' / 10</dd>' +
    '</dl>';
}
function syncWeights() {
  KEYS.forEach(function (k) {
    var input = document.getElementById('w-' + k);
    var out = document.querySelector('[data-weight-out="' + k + '"]');
    if (input) input.value = String(st.w[k]);
    if (out) out.textContent = st.w[k] + '%';
  });
  var presetButtons = document.querySelectorAll('[data-preset]');
  for (var i = 0; i < presetButtons.length; i++) {
    var pr = PRESETS[i];
    var match = pr && pr.maturity === st.w.maturity && pr.quantumSecurity === st.w.quantumSecurity && pr.efficiency === st.w.efficiency;
    presetButtons[i].setAttribute('aria-pressed', match ? 'true' : 'false');
  }
}
function setWeight(key, value) {
  var v = clamp(Math.round(value), 0, 100);
  var others = KEYS.filter(function (k) { return k !== key; });
  var rest = 100 - v;
  var sum = st.w[others[0]] + st.w[others[1]];
  var next = {};
  next[key] = v;
  if (sum === 0) {
    next[others[0]] = Math.floor(rest / 2);
    next[others[1]] = rest - next[others[0]];
  } else {
    next[others[0]] = Math.round(st.w[others[0]] * rest / sum);
    next[others[1]] = rest - next[others[0]];
  }
  st.w = next;
  syncWeights();
  refresh();
}
function syncRowSelection() {
  var rows = tbody.querySelectorAll('tr[data-viz-id]');
  for (var r = 0; r < rows.length; r++) {
    rows[r].setAttribute('aria-current', rows[r].getAttribute('data-viz-id') === st.sel ? 'true' : 'false');
  }
}
function activateInteractive() {
  userActivated = true;
}
function select(id, quiet) {
  if (!byId[id]) return;
  if (!quiet) activateInteractive();
  if (st.sel !== id) {
    st.sel = id;
    renderInsp();
  }
  syncRowSelection();
  if (!quiet) announce(byId[id].short + ' selected. Weighted score ' + score(byId[id]).toFixed(2) + ', rank ' + rankOf[id] + '.');
  markDrawn();
  draw();
}
function markDrawn() {}
function refresh() {
  var order = rerank();
  renderTable(order);
  renderInsp();
  if (st.sel && !byId[st.sel]) st.sel = order[0].id;
  draw();
}
function setFilter(category) {
  activateInteractive();
  st.filter = category;
  var buttons = document.querySelectorAll('[data-filter]');
  for (var i = 0; i < buttons.length; i++) buttons[i].setAttribute('aria-pressed', buttons[i].getAttribute('data-filter') === category ? 'true' : 'false');
  refresh();
}
function setExploring(on) {
  if (on) activateInteractive();
  st.exploring = !!on;
  if (st.exploring) {
    stage.setAttribute('data-exploring', 'true');
    fig.setAttribute('data-exploring', 'true');
  } else {
    stage.removeAttribute('data-exploring');
    fig.removeAttribute('data-exploring');
    dragging = false;
  }
  orbitBtn.setAttribute('aria-pressed', st.exploring ? 'true' : 'false');
  orbitBtn.textContent = st.exploring ? 'Orbiting' : 'Explore 3D';
  doneBtn.hidden = !st.exploring;
  if (st.exploring) {
    lastT = 0;
    if (!reduce && onScreen) kick();
  }
  draw();
}

/* Camera projection and sphere shading */
function rot(x, y, z) {
  var cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw), cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  var x1 = x * cy + z * sy, z1 = -x * sy + z * cy;
  return { x: x1, y: y * cp - z1 * sp, d: y * sp + z1 * cp };
}
function proj(x, y, z) {
  var r = rot(x, y, z);
  var f = DIST / (DIST - r.d);
  var s = Math.min((W - 76) / 4.75, (H - 76) / 4.75) * cam.zoom;
  return { x: W / 2 + r.x * s * f, y: H / 2 - r.y * s * f, d: r.d, f: f };
}
function vectorOf(p) {
  return { x: p.maturity / 5 - 1, y: p.quantumSecurity / 5 - 1, z: p.efficiency / 5 - 1 };
}
function mixRgb(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
function ditherSphere(cx, cy, radius, color, selected, alpha) {
  var pad = 2;
  var sizeCss = radius * 2 + pad * 2;
  var sizePx = Math.max(1, Math.ceil(sizeCss * DPR));
  off.width = sizePx;
  off.height = sizePx;
  var octx = off.getContext('2d');
  if (!octx) return;
  var img = octx.createImageData(sizePx, sizePx);
  var data = img.data;
  var base = parseColor(color);
  var bg = T.bgRgb;
  var shadow = mixRgb(base, bg, 0.62);
  var mid = mixRgb(base, bg, 0.22);
  var light = mixRgb(base, [248, 246, 240], 0.42);
  var rCss = radius + pad;
  for (var py = 0; py < sizePx; py++) {
    for (var px = 0; px < sizePx; px++) {
      var lx = (px + 0.5) / DPR - rCss;
      var ly = (py + 0.5) / DPR - rCss;
      var dist = Math.sqrt(lx * lx + ly * ly);
      if (dist > radius) continue;
      var nz = Math.sqrt(Math.max(0, 1 - (dist / radius) * (dist / radius)));
      var lit = clamp(0.32 + 0.68 * Math.max(0, -0.42 * (lx / radius) - 0.52 * (ly / radius) + 0.74 * nz), 0, 1);
      var threshold = B8[py & 7][px & 7];
      var tone = lit > threshold ? (lit > 0.62 ? light : mid) : shadow;
      var edge = radius - dist < 0.75 ? 0.65 : 1;
      var i = (py * sizePx + px) * 4;
      data[i] = tone[0];
      data[i + 1] = tone[1];
      data[i + 2] = tone[2];
      data[i + 3] = Math.round((selected ? 255 : 232) * alpha * edge);
    }
  }
  octx.putImageData(img, 0, 0);
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, cx - rCss, cy - rCss, sizeCss, sizeCss);
  ctx.restore();
}
function draw() {
  if (!T.bg) probeTheme();
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = T.bg;
  ctx.fillRect(0, 0, W, H);
  var S = Math.min((W - 76) / 4.75, (H - 76) / 4.75) * cam.zoom;
  var CX = W / 2, CY = H / 2;
  function point(v) {
    var r = rot(v[0], v[1], v[2]);
    var f = DIST / (DIST - r.d);
    return { x: CX + r.x * S * f, y: CY - r.y * S * f, d: r.d, f: f };
  }
  var edges = [];
  var corners = [-1, 1];
  for (var e = 0; e < 3; e++) {
    for (var a = 0; a < 2; a++) {
      for (var b = 0; b < 2; b++) {
        var c1 = [0, 0, 0], c2 = [0, 0, 0];
        var u = (e + 1) % 3, w = (e + 2) % 3;
        c1[u] = c2[u] = corners[a];
        c1[w] = c2[w] = corners[b];
        c1[e] = -1; c2[e] = 1;
        edges.push([point(c1), point(c2)]);
      }
    }
  }
  ctx.strokeStyle = T.border;
  ctx.lineWidth = 1;
  for (var i = 0; i < edges.length; i++) {
    ctx.beginPath();
    ctx.moveTo(edges[i][0].x, edges[i][0].y);
    ctx.lineTo(edges[i][1].x, edges[i][1].y);
    ctx.stroke();
  }
  var axes = [[[1.18, -1, -1], 'Maturity'], [[-1, 1.18, -1], 'Quantum security'], [[-1, -1, 1.18], 'Efficiency']];
  ctx.font = '500 11px ' + getComputedStyle(document.body).fontFamily;
  ctx.fillStyle = T.muted;
  ctx.textBaseline = 'middle';
  for (var ax = 0; ax < axes.length; ax++) {
    var cp = point(axes[ax][0]);
    ctx.textAlign = axes[ax][1] === 'Quantum security' ? 'center' : cp.x < CX ? 'right' : 'left';
    ctx.fillText(axes[ax][1], cp.x, cp.y);
  }
  var order = rerank();
  var visible = order.filter(vis);
  var top3 = {};
  visible.slice(0, 3).forEach(function (p) { top3[p.id] = true; });
  var items = [];
  for (var j = 0; j < P.length; j++) {
    var p = P[j];
    var v = vectorOf(p);
    var q = point([v.x, v.y, v.z]);
    var radius = (selectedRadius(p) + 0.5) * q.f * Math.min(1, S / 170);
    items.push({ p: p, q: q, r: Math.max(4.5, radius) });
  }
  items.forEach(function (it) { it.q.d = it.q.d; });
  items.sort(function (x, y) { return x.q.d - y.q.d; });
  drawn = [];
  for (var k = 0; k < items.length; k++) {
    var it = items[k];
    var p = it.p;
    var isVis = vis(p);
    var isSel = p.id === st.sel;
    var alpha = isVis ? 1 : 0.16;
    var color = categoryColor(p);
    if (isSel || top3[p.id]) {
      ctx.beginPath();
      ctx.arc(it.q.x, it.q.y, it.r + 4, 0, Math.PI * 2);
      ctx.strokeStyle = isSel ? T.primary : color;
      ctx.lineWidth = isSel ? 2.25 : 1.5;
      ctx.globalAlpha = alpha;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ditherSphere(it.q.x, it.q.y, it.r, color, isSel, alpha);
    drawn.push({ id: p.id, x: it.q.x, y: it.q.y, r: it.r + 7 });
    if (isSel && isVis) {
      ctx.globalAlpha = 1;
      ctx.font = '600 11px ' + getComputedStyle(document.body).fontFamily;
      var label = p.short;
      var tw = ctx.measureText(label).width;
      var lx = clamp(it.q.x + it.r + 8, 4, W - tw - 14);
      var ly = clamp(it.q.y - 22, 4, H - 24);
      ctx.fillStyle = T.ink;
      ctx.fillRect(lx - 5, ly, tw + 10, 20);
      ctx.fillStyle = T.bg;
      ctx.textAlign = 'left';
      ctx.fillText(label, lx, ly + 10);
    }
  }
  ctx.globalAlpha = 1;
  if (hud) {
    var yawDeg = Math.round(cam.yaw * 180 / Math.PI) % 360;
    if (yawDeg < 0) yawDeg += 360;
    hud.textContent = 'Yaw ' + yawDeg + '° · Pitch ' + Math.round(cam.pitch * 180 / Math.PI) + '° · Zoom ' + cam.zoom.toFixed(2) + '×';
  }
  if (!firstFrame && (!reduce || userActivated)) {
    firstFrame = true;
    if (poster) poster.setAttribute('hidden', '');
    fig.dataset.vizState = 'ready';
    fig.dataset.vizReady = 'true';
  } else if (!firstFrame && reduce) {
    if (poster) poster.removeAttribute('hidden');
    fig.dataset.vizState = 'reduced-motion';
    fig.dataset.vizReady = 'false';
  }
}
function selectedRadius(p) {
  return 7 + (score(p) - 5) * 1.6;
}
function resize() {
  var rect = cv.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  DPR = Math.min(window.devicePixelRatio || 1, 2);
  W = rect.width;
  H = rect.height;
  cv.width = Math.round(W * DPR);
  cv.height = Math.round(H * DPR);
  draw();
}
function kick() {
  if (!raf) raf = requestAnimationFrame(frame);
}
function frame(t) {
  raf = 0;
  var busy = false;
  if (st.exploring && !reduce && onScreen && !dragging) {
    var dt = lastT ? Math.min(t - lastT, 64) : 16;
    cam.yaw -= dt * 0.00018;
    if (cam.yaw < -Math.PI) cam.yaw += Math.PI * 2;
    busy = true;
  }
  lastT = t;
  draw();
  if (busy) kick();
}

/* Theme probing and live listeners */
function applyTheme() {
  probeTheme();
  draw();
}
function toggleTheme(mode) {
  document.documentElement.setAttribute('data-theme', mode);
  var btns = document.querySelectorAll('[data-set-theme]');
  for (var i = 0; i < btns.length; i++) btns[i].setAttribute('aria-pressed', btns[i].getAttribute('data-set-theme') === mode ? 'true' : 'false');
  applyTheme();
}
function themeMode() {
  return document.documentElement.getAttribute('data-theme') || (darkMq.matches ? 'dark' : 'light');
}
function syncThemeButtons() {
  var mode = themeMode();
  var explicit = document.documentElement.getAttribute('data-theme');
  var btns = document.querySelectorAll('[data-set-theme]');
  for (var i = 0; i < btns.length; i++) btns[i].setAttribute('aria-pressed', explicit && btns[i].getAttribute('data-set-theme') === mode ? 'true' : 'false');
}
function onMqChange() {
  reduce = reduceMq.matches;
  if (reduce) {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
  }
  syncThemeButtons();
  applyTheme();
}
if (reduceMq.addEventListener) reduceMq.addEventListener('change', onMqChange);
if (darkMq.addEventListener) darkMq.addEventListener('change', onMqChange);

/* Explore mode pointer and keyboard handlers */
function hitTest(x, y) {
  for (var i = drawn.length - 1; i >= 0; i--) {
    var d = drawn[i];
    var dx = x - d.x, dy = y - d.y;
    if (dx * dx + dy * dy <= d.r * d.r) return d.id;
  }
  return null;
}
function localPoint(e) {
  var rect = cv.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}
function orbitBy(dx, dy) {
  activateInteractive();
  cam.yaw += dx * 0.0095;
  cam.pitch = clamp(cam.pitch + dy * 0.0095, -Math.PI / 2 + 0.04, Math.PI / 2 - 0.04);
  draw();
}
function zoomBy(factor) {
  activateInteractive();
  cam.zoom = clamp(cam.zoom * factor, 0.6, 2.4);
  draw();
}
function resetView() {
  activateInteractive();
  cam.yaw = HOME.yaw;
  cam.pitch = HOME.pitch;
  cam.zoom = HOME.zoom;
  draw();
}
cv.addEventListener('wheel', function (e) {
  if (!st.exploring) return;
  e.preventDefault();
  zoomBy(Math.exp(-e.deltaY * 0.0025));
}, { passive: false });
cv.addEventListener('pointerdown', function (e) {
  if (!st.exploring) return;
  if (e.button !== undefined && e.button !== 0) return;
  e.preventDefault();
  dragging = true;
  dragMoved = false;
  lastPtr = { x: e.clientX, y: e.clientY, id: e.pointerId };
  if (typeof cv.setPointerCapture === 'function') cv.setPointerCapture(e.pointerId);
});
cv.addEventListener('pointermove', function (e) {
  if (st.exploring && dragging && lastPtr) {
    e.preventDefault();
    var dx = e.clientX - lastPtr.x;
    var dy = e.clientY - lastPtr.y;
    if (Math.abs(dx) + Math.abs(dy) > 1) dragMoved = true;
    lastPtr.x = e.clientX;
    lastPtr.y = e.clientY;
    orbitBy(dx, dy);
    return;
  }
  if (e.pointerType === 'mouse') {
    var pt = localPoint(e);
    var hit = hitTest(pt.x, pt.y);
    cv.style.cursor = hit ? 'pointer' : '';
  }
});
function endPointer(e) {
  if (st.exploring && dragging && lastPtr) {
    var moved = dragMoved;
    dragging = false;
    lastPtr = null;
    if (!moved && e.type === 'pointerup') {
      var pt = localPoint(e);
      var hit = hitTest(pt.x, pt.y);
      if (hit) select(hit);
    }
    return;
  }
  if (!st.exploring && e.type === 'pointerup') {
    var pt2 = localPoint(e);
    var hit2 = hitTest(pt2.x, pt2.y);
    if (hit2) select(hit2);
  }
}
cv.addEventListener('pointerup', endPointer);
cv.addEventListener('pointercancel', endPointer);
function keyName(e) { return e.key; }
window.addEventListener('keydown', function (e) {
  var key = keyName(e);
  var active = document.activeElement;
  var inCube = st.exploring || active === cv || fig.contains(active);
  if (key === 'Escape' && st.exploring) {
    e.preventDefault();
    setExploring(false);
    return;
  }
  if (!inCube) return;
  if (key === 'ArrowLeft') { e.preventDefault(); orbitBy(-14, 0); }
  else if (key === 'ArrowRight') { e.preventDefault(); orbitBy(14, 0); }
  else if (key === 'ArrowUp') { e.preventDefault(); orbitBy(0, -14); }
  else if (key === 'ArrowDown') { e.preventDefault(); orbitBy(0, 14); }
  else if (key === '+' || key === '=') { e.preventDefault(); zoomBy(1.25); }
  else if (key === '-') { e.preventDefault(); zoomBy(0.8); }
  else if (key === 'r' || key === 'R') { e.preventDefault(); resetView(); }
});

orbitBtn.addEventListener('click', function () { setExploring(!st.exploring); });
doneBtn.addEventListener('click', function () { setExploring(false); });
document.getElementById('reset').addEventListener('click', resetView);
document.getElementById('zin').addEventListener('click', function () { zoomBy(1.25); });
document.getElementById('zout').addEventListener('click', function () { zoomBy(0.8); });
document.getElementById('filters').addEventListener('click', function (e) {
  var btn = e.target.closest('[data-filter]');
  if (btn) setFilter(btn.getAttribute('data-filter'));
});
document.getElementById('presets').addEventListener('click', function (e) {
  var btn = e.target.closest('[data-preset]');
  if (!btn) return;
  activateInteractive();
  var id = btn.getAttribute('data-preset');
  PRESETS.forEach(function (pr) {
    if (pr.id === id) st.w = { maturity: pr.maturity, quantumSecurity: pr.quantumSecurity, efficiency: pr.efficiency };
  });
  syncWeights();
  refresh();
});
document.getElementById('weights').addEventListener('input', function (e) {
  var target = e.target;
  if (target && target.getAttribute && target.getAttribute('data-weight')) {
    activateInteractive();
    setWeight(target.getAttribute('data-weight'), Number(target.value));
  }
});
document.getElementById('rankings').addEventListener('click', function (e) {
  var btn = e.target.closest('[data-select]');
  if (btn) {
    select(btn.getAttribute('data-select'));
    return;
  }
  var row = e.target.closest('tr[data-viz-id]');
  if (row) select(row.getAttribute('data-viz-id'));
});
document.querySelectorAll('[data-set-theme]').forEach(function (btn) {
  btn.addEventListener('click', function () { toggleTheme(btn.getAttribute('data-set-theme')); });
});
if (window.ResizeObserver) new ResizeObserver(resize).observe(cv);
else window.addEventListener('resize', resize);
if (window.IntersectionObserver) {
  new IntersectionObserver(function (entries) {
    if (entries[0]) onScreen = entries[0].isIntersecting;
    if (onScreen && st.exploring && !reduce) kick();
  }).observe(cv);
}
cv.addEventListener('webglcontextlost', function (e) {
  e.preventDefault();
  if (poster) poster.removeAttribute('hidden');
  fig.dataset.vizState = 'poster';
  fig.dataset.vizReady = 'false';
});
window.addEventListener('beforeprint', function () { if (poster) poster.removeAttribute('hidden'); });
window.addEventListener('afterprint', function () { if (poster && firstFrame) poster.setAttribute('hidden', ''); });

/* Init */
probeTheme();
syncThemeButtons();
syncWeights();
var initialOrder = rerank();
renderTable(initialOrder);
renderInsp();
resize();
if (!W || !H) { W = 600; H = 420; draw(); }
announce('Score cube ready. Select a proposal from the ranking table or cube.');
})();`;

const scriptHash = (script: string): string =>
  createHash("sha256").update(script, "utf8").digest("hex");

/** Independently trusted SHA-256 digest of the shipped reference cube runtime. */
export const REFERENCE_CUBE_RUNTIME_SHA256: string = scriptHash(RUNTIME_SCRIPT);

/** Build the complete self-contained Index / Report reference cube HTML document. */
export const buildReferenceCubeHtml = (options: CubeOptions = {}): string => {
  const title = options.title ?? "Post-Quantum Bitcoin Proposals";
  const dataset = {
    proposals: PROPOSALS.map((proposal) => ({
      id: proposal.id,
      short: proposal.short,
      name: proposal.name,
      category: proposal.category,
      signatureBytes: proposal.signatureBytes,
      verifyMs: proposal.verifyMs,
      maturity: proposal.maturity,
      quantumSecurity: proposal.quantumSecurity,
      efficiency: proposal.efficiency,
      weighted: weightedScore(proposal, DEFAULT_WEIGHTS),
      note: proposal.note,
    })),
    weights: { default: DEFAULT_WEIGHTS },
    presets: PRESETS.map((preset) => ({
      id: preset.id,
      label: preset.label,
      maturity: preset.w.maturity,
      quantumSecurity: preset.w.quantumSecurity,
      efficiency: preset.w.efficiency,
    })),
  };
  const dataJson = JSON.stringify(dataset).replace(/</gu, "\\u003c");
  const runtimeHash = scriptHash(RUNTIME_SCRIPT);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#F1F2F0">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#121212">
<meta name="pressbed-ui" content="1 pack=index archetype=report interactive=viz">
<title>${htmlEscape(title)} · Reference Cube</title>
<style>${CSS}</style>
</head>
<body>
<main class="wrap">
<header>
<div class="top">
<p class="kicker">Index / Report · Tier 3 Orbit · Canvas2D reference cube</p>
<div class="theme-sw" role="group" aria-label="Color theme">
<button type="button" data-set-theme="light" aria-pressed="false">Light</button>
<button type="button" data-set-theme="dark" aria-pressed="false">Dark</button>
</div>
</div>
<h1>${htmlEscape(title)}.</h1>
<p class="dek">Ten post-quantum signature and output proposals plotted in a rotatable score cube by maturity, quantum security, and efficiency derived from signature size and verification time.</p>
</header>
<section id="cube" aria-labelledby="cube-heading">
<h2 id="cube-heading">Score cube</h2>
<figure data-slot="viz" id="cube-figure" data-viz-state="pending" data-viz-ready="false">
<figcaption>Fig. 1 · Post-quantum proposal score cube · drag, pinch, or keyboard controls · <a href="#rankings">ranking table</a></figcaption>
<div class="stage" data-viz-stage>
<canvas id="pq-canvas" tabindex="0" role="img" aria-label="3D scatter plot of ten post-quantum Bitcoin proposals by maturity, quantum security, and efficiency. The ranking table below lists the same data." aria-describedby="pq-hint"></canvas>
${renderPosterSvg()}
<p class="hint" id="pq-hint">Orbit in Explore 3D only. Outside Explore mode, page scroll stays free. Drag to orbit · wheel or buttons to zoom · Enter Explore 3D to lock the stage.</p>
</div>
<div class="cube-bar" role="group" aria-label="Camera and Explore controls">
<button type="button" class="sbtn" id="orbit" aria-pressed="false">Explore 3D</button>
<button type="button" class="sbtn" id="explore-done" hidden>Done</button>
<button type="button" class="sbtn" id="reset">Reset view</button>
<button type="button" class="sbtn zb" id="zin" aria-label="Zoom in">+</button>
<button type="button" class="sbtn zb" id="zout" aria-label="Zoom out">−</button>
<span id="hud" aria-hidden="true"></span>
</div>
<script type="application/json" id="pq-data" data-viz-data>${dataJson}</script>
</figure>
<div class="controls">
<div>
<span class="control-label" id="filters-label">Category</span>
<div id="filters" class="chips" role="group" aria-labelledby="filters-label">${renderFilterButtons()}</div>
</div>
<div>
<span class="control-label" id="weights-label">Weights &amp; presets</span>
<div id="presets" class="presets" role="group" aria-labelledby="weights-label">${renderPresetButtons()}</div>
<div id="weights">${renderWeightSliders()}</div>
</div>
</div>
<aside id="insp" aria-label="Selected proposal" data-viz-id="ml-dsa">${renderInspectorFallback()}</aside>
</section>
<section id="rankings-section" aria-labelledby="rankings-heading">
<h2 id="rankings-heading">Weighted ranking</h2>
<div class="table-wrap">
<table id="rankings" data-viz-companion>
<caption>Rows update with the cube’s weights and category filter. Each row links to its mark by stable proposal ID.</caption>
<thead><tr><th scope="col">#</th><th scope="col">Proposal</th><th scope="col" class="num">Signature bytes</th><th scope="col" class="num">Verify ms</th><th scope="col" class="num">Maturity</th><th scope="col" class="num">Quantum</th><th scope="col" class="num">Efficiency</th><th scope="col" class="num">Weighted</th></tr></thead>
<tbody>${renderTableRows()}</tbody>
</table>
</div>
</section>
<p id="pq-live" class="sr" aria-live="polite" aria-atomic="true"></p>
</main>
<script data-pb-viz-bundle data-pb-viz-sha256="${runtimeHash}">${RUNTIME_SCRIPT}</script>
</body>
</html>
`;
};
