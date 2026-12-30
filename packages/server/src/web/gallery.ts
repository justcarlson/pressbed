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

/**
 * HTML written over several source lines. Each line break and the indent after it are dropped
 * from the template text, so a break goes only between tags. Interpolated values stay as they are.
 * The tag is not named `html`: oxfmt would reformat the template as HTML and change the output.
 */
const markup = (strings: TemplateStringsArray, ...values: ReadonlyArray<string | number>): string =>
  String.raw({ raw: strings.map((part) => part.replace(/\n */gu, "")) }, ...values);

/** Each item through `render`, joined with no separator. */
const each = <A>(items: ReadonlyArray<A>, render: (item: A, index: number) => string): string =>
  items.map(render).join("");

const when = (flag: boolean, text: string): string => (flag ? text : "");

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

/** The rules for one preset's stage. Later rules win at equal specificity, so the order matters. */
const presetRules = (preset: string, all: ReturnType<typeof ids>): ReadonlyArray<string> => {
  const stage = `.st-${preset}`;
  const light = T.neutralTokens("theme", preset, S.LIGHT);
  const dark = T.neutralTokens("theme", preset, S.DARK);
  const more = checked("c", "more");
  return [
    rule(`.mx-dot.d-t-${preset}`, [
      `background:linear-gradient(135deg,${light["background"]} 50%,${dark["background"]} 0)`,
    ]),
    rule(`${checked("t", preset)} ${stage}`, ["display:grid"]),
    rule(stage, T.vizDecls("theme", preset, T.contextViz("theme", preset))),
    ...all.v
      .slice(1)
      .map((viz) => rule(`${checked("v", viz)} ${stage}`, T.vizDecls("theme", preset, viz))),
    ...all.a
      .slice(1)
      .map((accent) =>
        rule(`${checked("a", accent)} ${stage}`, T.accentDecls("theme", preset, accent)),
      ),
    // One rule sets every ink for more contrast. It comes after the accent rules at equal specificity.
    rule(`${more} ${stage}`, T.contrastDecls("theme", preset, undefined, undefined, "more")),
    // Only these inks depend on the accent, so the two-:has rules set only them.
    ...all.a.slice(1).map((accent) =>
      rule(
        `${more}${checked("a", accent)} ${stage}`,
        T.contrastDecls("theme", preset, accent, undefined, "more").filter((decl) =>
          ACCENT_INKS.some((ink) => decl.startsWith(`${ink}:`)),
        ),
      ),
    ),
  ];
};

let cachedMixerCss: string | undefined;

/** Return the unlayered mixer rules. They beat the tp.tokens layer for the checked values. */
export const mixerCss = (): string => {
  if (cachedMixerCss !== undefined) return cachedMixerCss;
  const all = ids();
  const accents = T.accents();
  cachedMixerCss = [
    ...ROLES.map(([role, ink]) =>
      rule(`.r-${role}`, [`background:var(--${role})`, `color:var(--${ink})`]),
    ),
    ...range1(T.CHART_SLOTS).map((i) =>
      rule(`.mx-bar.c${i}`, [
        `background:var(--chart-${i})`,
        `block-size:${30 + ((i * 37) % 70)}%`,
      ]),
    ),
    ...["seq", "div"].flatMap((ramp) =>
      range1(T.RAMP_SLOTS).map((i) => rule(`.q-${ramp}-${i}`, [`background:var(--${ramp}-${i})`])),
    ),
    ...all.a.slice(1).flatMap((accent) => {
      const doc = accents[accent];
      return doc === undefined
        ? []
        : [rule(`.mx-dot.d-${accent}`, [`background:light-dark(${doc.light},${doc.dark})`])];
    }),
    ...all.v.slice(1).map((viz) => {
      const light = T.vizTokens("theme", PAGE_THEME, viz, S.LIGHT);
      return rule(`.mx-dot.d-viz-${viz}`, [
        `background:conic-gradient(${light["chart-1"]} 0 25%,${light["chart-2"]} 0 50%,` +
          `${light["chart-3"]} 0 75%,${light["chart-4"]} 0)`,
      ]);
    }),
    ...all.t.flatMap((preset) => presetRules(preset, all)),
    rule(`${checked("m", "light")} .mx-stage`, ["color-scheme:light"]),
    rule(`${checked("m", "dark")} .mx-stage`, ["color-scheme:dark"]),
    ...Object.entries(all).flatMap(([group, values]) =>
      values.map((value) =>
        rule(`${checked(group, value)} .sn-${group}-${value}`, ["display:inline"]),
      ),
    ),
  ].join("");
  return cachedMixerCss;
};

const option = (
  group: string,
  value: string,
  label: string,
  isChecked: boolean,
  dot = "",
): string => markup`
  <label class="mx-opt"><input type="radio" name="mx-${group}" id="mx-${group}-${value}" value="${e(value)}"
  ${when(isChecked, " checked")}>${when(dot !== "", `<span class="mx-dot ${dot}" aria-hidden="true"></span>`)}
  <span>${e(label)}</span></label>`;

const group = (label: string, options: ReadonlyArray<string>): string => markup`
  <div class="mx-group" role="radiogroup" aria-label="${e(label)}">
  <span class="mx-legend">${e(label)}</span><div class="mx-opts">${options.join("")}</div></div>`;

const stage = (preset: string, doc: Doc): string => markup`
  <div class="mx-stage st-${e(preset)}" data-ui-theme="${e(preset)}" data-mixer-stage="${e(preset)}">
  <header><strong>${e(doc.name ?? preset)}</strong><span>${e(doc.description ?? "")}</span></header>
  <div class="mx-roles">
  ${each(ROLES, ([role]) => `<div class="mx-role r-${role}">${e(role.replace("-surface", ""))}</div>`)}
  </div>
  <div class="mx-row"><button data-slot="button" data-variant="primary" type="button" data-mixer-primary>Primary</button>
  <button data-slot="button" data-variant="secondary" type="button">Secondary</button>
  <button data-slot="button" data-variant="outline" type="button">Outline</button>
  <a class="mx-ink" href="#pigment">Primary ink link</a></div>
  <div class="mx-row"><span data-slot="badge" data-variant="success">Passing</span>
  <span data-slot="badge" data-variant="warning">At risk</span>
  <span data-slot="badge" data-variant="destructive">Blocked</span>
  <span data-slot="badge" data-variant="info">Note</span></div>
  <aside data-slot="callout" data-variant="info"><strong data-slot="callout-title">Solved contrast</strong>
  <p>Every role in this preset passes WCAG AA in light and dark mode.</p></aside>
  <div class="mx-viz" role="img" aria-label="Eight chart colors">
  ${each(range1(T.CHART_SLOTS), (i) => `<span class="mx-bar c${i}" title="chart-${i}"></span>`)}
  </div>
  <div class="mx-ramp" role="img" aria-label="Sequential ramp">
  ${each(range1(T.RAMP_SLOTS), (i) => `<span class="q-seq-${i}"></span>`)}
  </div>
  <div class="mx-ramp" role="img" aria-label="Diverging ramp">
  ${each(range1(T.RAMP_SLOTS), (i) => `<span class="q-div-${i}"></span>`)}
  </div>
  </div>`;

/** The `<html>` attribute each mixer group sets, after the default choice. */
const SNIPPET_ATTRS = [
  ["a", "accent"],
  ["v", "viz"],
  ["m", "mode"],
  ["c", "contrast"],
] as const;

const snippet = (): string => {
  const all = ids();
  return markup`
    <pre class="mx-snippet" aria-label="HTML for this choice"><code>&lt;html data-ui-theme="
    ${each(all.t, (preset) => `<span class="sn sn-t-${preset}">${preset}</span>`)}"
    ${each(SNIPPET_ATTRS, ([key, attr]) =>
      each(
        all[key].slice(1),
        (value) => `<span class="sn sn-${key}-${value}"> data-ui-${attr}="${value}"</span>`,
      ),
    )}
    &gt;</code></pre>`;
};

export const mixerHtml = (): string => {
  const presets = T.presets();
  const accents = T.accents();
  const viz = T.vizSets();
  const presetIds = sortedKeys(presets.keys());
  const controls = [
    group(
      "Preset",
      presetIds.map((p) => option("t", p, presets.get(p)?.name ?? p, p === PAGE_THEME, `d-t-${p}`)),
    ),
    group("Accent", [
      option("a", "none", "Preset accent", true),
      ...sortedKeys(Object.keys(accents)).map((a) =>
        option("a", a, accents[a]?.name ?? a, false, `d-${a}`),
      ),
    ]),
    group("Viz set", [
      option("v", "default", "Preset viz", true),
      ...sortedKeys(Object.keys(viz)).map((v) =>
        option("v", v, viz[v]?.name ?? v, false, `d-viz-${v}`),
      ),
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
  return markup`
    <section id="pigment" class="mx" aria-labelledby="pigment-title">
    <h2 id="pigment-title">Pigment mixer</h2>
    <p class="g-lede">Pick a preset, an accent, a viz set, a mode and a contrast level. ${presets.size} presets, ${Object.keys(accents).length} accents and ${Object.keys(viz).length} viz sets, all solved for WCAG. Copy the html tag to use the same choice on your page.</p>
    <div class="mx-controls">${controls.join("")}</div>
    ${snippet()}<div class="mx-stages">${each(presetIds, (p) => stage(p, presets.get(p) ?? {}))}</div></section>`;
};

/** The tag lists a catalog card shows, when the entry has any: label and field. */
const TAG_LISTS = { Variants: "variants", Sizes: "sizes", Subslots: "subslots" } as const;

const tagLine = (label: string, values: ReadonlyArray<string> = []): string =>
  when(values.length > 0, `<p>${label}: ${e(values.join(", "))}</p>`);

const item = (entry: RegistryItem, live: boolean): string => markup`
  <article class="g-item" id="slot-${e(entry.slot)}" data-gallery-slot="${e(entry.slot)}">
  <h3><code>${e(entry.slot)}</code></h3><p>${e(entry.summary)}</p>
  ${each(Object.entries(TAG_LISTS), ([label, key]) => tagLine(label, entry[key]))}
  ${when(live, `<div class="g-live">${entry.markup}</div>`)}
  <details><summary>Markup</summary><pre><code>${e(entry.markup)}</code></pre></details>
  </article>`;

/** The catalog sections: category, anchor, heading, lede and whether the cards draw live slots. */
const CATALOG_SECTIONS = [
  [
    "primitives",
    "primitives",
    "Primitives",
    "Each card shows the live slot and its copyable markup.",
    true,
  ],
  ["blocks", "blocks", "Blocks", "Plan blocks for briefs, decisions and reviews.", true],
  [
    "wireframes",
    "catalog",
    "Wireframe slots",
    "Markup for every wireframe slot. The live frames are above.",
    false,
  ],
] as const;

const catalogSection = ([
  category,
  id,
  heading,
  lede,
  live,
]: (typeof CATALOG_SECTIONS)[number]): string => {
  const items = catalog().items.filter((i) => i.category === category);
  return markup`
    <section id="${id}" aria-labelledby="${id}-title">
    <h2 id="${id}-title">${e(heading)} (${items.length})</h2><p class="g-lede">${e(lede)}</p>
    <div class="g-grid">${each(items, (i) => item(i, live))}</div></section>`;
};

const APP_ROWS = [
  ["A", "Ada", "9:41", "Reader fits 382 by 580"],
  ["G", "Grace", "8:15", "Brief needs short screens"],
  ["L", "Linus", "Mon", "Dashboard is next"],
] as const;

const APP_TABS = markup`
  <span aria-current="page"><span data-part="icon">I</span>Inbox</span>
  <span><span data-part="icon">P</span>Plans</span><span><span data-part="icon">R</span>Reviews</span>`;

const app = (label: string): string => markup`
  <div data-slot="app-shell"><header data-slot="app-bar">
  <button type="button" data-part="action" aria-label="Back">‹</button>
  <span data-part="title">${e(label)}</span>
  <button type="button" data-part="action" aria-label="More">⋯</button></header>
  <nav data-slot="sidebar" aria-label="Sections"><span data-part="title">Pressbed</span>${APP_TABS}</nav>
  <div data-part="body"><div data-slot="search"><span data-part="placeholder">Search plans</span></div>
  ${each(
    APP_ROWS,
    ([icon, name, time, subtitle]) => markup`
      <div data-slot="list-row"><span data-part="icon" data-shape="round">${icon}</span>
      <span data-part="title">${name}</span><span data-part="meta">${time}</span>
      <span data-part="subtitle">${subtitle}</span><span data-part="chevron"></span></div>`,
  )}
  </div>
  <nav data-slot="tab-bar" aria-label="Tabs">${APP_TABS}</nav></div>`;

const frame = (device: string, label: string): string => markup`
  <div data-slot="device-frame" data-device="${device}" aria-label="${e(label)}">
  <div data-slot="device-screen">${app("Inbox")}</div></div>`;

/** The mockup stage's radio groups: input name, control, legend and choices, first one checked. */
const STAGE_CONTROLS: ReadonlyArray<readonly [string, string, string, Record<string, string>]> = [
  ["ui-stage-fidelity", "fidelity", "Fidelity", { wire: "Wire", graphite: "Hi-fi" }],
  ["ui-stage-mode", "mode", "Mode", { auto: "Auto", light: "Light", dark: "Dark" }],
  ["ui-stage-viewport", "viewport", "Viewport", Object.fromEntries(STAGE_VIEWPORTS)],
  ["ui-stage-view", "view", "Compare", { side: "Side by side", before: "Before", after: "After" }],
];

const seg = ([name, ctl, label, choices]: (typeof STAGE_CONTROLS)[number]): string => markup`
  <div data-part="group" role="radiogroup" aria-label="${e(label)}">
  <span data-part="legend">${e(label)}</span><span data-part="seg">
  ${each(
    Object.entries(choices),
    ([value, text], i) => markup`
      <label><input type="radio" name="${name}" data-ctl="${ctl}" value="${value}"${when(i === 0, " checked")}>
      ${e(text)}</label>`,
  )}
  </span></div>`;

const pane = (side: string): string => markup`
  <div data-part="pane" data-pane="${side}"><div data-part="caption">${title(side)}</div>
  ${each(
    ["wire", "graphite"],
    (theme) => markup`
      <div data-variant="${theme}" data-ui-theme="${theme}">
      ${each(STAGE_VIEWPORTS, ([device]) => frame(device, `${title(side)} ${device}`))}
      </div>`,
  )}
  </div>`;

const mockupStage = (): string => markup`
  <div data-slot="mockup-stage"><div data-part="controls">${each(STAGE_CONTROLS, seg)}</div>
  <div data-part="preview"><div data-part="panes">${each(["before", "after"], pane)}</div></div></div>`;

export const wireframesHtml = (): string => markup`
  <section id="wireframes" aria-labelledby="wireframes-title">
  <h2 id="wireframes-title">Wireframes</h2>
  <p class="g-lede">Device frames shrink to fit the page. The app layout follows the screen, not the page.</p>
  <div class="g-frames">
  ${each(
    FRAMES,
    ([device, size, text, ruler]) => markup`
      <figure data-example="${device}"><figcaption><strong>${device}</strong> ${size}. ${e(text)}</figcaption>
      <div data-slot="ruler-mark" style="--ruler:${ruler}">${size.slice(0, size.indexOf(" "))} pt</div>
      ${frame(device, `${device} device frame`)}</figure>`,
  )}
  </div>
  <h3>Mockup stage</h3><p class="g-lede">Compare wire and graphite fidelity with four radio switches.</p>
  ${mockupStage()}</section>`;

const NAV = [
  ["pigment", "Pigment"],
  ["primitives", "Primitives"],
  ["blocks", "Blocks"],
  ["wireframes", "Wireframes"],
  ["catalog", "Wireframe slots"],
  ["cli", "CLI"],
] as const;

/** The header's catalog counts: category and the noun after its count. */
const COUNTS = { primitives: "primitives", blocks: "blocks", wireframes: "wireframe slots" };

const header = (base: string): string => {
  const items = catalog().items;
  return markup`
    <header data-slot="doc-header">
    <p data-slot="doc-eyebrow">Pressbed UI ${e(UI_VERSION)}</p>
    <h1 data-slot="doc-title">Pressbed UI</h1>
    <p data-slot="doc-subtitle">Zero-JS primitives, plan blocks and wireframes with solved color. Add one meta tag and the bundler ships only what the page uses.</p>
    <ul data-slot="doc-meta">
    ${each(Object.entries(COUNTS), ([category, noun]) => `<li>${items.filter((i) => i.category === category).length} ${noun}</li>`)}
    <li><a href="${base}/">Pressbed home</a></li></ul>
    </header><nav class="g-nav" aria-label="Sections">${each(NAV, ([id, text]) => `<a href="#${id}">${text}</a>`)}</nav>`;
};

const cli = (): string => markup`
  <section id="cli" aria-labelledby="cli-title"><h2 id="cli-title">Command line</h2>
  <p class="g-lede">The same catalog works offline. The commands need no server and no network.</p>
  <pre data-slot="code"><code>${e(CLI)}</code></pre></section>`;

/** Return the gallery page before the bundler adds Pressbed UI CSS. */
export const sourceHtml = (baseUrl = ""): string => {
  const [primitives, blocks, slots] = CATALOG_SECTIONS.map(catalogSection);
  const body = [
    header(e(baseUrl.replace(/\/+$/, ""))),
    mixerHtml(),
    primitives,
    blocks,
    wireframesHtml(),
    slots,
    cli(),
  ];
  // The icon cards point at symbols in the sprite. Without it they draw nothing.
  return markup`
    <!doctype html><html lang="en" data-ui-theme="${PAGE_THEME}"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <meta name="pressbed-ui" content="1 interactive=static"><title>Pressbed UI</title>
    <style>${GALLERY_CSS}${mixerCss()}</style></head>
    <body>${Effect.runSync(iconSprite())}<main class="g">${body.join("")}</main></body></html>`;
};

/** Python keeps `@lru_cache(maxsize=4)`: the base URL is request-derived, so the cache stays small. */
const CACHE_SIZE = 4;
const rendered = new Map<string, string>();

/** Return the bundled gallery page. The catalog never changes at run time, so recent pages are cached. */
export const renderGallery = (baseUrl = ""): string => {
  const page = rendered.get(baseUrl) ?? bundle(sourceHtml(baseUrl), "standalone")[0];
  // Move the page to the newest slot, so the first key is the least recently used.
  rendered.delete(baseUrl);
  rendered.set(baseUrl, page);
  for (const oldest of [...rendered.keys()].slice(0, -CACHE_SIZE)) {
    rendered.delete(oldest);
  }
  return page;
};
