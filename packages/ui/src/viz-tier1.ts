/**
 * Tier-1, zero-JavaScript SVG/CSS visualization helpers.
 *
 * Every chart renders a directly labeled inline SVG poster, a `<figcaption>`, and an accessible
 * companion table inside the canonical `<figure data-slot="viz">` contract. Colors come from the
 * pack's `--viz-1..8` aliases and `--primary`, with optional editorial dither pattern fills.
 */
import { Schema } from "effect";
import { DitherStyleSchema, ditherDataAttrs, svgDitherPattern } from "./dither.ts";
import type { DitherStyle } from "./dither.ts";
import { htmlEscape } from "./py.ts";

const SeriesIndexSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 }));

export const DotPlotRowSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  value: Schema.Number,
  displayValue: Schema.optionalKey(Schema.String),
  accent: Schema.optionalKey(Schema.Boolean),
  href: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  seriesIndex: Schema.optionalKey(SeriesIndexSchema),
});
export type DotPlotRow = Schema.Schema.Type<typeof DotPlotRowSchema>;

export const BarSeriesItemSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  value: Schema.Number,
  displayValue: Schema.optionalKey(Schema.String),
  dither: Schema.optionalKey(DitherStyleSchema),
  ditherDensity: Schema.optionalKey(
    Schema.Number.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
  ),
  href: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  seriesIndex: Schema.optionalKey(SeriesIndexSchema),
});
export type BarSeriesItem = Schema.Schema.Type<typeof BarSeriesItemSchema>;

export interface DotStemPlotOptions {
  readonly id: string;
  readonly title: string;
  readonly caption?: string;
  readonly unit?: string;
  readonly maxValue?: number;
  readonly rows: ReadonlyArray<DotPlotRow>;
}

export interface DitheredBarChartOptions {
  readonly id: string;
  readonly title: string;
  readonly caption?: string;
  readonly unit?: string;
  readonly maxValue?: number;
  readonly dither?: DitherStyle;
  readonly rows: ReadonlyArray<BarSeriesItem>;
}

const COMPANION_WRAP_STYLE =
  "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0";

const URL_JUNK_RE = /[^!-\u{10FFFF}]+/gu;
const UNSAFE_SCHEME_RE = /^(?:javascript|vbscript|data):/iu;

const safeHref = (href: string | undefined): string | undefined => {
  if (href === undefined) return undefined;
  const trimmed = href.trim();
  if (trimmed.length === 0) return undefined;
  const normalized = trimmed.replace(URL_JUNK_RE, "");
  if (UNSAFE_SCHEME_RE.test(normalized)) return undefined;
  return trimmed;
};

const anchorMarkup = (
  href: string | undefined,
  label: string,
  title: string | undefined,
  inner: string,
  tabIndex?: number,
): string => {
  const safe = safeHref(href);
  if (safe === undefined) return inner;
  const hover = title ?? label;
  const tab = tabIndex === undefined ? "" : ` tabindex="${tabIndex}"`;
  return `<a href="${htmlEscape(safe)}" target="_blank" rel="noopener noreferrer" title="${htmlEscape(hover)}"${tab}>${inner}</a>`;
};

const formatNumber = (value: number): string => {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 100) / 100;
  const fixed = rounded.toFixed(2).replace(/0+$/u, "").replace(/\.$/u, "");
  return fixed === "-0" || fixed.length === 0 ? "0" : fixed;
};

const clampUnit = (value: number): number =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

const seriesVar = (seriesIndex: number | undefined): string => {
  const index =
    seriesIndex !== undefined &&
    Number.isInteger(seriesIndex) &&
    seriesIndex >= 1 &&
    seriesIndex <= 8
      ? seriesIndex
      : 1;
  return `var(--viz-${index})`;
};

const encodeIdPart = (value: string): string => {
  if (/^[A-Za-z0-9-]+$/u.test(value)) return value;
  const encoded = Array.from(value, (ch) =>
    /^[A-Za-z0-9-]$/u.test(ch) ? ch : `_x${(ch.codePointAt(0) ?? 0).toString(16)}_`,
  ).join("");
  return encoded.length > 0 ? encoded : "_empty_";
};

const resolveMax = (values: ReadonlyArray<number>, provided: number | undefined): number => {
  if (provided !== undefined && Number.isFinite(provided) && provided > 0) return provided;
  let max = 0;
  for (const value of values) {
    if (Number.isFinite(value) && value > max) max = value;
  }
  return max > 0 ? max : 1;
};

const ratioFor = (value: number, max: number): number => {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return 0;
  return Math.min(1, Math.max(0, value / max));
};

const metricText = (
  displayValue: string | undefined,
  value: number,
  unit: string | undefined,
): string => {
  if (displayValue !== undefined) return displayValue;
  const base = formatNumber(value);
  return unit !== undefined && unit.length > 0 ? `${base} ${unit}` : base;
};

const figureOpen = (id: string): string =>
  `<figure data-slot="viz" data-viz-tier="1" id="${htmlEscape(id)}">`;

const captionMarkup = (id: string, title: string, caption: string | undefined): string => {
  const extra =
    caption !== undefined && caption.length > 0 ? ` <span>${htmlEscape(caption)}</span>` : "";
  return `<figcaption id="${htmlEscape(`${id}-caption`)}">${htmlEscape(title)}${extra}</figcaption>`;
};

const svgOpen = (id: string, title: string, width: number, height: number): string => {
  const titleId = `${id}-svg-title`;
  const captionId = `${id}-caption`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" ` +
    `aria-labelledby="${htmlEscape(titleId)} ${htmlEscape(captionId)}" style="width:100%;height:auto">` +
    `<title id="${htmlEscape(titleId)}">${htmlEscape(title)}</title>`
  );
};

const companionTable = (title: string, rows: ReadonlyArray<string>): string =>
  `<div data-viz-companion-wrap style="${COMPANION_WRAP_STYLE}">` +
  `<table data-viz-companion>` +
  `<caption>${htmlEscape(title)}</caption>` +
  `<thead><tr><th scope="col">Label</th><th scope="col">Value</th></tr></thead>` +
  `<tbody>${rows.join("")}</tbody></table></div>`;

const tableRow = (row: DotPlotRow | BarSeriesItem, unit: string | undefined): string => {
  const label = anchorMarkup(row.href, row.label, row.title, htmlEscape(row.label), -1);
  const value = htmlEscape(metricText(row.displayValue, row.value, unit));
  return `<tr data-viz-id="${htmlEscape(row.id)}"><th scope="row">${label}</th><td>${value}</td></tr>`;
};

/** Render a directly labeled horizontal dot-stem plot with an accessible companion table. */
export const renderDotStemPlot = (options: DotStemPlotOptions): string => {
  const width = 420;
  const plotLeft = 140;
  const plotWidth = 212;
  const valueX = 416;
  const rowHeight = 58;
  const top = 16;
  const chartHeight = top + Math.max(options.rows.length, 1) * rowHeight + 12;
  const max = resolveMax(
    options.rows.map((row) => row.value),
    options.maxValue,
  );
  const marks =
    options.rows.length === 0
      ? `<text x="${width / 2}" y="${top + rowHeight / 2}" font-size="13" text-anchor="middle" fill="currentColor">No data</text>`
      : options.rows
          .map((row, index) => {
            const rowTop = top + index * rowHeight;
            const centerY = rowTop + rowHeight / 2;
            const ratio = ratioFor(row.value, max);
            const endX = plotLeft + ratio * plotWidth;
            const color = row.accent === true ? "var(--primary)" : seriesVar(row.seriesIndex);
            const value = metricText(row.displayValue, row.value, options.unit);
            const hit =
              safeHref(row.href) !== undefined
                ? `<rect x="0" y="${formatNumber(rowTop)}" width="${width}" height="${rowHeight}" fill="transparent"/>`
                : "";
            const line =
              `<line x1="${plotLeft}" y1="${formatNumber(centerY)}" x2="${formatNumber(endX)}" ` +
              `y2="${formatNumber(centerY)}" stroke="var(--border-strong, currentColor)" stroke-width="1"/>`;
            const dot = `<circle cx="${formatNumber(endX)}" cy="${formatNumber(centerY)}" r="4.5" fill="${color}"/>`;
            const label =
              `<text x="0" y="${formatNumber(centerY + 4.5)}" font-size="13" fill="currentColor">` +
              `${htmlEscape(row.label)}</text>`;
            const valueLabel =
              `<text x="${valueX}" y="${formatNumber(centerY + 4.5)}" font-size="13" text-anchor="end" ` +
              `fill="currentColor">${htmlEscape(value)}</text>`;
            const content = anchorMarkup(
              row.href,
              row.label,
              row.title,
              `${hit}${line}${dot}${label}${valueLabel}`,
            );
            return `<g data-viz-id="${htmlEscape(row.id)}">${content}</g>`;
          })
          .join("");
  const axisY = top + Math.max(options.rows.length, 1) * rowHeight;
  const axis =
    `<line x1="${plotLeft}" y1="${top}" x2="${plotLeft}" y2="${axisY}" ` +
    `stroke="var(--border-subtle, currentColor)" stroke-width="1"/>`;
  const svg = `${svgOpen(options.id, options.title, width, chartHeight)}${axis}${marks}</svg>`;
  const tableRows = options.rows.map((row) => tableRow(row, options.unit));
  return (
    figureOpen(options.id) +
    captionMarkup(options.id, options.title, options.caption) +
    svg +
    companionTable(options.title, tableRows) +
    `</figure>`
  );
};

const DEFAULT_BAR_DITHER_DENSITY = 0.6;

/** Render a dithered horizontal bar chart with SVG pattern fills and a companion table. */
export const renderDitheredBarChart = (options: DitheredBarChartOptions): string => {
  const width = 420;
  const plotLeft = 140;
  const plotWidth = 212;
  const valueX = 416;
  const rowHeight = 58;
  const barHeight = 20;
  const top = 16;
  const chartHeight = top + Math.max(options.rows.length, 1) * rowHeight + 12;
  const max = resolveMax(
    options.rows.map((row) => row.value),
    options.maxValue,
  );
  const patterns: Array<string> = [];
  const marks =
    options.rows.length === 0
      ? `<text x="${width / 2}" y="${top + rowHeight / 2}" font-size="13" text-anchor="middle" fill="currentColor">No data</text>`
      : options.rows
          .map((row, index) => {
            const rowTop = top + index * rowHeight;
            const centerY = rowTop + rowHeight / 2;
            const barY = centerY - barHeight / 2;
            const ratio = ratioFor(row.value, max);
            const color = seriesVar(row.seriesIndex);
            const style = row.dither ?? options.dither ?? "lattice";
            const density = clampUnit(row.ditherDensity ?? DEFAULT_BAR_DITHER_DENSITY);
            const patternId = `${encodeIdPart(options.id)}-pattern-${index}-${encodeIdPart(row.id)}`;
            patterns.push(svgDitherPattern({ style, id: patternId, density, ink: color }));
            const ditherAttrs = ditherDataAttrs({ style, density, ink: color });
            const hit =
              safeHref(row.href) !== undefined
                ? `<rect x="0" y="${formatNumber(rowTop)}" width="${width}" height="${rowHeight}" fill="transparent"/>`
                : "";
            const bar =
              `<rect x="${plotLeft}" y="${formatNumber(barY)}" width="${formatNumber(ratio * plotWidth)}" ` +
              `height="${barHeight}" fill="url(#${htmlEscape(patternId)})"/>`;
            const label =
              `<text x="0" y="${formatNumber(centerY + 4.5)}" font-size="13" fill="currentColor">` +
              `${htmlEscape(row.label)}</text>`;
            const value = metricText(row.displayValue, row.value, options.unit);
            const valueLabel =
              `<text x="${valueX}" y="${formatNumber(centerY + 4.5)}" font-size="13" text-anchor="end" ` +
              `fill="currentColor">${htmlEscape(value)}</text>`;
            const content = anchorMarkup(
              row.href,
              row.label,
              row.title,
              `${hit}${bar}${label}${valueLabel}`,
            );
            return `<g data-viz-id="${htmlEscape(row.id)}" ${ditherAttrs}>${content}</g>`;
          })
          .join("");
  const axisY = top + Math.max(options.rows.length, 1) * rowHeight;
  const axis =
    `<line x1="${plotLeft}" y1="${top}" x2="${plotLeft}" y2="${axisY}" ` +
    `stroke="var(--border-subtle, currentColor)" stroke-width="1"/>`;
  const svg =
    `${svgOpen(options.id, options.title, width, chartHeight)}` +
    `<defs>${patterns.join("")}</defs>${axis}${marks}</svg>`;
  const tableRows = options.rows.map((row) => tableRow(row, options.unit));
  return (
    figureOpen(options.id) +
    captionMarkup(options.id, options.title, options.caption) +
    svg +
    companionTable(options.title, tableRows) +
    `</figure>`
  );
};
