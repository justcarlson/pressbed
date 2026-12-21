/**
 * Tier-2 declarative Plot / D3 adapter without dynamic code generation or CSV imports.
 *
 * Specs are plain JSON validated with Effect Schema. The renderer emits a `<figure data-slot="viz">`
 * with an inline JSON template, a static SVG poster, and an accessible companion table.
 */
import { axisTicks, niceScale, tickText } from "./scale.ts";
import * as Plot from "@observablehq/plot";
import { parseHTML } from "linkedom/worker";
import { Effect, Option, Schema } from "effect";
import { DitherStyleSchema, svgDitherPattern } from "../dither.ts";

import { htmlEscape } from "../py.ts";

export const PLOT_MARK_TYPES = [
  "dot",
  "bar",
  "line",
  "scatter",
  "step",
  "area",
  "barX",
  "ruleY",
  "ruleX",
  "bandY",
  "bandX",
] as const;
export const PlotMarkTypeSchema = Schema.Literals(PLOT_MARK_TYPES);
export type PlotMarkType = Schema.Schema.Type<typeof PlotMarkTypeSchema>;

const safeLink = /^(?:https?:\/\/|#|\/[^/])[^\s<>"]+$/iu;
const href = Schema.String.check(Schema.isPattern(safeLink));
const domain = Schema.Tuple([Schema.Finite, Schema.Finite]);
const text = Schema.optionalKey(Schema.String);
export const PlotDatumSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  x: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  y: Schema.Finite,
  href: Schema.optionalKey(href),
  fx: text,
  fy: text,
  series: Schema.optionalKey(Schema.String),
});
export type PlotDatum = Schema.Schema.Type<typeof PlotDatumSchema>;

export const PlotMarkSchema = Schema.Struct({
  type: PlotMarkTypeSchema,
  series: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
  color: text,
  curve: Schema.optionalKey(Schema.Literals(["step-before", "step-after"])),
  value: Schema.optionalKey(Schema.Finite),
  range: Schema.optionalKey(domain),
  dither: Schema.optionalKey(DitherStyleSchema),
  ditherDensity: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
  ),
});
export type PlotMark = Schema.Schema.Type<typeof PlotMarkSchema>;

export const PlotSpecSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  caption: Schema.optionalKey(Schema.String),
  xLabel: Schema.optionalKey(Schema.String),
  yLabel: Schema.optionalKey(Schema.String),
  unit: text,
  xUnit: text,
  yUnit: text,
  xDomain: Schema.optionalKey(domain),
  yDomain: Schema.optionalKey(domain),
  facet: Schema.optionalKey(Schema.Struct({ fx: text, fy: text })),
  directLabels: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal("auto")])),
  source: Schema.optionalKey(Schema.Struct({ label: Schema.String, href })),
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

const jsonForTemplate = (value: unknown): string =>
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

export class PlotSpecDecodeError extends Schema.TaggedError<PlotSpecDecodeError>()(
  "PlotSpecDecodeError",
  { message: Schema.String },
) {}
export class PlotRenderError extends Schema.TaggedError<PlotRenderError>()("PlotRenderError", {
  message: Schema.String,
}) {}
const decodeJson = Schema.decodeUnknownEffect(PlotSpecJson);
export const decodePlotJsonEffect = Effect.fn("decodePlotJsonEffect")(function* (json: string) {
  return yield* decodeJson(json).pipe(
    Effect.mapError(
      (fault: Schema.SchemaError) =>
        new PlotSpecDecodeError({ message: "Invalid plot spec: " + fault.message }),
    ),
  );
});
export const renderPlotFigureEffect = Effect.fn("renderPlotFigureEffect")(function* (
  spec: PlotSpec,
) {
  const problem = invalidSpec(spec);
  if (problem) return yield* new PlotRenderError({ message: problem });
  return yield* Effect.try({
    try: () => renderPlotFigure(spec),
    catch: () => new PlotRenderError({ message: "Could not render plot." }),
  });
});
export const renderPlotJsonEffect = Effect.fn("renderPlotJsonEffect")(function* (json: string) {
  return yield* renderPlotFigureEffect(yield* decodePlotJsonEffect(json));
});
const validColor =
  /^(?:#[a-f0-9]{3,8}|[a-z]+|var\(--[\w-]+\)|(?:rgb|hsl|oklch)a?\([\d.% ,/+-]+\))$/iu;
const invalidSpec = (spec: PlotSpec) => {
  if (!spec.marks.length) return "Specify at least one mark.";
  for (const bounds of [spec.xDomain, spec.yDomain])
    if (bounds && bounds[0] >= bounds[1]) return "Axis domains must increase.";
  const horizontal = spec.marks.some((m) => m.type === "barX");
  const limits = horizontal ? spec.xDomain : spec.yDomain;
  if (limits && spec.data.some((d) => d.y < limits[0] || d.y > limits[1]))
    return "Value domain excludes data.";
  if (
    !horizontal &&
    spec.xDomain &&
    spec.data.some(
      (d) =>
        typeof d.x === "number" && spec.xDomain && (d.x < spec.xDomain[0] || d.x > spec.xDomain[1]),
    )
  )
    return "X domain excludes data.";
  for (const m of spec.marks) {
    if (m.type.startsWith("rule") && m.value === undefined) return m.type + " requires value.";
    if (m.type.startsWith("band") && (!m.range || m.range[0] >= m.range[1]))
      return m.type + " requires an increasing range.";
    if (m.color && !validColor.test(m.color)) return "Invalid mark color.";
    if (reference(m)) {
      const x = m.type.endsWith("X");
      const bounds = x ? spec.xDomain : spec.yDomain;
      const coords = m.range ?? (m.value === undefined ? [] : [m.value]);
      if (bounds && coords.some((n) => n < bounds[0] || n > bounds[1]))
        return m.type + " is outside the domain.";
    }
    if (horizontal && !reference(m) && m.type !== "barX")
      return "Use barX with horizontal scales only.";
    if (m.series !== undefined && !spec.data.some((row) => row.series === m.series))
      return "Unknown series: " + m.series;
  }
  for (const key of [spec.facet?.fx, spec.facet?.fy])
    if (key && !spec.data.every((row) => Object.hasOwn(row, key)))
      return "Missing facet field: " + key;
  return undefined;
};
const reference = (m: PlotMark) => m.type.startsWith("rule") || m.type.startsWith("band");
const bar = (m: PlotMark) => m.type === "bar" || m.type === "barX";
const dimension = (label: string | undefined, unit: string | undefined) =>
  [label, unit].filter(Boolean).join(" · ");
const link = (label: string, url?: string) =>
  url && safeLink.test(url)
    ? `<a href="${htmlEscape(url)}" target="_blank" rel="noopener noreferrer">${htmlEscape(label)}</a>`
    : htmlEscape(label);

const tableMarkup = (spec: PlotSpec) => {
  const columns = (["x", "y", "series", "fx", "fy"] as const).filter(
    (k) => k === "y" || spec.data.some((d) => d[k] !== undefined),
  );
  const horizontal = spec.marks.some((mark) => mark.type === "barX");
  const headings = {
    x: horizontal
      ? dimension(spec.yLabel, spec.yUnit) || "Category"
      : dimension(spec.xLabel, spec.xUnit) || "X",
    y: horizontal
      ? dimension(spec.xLabel, spec.xUnit ?? spec.unit) || "Value"
      : dimension(spec.yLabel, spec.yUnit ?? spec.unit) || "Y",
    series: "Series",
    fx: "Column",
    fy: "Row",
  };
  const align = (numeric: boolean) => (numeric ? ' data-align="end"' : "");
  const head = columns
    .map(
      (k) =>
        `<th scope="col"${align(k === "y" || (k === "x" && spec.data.every((d) => typeof d.x === "number")))}>${htmlEscape(headings[k])}</th>`,
    )
    .join("");
  const body = spec.data
    .map(
      (d) =>
        `<tr data-viz-id="${htmlEscape(d.id)}"><th scope="row">${link(d.label, d.href)}</th>${columns.map((k) => `<td${align(typeof d[k] === "number")}>${htmlEscape(String(d[k] ?? ""))}</td>`).join("")}</tr>`,
    )
    .join("");
  return `<details data-viz-table><summary>Data table</summary><div data-viz-companion-wrap tabindex="0" role="region" aria-label="Chart data"><table data-viz-companion><caption>${htmlEscape(spec.title)}</caption><thead><tr><th scope="col">Label</th>${head}</tr></thead><tbody>${body}</tbody></table></div></details>`;
};

const numericAxis = (
  values: number[],
  bounds: PlotSpec["yDomain"],
  zero: boolean,
  label: string,
) => {
  let low = bounds?.[0] ?? values.reduce((a, b) => Math.min(a, b), Infinity);
  let high = bounds?.[1] ?? values.reduce((a, b) => Math.max(a, b), -Infinity);
  if (!Number.isFinite(low)) low = 0;
  if (!Number.isFinite(high)) high = 1;
  if (zero) {
    low = Math.min(low, 0);
    high = Math.max(high, 0);
  }
  if (low === high) {
    const pad = Math.abs(low) * 0.1 || 1;
    if (!zero) low -= pad;
    high += pad;
  }
  const scale = niceScale(low, high);
  const ticks = bounds
    ? [
        low,
        ...scale.ticks.filter(
          (t) => t - low >= (high - low) * 0.18 && high - t >= (high - low) * 0.18,
        ),
        high,
      ]
    : scale.ticks;
  const { title, labels } = axisTicks(ticks, label);
  return {
    domain: bounds ? [low, high] : [scale.min, scale.max],
    ticks,
    tickFormat: (v: number) => labels[ticks.indexOf(v)] ?? "",
    label: title || null,
  };
};

const refs = (spec: PlotSpec, axis: "X" | "Y") =>
  spec.marks.flatMap((m) =>
    reference(m) && m.type.endsWith(axis)
      ? (m.range ?? (m.value === undefined ? [] : [m.value]))
      : [],
  );
const dashPatterns = ["none", "6 3", "2 3", "8 3 2 3", "1 4", "10 4", "5 2 1 2", "2 5"];
const pointSymbols = [
  "circle",
  "square",
  "diamond",
  "triangle",
  "cross",
  "star",
  "wye",
  "hexagon",
] as const;
const layersFor = (spec: PlotSpec, id: string) => {
  const groups = [...new Set(spec.data.map((d) => d.series))];
  const defs: string[] = [];
  let bars = 0,
    seriesIndex = 0;
  const layers = spec.marks
    .flatMap((mark) =>
      (reference(mark) || mark.series !== undefined ? [mark.series] : groups).map((series) => ({
        mark,
        series,
      })),
    )
    .map(({ mark, series }, index) => {
      const slot = reference(mark) ? 0 : seriesIndex++;
      const color =
        mark.color && validColor.test(mark.color)
          ? mark.color
          : reference(mark)
            ? "var(--primary)"
            : `var(--viz-${(slot % 8) + 1})`;
      const order = bar(mark) ? bars++ : 0;
      const texture =
        mark.dither ??
        (order > 0
          ? (["lattice", "bayer4", "halftone", "bayer8"] as const)[(order - 1) % 4]
          : undefined);
      const pattern = `${id}-dither-${defs.length + 1}`;
      const density = mark.ditherDensity ?? 0.5;
      if (texture)
        defs.push(svgDitherPattern({ style: texture, id: pattern, density, ink: color }));
      const fill = texture ? `url(#${pattern})` : color;
      const dash = mark.type.startsWith("rule") ? "4 3" : (dashPatterns[slot % 8] ?? "none");
      const line = mark.type === "line" || mark.type === "step";
      const name = [mark.label ?? (!series || spec.marks.length > 1 ? mark.type : ""), series]
        .filter(Boolean)
        .join(" · ");
      const className = `layer-${index}`;
      const point = mark.type === "dot" || mark.type === "scatter";
      const symbol = point ? (pointSymbols[slot % pointSymbols.length] ?? "circle") : "circle";
      const radius = line ? 3 : mark.type === "dot" ? 4 : 5;
      const key = (svg: Element) => {
        // Reuse Plot's path so the legend stays identical to the printed mark.
        const path = point ? svg.querySelector(`.${className} path`)?.getAttribute("d") : undefined;
        const swatch = point
          ? path
            ? `<path transform="translate(12,10)" d="${path}" fill="${htmlEscape(fill)}"/>`
            : `<circle cx="12" cy="10" r="${radius}" fill="${htmlEscape(fill)}"/>`
          : line || mark.type.startsWith("rule")
            ? `<line x2="24" y1="6" y2="6" stroke="${htmlEscape(color)}" stroke-width="2" stroke-dasharray="${dash}"/>`
            : `<rect x="3" y="1" width="18" height="10" fill="${htmlEscape(fill)}"/>`;
        return `<span><svg width="24" height="${point ? 20 : 12}" aria-hidden="true">${swatch}</svg>${htmlEscape(name)}</span>`;
      };
      return {
        mark,
        series,
        order,
        color,
        fill,
        dash,
        line,
        key,
        texture,
        density,
        className,
        symbol,
        radius,
      };
    });
  return { layers, bars, defs: defs.length ? `<defs>${defs.join("")}</defs>` : "" };
};

const annotation = (mark: PlotMark, color: string, fill: string, className: string) => {
  const { type, value = 0, range: [lo, hi] = [0, 0] } = mark;
  const rule = { className, stroke: color, strokeDasharray: "4 3", strokeWidth: 1.5 };
  const band = { className, fill, fillOpacity: mark.dither ? 0.48 : 0.12 };
  if (type === "ruleX") return Plot.ruleX([value], rule);
  if (type === "ruleY") return Plot.ruleY([value], rule);
  if (type === "bandX") return Plot.rect([null], { ...band, x1: lo, x2: hi });
  return Plot.rect([null], { ...band, y1: lo, y2: hi });
};

const chartScales = (spec: PlotSpec, bars: number) => {
  const horizontal = spec.marks.some((m) => m.type === "barX");
  const zero = bars > 0 || spec.marks.some((m) => m.type === "area");
  const categories = [...new Set(spec.data.map((d) => d.x ?? d.label))];
  // A single category has no numeric interval. Use the same band as barX
  // unless a domain or reference mark requires a continuous scale.
  const singletonBand =
    bars > 0 && categories.length === 1 && !spec.xDomain && !refs(spec, "X").length;
  const ordinal = horizontal || singletonBand || categories.some((c) => typeof c === "string");
  if (categories.every((c) => typeof c === "number"))
    categories.sort((a, b) => Number(a) - Number(b));
  // Preserve unequal numeric intervals. Group bars inside the smallest interval.
  let gap =
    bars && !ordinal && categories.length > 1
      ? categories
          .slice(1)
          .reduce<number>(
            (smallest, c, i) => Math.min(smallest, Number(c) - Number(categories[i])),
            Infinity,
          )
      : 1;
  const positions = new Map(categories.map((key, i) => [key, i]));
  const rows = spec.data.map((d) => ({
    ...d,
    pos: ordinal ? (positions.get(d.x ?? d.label) ?? 0) : Number(d.x),
    title: `${d.label}: ${d.y}`,
  }));
  const value = numericAxis(
    [...rows.map((d) => d.y), ...refs(spec, horizontal ? "X" : "Y")],
    horizontal ? spec.xDomain : spec.yDomain,
    zero,
    dimension(
      horizontal ? spec.xLabel : spec.yLabel,
      (horizontal ? spec.xUnit : spec.yUnit) ?? spec.unit,
    ),
  );
  const categoryLabel = dimension(
    horizontal ? spec.yLabel : spec.xLabel,
    horizontal ? spec.yUnit : spec.xUnit,
  );
  const stride = horizontal ? 1 : Math.max(1, Math.ceil(categories.length / 6));
  const position = ordinal
    ? {
        domain: [-0.5, Math.max(0.5, categories.length - 0.5)],
        ticks: categories.map((_, i) => i).filter((i) => i % stride === 0),
        tickFormat: (i: number) => String(categories[i]),
        label: categoryLabel || null,
      }
    : numericAxis(
        [...rows.map((d) => d.pos), ...refs(spec, "X")],
        spec.xDomain,
        false,
        categoryLabel,
      );
  if (bars && !ordinal && categories.length) {
    if (categories.length === 1) gap = (position.domain[1] ?? 1) - (position.domain[0] ?? 0);
    position.domain = [
      Math.min(position.domain[0] ?? 0, Number(categories[0]) - gap / 2),
      Math.max(position.domain[1] ?? 0, Number(categories.at(-1)) + gap / 2),
    ];
    if (
      !spec.xDomain &&
      categories.length <= 6 &&
      gap * 7 >= Number(categories.at(-1)) - Number(categories[0])
    ) {
      position.ticks = categories.map(Number);
      const { title, labels } = axisTicks(position.ticks, categoryLabel);
      position.tickFormat = (v: number) => labels[position.ticks.indexOf(v)] ?? "";
      position.label = title || null;
    }
  }
  const x = horizontal ? value : position;
  const y = horizontal ? position : value;
  return { x, y, rows, ordinal, horizontal, zero, value, gap, categoryCount: categories.length };
};

/** Plot owns the scales, axes and geometry. Only the static SVG leaves Node. */
export const renderPlotFigure = (spec: PlotSpec): string => {
  const id = safeId(spec.id, "plot");
  const { layers, bars, defs } = layersFor(spec, id);
  const { x, y, rows, ordinal, horizontal, zero, value, gap, categoryCount } = chartScales(
    spec,
    bars,
  );
  const truncated = !horizontal && ((y.domain[0] ?? 0) > 0 || (y.domain[1] ?? 0) < 0);
  const facets = spec.facet ?? {};
  const count = (field: string | undefined) =>
    field ? new Set(rows.map((d) => Reflect.get(d, field))).size : 1;
  const nx = Math.max(1, count(facets.fx)),
    ny = Math.max(1, count(facets.fy));
  const left = y.ticks.reduce(
    (size, t) => Math.max(size, y.tickFormat(t).length * 7 + (y.label ? 27 : 12)),
    40,
  );
  const tickWidth = x.ticks.reduce((w, t) => Math.max(w, x.tickFormat(t).length * 8 + 8), 0);
  const right = Math.max(facets.fy ? 60 : 22, Math.ceil(tickWidth / 2));
  const width =
    left +
    Math.max(
      220,
      tickWidth * (ordinal && !horizontal ? x.ticks.length : x.ticks.length - 1),
      (x.label?.length ?? 0) * 8,
    ) *
      nx +
    right;
  const top = facets.fx ? 54 : 30;
  const bottom = x.label ? 54 : 32;
  const height =
    top +
    Math.max(174, (y.label?.length ?? 0) * 8, horizontal ? categoryCount * 34 : 0) * ny +
    bottom;
  const axis = {
    tickSize: 0,
    tickPadding: 9,
    labelAnchor: "center" as const,
    labelArrow: false,
    fill: "var(--viz-label)",
  };
  const grid = { stroke: "var(--viz-grid)", strokeOpacity: 1, ticks: value.ticks };
  const frame = { stroke: "var(--viz-axis)" };
  const marks: Plot.PlotOptions["marks"] = [
    horizontal ? Plot.gridX(grid) : Plot.gridY(grid),
    Plot.frame({ ...frame, anchor: "left" }),
    Plot.frame({ ...frame, anchor: "bottom" }),
    Plot.axisX({ ...axis, ...x, labelOffset: 38 }),
    Plot.axisY({ ...axis, ...y, labelOffset: left - 9 }),
    ...(facets.fx ? [Plot.axisFx({ ...axis, label: null })] : []),
    ...(facets.fy ? [Plot.axisFy({ ...axis, label: null })] : []),
  ];
  if (zero && (value.domain[0] ?? 0) < 0) {
    marks.push(horizontal ? Plot.ruleX([0], frame) : Plot.ruleY([0], frame));
  }
  const points = new Set<(typeof rows)[number]>();
  for (const {
    mark,
    series,
    color,
    fill,
    dash,
    order,
    line,
    className,
    symbol,
    radius,
  } of layers) {
    if (reference(mark)) {
      marks.push(annotation(mark, color, fill, className));
      continue;
    }
    const data = rows.filter((d) => d.series === series).sort((a, b) => a.pos - b.pos);
    const common = { ...facets, className };
    const xy = { ...common, x: "pos", y: "y" };
    if (bar(mark)) {
      const span = (0.76 * gap) / bars;
      const grouped = data.map((d) => ({
        ...d,
        lo: d.pos - 0.38 * gap + span * order,
        hi: d.pos - 0.38 * gap + span * (order + 1),
      }));
      const options = { ...common, fill, title: "title" };
      marks.push(
        horizontal
          ? Plot.rect(grouped, { ...options, x1: 0, x2: "y", y1: "lo", y2: "hi", insetTop: 1 })
          : Plot.rect(grouped, {
              ...options,
              x1: "lo",
              x2: "hi",
              y1: 0,
              y2: "y",
              insetLeft: 1,
            }),
      );
    } else if (mark.type === "area") {
      marks.push(
        Plot.areaY(data, { ...xy, y1: 0, y2: "y", fill, fillOpacity: 0.4, stroke: color }),
      );
    } else {
      if (line)
        marks.push(
          Plot.line(data, {
            ...xy,
            stroke: fill,
            strokeDasharray: dash,
            strokeWidth: 2.2,
            curve: mark.type === "step" ? (mark.curve ?? "step-after") : "linear",
          }),
        );
      marks.push(
        Plot.dot(data, {
          ...xy,
          r: radius,
          symbol,
          fill: line ? color : fill,
          title: "title",
        }),
      );
    }
    // Label each flat step once, away from the vertical join.
    if (mark.type === "step" && !facets.fx && !facets.fy) {
      const before = mark.curve === "step-before";
      data.forEach((d, i) => {
        if (data[i + (before ? -1 : 1)]?.y !== d.y) points.add(d);
      });
    } else for (const d of data) points.add(d);
  }
  if (!rows.length) marks.push(Plot.text(["No data"], { frameAnchor: "middle" }));
  if (spec.directLabels !== false && (spec.directLabels === true || points.size <= 8) && bars < 2) {
    marks.push(
      Plot.text(
        [...points].filter((d) => tickText(d.y).length <= 6),
        {
          ...facets,
          x: horizontal ? "y" : "pos",
          y: horizontal ? "pos" : "y",
          text: (d: PlotDatum) => tickText(d.y),
          dy: horizontal ? 0 : -13,
          dx: horizontal ? -6 : 0,
          textAnchor: horizontal ? "end" : "middle",
          fill: "var(--foreground)",
          stroke: "var(--background)",
          strokeWidth: 3,
          fontWeight: 600,
          className: "values",
        },
      ),
    );
  }
  const svg = Plot.plot({
    document: parseHTML("<html></html>").document,
    className: "pb-plot",
    axis: null,
    width,
    height,
    marginLeft: left,
    marginRight: right,
    marginTop: top,
    marginBottom: bottom,
    x: { domain: x.domain, insetLeft: truncated && !ordinal ? 20 : 0 },
    y: { domain: y.domain, reverse: horizontal },
    marks,
  });
  svg.querySelector("style")?.remove();
  svg.setAttribute("font-size", "12");
  svg.setAttribute("font-family", "inherit");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-labelledby", id + "-caption");
  svg.setAttribute(
    "style",
    `display:block;width:100%;height:auto;min-width:${width}px;max-width:${width * 1.45}px;margin:auto`,
  );
  for (const [selector, hook] of [
    ["[aria-label$='-grid']", "grid"],
    ["[aria-label='frame']", "axis"],
    ["[aria-label$='tick label'] text", "tick"],
    [".values text", "value"],
  ] as const) {
    for (const el of svg.querySelectorAll(selector)) el.setAttribute("data-viz-" + hook, "");
  }
  for (const { className, mark, texture, density } of layers) {
    for (const el of svg.querySelectorAll("." + className)) {
      el.setAttribute("data-mark", mark.type);
      if (texture) {
        el.setAttribute("data-dither", texture);
        el.setAttribute("data-dither-density", String(density));
      }
    }
  }
  const notch = truncated
    ? `<path data-viz-break d="M${left - 4} ${height - bottom - 6}l8 -5" stroke="var(--viz-axis)" stroke-width="2"/>`
    : "";
  // Drop labels whose Plot positions leave no room for the number and halo.
  for (const group of svg.querySelectorAll(".values")) {
    const labels = [...group.querySelectorAll("text")].map((el) => {
      const [x, y] = (el.getAttribute("transform") ?? "").slice(10, -1).split(",").map(Number);
      return { el, x: x ?? 0, y: y ?? 0, width: (el.textContent?.length ?? 0) * 7 + 6 };
    });
    for (const a of labels)
      if (
        (horizontal && a.x - a.width < left) ||
        labels.some(
          (b) =>
            a !== b && Math.abs(a.x - b.x) < (a.width + b.width) / 2 && Math.abs(a.y - b.y) < 30,
        )
      )
        a.el.remove();
  }
  const poster = svg.outerHTML.replace("</svg>", () => defs + notch + "</svg>");
  const legend =
    layers.length > 1 || spec.marks.some(reference)
      ? `<div data-viz-legend>${layers.map((l) => l.key(svg)).join("")}</div>`
      : "";
  const note = truncated
    ? `<p data-viz-baseline-note>Scale starts at ${y.domain[0]}, not 0.</p>`
    : "";
  const source = spec.source
    ? `<p data-slot="chart-source">${link(spec.source.label, spec.source.href)}</p>`
    : "";
  return `<figure data-slot="viz" data-viz-tier="2" id="${id}"><figcaption id="${id}-caption">${htmlEscape(spec.title)}${spec.caption ? ` <span>${htmlEscape(spec.caption)}</span>` : ""}</figcaption>${legend}<div data-plot-scroll>${poster}</div>${note}${source}<template id="${id}-data" data-viz-data>${jsonForTemplate(spec)}</template>${tableMarkup(spec)}</figure>`;
};
