/**
 * Render the public /ui gallery: Pigment, every catalog slot, and the Duo frames.
 *
 * The page has no script and no form. Radio inputs and :has() rules drive every control.
 * Port of `tailplan_web/ui_gallery.py`; the output is byte for byte the same.
 */
import { bundle, UI_VERSION } from "@pressbed/ui/bundler";
import * as S from "@pressbed/ui/color/solve";
import * as T from "@pressbed/ui/color/tokens";
import { htmlEscape } from "@pressbed/ui/py";
import { catalog, type RegistryItem } from "@pressbed/ui/registry";
import { iconSprite } from "@pressbed/ui/icons";
import { Effect } from "effect";

export const PAGE_THEME = "graphite";
export const MODES = ["auto", "light", "dark"] as const;
export const ACCENT_INKS = ["--primary-ink", "--accent-foreground", "--ring"] as const;
export const ROLES: ReadonlyArray<readonly [string, string]> = [
  ["background", "foreground"],
  ["card", "card-foreground"],
  ["muted", "muted-foreground"],
  ["primary", "primary-foreground"],
  ["accent", "accent-foreground"],
  ["success-surface", "success"],
  ["warning-surface", "warning"],
  ["destructive-surface", "destructive"],
  ["info-surface", "info"],
];
export const FRAMES: ReadonlyArray<readonly [string, string, string, number]> = [
  ["duo-folded", "382 × 580", "Folded Duo. One column with a tab bar.", 402],
  [
    "duo-landscape",
    "594 × 368",
    "Folded Duo on its side. The body scrolls under a short bar.",
    614,
  ],
  [
    "duo-wide",
    "951 × 585",
    "Wide Duo. The sidebar shows because the screen is wider than 620 px.",
    971,
  ],
];
export const STAGE_VIEWPORTS: ReadonlyArray<readonly [string, string]> = [
  ["duo-folded", "Duo folded"],
  ["duo-landscape", "Duo landscape"],
  ["duo-wide", "Duo wide"],
];
export const CLI = `pressbed ui list --category blocks
pressbed ui show verdict
pressbed ui init plan.html --theme graphite --accent cobalt
pressbed ui color seed '#ffd400' --surface slate
pressbed ui color check --preset nord
pressbed ui bundle plan.html -o plan.out.html
pressbed ui verify plan.out.html --strict`;

export const GALLERY_CSS = `
.g{max-width:80rem;margin:0 auto;padding:var(--gutter);padding-bottom:calc(64px + env(safe-area-inset-bottom,0px));display:grid;gap:calc(var(--space)*2.5);min-width:0}
.g section,.g figure{min-width:0;margin:0;display:grid;gap:var(--space)}
.g h2{margin:0}
.g-lede{margin:0;color:var(--muted-foreground);max-width:46rem}
.g-nav{display:flex;flex-wrap:wrap;gap:.5rem 1rem}
.g-grid{display:grid;gap:var(--space);grid-template-columns:repeat(auto-fill,minmax(min(100%,19rem),1fr))}
.g-item{min-width:0;display:grid;gap:.75rem;align-content:start;padding:var(--space);border:var(--line) solid var(--border);border-radius:var(--radius);background:var(--card);color:var(--card-foreground)}
.g-item h3{margin:0;font-size:1rem}
.g-item p{margin:0;color:var(--muted-foreground);overflow-wrap:anywhere}
.g-live{min-width:0;display:flex;flex-wrap:wrap;gap:.5rem;align-items:flex-start}
.g-live>*{max-width:100%;min-width:0}
.g-item pre,.mx-snippet{margin:0;max-width:100%;overflow-x:auto;white-space:pre-wrap;overflow-wrap:anywhere;font-size:.8125rem}
.g-wire{display:grid;gap:.75rem}
.g-frames{display:grid;gap:calc(var(--space)*1.5);grid-template-columns:repeat(auto-fit,minmax(min(100%,22rem),1fr))}
.g-frames figcaption{color:var(--muted-foreground)}
.mx{display:grid;gap:var(--space);min-width:0}
.mx-controls{display:grid;gap:.75rem;min-width:0}
.mx-group{display:grid;gap:.375rem;min-width:0}
.mx-legend{font-weight:600;font-size:.875rem}
.mx-opts{display:flex;flex-wrap:wrap;gap:.375rem}
.mx-opt{position:relative;display:inline-flex;align-items:center;gap:.375rem;min-height:44px;padding:0 .75rem;border:var(--line) solid var(--border);border-radius:999px;background:var(--card);color:var(--card-foreground);cursor:pointer;font-size:.875rem}
.mx-opt input{position:absolute;inset:0;margin:0;opacity:0;cursor:pointer}
.mx-opt:has(input:checked){border-color:var(--primary-edge);background:var(--accent);color:var(--accent-foreground);font-weight:600}
.mx-opt:has(input:focus-visible){outline:2px solid var(--ring);outline-offset:2px}
.mx-dot{inline-size:.875rem;block-size:.875rem;border-radius:50%;border:var(--line) solid var(--border-strong)}
.mx-stage{display:none;min-width:0;gap:var(--space);padding:var(--gutter);border:var(--line) solid var(--border);border-radius:var(--radius);background:var(--background);color:var(--foreground)}
.mx-stage p{margin:0}
.mx-stage>header{display:grid;gap:.25rem}
.mx-stage>header span{color:var(--muted-foreground)}
.mx-roles{display:grid;gap:.5rem;grid-template-columns:repeat(auto-fill,minmax(min(100%,8.5rem),1fr))}
.mx-role{display:grid;align-content:end;min-height:4.5rem;padding:.5rem .625rem;border:var(--line) solid var(--border);border-radius:var(--radius);font-size:.8125rem;font-weight:600;overflow-wrap:anywhere}
.mx-row{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
.mx-ink{color:var(--primary-ink);font-weight:600}
.mx-viz{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:.375rem;align-items:end;block-size:6rem}
.mx-ramp{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));block-size:1.25rem;border-radius:var(--radius);overflow:hidden}
.mx-bar{border-radius:var(--radius) var(--radius) 0 0;min-block-size:1rem}
.mx-snippet{padding:.75rem;border:var(--line) solid var(--border);border-radius:var(--radius);background:var(--code-background);color:var(--code-foreground)}
.mx-snippet code{user-select:all}
.sn{display:none}
`;

type Doc = { readonly name?: string; readonly description?: string };

const e = (text: string): string => htmlEscape(text);

const rule = (selector: string, decls: ReadonlyArray<string>): string =>
  `${selector}{${decls.join(";")}}`;

const title = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();

const sortedKeys = (keys: Iterable<string>): Array<string> => [...keys].sort();

const ids = () => ({
  t: sortedKeys(T.presets().keys()),
  a: ["none", ...sortedKeys(Object.keys(T.accents()))],
  v: ["default", ...sortedKeys(Object.keys(T.vizSets()))],
  m: [...MODES] as Array<string>,
  c: [...S.CONTRASTS] as Array<string>,
});

const checked = (group: string, value: string): string => `.mx:has(#mx-${group}-${value}:checked)`;

const range1 = (n: number): ReadonlyArray<number> => Array.from({ length: n }, (_, i) => i + 1);

let cachedMixerCss: string | undefined;

/** Return the unlayered mixer rules. They beat the tp.tokens layer for the checked values. */
export const mixerCss = (): string => {
  if (cachedMixerCss !== undefined) return cachedMixerCss;
  const all = ids();
  const out: Array<string> = [];
  for (const [role, ink] of ROLES) {
    out.push(rule(`.r-${role}`, [`background:var(--${role})`, `color:var(--${ink})`]));
  }
  for (const i of range1(T.CHART_SLOTS)) {
    out.push(
      rule(`.mx-bar.c${i}`, [
        `background:var(--chart-${i})`,
        `block-size:${30 + ((i * 37) % 70)}%`,
      ]),
    );
  }
  for (const ramp of ["seq", "div"]) {
    for (const i of range1(T.RAMP_SLOTS)) {
      out.push(rule(`.q-${ramp}-${i}`, [`background:var(--${ramp}-${i})`]));
    }
  }
  const accents = T.accents();
  for (const accent of sortedKeys(Object.keys(accents))) {
    const doc = accents[accent];
    if (doc === undefined) continue;
    out.push(rule(`.mx-dot.d-${accent}`, [`background:light-dark(${doc.light},${doc.dark})`]));
  }
  for (const viz of all.v.slice(1)) {
    const light = T.vizTokens("theme", PAGE_THEME, viz, S.LIGHT);
    out.push(
      rule(`.mx-dot.d-viz-${viz}`, [
        `background:conic-gradient(${light["chart-1"]} 0 25%,${light["chart-2"]} 0 50%,` +
          `${light["chart-3"]} 0 75%,${light["chart-4"]} 0)`,
      ]),
    );
  }
  for (const preset of all.t) {
    const stage = `.st-${preset}`;
    const light = T.neutralTokens("theme", preset, S.LIGHT);
    const dark = T.neutralTokens("theme", preset, S.DARK);
    out.push(
      rule(`.mx-dot.d-t-${preset}`, [
        `background:linear-gradient(135deg,${light["background"]} 50%,${dark["background"]} 0)`,
      ]),
    );
    out.push(rule(`${checked("t", preset)} ${stage}`, ["display:grid"]));
    out.push(rule(stage, T.vizDecls("theme", preset, T.contextViz("theme", preset))));
    for (const viz of all.v.slice(1)) {
      out.push(rule(`${checked("v", viz)} ${stage}`, T.vizDecls("theme", preset, viz)));
    }
    for (const accent of all.a.slice(1)) {
      out.push(rule(`${checked("a", accent)} ${stage}`, T.accentDecls("theme", preset, accent)));
    }
    // One rule sets every ink for more contrast. It comes after the accent rules at equal specificity.
    out.push(
      rule(
        `${checked("c", "more")} ${stage}`,
        T.contrastDecls("theme", preset, undefined, undefined, "more"),
      ),
    );
    // Only these inks depend on the accent, so the two-:has rules set only them.
    for (const accent of all.a.slice(1)) {
      const decls = T.contrastDecls("theme", preset, accent, undefined, "more").filter((d) =>
        (ACCENT_INKS as ReadonlyArray<string>).includes(d.split(":", 1)[0] ?? ""),
      );
      out.push(rule(`${checked("c", "more")}${checked("a", accent)} ${stage}`, decls));
    }
  }
  out.push(rule(`${checked("m", "light")} .mx-stage`, ["color-scheme:light"]));
  out.push(rule(`${checked("m", "dark")} .mx-stage`, ["color-scheme:dark"]));
  for (const [group, values] of Object.entries(all)) {
    for (const value of values) {
      out.push(rule(`${checked(group, value)} .sn-${group}-${value}`, ["display:inline"]));
    }
  }
  cachedMixerCss = out.join("");
  return cachedMixerCss;
};

const option = (
  group: string,
  value: string,
  label: string,
  isChecked: boolean,
  dot?: string,
): string => {
  const mark = dot !== undefined ? `<span class="mx-dot ${dot}" aria-hidden="true"></span>` : "";
  const state = isChecked ? " checked" : "";
  return (
    `<label class="mx-opt"><input type="radio" name="mx-${group}" id="mx-${group}-${value}" ` +
    `value="${e(value)}"${state}>${mark}<span>${e(label)}</span></label>`
  );
};

const group = (label: string, options: ReadonlyArray<string>): string =>
  `<div class="mx-group" role="radiogroup" aria-label="${e(label)}">` +
  `<span class="mx-legend">${e(label)}</span><div class="mx-opts">${options.join("")}</div></div>`;

const stage = (preset: string, doc: Doc): string => {
  const roles = ROLES.map(
    ([role]) => `<div class="mx-role r-${role}">${e(role.replace("-surface", ""))}</div>`,
  ).join("");
  const seq = range1(T.RAMP_SLOTS)
    .map((i) => `<span class="q-seq-${i}"></span>`)
    .join("");
  const div = range1(T.RAMP_SLOTS)
    .map((i) => `<span class="q-div-${i}"></span>`)
    .join("");
  const bars = range1(T.CHART_SLOTS)
    .map((i) => `<span class="mx-bar c${i}" title="chart-${i}"></span>`)
    .join("");
  return (
    `<div class="mx-stage st-${e(preset)}" data-ui-theme="${e(preset)}" data-mixer-stage="${e(preset)}">` +
    `<header><strong>${e(doc.name ?? preset)}</strong><span>${e(doc.description ?? "")}</span></header>` +
    `<div class="mx-roles">${roles}</div>` +
    '<div class="mx-row"><button data-slot="button" data-variant="primary" type="button" data-mixer-primary>Primary</button>' +
    '<button data-slot="button" data-variant="secondary" type="button">Secondary</button>' +
    '<button data-slot="button" data-variant="outline" type="button">Outline</button>' +
    '<a class="mx-ink" href="#pigment">Primary ink link</a></div>' +
    '<div class="mx-row"><span data-slot="badge" data-variant="success">Passing</span>' +
    '<span data-slot="badge" data-variant="warning">At risk</span>' +
    '<span data-slot="badge" data-variant="destructive">Blocked</span>' +
    '<span data-slot="badge" data-variant="info">Note</span></div>' +
    '<aside data-slot="callout" data-variant="info"><strong data-slot="callout-title">Solved contrast</strong>' +
    "<p>Every role in this preset passes WCAG AA in light and dark mode.</p></aside>" +
    `<div class="mx-viz" role="img" aria-label="Eight chart colors">${bars}</div>` +
    `<div class="mx-ramp" role="img" aria-label="Sequential ramp">${seq}</div>` +
    `<div class="mx-ramp" role="img" aria-label="Diverging ramp">${div}</div>` +
    "</div>"
  );
};

const snippet = (): string => {
  const all = ids();
  const parts: Array<string> = ['&lt;html data-ui-theme="'];
  parts.push(...all.t.map((p) => `<span class="sn sn-t-${p}">${p}</span>`));
  parts.push('"');
  parts.push(
    ...all.a.slice(1).map((a) => `<span class="sn sn-a-${a}"> data-ui-accent="${a}"</span>`),
  );
  parts.push(...all.v.slice(1).map((v) => `<span class="sn sn-v-${v}"> data-ui-viz="${v}"</span>`));
  parts.push(
    ...["light", "dark"].map((m) => `<span class="sn sn-m-${m}"> data-ui-mode="${m}"</span>`),
  );
  parts.push('<span class="sn sn-c-more"> data-ui-contrast="more"</span>&gt;');
  return `<pre class="mx-snippet" aria-label="HTML for this choice"><code>${parts.join("")}</code></pre>`;
};

export const mixerHtml = (): string => {
  const presets = T.presets();
  const accents = T.accents();
  const viz = T.vizSets();
  const presetIds = sortedKeys(presets.keys());
  const accentIds = sortedKeys(Object.keys(accents));
  const vizIds = sortedKeys(Object.keys(viz));
  const controls = [
    group(
      "Preset",
      presetIds.map((p) => option("t", p, presets.get(p)?.name ?? p, p === PAGE_THEME, `d-t-${p}`)),
    ),
    group("Accent", [
      option("a", "none", "Preset accent", true),
      ...accentIds.map((a) => option("a", a, accents[a]?.name ?? a, false, `d-${a}`)),
    ]),
    group("Viz set", [
      option("v", "default", "Preset viz", true),
      ...vizIds.map((v) => option("v", v, viz[v]?.name ?? v, false, `d-viz-${v}`)),
    ]),
    group(
      "Mode",
      MODES.map((m) => option("m", m, title(m), m === "auto")),
    ),
    group(
      "Contrast",
      S.CONTRASTS.map((c) => option("c", c, title(c), c === "normal")),
    ),
  ];
  const stages = presetIds
    .map((p) => {
      const doc = presets.get(p);
      return doc === undefined ? "" : stage(p, doc);
    })
    .join("");
  return (
    '<section id="pigment" class="mx" aria-labelledby="pigment-title">' +
    '<h2 id="pigment-title">Pigment mixer</h2>' +
    '<p class="g-lede">Pick a preset, an accent, a viz set, a mode and a contrast level. ' +
    `${presets.size} presets, ${Object.keys(accents).length} accents and ${Object.keys(viz).length} viz sets, all solved for WCAG. ` +
    "Copy the html tag to use the same choice on your page.</p>" +
    `<div class="mx-controls">${controls.join("")}</div>` +
    `${snippet()}<div class="mx-stages">${stages}</div></section>`
  );
};

const item = (entry: RegistryItem, live: boolean): string => {
  const tags: Array<string> = [];
  const lists: ReadonlyArray<readonly [string, ReadonlyArray<string> | undefined]> = [
    ["Variants", entry.variants],
    ["Sizes", entry.sizes],
    ["Subslots", entry.subslots],
  ];
  for (const [label, values] of lists) {
    if (values !== undefined && values.length > 0) {
      tags.push(`<p>${label}: ${e(values.join(", "))}</p>`);
    }
  }
  const body = live ? `<div class="g-live">${entry.markup}</div>` : "";
  return (
    `<article class="g-item" id="slot-${e(entry.slot)}" data-gallery-slot="${e(entry.slot)}">` +
    `<h3><code>${e(entry.slot)}</code></h3><p>${e(entry.summary)}</p>${tags.join("")}${body}` +
    `<details><summary>Markup</summary><pre><code>${e(entry.markup)}</code></pre></details>` +
    "</article>"
  );
};

const catalogSection = (
  category: string,
  heading: string,
  lede: string,
  live: boolean,
  anchor?: string,
): string => {
  const items = catalog().items.filter((i) => i.category === category);
  const cards = items.map((i) => item(i, live)).join("");
  const id = anchor ?? category;
  return (
    `<section id="${id}" aria-labelledby="${id}-title">` +
    `<h2 id="${id}-title">${e(heading)} (${items.length})</h2><p class="g-lede">${e(lede)}</p>` +
    `<div class="g-grid">${cards}</div></section>`
  );
};

const app = (label: string): string => {
  const rows: ReadonlyArray<readonly [string, string, string, string]> = [
    ["A", "Ada", "9:41", "Reader fits 382 by 580"],
    ["G", "Grace", "8:15", "Brief needs short screens"],
    ["L", "Linus", "Mon", "Dashboard is next"],
  ];
  const body = rows
    .map(
      ([i, n, t, s]) =>
        `<div data-slot="list-row"><span data-part="icon" data-shape="round">${i}</span>` +
        `<span data-part="title">${n}</span><span data-part="meta">${t}</span>` +
        `<span data-part="subtitle">${s}</span><span data-part="chevron"></span></div>`,
    )
    .join("");
  const tabs =
    '<span aria-current="page"><span data-part="icon">I</span>Inbox</span>' +
    '<span><span data-part="icon">P</span>Plans</span><span><span data-part="icon">R</span>Reviews</span>';
  return (
    '<div data-slot="app-shell"><header data-slot="app-bar">' +
    '<button type="button" data-part="action" aria-label="Back">‹</button>' +
    `<span data-part="title">${e(label)}</span>` +
    '<button type="button" data-part="action" aria-label="More">⋯</button></header>' +
    `<nav data-slot="sidebar" aria-label="Sections"><span data-part="title">Pressbed</span>${tabs}</nav>` +
    `<div data-part="body"><div data-slot="search"><span data-part="placeholder">Search plans</span></div>${body}</div>` +
    `<nav data-slot="tab-bar" aria-label="Tabs">${tabs}</nav></div>`
  );
};

const frame = (device: string, label: string): string =>
  `<div data-slot="device-frame" data-device="${device}" aria-label="${e(label)}">` +
  `<div data-slot="device-screen">${app("Inbox")}</div></div>`;

const seg = (
  name: string,
  ctl: string,
  label: string,
  values: ReadonlyArray<readonly [string, string]>,
): string => {
  const opts = values
    .map(
      ([v, text], i) =>
        `<label><input type="radio" name="${name}" data-ctl="${ctl}" value="${v}"${i === 0 ? " checked" : ""}>` +
        `${e(text)}</label>`,
    )
    .join("");
  return (
    `<div data-part="group" role="radiogroup" aria-label="${e(label)}">` +
    `<span data-part="legend">${e(label)}</span><span data-part="seg">${opts}</span></div>`
  );
};

const mockupStage = (): string => {
  const controls = [
    seg("ui-stage-fidelity", "fidelity", "Fidelity", [
      ["wire", "Wire"],
      ["graphite", "Hi-fi"],
    ]),
    seg("ui-stage-mode", "mode", "Mode", [
      ["auto", "Auto"],
      ["light", "Light"],
      ["dark", "Dark"],
    ]),
    seg("ui-stage-viewport", "viewport", "Viewport", STAGE_VIEWPORTS),
    seg("ui-stage-view", "view", "Compare", [
      ["side", "Side by side"],
      ["before", "Before"],
      ["after", "After"],
    ]),
  ].join("");
  const panes = ["before", "after"].map((pane) => {
    const variants = ["wire", "graphite"]
      .map(
        (theme) =>
          `<div data-variant="${theme}" data-ui-theme="${theme}">` +
          STAGE_VIEWPORTS.map(([d]) => frame(d, `${title(pane)} ${d}`)).join("") +
          "</div>",
      )
      .join("");
    return (
      `<div data-part="pane" data-pane="${pane}"><div data-part="caption">${title(pane)}</div>` +
      `${variants}</div>`
    );
  });
  return (
    `<div data-slot="mockup-stage"><div data-part="controls">${controls}</div>` +
    `<div data-part="preview"><div data-part="panes">${panes.join("")}</div></div></div>`
  );
};

export const wireframesHtml = (): string => {
  const figures = FRAMES.map(
    ([d, size, text, ruler]) =>
      `<figure data-example="${d}"><figcaption><strong>${d}</strong> ${size}. ${e(text)}</figcaption>` +
      `<div data-slot="ruler-mark" style="--ruler:${ruler}">${size.split(" ")[0]} pt</div>` +
      `${frame(d, `${d} device frame`)}</figure>`,
  ).join("");
  return (
    '<section id="wireframes" aria-labelledby="wireframes-title">' +
    '<h2 id="wireframes-title">Wireframes</h2>' +
    '<p class="g-lede">Device frames shrink to fit the page. The app layout follows the screen, not the page.</p>' +
    `<div class="g-frames">${figures}</div>` +
    '<h3>Mockup stage</h3><p class="g-lede">Compare wire and graphite fidelity with four radio switches.</p>' +
    `${mockupStage()}</section>`
  );
};

const header = (base: string): string => {
  const items = catalog().items;
  const count = (c: string): number => items.filter((i) => i.category === c).length;
  const nav = (
    [
      ["pigment", "Pigment"],
      ["primitives", "Primitives"],
      ["blocks", "Blocks"],
      ["wireframes", "Wireframes"],
      ["catalog", "Wireframe slots"],
      ["cli", "CLI"],
    ] as const
  )
    .map(([i, t]) => `<a href="#${i}">${t}</a>`)
    .join("");
  return (
    '<header data-slot="doc-header">' +
    `<p data-slot="doc-eyebrow">Pressbed UI ${e(UI_VERSION)}</p>` +
    '<h1 data-slot="doc-title">Pressbed UI</h1>' +
    '<p data-slot="doc-subtitle">Zero-JS primitives, plan blocks and wireframes with solved color. ' +
    "Add one meta tag and the bundler ships only what the page uses.</p>" +
    `<ul data-slot="doc-meta"><li>${count("primitives")} primitives</li><li>${count("blocks")} blocks</li>` +
    `<li>${count("wireframes")} wireframe slots</li><li><a href="${base}/">Pressbed home</a></li></ul>` +
    `</header><nav class="g-nav" aria-label="Sections">${nav}</nav>`
  );
};

const cli = (): string =>
  '<section id="cli" aria-labelledby="cli-title"><h2 id="cli-title">Command line</h2>' +
  '<p class="g-lede">The same catalog works offline. The commands need no server and no network.</p>' +
  `<pre data-slot="code"><code>${e(CLI)}</code></pre></section>`;

/** Return the gallery page before the bundler adds Pressbed UI CSS. */
export const sourceHtml = (baseUrl = ""): string => {
  const base = e(baseUrl.replace(/\/+$/, ""));
  const body = [
    header(base),
    mixerHtml(),
    catalogSection(
      "primitives",
      "Primitives",
      "Each card shows the live slot and its copyable markup.",
      true,
    ),
    catalogSection("blocks", "Blocks", "Plan blocks for briefs, decisions and reviews.", true),
    wireframesHtml(),
    catalogSection(
      "wireframes",
      "Wireframe slots",
      "Markup for every wireframe slot. The live frames are above.",
      false,
      "catalog",
    ),
    cli(),
  ].join("");
  return (
    `<!doctype html><html lang="en" data-ui-theme="${PAGE_THEME}"><head><meta charset="utf-8">` +
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">' +
    '<meta name="pressbed-ui" content="1"><title>Pressbed UI</title>' +
    `<style>${GALLERY_CSS}${mixerCss()}</style></head>` +
    // The icon cards point at symbols in this sprite. Without it they draw nothing.
    `<body>${Effect.runSync(iconSprite())}<main class="g">${body}</main></body></html>`
  );
};

/** Python keeps `@lru_cache(maxsize=4)`: the base URL is request-derived, so the cache stays small. */
const CACHE_SIZE = 4;
const rendered = new Map<string, string>();

/** Return the bundled gallery page. The catalog never changes at run time, so recent pages are cached. */
export const renderGallery = (baseUrl = ""): string => {
  const hit = rendered.get(baseUrl);
  if (hit !== undefined) {
    // Move to the newest slot, so the oldest entry is the least recently used.
    rendered.delete(baseUrl);
    rendered.set(baseUrl, hit);
    return hit;
  }
  const page = bundle(sourceHtml(baseUrl), "standalone")[0];
  rendered.set(baseUrl, page);
  if (rendered.size > CACHE_SIZE) {
    const oldest = rendered.keys().next();
    if (oldest.done !== true) rendered.delete(oldest.value);
  }
  return page;
};
