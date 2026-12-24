/**
 * Pure finance number and UTC time formatters for browser visualizations.
 * Zero Node or Effect imports; output is deterministic across SSR and browsers.
 */

/** Supported finance value format kinds. */
export const NUMBER_FORMAT_KINDS = [
  "number",
  "currency",
  "percent",
  "percentChange",
  "bps",
  "multiple",
  "compact",
] as const;

/** Union of supported finance value format kinds. */
export type NumberFormatKind = (typeof NUMBER_FORMAT_KINDS)[number];

/** Configuration for formatting a finance value. */
export interface NumberFormatConfig {
  readonly kind: NumberFormatKind;
  readonly currencyCode?: string | undefined;
  readonly decimals?: number | undefined;
  readonly signed?: boolean | undefined;
  readonly compact?: boolean | undefined;
  readonly scale?: "percent" | "ratio" | undefined;
}

const UNICODE_MINUS = "\u2212";
const DAY_MS = 86_400_000;
const MONTHS = [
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
] as const;

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  CAD: "CA$",
  AUD: "A$",
  CHF: "CHF ",
};

const COMPACT_UNITS = [
  { suffix: "T", divisor: 1e12 },
  { suffix: "B", divisor: 1e9 },
  { suffix: "M", divisor: 1e6 },
  { suffix: "k", divisor: 1e3 },
] as const;

const pad2 = (value: number): string => String(value).padStart(2, "0");

const isNearlyInteger = (value: number): boolean => {
  const rounded = Math.round(value);
  return Math.abs(value - rounded) < 1e-9;
};

const trimTrailingZeros = (text: string): string => {
  const trimmed = text.replace(/0+$/u, "");
  return trimmed.length > 0 ? trimmed : "0";
};

const formatGrouped = (value: number, decimals: number, trim: boolean): string => {
  const fixed = value.toFixed(decimals);
  const [whole = "0", fraction] = fixed.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  if (fraction === undefined) return grouped;
  const fractionText = trim ? trimTrailingZeros(fraction) : fraction;
  if (fractionText === "0" && trim) return grouped;
  return `${grouped}.${fractionText}`;
};

const currencySymbol = (code: string): string => {
  const key = code.toUpperCase();
  return CURRENCY_SYMBOLS[key] ?? `${code} `;
};

const formatMagnitude = (
  absValue: number,
  config: NumberFormatConfig,
  kind: NumberFormatKind,
): { readonly text: string; readonly compactSuffix: string } => {
  const compactActive = kind === "compact" || config.compact === true;
  let divisor = 1;
  let compactSuffix = "";
  if (compactActive) {
    const unit = COMPACT_UNITS.find((candidate) => absValue >= candidate.divisor);
    if (unit !== undefined) {
      divisor = unit.divisor;
      compactSuffix = unit.suffix;
    }
  }
  const scaled = absValue / divisor;
  const hasDecimals = config.decimals !== undefined && Number.isFinite(config.decimals);
  let decimals: number;
  if (hasDecimals && config.decimals !== undefined) {
    decimals = Math.max(0, Math.floor(config.decimals));
  } else if (compactActive) {
    decimals = 2;
  } else if (kind === "percent") {
    decimals = isNearlyInteger(scaled) ? 0 : 1;
  } else if (kind === "percentChange") {
    decimals = 2;
  } else if (kind === "bps") {
    decimals = 0;
  } else if (kind === "multiple") {
    decimals = 1;
  } else if (kind === "currency") {
    decimals = 2;
  } else {
    decimals = isNearlyInteger(scaled) ? 0 : 2;
  }
  const trim = compactActive && !hasDecimals;
  return { text: formatGrouped(scaled, decimals, trim), compactSuffix };
};

/**
 * Format a finance value with deterministic grouping, Unicode minus and unit suffixes.
 */
export const formatFinanceValue = (
  value: number,
  config: NumberFormatConfig = { kind: "number" },
): string => {
  if (!Number.isFinite(value)) return "—";
  const { kind } = config;
  const isPercentKind = kind === "percent" || kind === "percentChange";
  const scaleFactor = isPercentKind && config.scale === "ratio" ? 100 : 1;
  const scaledValue = value * scaleFactor;
  const absValue = Math.abs(scaledValue);
  const { text, compactSuffix } = formatMagnitude(absValue, config, kind);
  const signWanted = config.signed === true || kind === "percentChange";
  const sign = scaledValue < 0 ? UNICODE_MINUS : signWanted && scaledValue > 0 ? "+" : "";
  let prefix = "";
  if (kind === "currency" || (kind === "compact" && config.currencyCode !== undefined)) {
    prefix = currencySymbol(config.currencyCode ?? "USD");
  }
  let suffix = compactSuffix;
  if (isPercentKind) suffix += "%";
  if (kind === "bps") suffix += " bps";
  if (kind === "multiple") suffix += "x";
  return `${sign}${prefix}${text}${suffix}`;
};

/** Format a value as an explicit signed delta. */
export const formatFinanceDelta = (
  value: number,
  config: NumberFormatConfig = { kind: "number" },
): string => formatFinanceValue(value, { ...config, signed: true });

const isSameUtcDay = (a: Date, b: Date): boolean =>
  a.getUTCFullYear() === b.getUTCFullYear() &&
  a.getUTCMonth() === b.getUTCMonth() &&
  a.getUTCDate() === b.getUTCDate();

/**
 * Format a UTC time-axis tick for a given visible span.
 * Uses UTC getters only so server and browser render identical labels.
 */
export const formatTimeTick = (ms: number, spanMs: number, prevMs?: number): string => {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  const month = MONTHS[date.getUTCMonth()] ?? "";
  const day = date.getUTCDate();
  const hours = pad2(date.getUTCHours());
  const minutes = pad2(date.getUTCMinutes());
  const shortYear = pad2(((year % 100) + 100) % 100);
  const prevDate = prevMs !== undefined && Number.isFinite(prevMs) ? new Date(prevMs) : undefined;
  const yearChanged = prevDate !== undefined && prevDate.getUTCFullYear() !== year;
  if (spanMs <= 2 * DAY_MS) {
    if (prevDate !== undefined && !isSameUtcDay(date, prevDate)) {
      return `${month} ${day} ${hours}:${minutes}`;
    }
    return `${hours}:${minutes}`;
  }
  if (spanMs <= 140 * DAY_MS) {
    if (yearChanged) return `${month} ${day} '${shortYear}`;
    return `${month} ${day}`;
  }
  if (spanMs <= 800 * DAY_MS) return `${month} '${shortYear}`;
  if (prevDate !== undefined && !yearChanged) return `${month} '${shortYear}`;
  return String(year);
};

/** Format a full UTC date for HUD readouts, with optional time. */
export const formatTimeFull = (ms: number, includeTime?: boolean): string => {
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const datePart = `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
  if (includeTime === true) {
    return `${datePart} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())} UTC`;
  }
  return datePart;
};

const boundaryScore = (timestamps: ReadonlyArray<number>, index: number): number => {
  if (index <= 0) return 0;
  const current = timestamps[index];
  const previous = timestamps[index - 1];
  if (current === undefined || previous === undefined) return 0;
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return 0;
  if (current === previous) return 0;
  const a = new Date(current);
  const b = new Date(previous);
  if (a.getUTCFullYear() !== b.getUTCFullYear()) return 4;
  if (a.getUTCMonth() !== b.getUTCMonth()) return 3;
  if (a.getUTCDate() !== b.getUTCDate()) return 2;
  if (a.getUTCHours() !== b.getUTCHours()) return 1;
  return 0;
};

/**
 * Select up to maxTicks evenly distributed indices, preferring calendar boundaries.
 */
export const selectTimeTickIndices = (
  timestamps: ReadonlyArray<number>,
  maxTicks = 6,
): ReadonlyArray<number> => {
  const length = timestamps.length;
  if (length === 0) return [];
  const limit = Number.isFinite(maxTicks) && maxTicks >= 1 ? Math.max(1, Math.floor(maxTicks)) : 6;
  if (limit === 1) return [0];
  if (length <= limit) return Array.from({ length }, (_, index) => index);
  const window = Math.max(1, Math.floor(length / (limit * 4)));
  const result: number[] = [0];
  for (let slot = 1; slot < limit - 1; slot += 1) {
    const base = Math.round((slot * (length - 1)) / (limit - 1));
    const minIndex = (result.at(-1) ?? 0) + 1;
    const maxIndex = length - 1 - (limit - 1 - slot);
    const start = Math.max(minIndex, Math.min(maxIndex, base));
    let best = start;
    let bestScore = boundaryScore(timestamps, best);
    for (let offset = 1; offset <= window; offset += 1) {
      const candidates = [base - offset, base + offset];
      for (const candidate of candidates) {
        if (candidate < minIndex || candidate > maxIndex) continue;
        const score = boundaryScore(timestamps, candidate);
        if (score > bestScore) {
          best = candidate;
          bestScore = score;
        }
      }
      if (bestScore >= 4) break;
    }
    result.push(best);
  }
  result.push(length - 1);
  return result;
};
