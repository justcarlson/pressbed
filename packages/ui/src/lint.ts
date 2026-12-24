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
import { type Attrs, HtmlParser } from "./html-parser.ts";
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
const INSTRUMENT_RE =
  /:(?:focus|active)|\b(?:button|input|dialog|meter|track|axis|tick|chart|viz)\b/iu;
const STROKE_RE = /(?:^|;)\s*(?:width|inline-size)\s*:\s*[1-6]px\b/iu;
const GEORGIA_RE = /(?:^|;)\s*(?:font-family|--font-serif)\s*:\s*["']?Georgia["']?\s*(?:[,;!]|$)/iu;

const boxedContent = (selector: string, decls: string): boolean => {
  if (INSTRUMENT_RE.test(selector)) return false;
  const panel = PANEL_RE.test(selector);
  for (const [, property, value] of decls.matchAll(
    /(?:^|;)\s*(border-left|border-inline-start|border|box-shadow)\s*:\s*([^;]+)/giu,
  )) {
    if (/^(?:none|0(?:px|rem|em)?|unset|initial)\s*(?:!important)?$/iu.test(value?.trim() ?? ""))
      continue;
    if (panel || /^border-/iu.test(property ?? "")) return true;
  }
  return (
    panel &&
    /::?(?:before|after)\b/iu.test(selector) &&
    STROKE_RE.test(decls) &&
    /(?:^|;)\s*background(?:-color)?\s*:/iu.test(decls)
  );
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

const checkRules = (text: string, issues: Array<LintIssue>): void => {
  const flagged = new Set<string>();
  const flag = (key: string, code: string, message: string, fix: string, line: number): void => {
    if (flagged.has(key)) return;
    flagged.add(key);
    issues.push(issue(code, message, fix, line));
  };
  for (const { offset, selector, decls } of rules(text)) {
    const line = lineOf(text, offset);
    if (GEORGIA_RE.test(decls)) {
      flag(
        "serif",
        "ui-serif-stack",
        "Georgia leads the font stack.",
        "Use the pack font first.",
        line,
      );
    }
    if (boxedContent(selector, decls)) {
      flag(
        "space",
        "ui-pure-space",
        "A content block has an accent stroke, border or shadow.",
        "Separate content with spacing and type. Keep table row rules and chart scales.",
        line,
      );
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

const checkCharts = (text: string, issues: Array<LintIssue>): void => {
  const scrubbed = text.replace(SCRIPT_RE, blank);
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
  checkRules(text, issues);
  checkDarkMode(text, optedIn, issues);
  checkCharts(text, issues);
  checkRawMarkdown(text, issues);
  return issues;
};
