/**
 * Pure finance math helpers for browser visualizations.
 * Zero Node or Effect imports: every function is deterministic and safe to bundle for the browser.
 */

/** A single open-high-low-close bar. */
export interface OhlcPoint {
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume?: number | undefined;
}

/** A Heikin-Ashi transformed bar. */
export interface HeikinAshiPoint {
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
}

/** Bollinger Band values aligned to an input series. */
export interface BollingerPoint {
  readonly middle: number | null;
  readonly upper: number | null;
  readonly lower: number | null;
}

/** MACD values aligned to an input series. */
export interface MacdPoint {
  readonly macd: number | null;
  readonly signal: number | null;
  readonly histogram: number | null;
}

/** Visual role of a waterfall row. */
export type WaterfallRole = "start" | "delta" | "subtotal" | "total";

/** Input row for a waterfall chart. */
export interface WaterfallInput {
  readonly y: number;
  readonly role?: WaterfallRole | undefined;
}

/** Computed vertical span for a waterfall row. */
export interface WaterfallSpan {
  readonly start: number;
  readonly end: number;
  readonly delta: number;
  readonly role: WaterfallRole;
}

/** A histogram bin with the original indices that landed in it. */
export interface HistogramBin {
  readonly x0: number;
  readonly x1: number;
  readonly count: number;
  readonly freq: number;
  readonly indices: ReadonlyArray<number>;
}

/** Five-number summary plus outliers. */
export interface BoxplotStats {
  readonly min: number;
  readonly q1: number;
  readonly median: number;
  readonly q3: number;
  readonly max: number;
  readonly outliers: ReadonlyArray<number>;
}

/** A datum with a positive weight for treemap layout. */
export interface TreemapItem<T> {
  readonly datum: T;
  readonly value: number;
  readonly group?: string | undefined;
}

/** A laid-out treemap rectangle. */
export interface TreemapRect<T> {
  readonly datum: T;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly value: number;
  readonly group?: string | undefined;
}

/** Series normalization strategy. */
export type NormalizeMode = "none" | "base100" | "percentChange";

interface MutableBin {
  x0: number;
  x1: number;
  count: number;
  indices: number[];
}

interface TreemapCell<T> {
  readonly item: TreemapItem<T>;
  readonly area: number;
}

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const YEAR_MONTH_PATTERN = /^(\d{4})-(\d{2})$/u;
const QUARTER_PATTERN = /^(\d{4})-Q([1-4])$/iu;
const SLASH_DATE_PATTERN = /^(\d{4})\/(\d{2})\/(\d{2})$/u;
const ISO_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/iu;

const makeUtcTimestamp = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
): number | undefined => {
  if (
    month < 0 ||
    month > 11 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59 ||
    millisecond < 0 ||
    millisecond > 999
  ) {
    return undefined;
  }
  const value = Date.UTC(year, month, day, hour, minute, second, millisecond);
  if (!Number.isFinite(value)) return undefined;
  const date = new Date(value);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return undefined;
  }
  return value;
};

const parseDateOnly = (year: number, month: number, day: number): number | undefined =>
  makeUtcTimestamp(year, month - 1, day, 0, 0, 0, 0);

const parseIsoDateTime = (input: string): number | undefined => {
  const match = ISO_DATETIME_PATTERN.exec(input);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const fraction = match[7];
  const millisecond = fraction === undefined ? 0 : Number(`${fraction}000`.slice(0, 3));
  const zone = match[8];
  const base = makeUtcTimestamp(year, month - 1, day, hour, minute, second, millisecond);
  if (base === undefined) return undefined;
  if (zone === undefined || zone.toUpperCase() === "Z") return base;
  const sign = zone.startsWith("-") ? -1 : 1;
  const digits = zone.slice(1).replace(":", "");
  const offsetHours = Number(digits.slice(0, 2));
  const offsetMinutes = Number(digits.slice(2, 4));
  if (offsetHours > 23 || offsetMinutes > 59) return undefined;
  return base - sign * (offsetHours * 60 + offsetMinutes) * 60_000;
};

/**
 * Parse a timestamp-like value into epoch milliseconds using deterministic UTC rules.
 * Accepts epoch ms, epoch seconds, a year number, ISO dates/times and common date strings.
 */
export const parseTimeValue = (x: string | number): number | undefined => {
  if (typeof x === "number") {
    if (!Number.isFinite(x)) return undefined;
    if (Math.abs(x) >= 1e11) return x;
    if (x >= 1900 && x <= 2100 && Number.isInteger(x)) return Date.UTC(x, 0, 1);
    if (x >= 1e9 && x < 1e11) return x * 1000;
    return x;
  }
  const trimmed = x.trim();
  if (trimmed.length === 0) return undefined;
  const dateMatch = DATE_ONLY_PATTERN.exec(trimmed);
  if (dateMatch !== null) {
    return parseDateOnly(Number(dateMatch[1]), Number(dateMatch[2]), Number(dateMatch[3]));
  }
  const slashMatch = SLASH_DATE_PATTERN.exec(trimmed);
  if (slashMatch !== null) {
    return parseDateOnly(Number(slashMatch[1]), Number(slashMatch[2]), Number(slashMatch[3]));
  }
  const yearMonthMatch = YEAR_MONTH_PATTERN.exec(trimmed);
  if (yearMonthMatch !== null) {
    return parseDateOnly(Number(yearMonthMatch[1]), Number(yearMonthMatch[2]), 1);
  }
  const quarterMatch = QUARTER_PATTERN.exec(trimmed);
  if (quarterMatch !== null) {
    const quarter = Number(quarterMatch[2]);
    return parseDateOnly(Number(quarterMatch[1]), (quarter - 1) * 3 + 1, 1);
  }
  return parseIsoDateTime(trimmed);
};

/** Compute standard Heikin-Ashi candles from OHLC bars. */
export const computeHeikinAshi = (
  bars: ReadonlyArray<OhlcPoint>,
): ReadonlyArray<HeikinAshiPoint> => {
  const result: HeikinAshiPoint[] = [];
  let previousOpen = 0;
  let previousClose = 0;
  bars.forEach((bar, index) => {
    const haClose = (bar.open + bar.high + bar.low + bar.close) / 4;
    const haOpen = index === 0 ? (bar.open + bar.close) / 2 : (previousOpen + previousClose) / 2;
    const haHigh = Math.max(bar.high, haOpen, haClose);
    const haLow = Math.min(bar.low, haOpen, haClose);
    result.push({ open: haOpen, high: haHigh, low: haLow, close: haClose });
    previousOpen = haOpen;
    previousClose = haClose;
  });
  return result;
};

const normalizePeriod = (period: number): number => {
  if (!Number.isFinite(period)) return 1;
  return Math.max(1, Math.floor(period));
};

/** Rolling simple moving average. Returns null before the first complete window. */
export const computeSma = (
  values: ReadonlyArray<number>,
  period: number,
): ReadonlyArray<number | null> => {
  const window = normalizePeriod(period);
  const result: (number | null)[] = [];
  let sum = 0;
  for (let index = 0; index < values.length; index += 1) {
    sum += values[index] ?? 0;
    if (index >= window) sum -= values[index - window] ?? 0;
    result.push(index >= window - 1 ? sum / window : null);
  }
  return result;
};

/** Standard exponential moving average seeded with the first SMA window. */
export const computeEma = (
  values: ReadonlyArray<number>,
  period: number,
): ReadonlyArray<number | null> => {
  const window = normalizePeriod(period);
  const result: (number | null)[] = Array.from({ length: values.length }, () => null);
  if (values.length < window) return result;
  let seed = 0;
  for (let index = 0; index < window; index += 1) {
    seed += values[index] ?? 0;
  }
  const seedValue = seed / window;
  result[window - 1] = seedValue;
  const alpha = 2 / (window + 1);
  for (let index = window; index < values.length; index += 1) {
    const previous = result[index - 1] ?? seedValue;
    result[index] = (values[index] ?? 0) * alpha + previous * (1 - alpha);
  }
  return result;
};

/** Cumulative volume-weighted average price. */
export const computeVwap = (bars: ReadonlyArray<OhlcPoint>): ReadonlyArray<number | null> => {
  let cumulativePriceVolume = 0;
  let cumulativeVolume = 0;
  return bars.map((bar) => {
    const typical = (bar.high + bar.low + bar.close) / 3;
    const volume = bar.volume ?? 0;
    cumulativePriceVolume += typical * volume;
    cumulativeVolume += volume;
    return cumulativeVolume > 0 ? cumulativePriceVolume / cumulativeVolume : null;
  });
};

/** Bollinger Bands using SMA and population standard deviation. */
export const computeBollinger = (
  values: ReadonlyArray<number>,
  period = 20,
  stdDev = 2,
): ReadonlyArray<BollingerPoint> => {
  const window = normalizePeriod(period);
  const middle = computeSma(values, window);
  return values.map((_, index) => {
    const avg = middle[index];
    if (avg === null || avg === undefined) return { middle: null, upper: null, lower: null };
    let variance = 0;
    for (let cursor = index - window + 1; cursor <= index; cursor += 1) {
      const diff = (values[cursor] ?? 0) - avg;
      variance += diff * diff;
    }
    const deviation = Math.sqrt(variance / window);
    return {
      middle: avg,
      upper: avg + stdDev * deviation,
      lower: avg - stdDev * deviation,
    };
  });
};

const rsiValue = (avgGain: number, avgLoss: number): number => {
  if (avgLoss === 0 && avgGain === 0) return 50;
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
};

/** Wilder-smoothed relative strength index. */
export const computeRsi = (
  values: ReadonlyArray<number>,
  period = 14,
): ReadonlyArray<number | null> => {
  const window = normalizePeriod(period);
  const result: (number | null)[] = Array.from({ length: values.length }, () => null);
  if (values.length <= window) return result;
  let gainSum = 0;
  let lossSum = 0;
  for (let index = 1; index <= window; index += 1) {
    const change = (values[index] ?? 0) - (values[index - 1] ?? 0);
    if (change > 0) gainSum += change;
    if (change < 0) lossSum -= change;
  }
  let avgGain = gainSum / window;
  let avgLoss = lossSum / window;
  result[window] = rsiValue(avgGain, avgLoss);
  for (let index = window + 1; index < values.length; index += 1) {
    const change = (values[index] ?? 0) - (values[index - 1] ?? 0);
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    avgGain = (avgGain * (window - 1) + gain) / window;
    avgLoss = (avgLoss * (window - 1) + loss) / window;
    result[index] = rsiValue(avgGain, avgLoss);
  }
  return result;
};

/** Moving average convergence divergence with an aligned signal line and histogram. */
export const computeMacd = (
  values: ReadonlyArray<number>,
  fast = 12,
  slow = 26,
  signal = 9,
): ReadonlyArray<MacdPoint> => {
  const fastEma = computeEma(values, fast);
  const slowEma = computeEma(values, slow);
  const macd: (number | null)[] = values.map((_, index) => {
    const fastValue = fastEma[index];
    const slowValue = slowEma[index];
    if (fastValue === null || fastValue === undefined) return null;
    if (slowValue === null || slowValue === undefined) return null;
    return fastValue - slowValue;
  });
  const compactMacd: number[] = [];
  const compactIndices: number[] = [];
  macd.forEach((value, index) => {
    if (value !== null) {
      compactMacd.push(value);
      compactIndices.push(index);
    }
  });
  const compactSignal = computeEma(compactMacd, signal);
  const alignedSignal: (number | null)[] = Array.from({ length: values.length }, () => null);
  compactSignal.forEach((value, compactIndex) => {
    if (value === null) return;
    const target = compactIndices[compactIndex];
    if (target !== undefined) alignedSignal[target] = value;
  });
  return values.map((_, index) => {
    const macdValue = macd[index] ?? null;
    const signalValue = alignedSignal[index] ?? null;
    const histogram = macdValue !== null && signalValue !== null ? macdValue - signalValue : null;
    return { macd: macdValue, signal: signalValue, histogram };
  });
};

/** Running peak drawdown in percent (always zero or negative). */
export const computeDrawdown = (values: ReadonlyArray<number>): ReadonlyArray<number> => {
  let peak = -Infinity;
  return values.map((value) => {
    peak = Math.max(peak, value);
    return peak > 0 ? ((value - peak) / peak) * 100 : 0;
  });
};

/** Normalize a series to a copy, base 100, or percent change from the first non-zero value. */
export const normalizeSeries = (
  values: ReadonlyArray<number>,
  mode: NormalizeMode,
): ReadonlyArray<number> => {
  if (mode === "none") return values.slice();
  const base = values.find((value) => Number.isFinite(value) && value !== 0);
  if (base === undefined) {
    return mode === "percentChange" ? values.map(() => 0) : values.slice();
  }
  if (mode === "base100") return values.map((value) => (value / base) * 100);
  return values.map((value) => ((value - base) / Math.abs(base)) * 100);
};

/** Compute floating or anchored spans for a waterfall chart. */
export const computeWaterfallSpans = (
  rows: ReadonlyArray<WaterfallInput>,
): ReadonlyArray<WaterfallSpan> => {
  let running = 0;
  return rows.map((row) => {
    const role = row.role ?? "delta";
    if (role === "delta") {
      const start = running;
      const end = running + row.y;
      running = end;
      return { start, end, delta: row.y, role };
    }
    running = row.y;
    return { start: 0, end: row.y, delta: row.y, role };
  });
};

const quantile = (sorted: ReadonlyArray<number>, p: number): number => {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * p;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  const lower = sorted[lowerIndex] ?? sorted[sorted.length - 1] ?? 0;
  const upper = sorted[upperIndex] ?? lower;
  const fraction = position - lowerIndex;
  return lower + (upper - lower) * fraction;
};

const clampBinCount = (count: number): number => Math.max(4, Math.min(24, count));

/** Histogram bins using Freedman-Diaconis with a Sturges fallback. */
export const computeHistogramBins = (
  values: ReadonlyArray<number>,
  binCount?: number,
): ReadonlyArray<HistogramBin> => {
  const entries: Array<{ readonly value: number; readonly index: number }> = [];
  values.forEach((value, index) => {
    if (Number.isFinite(value)) entries.push({ value, index });
  });
  const total = entries.length;
  if (total === 0) return [];
  let min = Infinity;
  let max = -Infinity;
  for (const entry of entries) {
    if (entry.value < min) min = entry.value;
    if (entry.value > max) max = entry.value;
  }
  if (min === max) {
    return [
      {
        x0: min,
        x1: max,
        count: total,
        freq: 1,
        indices: entries.map((entry) => entry.index),
      },
    ];
  }
  let count = 0;
  if (binCount !== undefined && Number.isFinite(binCount) && binCount >= 1) {
    count = Math.max(1, Math.floor(binCount));
  }
  if (count === 0) {
    const sorted = entries.map((entry) => entry.value).sort((a, b) => a - b);
    const iqr = quantile(sorted, 0.75) - quantile(sorted, 0.25);
    const fdWidth = (2 * iqr) / Math.cbrt(total);
    const fdCount =
      Number.isFinite(fdWidth) && fdWidth > 0 ? Math.ceil((max - min) / fdWidth) : Number.NaN;
    if (Number.isFinite(fdCount) && fdCount >= 1) {
      count = Math.max(1, fdCount);
    } else {
      count = clampBinCount(Math.ceil(Math.log2(total) + 1));
    }
  }
  const width = (max - min) / count;
  const bins: MutableBin[] = Array.from({ length: count }, (_, index) => ({
    x0: min + index * width,
    x1: index === count - 1 ? max : min + (index + 1) * width,
    count: 0,
    indices: [],
  }));
  for (const entry of entries) {
    const raw = entry.value === max ? count - 1 : Math.floor((entry.value - min) / width);
    const target = Math.max(0, Math.min(count - 1, raw));
    const bin = bins[target];
    if (bin !== undefined) {
      bin.count += 1;
      bin.indices.push(entry.index);
    }
  }
  return bins.map((bin) => ({
    x0: bin.x0,
    x1: bin.x1,
    count: bin.count,
    freq: bin.count / total,
    indices: bin.indices,
  }));
};

/** Compute a five-number summary with Tukey fence outliers. */
export const computeBoxplotStats = (values: ReadonlyArray<number>): BoxplotStats => {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) {
    return { min: 0, q1: 0, median: 0, q3: 0, max: 0, outliers: [] };
  }
  const q1 = quantile(sorted, 0.25);
  const median = quantile(sorted, 0.5);
  const q3 = quantile(sorted, 0.75);
  const iqr = q3 - q1;
  const lowerFence = q1 - 1.5 * iqr;
  const upperFence = q3 + 1.5 * iqr;
  const inFence = sorted.filter((value) => value >= lowerFence && value <= upperFence);
  const outliers = sorted.filter((value) => value < lowerFence || value > upperFence);
  return {
    min: inFence[0] ?? sorted[0] ?? 0,
    q1,
    median,
    q3,
    max: inFence.at(-1) ?? sorted.at(-1) ?? 0,
    outliers,
  };
};

const worstAspect = <T>(row: ReadonlyArray<TreemapCell<T>>, side: number): number => {
  if (row.length === 0 || side <= 0) return Number.POSITIVE_INFINITY;
  let sum = 0;
  let maxArea = 0;
  let minArea = Number.POSITIVE_INFINITY;
  for (const cell of row) {
    sum += cell.area;
    maxArea = Math.max(maxArea, cell.area);
    minArea = Math.min(minArea, cell.area);
  }
  if (sum <= 0 || minArea === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
  const sideSquared = side * side;
  return Math.max((sideSquared * maxArea) / (sum * sum), (sum * sum) / (sideSquared * minArea));
};

/** Lay out positive weighted items as a Bruls-Huizing-van Wijk squarified treemap. */
export const squarifyTreemap = <T>(
  items: ReadonlyArray<TreemapItem<T>>,
  x: number,
  y: number,
  width: number,
  height: number,
): ReadonlyArray<TreemapRect<T>> => {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return [];
  const valid = items
    .filter((item) => Number.isFinite(item.value) && item.value > 0)
    .slice()
    .sort((a, b) => b.value - a.value);
  if (valid.length === 0) return [];
  const totalValue = valid.reduce((sum, item) => sum + item.value, 0);
  if (!Number.isFinite(totalValue) || totalValue <= 0) return [];
  const totalArea = width * height;
  const cells: TreemapCell<T>[] = valid.map((item) => ({
    item,
    area: (item.value / totalValue) * totalArea,
  }));
  const result: TreemapRect<T>[] = [];
  let rectX = x;
  let rectY = y;
  let rectWidth = width;
  let rectHeight = height;
  let remaining = cells;
  while (remaining.length > 0) {
    const side = Math.min(rectWidth, rectHeight);
    const row: TreemapCell<T>[] = [];
    let cursor = 0;
    while (cursor < remaining.length) {
      const candidate = remaining[cursor];
      if (candidate === undefined) break;
      if (row.length === 0) {
        row.push(candidate);
        cursor += 1;
        continue;
      }
      const currentWorst = worstAspect(row, side);
      const nextWorst = worstAspect([...row, candidate], side);
      if (nextWorst <= currentWorst) {
        row.push(candidate);
        cursor += 1;
        continue;
      }
      break;
    }
    const rowCells = remaining.slice(0, Math.max(1, cursor));
    const isLastRow = rowCells.length === remaining.length;
    let rowArea = 0;
    for (const cell of rowCells) rowArea += cell.area;
    if (rectWidth <= rectHeight) {
      let cursorY = rectY;
      const rowEnd = rectY + rectHeight;
      for (let index = 0; index < rowCells.length; index += 1) {
        const cell = rowCells[index];
        if (cell === undefined) continue;
        const isLastCell = isLastRow && index === rowCells.length - 1;
        const cellHeight = isLastCell
          ? Math.max(0, rowEnd - cursorY)
          : Math.max(0, rectWidth > 0 ? cell.area / rectWidth : 0);
        result.push({
          datum: cell.item.datum,
          x: rectX,
          y: cursorY,
          width: Math.max(0, rectWidth),
          height: cellHeight,
          value: cell.item.value,
          group: cell.item.group,
        });
        cursorY += cellHeight;
      }
      const used = isLastRow ? rectHeight : Math.max(0, rectWidth > 0 ? rowArea / rectWidth : 0);
      rectY += used;
      rectHeight = Math.max(0, rectHeight - used);
    } else {
      let cursorX = rectX;
      const rowEnd = rectX + rectWidth;
      for (let index = 0; index < rowCells.length; index += 1) {
        const cell = rowCells[index];
        if (cell === undefined) continue;
        const isLastCell = isLastRow && index === rowCells.length - 1;
        const cellWidth = isLastCell
          ? Math.max(0, rowEnd - cursorX)
          : Math.max(0, rectHeight > 0 ? cell.area / rectHeight : 0);
        result.push({
          datum: cell.item.datum,
          x: cursorX,
          y: rectY,
          width: cellWidth,
          height: Math.max(0, rectHeight),
          value: cell.item.value,
          group: cell.item.group,
        });
        cursorX += cellWidth;
      }
      const used = isLastRow ? rectWidth : Math.max(0, rectHeight > 0 ? rowArea / rectHeight : 0);
      rectX += used;
      rectWidth = Math.max(0, rectWidth - used);
    }
    remaining = remaining.slice(rowCells.length);
  }
  return result;
};
