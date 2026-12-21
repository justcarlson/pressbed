/**
 * Tier-2 declarative Plot / D3 adapter without dynamic code generation or CSV imports.
 *
 * Specs are plain JSON validated with Effect Schema. The renderer emits a `<figure data-slot="viz">`
 * with an inline JSON data script, a static SVG poster, and an accessible companion table.
 */
import { axisTicks, niceScale, tickText } from "./scale.ts";
import { Option, Schema } from "effect";
import { DitherStyleSchema, ditherDataAttrs, svgDitherPattern } from "../dither.ts";
import type { DitherStyle } from "../dither.ts";
import { htmlEscape } from "../py.ts";

export const PLOT_MARK_TYPES = ["dot", "bar", "line", "scatter"] as const;
export const PlotMarkTypeSchema = Schema.Literals(PLOT_MARK_TYPES);
export type PlotMarkType = Schema.Schema.Type<typeof PlotMarkTypeSchema>;

export const PlotDatumSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  x: Schema.Number,
  y: Schema.Number,
  series: Schema.optionalKey(Schema.String),
});
export type PlotDatum = Schema.Schema.Type<typeof PlotDatumSchema>;

export const PlotMarkSchema = Schema.Struct({
  type: PlotMarkTypeSchema,
  series: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  color: Schema.optionalKey(Schema.String),
  dither: Schema.optionalKey(DitherStyleSchema),
  ditherDensity: Schema.optionalKey(
    Schema.Number.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
  ),
});
export type PlotMark = Schema.Schema.Type<typeof PlotMarkSchema>;

export const PlotSpecSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  caption: Schema.optionalKey(Schema.String),
  xLabel: Schema.optionalKey(Schema.String),
  yLabel: Schema.optionalKey(Schema.String),
  data: Schema.Array(PlotDatumSchema),
  marks: Schema.Array(PlotMarkSchema),
});
export type PlotSpec = Schema.Schema.Type<typeof PlotSpecSchema>;

const PlotSpecJson = Schema.fromJsonString(PlotSpecSchema);
const decodePlotSpec = Schema.decodeUnknownOption(PlotSpecJson);

export type PlotSpecValidation =
  | { readonly ok: true; readonly spec: PlotSpec }
  | { readonly ok: false; readonly error: string };

/** Validate a raw JSON plot spec without dynamic code generation or CSV parsing. */
export const validatePlotSpecJson = (raw: string): PlotSpecValidation => {
  const decoded = decodePlotSpec(raw);
  if (Option.isSome(decoded)) return { ok: true, spec: decoded.value };
  return { ok: false, error: "Invalid plot spec JSON: expected a JSON-only plot specification." };
};

const formatNumber = (value: number): string => {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 100) / 100;
  const fixed = rounded.toFixed(2).replace(/0+$/u, "").replace(/\.$/u, "");
  return fixed === "-0" || fixed.length === 0 ? "0" : fixed;
};

const jsonForScript = (value: unknown): string =>
  JSON.stringify(value).replace(/[<>&\u2028\u2029]/gu, (ch) =>
    ch === "<"
      ? "\\u003c"
      : ch === ">"
        ? "\\u003e"
        : ch === "&"
          ? "\\u0026"
          : `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const safeId = (raw: string, fallback: string): string => {
  const slug = raw.replace(/[^A-Za-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "");
  return slug.length > 0 ? slug : fallback;
};

const extent = (values: ReadonlyArray<number>): [number, number] => {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (min === max) {
    if (min === 0) return [0, 1];
    return [Math.min(min * 0.9, min * 1.1), Math.max(min * 0.9, min * 1.1)];
  }
  return [min, max];
};

const markColor = (mark: PlotMark, index: number): string =>
  mark.color ?? `var(--viz-${(index % 8) + 1})`;

const seriesGroups = (data: ReadonlyArray<PlotDatum>): ReadonlyArray<string | undefined> => {
  const seen: Array<string | undefined> = [];
  for (const row of data) {
    if (!seen.includes(row.series)) seen.push(row.series);
  }
  return seen;
};

interface PlotFrame {
  readonly xt: number[];
  readonly yt: number[];
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly inset: number;
  readonly xMin: number;
  readonly xMax: number;
  readonly yMin: number;
  readonly yMax: number;
}

const plotFrame = (data: ReadonlyArray<PlotDatum>, marks: ReadonlyArray<PlotMark>): PlotFrame => {
  const hasBar = marks.some((mark) => mark.type === "bar");
  const [rawXMin, rawXMax] = extent(data.map((row) => row.x));
  let xMin = rawXMin;
  let xMax = rawXMax;
  if (hasBar && data.length > 0) {
    const xs = [...new Set(data.map((row) => row.x))].sort((a, b) => a - b);
    let minGap = Number.POSITIVE_INFINITY;
    for (let i = 1; i < xs.length; i++) {
      const gap = (xs[i] ?? 0) - (xs[i - 1] ?? 0);
      if (gap > 0 && gap < minGap) minGap = gap;
    }
    const pad = Number.isFinite(minGap) ? minGap * 0.5 : 0.5;
    xMin = (xs[0] ?? rawXMin) - pad;
    xMax = (xs[xs.length - 1] ?? rawXMax) + pad;
  }
  const finiteYs = data.map((row) => row.y).filter((value) => Number.isFinite(value));
  let yMin: number;
  let yMax: number;
  if (hasBar && finiteYs.length > 0) {
    yMin = Math.min(0, ...finiteYs);
    yMax = Math.max(0, ...finiteYs);
  } else {
    const [rawYMin, rawYMax] = extent(finiteYs);
    yMin = hasBar ? Math.min(0, rawYMin) : rawYMin;
    yMax = hasBar ? Math.max(0, rawYMax) : rawYMax;
  }
  if (yMin === yMax) yMax = yMin + 1;
  const xs = niceScale(xMin, xMax);
  const ys = niceScale(yMin, yMax);
  return {
    left: 64,
    top: 26,
    inset: hasBar ? 0 : 10,
    width: 212,
    height: 184,
    xMin: xs.min,
    xMax: xs.max,
    yMin: ys.min,
    yMax: ys.max,
    xt: xs.ticks,
    yt: ys.ticks,
  };
};

const scaleX = (frame: PlotFrame, value: number): number =>
  frame.left +
  frame.inset +
  ((value - frame.xMin) / (frame.xMax - frame.xMin)) * (frame.width - 2 * frame.inset);

const scaleY = (frame: PlotFrame, value: number): number =>
  frame.top + frame.height - ((value - frame.yMin) / (frame.yMax - frame.yMin)) * frame.height;

const axisMarkup = (frame: PlotFrame, spec: PlotSpec): string => {
  const xTicks = axisTicks(frame.xt, spec.xLabel ?? "x");
  const yTicks = axisTicks(frame.yt, spec.yLabel ?? "y");
  const y0 = frame.top + frame.height;
  const x0 = frame.left;
  const baseline = scaleY(frame, Math.max(frame.yMin, Math.min(0, frame.yMax)));
  const vertical = frame.xt
    .map((t, i) => {
      const x = scaleX(frame, t);
      return `<line data-viz-grid x1="${x}" x2="${x}" y1="${i === 0 || i === frame.xt.length - 1 ? y0 - 5 : frame.top}" y2="${y0}" stroke="var(--viz-grid)"/><text data-viz-tick x="${x}" y="${y0 + 20}" text-anchor="middle" font-size="12" fill="var(--viz-label)">${xTicks.labels[i]}</text>`;
    })
    .join("");
  const horizontal = frame.yt
    .map((t, i) => {
      const y = scaleY(frame, t);
      return `<line data-viz-grid x1="${x0}" x2="${t === frame.yMax ? x0 + 5 : x0 + frame.width}" y1="${y}" y2="${y}" stroke="var(--viz-grid)"/><text data-viz-tick x="${x0 - 8}" y="${y + 4}" text-anchor="end" font-size="12" fill="var(--viz-label)">${yTicks.labels[i]}</text>`;
    })
    .join("");
  const notch =
    frame.yMin > 0 || frame.yMax < 0
      ? `<path data-viz-break d="M${x0 - 4} ${y0 - 7}l8 -4" stroke="var(--viz-axis)" stroke-width="1.5" fill="none"/>`
      : "";
  return (
    vertical +
    horizontal +
    `<path data-viz-axis d="M${x0} ${frame.top}V${y0} M${x0} ${baseline}h${frame.width}" fill="none" stroke="var(--viz-axis)"/>` +
    notch +
    `<text data-viz-axis-label x="170" y="254" text-anchor="middle" font-size="12" fill="var(--viz-label)">${htmlEscape(xTicks.title)}</text>` +
    `<text data-viz-axis-label transform="translate(13 127) rotate(-90)" text-anchor="middle" font-size="12" fill="var(--viz-label)">${htmlEscape(yTicks.title)}</text>`
  );
};

const dash = (index: number) =>
  ["none", "6 3", "2 2", "8 2 2 2", "1 3", "9 4", "4 2 1 2", "2 4"][index % 8];

/** Reuse the same silhouette in the swatch and at every plotted point. */
const pointShape = (
  index: number,
  x: number,
  y: number,
  size: number,
  attrs: string,
  title: string,
): string => {
  const shapes = [
    "",
    "M-1 -1H1V1H-1Z",
    "M0 -1.2L1.2 0L0 1.2L-1.2 0Z",
    "M0 -1.2L1.1 1H-1.1Z",
    "M0 1.2L1.1 -1H-1.1Z",
    "M-1 0L-.5 -1H.5L1 0L.5 1H-.5Z",
    "M-.3 -1H.3V-.3H1V.3H.3V1H-.3V.3H-1V-.3H-.3Z",
    "M-1 -.5H1V.5H-1Z",
  ];
  const path = shapes[index % shapes.length];
  return path
    ? `<path ${attrs} transform="translate(${x} ${y}) scale(${size})" d="${path}">${title}</path>`
    : `<circle ${attrs} cx="${x}" cy="${y}" r="${size}">${title}</circle>`;
};

const markElements = (
  data: ReadonlyArray<PlotDatum>,
  spec: PlotSpec,
  frame: PlotFrame,
  mark: PlotMark,
  markIndex: number,
  defs: Array<string>,
  patternCounter: { value: number },
  barIndices: ReadonlyArray<number>,
): string => {
  const color = markColor(mark, markIndex);
  let fill = color;
  let fillAttr = "";
  const texture =
    mark.dither ??
    (mark.type === "bar" && barIndices.indexOf(markIndex) > 0
      ? (["lattice", "bayer4", "halftone", "bayer8"] as const)[
          (barIndices.indexOf(markIndex) - 1) % 4
        ]
      : undefined);
  if (texture !== undefined) {
    patternCounter.value += 1;
    const patternId = `${safeId(spec.id, "plot")}-dither-${patternCounter.value}`;
    const ditherStyle: DitherStyle = texture;
    defs.push(
      svgDitherPattern({
        style: ditherStyle,
        id: patternId,
        density: mark.ditherDensity ?? 0.5,
        ink: color,
      }),
    );
    fill = `url(#${patternId})`;
    fillAttr = ` ${ditherDataAttrs({ style: ditherStyle, density: mark.ditherDensity ?? 0.5, ink: color })}`;
  }
  if (mark.type === "bar") {
    const xs = [...new Set(spec.data.map((row) => row.x))].sort((a, b) => a - b);
    let minSpacing = frame.width * 0.5;
    for (let i = 1; i < xs.length; i++) {
      const gap = Math.abs(scaleX(frame, xs[i] ?? 0) - scaleX(frame, xs[i - 1] ?? 0));
      if (gap > 0 && gap < minSpacing) minSpacing = gap;
    }
    const barWidth = (minSpacing * 0.72) / barIndices.length;
    const baseline = scaleY(frame, 0);
    return data
      .map((row) => {
        const x =
          scaleX(frame, row.x) + barWidth * (barIndices.indexOf(markIndex) - barIndices.length / 2);
        const y = scaleY(frame, row.y);
        const height = Math.abs(baseline - y);
        return (
          `<rect data-viz-id="${htmlEscape(row.id)}" data-mark="${htmlEscape(mark.type)}" x="${formatNumber(x)}" y="${formatNumber(Math.min(y, baseline))}" width="${formatNumber(barWidth * 0.94)}" height="${formatNumber(height)}" fill="${htmlEscape(fill)}"${fillAttr}>` +
          `<title>${htmlEscape(`${row.label}: ${formatNumber(row.y)}`)}</title></rect>`
        );
      })
      .join("");
  }
  if (mark.type === "line") {
    const rows = [...data].sort((a, b) => a.x - b.x);
    if (!rows.length) return "";
    const points = rows
      .map((row) => `${formatNumber(scaleX(frame, row.x))},${formatNumber(scaleY(frame, row.y))}`)
      .join(" ");
    return (
      `<polyline points="${points}" fill="none" stroke="${htmlEscape(fill)}" stroke-width="2" stroke-dasharray="${dash(markIndex)}"${fillAttr}/>` +
      rows
        .map(
          (row) =>
            `<circle data-viz-id="${htmlEscape(row.id)}" data-mark="line" cx="${formatNumber(scaleX(frame, row.x))}" cy="${formatNumber(scaleY(frame, row.y))}" r="3" fill="${htmlEscape(color)}"><title>${htmlEscape(row.label)}: ${row.y}</title></circle>`,
        )
        .join("")
    );
  }
  const size = mark.type === "scatter" ? 6 : 4;
  return data
    .map((row) =>
      pointShape(
        markIndex,
        scaleX(frame, row.x),
        scaleY(frame, row.y),
        size,
        `data-viz-id="${htmlEscape(row.id)}" data-mark="${mark.type}" fill="${htmlEscape(fill)}"${fillAttr}`,
        `<title>${htmlEscape(row.label)}: ${row.y}</title>`,
      ),
    )
    .join("");
};

const tableMarkup = (spec: PlotSpec): string => {
  const rows = spec.data
    .map(
      (row) =>
        `<tr data-viz-id="${htmlEscape(row.id)}"><th scope="row">${htmlEscape(row.label)}</th>` +
        `<td data-align="end">${row.x}</td><td data-align="end">${row.y}</td>` +
        `<td>${htmlEscape(row.series ?? "")}</td></tr>`,
    )
    .join("");
  return (
    `<details data-viz-table><summary>Data table</summary><div data-viz-companion-wrap tabindex="0" role="region" aria-label="Chart data">` +
    `<table data-viz-companion><caption>${htmlEscape(spec.title)}</caption>` +
    `<thead><tr><th scope="col">Label</th><th scope="col" data-align="end">${htmlEscape(spec.xLabel ?? "X")}</th><th scope="col" data-align="end">${htmlEscape(spec.yLabel ?? "Y")}</th><th scope="col">Series</th></tr></thead>` +
    `<tbody>${rows}</tbody></table></div></details>`
  );
};

/** Render a validated PlotSpec into a static `<figure data-slot="viz">` document fragment. */
export const renderPlotFigure = (spec: PlotSpec): string => {
  const id = safeId(spec.id, "plot");
  const frame = plotFrame(spec.data, spec.marks);
  const defs: Array<string> = [];
  const patterns = { value: 0 };
  const layers = spec.marks.flatMap((mark) =>
    (mark.series === undefined ? seriesGroups(spec.data) : [mark.series]).map((series) => ({
      mark,
      series,
      data: spec.data.filter((r) => r.series === series),
    })),
  );
  const markTypes = new Set(layers.map((layer) => layer.mark.type));
  const barIndices = layers.flatMap(({ mark }, i) => (mark.type === "bar" ? [i] : []));
  const swatches: string[] = [];
  const marks = !spec.data.length
    ? '<text x="170" y="120" text-anchor="middle" font-size="13" fill="currentColor">No data</text>'
    : layers
        .map(({ mark, data }, index) => {
          const n = patterns.value;
          const svg = markElements(data, spec, frame, mark, index, defs, patterns, barIndices);
          swatches.push(
            patterns.value === n ? markColor(mark, index) : `url(#${id}-dither-${patterns.value})`,
          );
          return svg;
        })
        .join("");
  const legend =
    layers.length < 2
      ? ""
      : `<div data-viz-legend>${layers
          .map(({ mark, series }, index) => {
            const color = htmlEscape(swatches[index] ?? markColor(mark, index));
            const barOrder =
              barIndices.length > 1 && mark.type === "bar"
                ? `${barIndices.indexOf(index) + 1}. `
                : "";
            const symbol =
              mark.type === "line"
                ? `<line x1="0" x2="24" y1="6" y2="6" stroke="${color}" stroke-width="2" stroke-dasharray="${dash(index)}"/>`
                : mark.type === "bar"
                  ? `<rect x="7" y="1" width="10" height="10" fill="${color}"/>`
                  : pointShape(index, 12, 6, 5, `fill="${color}"`, "");
            return `<span><svg width="24" height="12" aria-hidden="true">${symbol}</svg>${barOrder}${htmlEscape([mark.label ?? (markTypes.size > 1 || !series ? mark.type : ""), series].filter(Boolean).join(" · "))}</span>`;
          })
          .join("")}</div>`;
  const points = [...new Set(layers.flatMap((layer) => layer.data))];
  const labels =
    points.length > 8 || barIndices.length > 1
      ? ""
      : points
          .map((row) => {
            const x = scaleX(frame, row.x),
              y = scaleY(frame, row.y);
            if (
              tickText(row.y).length > 6 ||
              points.some(
                (other) =>
                  other !== row &&
                  Math.abs(scaleX(frame, other.x) - x) < 48 &&
                  Math.abs(scaleY(frame, other.y) - y) < 32,
              )
            )
              return "";
            const labelX = Math.max(x, frame.left + 4 + tickText(row.y).length * 4);
            return `<text data-viz-value paint-order="stroke" stroke="var(--background)" stroke-width="3" stroke-linejoin="round" x="${labelX}" y="${y - 10}" text-anchor="middle" fill="var(--foreground)" font-size="12">${tickText(row.y)}</text>`;
          })
          .join("");
  const defsMarkup = defs.length > 0 ? `<defs>${defs.join("")}</defs>` : "";
  const caption =
    spec.caption !== undefined && spec.caption.length > 0
      ? ` <span>${htmlEscape(spec.caption)}</span>`
      : "";
  return (
    `<figure data-slot="viz" data-viz-tier="2" id="${htmlEscape(id)}">` +
    `<figcaption id="${htmlEscape(id)}-caption">${htmlEscape(spec.title)}${caption}</figcaption>` +
    legend +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 266" role="img" aria-labelledby="${htmlEscape(id)}-title ${htmlEscape(id)}-caption" style="width:100%;height:auto">` +
    `<title id="${htmlEscape(id)}-title">${htmlEscape(spec.title)}</title>${defsMarkup}` +
    axisMarkup(frame, spec) +
    `<g data-viz-marks>${marks}</g>${labels}</svg>` +
    (frame.yMin > 0 || frame.yMax < 0
      ? `<p data-viz-baseline-note>Scale starts at ${frame.yMin}, not 0.</p>`
      : "") +
    `<script type="application/json" id="${htmlEscape(id)}-data" data-viz-data>${jsonForScript(spec)}</script>` +
    tableMarkup(spec) +
    `</figure>`
  );
};
