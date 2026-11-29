/**
 * Python semantics that the web render layer needs: `str()` and `repr()` of JSON values, `or` and
 * `dict.get`, `html.escape`, `urllib.parse.quote`, `shlex.quote`, `str.capitalize`, and the UTC
 * time helpers. Each one follows CPython so the HTML stays byte for byte the same.
 */
import { Predicate } from "effect";
import { parseIsoMillis, pySlice, truthy } from "../store/util.ts";
import { htmlEscape } from "@pressbed/ui/py";

/** A session, draft or sharing payload: a plain JSON object. */
export type Json = Readonly<Record<string, unknown>>;

/** The clock that Python reads with `datetime.now(UTC)`. A `Date` or epoch milliseconds. */
export type NowInput = Date | number;

export const EMPTY: Json = Object.freeze({});

export const isDict = (value: unknown): value is Json => Predicate.isObject(value);

/** `value` when it is a JSON array, else an empty list. */
export const listOf = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

/** `value` when it is a JSON object, else an empty one. Python `value or {}`. */
export const dictOf = (value: unknown): Json => (isDict(value) ? value : EMPTY);

/** `dict.get(key)`: the value, or `undefined` for a missing key. */
export const get = (source: unknown, key: string): unknown =>
  isDict(source) && Object.hasOwn(source, key) ? source[key] : undefined;

/** `key in dict`. */
export const has = (source: unknown, key: string): boolean =>
  isDict(source) && Object.hasOwn(source, key);

/** `a or b`. */
export const pyOr = <B>(first: unknown, second: B): unknown => (truthy(first) ? first : second);

const floatRepr = (value: number): string => {
  if (Number.isNaN(value)) return "nan";
  if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
  if (value === 0) return Object.is(value, -0) ? "-0.0" : "0.0";
  const [mantissa = "", exponent = "0"] = value.toExponential().split("e");
  const exp10 = Number(exponent);
  const negative = mantissa.startsWith("-");
  const digits = mantissa.replace("-", "").replace(".", "");
  const decpt = exp10 + 1;
  let body: string;
  if (decpt > 16 || decpt <= -4) {
    const lead = digits.length > 1 ? `${digits.slice(0, 1)}.${digits.slice(1)}` : digits;
    body = `${lead}e${exp10 < 0 ? "-" : "+"}${String(Math.abs(exp10)).padStart(2, "0")}`;
  } else if (decpt <= 0) {
    body = `0.${"0".repeat(-decpt)}${digits}`;
  } else if (decpt >= digits.length) {
    body = `${digits}${"0".repeat(decpt - digits.length)}.0`;
  } else {
    body = `${digits.slice(0, decpt)}.${digits.slice(decpt)}`;
  }
  return negative ? `-${body}` : body;
};

/** A JSON number is a Python `int` when it has no fraction. */
const numberStr = (value: number): string =>
  Number.isInteger(value)
    ? Math.abs(value) < 1e21
      ? String(value === 0 ? 0 : value)
      : BigInt(value).toString()
    : floatRepr(value);

const NON_PRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

const hexPad = (code: number, width: number): string => code.toString(16).padStart(width, "0");

const strRepr = (text: string): string => {
  const mark = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = mark;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === mark || ch === "\\") out += `\\${ch}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch !== " " && NON_PRINTABLE.test(ch)) {
      out +=
        code < 0x100
          ? `\\x${hexPad(code, 2)}`
          : code < 0x10000
            ? `\\u${hexPad(code, 4)}`
            : `\\U${hexPad(code, 8)}`;
    } else out += ch;
  }
  return out + mark;
};

/** Python `repr()` of a JSON value. */
export const pyRepr = (value: unknown): string => {
  if (Predicate.isNullish(value)) return "None";
  if (Predicate.isBoolean(value)) return value ? "True" : "False";
  if (Predicate.isNumber(value)) return numberStr(value);
  if (Predicate.isString(value)) return strRepr(value);
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isDict(value)) {
    return `{${Object.entries(value)
      .map(([key, item]) => `${strRepr(key)}: ${pyRepr(item)}`)
      .join(", ")}}`;
  }
  return strRepr(String(value));
};

/** Python `str()` of a JSON value. */
export const pyStr = (value: unknown): string =>
  Predicate.isString(value) ? value : pyRepr(value);

/** `a or default`, as text. */
export const orStr = (value: unknown, fallback: string): string =>
  truthy(value) ? pyStr(value) : fallback;

/** `html.escape(str(value) if value is not None else "", quote=True)`. */
export const esc = (value: unknown): string =>
  Predicate.isNullish(value) ? "" : htmlEscape(pyStr(value));

/** Python `int(value)` for a JSON number, bool or numeric string. Anything else is 0. */
export const pyInt = (value: unknown): number => {
  if (Predicate.isNumber(value)) return Number.isFinite(value) ? Math.trunc(value) : 0;
  if (Predicate.isBoolean(value)) return value ? 1 : 0;
  if (Predicate.isString(value)) {
    const text = value.trim().replaceAll("_", "");
    return /^[+-]?\d+$/u.test(text) ? Number(text) : 0;
  }
  return 0;
};

/** `isinstance(value, int)`: a bool counts. */
export const isPyInt = (value: unknown): value is number | boolean =>
  Predicate.isBoolean(value) || (Predicate.isNumber(value) && Number.isInteger(value));

/** The number that a Python `int` holds, for a comparison. */
export const intValue = (value: unknown): number =>
  Predicate.isBoolean(value) ? (value ? 1 : 0) : Predicate.isNumber(value) ? value : 0;

/** `str.rstrip("/")`. */
export const rstripSlash = (text: string): string => text.replace(/\/+$/u, "");

const UNRESERVED = /^[A-Za-z0-9_.~-]$/u;

/** Python `urllib.parse.quote(text, safe=safe)`. */
export const quote = (text: string, safe: string): string => {
  const encoder = new TextEncoder();
  let out = "";
  for (const ch of text) {
    if (UNRESERVED.test(ch) || safe.includes(ch)) out += ch;
    else {
      for (const byte of encoder.encode(ch)) {
        out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      }
    }
  }
  return out;
};

const SHLEX_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/u;

/** Python `shlex.quote`. */
export const shlexQuote = (text: string): string =>
  text === "" ? "''" : SHLEX_SAFE.test(text) ? text : `'${text.replaceAll("'", `'"'"'`)}'`;

/** Python `str.capitalize`. */
export const capitalize = (text: string): string => {
  const [first = "", ...rest] = Array.from(text);
  return first.toUpperCase() + rest.join("").toLowerCase();
};

/** Python `text[:limit]`. */
export const head = (text: string, limit: number): string => pySlice(text, limit);

// Time helpers. Every stamp is UTC. A stamp is epoch milliseconds.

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

export const nowMillis = (now: NowInput | undefined): number =>
  Predicate.isUndefined(now) ? Date.now() : Predicate.isDate(now) ? now.getTime() : now;

/** `_stamp`: the epoch milliseconds of an ISO text, or `undefined`. */
export const stamp = (value: unknown): number | undefined =>
  Predicate.isString(value) && value !== "" ? parseIsoMillis(value) : undefined;

/** `_exact`: `2026-11-29 12:00 UTC`. */
export const exact = (value: unknown): string =>
  truthy(value) ? `${head(pyStr(value), 16).replaceAll("T", " ")} UTC` : "";

/** `_relative`: `now`, `5m`, `3h`, `2d`, or a date. */
export const relative = (moment: number | undefined, nowMs: number): string => {
  if (Predicate.isUndefined(moment)) return "";
  const seconds = (nowMs - moment) / 1000;
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)}d`;
  const date = new Date(moment);
  const label = `${MONTHS[date.getUTCMonth()] ?? ""} ${date.getUTCDate()}`;
  return date.getUTCFullYear() === new Date(nowMs).getUTCFullYear()
    ? label
    : `${label}, ${date.getUTCFullYear()}`;
};

/** `stamp.strftime("%Y-%m-%dT%H:%M:%SZ")`. */
export const isoSecond = (moment: number): string => {
  const date = new Date(moment);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}T${two(
    date.getUTCHours(),
  )}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}Z`;
};

/** `_time_tag`. */
export const timeTag = (value: unknown, nowMs: number): string => {
  const moment = stamp(value);
  if (Predicate.isUndefined(moment)) return "";
  return `<time datetime="${esc(isoSecond(moment))}" title="${esc(exact(value))}">${esc(
    relative(moment, nowMs),
  )}</time>`;
};

/** `_time_bucket`. */
export const timeBucket = (value: unknown, nowMs: number): string => {
  const moment = stamp(value);
  if (Predicate.isUndefined(moment)) return "Earlier";
  if (Math.floor(moment / DAY_MS) >= Math.floor(nowMs / DAY_MS)) return "Today";
  if (nowMs - moment < 7 * DAY_MS) return "This week";
  if (nowMs - moment < 30 * DAY_MS) return "This month";
  return "Earlier";
};
