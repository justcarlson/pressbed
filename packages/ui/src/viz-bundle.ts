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
  --viz-up: light-dark(#0B6E4F, #5BD9A6);
  --viz-down: light-dark(#B3261E, #FF8A80);
  --viz-flat: light-dark(#4B5563, #A3ADBA);
  --viz-up-soft: light-dark(#D8F0E6, #143A2C);
  --viz-down-soft: light-dark(#F9DEDC, #4A1F1C);
  --viz-crosshair: light-dark(#3F3F46, #D4D4D8);
  --viz-annotation: light-dark(#6D28D9, #C4B5FD);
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

// Finance workbench recipe.

interface FinanceRawBar {
  readonly date: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
}

interface FinanceBar {
  readonly id: string;
  readonly label: string;
  readonly date: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly value: number;
}

interface FinanceBands {
  readonly middle: ReadonlyArray<number | null>;
  readonly upper: ReadonlyArray<number | null>;
  readonly lower: ReadonlyArray<number | null>;
}

interface FinanceMacd {
  readonly macd: ReadonlyArray<number | null>;
  readonly signal: ReadonlyArray<number | null>;
  readonly histogram: ReadonlyArray<number | null>;
}

const FINANCE_RAW_BARS: ReadonlyArray<FinanceRawBar> = [
  { date: "2026-11-09", open: 182.4, high: 184.65, low: 181.2, close: 183.9, volume: 4_120_000 },
  { date: "2026-11-10", open: 184.05, high: 186.2, low: 183.1, close: 185.55, volume: 4_480_000 },
  { date: "2026-11-11", open: 185.7, high: 187.05, low: 184.45, close: 184.95, volume: 3_960_000 },
  { date: "2026-11-12", open: 184.8, high: 185.4, low: 182.55, close: 183.1, volume: 4_870_000 },
  { date: "2026-11-13", open: 182.95, high: 184.35, low: 181.85, close: 183.6, volume: 4_050_000 },
  { date: "2026-11-16", open: 183.85, high: 186.1, low: 183.2, close: 185.8, volume: 5_210_000 },
  { date: "2026-11-17", open: 186.0, high: 188.45, low: 185.35, close: 187.7, volume: 5_640_000 },
  { date: "2026-11-18", open: 187.55, high: 188.1, low: 185.9, close: 186.45, volume: 4_330_000 },
  { date: "2026-11-19", open: 186.3, high: 187.25, low: 184.75, close: 185.2, volume: 4_110_000 },
  { date: "2026-11-20", open: 185.05, high: 186.65, low: 184.3, close: 186.1, volume: 4_890_000 },
  { date: "2026-11-23", open: 186.4, high: 189.3, low: 186.05, close: 188.85, volume: 6_020_000 },
  { date: "2026-11-24", open: 189.05, high: 191.6, low: 188.4, close: 190.9, volume: 6_450_000 },
  { date: "2026-11-25", open: 190.75, high: 192.2, low: 189.6, close: 191.35, volume: 5_130_000 },
  { date: "2026-11-26", open: 191.2, high: 191.85, low: 189.1, close: 190.05, volume: 3_780_000 },
  { date: "2026-11-27", open: 189.9, high: 191.45, low: 188.95, close: 190.8, volume: 3_640_000 },
  { date: "2026-11-30", open: 191.0, high: 193.15, low: 190.2, close: 192.6, volume: 5_560_000 },
  { date: "2026-12-01", open: 192.8, high: 194.9, low: 192.15, close: 194.2, volume: 6_110_000 },
  { date: "2026-12-02", open: 194.35, high: 195.1, low: 192.4, close: 193.15, volume: 5_020_000 },
  { date: "2026-12-03", open: 193.0, high: 193.9, low: 189.85, close: 190.4, volume: 6_780_000 },
  { date: "2026-12-04", open: 190.25, high: 191.75, low: 189.4, close: 191.2, volume: 5_340_000 },
  { date: "2026-12-07", open: 191.45, high: 193.8, low: 190.9, close: 193.05, volume: 4_950_000 },
  { date: "2026-12-08", open: 193.2, high: 196.4, low: 192.85, close: 195.85, volume: 6_890_000 },
  { date: "2026-12-09", open: 195.7, high: 197.75, low: 195.05, close: 196.9, volume: 6_240_000 },
  { date: "2026-12-10", open: 196.85, high: 198.2, low: 195.4, close: 195.95, volume: 5_470_000 },
  { date: "2026-12-11", open: 195.8, high: 196.3, low: 193.25, close: 194.1, volume: 5_860_000 },
  { date: "2026-12-14", open: 194.25, high: 195.45, low: 193.1, close: 194.95, volume: 4_720_000 },
  { date: "2026-12-15", open: 195.1, high: 198.05, low: 194.7, close: 197.5, volume: 6_520_000 },
  { date: "2026-12-16", open: 197.65, high: 199.1, low: 196.8, close: 198.25, volume: 5_880_000 },
  { date: "2026-12-17", open: 198.1, high: 199.45, low: 196.35, close: 197.05, volume: 5_010_000 },
  { date: "2026-12-18", open: 197.0, high: 201.3, low: 196.75, close: 200.6, volume: 7_340_000 },
];

const FINANCE_UNIT = "USD";
const FINANCE_MONTHS = [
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
];

const financeDayLabel = (date: string): string => {
  const parts = date.split("-");
  const month = Number(parts[1] ?? "1");
  const day = Number(parts[2] ?? "1");
  return `${FINANCE_MONTHS[month - 1] ?? parts[1] ?? ""} ${day}`;
};

const FINANCE_ROWS: ReadonlyArray<FinanceBar> = FINANCE_RAW_BARS.map((bar, index) => ({
  id: `bar-${String(index + 1).padStart(2, "0")}`,
  label: financeDayLabel(bar.date),
  date: bar.date,
  open: bar.open,
  high: bar.high,
  low: bar.low,
  close: bar.close,
  volume: bar.volume,
  value: bar.close,
}));

const FINANCE_VIEW = {
  width: 960,
  height: 640,
  left: 64,
  right: 948,
  priceTop: 48,
  priceBottom: 356,
  volumeTop: 380,
  volumeBottom: 462,
  rsiTop: 486,
  rsiBottom: 590,
} as const;

const smaSeries = (values: ReadonlyArray<number>, period: number): ReadonlyArray<number | null> => {
  const output: Array<number | null> = [];
  let sum = 0;
  values.forEach((value, index) => {
    sum += value;
    if (index >= period) sum -= values[index - period] ?? 0;
    output.push(index >= period - 1 ? sum / period : null);
  });
  return output;
};

const bollingerSeries = (
  values: ReadonlyArray<number>,
  period: number,
  multiplier: number,
): FinanceBands => {
  const middle = smaSeries(values, period);
  const upper: Array<number | null> = [];
  const lower: Array<number | null> = [];
  values.forEach((_, index) => {
    const mean = middle[index] ?? null;
    if (mean === null) {
      upper.push(null);
      lower.push(null);
      return;
    }
    let variance = 0;
    for (let cursor = index - period + 1; cursor <= index; cursor += 1) {
      const difference = (values[cursor] ?? mean) - mean;
      variance += difference * difference;
    }
    const deviation = Math.sqrt(variance / period);
    upper.push(mean + multiplier * deviation);
    lower.push(mean - multiplier * deviation);
  });
  return { middle, upper, lower };
};

const rsiSeries = (values: ReadonlyArray<number>, period: number): ReadonlyArray<number | null> => {
  const output: Array<number | null> = [];
  let averageGain = 0;
  let averageLoss = 0;
  let previous = values[0] ?? 0;
  values.forEach((value, index) => {
    if (index === 0) {
      output.push(null);
      return;
    }
    const change = value - previous;
    previous = value;
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);
    if (index <= period) {
      averageGain += gain;
      averageLoss += loss;
      if (index < period) {
        output.push(null);
        return;
      }
      averageGain /= period;
      averageLoss /= period;
    } else {
      averageGain = (averageGain * (period - 1) + gain) / period;
      averageLoss = (averageLoss * (period - 1) + loss) / period;
    }
    if (averageLoss === 0) {
      output.push(averageGain === 0 ? 50 : 100);
      return;
    }
    output.push(100 - 100 / (1 + averageGain / averageLoss));
  });
  return output;
};

const emaSeries = (values: ReadonlyArray<number>, period: number): ReadonlyArray<number | null> => {
  const output: Array<number | null> = [];
  const alpha = 2 / (period + 1);
  let current: number | null = null;
  values.forEach((value, index) => {
    if (index < period - 1) {
      output.push(null);
      return;
    }
    if (current === null) {
      let seed = 0;
      for (let cursor = index - period + 1; cursor <= index; cursor += 1) {
        seed += values[cursor] ?? 0;
      }
      current = seed / period;
      output.push(current);
      return;
    }
    current = value * alpha + current * (1 - alpha);
    output.push(current);
  });
  return output;
};

const macdSeries = (values: ReadonlyArray<number>): FinanceMacd => {
  const fast = emaSeries(values, 12);
  const slow = emaSeries(values, 26);
  const macd = values.map((_, index) => {
    const fastValue = fast[index] ?? null;
    const slowValue = slow[index] ?? null;
    if (fastValue === null || slowValue === null) return null;
    return fastValue - slowValue;
  });
  const validIndexes: Array<number> = [];
  macd.forEach((value, index) => {
    if (value !== null) validIndexes.push(index);
  });
  const validValues = validIndexes.map((index) => macd[index] ?? 0);
  const signalValues = emaSeries(validValues, 9);
  const signal: Array<number | null> = values.map(() => null);
  validIndexes.forEach((index, position) => {
    signal[index] = signalValues[position] ?? null;
  });
  const histogram = values.map((_, index) => {
    const macdValue = macd[index] ?? null;
    const signalValue = signal[index] ?? null;
    if (macdValue === null || signalValue === null) return null;
    return macdValue - signalValue;
  });
  return { macd, signal, histogram };
};

const financeIndicators = (rows: ReadonlyArray<FinanceBar>) => {
  const closes = rows.map((row) => row.close);
  return {
    sma20: smaSeries(closes, 20),
    bands: bollingerSeries(closes, 20, 2),
    rsi14: rsiSeries(closes, 14),
    macd: macdSeries(closes),
  };
};

const formatSignedFixed = (value: number, digits = 2): string =>
  `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;

const formatOptionalFixed = (value: number | null | undefined, digits = 2): string =>
  typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "—";

const formatCompactVolume = (volume: number): string => {
  if (!Number.isFinite(volume)) return "—";
  if (volume >= 1_000_000_000) return `${(volume / 1_000_000_000).toFixed(2)}B`;
  if (volume >= 1_000_000) return `${(volume / 1_000_000).toFixed(2)}M`;
  if (volume >= 1_000) return `${(volume / 1_000).toFixed(1)}K`;
  return String(Math.round(volume));
};

const financeLinePoints = (
  values: ReadonlyArray<number | null>,
  xFor: (index: number) => number,
  yFor: (value: number) => number,
): string => {
  const points: Array<string> = [];
  values.forEach((value, index) => {
    if (value !== null && Number.isFinite(value)) {
      points.push(`${xFor(index).toFixed(1)},${yFor(value).toFixed(1)}`);
    }
  });
  return points.join(" ");
};

const financePosterSvg = (title: string, rows: ReadonlyArray<FinanceBar>, unit: string): string => {
  const {
    width,
    height,
    left,
    right,
    priceTop,
    priceBottom,
    volumeTop,
    volumeBottom,
    rsiTop,
    rsiBottom,
  } = FINANCE_VIEW;
  const plotWidth = right - left;
  const count = Math.max(1, rows.length);
  const slot = plotWidth / count;
  const xCenter = (index: number): number => left + slot * (index + 0.5);
  const indicators = financeIndicators(rows);
  const lows = rows.map((row) => row.low);
  const highs = rows.map((row) => row.high);
  const priceScale = niceScale(
    rows.length > 0 ? Math.min(...lows) : 0,
    rows.length > 0 ? Math.max(...highs) : 1,
  );
  const priceSpan = Math.max(1e-9, priceScale.max - priceScale.min);
  const yPrice = (value: number): number =>
    priceBottom - ((value - priceScale.min) / priceSpan) * (priceBottom - priceTop);
  const maxVolume = Math.max(1, ...rows.map((row) => row.volume));
  const yVolume = (volume: number): number =>
    volumeBottom - (volume / maxVolume) * (volumeBottom - volumeTop);
  const yRsi = (value: number): number => rsiBottom - (value / 100) * (rsiBottom - rsiTop);

  const tracks =
    `<rect data-viz-track x="${left}" y="${priceTop}" width="${plotWidth}" height="${priceBottom - priceTop}" fill="var(--viz-track)"/>` +
    `<rect data-viz-track x="${left}" y="${volumeTop}" width="${plotWidth}" height="${volumeBottom - volumeTop}" fill="var(--viz-track)"/>` +
    `<rect data-viz-track x="${left}" y="${rsiTop}" width="${plotWidth}" height="${rsiBottom - rsiTop}" fill="var(--viz-track)"/>` +
    `<line data-viz-axis x1="${left}" x2="${left}" y1="${priceTop}" y2="${rsiBottom}" stroke="var(--viz-axis)"/>`;

  const priceGrid = priceScale.ticks
    .map((tick) => {
      const y = yPrice(tick).toFixed(1);
      return `<line data-viz-grid x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="var(--viz-grid)" pointer-events="none"/><text data-viz-tick x="${left - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" font-size="11">${tick.toFixed(2)}</text>`;
    })
    .join("");

  const candles = rows
    .map((row, index) => {
      const x = xCenter(index);
      const up = row.close >= row.open;
      const color = up ? "var(--viz-up)" : "var(--viz-down)";
      const fill = up ? "none" : "var(--viz-down)";
      const wickTop = yPrice(row.high).toFixed(1);
      const wickBottom = yPrice(row.low).toFixed(1);
      const bodyTop = yPrice(Math.max(row.open, row.close));
      const bodyBottom = yPrice(Math.min(row.open, row.close));
      const bodyHeight = Math.max(1, bodyBottom - bodyTop);
      const bodyWidth = Math.max(2, Math.min(18, slot * 0.62));
      const label = `${row.label} ${row.date}: O ${row.open.toFixed(2)} H ${row.high.toFixed(2)} L ${row.low.toFixed(2)} C ${row.close.toFixed(2)}`;
      return `<g data-viz-candle data-viz-id="${htmlEscape(row.id)}" data-viz-direction="${up ? "up" : "down"}"><title>${htmlEscape(label)}</title><line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${wickTop}" y2="${wickBottom}" stroke="${color}" stroke-width="1.2"/><rect x="${(x - bodyWidth / 2).toFixed(1)}" y="${bodyTop.toFixed(1)}" width="${bodyWidth.toFixed(1)}" height="${bodyHeight.toFixed(1)}" fill="${fill}" stroke="${color}" stroke-width="1.2"/></g>`;
    })
    .join("");

  const smaPoints = financeLinePoints(indicators.sma20, xCenter, yPrice);
  const smaLine =
    smaPoints.length > 0
      ? `<polyline data-viz-overlay="sma" points="${smaPoints}" fill="none" stroke="var(--viz-1)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`
      : "";
  const upperPoints = financeLinePoints(indicators.bands.upper, xCenter, yPrice);
  const lowerPoints = financeLinePoints(indicators.bands.lower, xCenter, yPrice);
  const bollinger =
    upperPoints.length > 0 && lowerPoints.length > 0
      ? `<polyline data-viz-overlay="bollinger" points="${upperPoints}" fill="none" stroke="var(--viz-3)" stroke-width="1.2" stroke-dasharray="4 3" stroke-linejoin="round"/><polyline data-viz-overlay="bollinger" points="${lowerPoints}" fill="none" stroke="var(--viz-3)" stroke-width="1.2" stroke-dasharray="4 3" stroke-linejoin="round"/>`
      : "";

  const volumeBars = rows
    .map((row, index) => {
      const x = xCenter(index);
      const y = yVolume(row.volume);
      const barWidth = Math.max(1.5, Math.min(14, slot * 0.55));
      const up = row.close >= row.open;
      const fill = up ? "var(--viz-up-soft)" : "var(--viz-down-soft)";
      return `<rect data-viz-volume-bar x="${(x - barWidth / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${Math.max(1, volumeBottom - y).toFixed(1)}" fill="${fill}"/>`;
    })
    .join("");

  const rsiPoints = financeLinePoints(indicators.rsi14, xCenter, yRsi);
  const rsiLine =
    rsiPoints.length > 0
      ? `<polyline data-viz-overlay="rsi" points="${rsiPoints}" fill="none" stroke="var(--viz-annotation)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`
      : "";
  const rsiGuides = [70, 50, 30]
    .map((value) => {
      const y = yRsi(value).toFixed(1);
      const dash = value === 50 ? "" : ' stroke-dasharray="4 3"';
      return `<line data-viz-grid x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="var(--viz-grid)"${dash} pointer-events="none"/><text data-viz-tick x="${left - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" font-size="11">${value}</text>`;
    })
    .join("");

  const tickStep = Math.max(1, Math.ceil(count / 5));
  const xTicks = rows
    .map((row, index) => {
      const visible = index === 0 || index % tickStep === 0 || index === rows.length - 1;
      if (!visible) return "";
      return `<text data-viz-tick x="${xCenter(index).toFixed(1)}" y="${rsiBottom + 22}" text-anchor="middle" font-size="11">${htmlEscape(row.label)}</text>`;
    })
    .join("");

  const paneLabels =
    `<text x="${left}" y="${priceTop - 12}" font-size="12" font-weight="600">Price (${htmlEscape(unit)}) · SMA 20 · Bollinger 20,2</text>` +
    `<text x="${left}" y="${volumeTop - 10}" font-size="12" font-weight="600">Volume</text>` +
    `<text x="${left}" y="${rsiTop - 10}" font-size="12" font-weight="600">RSI 14</text>`;

  return `<svg data-viz-poster="1" viewBox="0 0 ${width} ${height}" role="group" aria-labelledby="finance-poster-title"><title id="finance-poster-title">${htmlEscape(title)} — price, volume and RSI</title>${tracks}<rect data-viz-axis x="${left}" y="${rsiBottom}" width="${plotWidth}" height="1" fill="var(--viz-axis)"/>${paneLabels}${priceGrid}${candles}${smaLine}${bollinger}${volumeBars}${rsiGuides}${rsiLine}${xTicks}</svg>`;
};

const financeCompanionTable = (
  title: string,
  rows: ReadonlyArray<FinanceBar>,
  unit: string,
): string => {
  const indicators = financeIndicators(rows);
  const body = rows
    .map((row, index) => {
      const previousClose = index > 0 ? (rows[index - 1]?.close ?? row.open) : row.open;
      const change = row.close - previousClose;
      const rsi = indicators.rsi14[index] ?? null;
      const macd = indicators.macd.macd[index] ?? null;
      return `<tr data-viz-id="${htmlEscape(row.id)}"><th scope="row">${htmlEscape(row.label)}</th><td data-align="end">${htmlEscape(row.date)}</td><td data-align="end">${row.open.toFixed(2)}</td><td data-align="end">${row.high.toFixed(2)}</td><td data-align="end">${row.low.toFixed(2)}</td><td data-align="end">${row.close.toFixed(2)}</td><td data-align="end">${formatSignedFixed(change)}</td><td data-align="end">${formatCompactVolume(row.volume)}</td><td data-align="end">${formatOptionalFixed(rsi)}</td><td data-align="end">${formatOptionalFixed(macd)}</td></tr>`;
    })
    .join("");
  const head = `<tr><th scope="col">Session</th><th scope="col">Date</th><th scope="col" data-align="end">Open</th><th scope="col" data-align="end">High</th><th scope="col" data-align="end">Low</th><th scope="col" data-align="end">Close</th><th scope="col" data-align="end">Change</th><th scope="col" data-align="end">Volume</th><th scope="col" data-align="end">RSI 14</th><th scope="col" data-align="end">MACD</th></tr>`;
  return `<details data-viz-table><summary>Data table</summary><div data-viz-companion-wrap tabindex="0" role="region" aria-label="Finance workbench data"><table data-viz-companion id="dataset"><caption>${htmlEscape(title)} dataset (${htmlEscape(unit)}, ${rows.length} sessions)</caption><thead>${head}</thead><tbody>${body}</tbody></table></div></details>`;
};

const FINANCE_CSS = `figure[data-viz-id="finance-workbench"] .viz-poster svg { max-width: 100%; margin-inline: 0; }
.finance-hud {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem 1.25rem;
  margin: 0 0 0.75rem;
  padding: 0.6rem 0.85rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--background);
  font-variant-numeric: tabular-nums;
}
.finance-hud-item { display: grid; gap: 0.05rem; }
.finance-hud dt {
  margin: 0;
  color: var(--muted-foreground);
  font-size: 0.7rem;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.finance-hud dd { margin: 0; font-size: 0.9rem; font-weight: 600; }
.finance-controls { gap: 0.75rem 1rem; }
.finance-group { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; }
.finance-group-label {
  margin-right: 0.2rem;
  color: var(--muted-foreground);
  font-size: 0.72rem;
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}
.finance-controls button { min-height: 44px; font-variant-numeric: tabular-nums; }
.finance-stage { cursor: crosshair; }
.finance-stage[data-viz-mode="explore"] { cursor: grab; }
.finance-stage[data-viz-mode="explore"]:active { cursor: grabbing; }
.finance-live[hidden] { display: none; }
.finance-live svg { display: block; width: 100%; height: auto; }
.finance-live text { font-variant-numeric: tabular-nums; }
[data-viz-readout="change"][data-direction="up"] { color: var(--viz-up); }
[data-viz-readout="change"][data-direction="down"] { color: var(--viz-down); }
[data-viz-readout="change"][data-direction="flat"] { color: var(--viz-flat); }
@media print {
  :root { color-scheme: light; }
  .finance-live { display: none !important; }
  .viz-poster[hidden] { display: block !important; }
  .finance-hud { break-inside: avoid; }
}`;

const financeIndexHtml = (title: string, pack: VizRecipePack): string => {
  const dataset = jsonForScript({ title, unit: FINANCE_UNIT, rows: FINANCE_ROWS });
  const palette = PACK_PALETTES[pack];
  const indicators = financeIndicators(FINANCE_ROWS);
  const lastIndex = FINANCE_ROWS.length - 1;
  const last = FINANCE_ROWS[lastIndex] ?? {
    id: "",
    label: "",
    date: "",
    open: 0,
    high: 0,
    low: 0,
    close: 0,
    volume: 0,
    value: 0,
  };
  const previousClose = FINANCE_ROWS[lastIndex - 1]?.close ?? last.open;
  const change = last.close - previousClose;
  const pct = previousClose === 0 ? 0 : (change / previousClose) * 100;
  const direction = change > 0 ? "up" : change < 0 ? "down" : "flat";
  const changeText = `${formatSignedFixed(change)} (${formatSignedFixed(pct)}%)`;
  const rsiText = formatOptionalFixed(indicators.rsi14[lastIndex] ?? null);
  const macdText = formatOptionalFixed(indicators.macd.macd[lastIndex] ?? null);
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
${FINANCE_CSS}
</style>
</head>
<body>
<main>
<h1>${htmlEscape(title)}</h1>
<p>Local finance workbench for <code>pressbed site put DIR --strict</code>. The static poster stays legible with scripts blocked; the module adds live tokens, timeframes and explore controls.</p>
<figure class="finance-figure" data-slot="viz" data-viz-id="finance-workbench" tabindex="0" aria-label="${htmlEscape(title)} finance workbench">
<dl class="finance-hud" data-viz-hud aria-label="Selected session readout">
<div class="finance-hud-item"><dt>Date</dt><dd data-viz-readout="date">${htmlEscape(last.date)}</dd></div>
<div class="finance-hud-item"><dt>O/H/L/C</dt><dd data-viz-readout="ohlc">${last.open.toFixed(2)} / ${last.high.toFixed(2)} / ${last.low.toFixed(2)} / ${last.close.toFixed(2)}</dd></div>
<div class="finance-hud-item"><dt>Change</dt><dd data-viz-readout="change" data-direction="${direction}">${changeText}</dd></div>
<div class="finance-hud-item"><dt>Volume</dt><dd data-viz-readout="volume">${formatCompactVolume(last.volume)}</dd></div>
<div class="finance-hud-item"><dt>RSI 14</dt><dd data-viz-readout="rsi">${rsiText}</dd></div>
<div class="finance-hud-item"><dt>MACD</dt><dd data-viz-readout="macd">${macdText}</dd></div>
</dl>
<div class="viz-toolbar finance-controls" role="group" aria-label="Workbench controls">
<div class="finance-group" role="group" aria-label="Timeframe">
<span class="finance-group-label" aria-hidden="true">Timeframe</span>
<button type="button" data-viz-action="timeframe" data-viz-value="1M" aria-pressed="false">1M</button>
<button type="button" data-viz-action="timeframe" data-viz-value="3M" aria-pressed="false">3M</button>
<button type="button" data-viz-action="timeframe" data-viz-value="ALL" aria-pressed="true">ALL</button>
</div>
<div class="finance-group" role="group" aria-label="View mode">
<button type="button" data-viz-action="explore" aria-pressed="false">Explore</button>
<button type="button" data-viz-action="done" hidden>Done</button>
<button type="button" data-viz-action="reset" hidden>Reset view</button>
</div>
<div class="finance-group" role="group" aria-label="Price scale">
<span class="finance-group-label" aria-hidden="true">Scale</span>
<button type="button" data-viz-action="scale" data-viz-value="linear" aria-pressed="true">Linear</button>
<button type="button" data-viz-action="scale" data-viz-value="log" aria-pressed="false">Log</button>
</div>
<div class="finance-group" role="group" aria-label="Color palette">
<span class="finance-group-label" aria-hidden="true">Palette</span>
<button type="button" data-viz-action="palette" data-viz-value="classic" aria-pressed="true">Classic</button>
<button type="button" data-viz-action="palette" data-viz-value="cb-safe" aria-pressed="false">CB-Safe</button>
</div>
<div class="finance-group" role="group" aria-label="Overlays">
<span class="finance-group-label" aria-hidden="true">Overlays</span>
<button type="button" data-viz-action="overlay" data-viz-value="sma" aria-pressed="true">SMA 20</button>
<button type="button" data-viz-action="overlay" data-viz-value="bollinger" aria-pressed="false">Bollinger</button>
</div>
</div>
<div class="viz-stage finance-stage" data-viz-stage data-viz-mode="chart">
<div class="viz-poster" data-viz-poster>${financePosterSvg(title, FINANCE_ROWS, FINANCE_UNIT)}</div>
<div class="finance-live" data-viz-live-stage hidden></div>
</div>
<div class="viz-status" data-viz-status data-viz-live aria-live="polite"></div>
<figcaption>${htmlEscape(title)} in ${htmlEscape(FINANCE_UNIT)} across ${FINANCE_ROWS.length} sessions with candlesticks, volume and RSI. Read the <a href="#dataset">dataset table</a>.</figcaption>
<script type="application/json" data-viz-data>${dataset}</script>
${financeCompanionTable(title, FINANCE_ROWS, FINANCE_UNIT)}
</figure>
</main>
<script type="module" src="./workbench.js"></script>
</body>
</html>
`;
};

const FINANCE_WORKBENCH_JS = `// Pressbed finance workbench local /s/ site module.
// Local ES module: zero network requests, live CSS token probe, reduced-motion and print poster support.
export const renderer = "finance-workbench";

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
const FALLBACK_SERIES = [
  "#0072B2",
  "#D9480F",
  "#009E73",
  "#CC79A7",
  "#E69F00",
  "#56B4E9",
  "#323232",
  "#8A6E00",
];
const VIEW = {
  width: 960,
  height: 640,
  left: 64,
  right: 948,
  priceTop: 48,
  priceBottom: 356,
  volumeTop: 380,
  volumeBottom: 462,
  rsiTop: 486,
  rsiBottom: 590,
};

const escapeHtml = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const probeColorExpression = (expression, fallback) => {
  if (typeof document === "undefined") return fallback;
  const host = document.createElement("span");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
  host.style.color = expression;
  (document.body || document.documentElement).appendChild(host);
  const resolved = getComputedStyle(host).color;
  host.remove();
  return resolved || fallback;
};

const probeToken = (name, fallback) => {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const expression = raw ? "var(" + name + ", " + fallback + ")" : fallback;
  return probeColorExpression(expression, fallback);
};

const readBaseColors = () => ({
  up: probeToken("--viz-up", "#0B6E4F"),
  down: probeToken("--viz-down", "#B3261E"),
  flat: probeToken("--viz-flat", "#4B5563"),
  upSoft: probeToken("--viz-up-soft", "#D8F0E6"),
  downSoft: probeToken("--viz-down-soft", "#F9DEDC"),
  crosshair: probeToken("--viz-crosshair", "#3F3F46"),
  annotation: probeToken("--viz-annotation", "#6D28D9"),
  background: probeToken("--background", "#FFFFFF"),
  foreground: probeToken("--foreground", "#111111"),
  series: TOKEN_NAMES.map((name, index) => probeToken(name, FALLBACK_SERIES[index] || "#808080")),
});

const readCbSafe = () => ({
  up: probeColorExpression("light-dark(#0072B2, #56B4E9)", "#0072B2"),
  down: probeColorExpression("light-dark(#D55E00, #FF9A5C)", "#D55E00"),
  flat: probeColorExpression("light-dark(#4B5563, #A3ADBA)", "#4B5563"),
  upSoft: probeColorExpression("light-dark(#D6EAF7, #12364D)", "#D6EAF7"),
  downSoft: probeColorExpression("light-dark(#FBE3D2, #4A2412)", "#FBE3D2"),
});

const smaSeries = (values, period) => {
  const output = [];
  let sum = 0;
  values.forEach((value, index) => {
    sum += value;
    if (index >= period) sum -= values[index - period] || 0;
    output.push(index >= period - 1 ? sum / period : null);
  });
  return output;
};

const bollingerSeries = (values, period, multiplier) => {
  const middle = smaSeries(values, period);
  const upper = [];
  const lower = [];
  values.forEach((_, index) => {
    const mean = middle[index];
    if (typeof mean !== "number") {
      upper.push(null);
      lower.push(null);
      return;
    }
    let variance = 0;
    for (let cursor = index - period + 1; cursor <= index; cursor += 1) {
      const difference = (values[cursor] || mean) - mean;
      variance += difference * difference;
    }
    const deviation = Math.sqrt(variance / period);
    upper.push(mean + multiplier * deviation);
    lower.push(mean - multiplier * deviation);
  });
  return { middle, upper, lower };
};

const rsiSeries = (values, period) => {
  const output = [];
  let averageGain = 0;
  let averageLoss = 0;
  let previous = values[0] || 0;
  values.forEach((value, index) => {
    if (index === 0) {
      output.push(null);
      return;
    }
    const change = value - previous;
    previous = value;
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);
    if (index <= period) {
      averageGain += gain;
      averageLoss += loss;
      if (index < period) {
        output.push(null);
        return;
      }
      averageGain /= period;
      averageLoss /= period;
    } else {
      averageGain = (averageGain * (period - 1) + gain) / period;
      averageLoss = (averageLoss * (period - 1) + loss) / period;
    }
    if (averageLoss === 0) {
      output.push(averageGain === 0 ? 50 : 100);
      return;
    }
    output.push(100 - 100 / (1 + averageGain / averageLoss));
  });
  return output;
};

const emaSeries = (values, period) => {
  const output = [];
  const alpha = 2 / (period + 1);
  let current = null;
  values.forEach((value, index) => {
    if (index < period - 1) {
      output.push(null);
      return;
    }
    if (current === null) {
      let seed = 0;
      for (let cursor = index - period + 1; cursor <= index; cursor += 1) {
        seed += values[cursor] || 0;
      }
      current = seed / period;
      output.push(current);
      return;
    }
    current = value * alpha + current * (1 - alpha);
    output.push(current);
  });
  return output;
};

const macdSeries = (values) => {
  const fast = emaSeries(values, 12);
  const slow = emaSeries(values, 26);
  const macd = values.map((_, index) => {
    const fastValue = fast[index];
    const slowValue = slow[index];
    if (typeof fastValue !== "number" || typeof slowValue !== "number") return null;
    return fastValue - slowValue;
  });
  const validIndexes = [];
  macd.forEach((value, index) => {
    if (typeof value === "number") validIndexes.push(index);
  });
  const validValues = validIndexes.map((index) => macd[index] || 0);
  const signalValues = emaSeries(validValues, 9);
  const signal = values.map(() => null);
  validIndexes.forEach((index, position) => {
    signal[index] = typeof signalValues[position] === "number" ? signalValues[position] : null;
  });
  const histogram = values.map((_, index) => {
    const macdValue = macd[index];
    const signalValue = signal[index];
    if (typeof macdValue !== "number" || typeof signalValue !== "number") return null;
    return macdValue - signalValue;
  });
  return { macd, signal, histogram };
};

const formatFixed = (value, digits) =>
  Number.isFinite(value) ? value.toFixed(digits) : "—";

const formatSigned = (value, digits) =>
  Number.isFinite(value) ? (value > 0 ? "+" : "") + value.toFixed(digits) : "—";

const formatOptional = (value, digits) =>
  typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "—";

const formatVolume = (volume) => {
  if (!Number.isFinite(volume)) return "—";
  if (volume >= 1000000000) return (volume / 1000000000).toFixed(2) + "B";
  if (volume >= 1000000) return (volume / 1000000).toFixed(2) + "M";
  if (volume >= 1000) return (volume / 1000).toFixed(1) + "K";
  return String(Math.round(volume));
};

const niceTicks = (low, high, count) => {
  if (!(high > low)) return [low];
  const raw = (high - low) / Math.max(1, count);
  const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
  const normalized = raw / magnitude;
  const step =
    (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10) *
    magnitude;
  const start = Math.ceil(low / step) * step;
  const ticks = [];
  for (let value = start; value <= high + step * 1e-9; value += step) {
    ticks.push(Number(value.toFixed(6)));
  }
  return ticks.length > 0 ? ticks : [low, high];
};

export const initFinanceWorkbench = (root) => {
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
  const rawRows = Array.isArray(dataset.rows) ? dataset.rows : [];
  const rows = rawRows
    .map((row, index) => ({
      id: typeof row.id === "string" ? row.id : "bar-" + (index + 1),
      label: typeof row.label === "string" ? row.label : String(row.date || ""),
      date: typeof row.date === "string" ? row.date : String(row.label || ""),
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      volume: Number(row.volume),
    }))
    .filter(
      (row) =>
        Number.isFinite(row.open) &&
        Number.isFinite(row.high) &&
        Number.isFinite(row.low) &&
        Number.isFinite(row.close),
    );
  if (rows.length === 0) {
    figure.dataset.vizError = "empty-data";
    return null;
  }
  const unit = typeof dataset.unit === "string" ? dataset.unit : "";
  const stage = figure.querySelector("[data-viz-stage]");
  const poster = figure.querySelector("[data-viz-poster]");
  const liveStage = figure.querySelector("[data-viz-live-stage]");
  const liveRegion = figure.querySelector("[data-viz-live]");
  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const themeQuery = window.matchMedia("(prefers-color-scheme: dark)");

  const closes = rows.map((row) => Number(row.close));
  const sma20 = smaSeries(closes, 20);
  const bands = bollingerSeries(closes, 20, 2);
  const rsi14 = rsiSeries(closes, 14);
  const macd = macdSeries(closes);
  const state = {
    timeframe: "ALL",
    scale: "linear",
    palette: "classic",
    overlays: { sma: true, bollinger: false },
    explore: false,
    selected: rows.length - 1,
    zoom: 1,
    pan: 0,
    colors: readBaseColors(),
    reducedMotion: motionQuery.matches,
  };
  let pendingFrame = 0;
  let dragPointerId = null;
  let dragStartX = 0;
  let dragStartPan = 0;

  // Announce readout changes to the figure's aria-live="polite" region.
  const announce = (message) => {
    if (liveRegion) liveRegion.textContent = message;
  };

  const timeframeStart = (timeframe) => {
    if (timeframe === "1M") return Math.max(0, rows.length - 22);
    if (timeframe === "3M") return Math.max(0, rows.length - 63);
    return 0;
  };

  const currentWindow = () => {
    const base = timeframeStart(state.timeframe);
    const filteredCount = rows.length - base;
    const zoom = Math.max(1, Math.min(8, state.zoom));
    const span = Math.max(Math.min(6, filteredCount), Math.round(filteredCount / zoom));
    const maxPan = Math.max(0, filteredCount - span);
    const pan = Math.max(0, Math.min(maxPan, Math.round(state.pan)));
    state.pan = pan;
    return {
      base,
      start: base + (filteredCount - span - pan),
      end: base + (filteredCount - pan),
      span,
      filteredCount,
      maxPan,
    };
  };

  const rowSummary = (index) => {
    const row = rows[index];
    if (!row) return "";
    const previous = index > 0 && rows[index - 1] ? rows[index - 1].close : row.open;
    const change = row.close - previous;
    const pct = previous === 0 ? 0 : (change / previous) * 100;
    return (
      row.date +
      ". Open " +
      formatFixed(row.open, 2) +
      ", high " +
      formatFixed(row.high, 2) +
      ", low " +
      formatFixed(row.low, 2) +
      ", close " +
      formatFixed(row.close, 2) +
      ", change " +
      formatSigned(change, 2) +
      " (" +
      formatSigned(pct, 2) +
      "%), volume " +
      formatVolume(row.volume) +
      ", RSI 14 " +
      formatOptional(rsi14[index], 2) +
      ", MACD " +
      formatOptional(macd.macd[index], 2) +
      "."
    );
  };

  const announceRow = (index) => {
    const summary = rowSummary(index);
    if (summary) announce(summary);
  };

  const readoutNode = (name) => figure.querySelector('[data-viz-readout="' + name + '"]');
  const setReadout = (name, text) => {
    const node = readoutNode(name);
    if (node) node.textContent = text;
  };

  const updateHud = (palette) => {
    const index = Math.max(0, Math.min(rows.length - 1, state.selected));
    const row = rows[index];
    if (!row) return;
    const previous = index > 0 && rows[index - 1] ? rows[index - 1].close : row.open;
    const change = row.close - previous;
    const pct = previous === 0 ? 0 : (change / previous) * 100;
    const direction = change > 0 ? "up" : change < 0 ? "down" : "flat";
    setReadout("date", row.date);
    setReadout(
      "ohlc",
      formatFixed(row.open, 2) +
        " / " +
        formatFixed(row.high, 2) +
        " / " +
        formatFixed(row.low, 2) +
        " / " +
        formatFixed(row.close, 2),
    );
    const changeNode = readoutNode("change");
    if (changeNode) {
      changeNode.textContent = formatSigned(change, 2) + " (" + formatSigned(pct, 2) + "%)";
      changeNode.dataset.direction = direction;
      changeNode.style.color =
        direction === "up" ? palette.up : direction === "down" ? palette.down : palette.flat;
    }
    setReadout("volume", formatVolume(row.volume));
    setReadout("rsi", formatOptional(rsi14[index], 2));
    setReadout("macd", formatOptional(macd.macd[index], 2));
  };

  const render = () => {
    if (!liveStage) return;
    const baseColors = state.colors;
    const cbSafe = state.palette === "cb-safe" ? readCbSafe() : null;
    const palette = cbSafe ? { ...baseColors, ...cbSafe } : baseColors;
    const win = currentWindow();
    if (state.selected < win.start || state.selected >= win.end) state.selected = win.end - 1;
    const count = win.end - win.start;
    const plotWidth = VIEW.right - VIEW.left;
    const slot = plotWidth / Math.max(1, count);
    const xCenter = (offset) => VIEW.left + slot * (offset + 0.5);
    const visibleIndexes = [];
    for (let index = win.start; index < win.end; index += 1) visibleIndexes.push(index);

    let minPrice = Infinity;
    let maxPrice = -Infinity;
    visibleIndexes.forEach((index) => {
      const row = rows[index];
      if (!row) return;
      minPrice = Math.min(minPrice, row.low);
      maxPrice = Math.max(maxPrice, row.high);
      if (state.overlays.sma) {
        const smaValue = sma20[index];
        if (typeof smaValue === "number") {
          minPrice = Math.min(minPrice, smaValue);
          maxPrice = Math.max(maxPrice, smaValue);
        }
      }
      if (state.overlays.bollinger) {
        const upperValue = bands.upper[index];
        const lowerValue = bands.lower[index];
        if (typeof upperValue === "number") maxPrice = Math.max(maxPrice, upperValue);
        if (typeof lowerValue === "number") minPrice = Math.min(minPrice, lowerValue);
      }
    });
    if (!(maxPrice > minPrice)) {
      const center = Number.isFinite(minPrice) ? minPrice : 0;
      minPrice = center - 1;
      maxPrice = center + 1;
    }
    const padding = (maxPrice - minPrice) * 0.04;
    minPrice -= padding;
    maxPrice += padding;
    const useLog = state.scale === "log" && minPrice > 0;
    const logMin = Math.log(Math.max(minPrice, 1e-6));
    const logMax = Math.log(Math.max(maxPrice, Math.max(minPrice, 1e-6) * 1.001));
    const yPrice = (value) => {
      const ratio = useLog
        ? (Math.log(Math.max(value, 1e-6)) - logMin) / (logMax - logMin || 1)
        : (value - minPrice) / (maxPrice - minPrice || 1);
      return VIEW.priceBottom - ratio * (VIEW.priceBottom - VIEW.priceTop);
    };
    const priceTicks = useLog
      ? [0, 0.25, 0.5, 0.75, 1].map((t) => Math.exp(logMin + (logMax - logMin) * t))
      : niceTicks(minPrice, maxPrice, 5);
    let maxVolume = 1;
    visibleIndexes.forEach((index) => {
      const row = rows[index];
      if (row) maxVolume = Math.max(maxVolume, row.volume);
    });
    const yVolume = (volume) =>
      VIEW.volumeBottom - (volume / maxVolume) * (VIEW.volumeBottom - VIEW.volumeTop);
    const yRsi = (value) => VIEW.rsiBottom - (value / 100) * (VIEW.rsiBottom - VIEW.rsiTop);
    const selectedRow = rows[state.selected];
    const overlayNames = [];
    if (state.overlays.sma) overlayNames.push("SMA 20");
    if (state.overlays.bollinger) overlayNames.push("Bollinger 20,2");
    const priceTitle =
      "Price (" + unit + ")" + (overlayNames.length > 0 ? " · " + overlayNames.join(" · ") : "") +
      (useLog ? " · Log" : "");

    const parts = [];
    parts.push(
      '<svg data-viz-chart="1" viewBox="0 0 ' +
        VIEW.width +
        " " +
        VIEW.height +
        '" role="img" aria-label="' +
        escapeHtml(
          (dataset.title || "Finance workbench") +
            " candlestick chart, selected " +
            (selectedRow ? selectedRow.date : ""),
        ) +
        '">',
    );
    parts.push(
      '<rect x="0" y="0" width="' +
        VIEW.width +
        '" height="' +
        VIEW.height +
        '" fill="' +
        palette.background +
        '"/>',
    );
    parts.push(
      '<text x="' +
        VIEW.left +
        '" y="' +
        (VIEW.priceTop - 12) +
        '" font-size="12" font-weight="600" fill="' +
        palette.foreground +
        '">' +
        escapeHtml(priceTitle) +
        "</text>",
    );
    parts.push(
      '<text x="' +
        VIEW.left +
        '" y="' +
        (VIEW.volumeTop - 10) +
        '" font-size="12" font-weight="600" fill="' +
        palette.foreground +
        '">Volume</text>',
    );
    parts.push(
      '<text x="' +
        VIEW.left +
        '" y="' +
        (VIEW.rsiTop - 10) +
        '" font-size="12" font-weight="600" fill="' +
        palette.foreground +
        '">RSI 14</text>',
    );
    parts.push(
      '<rect data-viz-track x="' +
        VIEW.left +
        '" y="' +
        VIEW.priceTop +
        '" width="' +
        plotWidth +
        '" height="' +
        (VIEW.priceBottom - VIEW.priceTop) +
        '" fill="var(--viz-track)"/>' +
        '<rect data-viz-track x="' +
        VIEW.left +
        '" y="' +
        VIEW.volumeTop +
        '" width="' +
        plotWidth +
        '" height="' +
        (VIEW.volumeBottom - VIEW.volumeTop) +
        '" fill="var(--viz-track)"/>' +
        '<rect data-viz-track x="' +
        VIEW.left +
        '" y="' +
        VIEW.rsiTop +
        '" width="' +
        plotWidth +
        '" height="' +
        (VIEW.rsiBottom - VIEW.rsiTop) +
        '" fill="var(--viz-track)"/>',
    );
    parts.push(
      '<line data-viz-axis x1="' +
        VIEW.left +
        '" x2="' +
        VIEW.left +
        '" y1="' +
        VIEW.priceTop +
        '" y2="' +
        VIEW.rsiBottom +
        '" stroke="var(--viz-axis)"/>' +
        '<line data-viz-axis x1="' +
        VIEW.left +
        '" x2="' +
        VIEW.right +
        '" y1="' +
        VIEW.rsiBottom +
        '" y2="' +
        VIEW.rsiBottom +
        '" stroke="var(--viz-axis)"/>',
    );
    parts.push(
      priceTicks
        .map((tick) => {
          const y = yPrice(tick).toFixed(1);
          return (
            '<line data-viz-grid x1="' +
            VIEW.left +
            '" x2="' +
            VIEW.right +
            '" y1="' +
            y +
            '" y2="' +
            y +
            '" stroke="var(--viz-grid)" pointer-events="none"/>' +
            '<text data-viz-tick x="' +
            (VIEW.left - 8) +
            '" y="' +
            (Number(y) + 4).toFixed(1) +
            '" text-anchor="end" font-size="11" fill="' +
            palette.foreground +
            '">' +
            tick.toFixed(2) +
            "</text>"
          );
        })
        .join(""),
    );
    parts.push(
      visibleIndexes
        .map((index, offset) => {
          const row = rows[index];
          if (!row) return "";
          const x = xCenter(offset);
          const up = row.close >= row.open;
          const color = up ? palette.up : palette.down;
          const fill = up ? palette.background : palette.down;
          const selected = index === state.selected;
          const strokeWidth = selected ? "1.8" : "1.2";
          const cx = x.toFixed(1);
          const bodyWidth = Math.max(1.5, Math.min(18, slot * 0.62));
          const bodyTop = yPrice(Math.max(row.open, row.close));
          const bodyBottom = yPrice(Math.min(row.open, row.close));
          return (
            '<g data-viz-candle data-viz-id="' +
            escapeHtml(row.id) +
            '" data-viz-direction="' +
            (up ? "up" : "down") +
            '"><title>' +
            escapeHtml(
              row.date +
                " O " +
                formatFixed(row.open, 2) +
                " H " +
                formatFixed(row.high, 2) +
                " L " +
                formatFixed(row.low, 2) +
                " C " +
                formatFixed(row.close, 2),
            ) +
            "</title>" +
            '<line x1="' +
            cx +
            '" x2="' +
            cx +
            '" y1="' +
            yPrice(row.high).toFixed(1) +
            '" y2="' +
            yPrice(row.low).toFixed(1) +
            '" stroke="' +
            color +
            '" stroke-width="' +
            strokeWidth +
            '"/>' +
            '<rect x="' +
            (x - bodyWidth / 2).toFixed(1) +
            '" y="' +
            bodyTop.toFixed(1) +
            '" width="' +
            bodyWidth.toFixed(1) +
            '" height="' +
            Math.max(1, bodyBottom - bodyTop).toFixed(1) +
            '" fill="' +
            fill +
            '" stroke="' +
            color +
            '" stroke-width="' +
            strokeWidth +
            '"/></g>'
          );
        })
        .join(""),
    );
    const seriesPoints = (values, yFor) => {
      const points = [];
      visibleIndexes.forEach((index, offset) => {
        const value = values[index];
        if (typeof value === "number" && Number.isFinite(value)) {
          points.push(xCenter(offset).toFixed(1) + "," + yFor(value).toFixed(1));
        }
      });
      return points.join(" ");
    };
    if (state.overlays.bollinger) {
      const upper = seriesPoints(bands.upper, yPrice);
      const lower = seriesPoints(bands.lower, yPrice);
      if (upper.length > 0 && lower.length > 0) {
        const color = palette.series[2] || palette.series[0] || palette.flat;
        parts.push(
          '<polyline data-viz-overlay="bollinger" points="' +
            upper +
            '" fill="none" stroke="' +
            color +
            '" stroke-width="1.2" stroke-dasharray="4 3" stroke-linejoin="round"/>' +
            '<polyline data-viz-overlay="bollinger" points="' +
            lower +
            '" fill="none" stroke="' +
            color +
            '" stroke-width="1.2" stroke-dasharray="4 3" stroke-linejoin="round"/>',
        );
      }
    }
    if (state.overlays.sma) {
      const points = seriesPoints(sma20, yPrice);
      if (points.length > 0) {
        const color = palette.series[0] || palette.annotation;
        parts.push(
          '<polyline data-viz-overlay="sma" points="' +
            points +
            '" fill="none" stroke="' +
            color +
            '" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>',
        );
      }
    }
    parts.push(
      visibleIndexes
        .map((index, offset) => {
          const row = rows[index];
          if (!row) return "";
          const x = xCenter(offset);
          const y = yVolume(row.volume);
          const barWidth = Math.max(1.5, Math.min(14, slot * 0.55));
          const up = row.close >= row.open;
          const fill = up ? palette.upSoft : palette.downSoft;
          return (
            '<rect data-viz-volume-bar x="' +
            (x - barWidth / 2).toFixed(1) +
            '" y="' +
            y.toFixed(1) +
            '" width="' +
            barWidth.toFixed(1) +
            '" height="' +
            Math.max(1, VIEW.volumeBottom - y).toFixed(1) +
            '" fill="' +
            fill +
            '"/>'
          );
        })
        .join(""),
    );
    parts.push(
      '<text data-viz-tick x="' +
        (VIEW.left - 8) +
        '" y="' +
        (VIEW.volumeTop + 4) +
        '" text-anchor="end" font-size="11" fill="' +
        palette.foreground +
        '">' +
        formatVolume(maxVolume) +
        "</text>" +
        '<text data-viz-tick x="' +
        (VIEW.left - 8) +
        '" y="' +
        (VIEW.volumeBottom + 4) +
        '" text-anchor="end" font-size="11" fill="' +
        palette.foreground +
        '">0</text>',
    );
    parts.push(
      [70, 50, 30]
        .map((value) => {
          const y = yRsi(value).toFixed(1);
          const dash = value === 50 ? "" : ' stroke-dasharray="4 3"';
          return (
            '<line data-viz-grid x1="' +
            VIEW.left +
            '" x2="' +
            VIEW.right +
            '" y1="' +
            y +
            '" y2="' +
            y +
            '" stroke="var(--viz-grid)"' +
            dash +
            ' pointer-events="none"/>' +
            '<text data-viz-tick x="' +
            (VIEW.left - 8) +
            '" y="' +
            (Number(y) + 4).toFixed(1) +
            '" text-anchor="end" font-size="11" fill="' +
            palette.foreground +
            '">' +
            value +
            "</text>"
          );
        })
        .join(""),
    );
    const rsiPoints = seriesPoints(rsi14, yRsi);
    if (rsiPoints.length > 0) {
      parts.push(
        '<polyline data-viz-overlay="rsi" points="' +
          rsiPoints +
          '" fill="none" stroke="' +
          palette.annotation +
          '" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>',
      );
    }
    const tickStep = Math.max(1, Math.ceil(count / 5));
    parts.push(
      visibleIndexes
        .map((index, offset) => {
          const row = rows[index];
          if (!row) return "";
          const isLast = offset === count - 1;
          if (offset !== 0 && offset % tickStep !== 0 && !isLast) return "";
          return (
            '<text data-viz-tick x="' +
            xCenter(offset).toFixed(1) +
            '" y="' +
            (VIEW.rsiBottom + 22) +
            '" text-anchor="middle" font-size="11" fill="' +
            palette.foreground +
            '">' +
            escapeHtml(row.label) +
            "</text>"
          );
        })
        .join(""),
    );
    const selectedOffset = visibleIndexes.indexOf(state.selected);
    if (selectedRow && selectedOffset >= 0) {
      const x = xCenter(selectedOffset).toFixed(1);
      const y = yPrice(selectedRow.close).toFixed(1);
      parts.push(
        '<g data-viz-crosshair="1">' +
          '<line x1="' +
          x +
          '" x2="' +
          x +
          '" y1="' +
          VIEW.priceTop +
          '" y2="' +
          VIEW.rsiBottom +
          '" stroke="' +
          palette.crosshair +
          '" stroke-width="1" stroke-dasharray="4 3" pointer-events="none"/>' +
          '<line x1="' +
          VIEW.left +
          '" x2="' +
          VIEW.right +
          '" y1="' +
          y +
          '" y2="' +
          y +
          '" stroke="' +
          palette.crosshair +
          '" stroke-width="1" stroke-dasharray="4 3" pointer-events="none"/>' +
          '<circle cx="' +
          x +
          '" cy="' +
          y +
          '" r="3" fill="' +
          palette.crosshair +
          '"/>' +
          "</g>",
      );
    }
    parts.push("</svg>");
    liveStage.innerHTML = parts.join("");
    figure.dataset.vizTokens = String(baseColors.series.length);
    figure.dataset.vizMotion = state.reducedMotion ? "reduce" : "full";
    updateHud(palette);
  };

  const scheduleRender = () => {
    if (pendingFrame) return;
    pendingFrame = requestAnimationFrame(() => {
      pendingFrame = 0;
      render();
    });
  };

  const syncButtons = () => {
    figure.querySelectorAll("[data-viz-action]").forEach((button) => {
      const action = button.getAttribute("data-viz-action");
      const value = button.getAttribute("data-viz-value") || "";
      if (action === "timeframe") {
        button.setAttribute("aria-pressed", value === state.timeframe ? "true" : "false");
      }
      if (action === "scale") {
        button.setAttribute("aria-pressed", value === state.scale ? "true" : "false");
      }
      if (action === "palette") {
        button.setAttribute("aria-pressed", value === state.palette ? "true" : "false");
      }
      if (action === "overlay") {
        button.setAttribute("aria-pressed", state.overlays[value] ? "true" : "false");
      }
      if (action === "explore") {
        button.setAttribute("aria-pressed", state.explore ? "true" : "false");
      }
    });
  };

  const setExplore = (value) => {
    state.explore = Boolean(value);
    if (!state.explore) {
      state.zoom = 1;
      state.pan = 0;
      if (dragPointerId !== null && stage && stage.releasePointerCapture) {
        stage.releasePointerCapture(dragPointerId);
      }
      dragPointerId = null;
    }
    if (stage) stage.dataset.vizMode = state.explore ? "explore" : "chart";
    const doneButton = figure.querySelector('[data-viz-action="done"]');
    const resetButton = figure.querySelector('[data-viz-action="reset"]');
    if (doneButton) doneButton.hidden = !state.explore;
    if (resetButton) resetButton.hidden = !state.explore;
    syncButtons();
    announce(
      state.explore
        ? "Explore mode. Drag to pan, wheel to zoom, Done or Escape releases control."
        : "Chart mode. Page scrolling is preserved.",
    );
    scheduleRender();
  };

  const refreshTokens = () => {
    state.colors = readBaseColors();
    figure.dataset.vizTokens = String(state.colors.series.length);
    scheduleRender();
  };

  const pickIndex = (clientX) => {
    if (!stage) return state.selected;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return state.selected;
    const win = currentWindow();
    const count = win.end - win.start;
    const x = ((clientX - rect.left) / rect.width) * VIEW.width;
    const ratio = (x - VIEW.left) / (VIEW.right - VIEW.left);
    const offset = Math.max(0, Math.min(count - 1, Math.floor(ratio * count)));
    return win.start + offset;
  };

  figure.addEventListener("click", (event) => {
    const target = event.target;
    if (!target || typeof target.closest !== "function") return;
    const button = target.closest("button[data-viz-action]");
    if (!button) return;
    const action = button.getAttribute("data-viz-action");
    if (action === "explore") {
      setExplore(true);
      return;
    }
    if (action === "done") {
      setExplore(false);
      return;
    }
    if (action === "reset") {
      state.zoom = 1;
      state.pan = 0;
      announce("View reset.");
      scheduleRender();
      return;
    }
    if (action === "timeframe") {
      state.timeframe = button.getAttribute("data-viz-value") || "ALL";
      state.zoom = 1;
      state.pan = 0;
      state.selected = rows.length - 1;
      syncButtons();
      announceRow(state.selected);
      scheduleRender();
      return;
    }
    if (action === "scale") {
      state.scale = button.getAttribute("data-viz-value") || "linear";
      syncButtons();
      announce(state.scale === "log" ? "Logarithmic price scale." : "Linear price scale.");
      scheduleRender();
      return;
    }
    if (action === "palette") {
      state.palette = button.getAttribute("data-viz-value") || "classic";
      syncButtons();
      announce(state.palette === "cb-safe" ? "Colorblind-safe palette." : "Classic palette.");
      scheduleRender();
      return;
    }
    if (action === "overlay") {
      const overlay = button.getAttribute("data-viz-value") || "";
      if (overlay === "sma" || overlay === "bollinger") {
        state.overlays[overlay] = !state.overlays[overlay];
        syncButtons();
        announce(
          (overlay === "sma" ? "SMA 20 " : "Bollinger ") +
            (state.overlays[overlay] ? "shown." : "hidden."),
        );
        scheduleRender();
      }
    }
  });

  figure.addEventListener("keydown", (event) => {
    const key = event.key;
    if (key === "ArrowLeft" || key === "ArrowRight") {
      event.preventDefault();
      const win = currentWindow();
      const direction = key === "ArrowLeft" ? -1 : 1;
      const base = timeframeStart(state.timeframe);
      const next = Math.max(base, Math.min(rows.length - 1, state.selected + direction));
      if (next < win.start) {
        state.pan = Math.max(0, state.pan + (win.start - next));
      } else if (next >= win.end) {
        state.pan = Math.max(0, state.pan - (next - win.end + 1));
      }
      state.selected = next;
      announceRow(next);
      scheduleRender();
      return;
    }
    if (key === "Escape" && state.explore) {
      event.preventDefault();
      setExplore(false);
    }
  });

  if (stage) {
    stage.addEventListener("pointerdown", (event) => {
      if (!state.explore) return;
      dragPointerId = event.pointerId;
      dragStartX = event.clientX;
      dragStartPan = state.pan;
      if (stage.setPointerCapture) stage.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    stage.addEventListener("pointermove", (event) => {
      if (state.explore && dragPointerId === event.pointerId) {
        const rect = stage.getBoundingClientRect();
        const win = currentWindow();
        const plotPx = Math.max(1, rect.width * ((VIEW.right - VIEW.left) / VIEW.width));
        const shift = ((event.clientX - dragStartX) / plotPx) * win.span;
        state.pan = Math.max(0, Math.min(win.maxPan, dragStartPan + shift));
        event.preventDefault();
        scheduleRender();
        return;
      }
      if (dragPointerId !== null) return;
      const next = pickIndex(event.clientX);
      if (next !== state.selected) {
        state.selected = next;
        scheduleRender();
      }
    });
    const releasePointer = (event) => {
      if (dragPointerId !== null && stage.releasePointerCapture) {
        stage.releasePointerCapture(dragPointerId);
      }
      dragPointerId = null;
      if (event && state.explore) event.preventDefault();
    };
    stage.addEventListener("pointerup", releasePointer);
    stage.addEventListener("pointercancel", releasePointer);
    stage.addEventListener("pointerleave", () => {
      if (dragPointerId === null) scheduleRender();
    });
    // Explore-mode scroll guard: ordinary wheel events outside Explore scroll the page.
    stage.addEventListener(
      "wheel",
      (event) => {
        if (!state.explore) return;
        event.preventDefault();
        const factor = event.deltaY < 0 ? 1.15 : 0.87;
        state.zoom = Math.max(1, Math.min(8, state.zoom * factor));
        const win = currentWindow();
        state.pan = Math.min(win.maxPan, state.pan);
        announce("Zoom " + Math.round(state.zoom * 100) + "%, " + win.span + " sessions.");
        scheduleRender();
      },
      { passive: false },
    );
  }

  const handleBeforePrint = () => {
    if (pendingFrame) {
      cancelAnimationFrame(pendingFrame);
      pendingFrame = 0;
    }
    if (liveStage) liveStage.hidden = true;
    if (poster) poster.hidden = false;
    figure.dataset.vizState = "print";
  };
  const handleAfterPrint = () => {
    if (liveStage) liveStage.hidden = false;
    if (poster) poster.hidden = true;
    figure.dataset.vizState = "live";
    render();
  };
  window.addEventListener("beforeprint", handleBeforePrint);
  window.addEventListener("afterprint", handleAfterPrint);

  if (motionQuery.addEventListener) {
    motionQuery.addEventListener("change", () => {
      state.reducedMotion = motionQuery.matches;
      figure.dataset.vizMotion = state.reducedMotion ? "reduce" : "full";
      scheduleRender();
    });
  }
  if (themeQuery.addEventListener) themeQuery.addEventListener("change", refreshTokens);
  if (document.fonts && document.fonts.addEventListener) {
    document.fonts.addEventListener("loadingdone", refreshTokens);
  }
  if (typeof MutationObserver === "function") {
    const observer = new MutationObserver(refreshTokens);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class", "data-ui-theme", "data-ui-mode", "data-ui-pack"],
    });
  }
  if (typeof ResizeObserver === "function" && stage) {
    const observer = new ResizeObserver(scheduleRender);
    observer.observe(stage);
  }

  figure.dataset.vizMotion = state.reducedMotion ? "reduce" : "full";
  figure.dataset.vizTokens = String(state.colors.series.length);
  figure.dataset.vizLive = "true";
  if (stage) stage.dataset.vizMode = "chart";
  syncButtons();
  render();
  if (liveStage) liveStage.hidden = false;
  if (poster) poster.hidden = true;
  figure.dataset.vizState = "live";
  return {
    refresh: refreshTokens,
    render,
    setExplore,
    selectIndex: (index) => {
      state.selected = Math.max(0, Math.min(rows.length - 1, Number(index) || 0));
      announceRow(state.selected);
      scheduleRender();
    },
    palette: () => state.colors,
  };
};

if (typeof document !== "undefined") {
  initFinanceWorkbench(document);
}
`;

/** Build a self-contained local finance workbench `/s/` site recipe. */
export const buildFinanceSiteRecipe = (options?: VizRecipeOptions): ReadonlyMap<string, string> => {
  const title = options?.title ?? "Pressbed finance workbench";
  const pack = options?.pack ?? "index";
  return new Map([
    ["index.html", financeIndexHtml(title, pack)],
    ["workbench.js", FINANCE_WORKBENCH_JS],
    ["manifest.json", manifestFor("workbench.js", FINANCE_WORKBENCH_JS, "finance-workbench")],
  ]);
};
