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
      Number(((start + i) * step).toPrecision(14)),
    );
    return { min: ticks[0] ?? min, max: ticks.at(-1) ?? max, ticks };
  }
  return { min, max, ticks: [min, min / 2 + max / 2, max] };
};

export const tickText = (n: number): string =>
  String(n).length <= 7 ? String(n) : n.toExponential(2).replace("e+", "e");
