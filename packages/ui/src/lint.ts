/**
 * Static checks for Pressbed pages. Each finding is a warning, never an error.
 *
 * `lint(html)` returns a list of findings with a code, a message, and an optional fix and line.
 * The scan is text based. It first removes the Pressbed UI style block, so the bundled CSS
 * never trips a check.
 */
import { Option, Predicate } from "effect";
import { CSS_TOKEN_RE, isOptedIn, Parser, stripStamp } from "./bundler.ts";
import { getCloseMatches } from "./difflib.ts";
import { type Attrs, HtmlParser, VOID_ELEMENTS } from "./html-parser.ts";
import { pyStrip } from "./py.ts";
import { pyRegex } from "./pyre.ts";
import { knownSlots } from "./registry.ts";

const R = String.raw;

const HTML_COMMENT_RE = pyRegex(R`<!--.*?-->`, "gs");
const STYLE_RE = pyRegex(R`<style\b[^>]*>(.*?)</style\s*>`, "gsid");
const SCRIPT_RE = pyRegex(R`<script\b[^>]*>.*?</script\s*>`, "gsi");
const INLINE_STYLE_RE = pyRegex(
  R`<([a-zA-Z][\w-]*)\b[^>]*?\sstyle\s*=\s*("([^"]*)"|'([^']*)')`,
  "gsd",
);
const RULE_RE = pyRegex(R`([^{}]+)\{([^{}]*)\}`, "g");
const MEDIA_RE = pyRegex(R`@media([^{]*)\{`, "gi");
const BAD_WIDTH_RE = pyRegex(R`(?<![\d.])(?:600|640)(?:\.0+)?px\b`);
const UI_MODE_RE = pyRegex(R`<html\b[^>]*\bdata-ui-mode\s*=\s*["']?(?:light|dark)\b`, "i");
const DARK_RE = pyRegex(
  R`light-dark\s*\(|prefers-color-scheme|color-scheme\s*:[^;{}]*\bdark\b`,
  "i",
);
const DARK_META_RE = pyRegex(
  R`<meta\b(?=[^>]*\bname\s*=\s*["']?color-scheme\b)[^>]*\bcontent\s*=\s*["'][^"']*\bdark\b`,
  "i",
);
const COLOR_DECL_RE = pyRegex(
  R`(?<![\w-])(?:color|background(?:-color|-image)?|(?:border|outline)(?:-[a-z]+)*-color|fill|stroke)\s*:` +
    R`|--[\w-]+\s*:\s*(?:#|rgba?\(|hsla?\(|oklch\(|oklab\(|lab\(|lch\(|hwb\(|color\()`,
  "i",
);
const NOWRAP_RE = pyRegex(R`white-space\s*:\s*nowrap`, "i");
const ELLIPSIS_RE = pyRegex(R`text-overflow\s*:\s*ellipsis`, "i");
const PROSE_SEL_RE = pyRegex(
  R`(?<![\w-])(?:p|h[1-6]|td|th|li|dd|dt|blockquote|figcaption|summary|article)(?![\w-])` +
    R`|prose|heading|title|\bcell\b|-cell|-body|-text|-description|-reason`,
  "i",
);
const CONTROL_SEL_RE = pyRegex(
  R`(?<![\w-])(?:input|select|textarea)(?![\w-])|data-slot=["']?(?:input|select|textarea)`,
  "i",
);
const SKIP_CONTROL_RE = pyRegex(R`checkbox|radio|range|color|file|hidden`, "i");
const FONT_SIZE_RE = pyRegex(R`(?<![\w-])font-size\s*:\s*([0-9.]+)(px|rem|em)\b`, "gi");
const VIEWPORT_HEIGHT_RE = pyRegex(
  R`(?<![\w-])(?:min-|max-)?(?:height|block-size)\s*:\s*100d?vh\b`,
  "i",
);
const FIXED_RE = pyRegex(R`(?<![\w-])position\s*:\s*fixed`, "i");
const ZERO = R`0(?:px|rem|em)?`;
const BOTTOM_ZERO_RE = pyRegex(
  R`(?<![\w-])(?:bottom|inset-block-end)\s*:\s*${ZERO}\s*(?:;|$|!)` +
    R`|(?<![\w-])inset\s*:\s*auto\s+${ZERO}\s+${ZERO}(?:\s+${ZERO})?\s*(?:;|$|!)` +
    R`|(?<![\w-])inset-block\s*:\s*auto\s+${ZERO}\s*(?:;|$|!)`,
  "i",
);
const SVG_RE = pyRegex(R`<svg\b([^>]*)>(.*?)</svg\s*>`, "gsi");
const SHAPE_RE = pyRegex(R`<(?:rect|circle|ellipse|path|line|polyline|polygon)\b`, "gi");
const LINK_RE = pyRegex(R`<a\b[^>]*\bhref\s*=`, "i");
const SYMBOL_RE = pyRegex(R`<(?:symbol|use)\b`, "i");
const HIDDEN_RE = pyRegex(R`aria-hidden\s*=\s*["']?true|(?:^|\s)hidden\b`, "i");
const CHARTISH_RE = pyRegex(R`<text\b|data-series|role\s*=\s*["']img`, "i");
const NOT_NEWLINE_RE = /[^\n]/gu;
const RAW_MARKDOWN_RE = /`[^`\n]{1,60}`/u;
const RAW_MARKDOWN_SKIP = new Set([
  "code",
  "pre",
  "script",
  "style",
  "template",
  "title",
  "textarea",
]);

// Focus rings, chart tracks and table row rules carry information.
const PANEL_RE =
  /(?:^|[^\w-])(?:card|callout|panel|verdict|blockquote|article|aside|section|table)(?![\w-])/iu;
const STRICT_PANEL_RE =
  /(?:^|[^\w-])(?:card|callout|panel|verdict|blockquote|article|aside)(?![\w-])/iu;
const HAIRLINE_RE =
  /(?:^|[^\w-])(?:table|thead|tbody|tfoot|tr|th|td|header|footer|h[1-6]|hr|section)(?![\w-])|\[data-slot\s*=\s*["']?separator["']?\]/iu;
const INSTRUMENT_RE =
  /\b(?:button|input|select|textarea|dialog|meter|track|axis|tick|chart|viz)\b|(?:^|[^\w-])(?:focus(?:-visible|-within)?|active)\\:/iu;
const PSEUDO_RE = /::?(?:before|after)\b/iu;
const DIAGRAM_SCOPE_RE =
  /\[data-diagram(?:[=~|^$*]?["']?[^\]"']*["']?)?\]|\[data-slot\s*=\s*["']?diagram["']?\]|\.diagram(?![\w-])/iu;
const ARROW_PRIMITIVE_RE = /\.(?:arrow(?:head)?|chevron|caret|connector)(?![\w-])/iu;
const TRIANGLE_CLASS_RE = /\.triangle(?![\w-])/iu;
const STROKE_RE = /(?:^|;)\s*(?:width|inline-size)\s*:\s*[1-6]px\b/iu;
const GEORGIA_RE = /(?:^|;)\s*(?:font-family|--font-serif)\s*:\s*["']?Georgia["']?\s*(?:[,;!]|$)/iu;
const PURE_SPACE_MESSAGE = "A content block has an accent stroke, border or shadow.";
const PURE_SPACE_FIX =
  "Separate content with spacing and type. Keep table row rules and chart scales.";
const DECL_RE = /(?:^|;)\s*([a-z][\w-]*)\s*:\s*([^;]+)/giu;
const ZERO_LENGTH_RE = /^(?:0+(?:\.0+)?|\.0+)(?:[a-z%]+)?$/iu;
const INACTIVE_KEYWORD_RE = /^(?:none|hidden|unset|initial|revert|revert-layer)$/iu;
const TRANSPARENT_SHADOW_RE =
  /^0\s+0\s+(?:#0{3,4}|#0{6}|#0{8}|transparent|rgba?\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\))$/iu;
const HAIRLINE_PX_RE = /^(?:0+(?:\.\d+)?|\.\d+|1(?:\.0+)?)px$/iu;
const HAIRLINE_REM_RE = /^(?:0+(?:\.\d+)?|\.\d+)(?:rem|em)$/iu;
const IMPORTANT_RE = /\s*!\s*important\s*$/iu;
const DIRECTION_PROPS = new Set(["direction"]);
const LEFT_BORDER_SHORTHAND = new Set(["border-left", "border-inline-start"]);
const LEFT_BORDER_LONGHAND = new Set([
  "border-left-width",
  "border-left-style",
  "border-inline-start-width",
  "border-inline-start-style",
]);
const BOX_BORDER_WIDTH_PROPS = new Set([
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-block-width",
  "border-inline-width",
]);
const DIRECTIONAL_BORDER_PROP_RE =
  /^border-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?(?:-(?:width|style))?$/iu;
const TRANSPARENT_SIDE_PROP_RE =
  /^border-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?(?:-color)?$/iu;
const CSS_UTILITY_CLASS_RE =
  /\.(?:(?:[\w-]+\\:)+)?(border(?:-\d+|-[ls](?![a-z])(?:-[\w/[\]-]+)?|-(?:solid|dashed|dotted|double))?|shadow(?:-[\w/[\]-]+)?|drop-shadow(?:-[\w/[\]-]+)?|ring(?:-[\w/[\]-]+)?)(?![\w-])/giu;
const HTML_UTILITY_CLASS_RE =
  /^(?:border(?:-[1-9]\d*(?:\.\d+)?|-[ls](?![a-z])(?:-[\w./[\]-]+)?)?|shadow(?:-[\w./[\]-]+)?|drop-shadow(?:-[\w./[\]-]+)?|ring(?:-[\w./[\]-]+)?)$/iu;
const HTML_UTILITY_INACTIVE_RE =
  /^(?:border-(?:0|none|hidden|transparent|[ls]-(?:0|none|hidden|transparent))|shadow-none|drop-shadow-none|ring-(?:0|none|inset|offset-[\w./[\]-]+))$/iu;
const FOCUS_ACTIVE_VARIANT_RE = /(?:^|[:-])(?:focus(?:-visible|-within)?|active):/iu;
const INTERACTIVE_PSEUDO_NAMES = new Set(["focus", "focus-visible", "focus-within", "active"]);
const BORDER_STYLE_KEYWORDS = new Set([
  "none",
  "hidden",
  "dotted",
  "dashed",
  "solid",
  "double",
  "groove",
  "ridge",
  "inset",
  "outset",
]);
const BORDER_WIDTH_KEYWORDS = new Set(["thin", "medium", "thick"]);
const BORDER_LENGTH_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[a-z%]+)?$/iu;
const UTILITY_CONTENT_TAGS = new Set([
  "div",
  "section",
  "article",
  "aside",
  "blockquote",
  "p",
  "header",
  "footer",
  "li",
  "dl",
]);
const UTILITY_EXCLUDED_TAGS = new Set([
  "button",
  "input",
  "select",
  "textarea",
  "dialog",
  "meter",
  "table",
  "th",
  "td",
]);
const UTILITY_EXCLUDED_SLOTS = new Set(["viz", "chart", "diagram"]);

interface Decl {
  readonly prop: string;
  readonly value: string;
  readonly important: boolean;
}

interface UtilityStates {
  readonly active: Set<string>;
  readonly inactive: Set<string>;
  readonly interactive: Set<string>;
}

interface FourSides {
  readonly top: string;
  readonly right: string;
  readonly bottom: string;
  readonly left: string;
}

const stripImportant = (value: string): string => pyStrip(value.replace(IMPORTANT_RE, ""));

/** Split on `sep` outside brackets, parentheses, and quotes, respecting backslash escapes. */
const splitTopLevel = (input: string, isSep: (ch: string) => boolean): ReadonlyArray<string> => {
  const parts: Array<string> = [];
  let start = 0;
  let brackets = 0;
  let parens = 0;
  let quote = "";
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (quote.length > 0) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      brackets += 1;
    } else if (ch === "]") {
      brackets = Math.max(0, brackets - 1);
    } else if (ch === "(") {
      parens += 1;
    } else if (ch === ")") {
      parens = Math.max(0, parens - 1);
    } else if (brackets === 0 && parens === 0 && isSep(ch)) {
      const slice = pyStrip(input.slice(start, i));
      if (slice.length > 0) parts.push(slice);
      start = i + 1;
    }
  }
  const tail = pyStrip(input.slice(start));
  if (tail.length > 0) parts.push(tail);
  return parts;
};

const splitSelectors = (selector: string): ReadonlyArray<string> =>
  splitTopLevel(selector, (ch) => ch === ",");

const isSelectorCombinator = (ch: string): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === ">" || ch === "+" || ch === "~";

const INSTRUMENT_ATTR_SLOTS = new Set([
  "viz",
  "chart",
  "meter",
  "dialog",
  "button",
  "input",
  "select",
  "textarea",
]);
const INSTRUMENT_ATTR_ROLES = new Set([
  "dialog",
  "meter",
  "progressbar",
  "slider",
  "tablist",
  "tab",
  "button",
]);
const INSTRUMENT_DATA_ATTR_RE = /^(?:data-pb-(?:chart|deck)|data-viz-[\w-]+)(?:\s*[~|^$*]?=|$)/iu;
const ATTR_KV_RE =
  /^(data-slot|role)\s*~?=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))(?:\s+[is])?$/iu;

const isInstrumentAttr = (raw: string): boolean => {
  if (!raw.startsWith("[") || !raw.endsWith("]")) return false;
  const inner = pyStrip(raw.slice(1, -1));
  if (INSTRUMENT_DATA_ATTR_RE.test(inner)) return true;
  const match = ATTR_KV_RE.exec(inner);
  if (match === null) return false;
  const name = (match[1] ?? "").toLowerCase();
  const value = (match[2] ?? match[3] ?? match[4] ?? "").toLowerCase();
  return name === "data-slot" ? INSTRUMENT_ATTR_SLOTS.has(value) : INSTRUMENT_ATTR_ROLES.has(value);
};

interface CombinatorPart {
  readonly part: string;
  readonly nextCombinator: "descendant" | "sibling" | undefined;
}

const splitCombinatorParts = (selector: string): ReadonlyArray<CombinatorPart> => {
  const parts: Array<CombinatorPart> = [];
  let start = 0;
  let brackets = 0;
  let parens = 0;
  let quote = "";
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i] ?? "";
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote.length > 0) {
      if (ch === quote) quote = "";
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "[") {
      brackets += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      brackets = Math.max(0, brackets - 1);
      i += 1;
      continue;
    }
    if (ch === "(") {
      parens += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      parens = Math.max(0, parens - 1);
      i += 1;
      continue;
    }
    if (brackets === 0 && parens === 0 && isSelectorCombinator(ch)) {
      const slice = pyStrip(selector.slice(start, i));
      let sibling = ch === "+" || ch === "~";
      let j = i + 1;
      while (j < selector.length) {
        const next = selector[j] ?? "";
        if (!isSelectorCombinator(next)) break;
        if (next === "+" || next === "~") sibling = true;
        j += 1;
      }
      if (slice.length > 0) {
        parts.push({ part: slice, nextCombinator: sibling ? "sibling" : "descendant" });
      }
      start = j;
      i = j;
      continue;
    }
    i += 1;
  }
  const tail = pyStrip(selector.slice(start));
  if (tail.length > 0) {
    parts.push({ part: tail, nextCombinator: undefined });
  } else if (parts.length > 0) {
    const last = parts[parts.length - 1];
    if (last !== undefined) {
      parts[parts.length - 1] = { part: last.part, nextCombinator: undefined };
    }
  }
  return parts;
};

const selectorSubject = (selector: string): string => {
  const parts = splitCombinatorParts(selector);
  return parts[parts.length - 1]?.part ?? selector;
};

const splitTokens = (value: string): ReadonlyArray<string> =>
  splitTopLevel(value, (ch) => ch === " " || ch === "\t" || ch === "\n");

const parseDecls = (decls: string): ReadonlyArray<Decl> => {
  const out: Array<Decl> = [];
  for (const [, prop, rawValue] of decls.matchAll(DECL_RE)) {
    const raw = rawValue ?? "";
    out.push({
      prop: (prop ?? "").toLowerCase(),
      value: stripImportant(raw),
      important: IMPORTANT_RE.test(raw),
    });
  }
  return out;
};

const parseSides = (value: string): FourSides => {
  const tokens = splitTokens(value);
  if (tokens.length === 1) {
    const a = tokens[0] ?? "";
    return { top: a, right: a, bottom: a, left: a };
  }
  if (tokens.length === 2) {
    const v = tokens[0] ?? "";
    const h = tokens[1] ?? "";
    return { top: v, right: h, bottom: v, left: h };
  }
  if (tokens.length === 3) {
    const t = tokens[0] ?? "";
    const h = tokens[1] ?? "";
    const b = tokens[2] ?? "";
    return { top: t, right: h, bottom: b, left: h };
  }
  if (tokens.length === 4) {
    return {
      top: tokens[0] ?? "",
      right: tokens[1] ?? "",
      bottom: tokens[2] ?? "",
      left: tokens[3] ?? "",
    };
  }
  return { top: value, right: value, bottom: value, left: value };
};

const isZeroLength = (token: string): boolean => ZERO_LENGTH_RE.test(token);

const isInactiveKeyword = (token: string): boolean => INACTIVE_KEYWORD_RE.test(token);

const isInactiveWidthToken = (token: string): boolean => token.length === 0 || isZeroLength(token);

const isInactiveStyleToken = (token: string): boolean =>
  token.length === 0 || isInactiveKeyword(token);

const isHairlineWidth = (token: string): boolean => {
  if (token.toLowerCase() === "thin") return true;
  if (HAIRLINE_PX_RE.test(token)) return Number.parseFloat(token) > 0;
  if (HAIRLINE_REM_RE.test(token)) {
    const value = Number.parseFloat(token);
    return value > 0 && value <= 0.0625;
  }
  return false;
};

const isInactiveShorthand = (value: string): boolean => {
  if (value.length === 0 || isInactiveKeyword(value) || isZeroLength(value)) return true;
  return splitTokens(value).some(
    (tok) => tok.toLowerCase() === "none" || tok.toLowerCase() === "hidden" || isZeroLength(tok),
  );
};

const isInactiveBorderDecl = (prop: string, value: string): boolean => {
  if (value.length === 0) return true;
  if (prop === "border-style" || prop.endsWith("-style")) {
    return splitTokens(value).every(isInactiveStyleToken);
  }
  if (prop === "border-width" || prop.endsWith("-width")) {
    return splitTokens(value).every(isInactiveWidthToken);
  }
  return isInactiveShorthand(value);
};

const isInactiveShadow = (value: string): boolean =>
  value.length === 0 ||
  isInactiveKeyword(value) ||
  isZeroLength(value) ||
  TRANSPARENT_SHADOW_RE.test(value);

const isActiveDropShadowFilter = (value: string): boolean =>
  value.length > 0 && !isInactiveKeyword(value) && /drop-shadow\s*\(/iu.test(value);

const lastPropValue = (
  decls: ReadonlyArray<Decl>,
  names: ReadonlySet<string>,
): string | undefined => {
  let result: Decl | undefined;
  for (const decl of decls) {
    if (!names.has(decl.prop)) continue;
    if (result !== undefined && result.important && !decl.important) continue;
    result = decl;
  }
  return result?.value;
};

const WIDTH_PROPS = new Set(["width", "inline-size"]);
const HEIGHT_PROPS = new Set(["height", "block-size"]);
const BORDER_WIDTH_PROPS = new Set(["border-width"]);

const singleHorizontalEdge = (sides: FourSides): "top" | "bottom" | undefined => {
  if (!isInactiveWidthToken(sides.left) || !isInactiveWidthToken(sides.right)) return undefined;
  const topActive = !isInactiveWidthToken(sides.top);
  const bottomActive = !isInactiveWidthToken(sides.bottom);
  if (topActive === bottomActive) return undefined;
  const edge = topActive ? "top" : "bottom";
  return isHairlineWidth(topActive ? sides.top : sides.bottom) ? edge : undefined;
};

const isSingleHorizontalWidth = (sides: FourSides): boolean =>
  singleHorizontalEdge(sides) !== undefined;

const isSingleHorizontalStyle = (sides: FourSides): boolean => {
  if (!isInactiveStyleToken(sides.left) || !isInactiveStyleToken(sides.right)) return false;
  return !isInactiveStyleToken(sides.top) !== !isInactiveStyleToken(sides.bottom);
};

const isCssTriangle = (
  decls: ReadonlyArray<Decl>,
  pseudo: boolean,
  isBoxLike: boolean,
): boolean => {
  const width = lastPropValue(decls, WIDTH_PROPS);
  const height = lastPropValue(decls, HEIGHT_PROPS);
  if (width !== undefined && height !== undefined && isZeroLength(width) && isZeroLength(height)) {
    return true;
  }
  if (!pseudo && isBoxLike) return false;
  const hasTransparentSide = decls.some(({ prop, value }) => {
    if (TRANSPARENT_SIDE_PROP_RE.test(prop)) return /\btransparent\b/iu.test(value);
    if (prop === "border-color") {
      const tokens = splitTokens(value);
      return (
        tokens.some((tok) => tok.toLowerCase() === "transparent") &&
        tokens.some((tok) => tok.toLowerCase() !== "transparent")
      );
    }
    return false;
  });
  if (!hasTransparentSide) return false;
  const hasDirectionalBorder = decls.some(({ prop, value }) => {
    if (DIRECTIONAL_BORDER_PROP_RE.test(prop)) return !isInactiveBorderDecl(prop, value);
    if (prop === "border-width") {
      const sides = parseSides(value);
      const list = [sides.top, sides.right, sides.bottom, sides.left];
      return list.some((s) => !isInactiveWidthToken(s)) && list.some(isInactiveWidthToken);
    }
    return false;
  });
  return hasDirectionalBorder;
};

const hasHorizontalHairlineOnly = (
  decls: ReadonlyArray<Decl>,
  edge: "top" | "bottom",
  edges: BorderEdges,
  rtl: boolean,
): boolean => {
  const other = edge === "top" ? "border-bottom-width" : "border-top-width";
  for (const { prop, value } of decls) {
    if (isResolvedBorderInactive(prop, value, edges, rtl)) continue;
    if (
      prop === "border" ||
      LEFT_BORDER_SHORTHAND.has(prop) ||
      LEFT_BORDER_LONGHAND.has(prop) ||
      prop === "border-right-width" ||
      prop === "border-inline-width" ||
      prop === "border-block-width" ||
      prop === other
    ) {
      return false;
    }
    if (prop === "border-width" && !isSingleHorizontalWidth(parseSides(value))) return false;
    if (prop === "border-style" && !isSingleHorizontalStyle(parseSides(value))) {
      const bw = lastPropValue(decls, BORDER_WIDTH_PROPS);
      if (bw === undefined || !isSingleHorizontalWidth(parseSides(bw))) return false;
    }
  }
  return true;
};

const utilityClassesInSelector = (sel: string): ReadonlyArray<string> =>
  [...sel.matchAll(CSS_UTILITY_CLASS_RE)].map((m) => (m[1] ?? "").toLowerCase());

const plainUtilityClassesInSelector = (sel: string): ReadonlyArray<string> =>
  [...sel.matchAll(CSS_UTILITY_CLASS_RE)]
    .filter((m) => !m[0].includes("\\:"))
    .map((m) => (m[1] ?? "").toLowerCase());

type BorderSideKey = "top" | "right" | "bottom" | "left";

interface BorderPropValue {
  readonly value: string;
  readonly important: boolean;
}

interface BorderEdgeState {
  width: BorderPropValue | undefined;
  style: BorderPropValue | undefined;
}

type BorderEdges = Record<BorderSideKey, BorderEdgeState>;

const ALL_BORDER_SIDES: ReadonlyArray<BorderSideKey> = ["top", "right", "bottom", "left"];

const assignEdgeProp = (
  edge: BorderEdgeState,
  field: "width" | "style",
  value: string,
  important: boolean,
): void => {
  const current = edge[field];
  if (current !== undefined && current.important && !important) return;
  edge[field] = { value, important };
};

const isRuleRtl = (decls: ReadonlyArray<Decl>, docRtl: boolean): boolean => {
  const dir = lastPropValue(decls, DIRECTION_PROPS)?.toLowerCase();
  if (dir === "rtl") return true;
  if (dir === "ltr" || dir === "initial") return false;
  return docRtl;
};

const parseBorderShorthand = (
  value: string,
): { readonly width: string; readonly style: string } => {
  const trimmed = pyStrip(value);
  if (trimmed.length === 0) return { width: "medium", style: "none" };
  const tokens = splitTokens(trimmed);
  if (tokens.length === 1 && isInactiveKeyword(tokens[0] ?? "")) {
    const kw = (tokens[0] ?? "").toLowerCase();
    return { width: "medium", style: kw };
  }
  let width: string | undefined;
  let style: string | undefined;
  for (const raw of tokens) {
    const tok = raw.toLowerCase();
    if (style === undefined && BORDER_STYLE_KEYWORDS.has(tok)) {
      style = tok;
    } else if (
      width === undefined &&
      (BORDER_WIDTH_KEYWORDS.has(tok) ||
        BORDER_LENGTH_RE.test(tok) ||
        /^(?:calc|min|max|clamp)\(/iu.test(tok))
    ) {
      width = raw;
    }
  }
  if (style === undefined) {
    if (
      tokens.some(
        (t) => isZeroLength(t) || t.toLowerCase() === "none" || t.toLowerCase() === "hidden",
      )
    ) {
      return { width: width ?? "medium", style: "none" };
    }
    if (tokens.some((t) => /^var\(/iu.test(t))) {
      return { width: width ?? "medium", style: "solid" };
    }
    return { width: width ?? "medium", style: "none" };
  }
  if (width === undefined) {
    width = "medium";
  }
  return { width, style };
};

const borderPropEdges = (prop: string, rtl: boolean): ReadonlyArray<BorderSideKey> | undefined => {
  if (prop === "border" || prop === "border-width" || prop === "border-style") {
    return ALL_BORDER_SIDES;
  }
  if (
    prop === "border-top" ||
    prop === "border-top-width" ||
    prop === "border-top-style" ||
    prop === "border-block-start" ||
    prop === "border-block-start-width" ||
    prop === "border-block-start-style"
  ) {
    return ["top"];
  }
  if (prop === "border-right" || prop === "border-right-width" || prop === "border-right-style") {
    return ["right"];
  }
  if (
    prop === "border-inline-end" ||
    prop === "border-inline-end-width" ||
    prop === "border-inline-end-style"
  ) {
    return [rtl ? "left" : "right"];
  }
  if (
    prop === "border-bottom" ||
    prop === "border-bottom-width" ||
    prop === "border-bottom-style" ||
    prop === "border-block-end" ||
    prop === "border-block-end-width" ||
    prop === "border-block-end-style"
  ) {
    return ["bottom"];
  }
  if (prop === "border-left" || prop === "border-left-width" || prop === "border-left-style") {
    return ["left"];
  }
  if (
    prop === "border-inline-start" ||
    prop === "border-inline-start-width" ||
    prop === "border-inline-start-style"
  ) {
    return [rtl ? "right" : "left"];
  }
  if (
    prop === "border-inline" ||
    prop === "border-inline-width" ||
    prop === "border-inline-style"
  ) {
    return ["left", "right"];
  }
  if (prop === "border-block" || prop === "border-block-width" || prop === "border-block-style") {
    return ["top", "bottom"];
  }
  return undefined;
};

const setEdgeShorthand = (
  edges: BorderEdges,
  sides: ReadonlyArray<BorderSideKey>,
  value: string,
  important: boolean,
): void => {
  const { width, style } = parseBorderShorthand(value);
  for (const side of sides) {
    assignEdgeProp(edges[side], "width", width, important);
    assignEdgeProp(edges[side], "style", style, important);
  }
};

const resolveBorderEdges = (decls: ReadonlyArray<Decl>, rtl: boolean): BorderEdges => {
  const edges: BorderEdges = {
    top: { width: undefined, style: undefined },
    right: { width: undefined, style: undefined },
    bottom: { width: undefined, style: undefined },
    left: { width: undefined, style: undefined },
  };
  for (const { prop, value, important } of decls) {
    const sides = borderPropEdges(prop, rtl);
    if (sides === undefined) continue;
    if (prop === "border-width") {
      const parsed = parseSides(value);
      for (const side of ALL_BORDER_SIDES)
        assignEdgeProp(edges[side], "width", parsed[side], important);
    } else if (prop === "border-style") {
      const parsed = parseSides(value);
      for (const side of ALL_BORDER_SIDES)
        assignEdgeProp(edges[side], "style", parsed[side], important);
    } else if (prop === "border-inline-width" || prop === "border-inline-style") {
      const tokens = splitTokens(value);
      const startVal = tokens[0] ?? value;
      const endVal = tokens.length >= 2 ? (tokens[1] ?? startVal) : startVal;
      const field = prop.endsWith("-width") ? "width" : "style";
      assignEdgeProp(edges[rtl ? "right" : "left"], field, startVal, important);
      assignEdgeProp(edges[rtl ? "left" : "right"], field, endVal, important);
    } else if (prop === "border-block-width" || prop === "border-block-style") {
      const tokens = splitTokens(value);
      const startVal = tokens[0] ?? value;
      const endVal = tokens.length >= 2 ? (tokens[1] ?? startVal) : startVal;
      const field = prop.endsWith("-width") ? "width" : "style";
      assignEdgeProp(edges.top, field, startVal, important);
      assignEdgeProp(edges.bottom, field, endVal, important);
    } else if (prop.endsWith("-width")) {
      for (const side of sides) assignEdgeProp(edges[side], "width", value, important);
    } else if (prop.endsWith("-style")) {
      for (const side of sides) assignEdgeProp(edges[side], "style", value, important);
    } else {
      setEdgeShorthand(edges, sides, value, important);
    }
  }
  return edges;
};

const isSideDisabled = (edges: BorderEdges, side: BorderSideKey): boolean => {
  const w = edges[side].width;
  const s = edges[side].style;
  return (
    (w !== undefined && isInactiveWidthToken(w.value)) ||
    (s !== undefined && isInactiveStyleToken(s.value))
  );
};

const isResolvedBorderInactive = (
  prop: string,
  value: string,
  edges: BorderEdges,
  rtl: boolean,
): boolean => {
  const sides = borderPropEdges(prop, rtl);
  if (sides === undefined) return isInactiveBorderDecl(prop, value);
  return sides.every((side) => isSideDisabled(edges, side));
};

const isPureSpaceViolation = (
  sel: string,
  decls: ReadonlyArray<Decl>,
  rawDecls: string,
  docRtl: boolean,
): boolean => {
  if (isExemptSelector(sel)) return false;
  const subject = selectorSubject(sel);
  const panel = PANEL_RE.test(sel);
  const subjectPanel = PANEL_RE.test(subject);
  const pseudo = PSEUDO_RE.test(subject);
  const utilityClasses = utilityClassesInSelector(sel);
  const utility = utilityClasses.length > 0;
  const diagramScope = !subjectPanel && DIAGRAM_SCOPE_RE.test(sel);
  const arrowPrimitive =
    !subjectPanel &&
    ((pseudo && ARROW_PRIMITIVE_RE.test(subject)) || TRIANGLE_CLASS_RE.test(subject));
  const diagramExempt = diagramScope || arrowPrimitive;
  const triangle = isCssTriangle(decls, pseudo, panel || utility);
  const hairlineSubject = !utility && !STRICT_PANEL_RE.test(subject) && HAIRLINE_RE.test(subject);
  const hasDropShadowUtility = utilityClasses.some((cls) => cls.startsWith("drop-shadow"));
  const rtl = isRuleRtl(decls, docRtl);
  const borderEdges = resolveBorderEdges(decls, rtl);
  const borderWidthLast = lastPropValue(decls, BORDER_WIDTH_PROPS);
  const borderWidthHairlineEdge =
    hairlineSubject && borderWidthLast !== undefined
      ? singleHorizontalEdge(parseSides(borderWidthLast))
      : undefined;
  const borderWidthHairline =
    borderWidthHairlineEdge !== undefined &&
    hasHorizontalHairlineOnly(decls, borderWidthHairlineEdge, borderEdges, rtl);

  for (const { prop, value } of decls) {
    if (prop === "box-shadow") {
      if (!diagramScope && (panel || utility) && !isInactiveShadow(value)) return true;
      continue;
    }
    if (prop === "filter") {
      if (!diagramScope && hasDropShadowUtility && isActiveDropShadowFilter(value)) return true;
      continue;
    }
    if (diagramExempt || triangle) continue;
    if (LEFT_BORDER_SHORTHAND.has(prop) || LEFT_BORDER_LONGHAND.has(prop)) {
      if (!isResolvedBorderInactive(prop, value, borderEdges, rtl)) return true;
      continue;
    }
    if (prop === "border-width") {
      if (isResolvedBorderInactive(prop, value, borderEdges, rtl)) continue;
      const sides = parseSides(value);
      if (!isInactiveWidthToken(sides.left) && !isSideDisabled(borderEdges, "left")) return true;
      if ((panel || utility) && !(hairlineSubject && isSingleHorizontalWidth(sides))) return true;
      continue;
    }
    if (prop === "border-style") {
      if (isResolvedBorderInactive(prop, value, borderEdges, rtl) || borderWidthHairline) continue;
      const sides = parseSides(value);
      if (!isInactiveStyleToken(sides.left) && !isSideDisabled(borderEdges, "left")) return true;
      if ((panel || utility) && !(hairlineSubject && isSingleHorizontalStyle(sides))) {
        return true;
      }
      continue;
    }
    if (prop === "border") {
      if ((panel || utility) && !isResolvedBorderInactive(prop, value, borderEdges, rtl))
        return true;
      continue;
    }
    if ((panel || utility) && BOX_BORDER_WIDTH_PROPS.has(prop)) {
      if (isResolvedBorderInactive(prop, value, borderEdges, rtl)) continue;
      if (
        hairlineSubject &&
        (prop === "border-top-width" || prop === "border-bottom-width") &&
        isHairlineWidth(value) &&
        hasHorizontalHairlineOnly(
          decls,
          prop === "border-top-width" ? "top" : "bottom",
          borderEdges,
          rtl,
        )
      ) {
        continue;
      }
      return true;
    }
  }
  return (
    panel &&
    !diagramExempt &&
    pseudo &&
    STROKE_RE.test(rawDecls) &&
    /(?:^|;)\s*background(?:-color)?\s*:/iu.test(rawDecls)
  );
};

const findClosingParen = (input: string, openIndex: number): number => {
  let depth = 1;
  let quote = "";
  for (let j = openIndex + 1; j < input.length; j += 1) {
    const c = input[j] ?? "";
    if (c === "\\") {
      j += 1;
      continue;
    }
    if (quote.length > 0) {
      if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth += 1;
    else if (c === ")") {
      depth -= 1;
      if (depth === 0) return j;
    }
  }
  return -1;
};

const skipQuoted = (input: string, openIndex: number): number => {
  const quote = input[openIndex] ?? "";
  for (let i = openIndex + 1; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === quote) return i;
  }
  return input.length;
};

const skipBracketed = (input: string, openIndex: number): number => {
  let quote = "";
  for (let i = openIndex + 1; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (quote.length > 0) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "]") return i;
  }
  return input.length;
};

const matchesCompoundExemption = (part: string, allowInstrument: boolean): boolean => {
  let base = "";
  for (let i = 0; i < part.length; i += 1) {
    const ch = part[i] ?? "";
    if (ch === "\\") {
      if (allowInstrument) base += part.slice(i, i + 2);
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = skipQuoted(part, i);
      if (allowInstrument) base += part.slice(i, end + 1);
      i = end;
      continue;
    }
    if (ch === "[") {
      const end = skipBracketed(part, i);
      if (allowInstrument) {
        if (isInstrumentAttr(part.slice(i, end + 1))) return true;
        base += " ";
      }
      i = end;
      continue;
    }
    if (ch !== ":") {
      if (allowInstrument) base += ch;
      continue;
    }
    if (part[i + 1] === ":") {
      if (allowInstrument) base += "::";
      i += 1;
      continue;
    }
    const nameMatch = /^[a-z-]+/iu.exec(part.slice(i + 1));
    if (nameMatch === null) {
      if (allowInstrument) base += ch;
      continue;
    }
    const name = nameMatch[0].toLowerCase();
    const afterName = i + 1 + name.length;
    if (part[afterName] === "(") {
      const close = findClosingParen(part, afterName);
      if (close >= 0 && (name === "is" || name === "where" || name === "has")) {
        const args = splitTopLevel(part.slice(afterName + 1, close), (c) => c === ",");
        const argCheck =
          allowInstrument && (name === "is" || name === "where")
            ? isExemptSelector
            : hasInteractivePseudo;
        if (args.length > 0 && args.every(argCheck)) return true;
      }
      i = close >= 0 ? close : part.length;
      continue;
    }
    if (INTERACTIVE_PSEUDO_NAMES.has(name)) return true;
    if (allowInstrument) base += part.slice(i, afterName);
    i = afterName - 1;
  }
  return allowInstrument && INSTRUMENT_RE.test(base);
};

const isExemptSelector = (sel: string): boolean =>
  splitCombinatorParts(sel).some(({ part, nextCombinator }) =>
    matchesCompoundExemption(part, nextCombinator !== "sibling"),
  );

const hasInteractivePseudo = (sel: string): boolean =>
  splitCombinatorParts(sel).some(({ part }) => matchesCompoundExemption(part, false));

const isRelevantUtilityProp = (prop: string): boolean =>
  prop === "box-shadow" ||
  prop === "filter" ||
  prop === "border" ||
  prop === "border-width" ||
  prop === "border-style" ||
  LEFT_BORDER_SHORTHAND.has(prop) ||
  LEFT_BORDER_LONGHAND.has(prop) ||
  BOX_BORDER_WIDTH_PROPS.has(prop);

const recordUtilityState = (
  sel: string,
  decls: ReadonlyArray<Decl>,
  states: UtilityStates,
  docRtl: boolean,
): void => {
  const relevant = decls.filter((d) => isRelevantUtilityProp(d.prop));
  if (relevant.length === 0) return;
  const subject = selectorSubject(sel);
  const isExempt = isExemptSelector(sel);
  const classes = plainUtilityClassesInSelector(subject);
  if (classes.length === 0) return;
  const bareMatch = /^\.([a-z0-9_-]+)$/iu.exec(sel);
  const rtl = isRuleRtl(decls, docRtl);
  const borderEdges = resolveBorderEdges(decls, rtl);
  const hasActiveForClass = (cls: string): boolean =>
    relevant.some(({ prop, value }) => {
      if (prop === "box-shadow") return !isInactiveShadow(value);
      if (prop === "filter") {
        return cls.startsWith("drop-shadow") && isActiveDropShadowFilter(value);
      }
      return !isResolvedBorderInactive(prop, value, borderEdges, rtl);
    });
  for (const cls of classes) {
    const hasActive = hasActiveForClass(cls);
    if (isExempt) {
      if (hasActive) states.interactive.add(cls);
    } else if (bareMatch !== null) {
      if (hasActive) states.active.add(cls);
      else states.inactive.add(cls);
    } else if (hasActive) {
      states.active.add(cls);
    }
  }
};

const boxedContent = (selector: string, decls: string, docRtl: boolean): boolean => {
  const parsed = parseDecls(decls);
  return splitSelectors(selector).some((sel) => isPureSpaceViolation(sel, parsed, decls, docRtl));
};

export interface LintIssue {
  readonly code: string;
  readonly message: string;
  readonly fix?: string;
  readonly line?: number;
}

const blank = (text: string): string => text.replace(NOT_NEWLINE_RE, " ");

const lineOf = (text: string, offset: number): number => {
  let count = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1))
    count += 1;
  return count;
};

const issue = (code: string, message: string, fix?: string, line?: number): LintIssue => ({
  code,
  message,
  ...(fix !== undefined && fix.length > 0 ? { fix } : {}),
  ...(line !== undefined ? { line } : {}),
});

/** The offset of group `n` of a match that the `d` flag indexed. */
const groupStart = (match: RegExpMatchArray, n: number): number =>
  match.indices?.[n]?.[0] ?? match.index ?? 0;

interface Block {
  readonly offset: number;
  readonly css: string;
}

/** Each style block with the offset of its text. */
const cssBlocks = (text: string): ReadonlyArray<Block> =>
  [...text.matchAll(STYLE_RE)].map((m) => ({ offset: groupStart(m, 1), css: m[1] ?? "" }));

interface Rule {
  readonly offset: number;
  readonly selector: string;
  readonly decls: string;
}

/** Each style rule and each inline style, with the offset where it starts. */
const rules = (text: string): ReadonlyArray<Rule> => [
  ...cssBlocks(text).flatMap(({ offset, css }) =>
    [...css.matchAll(RULE_RE)].map((r) => ({
      offset: offset + (r.index ?? 0),
      selector: pyStrip(r[1] ?? ""),
      decls: r[2] ?? "",
    })),
  ),
  ...[...text.matchAll(INLINE_STYLE_RE)].map((m) => ({
    offset: groupStart(m, 2),
    selector: (m[1] ?? "").toLowerCase(),
    decls: m[3] ?? m[4] ?? "",
  })),
];

/** Collect the data-slot attributes of real tags. Prose, code, and pre text never count. */
class SlotParser extends Parser {
  readonly slots: Array<readonly [value: string, line: number]> = [];

  protected override handleStartTag(tag: string, attrs: Attrs): void {
    for (const [name, value] of attrs) {
      if (name.toLowerCase() === "data-slot" && value !== undefined)
        this.slots.push([pyStrip(value), this.getpos()[0]]);
    }
    super.handleStartTag(tag, attrs);
  }
}

const checkSlots = (text: string, issues: Array<LintIssue>): void => {
  const known = knownSlots();
  const sample = [...known].sort();
  const seen = new Set<string>();
  const parser = new SlotParser();
  parser.parse(text);
  for (const [value, line] of parser.slots) {
    if (value.length === 0 || known.has(value) || seen.has(value)) continue;
    seen.add(value);
    const hint = Option.match(Option.fromNullishOr(getCloseMatches(value, sample, 1)[0]), {
      onNone: () => "",
      onSome: (close) => ` Did you mean "${close}"?`,
    });
    issues.push(
      issue(
        "ui-unknown-slot",
        `Unknown data-slot "${value}".${hint}`,
        "Use a slot from GET /api/ui.",
        line,
      ),
    );
  }
};

/** Collect literal markdown backtick spans in visible text, skipping code-like elements. */
class RawMarkdownParser extends Parser {
  private readonly stack: Array<string> = [];
  readonly matches: Array<readonly [string, number]> = [];

  protected override start(
    tag: string,
    _attrs: ReadonlyMap<string, string>,
    closed: boolean,
  ): void {
    if (!closed) this.stack.push(tag);
  }

  protected override end(tag: string): void {
    const index = this.stack.lastIndexOf(tag);
    if (index >= 0) this.stack.length = index;
  }

  protected override data(data: string): void {
    if (this.stack.some((tag) => RAW_MARKDOWN_SKIP.has(tag))) return;
    const match = RAW_MARKDOWN_RE.exec(data);
    if (match) this.matches.push([match[0], this.getpos()[0]]);
  }
}

const checkRawMarkdown = (text: string, issues: Array<LintIssue>): void => {
  const parser = new RawMarkdownParser();
  parser.parse(text);
  for (const [token, line] of parser.matches) {
    issues.push(
      issue(
        "ui-raw-markdown",
        `Literal markdown inline code ${token} appears in visible text.`,
        "Use a <code> element instead of backticks.",
        line,
      ),
    );
  }
};

const checkBreakpoints = (text: string, issues: Array<LintIssue>): void => {
  for (const { offset, css } of cssBlocks(text)) {
    for (const match of css.matchAll(MEDIA_RE)) {
      if (BAD_WIDTH_RE.test(match[1] ?? "")) {
        issues.push(
          issue(
            "ui-breakpoint",
            "A media query uses 600px or 640px. Folded iPhone screens are 594px wide.",
            "Use 480px, 700px, or 1024px (or a @container query).",
            lineOf(text, offset + (match.index ?? 0)),
          ),
        );
      }
    }
  }
};

/** Determine effective document direction from exact `dir` attributes on `<html>` and `<body>`. */
class DocDirectionParser extends HtmlParser {
  docRtl = false;

  protected override handleStartTag(tag: string, attrs: Attrs): void {
    if (tag !== "html" && tag !== "body") return;
    for (const [name, value] of attrs) {
      if (name !== "dir" || value === undefined) continue;
      const dir = pyStrip(value).toLowerCase();
      if (dir === "rtl") this.docRtl = true;
      else if (dir === "ltr") this.docRtl = false;
      break;
    }
    if (tag === "body") this.halted = true;
  }
}

const isDocumentRtl = (text: string): boolean => {
  const parser = new DocDirectionParser();
  parser.parse(text);
  return parser.docRtl;
};

const checkRules = (text: string, issues: Array<LintIssue>): UtilityStates => {
  const flagged = new Set<string>();
  const utilityStates: UtilityStates = {
    active: new Set(),
    inactive: new Set(),
    interactive: new Set(),
  };
  const flag = (key: string, code: string, message: string, fix: string, line: number): void => {
    if (flagged.has(key)) return;
    flagged.add(key);
    issues.push(issue(code, message, fix, line));
  };
  const docRtl = isDocumentRtl(text);
  for (const { offset, selector, decls } of rules(text)) {
    const line = lineOf(text, offset);
    const parsedDecls = parseDecls(decls);
    for (const sel of splitSelectors(selector)) {
      recordUtilityState(sel, parsedDecls, utilityStates, docRtl);
    }
    if (GEORGIA_RE.test(decls)) {
      flag(
        "serif",
        "ui-serif-stack",
        "Georgia leads the font stack.",
        "Use the pack font first.",
        line,
      );
    }
    if (boxedContent(selector, decls, docRtl)) {
      flag("space", "ui-pure-space", PURE_SPACE_MESSAGE, PURE_SPACE_FIX, line);
    }
    if (NOWRAP_RE.test(decls) && ELLIPSIS_RE.test(decls) && PROSE_SEL_RE.test(selector)) {
      flag(
        "nowrap",
        "ui-nowrap-ellipsis",
        "Prose, a heading, or a cell is cut with nowrap and an ellipsis.",
        "Let the text wrap, or clamp lines with line-clamp.",
        line,
      );
    }
    if (CONTROL_SEL_RE.test(selector) && !SKIP_CONTROL_RE.test(selector)) {
      for (const size of decls.matchAll(FONT_SIZE_RE)) {
        const value = Number(size[1]);
        const px = (size[2] ?? "").toLowerCase() === "px" ? value : value * 16;
        if (px < 16) {
          flag(
            "input",
            "ui-input-font-size",
            "An input, select, or textarea has text smaller than 16px. iOS zooms in on focus.",
            "Set font-size to 16px or more.",
            line,
          );
        }
      }
    }
    if (VIEWPORT_HEIGHT_RE.test(decls)) {
      flag(
        "vh",
        "ui-viewport-height",
        "A height of 100vh or 100dvh hides content behind the Safari bars.",
        "Use min-height with 100svh, or let content set the height.",
        line,
      );
    }
    if (FIXED_RE.test(decls) && BOTTOM_ZERO_RE.test(`${decls};`)) {
      flag(
        "fixed",
        "ui-fixed-bottom",
        "A fixed element sits at bottom 0. The Safari URL pill covers it.",
        "Add padding with env(safe-area-inset-bottom) and keep a gap of 64px.",
        line,
      );
    }
  }
  return utilityStates;
};

const isExcludedUtilityElement = (tag: string, attrs: ReadonlyMap<string, string>): boolean =>
  UTILITY_EXCLUDED_TAGS.has(tag) ||
  attrs.has("data-diagram") ||
  UTILITY_EXCLUDED_SLOTS.has((attrs.get("data-slot") ?? "").trim().toLowerCase());

const isBorderOrShadowUtilityToken = (token: string, states: UtilityStates): boolean => {
  if (FOCUS_ACTIVE_VARIANT_RE.test(token)) return false;
  const colon = token.lastIndexOf(":");
  const stripped = (colon >= 0 ? token.slice(colon + 1) : token).replace(/^!/u, "").toLowerCase();
  if (stripped.length === 0 || HTML_UTILITY_INACTIVE_RE.test(stripped)) return false;
  if (
    (states.inactive.has(stripped) || states.interactive.has(stripped)) &&
    !states.active.has(stripped)
  ) {
    return false;
  }
  return HTML_UTILITY_CLASS_RE.test(stripped);
};

class UtilityClassParser extends Parser {
  private readonly stack: Array<{ readonly tag: string; readonly excluded: boolean }> = [];
  private readonly states: UtilityStates;
  hitLine: number | undefined = undefined;

  constructor(states: UtilityStates) {
    super();
    this.states = states;
  }

  protected override start(tag: string, attrs: ReadonlyMap<string, string>, closed: boolean): void {
    const excluded = isExcludedUtilityElement(tag, attrs);
    const insideExcluded = excluded || this.stack.some((entry) => entry.excluded);
    if (!insideExcluded && this.hitLine === undefined && UTILITY_CONTENT_TAGS.has(tag)) {
      const classAttr = attrs.get("class") ?? "";
      if (
        classAttr.length > 0 &&
        classAttr.split(/\s+/u).some((tok) => isBorderOrShadowUtilityToken(tok, this.states))
      ) {
        this.hitLine = this.getpos()[0];
      }
    }
    if (!closed && !VOID_ELEMENTS.has(tag)) {
      this.stack.push({ tag, excluded });
    }
  }

  protected override end(tag: string): void {
    for (let i = this.stack.length - 1; i >= 0; i -= 1) {
      if (this.stack[i]?.tag === tag) {
        this.stack.length = i;
        return;
      }
    }
  }
}

const checkUtilityClassUsage = (
  text: string,
  states: UtilityStates,
  issues: Array<LintIssue>,
): void => {
  const parser = new UtilityClassParser(states);
  parser.parse(text);
  if (parser.hitLine !== undefined) {
    issues.push(issue("ui-pure-space", PURE_SPACE_MESSAGE, PURE_SPACE_FIX, parser.hitLine));
  }
};

const checkDarkMode = (text: string, optedIn: boolean, issues: Array<LintIssue>): void => {
  if (optedIn || UI_MODE_RE.test(text)) return;
  const css = cssBlocks(text)
    .map((b) => b.css)
    .join("");
  if (COLOR_DECL_RE.test(css) && !DARK_RE.test(css) && !DARK_META_RE.test(text)) {
    issues.push(
      issue(
        "ui-no-dark-mode",
        "The page sets its own CSS and has no dark mode.",
        'Add a prefers-color-scheme query, or set <html data-ui-mode="light"> to opt out.',
      ),
    );
  }
};

type ChartContainer = { tag: string; start: number; end: number; plot: boolean; link: boolean };

/** Keep references to the open ancestors. Their matching end tags fill in the spans. */
class ChartParser extends Parser {
  private readonly stack: Array<ChartContainer> = [];
  readonly figures = new Map<number, ChartContainer>();
  readonly links = new Map<number, ChartContainer>();
  readonly meters = new Map<ChartContainer, number>();

  protected override start(tag: string, attrs: ReadonlyMap<string, string>, closed: boolean): void {
    const start = this.tokenStart;
    if (tag === "svg") {
      const figure = this.stack.find((el) => el.tag === "figure");
      const link = this.stack.find((el) => el.link);
      if (figure) this.figures.set(start, figure);
      if (link) this.links.set(start, link);
    }
    const classes = attrs.get("class")?.split(/\s+/u);
    const plot = classes?.includes("dot-plot") === true || attrs.get("data-part") === "dot-plot";
    const element = {
      tag,
      start,
      end: this.afterTag(),
      plot,
      link: tag === "a" && attrs.has("href"),
    };
    if (
      attrs.has("data-viz-meter") ||
      attrs.get("data-slot") === "chart-meter" ||
      classes?.includes("sparkbar") ||
      attrs.get("data-part") === "dot-stem"
    ) {
      const container =
        this.stack.find(
          (el) => el.plot || el.tag === "table" || el.tag === "figure" || el.tag === "section",
        ) ??
        this.stack.find((el) => el.tag === "div") ??
        element;
      if (!this.meters.has(container)) this.meters.set(container, start);
    }
    if (!closed && (plot || ["a", "table", "figure", "section", "div"].includes(tag)))
      this.stack.unshift(element);
  }

  protected override end(tag: string): void {
    const index = this.stack.findIndex((el) => el.tag === tag);
    if (index < 0) return;
    const element = this.stack[index];
    if (element) element.end = this.tokenStart;
    this.stack.splice(0, index + 1);
  }
}

/** Count rendered text nodes once per SVG label. The parser decodes character references. */
class SvgLabels extends HtmlParser {
  private readonly stack: Array<string> = [];
  private numeric = false;
  numbers = 0;
  named = false;
  tiny = false;

  protected override handleStartTag(tag: string, attrs: Attrs): void {
    this.stack.push(tag);
    if (tag === "svg") {
      this.named = attrs.some(
        ([key, value]) => (key === "aria-label" || key === "aria-labelledby") && !!value?.trim(),
      );
    }
    if (tag !== "text" && tag !== "tspan") return;
    const attributes = new Map(attrs);
    const inline = /(?:^|;)\s*font-size\s*:\s*([^;!]+)/iu.exec(attributes.get("style") ?? "")?.[1];
    const size = (inline ?? attributes.get("font-size"))?.trim();
    if (size && /^(?:\d+\.?\d*|\.\d+)(?:px)?$/iu.test(size) && Number.parseFloat(size) < 11)
      this.tiny = true;
  }

  protected override handleData(data: string): void {
    if (this.stack.length === 2 && this.stack[1] === "title" && data.trim()) this.named = true;
    if (
      this.stack.includes("text") &&
      !this.stack.includes("title") &&
      !this.stack.includes("desc") &&
      /\p{Nd}/u.test(data)
    )
      this.numeric = true;
  }

  protected override handleEndTag(tag: string): void {
    if (tag === "text") {
      if (this.numeric) this.numbers++;
      this.numeric = false;
    }
    this.stack.pop();
  }
}

const countMatches = (re: RegExp, text: string): number => [...text.matchAll(re)].length;

const isDeclarativeShadowRootTemplate = (attrs: ReadonlyMap<string, string>): boolean => {
  const mode = (attrs.get("shadowrootmode") ?? "").trim().toLowerCase();
  return mode === "open" || mode === "closed";
};

class TemplateBlanker extends Parser {
  readonly spans: Array<{ readonly begin: number; readonly end: number }> = [];
  private readonly stack: Array<boolean> = [];
  private inertDepth = 0;
  private openStart: number | undefined = undefined;
  private readonly source: string;

  constructor(source: string) {
    super();
    this.source = source;
  }

  protected override start(tag: string, attrs: ReadonlyMap<string, string>, closed: boolean): void {
    if (tag !== "template") return;
    const inert = this.inertDepth > 0 || !isDeclarativeShadowRootTemplate(attrs);
    if (closed) {
      if (inert && this.inertDepth === 0) {
        this.spans.push({ begin: this.tokenStart, end: this.afterTag() });
      }
      return;
    }
    this.stack.push(inert);
    if (!inert) return;
    if (this.inertDepth === 0) this.openStart = this.tokenStart;
    this.inertDepth += 1;
  }

  protected override end(tag: string): void {
    if (tag !== "template" || this.stack.length === 0) return;
    const wasInert = this.stack.pop();
    if (!wasInert || this.inertDepth === 0) return;
    this.inertDepth -= 1;
    if (this.inertDepth === 0 && this.openStart !== undefined) {
      const close = this.source.indexOf(">", this.tokenStart);
      this.spans.push({
        begin: this.openStart,
        end: close < 0 ? this.source.length : close + 1,
      });
      this.openStart = undefined;
    }
  }

  finish(): void {
    if (this.inertDepth > 0 && this.openStart !== undefined) {
      this.spans.push({ begin: this.openStart, end: this.source.length });
      this.openStart = undefined;
      this.inertDepth = 0;
    }
    this.stack.length = 0;
  }
}

const blankTemplates = (source: string): string => {
  if (!/<template\b/iu.test(source)) return source;
  const finder = new TemplateBlanker(source);
  finder.parse(source);
  finder.finish();
  if (finder.spans.length === 0) return source;
  const parts: Array<string> = [];
  let at = 0;
  for (const span of finder.spans) {
    if (span.begin < at) continue;
    parts.push(source.slice(at, span.begin), blank(source.slice(span.begin, span.end)));
    at = span.end;
  }
  parts.push(source.slice(at));
  return parts.join("");
};

const checkCharts = (text: string, issues: Array<LintIssue>): void => {
  const scrubbed = blankTemplates(text.replace(SCRIPT_RE, blank));
  const charts = new ChartParser();
  charts.parse(scrubbed);
  for (const match of scrubbed.matchAll(SVG_RE)) {
    const attrs = match[1] ?? "";
    const body = (match[2] ?? "").replace(/<defs\b[^>]*>[\s\S]*?<\/defs>/giu, "");
    const from = match.index ?? 0;
    const to = from + match[0].length;
    if (
      SYMBOL_RE.test(body) ||
      HIDDEN_RE.test(attrs) ||
      /(?:data-slot|role)=["'](?:icon|presentation|none)["']|class=["'][^"']*\bicon\b/iu.test(attrs)
    )
      continue;
    const parent = charts.figures.get(from);
    const figure = parent && parent.end >= to ? scrubbed.slice(parent.start, parent.end) : "";
    const explicit = /^<figure\b[^>]*data-slot\s*=\s*["']?(?:chart|viz)\b/iu.test(figure);
    const count = countMatches(SHAPE_RE, body);
    if (!explicit && (count < 3 || !CHARTISH_RE.test(attrs + body))) continue;
    if (count === 0 && !/<text\b/iu.test(body)) continue;
    const warn = (code: string, message: string, fix: string) => {
      issues.push(issue(code, message, fix, lineOf(scrubbed, from)));
    };
    const details = /aria-details=["']([^"']+)["']/iu.exec(attrs)?.[1];
    const table =
      /<table\b/iu.test(figure) ||
      (details !== undefined &&
        [...scrubbed.matchAll(/<table\b[^>]*\bid=["']([^"']+)["']/giu)].some(
          (t) => t[1] === details,
        ));
    if (
      count >= 3 &&
      !LINK_RE.test(body + figure) &&
      (charts.links.get(from)?.end ?? -1) < to &&
      !(table && /data-viz-tier=/iu.test(figure))
    ) {
      warn(
        "ui-chart-unlinked",
        "A chart has no link to its source.",
        "Link each mark or label, or add a source link in the figure.",
      );
    }
    const labels = new SvgLabels();
    labels.parse(`<svg${attrs}>${body}</svg>`);
    if (!labels.named) {
      warn(
        "ui-chart-no-label",
        "A chart has no accessible name.",
        "Give the SVG a title, aria-label or aria-labelledby.",
      );
    }
    const { numbers } = labels;
    if (
      count >= 3 &&
      !/data-viz-(?:axis|grid|tick)\b/iu.test(body) &&
      !(numbers >= 2 && /<line\b/iu.test(body)) &&
      numbers < count
    ) {
      warn(
        "ui-chart-unscaled",
        "Chart marks have no readable scale.",
        "Add an axis with numeric ticks or label each mark with its value.",
      );
    }
    if (labels.tiny) {
      warn(
        "ui-chart-tiny-text",
        "Chart text is smaller than 11px.",
        "Use chart labels of at least 12px.",
      );
    }
    if (explicit && !table)
      warn(
        "ui-chart-no-table",
        "The figure has no data table.",
        "Include a table of exact values in the figure.",
      );
  }
  for (const [container, offset] of charts.meters) {
    const block = scrubbed.slice(container.start, container.end);
    const numeric = block.replace(/<[^>]*>/gu, " ");
    if (
      !/data-viz-scale|data-slot=["']chart-scale/iu.test(block) ||
      !/data-viz-meter|data-viz-bar-track|data-slot=["']chart-meter|data-part=["']dot-stem/iu.test(
        block,
      ) ||
      countMatches(/\d+(?:\.\d+)?/gu, numeric) < 3
    )
      issues.push(
        issue(
          "ui-chart-unscaled",
          "Comparison bars need a shared scale and values.",
          "Use bounded data-viz-meter tracks, a data-viz-scale header and numeric labels.",
          lineOf(scrubbed, offset),
        ),
      );
  }
};

/** Blank the CSS comments of one style block. Strings stay as they are. */
const blankCssComments = (match: RegExpMatchArray): string => {
  const whole = match[0];
  const css = match[1] ?? "";
  const at = groupStart(match, 1) - (match.index ?? 0);
  const cleaned = css.replace(CSS_TOKEN_RE, (all, str: string | undefined) =>
    str !== undefined && str.length > 0 ? str : blank(all),
  );
  return whole.slice(0, at) + cleaned + whole.slice(at + css.length);
};

/** Blank HTML comments, and CSS comments inside style blocks. Strings in CSS stay as they are. */
const blankComments = (source: string): string => {
  const text = source.replace(HTML_COMMENT_RE, blank);
  const parts: Array<string> = [];
  let at = 0;
  for (const match of text.matchAll(STYLE_RE)) {
    const from = match.index ?? 0;
    parts.push(text.slice(at, from), blankCssComments(match));
    at = from + match[0].length;
  }
  parts.push(text.slice(at));
  return parts.join("");
};

interface StyleSpan {
  readonly begin: number;
  readonly contentStart: number;
  readonly contentEnd: number;
  readonly end: number;
  readonly attrs: ReadonlyMap<string, string>;
  readonly inHead: boolean;
}

type OpenStyle = Omit<StyleSpan, "contentEnd" | "end">;

/** Find every style block and whether it sits in head. */
class StyleFinder extends Parser {
  readonly styles: Array<StyleSpan> = [];
  themeMetaInHead = false;
  private inHead = false;
  private open: OpenStyle | undefined = undefined;
  private readonly source: string;

  constructor(source: string) {
    super();
    this.source = source;
  }

  protected override start(tag: string, attrs: ReadonlyMap<string, string>, closed: boolean): void {
    if (tag === "head") {
      this.inHead = true;
      return;
    }
    if (tag === "meta" && this.inHead) {
      const name = pyStrip(attrs.get("name") ?? "").toLowerCase();
      if (name === "pressbed-theme" || name === "tailplan-theme") this.themeMetaInHead = true;
      return;
    }
    if (tag !== "style") return;
    const begin = this.tokenStart;
    const contentStart = this.afterTag();
    if (closed) {
      this.styles.push({
        begin,
        contentStart,
        contentEnd: contentStart,
        end: contentStart,
        attrs,
        inHead: this.inHead,
      });
    } else {
      this.open = { begin, contentStart, attrs, inHead: this.inHead };
    }
  }

  protected override end(tag: string): void {
    if (tag === "head") {
      this.inHead = false;
      return;
    }
    if (tag === "style" && Predicate.isNotUndefined(this.open)) {
      const open = this.open;
      this.open = undefined;
      const close = this.source.indexOf(">", this.tokenStart);
      this.styles.push({
        ...open,
        contentEnd: this.tokenStart,
        end: close < 0 ? this.source.length : close + 1,
      });
    }
  }

  finish(): void {
    if (Predicate.isNotUndefined(this.open)) {
      const open = this.open;
      this.open = undefined;
      this.styles.push({
        ...open,
        contentEnd: this.source.length,
        end: this.source.length,
      });
    }
  }
}

const UI_THEME_LAYER_PREFIXES: ReadonlyArray<string> = [
  "@layer tp.reset,tp.tokens,tp.pack,tp.density,tp.base,tp.primitives,tp.blocks,tp.layouts,tp.wireframes,tp.print;",
  "@layer tp.reset,tp.tokens,tp.density,tp.base,tp.primitives,tp.blocks,tp.wireframes;",
];

const isGeneratedThemeStyle = (css: string): boolean => {
  if (
    UI_THEME_LAYER_PREFIXES.some((prefix) => css.startsWith(prefix)) &&
    css.includes("@layer tp.tokens{") &&
    css.includes("@layer tp.blocks {")
  ) {
    return true;
  }
  return (
    css.startsWith(":root { color-scheme:") &&
    css.includes("--font-heading:") &&
    css.includes("--font-body:") &&
    css.includes(".table-cell-label { display: none; }")
  );
};

/** Blank generated theme styles only. Newlines stay, so line numbers remain exact. */
const blankGeneratedStyles = (text: string): string => {
  const finder = new StyleFinder(text);
  finder.parse(text);
  finder.finish();
  const skip = new Set<StyleSpan>();
  for (const style of finder.styles) {
    if (style.attrs.has("data-pressbed-theme") || style.attrs.has("data-tailplan-theme")) {
      skip.add(style);
      continue;
    }
    if (style.inHead && finder.themeMetaInHead) {
      const css = pyStrip(text.slice(style.contentStart, style.contentEnd));
      if (isGeneratedThemeStyle(css)) skip.add(style);
    }
  }
  if (skip.size === 0) return text;
  const parts: Array<string> = [];
  let at = 0;
  for (const style of finder.styles) {
    if (!skip.has(style)) continue;
    parts.push(text.slice(at, style.begin), blank(text.slice(style.begin, style.end)));
    at = style.end;
  }
  parts.push(text.slice(at));
  return parts.join("");
};

/** Return the warnings for one page. */
export const lint = (html: string): ReadonlyArray<LintIssue> => {
  const source = stripStamp(html);
  const text = blankComments(blankGeneratedStyles(source));
  const optedIn = isOptedIn(source);
  const issues: Array<LintIssue> = [];
  if (optedIn) checkSlots(text, issues);
  checkBreakpoints(text, issues);
  const utilityStates = checkRules(text, issues);
  if (!issues.some((i) => i.code === "ui-pure-space")) {
    checkUtilityClassUsage(text, utilityStates, issues);
  }
  checkDarkMode(text, optedIn, issues);
  checkCharts(text, issues);
  checkRawMarkdown(text, issues);
  return issues;
};
