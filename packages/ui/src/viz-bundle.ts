/**
 * Local visualization bundling and `/s/` site recipes for interactive figures.
 *
 * Inline `/d/` bundles are compiled with esbuild, hashed and stamped for the strict verifier.
 * Site recipes stay local: no external URLs, no dynamic code, live CSS tokens and an SVG poster.
 */
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Schema } from "effect";
import { transformSync } from "esbuild";
import { BAYER_4X4, BAYER_8X8 } from "./dither.ts";
import { chunks } from "./bundler.ts";
import { niceScale } from "./viz/scale.ts";
import { htmlEscape } from "./py.ts";

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

/** Return the lowercase hex SHA-256 digest of UTF-8 text. */
export const sha256Hex = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

const safeInlineScript = (source: string): string => source.replace(/<\/script/giu, "<\\/script");

export interface StampedVizBundle {
  readonly tag: string;
  readonly sha256: string;
  readonly bytes: number;
}

/** Wrap compiled JavaScript in one hash-certified inline viz script tag. */
export const stampVizBundleTag = (jsSource: string): StampedVizBundle => {
  const safeJs = safeInlineScript(jsSource);
  const sha256 = sha256Hex(safeJs);
  return {
    tag: `<script data-pb-viz-bundle data-pb-viz-sha256="${sha256}">${safeJs}</script>`,
    sha256,
    bytes: Buffer.byteLength(safeJs, "utf8"),
  };
};

export const VizManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  profile: Schema.Literal("viz"),
  entry: Schema.String,
  sha256: Schema.String.check(Schema.isPattern(SHA256_PATTERN)),
  bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  gzipBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  route: Schema.Literals(["/d/", "/s/"]),
  renderer: Schema.String,
});
export type VizManifest = Schema.Schema.Type<typeof VizManifestSchema>;

export interface VizBundleResult {
  readonly code: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly gzipBytes: number;
  readonly tag: string;
}

/** Compile one JavaScript source string to ES2022 and stamp it for the verifier. */
export const bundleVizScript = (
  sourceCode: string,
  options?: { readonly minify?: boolean },
): VizBundleResult => {
  const result = transformSync(sourceCode, {
    loader: "js",
    target: "es2022",
    minify: options?.minify ?? true,
  });
  const code = result.code.trim();
  const stamped = stampVizBundleTag(code);
  return {
    code,
    sha256: stamped.sha256,
    bytes: Buffer.byteLength(code, "utf8"),
    gzipBytes: gzipSync(Buffer.from(code, "utf8")).length,
    tag: stamped.tag,
  };
};

// Recipes.

export type VizRecipePack = "index" | "grid" | "press" | "studio";

export interface VizRecipeOptions {
  readonly title?: string;
  readonly pack?: VizRecipePack;
}

type ColorPair = readonly [light: string, dark: string];

interface PackPalette {
  readonly background: ColorPair;
  readonly foreground: ColorPair;
  readonly muted: ColorPair;
  readonly border: ColorPair;
  readonly viz: ReadonlyArray<ColorPair>;
}

const PACK_PALETTES: Readonly<Record<VizRecipePack, PackPalette>> = {
  index: {
    background: ["#F1F2F0", "#121212"],
    foreground: ["#121212", "#F4F4F2"],
    muted: ["#E4E6E2", "#232323"],
    border: ["#C8CBC5", "#3C3C3C"],
    viz: [
      ["#0072B2", "#7CC4F2"],
      ["#D9480F", "#FF9A5C"],
      ["#009E73", "#5BD9B8"],
      ["#CC79A7", "#F0A6CA"],
      ["#E69F00", "#F5C26B"],
      ["#56B4E9", "#9BD8FF"],
      ["#323232", "#D8D8D8"],
      ["#8A6E00", "#E8D36B"],
    ],
  },
  grid: {
    background: ["#FFFFFF", "#0A0A0A"],
    foreground: ["#09090B", "#FAFAFA"],
    muted: ["#F4F4F5", "#1C1C1F"],
    border: ["#D4D4D8", "#3F3F46"],
    viz: [
      ["#1D4ED8", "#78B2FF"],
      ["#C2410C", "#FB923C"],
      ["#0F766E", "#5EEAD4"],
      ["#7E22CE", "#D8B4FE"],
      ["#A16207", "#FACC15"],
      ["#0369A1", "#7DD3FC"],
      ["#3F3F46", "#D4D4D8"],
      ["#BE123C", "#FDA4AF"],
    ],
  },
  press: {
    background: ["#FAF9F6", "#151412"],
    foreground: ["#141413", "#EAE6DD"],
    muted: ["#EFEDE7", "#252320"],
    border: ["#D7D3C9", "#45413A"],
    viz: [
      ["#9E2A2B", "#E07A7A"],
      ["#315C8A", "#7FB2E0"],
      ["#3F6B4A", "#88C49B"],
      ["#8A5A9E", "#C8A2DA"],
      ["#A56A1B", "#E7B56B"],
      ["#2F6E6A", "#7BC8C2"],
      ["#4A4640", "#C9C2B5"],
      ["#7A3E65", "#D6A0BE"],
    ],
  },
  studio: {
    background: ["#F3F0EA", "#1F2428"],
    foreground: ["#1F2428", "#F3F0EA"],
    muted: ["#E7E3DA", "#2B3238"],
    border: ["#CFC9BD", "#48535C"],
    viz: [
      ["#1F6E66", "#8BD4C8"],
      ["#A14B2B", "#F0A07F"],
      ["#4B5D8A", "#9BB3E8"],
      ["#7A5A8A", "#CFA9DE"],
      ["#8A6A24", "#E4BE72"],
      ["#3D6B55", "#8CC7A8"],
      ["#56514A", "#D2CBC0"],
      ["#8A3D5A", "#E9A0B7"],
    ],
  },
};

interface RecipeRow {
  readonly id: string;
  readonly label: string;
  readonly value: number;
}

const RECIPE_ROWS: ReadonlyArray<RecipeRow> = [
  { id: "render", label: "Render", value: 18 },
  { id: "verify", label: "Verify", value: 31 },
  { id: "publish", label: "Publish", value: 24 },
  { id: "archive", label: "Archive", value: 12 },
  { id: "share", label: "Share", value: 27 },
];

const RECIPE_UNIT = "ms";

const recipeCss = (pack: VizRecipePack): string => {
  const palette = PACK_PALETTES[pack];
  const vizTokens = palette.viz
    .map(([light, dark], index) => `  --viz-${index + 1}: light-dark(${light}, ${dark});`)
    .join("\n");
  const chartAliases = palette.viz
    .map((_, index) => `  --chart-${index + 1}: var(--viz-${index + 1});`)
    .join("\n");
  return `:root {
  color-scheme: light dark;
  --background: light-dark(${palette.background[0]}, ${palette.background[1]});
  --foreground: light-dark(${palette.foreground[0]}, ${palette.foreground[1]});
  --muted: light-dark(${palette.muted[0]}, ${palette.muted[1]});
  --border: light-dark(${palette.border[0]}, ${palette.border[1]});
${vizTokens}
${chartAliases}
  --viz-companion: 1;
  --font-sans: system-ui, sans-serif;
  --table-number-font: ${pack === "grid" || pack === "index" ? "ui-monospace, monospace" : "var(--font-sans)"};
  --border-strong: var(--border);
  --border-subtle: color-mix(in oklab, var(--border) 55%, var(--background));
  --muted-foreground: color-mix(in oklab, var(--foreground) 80%, var(--background));
  --ring: var(--foreground);
  --viz-label: var(--foreground);
  --viz-axis: color-mix(in oklab,var(--foreground) 70%,var(--background));
  --viz-track: color-mix(in oklab,var(--foreground) 10%,var(--background));
  --viz-grid: color-mix(in oklab,var(--foreground) 24%,var(--background));
}
[data-viz-table] summary { min-height: 44px; cursor: pointer; }
${chunks().find((chunk) => chunk.id === "table")?.css}
.viz-poster svg { max-width: 30rem; margin-inline: auto; }
.viz-poster text { fill: var(--viz-label); font-variant-numeric: tabular-nums; }
@media print {
  [data-viz-table]::details-content { content-visibility: visible; display: block; }
}
*,
*::before,
*::after {
  box-sizing: border-box;
}
body {
  margin: 0;
  background: var(--background);
  color: var(--foreground);
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
  line-height: 1.5;
}
main {
  width: min(100% - 2rem, 72rem);
  margin: 0 auto;
  padding: 1.5rem 0 calc(64px + env(safe-area-inset-bottom, 0px));
}
h1 {
  margin: 0 0 0.25rem;
  font-size: clamp(1.5rem, 1.2rem + 1.2vw, 2.25rem);
  line-height: 1.15;
}
figure[data-slot="viz"] {
  margin: 1.5rem 0 0;
  padding: 1rem;
  border: 1px solid var(--border);
  border-radius: 0.75rem;
  background: var(--muted);
}
figure[data-slot="viz"]:focus-visible,
button:focus-visible,
g[role="button"]:focus-visible {
  outline: 2px solid var(--viz-1);
  outline-offset: 2px;
}
.viz-stage {
  position: relative;
  min-height: clamp(240px, 68svh, 640px);
  overflow: hidden;
  border-radius: 0.5rem;
  background: var(--background);
}
.viz-stage[data-viz-mode="explore"] {
  touch-action: none;
  cursor: grab;
}
.viz-stage svg,
.viz-stage canvas {
  display: block;
  width: 100%;
  height: auto;
}
.viz-stage canvas {
  height: clamp(240px, 68svh, 640px);
}
.viz-poster[hidden],
canvas[hidden] {
  display: none;
}
.viz-controls,
.viz-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: center;
  margin-top: 0.75rem;
}
button {
  min-height: 44px;
  padding: 0.5rem 0.85rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--background);
  color: var(--foreground);
  font: inherit;
  cursor: pointer;
}
button[aria-pressed="true"] {
  border-color: var(--viz-1);
  background: var(--viz-1);
  color: var(--background);
}
button[hidden] {
  display: none;
}
.viz-inspector,
.viz-status {
  margin-top: 0.75rem;
  color: var(--foreground);
  font-variant-numeric: tabular-nums;
}
figcaption {
  margin-top: 0.75rem;
  color: var(--foreground);
}
figcaption a {
  color: var(--viz-1);
}
g[role="button"] {
  cursor: pointer;
}
g[role="button"].is-selected rect {
  stroke: var(--foreground);
  stroke-width: 2;
}
rect[data-viz-bar] {
  transition: fill 160ms ease, height 160ms ease;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: light dark;
  }
}
@media (prefers-color-scheme: light) {
  :root {
    color-scheme: light dark;
  }
}
@media (max-height: 480px) {
  .viz-stage {
    max-height: 56svh;
  }
}
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation: none !important;
    transition: none !important;
  }
}
@media print {
  .viz-controls,
  .viz-toolbar {
    display: none;
  }
  figure[data-slot="viz"] {
    break-inside: avoid;
    background: #fff;
    color: #000;
  }
}`;
};

const jsonForScript = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");

const posterSvg = (title: string, rows: ReadonlyArray<RecipeRow>, unit: string): string => {
  const scale = niceScale(0, Math.max(...rows.map((r) => r.value)));
  const bottom = rows.length * 48;
  const bars = rows
    .map((row, i) => {
      const y = i * 48;
      const label = htmlEscape(`${row.label}: ${row.value} ${unit}`);
      return `<g data-viz-row data-viz-id="${htmlEscape(row.id)}" role="button" tabindex="0" aria-label="${label}"><title>${label}</title><text x="20" y="${y + 15}" font-size="13">${htmlEscape(row.label)}</text><text data-viz-value x="280" y="${y + 15}" text-anchor="end" font-size="13">${row.value} ${htmlEscape(unit)}</text><rect data-viz-track x="20" y="${y + 22}" width="260" height="14" fill="var(--viz-track)" stroke="var(--viz-grid)"/><rect data-viz-bar x="20" y="${y + 22}" width="${(260 * row.value) / scale.max}" height="14" fill="var(--viz-${i + 1})"/></g>`;
    })
    .join("");
  const ticks = scale.ticks
    .map((t) => {
      const x = 20 + (260 * t) / scale.max;
      return `<line data-viz-grid x1="${x}" x2="${x}" y1="22" y2="${bottom}" stroke="var(--viz-grid)" pointer-events="none"/><text data-viz-tick x="${x}" y="${bottom + 16}" text-anchor="middle" font-size="12">${t}</text>`;
    })
    .join("");
  return `<svg data-viz-poster="1" viewBox="0 0 300 ${bottom + 24}" role="group" aria-labelledby="viz-poster-title"><title id="viz-poster-title">${htmlEscape(title)}</title>${bars}${ticks}<line data-viz-axis x1="20" x2="20" y1="22" y2="${bottom}" stroke="var(--viz-axis)"/></svg>`;
};

const companionTable = (title: string, rows: ReadonlyArray<RecipeRow>, unit: string): string => {
  const body = rows
    .map(
      (row) =>
        `<tr data-viz-id="${htmlEscape(row.id)}"><th scope="row">${htmlEscape(row.label)}</th><td data-align="end">${row.value}</td></tr>`,
    )
    .join("");
  return `<details data-viz-table><summary>Data table</summary><div data-viz-companion-wrap tabindex="0" role="region" aria-label="Chart data"><table data-viz-companion id="dataset"><caption>${htmlEscape(title)} dataset (${htmlEscape(unit)})</caption><thead><tr><th scope="col">Series</th><th scope="col" data-align="end">Value (${htmlEscape(unit)})</th></tr></thead><tbody>${body}</tbody></table></div></details>`;
};

const manifestFor = (entry: string, code: string, renderer: string): string => {
  const manifest: VizManifest = {
    schemaVersion: 1,
    profile: "viz",
    entry,
    sha256: sha256Hex(code),
    bytes: Buffer.byteLength(code, "utf8"),
    gzipBytes: gzipSync(Buffer.from(code, "utf8")).length,
    route: "/s/",
    renderer,
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
};

const ECHARTS_APP_JS = `// Pressbed ECharts-style local /s/ site starter.
// Local ES module: zero network requests, live CSS token probe and reduced-motion support.
export const renderer = "echarts";
const TOKEN_NAMES = [
  "--viz-1",
  "--viz-2",
  "--viz-3",
  "--viz-4",
  "--viz-5",
  "--viz-6",
  "--viz-7",
  "--viz-8",
];

export const initEChartsRecipe = (root) => {
  const scope = root || document;
  const figure = scope.querySelector('figure[data-slot="viz"]');
  if (!figure) return null;
  const dataNode = figure.querySelector('script[type="application/json"][data-viz-data]');
  if (!dataNode) return null;
  let dataset = { title: "", unit: "", rows: [] };
  try {
    dataset = JSON.parse(dataNode.textContent || "{}");
  } catch (error) {
    figure.dataset.vizError = "invalid-data";
    return null;
  }
  const rows = Array.isArray(dataset.rows) ? dataset.rows : [];
  const unit = typeof dataset.unit === "string" ? dataset.unit : "";
  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const themeQuery = window.matchMedia("(prefers-color-scheme: dark)");

  // Live CSS token probe for --viz-1..--viz-8. Colors come from the page tokens.
  const probeTokens = () => {
    const styles = getComputedStyle(document.documentElement);
    return TOKEN_NAMES.map((name, index) => {
      const value = styles.getPropertyValue(name).trim();
      if (value) return value;
      const alias = styles.getPropertyValue("--chart-" + (index + 1)).trim();
      return alias || "currentColor";
    });
  };

  const status = figure.querySelector("[data-viz-status]");
  const selectRow = (id) => {
    const row = rows.find((item) => item.id === id);
    figure.querySelectorAll("[data-viz-row]").forEach((node) => {
      const active = node.getAttribute("data-viz-id") === id;
      node.classList.toggle("is-selected", active);
      node.setAttribute("aria-pressed", active ? "true" : "false");
    });
    if (status && row) {
      status.textContent = row.label + ": " + row.value + (unit ? " " + unit : "");
    }
  };

  const applyTokens = () => {
    const palette = probeTokens();
    figure.querySelectorAll("[data-viz-bar]").forEach((bar, index) => {
      const color = palette[index % palette.length];
      bar.setAttribute("fill", color);
      bar.style.fill = color;
    });
    figure.dataset.vizMotion = motionQuery.matches ? "reduce" : "full";
    figure.dataset.vizLive = "true";
    figure.dataset.vizTokens = String(palette.length);
    if (status && !status.textContent) {
      status.textContent = "Live palette: " + palette.length + " tokens";
    }
  };

  figure.querySelectorAll("[data-viz-row]").forEach((node) => {
    const id = node.getAttribute("data-viz-id") || "";
    node.addEventListener("click", () => selectRow(id));
    node.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        selectRow(id);
      }
    });
  });

  const refresh = () => applyTokens();
  const paletteButton = figure.querySelector('[data-viz-action="palette"]');
  if (paletteButton) paletteButton.addEventListener("click", refresh);
  if (themeQuery.addEventListener) themeQuery.addEventListener("change", refresh);
  if (motionQuery.addEventListener) {
    motionQuery.addEventListener("change", () => applyTokens());
  }
  if (document.fonts && document.fonts.addEventListener) {
    document.fonts.addEventListener("loadingdone", refresh);
  }
  if (typeof MutationObserver === "function") {
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class", "data-ui-theme", "data-ui-mode", "data-ui-pack"],
    });
  }
  applyTokens();
  selectRow(rows.length > 0 ? rows[0].id : "");
  return { refresh, selectRow, palette: probeTokens };
};

if (typeof document !== "undefined") {
  initEChartsRecipe(document);
}
`;

const echartsIndexHtml = (title: string, pack: VizRecipePack): string => {
  const dataset = jsonForScript({ title, unit: RECIPE_UNIT, rows: RECIPE_ROWS });
  const palette = PACK_PALETTES[pack];
  return `<!doctype html>
<html lang="en" data-ui-pack="${pack}" data-ui-interactive="viz">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="pressbed-ui" content="1 interactive=viz pack=${pack}">
<meta name="theme-color" content="${palette.background[0]}" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="${palette.background[1]}" media="(prefers-color-scheme: dark)">
<title>${htmlEscape(title)}</title>
<style>
${recipeCss(pack)}
</style>
</head>
<body>
<main>
<h1>${htmlEscape(title)}</h1>
<p>Local ECharts recipe for <code>pressbed site put DIR --strict</code>. The SVG poster stays readable with scripts blocked.</p>
<figure data-slot="viz" data-viz-id="echarts-starter" tabindex="0">
<div class="viz-stage" data-viz-stage>
<div class="viz-poster" data-viz-poster>${posterSvg(title, RECIPE_ROWS, RECIPE_UNIT)}</div>
</div>
<div class="viz-toolbar" role="group" aria-label="Chart controls">
<button type="button" data-viz-action="palette">Probe live tokens</button>
<output class="viz-status" data-viz-status aria-live="polite"></output>
</div>
<figcaption>${htmlEscape(title)} in ${htmlEscape(RECIPE_UNIT)}. Read the <a href="#dataset">dataset table</a>.</figcaption>
<script type="application/json" data-viz-data>${dataset}</script>
${companionTable(title, RECIPE_ROWS, RECIPE_UNIT)}
</figure>
</main>
<script type="module" src="./app.js"></script>
</body>
</html>
`;
};

/** Build a self-contained local ECharts `/s/` site recipe. */
export const buildEChartsSiteRecipe = (options?: VizRecipeOptions): ReadonlyMap<string, string> => {
  const title = options?.title ?? "Pressbed ECharts starter";
  const pack = options?.pack ?? "index";
  return new Map([
    ["index.html", echartsIndexHtml(title, pack)],
    ["app.js", ECHARTS_APP_JS],
    ["manifest.json", manifestFor("app.js", ECHARTS_APP_JS, "echarts")],
  ]);
};

const glslMatrix = (name: string, rows: ReadonlyArray<ReadonlyArray<number>>): string => {
  const values = rows.flat().map((value) => value.toFixed(1));
  return `const float ${name}[${values.length}] = float[${values.length}](${values.join(", ")});`;
};

const DITHER_GLSL = `#version 300 es
precision highp float;

uniform vec2 uResolution;
uniform float uDensity;
uniform float uBayerSize;
uniform vec3 uGround;
uniform vec3 uInk;
uniform vec3 uAccent;
uniform vec3 uPalette[8];

in vec3 vNormal;
in vec3 vColor;
out vec4 outColor;

${glslMatrix("BAYER_4X4", BAYER_4X4)}

${glslMatrix("BAYER_8X8", BAYER_8X8)}

float bayerRank4(ivec2 cell) {
  int index = (cell.y & 3) * 4 + (cell.x & 3);
  return BAYER_4X4[index];
}

float bayerRank8(ivec2 cell) {
  int index = (cell.y & 7) * 8 + (cell.x & 7);
  return BAYER_8X8[index];
}

float bayerThreshold(float rank, float size) {
  // Threshold: (rank + 0.5) / N²
  return (rank + 0.5) / (size * size);
}

void main() {
  bool use8 = uBayerSize > 4.5;
  float size = use8 ? 8.0 : 4.0;
  ivec2 cell = ivec2(floor(gl_FragCoord.xy / 4.0));
  float rank = use8 ? bayerRank8(cell) : bayerRank4(cell);
  float threshold = bayerThreshold(rank, size);
  vec3 lightDir = normalize(vec3(0.45, 0.8, 0.55));
  float lighting = 0.3 + 0.7 * max(dot(normalize(vNormal), lightDir), 0.0);
  vec3 base = mix(uPalette[0], uPalette[1], 0.25) * vColor * lighting;
  float coverage = clamp(dot(base, vec3(0.2126, 0.7152, 0.0722)) * (0.6 + 0.8 * uDensity), 0.0, 1.0);
  float ink = step(threshold, coverage);
  vec3 inkColor = mix(uInk, uAccent, 0.35 * coverage);
  vec3 mixed = mix(uGround, inkColor, ink);
  outColor = vec4(mix(base * 0.35 + uGround * 0.65, mixed, 0.85), 1.0);
}
`;

const THREE_SCENE_JS = `// Pressbed Three.js-style local /s/ site starter.
// Local ES module: WebGL2 dithered scene, live CSS tokens, keyboard controls and poster fallback.
export const renderer = "three";
export const ditherShaderFile = "./dither.glsl";
const TOKEN_NAMES = [
  "--viz-1",
  "--viz-2",
  "--viz-3",
  "--viz-4",
  "--viz-5",
  "--viz-6",
  "--viz-7",
  "--viz-8",
];

const VERTEX_SHADER_SOURCE = [
  "#version 300 es",
  "precision highp float;",
  "in vec3 aPosition;",
  "in vec3 aNormal;",
  "in vec3 aColor;",
  "uniform mat4 uProjection;",
  "uniform mat4 uModel;",
  "uniform float uZoom;",
  "out vec3 vNormal;",
  "out vec3 vColor;",
  "void main() {",
  "  vNormal = mat3(uModel) * aNormal;",
  "  vColor = aColor;",
  "  gl_Position = uProjection * uModel * vec4(aPosition * uZoom, 1.0);",
  "}",
].join("\\n");

const clamp01 = (value) => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));

const parseCssColor = (value) => {
  const text = String(value || "").trim().toLowerCase();
  if (text.charAt(0) === "#") {
    const hex = text.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex.charAt(0) + hex.charAt(0), 16) / 255,
        parseInt(hex.charAt(1) + hex.charAt(1), 16) / 255,
        parseInt(hex.charAt(2) + hex.charAt(2), 16) / 255,
      ];
    }
    if (hex.length >= 6) {
      return [
        parseInt(hex.slice(0, 2), 16) / 255,
        parseInt(hex.slice(2, 4), 16) / 255,
        parseInt(hex.slice(4, 6), 16) / 255,
      ];
    }
  }
  const rgbMatch = text.match(/^rgba?\\(([^)]+)\\)$/);
  if (rgbMatch) {
    const parts = rgbMatch[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    if (parts.length >= 3) {
      return [clamp01(parts[0] / 255), clamp01(parts[1] / 255), clamp01(parts[2] / 255)];
    }
  }
  const colorMatch = text.match(/^color\\(srgb\\s+([^)]+)\\)$/);
  if (colorMatch) {
    const parts = colorMatch[1].split(/[ /]+/).filter(Boolean).map(Number);
    if (parts.length >= 3) return [clamp01(parts[0]), clamp01(parts[1]), clamp01(parts[2])];
  }
  return [0.5, 0.5, 0.5];
};

// Convert sRGB to linear RGB for WebGL lighting.
const srgbToLinearChannel = (channel) => {
  const value = clamp01(channel);
  return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
};
const srgbToLinear = (color) => [
  srgbToLinearChannel(color[0]),
  srgbToLinearChannel(color[1]),
  srgbToLinearChannel(color[2]),
];

const probeComputedColor = (name, fallbackName, fallbackColor) => {
  const host = document.createElement("span");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
  host.style.color = fallbackName
    ? "var(" + name + ", var(" + fallbackName + ", " + fallbackColor + "))"
    : "var(" + name + ", " + fallbackColor + ")";
  (document.body || document.documentElement).appendChild(host);
  const resolved = getComputedStyle(host).color;
  host.remove();
  return resolved || fallbackColor;
};

const probeColors = () => {
  const palette = TOKEN_NAMES.map((name, index) => {
    const resolved = probeComputedColor(name, "--chart-" + (index + 1), "#808080");
    return srgbToLinear(parseCssColor(resolved));
  });
  return {
    palette: palette,
    ground: srgbToLinear(parseCssColor(probeComputedColor("--background", null, "#f6f5f1"))),
    ink: srgbToLinear(parseCssColor(probeComputedColor("--foreground", null, "#1b1b1a"))),
    accent: palette[0],
  };
};

const perspective = (fovy, aspect, near, far) => {
  const f = 1 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
};

const rotationMatrix = (yaw, pitch, tz) => {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cx = Math.cos(pitch);
  const sx = Math.sin(pitch);
  return new Float32Array([
    cy, sx * sy, -cx * sy, 0,
    0, cx, sx, 0,
    sy, -sx * cy, cx * cy, 0,
    0, 0, tz === undefined ? -3.2 : tz, 1,
  ]);
};

const CUBE_FACES = [
  { normal: [0, 0, 1], corners: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]], tint: [1.0, 0.82, 0.66] },
  { normal: [0, 0, -1], corners: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]], tint: [0.72, 0.86, 1.0] },
  { normal: [1, 0, 0], corners: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]], tint: [0.9, 0.72, 1.0] },
  { normal: [-1, 0, 0], corners: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]], tint: [0.8, 1.0, 0.78] },
  { normal: [0, 1, 0], corners: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]], tint: [1.0, 0.94, 0.7] },
  { normal: [0, -1, 0], corners: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]], tint: [0.78, 0.9, 0.94] },
];

const buildCubeData = () => {
  const vertices = [];
  const indices = [];
  CUBE_FACES.forEach((face, faceIndex) => {
    face.corners.forEach((corner) => {
      vertices.push(
        corner[0] * 0.72, corner[1] * 0.72, corner[2] * 0.72,
        face.normal[0], face.normal[1], face.normal[2],
        face.tint[0], face.tint[1], face.tint[2],
      );
    });
    const base = faceIndex * 4;
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  });
  return { vertices: new Float32Array(vertices), indices: new Uint16Array(indices) };
};

const compileShader = (gl, type, source) => {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
};

const createProgram = (gl, vertexSource, fragmentSource) => {
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  if (!vertexShader || !fragmentShader) {
    if (vertexShader) gl.deleteShader(vertexShader);
    if (fragmentShader) gl.deleteShader(fragmentShader);
    return null;
  }
  const program = gl.createProgram();
  if (!program) return null;
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);
  gl.deleteShader(vertexShader);
  gl.deleteShader(fragmentShader);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
};

export const initThreeRecipe = (root) => {
  const scope = root || document;
  const figure = scope.querySelector('figure[data-slot="viz"]');
  if (!figure) return null;
  const stage = figure.querySelector("[data-viz-stage]");
  const poster = figure.querySelector("[data-viz-poster]");
  const canvas = figure.querySelector("[data-viz-canvas]");
  const dataNode = figure.querySelector('script[type="application/json"][data-viz-data]');
  const template = figure.querySelector("#viz-dither-glsl");
  if (!stage || !poster || !canvas || !dataNode) return null;
  let dataset = { title: "", unit: "", rows: [] };
  try {
    dataset = JSON.parse(dataNode.textContent || "{}");
  } catch (error) {
    figure.dataset.vizError = "invalid-data";
    return null;
  }
  const rows = Array.isArray(dataset.rows) ? dataset.rows : [];
  const unit = typeof dataset.unit === "string" ? dataset.unit : "";
  const shaderSource = template && template.content ? template.content.textContent || "" : "";
  const liveRegion = figure.querySelector("[data-viz-live]");
  const inspector = figure.querySelector("[data-viz-inspector]");
  const exploreButton = figure.querySelector('[data-viz-action="explore"]');
  const doneButton = figure.querySelector('[data-viz-action="done"]');
  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const themeQuery = window.matchMedia("(prefers-color-scheme: dark)");
  const state = {
    explore: false,
    selected: 0,
    yaw: 0.55,
    pitch: 0.35,
    zoom: 1,
    density: 0.55,
    bayerSize: 4,
    colors: probeColors(),
    reducedMotion: motionQuery.matches,
  };
  let gl = null;
  let program = null;
  let vao = null;
  let indexCount = 0;
  let frameId = 0;
  let firstFrame = false;
  let pendingReveal = false;
  let lost = false;
  let visible = true;
  let dragPointerId = null;
  let lastX = 0;
  let lastY = 0;
  let velocityYaw = 0;
  let velocityPitch = 0;

  const announce = (message) => {
    if (liveRegion) liveRegion.textContent = message;
  };

  const showPoster = (message) => {
    poster.hidden = false;
    canvas.hidden = true;
    figure.dataset.vizState = "poster";
    if (message) announce(message);
  };

  const revealCanvas = () => {
    canvas.hidden = false;
    poster.hidden = true;
    figure.dataset.vizState = "live";
  };

  const selectIndex = (index, reveal = true) => {
    if (rows.length === 0) return;
    const next = (index + rows.length) % rows.length;
    state.selected = next;
    const row = rows[next];
    if (inspector) {
      inspector.textContent = row.label + ": " + row.value + (unit ? " " + unit : "") + " (Bayer " + state.bayerSize + "x" + state.bayerSize + ")";
    }
    const maxValue = Math.max.apply(null, rows.map((item) => Number(item.value) || 0).concat([1]));
    state.density = Math.min(1, Math.max(0.15, Number(row.value) / maxValue));
    figure.querySelectorAll("[data-viz-companion] [data-viz-id], [data-viz-companion] tr").forEach((node) => {
      const id = node.getAttribute("data-viz-id");
      if (id) node.setAttribute("aria-current", id === row.id ? "true" : "false");
    });
    announce("Selected " + row.label + ": " + row.value + (unit ? " " + unit : ""));
    if (reveal) schedule(true);
  };

  const setExplore = (value) => {
    state.explore = Boolean(value);
    stage.dataset.vizMode = state.explore ? "explore" : "orbit";
    if (exploreButton) exploreButton.setAttribute("aria-pressed", state.explore ? "true" : "false");
    if (doneButton) doneButton.hidden = !state.explore;
    if (!state.explore) {
      if (dragPointerId !== null && canvas.releasePointerCapture) {
        canvas.releasePointerCapture(dragPointerId);
      }
      dragPointerId = null;
      velocityYaw = 0;
      velocityPitch = 0;
    }
    announce(
      state.explore
        ? "Explore mode. Drag to orbit, Ctrl or Meta wheel zooms, Done or Escape releases control."
        : "Orbit mode. Page scrolling is preserved.",
    );
    schedule(true);
  };

  const zoomBy = (factor) => {
    state.zoom = Math.min(2.4, Math.max(0.55, state.zoom * factor));
    announce("Zoom " + Math.round(state.zoom * 100) + "%");
    schedule(true);
  };

  const resetView = () => {
    state.yaw = 0.55;
    state.pitch = 0.35;
    state.zoom = 1;
    velocityYaw = 0;
    velocityPitch = 0;
    selectIndex(0);
  };

  const bindControls = () => {
    figure.querySelectorAll("[data-viz-action]").forEach((button) => {
      button.addEventListener("click", () => {
        const action = button.getAttribute("data-viz-action");
        if (action === "explore") setExplore(!state.explore);
        else if (action === "done") setExplore(false);
        else if (action === "zoom-in") zoomBy(1.15);
        else if (action === "zoom-out") zoomBy(0.87);
        else if (action === "reset") resetView();
        else if (action === "prev") selectIndex(state.selected - 1);
        else if (action === "next") selectIndex(state.selected + 1);
      });
    });
    figure.addEventListener("keydown", (event) => {
      const key = event.key;
      if (key === "ArrowLeft") {
        event.preventDefault();
        selectIndex(state.selected - 1);
      } else if (key === "ArrowRight") {
        event.preventDefault();
        selectIndex(state.selected + 1);
      } else if (key === "ArrowUp") {
        event.preventDefault();
        state.pitch = Math.max(-1.2, Math.min(1.2, state.pitch + 0.08));
        schedule(true);
      } else if (key === "ArrowDown") {
        event.preventDefault();
        state.pitch = Math.max(-1.2, Math.min(1.2, state.pitch - 0.08));
        schedule(true);
      } else if (key === "+" || key === "=") {
        event.preventDefault();
        zoomBy(1.15);
      } else if (key === "-" || key === "_") {
        event.preventDefault();
        zoomBy(0.87);
      } else if (key === "r" || key === "R") {
        event.preventDefault();
        resetView();
      } else if (key === "Escape") {
        event.preventDefault();
        setExplore(false);
      }
    });
    stage.addEventListener("pointerdown", (event) => {
      if (!state.explore) return;
      dragPointerId = event.pointerId;
      lastX = event.clientX;
      lastY = event.clientY;
      if (canvas.setPointerCapture) canvas.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    stage.addEventListener("pointermove", (event) => {
      if (!state.explore || dragPointerId !== event.pointerId) return;
      const dx = event.clientX - lastX;
      const dy = event.clientY - lastY;
      lastX = event.clientX;
      lastY = event.clientY;
      state.yaw += dx * 0.01;
      state.pitch = Math.max(-1.2, Math.min(1.2, state.pitch + dy * 0.01));
      velocityYaw = dx * 0.002;
      velocityPitch = dy * 0.002;
      schedule(true);
    });
    const releasePointer = (event) => {
      if (dragPointerId !== null && canvas.releasePointerCapture) {
        canvas.releasePointerCapture(dragPointerId);
      }
      dragPointerId = null;
      if (event) event.preventDefault();
    };
    stage.addEventListener("pointerup", releasePointer);
    stage.addEventListener("pointercancel", releasePointer);
    // Explore-mode scroll guard: ordinary wheel and pinch pass through to the page.
    const onWheel = (event) => {
      if (!state.explore) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 1.1 : 0.9);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
  };

  const setupGeometry = () => {
    if (!gl || !program) return;
    const cube = buildCubeData();
    vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vertexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, cube.vertices, gl.STATIC_DRAW);
    const stride = 9 * 4;
    const aPosition = gl.getAttribLocation(program, "aPosition");
    const aNormal = gl.getAttribLocation(program, "aNormal");
    const aColor = gl.getAttribLocation(program, "aColor");
    if (aPosition >= 0) {
      gl.enableVertexAttribArray(aPosition);
      gl.vertexAttribPointer(aPosition, 3, gl.FLOAT, false, stride, 0);
    }
    if (aNormal >= 0) {
      gl.enableVertexAttribArray(aNormal);
      gl.vertexAttribPointer(aNormal, 3, gl.FLOAT, false, stride, 3 * 4);
    }
    if (aColor >= 0) {
      gl.enableVertexAttribArray(aColor);
      gl.vertexAttribPointer(aColor, 3, gl.FLOAT, false, stride, 6 * 4);
    }
    const indexBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, cube.indices, gl.STATIC_DRAW);
    indexCount = cube.indices.length;
  };

  const resize = () => {
    if (!gl) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round((rect.width || 640) * ratio));
    const height = Math.max(1, Math.round((rect.height || 420) * ratio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, canvas.width, canvas.height);
  };

  const drawFrame = () => {
    if (!gl || !program || lost) return;
    resize();
    const colors = state.colors;
    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(colors.ground[0], colors.ground[1], colors.ground[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(program);
    const aspect = canvas.width / canvas.height || 1;
    const distance = aspect < 1 ? 3.2 / Math.max(aspect, 0.45) : 3.2;
    gl.uniformMatrix4fv(gl.getUniformLocation(program, "uProjection"), false, perspective(0.9, aspect, 0.1, 100));
    gl.uniformMatrix4fv(gl.getUniformLocation(program, "uModel"), false, rotationMatrix(state.yaw, state.pitch, -distance));
    gl.uniform1f(gl.getUniformLocation(program, "uZoom"), state.zoom);
    gl.uniform2f(gl.getUniformLocation(program, "uResolution"), canvas.width, canvas.height);
    gl.uniform1f(gl.getUniformLocation(program, "uDensity"), state.density);
    gl.uniform1f(gl.getUniformLocation(program, "uBayerSize"), state.bayerSize);
    gl.uniform3fv(gl.getUniformLocation(program, "uPalette[0]"), new Float32Array(colors.palette.flat()));
    gl.uniform3f(gl.getUniformLocation(program, "uGround"), colors.ground[0], colors.ground[1], colors.ground[2]);
    gl.uniform3f(gl.getUniformLocation(program, "uInk"), colors.ink[0], colors.ink[1], colors.ink[2]);
    gl.uniform3f(gl.getUniformLocation(program, "uAccent"), colors.accent[0], colors.accent[1], colors.accent[2]);
    gl.bindVertexArray(vao);
    gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_SHORT, 0);
  };

  const tick = () => {
    frameId = 0;
    if (lost || !gl || !program) return;
    const shouldReveal = (!firstFrame && (!state.reducedMotion || pendingReveal)) || pendingReveal;
    if (shouldReveal) revealCanvas();
    drawFrame();
    firstFrame = true;
    pendingReveal = false;
    if (!state.reducedMotion && !document.hidden && visible) {
      if (!state.explore) state.yaw += 0.004;
      else {
        state.yaw += velocityYaw;
        state.pitch = Math.max(-1.2, Math.min(1.2, state.pitch + velocityPitch));
        velocityYaw *= 0.94;
        velocityPitch *= 0.94;
      }
      frameId = requestAnimationFrame(tick);
    }
  };

  const schedule = (reveal) => {
    if (reveal) pendingReveal = true;
    if (lost) return;
    if (!gl || !program) {
      if (reveal) showPoster("WebGL is unavailable. Showing the static poster.");
      return;
    }
    if (!frameId) frameId = requestAnimationFrame(tick);
  };

  const startScene = () => {
    if (lost) return;
    if (!shaderSource) {
      showPoster("The dither shader is missing. Showing the static poster.");
      return;
    }
    gl = canvas.getContext("webgl2", { antialias: true, alpha: false, powerPreference: "low-power" });
    if (!gl) {
      showPoster("WebGL is unavailable. Showing the static poster.");
      return;
    }
    program = createProgram(gl, VERTEX_SHADER_SOURCE, shaderSource);
    if (!program) {
      showPoster("The WebGL scene could not start. Showing the static poster.");
      gl = null;
      return;
    }
    setupGeometry();
    state.colors = probeColors();
    schedule(false);
  };

  const refreshColors = () => {
    state.colors = probeColors();
    figure.dataset.vizTokens = String(state.colors.palette.length);
    schedule(false);
  };

  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    lost = true;
    gl = null;
    program = null;
    vao = null;
    if (frameId) {
      cancelAnimationFrame(frameId);
      frameId = 0;
    }
    showPoster("WebGL context lost. Showing the static poster.");
  });

  canvas.addEventListener("webglcontextrestored", () => {
    lost = false;
    firstFrame = false;
    startScene();
  });

  motionQuery.addEventListener("change", () => {
    state.reducedMotion = motionQuery.matches;
    if (state.reducedMotion) {
      velocityYaw = 0;
      velocityPitch = 0;
      figure.dataset.vizMotion = "reduce";
      schedule(false);
    } else {
      figure.dataset.vizMotion = "full";
      schedule(true);
    }
  });
  themeQuery.addEventListener("change", refreshColors);
  if (document.fonts && document.fonts.addEventListener) {
    document.fonts.addEventListener("loadingdone", refreshColors);
  }
  if (typeof MutationObserver === "function") {
    const observer = new MutationObserver(refreshColors);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class", "data-ui-theme", "data-ui-mode", "data-ui-pack"],
    });
  }
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(() => schedule(false));
    observer.observe(stage);
  }
  if (typeof IntersectionObserver === "function") {
    const observer = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (visible) schedule(false);
    }, { threshold: 0.05 });
    observer.observe(figure);
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) schedule(false);
  });

  bindControls();
  selectIndex(0, false);
  startScene();
  return { setExplore, zoomBy, resetView, selectIndex };
};

if (typeof document !== "undefined") {
  initThreeRecipe(document);
}
`;

const threeIndexHtml = (title: string, pack: VizRecipePack): string => {
  const dataset = jsonForScript({ title, unit: RECIPE_UNIT, rows: RECIPE_ROWS });
  const palette = PACK_PALETTES[pack];
  return `<!doctype html>
<html lang="en" data-ui-pack="${pack}" data-ui-interactive="viz">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="pressbed-ui" content="1 interactive=viz pack=${pack}">
<meta name="theme-color" content="${palette.background[0]}" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="${palette.background[1]}" media="(prefers-color-scheme: dark)">
<title>${htmlEscape(title)}</title>
<style>
${recipeCss(pack)}
</style>
</head>
<body>
<main>
<h1>${htmlEscape(title)}</h1>
<p>Local Three.js recipe for <code>pressbed site put DIR --strict</code>. The SVG poster returns when WebGL is unavailable or loses context.</p>
<figure data-slot="viz" data-viz-id="three-starter" tabindex="0">
<div class="viz-stage" data-viz-stage data-viz-mode="orbit">
<div class="viz-poster" data-viz-poster>${posterSvg(title, RECIPE_ROWS, RECIPE_UNIT)}</div>
<canvas data-viz-canvas hidden width="640" height="420" aria-label="${htmlEscape(title)} interactive dithered scene"></canvas>
</div>
<div class="viz-controls" role="group" aria-label="Scene controls">
<button type="button" data-viz-action="explore" aria-pressed="false">Explore</button>
<button type="button" data-viz-action="done" hidden>Done</button>
<button type="button" data-viz-action="zoom-in">Zoom in</button>
<button type="button" data-viz-action="zoom-out">Zoom out</button>
<button type="button" data-viz-action="reset">Reset</button>
<button type="button" data-viz-action="prev">Previous datum</button>
<button type="button" data-viz-action="next">Next datum</button>
</div>
<div class="viz-inspector" data-viz-inspector aria-live="polite"></div>
<div class="viz-status" data-viz-live aria-live="polite"></div>
<figcaption>${htmlEscape(title)} in ${htmlEscape(RECIPE_UNIT)}. Read the <a href="#dataset">dataset table</a>.</figcaption>
<script type="application/json" data-viz-data>${dataset}</script>
${companionTable(title, RECIPE_ROWS, RECIPE_UNIT)}
<template id="viz-dither-glsl" data-viz-shader>${htmlEscape(DITHER_GLSL)}</template>
</figure>
</main>
<script type="module" src="./scene.js"></script>
</body>
</html>
`;
};

/** Build a self-contained local Three.js `/s/` site recipe. */
export const buildThreeSiteRecipe = (options?: VizRecipeOptions): ReadonlyMap<string, string> => {
  const title = options?.title ?? "Pressbed Three.js starter";
  const pack = options?.pack ?? "studio";
  return new Map([
    ["index.html", threeIndexHtml(title, pack)],
    ["scene.js", THREE_SCENE_JS],
    ["dither.glsl", DITHER_GLSL],
    ["manifest.json", manifestFor("scene.js", THREE_SCENE_JS, "three")],
  ]);
};
