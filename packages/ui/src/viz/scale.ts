/** Round outward on a decimal lattice. Use integer indices to avoid cumulative drift. */
export const niceScale = (low: number, high: number) => {
  const min = Number.isFinite(low) ? low : 0;
  const max = Number.isFinite(high) && high > min ? high : min + 1;
  const magnitude = 10 ** Math.floor(Math.log10((max - min) / 4));
  for (const multiple of [1, 2, 2.5, 5, 10, 20]) {
    const step = multiple * magnitude;
    const start = Math.floor(min / step);
    const end = Math.ceil(max / step);
    if (end - start > 4 || !Number.isFinite(end - start)) continue;
    const ticks = Array.from({ length: Math.max(2, end - start) + 1 }, (_, i) =>
      Number(((start + i) * step).toPrecision(Math.max(14, String(Math.abs(start + i)).length))),
    );
    return { min: ticks[0] ?? min, max: ticks.at(-1) ?? max, ticks };
  }
  return { min, max, ticks: [min, min / 2 + max / 2, max] };
};

/** Only abbreviate when the shorter spelling preserves the entire number. */
export const tickText = (n: number): string => {
  const plain = String(n);
  if (plain.length <= 7) return plain;
  const scientific = n.toExponential().replace("e+", "e");
  return scientific.length < plain.length ? scientific : plain;
};

/** Show long coordinates relative to a shared origin so labels fit between ticks. */
export const axisTicks = (ticks: ReadonlyArray<number>, title: string) => {
  const labels = ticks.map(tickText);
  if (labels.every((label) => label.length <= 6)) return { labels, title };
  const origin = ticks[0] ?? 0;
  const span = (ticks.at(-1) ?? origin) - origin;
  const offset = Math.abs(origin) > span ? origin : 0;
  // Subtract in the precision of the decimal lattice. A small difference between
  // two large coordinates otherwise exposes binary rounding in the tick labels.
  const places = Math.max(...ticks.map((t) => String(t).split(".")[1]?.length ?? 0));
  const deltas = ticks.map((t) =>
    offset === 0 || Math.abs(t) < 1e-6 ? t - offset : Number((t - offset).toFixed(places)),
  );
  const factor =
    deltas.some((n) => tickText(n).length > 6) && span > 0 ? 10 ** Math.floor(Math.log10(span)) : 1;
  const relative =
    offset === 0 ? title : `${title} ${offset < 0 ? "+" : "−"} ${Math.abs(offset)}`.trim();
  return {
    labels: deltas.map((n) => tickText(Number((n / factor).toPrecision(12)))),
    title: factor === 1 ? relative : `${relative} (×${tickText(factor)})`,
  };
};
