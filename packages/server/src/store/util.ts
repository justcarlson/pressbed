/**
 * Small pure helpers shared by the Store: Python-compatible time stamps, hashes, ids, text cleaning
 * and JSON. Each one matches a helper in `tailplan_server.py` so the SQLite rows stay readable by
 * both engines.
 */
import { Clock, Effect, Predicate, Schema } from "effect";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { htmlUnescape } from "@pressbed/core/html-validator";
import { PY_SPACE, pyStrip } from "@pressbed/ui/py";
import { dumps } from "@pressbed/ui/pyjson";
import { StorageError } from "./errors.ts";

/** A JSON object as stored in a `doc` column. */
export type Doc = Record<string, unknown>;

export const DRAFT_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const TITLE_RE = /<\s*title\b[^>]*>(.*?)<\s*\/\s*title\s*>/is;
const PY_WS_RUN = new RegExp(`[${PY_SPACE}]+`, "gu");

/** Python `datetime.isoformat()` of a UTC instant, with `Z` for `+00:00`. */
export const isoFromMillis = (millis: number): string => {
  const text = new Date(millis).toISOString();
  const [stamp = text] = text.split(".");
  const fraction = Math.floor(((millis % 1000) + 1000) % 1000);
  return fraction === 0 ? `${stamp}Z` : `${stamp}.${String(fraction).padStart(3, "0")}000Z`;
};

/** Python `datetime.fromisoformat(value.replace("Z", "+00:00"))` in milliseconds, or `undefined`. */
export const parseIsoMillis = (value: string): number | undefined => {
  const text = value.replace("Z", "+00:00");
  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?)?(?:([+-])(\d{2}):?(\d{2}))?$/.exec(
      text,
    );
  if (match === null) {
    return undefined;
  }
  const [, y, mo, d, h = "0", mi = "0", s = "0", frac = "0", sign, oh = "0", om = "0"] = match;
  const base = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (Number.isNaN(base)) {
    return undefined;
  }
  // Python rejects an out-of-range field; `Date.UTC` would roll it over into another date.
  const check = new Date(base);
  if (
    check.getUTCFullYear() !== Number(y) ||
    check.getUTCMonth() !== Number(mo) - 1 ||
    check.getUTCDate() !== Number(d) ||
    check.getUTCHours() !== Number(h) ||
    check.getUTCMinutes() !== Number(mi) ||
    check.getUTCSeconds() !== Number(s) ||
    Number(oh) > 23 ||
    Number(om) > 59
  ) {
    return undefined;
  }
  const offset = (Number(oh) * 60 + Number(om)) * 60_000 * (sign === "-" ? -1 : 1);
  return base + Math.floor(Number(`0.${frac}`) * 1000) - offset;
};

/** `now_iso()`: the current time from the Effect clock, in the Python format. */
export const nowIso: Effect.Effect<string> = Effect.map(Clock.currentTimeMillis, isoFromMillis);

/** Python truthiness of a JSON value. */
export const truthy = (value: unknown): boolean => {
  if (value === null || value === undefined || value === false || value === 0 || value === "") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (Predicate.isObject(value)) {
    return Object.keys(value).length > 0;
  }
  return true;
};

/** Python `first or second`, with `None` for a missing value. */
export const orElse = (first: unknown, second: unknown): unknown =>
  truthy(first) ? first : (second ?? null);

/** Python `str.casefold` for the characters a name sort meets. */
export const casefold = (text: string): string => text.toLowerCase().replaceAll("ß", "ss");

/** Python code point order for a string sort. */
export const compareText = (a: string, b: string): number => {
  // Fast path: UTF-16 unit order equals code point order until a surrogate (an astral character)
  // meets a different unit, so most strings compare with no allocation.
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) {
      continue;
    }
    if ((x < 0xd800 || x > 0xdfff) && (y < 0xd800 || y > 0xdfff)) {
      return x - y;
    }
    return compareCodePoints(a, b);
  }
  return a.length - b.length;
};

/** Slow path of `compareText`: compare by code point, so a surrogate pair sorts as one value. */
const compareCodePoints = (a: string, b: string): number => {
  const left = Array.from(a);
  const right = Array.from(b);
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const x = left[i]?.codePointAt(0) ?? 0;
    const y = right[i]?.codePointAt(0) ?? 0;
    if (x !== y) {
      return x - y;
    }
  }
  return left.length - right.length;
};

/** True when an ISO time stamp is at or before `nowMs`. A non-string never expires; a bad one has. */
export const expiredIso = (value: unknown, nowMs: number): boolean => {
  if (!Predicate.isString(value)) {
    return false;
  }
  const moment = parseIsoMillis(value);
  return moment === undefined ? true : moment <= nowMs;
};

export const sha256Text = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

export const newId = (): string => {
  let id = "";
  for (let i = 0; i < 12; i += 1) {
    id += DRAFT_ID_ALPHABET.charAt(randomInt(DRAFT_ID_ALPHABET.length));
  }
  return id;
};

/** Python `secrets.token_urlsafe(n)`. */
export const tokenUrlsafe = (bytes: number): string => randomBytes(bytes).toString("base64url");

/** Constant-time string equality (`hmac.compare_digest`). */
export const safeEqual = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
};

/** First `limit` code points of a string, as Python `text[:limit]`. */
export const pySlice = (text: string, limit: number): string =>
  text.length <= limit ? text : Array.from(text).slice(0, limit).join("");

/** `" ".join(text.split())`. */
export const collapseSpace = (text: string): string => pyStrip(text).replace(PY_WS_RUN, " ");

/** Python `clean_text`: collapse white space, cut to `limit`, `undefined` when empty. */
export const cleanText = (value: unknown, limit = 255): string | undefined => {
  if (!Predicate.isString(value)) {
    return undefined;
  }
  const text = pySlice(collapseSpace(value), limit);
  return text === "" ? undefined : text;
};

export const titleFromHtml = (doc: string, filename?: string | null): string => {
  const match = TITLE_RE.exec(doc);
  if (match !== null) {
    const inner = (match[1] ?? "").replace(/<[^>]*>/g, "");
    const text = collapseSpace(htmlUnescape(inner));
    if (text !== "") {
      return pySlice(text, 140);
    }
  }
  return pySlice(
    filename === undefined || filename === null || filename === "" ? "Tailplan Draft" : filename,
    140,
  );
};

// --- JSON ---------------------------------------------------------------------------------------

/** The `doc` column text: `json.dumps(value, separators=(",", ":"))`. */
export const docJson = (value: unknown): string => dumps(value, { compact: true });

/** The idempotency fingerprint text: compact, sorted keys, raw non-ASCII. */
export const fingerprintText = (value: unknown): string =>
  dumps(value, { compact: true, sortKeys: true }).replace(
    // An escaped backslash is consumed as a pair, so `\\u0041` stays. Python still escapes the
    // control characters below U+007F when `ensure_ascii` is off, so those stay escaped too.
    /\\(?:\\|u([0-9a-f]{4}))/g,
    (match, hex: string | undefined) =>
      hex !== undefined && Number.parseInt(hex, 16) >= 0x7f
        ? String.fromCharCode(Number.parseInt(hex, 16))
        : match,
  );

const JsonValue = Schema.fromJsonString(Schema.Json);
const decodeJson = Schema.decodeUnknownEffect(JsonValue);

/** Parse stored JSON text. A bad value is a `StorageError`, as Python raises on a corrupt row. */
export const parseJson = (text: unknown, what: string): Effect.Effect<unknown, StorageError> =>
  decodeJson(text).pipe(
    Effect.mapError(() => new StorageError({ message: `Stored ${what} is not valid JSON.` })),
  );

/** Parse a nullable JSON column; `null` or `""` reads as `empty`. */
export const parseJsonOr = (
  text: string | null,
  empty: unknown,
  what: string,
): Effect.Effect<unknown, StorageError> =>
  text === null || text === "" ? Effect.succeed(empty) : parseJson(text, what);

/** Parse stored JSON that must be an object. */
export const parseDoc = (text: unknown, what: string): Effect.Effect<Doc, StorageError> =>
  parseJson(text, what).pipe(
    Effect.flatMap((value) =>
      Predicate.isObject(value) && !Array.isArray(value)
        ? Effect.succeed(value as Doc)
        : Effect.fail(new StorageError({ message: `Stored ${what} is not an object.` })),
    ),
  );

// --- Doc readers --------------------------------------------------------------------------------

export const asString = (value: unknown): string | undefined =>
  Predicate.isString(value) ? value : undefined;

/** A string value, or `""` for anything else. */
export const asText = (value: unknown): string => (Predicate.isString(value) ? value : "");

export const asInt = (value: unknown): number | undefined =>
  Predicate.isNumber(value) && Number.isInteger(value) ? value : undefined;

export const asDoc = (value: unknown): Doc | undefined =>
  Predicate.isObject(value) && !Array.isArray(value) ? (value as Doc) : undefined;

export const asArray = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

export const asStringArray = (value: unknown): ReadonlyArray<string> =>
  asArray(value).filter(Predicate.isString);

/** Text column value: a string or `null` (`_text_or_none`). */
export const textOrNull = (value: unknown): string | null =>
  Predicate.isString(value) ? value : null;

/** Integer column value: a real integer or `null` (`_int_or_none`). */
export const intOrNull = (value: unknown): number | null => asInt(value) ?? null;

/** Python `sorted(set(...))` for strings: code point order. */
export const sortedUnique = (values: Iterable<string>): Array<string> =>
  Array.from(new Set(values)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
