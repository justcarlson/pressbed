/**
 * Tier-2 declarative Plot / D3 adapter without dynamic code generation or CSV imports.
 *
 * Specs are plain JSON validated with Effect Schema. The renderer emits a `<figure data-slot="viz">`
 * with an inline JSON data script, a static SVG poster, and an accessible companion table.
 */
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

const COMPANION_WRAP_STYLE =
  "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0";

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
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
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
  const left = 64;
  const top = 44;
  const width = 640 - left - 28;
  const height = 380 - top - 56;
  return { left, top, width, height, xMin, xMax, yMin, yMax };
};

const scaleX = (frame: PlotFrame, value: number): number =>
  frame.left + ((value - frame.xMin) / (frame.xMax - frame.xMin)) * frame.width;

const scaleY = (frame: PlotFrame, value: number): number =>
  frame.top + frame.height - ((value - frame.yMin) / (frame.yMax - frame.yMin)) * frame.height;

const axisMarkup = (frame: PlotFrame, spec: PlotSpec): string => {
  const xLabel = spec.xLabel ?? "x";
  const yLabel = spec.yLabel ?? "y";
  const y0 = frame.top + frame.height;
  const x0 = frame.left;
  const ticks: Array<string> = [];
  for (let i = 0; i <= 4; i++) {
    const ratio = i / 4;
    const xv = frame.xMin + (frame.xMax - frame.xMin) * ratio;
    const yv = frame.yMin + (frame.yMax - frame.yMin) * ratio;
    const x = formatNumber(frame.left + frame.width * ratio);
    const y = formatNumber(y0 - frame.height * ratio);
    ticks.push(
      `<line x1="${x}" y1="${formatNumber(y0)}" x2="${x}" y2="${formatNumber(y0 + 5)}" stroke="currentColor" stroke-width="1"/>` +
        `<text x="${x}" y="${formatNumber(y0 + 20)}" text-anchor="middle" font-size="11" fill="currentColor">${htmlEscape(formatNumber(xv))}</text>` +
        `<line x1="${formatNumber(x0 - 5)}" y1="${y}" x2="${x0}" y2="${y}" stroke="currentColor" stroke-width="1"/>` +
        `<text x="${formatNumber(x0 - 9)}" y="${formatNumber(Number(y) + 4)}" text-anchor="end" font-size="11" fill="currentColor">${htmlEscape(formatNumber(yv))}</text>`,
    );
  }
  return (
    `<line x1="${x0}" y1="${y0}" x2="${formatNumber(x0 + frame.width)}" y2="${y0}" stroke="currentColor" stroke-width="1.2"/>` +
    `<line x1="${x0}" y1="${formatNumber(frame.top)}" x2="${x0}" y2="${y0}" stroke="currentColor" stroke-width="1.2"/>` +
    ticks.join("") +
    `<text x="${formatNumber(x0 + frame.width / 2)}" y="404" text-anchor="middle" font-size="12" fill="currentColor">${htmlEscape(xLabel)}</text>` +
    `<text x="16" y="${formatNumber(frame.top + frame.height / 2)}" text-anchor="middle" font-size="12" fill="currentColor" transform="rotate(-90 16 ${formatNumber(frame.top + frame.height / 2)})">${htmlEscape(yLabel)}</text>`
  );
};

const markElements = (
  spec: PlotSpec,
  frame: PlotFrame,
  mark: PlotMark,
  markIndex: number,
  defs: Array<string>,
  patternCounter: { value: number },
): string => {
  const data = spec.data.filter((row) => mark.series === undefined || row.series === mark.series);
  const color = markColor(mark, markIndex);
  let fill = color;
  let fillAttr = "";
  if (mark.dither !== undefined) {
    patternCounter.value += 1;
    const patternId = `${safeId(spec.id, "plot")}-dither-${patternCounter.value}`;
    const ditherStyle: DitherStyle = mark.dither;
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
    const xs = [...new Set(data.map((row) => row.x))].sort((a, b) => a - b);
    let minSpacing = frame.width * 0.5;
    for (let i = 1; i < xs.length; i++) {
      const gap = Math.abs(scaleX(frame, xs[i] ?? 0) - scaleX(frame, xs[i - 1] ?? 0));
      if (gap > 0 && gap < minSpacing) minSpacing = gap;
    }
    const barWidth = Math.max(4, minSpacing * 0.62);
    const baseline = scaleY(frame, 0);
    return data
      .map((row) => {
        const x = scaleX(frame, row.x) - barWidth / 2;
        const y = scaleY(frame, row.y);
        const height = Math.abs(baseline - y);
        return (
          `<rect data-viz-id="${htmlEscape(row.id)}" data-mark="${htmlEscape(mark.type)}" x="${formatNumber(x)}" y="${formatNumber(Math.min(y, baseline))}" width="${formatNumber(barWidth)}" height="${formatNumber(height)}" fill="${htmlEscape(fill)}"${fillAttr}>` +
          `<title>${htmlEscape(`${row.label}: ${formatNumber(row.y)}`)}</title></rect>`
        );
      })
      .join("");
  }
  if (mark.type === "line") {
    const groups = mark.series !== undefined ? [mark.series] : seriesGroups(data);
    return groups
      .map((series) => {
        const rows = data
          .filter((row) => series === undefined || row.series === series)
          .slice()
          .sort((a, b) => a.x - b.x);
        if (rows.length === 0) return "";
        const points = rows
          .map(
            (row) => `${formatNumber(scaleX(frame, row.x))},${formatNumber(scaleY(frame, row.y))}`,
          )
          .join(" ");
        return (
          `<polyline points="${points}" fill="none" stroke="${htmlEscape(fill)}" stroke-width="2"${fillAttr}/>` +
          rows
            .map(
              (row) =>
                `<circle data-viz-id="${htmlEscape(row.id)}" data-mark="line" cx="${formatNumber(scaleX(frame, row.x))}" cy="${formatNumber(scaleY(frame, row.y))}" r="3" fill="${htmlEscape(color)}"><title>${htmlEscape(`${row.label}: ${formatNumber(row.y)}`)}</title></circle>`,
            )
            .join("")
        );
      })
      .join("");
  }
  const radius = mark.type === "scatter" ? 6 : 4;
  return data
    .map((row) => {
      const cx = scaleX(frame, row.x);
      const cy = scaleY(frame, row.y);
      const size = mark.type === "scatter" ? radius + Math.min(8, Math.abs(row.x) % 5) : radius;
      return (
        `<circle data-viz-id="${htmlEscape(row.id)}" data-mark="${htmlEscape(mark.type)}" cx="${formatNumber(cx)}" cy="${formatNumber(cy)}" r="${formatNumber(size)}" fill="${htmlEscape(fill)}" stroke="var(--background, #fff)" stroke-width="1"${fillAttr}>` +
        `<title>${htmlEscape(`${row.label}: ${formatNumber(row.y)}`)}</title></circle>`
      );
    })
    .join("");
};

const tableMarkup = (spec: PlotSpec): string => {
  const rows = spec.data
    .map(
      (row) =>
        `<tr data-viz-id="${htmlEscape(row.id)}"><th scope="row">${htmlEscape(row.label)}</th>` +
        `<td>${htmlEscape(formatNumber(row.x))}</td><td>${htmlEscape(formatNumber(row.y))}</td>` +
        `<td>${htmlEscape(row.series ?? "")}</td></tr>`,
    )
    .join("");
  return (
    `<div data-viz-companion-wrap style="${COMPANION_WRAP_STYLE}">` +
    `<table data-viz-companion><caption>${htmlEscape(spec.title)}</caption>` +
    `<thead><tr><th scope="col">Label</th><th scope="col">X</th><th scope="col">Y</th><th scope="col">Series</th></tr></thead>` +
    `<tbody>${rows}</tbody></table></div>`
  );
};

/** Render a validated PlotSpec into a static `<figure data-slot="viz">` document fragment. */
export const renderPlotFigure = (spec: PlotSpec): string => {
  const id = safeId(spec.id, "plot");
  const frame = plotFrame(spec.data, spec.marks);
  const defs: Array<string> = [];
  const patterns = { value: 0 };
  const marks =
    spec.data.length === 0
      ? `<text x="320" y="210" text-anchor="middle" font-size="13" fill="currentColor">No data</text>`
      : spec.marks
          .map((mark, index) => markElements(spec, frame, mark, index, defs, patterns))
          .join("");
  const defsMarkup = defs.length > 0 ? `<defs>${defs.join("")}</defs>` : "";
  const caption =
    spec.caption !== undefined && spec.caption.length > 0
      ? ` <span>${htmlEscape(spec.caption)}</span>`
      : "";
  return (
    `<figure data-slot="viz" data-viz-tier="2" id="${htmlEscape(id)}">` +
    `<figcaption id="${htmlEscape(id)}-caption">${htmlEscape(spec.title)}${caption}</figcaption>` +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 420" role="img" aria-labelledby="${htmlEscape(id)}-title ${htmlEscape(id)}-caption" style="width:100%;height:auto">` +
    `<title id="${htmlEscape(id)}-title">${htmlEscape(spec.title)}</title>${defsMarkup}` +
    axisMarkup(frame, spec) +
    `<g data-viz-marks>${marks}</g></svg>` +
    `<script type="application/json" id="${htmlEscape(id)}-data" data-viz-data>${jsonForScript(spec)}</script>` +
    tableMarkup(spec) +
    `</figure>`
  );
};
