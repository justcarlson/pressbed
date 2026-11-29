/**
 * Pure rules for the HTML security boundary: the constants, URL, CSS and srcset helpers that the
 * validator uses. Each function follows its Python twin in `tailplan_server.py` rule for rule,
 * including the places where Python and JavaScript read a string differently (white space, `\b`,
 * `urllib.parse`).
 */
import { unescape } from "@pressbed/ui/html-parser";
import { PY_SPACE, fmtFixed, isSpaceChar, pyStrip } from "@pressbed/ui/py";
import { pyRegex } from "@pressbed/ui/pyre";
import { Predicate } from "effect";
import { normalizeIp } from "./audit-rules.ts";

export const MAX_HTML_BYTES = 512 * 1024;
export const MAX_PAGES_PER_UPLOAD = 50;
export const MAX_DEPTH = 512;

const set = (...values: ReadonlyArray<string>): ReadonlySet<string> => new Set(values);
const union = (...sets: ReadonlyArray<ReadonlySet<string>>): ReadonlySet<string> =>
  new Set(sets.flatMap((one) => [...one]));

export const EMBED_FIX = "Link to the page instead of embedding it.";
export const BLOCKED_TAGS_WITH_FIX: ReadonlyMap<string, string> = new Map([
  ["applet", EMBED_FIX],
  ["base", "Remove the base tag."],
  ["embed", EMBED_FIX],
  ["form", "Forms cannot submit on Pressbed. Use inputs without a form wrapper."],
  ["frame", EMBED_FIX],
  ["iframe", EMBED_FIX],
  ["noembed", "Remove obsolete noembed tags."],
  ["noframes", "Remove obsolete noframes tags."],
  ["object", EMBED_FIX],
  ["plaintext", "Remove obsolete plaintext tags."],
  ["xmp", "Use a pre and code block instead of xmp."],
]);
export const EXECUTABLE_SCRIPT_TYPES = set(
  "",
  "text/javascript",
  "application/javascript",
  "module",
);
export const DATA_SCRIPT_TYPES = set(
  "application/json",
  "application/ld+json",
  "text/plain",
  "text/template",
  "text/html",
  "text/markdown",
  "text/csv",
);
export const ALLOWED_LINK_RELS = set(
  "stylesheet",
  "alternate",
  "icon",
  "shortcut",
  "apple-touch-icon",
  "preconnect",
  "dns-prefetch",
);
export const EVENT_HANDLER_ATTRS: ReadonlySet<string> = new Set(
  (
    "abort afterprint animationcancel animationend animationiteration animationstart " +
    "auxclick beforecopy beforecut beforeinput beforematch beforepaste beforeprint " +
    "beforetoggle beforeunload beforexrselect begin blur cancel canplay " +
    "canplaythrough change click close command contentvisibilityautostatechange " +
    "contextlost contextmenu contextrestored copy cuechange cut dblclick devicemotion " +
    "deviceorientation deviceorientationabsolute drag dragend dragenter dragexit " +
    "dragleave dragover dragstart drop durationchange emptied encrypted end ended " +
    "error focus focusin focusout formdata freeze fullscreenchange fullscreenerror " +
    "gesturechange gestureend gesturestart gotpointercapture hashchange input " +
    "invalid keydown keypress keyup languagechange load loadeddata loadedmetadata " +
    "loadstart lostpointercapture message messageerror mousedown mouseenter " +
    "mouseleave mousemove mouseout mouseover mouseup mousewheel offline online " +
    "orientationchange pagehide pagereveal pageshow pageswap paste pause play " +
    "playing pointercancel pointerdown pointerenter pointerleave pointermove " +
    "pointerout pointerover pointerrawupdate pointerup popstate prerenderingchange " +
    "progress ratechange readystatechange rejectionhandled repeat reset resize " +
    "resume scroll scrollend scrollsnapchange scrollsnapchanging search " +
    "securitypolicyviolation seeked seeking select selectionchange selectstart " +
    "slotchange stalled storage submit suspend timeupdate toggle touchcancel " +
    "touchend touchmove touchstart transitioncancel transitionend transitionrun " +
    "transitionstart unhandledrejection unload visibilitychange volumechange waiting " +
    "waitingforkey webkitanimationend webkitanimationiteration webkitanimationstart " +
    "webkitfullscreenchange webkitfullscreenerror webkittransitionend wheel zoom"
  )
    .split(" ")
    .map((event) => `on${event}`),
);
export const EMBED_SRC_TAGS = set("img", "video", "audio", "source", "track");
export const VOID_ELEMENTS = set(
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
);

export interface SandboxApi {
  readonly code: string;
  readonly pattern: RegExp;
  readonly message: string;
  readonly fix: string;
}
export const SANDBOX_APIS: ReadonlyArray<SandboxApi> = [
  {
    code: "sandbox-storage",
    pattern: pyRegex("\\b(?:localStorage|sessionStorage|indexedDB)\\b"),
    message: "Scripts use browser storage, which throws in the Pressbed sandbox.",
    fix: "Keep state in memory or in location.hash.",
  },
  {
    code: "sandbox-cookie",
    pattern: pyRegex("\\bdocument\\.cookie\\b"),
    message: "Scripts use document.cookie, which throws in the Pressbed sandbox.",
    fix: "Keep state in memory or in location.hash.",
  },
  {
    code: "sandbox-network",
    pattern: pyRegex("\\bfetch\\s*\\(|\\bXMLHttpRequest\\b|\\bWebSocket\\b|\\bEventSource\\b"),
    message: "Scripts make network requests, which the Pressbed sandbox blocks.",
    fix: 'Inline the data in the page, for example in a <script type="application/json"> block.',
  },
  {
    code: "sandbox-dialog",
    pattern: pyRegex("\\b(?:alert|confirm|prompt)\\s*\\("),
    message: "Scripts use alert/confirm/prompt, which do nothing in the Pressbed sandbox.",
    fix: "Show messages in the page instead.",
  },
  {
    code: "sandbox-worker",
    pattern: pyRegex("\\bnew\\s+(?:Shared)?Worker\\b"),
    message: "Scripts start workers, which the Pressbed sandbox blocks.",
    fix: "Run the code on the main thread.",
  },
];
export const URL_ATTRIBUTES = set(
  "action",
  "background",
  "cite",
  "data",
  "formaction",
  "href",
  "poster",
  "src",
  "xlink:href",
);
export const SMIL_ANIMATION_TAGS = set("animate", "animatemotion", "animatetransform", "set");
export const FOREIGN_ROOT_TAGS = set("svg", "math");
export const SVG_INTEGRATION_TAGS = set("desc", "foreignobject", "title");
export const MATH_TEXT_INTEGRATION_TAGS = set("mi", "mn", "mo", "ms", "mtext");
export const MATH_TEXT_FOREIGN_EXCEPTIONS = set("malignmark", "mglyph");
export const FOREIGN_MODES = set("svg", "math");
export const INTEGRATION_MODES = set("svg_html", "math_html", "math_text");
export const HTML_SCOPE_BARRIERS = set(
  "applet",
  "caption",
  "html",
  "marquee",
  "object",
  "select",
  "table",
  "td",
  "template",
  "th",
);
export const HEADING_TAGS = set("h1", "h2", "h3", "h4", "h5", "h6");
export const HTML_SCOPED_CLOSE_TAGS = union(
  HEADING_TAGS,
  set(
    "address",
    "article",
    "aside",
    "blockquote",
    "button",
    "caption",
    "center",
    "colgroup",
    "dd",
    "details",
    "dialog",
    "dir",
    "div",
    "dl",
    "dt",
    "fieldset",
    "figcaption",
    "figure",
    "footer",
    "form",
    "header",
    "hgroup",
    "listing",
    "main",
    "menu",
    "nav",
    "ol",
    "pre",
    "search",
    "section",
    "select",
    "summary",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "ul",
  ),
);
export const HTML_SPECIAL_TAGS = union(
  HTML_SCOPE_BARRIERS,
  HTML_SCOPED_CLOSE_TAGS,
  set(
    "area",
    "base",
    "basefont",
    "bgsound",
    "body",
    "br",
    "col",
    "embed",
    "frame",
    "frameset",
    "head",
    "hr",
    "iframe",
    "img",
    "input",
    "keygen",
    "li",
    "link",
    "meta",
    "noembed",
    "noframes",
    "noscript",
    "p",
    "param",
    "plaintext",
    "script",
    "source",
    "style",
    "textarea",
    "title",
    "track",
    "wbr",
    "xmp",
  ),
);
export const SELECT_CLOSING_TAGS = set("input", "keygen", "select", "textarea");
export const SELECT_INNER_TAGS = set("hr", "optgroup", "option", "script", "template");
export const TABLE_STRUCTURE_TAGS = set(
  "caption",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
);
export const TABLE_CELL_CLOSERS = set(
  "caption",
  "col",
  "colgroup",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
);
export const TABLE_ROW_GROUPS = set("tbody", "tfoot", "thead");
export const FOREIGN_BREAKOUT_TAGS = set(
  "b",
  "big",
  "blockquote",
  "body",
  "br",
  "center",
  "code",
  "dd",
  "div",
  "dl",
  "dt",
  "em",
  "embed",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "hr",
  "i",
  "img",
  "li",
  "listing",
  "menu",
  "meta",
  "nobr",
  "ol",
  "p",
  "pre",
  "ruby",
  "s",
  "small",
  "span",
  "strong",
  "strike",
  "sub",
  "sup",
  "table",
  "tt",
  "u",
  "ul",
  "var",
);
export const SECURITY_SENSITIVE_ATTRIBUTES = union(
  URL_ATTRIBUTES,
  set("http-equiv", "imagesrcset", "rel", "srcdoc", "srcset", "style", "type"),
);
export const BLOCKED_URL_SCHEMES = set("file", "javascript", "vbscript");
export const OPTIONAL_CLOSE_SIBLINGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["dd", set("dd", "dt")],
  ["dt", set("dd", "dt")],
  ["li", set("li")],
  ["optgroup", set("optgroup", "option")],
  ["option", set("option")],
  ["p", set("p")],
  ["rp", set("rp", "rt")],
  ["rt", set("rp", "rt")],
  ["tbody", set("tbody", "tfoot", "thead")],
  ["td", set("td", "th")],
  ["tfoot", set("tbody", "tfoot", "thead")],
  ["th", set("td", "th")],
  ["thead", set("tbody", "tfoot", "thead")],
  ["tr", set("td", "th", "tr")],
]);
export const P_CLOSING_BLOCKS = set(
  "address",
  "article",
  "aside",
  "blockquote",
  "details",
  "dialog",
  "dd",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
);

export const VIEWPORT_RE = pyRegex("<meta\\b[^>]*\\bname\\s*=\\s*['\"]?viewport\\b", "i");
export const TITLE_RE = pyRegex("<\\s*title\\b[^>]*>(.*?)<\\s*/\\s*title\\s*>", "is");
export const SELECT_RE = pyRegex("<select\\b", "i");
export const DUAL_MODE_RE = pyRegex("<(?:svg|math|select|noscript)\\b", "i");
export const NOSCRIPT_RE = pyRegex("<noscript\\b", "i");
export const RAWTEXT_CLOSE_IN_COMMENT_RE = pyRegex(
  "</(?:style|title|textarea|noscript)\\b[^>]*>",
  "i",
);
const META_TAG_RAW_RE = pyRegex("<meta\\b[^>]*>", "gis");
const META_REFRESH_ATTR_RE = pyRegex(
  `(?:^|[\\s/])http-equiv\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s/>]+))`,
  "gis",
);
const CSS_URL_RE = pyRegex(`url\\s*\\(\\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^)"']+))`, "gis");
const CSS_IMPORT_RE = pyRegex(`@import\\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$))`, "gis");
const CSS_EXPRESSION_RE = pyRegex("expression\\s*\\(|behavior\\s*:", "i");
const SPACE_RUN = new RegExp(`[${PY_SPACE}]+`, "u");
// oxlint-disable-next-line no-control-regex
const CONTROL_RUN = /[\u0000-\u0020\u007f]+/g;
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):/iu;
const LOCAL_REFERENCE_RE = /^(?:https?:|data:|blob:|\/\/)/u;

/** Python `str.split()` with no arguments. */
export const pySplit = (text: string): ReadonlyArray<string> => {
  const trimmed = pyStrip(text);
  return trimmed === "" ? [] : trimmed.split(SPACE_RUN);
};

/** Compare strings by code point, as Python sorts `str`. */
export const compareCodePoints = (a: string, b: string): number => {
  const left = Array.from(a);
  const right = Array.from(b);
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const x = left[i]?.codePointAt(0) ?? 0;
    const y = right[i]?.codePointAt(0) ?? 0;
    if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return left.length - right.length;
};

export const sortedCodePoints = (values: Iterable<string>): Array<string> =>
  [...values].sort(compareCodePoints);

/** The first `count` Python characters (code points) of a string. */
/** True when the text holds a lone surrogate. Python `str` cannot encode one to UTF-8. */
export const hasLoneSurrogate = (text: string): boolean => /\p{Surrogate}/u.test(text);

export const codePointSlice = (text: string, count: number): string =>
  Array.from(text).slice(0, count).join("");

const PERCENT_RUN = /(?:%[0-9A-Fa-f]{2})+/g;
const utf8 = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

/** Python `urllib.parse.unquote` with the default UTF-8 and `replace`. */
export const pyUnquote = (text: string): string => {
  if (!text.includes("%")) {
    return text;
  }
  return text.replace(PERCENT_RUN, (run) => {
    const bytes = new Uint8Array(run.length / 3);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
    }
    return utf8.decode(bytes);
  });
};

/** Python `_has_unsafe_scheme`. */
export const hasUnsafeScheme = (value: string): boolean => {
  let decoded = unescape(value);
  for (let round = 0; round < 3; round++) {
    const expanded = pyUnquote(decoded);
    if (expanded === decoded) {
      break;
    }
    decoded = expanded;
  }
  const compact = decoded.replace(CONTROL_RUN, "");
  const match = SCHEME_RE.exec(compact);
  return match !== null && BLOCKED_URL_SCHEMES.has((match[1] ?? "").toLowerCase());
};

const isHexChar = (ch: string): boolean => /^[0-9a-fA-F]$/u.test(ch);

/** Python `_decode_css_escapes`. */
export const decodeCssEscapes = (value: string): string => {
  const decoded: Array<string> = [];
  let index = 0;
  while (index < value.length) {
    if (value.charAt(index) !== "\\") {
      decoded.push(value.charAt(index));
      index += 1;
      continue;
    }
    index += 1;
    if (index === value.length) {
      break;
    }
    const here = value.charAt(index);
    if (here === "\n" || here === "\f") {
      index += 1;
      continue;
    }
    if (here === "\r") {
      index += 1;
      if (index < value.length && value.charAt(index) === "\n") {
        index += 1;
      }
      continue;
    }
    const escapeStart = index;
    while (index < value.length && index - escapeStart < 6 && isHexChar(value.charAt(index))) {
      index += 1;
    }
    if (index > escapeStart) {
      const codepoint = Number.parseInt(value.slice(escapeStart, index), 16);
      if (index < value.length && " \t\n\r\f".includes(value.charAt(index))) {
        index += 1;
      }
      if (codepoint === 0 || codepoint > 0x10ffff || (codepoint >= 0xd800 && codepoint <= 0xdfff)) {
        decoded.push("\ufffd");
      } else {
        decoded.push(String.fromCodePoint(codepoint));
      }
      continue;
    }
    decoded.push(value.charAt(index));
    index += 1;
  }
  return decoded.join("");
};

/** Python `_strip_css_comments`. */
export const stripCssComments = (value: string): string => {
  const out: Array<string> = [];
  let index = 0;
  const length = value.length;
  let quote: string | undefined = undefined;
  const escapeSpan = (at: number): number =>
    value.charAt(at + 1) === "\r" && at + 2 < length && value.charAt(at + 2) === "\n" ? 3 : 2;
  while (index < length) {
    const ch = value.charAt(index);
    if (Predicate.isNotUndefined(quote)) {
      if (ch === "\\" && index + 1 < length) {
        const span = escapeSpan(index);
        out.push(value.slice(index, index + span));
        index += span;
        continue;
      }
      out.push(ch);
      if (ch === "\n" || ch === "\r" || ch === "\f" || ch === quote) {
        quote = undefined;
      }
      index += 1;
      continue;
    }
    if (ch === "\\" && index + 1 < length) {
      const span = escapeSpan(index);
      out.push(value.slice(index, index + span));
      index += span;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out.push(ch);
      index += 1;
      continue;
    }
    if (ch === "/" && value.charAt(index + 1) === "*") {
      const end = value.indexOf("*/", index + 2);
      index = end === -1 ? length : end + 2;
      continue;
    }
    out.push(ch);
    index += 1;
  }
  return out.join("");
};

const firstGroup = (match: RegExpMatchArray): string => {
  for (const group of match.slice(1)) {
    if (Predicate.isNotUndefined(group)) {
      return group;
    }
  }
  return "";
};

const cssTextIsUnsafe = (text: string): boolean => {
  const urls = [
    ...[...text.matchAll(CSS_URL_RE)].map(firstGroup),
    ...[...text.matchAll(CSS_IMPORT_RE)].map(firstGroup),
  ];
  return CSS_EXPRESSION_RE.test(text) || urls.some(hasUnsafeScheme);
};

/** Python `_css_has_unsafe_url`. */
export const cssHasUnsafeUrl = (value: string): boolean => {
  const unstripped = decodeCssEscapes(value);
  const stripped = decodeCssEscapes(stripCssComments(value));
  return cssTextIsUnsafe(stripped) || cssTextIsUnsafe(unstripped);
};

/** Python `_parse_srcset_urls`. */
export const parseSrcsetUrls = (value: string): ReadonlyArray<string> => {
  const urls: Array<string> = [];
  let index = 0;
  const length = value.length;
  const at = (i: number): string => String.fromCodePoint(value.codePointAt(i) ?? 0);
  while (index < length) {
    while (index < length && " \t\n\r\f,".includes(value.charAt(index))) {
      index += 1;
    }
    if (index >= length) {
      break;
    }
    const start = index;
    while (index < length && !isSpaceChar(at(index))) {
      if (value.charAt(index) === ",") {
        const candidate = value.slice(start, index);
        if (!candidate.toLowerCase().startsWith("data:")) {
          break;
        }
      }
      index += at(index).length;
    }
    const rawUrl = value.slice(start, index);
    const endedWithComma = rawUrl.endsWith(",");
    const url = rawUrl.replace(/,+$/u, "");
    if (url !== "") {
      urls.push(url);
    }
    if (endedWithComma) {
      continue;
    }
    while (index < length && value.charAt(index) !== ",") {
      index += 1;
    }
    if (index < length && value.charAt(index) === ",") {
      index += 1;
    }
  }
  return urls;
};

/** Python `_is_local_reference`. */
export const isLocalReference = (value: string): boolean => {
  const raw = pyStrip(value).toLowerCase();
  if (raw === "" || raw.startsWith("#")) {
    return false;
  }
  return !LOCAL_REFERENCE_RE.test(raw);
};

/** Python `_has_raw_meta_refresh`. */
export const hasRawMetaRefresh = (doc: string): boolean => {
  for (const tag of doc.matchAll(META_TAG_RAW_RE)) {
    const tagText = unescape(tag[0]);
    for (const attr of tagText.matchAll(META_REFRESH_ATTR_RE)) {
      if (pyStrip(firstGroup(attr)).toLowerCase() === "refresh") {
        return true;
      }
    }
  }
  return false;
};

// oxlint-disable-next-line no-control-regex
const LEADING_C0 = /^[\u0000-\u0020]+/u;
const SCHEME_CHARS = /^[a-zA-Z0-9+.-]*$/u;
const IPV_FUTURE = /^[vV][a-fA-F0-9]+\..+$/su;

const bracketedHostOk = (hostname: string): boolean => {
  if (hostname.startsWith("v") || hostname.startsWith("V")) {
    return IPV_FUTURE.test(hostname);
  }
  // Python raises for a bracketed IPv4 address and for a bad IPv6 address.
  return hostname.includes(":") && Predicate.isNotUndefined(normalizeIp(hostname));
};

const checkNetloc = (netloc: string): boolean => {
  // Python rejects a netloc whose NFKC form gains a delimiter.
  // oxlint-disable-next-line no-control-regex
  if (netloc === "" || /^[\u0000-\u007f]*$/u.test(netloc)) {
    return true;
  }
  const trimmed = netloc
    .replaceAll("@", "")
    .replaceAll(":", "")
    .replaceAll("#", "")
    .replaceAll("?", "");
  const folded = trimmed.normalize("NFKC");
  if (trimmed === folded) {
    return true;
  }
  return !["/", "?", "#", "@", ":"].some((delimiter) => folded.includes(delimiter));
};

/**
 * Python `urlparse(url)` reduced to what the validator reads: the scheme and `.hostname`.
 * It returns `undefined` where Python raises `ValueError` or has no host.
 */
export const parseUrlHost = (
  url: string,
): { readonly scheme: string; readonly hostname: string | undefined } | undefined => {
  let rest = url.replace(LEADING_C0, "").replace(/[\t\r\n]/gu, "");
  let scheme = "";
  const colon = rest.indexOf(":");
  if (colon > 0 && /^[a-zA-Z]/u.test(rest) && SCHEME_CHARS.test(rest.slice(0, colon))) {
    scheme = rest.slice(0, colon).toLowerCase();
    rest = rest.slice(colon + 1);
  }
  let netloc = "";
  if (rest.startsWith("//")) {
    let delim = rest.length;
    for (const mark of ["/", "?", "#"]) {
      const found = rest.indexOf(mark, 2);
      if (found >= 0) {
        delim = Math.min(delim, found);
      }
    }
    netloc = rest.slice(2, delim);
    const open = netloc.includes("[");
    const close = netloc.includes("]");
    if (open !== close) {
      return undefined;
    }
    if (open && close) {
      const hostinfo = netloc.slice(netloc.lastIndexOf("@") + 1);
      const bracket = hostinfo.indexOf("[");
      if (bracket >= 0) {
        if (bracket > 0) {
          return undefined;
        }
        const inside = hostinfo.slice(1);
        const end = inside.indexOf("]");
        const after = end >= 0 ? inside.slice(end + 1) : "";
        if (after !== "" && !after.startsWith(":")) {
          return undefined;
        }
        if (!bracketedHostOk(end >= 0 ? inside.slice(0, end) : inside)) {
          return undefined;
        }
      } else if (!bracketedHostOk(hostinfo.split(":")[0] ?? "")) {
        return undefined;
      }
    }
  }
  if (!checkNetloc(netloc)) {
    return undefined;
  }
  const hostinfo = netloc.slice(netloc.lastIndexOf("@") + 1);
  const bracket = hostinfo.indexOf("[");
  let host: string;
  if (bracket >= 0) {
    const inside = hostinfo.slice(bracket + 1);
    const end = inside.indexOf("]");
    host = end >= 0 ? inside.slice(0, end) : inside;
  } else {
    host = hostinfo.split(":")[0] ?? "";
  }
  if (host === "") {
    return { scheme, hostname: undefined };
  }
  const percent = host.indexOf("%");
  const hostname =
    percent < 0 ? host.toLowerCase() : host.slice(0, percent).toLowerCase() + host.slice(percent);
  return { scheme, hostname };
};

/** Python `format_bytes`. */
export const formatBytes = (size: number): string => {
  const trim = (text: string): string => text.replace(/0+$/u, "").replace(/\.$/u, "");
  if (size >= 1024 * 1024) {
    return `${trim(fmtFixed(size / (1024 * 1024), 1))} MiB`;
  }
  if (size >= 1024) {
    return `${trim(fmtFixed(size / 1024, 1))} KiB`;
  }
  return `${size} bytes`;
};

/** Python `draft_content_security_policy`. */
export const draftContentSecurityPolicy = (allowInlineScripts: boolean = false): string => {
  const inline = allowInlineScripts ? "'unsafe-inline'" : "'none'";
  const directives = [
    "default-src 'none'",
    `script-src ${inline}`,
    `script-src-attr ${inline}`,
    "style-src 'unsafe-inline' https:",
    "img-src https: data:",
    "media-src https: data:",
    "font-src https: data:",
    "connect-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ];
  if (allowInlineScripts) {
    directives.push("sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox");
  }
  return directives.join("; ");
};
