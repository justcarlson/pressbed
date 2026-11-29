/**
 * Python `urllib.parse` and `json` look-alikes. The server keeps byte parity with the Python
 * original, so these follow Python's rules, not the WHATWG ones.
 */
/* oxlint-disable executor/no-redundant-primitive-cast, executor/no-try-catch-or-throw, executor/no-error-constructor, executor/no-switch-statement -- port of urllib.parse: strict decode raises like Python */

const UNRESERVED = /^[A-Za-z0-9_.~-]$/;

/** Python `quote(text, safe=...)` for UTF-8 text. */
export const quote = (text: string, safe = "/"): string => {
  let out = "";
  for (const char of text) {
    if (UNRESERVED.test(char) || safe.includes(char)) {
      out += char;
      continue;
    }
    for (const byte of new TextEncoder().encode(char)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
};

const decodeBytes = (bytes: ReadonlyArray<number>): string =>
  new TextDecoder("utf-8", { fatal: false }).decode(Uint8Array.from(bytes));

/** Python `unquote(text)`: percent-decode as UTF-8, replacing bad bytes. */
export const unquote = (text: string): string => {
  if (!text.includes("%")) {
    return text;
  }
  let out = "";
  let pending: Array<number> = [];
  const flush = () => {
    if (pending.length > 0) {
      out += decodeBytes(pending);
      pending = [];
    }
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    const hex = text.slice(index + 1, index + 3);
    if (char === "%" && /^[0-9a-fA-F]{2}$/.test(hex)) {
      pending.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      flush();
      out += char;
    }
  }
  flush();
  return out;
};

/** Python `unquote(text, errors="strict")`: undefined when the bytes are not valid UTF-8. */
export const unquoteStrict = (text: string): string | undefined => {
  if (!text.includes("%")) {
    return text;
  }
  let out = "";
  let pending: Array<number> = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const flush = (): boolean => {
    if (pending.length === 0) {
      return true;
    }
    try {
      out += decoder.decode(Uint8Array.from(pending));
    } catch {
      return false;
    }
    pending = [];
    return true;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] as string;
    const hex = text.slice(index + 1, index + 3);
    if (char === "%" && /^[0-9a-fA-F]{2}$/.test(hex)) {
      pending.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      if (!flush()) {
        return undefined;
      }
      out += char;
    }
  }
  return flush() ? out : undefined;
};

export const unquotePlus = (text: string): string => unquote(text.replaceAll("+", " "));

/**
 * Python `parse_qs`. Returns every value per key, in order. Blank values are kept only when
 * `keepBlank` is set. Throws `RangeError` when more than `maxFields` pairs appear.
 */
export const parseQs = (
  query: string,
  keepBlank = false,
  maxFields?: number,
): Record<string, Array<string>> => {
  const result: Record<string, Array<string>> = Object.create(null) as Record<
    string,
    Array<string>
  >;
  if (query === "") {
    return result;
  }
  const pairs = query.split("&");
  if (maxFields !== undefined && pairs.length > maxFields) {
    throw new RangeError("Max number of fields exceeded");
  }
  for (const pair of pairs) {
    if (pair === "") {
      continue;
    }
    const equals = pair.indexOf("=");
    if (equals < 0 && !keepBlank) {
      continue;
    }
    const key = unquotePlus(equals < 0 ? pair : pair.slice(0, equals));
    const value = unquotePlus(equals < 0 ? "" : pair.slice(equals + 1));
    if (value === "" && !keepBlank) {
      continue;
    }
    (result[key] ??= []).push(value);
  }
  return result;
};

/** Split a request target the way `urlparse(path)` does: path, query, ignoring the fragment. */
export const splitTarget = (target: string): { readonly path: string; readonly query: string } => {
  const hash = target.indexOf("#");
  const withoutFragment = hash < 0 ? target : target.slice(0, hash);
  const mark = withoutFragment.indexOf("?");
  return mark < 0
    ? { path: withoutFragment, query: "" }
    : { path: withoutFragment.slice(0, mark), query: withoutFragment.slice(mark + 1) };
};

/** Python `json.dumps(value)` with default separators and `ensure_ascii=True`. */
export const pyJson = (value: unknown): string => {
  if (value === null || value === undefined) {
    return "null";
  }
  switch (typeof value) {
    case "string":
      return JSON.stringify(value).replace(
        /[\u007f-￿]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
    case "number":
      return Number.isFinite(value) ? String(value) : "null";
    case "boolean":
      return value ? "true" : "false";
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item) => pyJson(item)).join(", ")}]`;
      }
      const entries = Object.entries(value as Record<string, unknown>).filter(
        ([, item]) => item !== undefined,
      );
      return `{${entries.map(([key, item]) => `${pyJson(key)}: ${pyJson(item)}`).join(", ")}}`;
    }
    default:
      return "null";
  }
};
