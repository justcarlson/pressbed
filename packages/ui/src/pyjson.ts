/**
 * Python `json.dumps` output for plain data: ASCII only, optional indent, optional sorted keys.
 *
 * An integral float such as `1.0` prints as `1`, because JavaScript has one number type.
 * `undefined` members are left out, like `JSON.stringify` does.
 */
import { Predicate } from "effect";

export interface DumpOptions {
  /** Indent width. Left out, the output is one line with `, ` and `: ` separators. */
  readonly indent?: number;
  /** One line with `,` and `:` separators. Ignored when `indent` is set. */
  readonly compact?: boolean;
  readonly sortKeys?: boolean;
}

const ascii = (text: string): string =>
  JSON.stringify(text).replace(
    /[\u007f-￿]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const entriesOf = (value: object, sortKeys: boolean): ReadonlyArray<readonly [string, unknown]> => {
  const entries = Object.entries(value).filter(([, v]) => Predicate.isNotUndefined(v));
  // Python sorts keys by code point. Plain `<` compares UTF-16 units, the same for the BMP.
  return sortKeys ? entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : entries;
};

const dump = (value: unknown, options: DumpOptions, level: number): string => {
  if (Predicate.isNullish(value)) return "null";
  if (Predicate.isString(value)) return ascii(value);
  if (Predicate.isBoolean(value)) return value ? "true" : "false";
  if (Predicate.isNumber(value)) return JSON.stringify(value);
  const indent = options.indent;
  const colon = options.compact === true && Predicate.isUndefined(indent) ? ":" : ": ";
  const pieces = Array.isArray(value)
    ? value.map((item) => dump(item, options, level + 1))
    : Predicate.isObject(value)
      ? entriesOf(value, options.sortKeys === true).map(
          ([k, v]) => `${ascii(k)}${colon}${dump(v, options, level + 1)}`,
        )
      : [];
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  if (pieces.length === 0) return `${open}${close}`;
  if (Predicate.isUndefined(indent))
    return `${open}${pieces.join(options.compact === true ? "," : ", ")}${close}`;
  const inner = " ".repeat(indent * (level + 1));
  const outer = " ".repeat(indent * level);
  return `${open}\n${inner}${pieces.join(`,\n${inner}`)}\n${outer}${close}`;
};

/** Serialize a value the way Python `json.dumps` does with `ensure_ascii=True`. */
export const dumps = (value: unknown, options: DumpOptions = {}): string => dump(value, options, 0);
