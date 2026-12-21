/**
 * Tier-1, zero-JavaScript SVG/CSS visualization helpers.
 *
 * Every chart renders a directly labeled inline SVG poster, a `<figcaption>`, and an accessible
 * companion table inside the canonical `<figure data-slot="viz">` contract. Colors come from the
 * pack's `--viz-1..8` aliases and `--primary`, with optional editorial dither pattern fills.
 */
import { axisTicks, niceScale, tickText } from "./viz/scale.ts";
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

interface HorizontalOptions {
  readonly minValue?: number;
  readonly baselineNote?: string;
  readonly referenceLines?: ReadonlyArray<{ readonly value: number; readonly label: string }>;
  readonly id: string;
  readonly title: string;
  readonly caption?: string;
  readonly unit?: string;
  readonly maxValue?: number;
}
export interface DotStemPlotOptions extends HorizontalOptions {
  readonly rows: ReadonlyArray<DotPlotRow>;
}

export interface DitheredBarChartOptions extends HorizontalOptions {
  readonly dither?: DitherStyle;
  readonly rows: ReadonlyArray<BarSeriesItem>;
}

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
): string => {
  const safe = safeHref(href);
  if (safe === undefined) return inner;
  const hover = title ?? label;
  return `<a href="${htmlEscape(safe)}" target="_blank" rel="noopener noreferrer" title="${htmlEscape(hover)}">${inner}</a>`;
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

const metricText = (
  displayValue: string | undefined,
  value: number,
  unit: string | undefined,
): string => {
  if (displayValue !== undefined) return displayValue;
  const base = String(value);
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
  `<details data-viz-table><summary>Data table</summary><div data-viz-companion-wrap tabindex="0" role="region" aria-label="Chart data">` +
  `<table data-viz-companion>` +
  `<caption>${htmlEscape(title)}</caption>` +
  `<thead><tr><th scope="col">Label</th><th scope="col" data-align="end">Value</th></tr></thead>` +
  `<tbody>${rows.join("")}</tbody></table></div></details>`;

const tableRow = (row: DotPlotRow | BarSeriesItem, unit: string | undefined): string => {
  const label = anchorMarkup(row.href, row.label, row.title, htmlEscape(row.label));
  const value = htmlEscape([row.value, unit].join(" ").trim());
  return `<tr data-viz-id="${htmlEscape(row.id)}"><th scope="row">${label}</th><td data-align="end">${value}</td></tr>`;
};

const horizontal = (
  options: HorizontalOptions,
  rows: ReadonlyArray<DotPlotRow & BarSeriesItem>,
  bars: boolean,
  dither?: DitherStyle,
): string => {
  const refs = (options.referenceLines ?? []).filter((r) => Number.isFinite(r.value));
  const values = [...rows, ...refs].map((r) => r.value).filter(Number.isFinite);
  const min = Math.min(bars ? 0 : (options.minValue ?? 0), ...values);
  const scale = niceScale(min, Math.max(options.maxValue ?? min, ...values));
  const start = !bars && options.minValue !== undefined ? min : scale.min;
  const ticks = scale.ticks.filter((t) => t >= start);
  if (ticks.length < 3) ticks.unshift(start);
  const x = (v: number) => 24 + (252 * (v - start)) / (scale.max - start);
  const base = x(Math.min(scale.max, Math.max(start, 0)));
  const wrapped = rows.map((row) => {
    const value = metricText(row.displayValue, row.value, options.unit);
    const lines = (text: string) => text.match(/.{1,19}(?:\s|$)|.{1,19}/gu) ?? [""];
    const labelLines = lines(row.label),
      valueLines = lines(value);
    return { labelLines, valueLines, stacked: row.label.length + value.length > 26 };
  });
  let bottom = 0;
  const offsets = wrapped.map(({ labelLines, valueLines, stacked }) => {
    const top = bottom;
    const height = 60 + (stacked ? (labelLines.length + valueLines.length - 1) * 17 : 0);
    bottom += height;
    return { top, height };
  });
  if (!rows.length) bottom = 58;
  const patterns: string[] = [];
  const axisLabels = axisTicks(ticks, options.unit ?? "");
  const grid = ticks
    .map(
      (t, i) =>
        `<line data-viz-grid x1="${x(t)}" x2="${x(t)}" y1="${bottom - 6}" y2="${bottom}" stroke="var(--viz-grid)"/><text data-viz-tick x="${x(t)}" y="${bottom + 17}" text-anchor="middle" font-size="12" fill="var(--viz-label)">${axisLabels.labels[i]}</text>`,
    )
    .join("");
  const marks = rows
    .map((row, i) => {
      const offset = offsets[i],
        label = wrapped[i];
      if (!offset || !label) return "";
      const { top, height } = offset;
      const y = top + height - 20;
      const end = x(Number.isFinite(row.value) ? row.value : start);
      const ink = row.accent ? "var(--primary)" : seriesVar(row.seriesIndex);
      const value = metricText(row.displayValue, row.value, options.unit);
      const title = `<title>${htmlEscape(row.label)}: ${htmlEscape(value)}</title>`;
      const track = `<rect data-viz-track x="24" y="${y - 8}" width="252" height="16" fill="var(--viz-track)"/>`;
      let attrs = "";
      let mark = `<line x1="${base}" x2="${end}" y1="${y}" y2="${y}" stroke="${ink}" stroke-width="2"/><circle cx="${end}" cy="${y}" r="5" stroke="var(--background)" stroke-width="1.5" fill="${ink}">${title}</circle>`;
      if (bars) {
        const id = `${encodeIdPart(options.id)}-pattern-${i}-${encodeIdPart(row.id)}`;
        const pattern = {
          style: row.dither ?? dither ?? "lattice",
          density: clampUnit(row.ditherDensity ?? 0.6),
          ink,
        };
        patterns.push(svgDitherPattern({ ...pattern, id }));
        attrs = ditherDataAttrs(pattern);
        mark = `<rect x="${Math.min(base, end)}" y="${y - 8}" width="${Math.abs(end - base)}" height="16" fill="url(#${id})">${title}</rect>`;
      }
      const labelText = label.stacked ? label.labelLines : [row.label];
      const valuesText = label.stacked ? label.valueLines : [value];
      const labels =
        labelText
          .map(
            (line, j) =>
              `<text data-viz-row-label x="24" y="${top + 18 + j * 17}" font-size="13" fill="var(--foreground)">${htmlEscape(line)}</text>`,
          )
          .join("") +
        valuesText
          .map(
            (line, j) =>
              `<text data-viz-value x="276" y="${y - 22 - (valuesText.length - 1 - j) * 17}" text-anchor="end" font-size="13" fill="var(--foreground)">${htmlEscape(line)}</text>`,
          )
          .join("");
      const guides = ticks
        .map(
          (t) =>
            `<line data-viz-grid x1="${x(t)}" x2="${x(t)}" y1="${y - 10}" y2="${y + 14}" stroke="var(--viz-grid)"/>`,
        )
        .join("");
      const axis = `<line data-viz-axis x1="${base}" x2="${base}" y1="${y - 10}" y2="${y + 14}" stroke="var(--viz-axis)"/>`;
      const hit = safeHref(row.href)
        ? `<rect width="300" height="${height}" y="${top}" fill="transparent"/>`
        : "";
      return `<g data-viz-id="${htmlEscape(row.id)}" ${attrs}>${anchorMarkup(row.href, row.label, row.title, hit + track + guides + axis + mark + refs.map((r) => `<line data-viz-ref x1="${x(r.value)}" x2="${x(r.value)}" y1="${y - 10}" y2="${y + 14}"/>`).join("") + labels)}</g>`;
    })
    .join("");
  const lines = refs
    .map(
      (r) =>
        `<line data-viz-ref x1="${x(r.value)}" x2="${x(r.value)}" y1="${bottom - 6}" y2="${bottom}" stroke="var(--viz-axis)" stroke-dasharray="4 3"><title>${htmlEscape(r.label)}</title></line>`,
    )
    .join("");
  const notes = refs
    .map(
      (r) => `<span>${htmlEscape(r.label)} · ${r.value} ${htmlEscape(options.unit ?? "")}</span>`,
    )
    .join("");
  const baseline =
    start > 0 || (options.minValue ?? 0) > 0 || options.baselineNote
      ? `<p data-viz-baseline-note>Scale starts at ${start}. ${htmlEscape(options.baselineNote ?? "")}</p>`
      : "";
  return (
    figureOpen(options.id) +
    captionMarkup(options.id, options.title, options.caption) +
    svgOpen(options.id, options.title, 300, bottom + 44) +
    `<defs>${patterns.join("")}</defs>${grid}<line data-viz-axis x1="${base}" x2="${base}" y1="${bottom - 6}" y2="${bottom}" stroke="var(--viz-axis)"/>${lines}${marks || '<text x="24" y="20" fill="currentColor">No data</text>'}<text data-viz-axis-label x="150" y="${bottom + 36}" text-anchor="middle" font-size="12" fill="var(--viz-label)">${htmlEscape(axisLabels.title)}</text></svg>` +
    (notes ? `<div data-viz-legend>${notes}</div>` : "") +
    baseline +
    companionTable(
      options.title,
      rows.map((row) => tableRow(row, options.unit)),
    ) +
    "</figure>"
  );
};

export const renderDotStemPlot = (options: DotStemPlotOptions): string =>
  horizontal(options, options.rows, false);

export const renderDitheredBarChart = (options: DitheredBarChartOptions): string =>
  horizontal(options, options.rows, true, options.dither);

export interface MeteredComparisonOptions {
  readonly id: string;
  readonly title: string;
  readonly unit: string;
  readonly columns: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly values: ReadonlyArray<number>;
    readonly highlight?: boolean;
  }>;
  readonly maxValue?: number;
  readonly benchmark?: number;
}

/** Each column uses the same zero-based extent. The visible table is also the accessible data. */
export const renderMeteredComparison = (options: MeteredComparisonOptions): string => {
  const { columns, rows } = options;
  const benchmark =
    options.benchmark !== undefined && Number.isFinite(options.benchmark) && options.benchmark >= 0
      ? options.benchmark
      : undefined;
  const amounts = [options.maxValue ?? 0, benchmark ?? 0, ...rows.flatMap((r) => r.values)];
  const max = niceScale(0, Math.max(0, ...amounts.filter(Number.isFinite))).max;
  const compact = (n: number) => (n >= 1000 && n % 100 === 0 ? `${n / 1000}k` : tickText(n));
  const scale = `<span data-viz-scale><span>0</span><span>${compact(max / 2)}</span><span>${compact(max)}</span></span>`;
  const headers = columns
    .map((c) => `<th scope="col" data-align="end">${htmlEscape(c)}${scale}</th>`)
    .join("");
  const marker =
    benchmark === undefined
      ? ""
      : `<i data-viz-benchmark style="left:${(100 * benchmark) / max}%"></i>`;
  const body = rows
    .map((r) => {
      const cells = columns
        .map((_, i) => {
          const v = r.values[i];
          if (v === undefined || !Number.isFinite(v)) return '<td data-align="end">—</td>';
          if (v < 0) return `<td data-align="end">${v}</td>`;
          return `<td data-align="end"><span data-viz-value>${v}</span><span aria-hidden="true" data-viz-meter style="--n:${v};--max:${max}">${marker}</span></td>`;
        })
        .join("");
      return `<tr data-viz-id="${htmlEscape(r.id)}"${r.highlight ? " data-highlight" : ""}><th scope="row">${htmlEscape(r.label)}</th>${cells}</tr>`;
    })
    .join("");
  const note = benchmark === undefined ? "" : ` · Benchmark ${benchmark}`;
  return (
    figureOpen(options.id) +
    `<figcaption>${htmlEscape(options.title)} (${htmlEscape(options.unit)})${note}</figcaption><table data-viz-companion data-viz-comparison><thead><tr><th scope="col">Option</th>${headers}</tr></thead><tbody>${body}</tbody></table></figure>`
  );
};
