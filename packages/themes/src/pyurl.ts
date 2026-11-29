/**
 * The parts of Python `urllib.parse` and `ipaddress` that the Markdown and Brief renderers use,
 * ported from CPython 3.14: `urlsplit`, `urlunsplit`, `parse_qsl`, `urlencode`, and the
 * `hostname` and `port` checks. Where Python raises `ValueError`, these functions return `undefined`.
 */
import { Predicate } from "effect";

export interface SplitUrl {
  readonly scheme: string;
  readonly netloc: string;
  readonly path: string;
  readonly query: string;
  readonly fragment: string;
}

const SCHEME_CHARS = /^[A-Za-z0-9+.-]*$/u;
// oxlint-disable-next-line no-control-regex
const ASCII = /^[\u0000-\u007f]*$/u;
const DIGITS = /^[0-9]+$/u;
const HEX = /^[0-9a-fA-F]*$/u;
const IPV_FUTURE = /^[vV][a-fA-F0-9]+\..+$/su;
const FORBIDDEN_AFTER_NFKC = /[/?#@:]/u;
// oxlint-disable-next-line no-control-regex
const LEADING_C0_OR_SPACE = /^[\u0000- ]+/u;

/** Python `str.partition`: split at the first separator. */
const partition = (text: string, separator: string): readonly [string, string, string] => {
  const at = text.indexOf(separator);
  return at < 0
    ? [text, "", ""]
    : [text.slice(0, at), separator, text.slice(at + separator.length)];
};

/** Python `str.rpartition`: split at the last separator. */
const rpartition = (text: string, separator: string): readonly [string, string, string] => {
  const at = text.lastIndexOf(separator);
  return at < 0
    ? ["", "", text]
    : [text.slice(0, at), separator, text.slice(at + separator.length)];
};

/** Python `str.split(separator, maxsplit)`. */
const splitMax = (text: string, separator: string, maxsplit: number): ReadonlyArray<string> => {
  const out: Array<string> = [];
  let rest = text;
  while (out.length < maxsplit) {
    const at = rest.indexOf(separator);
    if (at < 0) break;
    out.push(rest.slice(0, at));
    rest = rest.slice(at + separator.length);
  }
  out.push(rest);
  return out;
};

const validOctet = (octet: string): boolean =>
  octet.length > 0 &&
  DIGITS.test(octet) &&
  octet.length <= 3 &&
  (octet === "0" || !octet.startsWith("0")) &&
  Number(octet) <= 255;

const validIpv4 = (text: string): boolean => {
  const octets = text.split(".");
  return text.length > 0 && octets.length === 4 && octets.every(validOctet);
};

const validHextet = (hextet: string): boolean => HEX.test(hextet) && hextet.length <= 4;

/** `ipaddress.IPv6Address(text)` succeeds. Scope ids are allowed. */
const validIpv6 = (address: string): boolean => {
  if (address.includes("/")) return false;
  const [text, separator, scope] = partition(address, "%");
  if (separator !== "" && (scope === "" || scope.includes("%"))) return false;
  if (text.length === 0 || text.length > 45) return false;
  const maxParts = 9;
  const parts = [...splitMax(text, ":", maxParts)];
  if (parts.length < 3) return false;
  const last = parts[parts.length - 1] ?? "";
  if (last.includes(".")) {
    parts.pop();
    if (!validIpv4(last)) return false;
    // The two hextets that an IPv4 tail stands for always parse.
    parts.push("0", "0");
  }
  if (parts.length > maxParts) return false;
  let skip: number | undefined;
  for (let i = 1; i < parts.length - 1; i++) {
    if ((parts[i] ?? "") === "") {
      if (Predicate.isNotUndefined(skip)) return false;
      skip = i;
    }
  }
  const first = parts[0] ?? "";
  const tail = parts[parts.length - 1] ?? "";
  let hi: number;
  let lo: number;
  if (Predicate.isNotUndefined(skip)) {
    hi = skip;
    lo = parts.length - skip - 1;
    if (first === "") {
      hi -= 1;
      if (hi !== 0) return false;
    }
    if (tail === "") {
      lo -= 1;
      if (lo !== 0) return false;
    }
    if (8 - (hi + lo) < 1) return false;
  } else {
    if (parts.length !== 8 || first === "" || tail === "") return false;
    hi = parts.length;
    lo = 0;
  }
  const head = parts.slice(0, hi);
  const rear = lo === 0 ? [] : parts.slice(-lo);
  return [...head, ...rear].every(validHextet);
};

/** `_check_bracketed_host`: an IPvFuture literal or an IPv6 address. */
const bracketedHostOk = (host: string): boolean =>
  host.startsWith("v") || host.startsWith("V") ? IPV_FUTURE.test(host) : validIpv6(host);

/** `_check_bracketed_netloc`. */
const bracketedNetlocOk = (netloc: string): boolean => {
  const hostAndPort = rpartition(netloc, "@")[2];
  const [before, open, bracketed] = partition(hostAndPort, "[");
  if (open !== "") {
    if (before !== "") return false;
    const [host, , port] = partition(bracketed, "]");
    if (port !== "" && !port.startsWith(":")) return false;
    return bracketedHostOk(host);
  }
  return bracketedHostOk(partition(hostAndPort, ":")[0]);
};

/** `_checknetloc`: a non-ASCII host must not hide a delimiter under NFKC. */
const netlocOk = (netloc: string): boolean => {
  if (netloc === "" || ASCII.test(netloc)) return true;
  const stripped = netloc
    .replaceAll("@", "")
    .replaceAll(":", "")
    .replaceAll("#", "")
    .replaceAll("?", "");
  const folded = stripped.normalize("NFKC");
  return stripped === folded || !FORBIDDEN_AFTER_NFKC.test(folded);
};

/** Python `urlsplit(url)`. `undefined` stands for the `ValueError` cases. */
export const urlsplit = (input: string): SplitUrl | undefined => {
  let url = input
    .replace(LEADING_C0_OR_SPACE, "")
    .replaceAll("\t", "")
    .replaceAll("\r", "")
    .replaceAll("\n", "");
  let scheme = "";
  let netloc = "";
  const colon = url.indexOf(":");
  if (colon > 0 && /^[A-Za-z]$/u.test(url.charAt(0)) && SCHEME_CHARS.test(url.slice(0, colon))) {
    scheme = url.slice(0, colon).toLowerCase();
    url = url.slice(colon + 1);
  }
  if (url.startsWith("//")) {
    const ends = ["/", "?", "#"].map((c) => url.indexOf(c, 2)).filter((at) => at >= 0);
    const delim = ends.length === 0 ? url.length : Math.min(...ends);
    netloc = url.slice(2, delim);
    url = url.slice(delim);
    const open = netloc.includes("[");
    const close = netloc.includes("]");
    if (open !== close) return undefined;
    if (open && !bracketedNetlocOk(netloc)) return undefined;
  }
  let fragment = "";
  let query = "";
  const hash = url.indexOf("#");
  if (hash >= 0) {
    fragment = url.slice(hash + 1);
    url = url.slice(0, hash);
  }
  const mark = url.indexOf("?");
  if (mark >= 0) {
    query = url.slice(mark + 1);
    url = url.slice(0, mark);
  }
  return netlocOk(netloc) ? { scheme, netloc, path: url, query, fragment } : undefined;
};

/** `SplitResult.hostname`: lower-cased, except for an IPv6 zone. `undefined` when empty. */
export const hostnameOf = (netloc: string): string | undefined => {
  const hostinfo = rpartition(netloc, "@")[2];
  const [, open, bracketed] = partition(hostinfo, "[");
  const host = open !== "" ? partition(bracketed, "]")[0] : partition(hostinfo, ":")[0];
  if (host === "") return undefined;
  const [name, percent, zone] = partition(host, "%");
  return name.toLowerCase() + percent + zone;
};

/** `SplitResult.port` does not raise: a bad port is `false`. */
export const portOk = (netloc: string): boolean => {
  const hostinfo = rpartition(netloc, "@")[2];
  const [, open, bracketed] = partition(hostinfo, "[");
  const port =
    open !== "" ? partition(partition(bracketed, "]")[2], ":")[2] : partition(hostinfo, ":")[2];
  if (port === "") return true;
  return DIGITS.test(port) && Number(port) <= 65535;
};

/** Python `urlunsplit` for a URL whose netloc is not empty. */
export const urlunsplit = (parts: SplitUrl): string => {
  const path = parts.path !== "" && !parts.path.startsWith("/") ? `/${parts.path}` : parts.path;
  let url = `//${parts.netloc}${path}`;
  if (parts.scheme !== "") url = `${parts.scheme}:${url}`;
  if (parts.query !== "") url = `${url}?${parts.query}`;
  if (parts.fragment !== "") url = `${url}#${parts.fragment}`;
  return url;
};

const percentDecode = (text: string): string => {
  if (!text.includes("%")) return text;
  const bytes: Array<number> = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < text.length;) {
    const pair = text.slice(i + 1, i + 3);
    if (text.charAt(i) === "%" && pair.length === 2 && HEX.test(pair)) {
      bytes.push(Number.parseInt(pair, 16));
      i += 3;
    } else {
      const point = text.codePointAt(i) ?? 0;
      const char = String.fromCodePoint(point);
      bytes.push(...encoder.encode(char));
      i += char.length;
    }
  }
  return new TextDecoder("utf-8").decode(Uint8Array.from(bytes));
};

/** Python `unquote_plus`. */
const unquotePlus = (text: string): string => percentDecode(text.replaceAll("+", " "));

/** Python `parse_qsl(query, keep_blank_values=True)`. */
export const parseQsl = (query: string): ReadonlyArray<readonly [string, string]> => {
  if (query === "") return [];
  return query
    .split("&")
    .filter((field) => field !== "")
    .map((field): readonly [string, string] => {
      const [name, , value] = partition(field, "=");
      return [unquotePlus(name), unquotePlus(value)];
    });
};

const UNRESERVED = /^[A-Za-z0-9_.~-]$/u;

/** Python `quote_plus(text, safe="")`. */
const quotePlus = (text: string): string => {
  const encoder = new TextEncoder();
  let out = "";
  for (const char of text) {
    if (char === " ") out += "+";
    else if (UNRESERVED.test(char)) out += char;
    else {
      for (const byte of encoder.encode(char))
        out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
};

/** Python `urlencode(pairs)`. */
export const urlencode = (pairs: ReadonlyArray<readonly [string, string]>): string =>
  pairs.map(([name, value]) => `${quotePlus(name)}=${quotePlus(value)}`).join("&");
