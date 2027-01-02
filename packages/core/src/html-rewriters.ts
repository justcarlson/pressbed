/**
 * Byte-slice HTML rewriters. They port `preview_document`, `make_links_openable`,
 * `add_view_tokens` and `inject_chrome_bar` from `tailplan_server.py`.
 *
 * None of them parses a page into a tree and serializes it again. Each one finds the byte ranges
 * it needs with the CPython tokenizer port (`tokenStart` is a UTF-16 index into the stored
 * string), then splices new text into those ranges. Every other byte stays exactly as stored.
 */
import { HtmlParser, VOID_ELEMENTS, type Attrs, unescape } from "@pressbed/ui/html-parser";
import { PY_SPACE, htmlEscape, pyStrip } from "@pressbed/ui/py";
import { Match, Predicate } from "effect";
import { CHROME_META_NAMES, TOC_META_NAMES } from "./brand.ts";
import {
  CHROME_BAR_CSS,
  CHROME_MARK_SVG,
  CHROME_ROOT_CSS,
  TOC_CLOSE_ICON_SVG,
  TOC_DOCK_ICON_SVG,
  TOC_ENHANCE_SCRIPT,
  TOC_ICON_SVG,
  TOC_ROOT_CSS,
  TOC_STANDALONE_CSS,
} from "./chrome-assets.ts";
import { compareCodePoints } from "./html-rules.ts";

export { CHROME_BAR_CSS, CHROME_MARK_SVG, CHROME_ROOT_CSS, TOC_ROOT_CSS, TOC_STANDALONE_CSS };

type Edit = readonly [start: number, end: number, replacement: string];

const compareEdits = (a: Edit, b: Edit): number =>
  a[0] - b[0] || a[1] - b[1] || compareCodePoints(a[2], b[2]);

/** Splice the edits into `text`, in Python tuple order. Overlaps behave like Python slices. */
const applyEdits = (text: string, edits: ReadonlyArray<Edit>): string => {
  const pieces: Array<string> = [];
  let previous = 0;
  for (const [start, end, replacement] of [...edits].sort(compareEdits)) {
    pieces.push(text.slice(previous, start), replacement);
    previous = end;
  }
  pieces.push(text.slice(previous));
  return pieces.join("");
};

const LSTRIP = new RegExp(`^[${PY_SPACE}]+`, "u");
const pyLstrip = (text: string): string => text.replace(LSTRIP, "");

/** Python `urllib.parse.quote(text, safe="")`. */
export const pyQuote = (text: string): string =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );

type AttrSpan = readonly [name: string, start: number, end: number];

const SPACE = `[${PY_SPACE}]`;
const TAG_NAME = new RegExp(`[^${PY_SPACE}/>]*`, "uy");
/**
 * One step of `_start_tag_attributes` after leading space: the tag end (`>` or `/>`), an attribute
 * with its trailing space and optional value, or one stray character to skip.
 */
const ATTR_STEP = new RegExp(
  `(${SPACE}*)(?:(/?>)|([^${PY_SPACE}/=>]+)${SPACE}*(?:=${SPACE}*(?:"[^"]*"?|'[^']*'?|[^${PY_SPACE}>]*))?|[^])`,
  "uy",
);

/** Python `_start_tag_attributes`: the span of each attribute in a raw start tag. */
const startTagAttributes = (raw: string): readonly [ReadonlyArray<AttrSpan>, number] => {
  const spans: Array<AttrSpan> = [];
  TAG_NAME.lastIndex = 1;
  TAG_NAME.test(raw);
  ATTR_STEP.lastIndex = TAG_NAME.lastIndex;
  for (let step = ATTR_STEP.exec(raw); step !== null; step = ATTR_STEP.exec(raw)) {
    const [, space = "", close, name] = step;
    const start = step.index + space.length;
    if (close !== undefined) return [spans, start];
    if (name !== undefined) spans.push([name.toLowerCase(), start, ATTR_STEP.lastIndex]);
  }
  return [spans, raw.length];
};

const firstAttr = (
  attrs: Attrs,
  wanted: string,
): readonly [string, string | undefined] | undefined =>
  attrs.find(([name]) => name.toLowerCase() === wanted);

// ---------------------------------------------------------------------------------------------
// Preview head: Open Graph and Twitter card tags
// ---------------------------------------------------------------------------------------------

/** Python `_PreviewHead`: locate real head tags without matching script text. */
class PreviewHead extends HtmlParser {
  head: number | undefined = undefined;
  fallback = 0;
  readonly remove: Array<readonly [number, number]> = [];

  constructor() {
    super({ convertCharrefs: false });
  }

  protected override handleDecl(decl: string): void {
    if (decl.toLowerCase().startsWith("doctype")) {
      this.fallback = this.tokenStart + decl.length + 3;
    }
  }

  protected override handleStartTag(tag: string, attrs: Attrs): void {
    const start = this.tokenStart;
    const end = start + (this.getStartTagText() ?? "").length;
    if (tag === "head" && this.head === undefined) {
      this.head = end;
    } else if (tag === "html") {
      this.fallback = end;
    } else if (
      tag === "meta" &&
      attrs.some(
        ([key, value]) =>
          (key === "name" || key === "property") &&
          ["og:", "twitter:"].some((prefix) => (value ?? "").toLowerCase().startsWith(prefix)),
      )
    ) {
      this.remove.push([start, end]);
    }
  }
}

/**
 * Python `preview_document`: put Open Graph and Twitter card tags first in `<head>`. A non-empty
 * `description` adds `og:description` and `twitter:description`, which Python never emits.
 */
export const previewDocument = (
  doc: string,
  title: string,
  imageUrl: string,
  shareUrl: string,
  description = "",
): string => {
  const described = (key: string): ReadonlyArray<readonly [string, string]> =>
    description === "" ? [] : [[key, description]];
  const tags: ReadonlyArray<readonly [string, string]> = [
    ["og:type", "article"],
    ["og:site_name", "Pressbed"],
    ["og:title", title],
    ...described("og:description"),
    ["og:url", shareUrl],
    ["og:image", imageUrl],
    ["og:image:secure_url", imageUrl],
    ["og:image:type", "image/png"],
    ["og:image:width", "1200"],
    ["og:image:height", "630"],
    ["og:image:alt", title],
    ["twitter:card", "summary_large_image"],
    ["twitter:title", title],
    ...described("twitter:description"),
    ["twitter:image", imageUrl],
    ["twitter:image:alt", title],
  ];
  let metadata = `\n${tags
    .map(
      ([key, value]) =>
        `<meta ${key.startsWith("twitter:") ? "name" : "property"}="${key}" content="${htmlEscape(value)}">`,
    )
    .join("\n")}\n`;
  const parser = new PreviewHead();
  parser.parse(doc);
  const insert = parser.head ?? parser.fallback;
  if (parser.head === undefined) {
    metadata = `<head>${metadata}</head>`;
  }
  const edits: Array<Edit> = [
    ...parser.remove.map(([start, end]): Edit => [start, end, ""]),
    [insert, insert, metadata],
  ];
  return applyEdits(doc, edits);
};

// ---------------------------------------------------------------------------------------------
// Anchors: open external links safely
// ---------------------------------------------------------------------------------------------

/** Python `_AnchorRewriter`. */
class AnchorRewriter extends HtmlParser {
  readonly edits: Array<Edit> = [];

  constructor() {
    super({ convertCharrefs: true });
  }

  protected override handleStartTag(tag: string, attrs: Attrs): void {
    if (tag.toLowerCase() !== "a") return;
    const names = new Set(attrs.map(([name]) => name.toLowerCase()));
    if (!names.has("href")) return;
    const raw = this.getStartTagText();
    if (Predicate.isUndefined(raw)) return;
    const [spans, closeAt] = startTagAttributes(raw);
    const relSpans = spans
      .filter(([name]) => name === "rel")
      .map(([, start, end]) => [start, end] as const);
    const changes: Array<Edit> = [];
    let additions = "";
    const [firstRel, ...otherRels] = relSpans;
    if (Predicate.isNotUndefined(firstRel)) {
      changes.push([firstRel[0], firstRel[1], 'rel="noopener noreferrer"']);
      for (const [start, end] of otherRels) {
        changes.push([start, end, ""]);
      }
    } else {
      additions += ' rel="noopener noreferrer"';
    }
    if (!names.has("target")) {
      additions = ` target="_blank"${additions}`;
    }
    if (additions !== "") {
      changes.push([closeAt, closeAt, additions]);
    }
    const start = this.tokenStart;
    this.edits.push([start, start + raw.length, applyEdits(raw, changes)]);
  }
}

/** Python `make_links_openable`: add safe external-link attributes without reparsing. */
export const makeLinksOpenable = (doc: string): string => {
  const rewriter = new AnchorRewriter();
  rewriter.parse(doc);
  return applyEdits(doc, rewriter.edits);
};

// ---------------------------------------------------------------------------------------------
// View tokens: carry the token on relative sibling links
// ---------------------------------------------------------------------------------------------

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** Python `add_view_token`: a view token on a relative sibling link, else `undefined`. */
export const addViewToken = (href: string, token: string): string | undefined => {
  const value = pyStrip(href);
  if (
    value === "" ||
    ["/", "#", "?"].some((prefix) => value.startsWith(prefix)) ||
    value.includes("\\")
  ) {
    return undefined;
  }
  if (SCHEME_RE.test(value)) return undefined;
  const hashAt = value.indexOf("#");
  const path = hashAt < 0 ? value : value.slice(0, hashAt);
  const fragment = hashAt < 0 ? "" : value.slice(hashAt + 1);
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}tv=${token}${hashAt < 0 ? "" : `#${fragment}`}`;
};

/** Python `_ViewLinkRewriter`. */
class ViewLinkRewriter extends HtmlParser {
  readonly edits: Array<Edit> = [];

  private readonly token: string;

  constructor(token: string) {
    super({ convertCharrefs: true });
    this.token = token;
  }

  protected override handleStartTag(tag: string, attrs: Attrs): void {
    if (tag.toLowerCase() !== "a") return;
    const href = firstAttr(attrs, "href")?.[1];
    const raw = this.getStartTagText();
    if (Predicate.isUndefined(href) || Predicate.isUndefined(raw)) return;
    const updated = addViewToken(href, this.token);
    if (Predicate.isUndefined(updated)) return;
    const [spans] = startTagAttributes(raw);
    const span = spans.find(([name]) => name === "href");
    if (Predicate.isUndefined(span)) return;
    const offset = this.tokenStart;
    this.edits.push([offset + span[1], offset + span[2], `href="${htmlEscape(updated)}"`]);
  }
}

/** Python `add_view_tokens`: carry a view token on relative links. */
export const addViewTokens = (doc: string, token: string): string => {
  const rewriter = new ViewLinkRewriter(token);
  rewriter.parse(doc);
  return applyEdits(doc, rewriter.edits);
};

// ---------------------------------------------------------------------------------------------
// Chrome bar: find the body, then inject the bar
// ---------------------------------------------------------------------------------------------

const HEAD_TAGS = new Set([
  "html",
  "head",
  "title",
  "meta",
  "link",
  "style",
  "script",
  "base",
  "noscript",
  "template",
]);
const TEXT_TAGS = new Set(["title", "textarea", "script", "style", "noscript"]);
const REFERENCE_SPACE = /^[ \t\n\r\f]+|[ \t\n\r\f]+$/gu;

/** Python `_BodyFinder`: find where the top bar goes, and the chrome opt-out. */
class BodyFinder extends HtmlParser {
  body: number | undefined = undefined;
  headEnd: number | undefined = undefined;
  implied: number | undefined = undefined;
  chromeOff = false;
  private textTag: string | undefined = undefined;
  private templateDepth = 0;

  private readonly doc: string;

  constructor(doc: string) {
    super({ convertCharrefs: false });
    this.doc = doc;
  }

  private skipping(): boolean {
    return Predicate.isNotUndefined(this.textTag) || this.templateDepth > 0;
  }

  protected override handleStartTag(rawTag: string, attrs: Attrs): void {
    const tag = rawTag.toLowerCase();
    if (Predicate.isNotUndefined(this.textTag)) return;
    if (tag === "template") {
      this.templateDepth += 1;
      return;
    }
    if (this.templateDepth > 0) return;
    const values = new Map<string, string>();
    for (const [name, value] of attrs) {
      values.set(name.toLowerCase(), value ?? "");
    }
    if (
      tag === "meta" &&
      (CHROME_META_NAMES as ReadonlyArray<string>).includes(
        pyStrip(values.get("name") ?? "").toLowerCase(),
      ) &&
      pyStrip(values.get("content") ?? "").toLowerCase() === "off"
    ) {
      this.chromeOff = true;
    }
    const start = this.tokenStart;
    if (tag === "body") {
      // A <body> after content started (for example in svg foreignObject) is not the body.
      if (this.body === undefined && this.implied === undefined) {
        this.body = start + (this.getStartTagText() ?? "").length;
      }
    } else if (!HEAD_TAGS.has(tag) && this.implied === undefined) {
      this.implied = start;
    }
    if (TEXT_TAGS.has(tag)) {
      this.textTag = tag;
    }
  }

  protected override handleStartEndTag(rawTag: string, attrs: Attrs): void {
    const tag = rawTag.toLowerCase();
    if (tag === "template") return;
    this.handleStartTag(tag, attrs);
    if (this.textTag === tag) {
      this.textTag = undefined;
    }
  }

  protected override handleEndTag(rawTag: string): void {
    const tag = rawTag.toLowerCase();
    if (Predicate.isNotUndefined(this.textTag)) {
      if (tag === this.textTag) {
        this.textTag = undefined;
      }
      return;
    }
    if (tag === "template") {
      this.templateDepth = Math.max(0, this.templateDepth - 1);
      return;
    }
    if (this.templateDepth > 0) return;
    if (tag === "head" && this.headEnd === undefined) {
      const close = this.doc.indexOf(">", this.tokenStart);
      this.headEnd = close >= 0 ? close + 1 : this.doc.length;
    }
  }

  protected override handleData(data: string): void {
    if (!this.skipping() && pyStrip(data) !== "" && this.implied === undefined) {
      this.implied = this.tokenStart + (data.length - pyLstrip(data).length);
    }
  }

  private handleReference(reference: string): void {
    if (this.skipping() || this.implied !== undefined) return;
    if (unescape(reference).replace(REFERENCE_SPACE, "") !== "") {
      this.implied = this.tokenStart;
    }
  }

  protected override handleEntityref(name: string): void {
    this.handleReference(`&${name};`);
  }

  protected override handleCharref(name: string): void {
    this.handleReference(`&#${name};`);
  }
}

export interface TocHeading {
  readonly level: 2 | 3;
  readonly id: string;
  readonly text: string;
}

export interface TocAnalysis {
  readonly bodyInsert: number;
  readonly chromeOff: boolean;
  readonly tocMeta: "on" | "off" | undefined;
  readonly isDeck: boolean;
  readonly hasExistingToc: boolean;
  readonly headings: ReadonlyArray<TocHeading>;
  readonly idEdits: ReadonlyArray<Edit>;
}

export const slugifyHeading = (text: string): string => {
  const base = text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 64)
    .replace(/-+$/gu, "");
  return base === "" ? "section" : base;
};

export const allocateHeadingId = (text: string, used: Set<string>): string => {
  const base = slugifyHeading(text);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
};

const TOC_SKIP_TAGS = new Set([
  "header",
  "nav",
  "aside",
  "details",
  "template",
  "svg",
  "math",
  "tailplan-bar",
  "pressbed-bar",
  "pressbed-toc",
]);

const TOC_HEADING_HIDDEN_TAGS = new Set(["svg", "math", "script", "style", "template"]);

interface TocStackFrame {
  readonly tag: string;
  readonly skipped: boolean;
  readonly sectionId: string | undefined;
  sectionClaimed: boolean;
}

interface PendingTocHeading {
  readonly level: 2 | 3;
  readonly explicitId: string | undefined;
  readonly sectionFrame: TocStackFrame | undefined;
  readonly insertAt: number;
  readonly emptyIdSpans: ReadonlyArray<readonly [start: number, end: number]>;
  readonly parts: Array<string>;
  readonly hiddenTags: Array<string>;
}

class TocScanner extends HtmlParser {
  body: number | undefined = undefined;
  headEnd: number | undefined = undefined;
  implied: number | undefined = undefined;
  chromeOff = false;
  tocMeta: "on" | "off" | undefined = undefined;
  isDeck = false;
  hasExistingToc = false;
  readonly existingIds = new Set<string>();
  readonly collected: Array<PendingTocHeading> = [];

  private textTag: string | undefined = undefined;
  private templateDepth = 0;
  private readonly stack: Array<TocStackFrame> = [];
  private activeHeading: PendingTocHeading | undefined = undefined;
  private readonly doc: string;

  constructor(doc: string) {
    super({ convertCharrefs: false });
    this.doc = doc;
  }

  private skippingBody(): boolean {
    return Predicate.isNotUndefined(this.textTag) || this.templateDepth > 0;
  }

  private inSkippedSubtree(): boolean {
    return this.stack.some((frame) => frame.skipped);
  }

  private enclosingSection(): TocStackFrame | undefined {
    for (let i = this.stack.length - 1; i >= 0; i -= 1) {
      const frame = this.stack[i];
      if (frame?.tag === "section" && frame.sectionId !== undefined) {
        return frame;
      }
    }
    return undefined;
  }

  private finishHeading(): void {
    if (this.activeHeading !== undefined) {
      this.collected.push(this.activeHeading);
      this.activeHeading = undefined;
    }
  }

  private attrMap(attrs: Attrs): ReadonlyMap<string, string | undefined> {
    const values = new Map<string, string | undefined>();
    for (const [name, value] of attrs) {
      const key = name.toLowerCase();
      if (!values.has(key)) values.set(key, value);
    }
    return values;
  }

  protected override handleStartTag(rawTag: string, attrs: Attrs): void {
    this.processStart(rawTag.toLowerCase(), attrs, false);
  }

  protected override handleStartEndTag(rawTag: string, attrs: Attrs): void {
    const tag = rawTag.toLowerCase();
    if (tag === "template") return;
    this.processStart(tag, attrs, true);
    if (this.textTag === tag) {
      this.textTag = undefined;
    }
  }

  private processStart(tag: string, attrs: Attrs, selfClosing: boolean): void {
    if (Predicate.isNotUndefined(this.textTag)) return;
    if (tag === "template") {
      if (!selfClosing) this.templateDepth += 1;
      return;
    }
    if (this.templateDepth > 0) return;

    const values = this.attrMap(attrs);
    if (tag === "meta") {
      const name = pyStrip(unescape(values.get("name") ?? "")).toLowerCase();
      const content = pyStrip(unescape(values.get("content") ?? "")).toLowerCase();
      if ((CHROME_META_NAMES as ReadonlyArray<string>).includes(name) && content === "off") {
        this.chromeOff = true;
      }
      if ((TOC_META_NAMES as ReadonlyArray<string>).includes(name)) {
        if (content === "off" || content === "on") {
          this.tocMeta = content;
        }
      }
    }

    if (tag === "pressbed-toc") {
      this.hasExistingToc = true;
    }

    const slot = pyStrip(unescape(values.get("data-slot") ?? "")).toLowerCase();
    if (slot === "deck") {
      this.isDeck = true;
    } else if (values.has("data-pb-deck")) {
      const deckVal = pyStrip(unescape(values.get("data-pb-deck") ?? "")).toLowerCase();
      if (deckVal !== "false" && deckVal !== "off") {
        this.isDeck = true;
      }
    }

    const rawId = values.get("id");
    const id = rawId !== undefined ? pyStrip(unescape(rawId)) : "";
    if (id !== "") {
      this.existingIds.add(id);
    }

    const start = this.tokenStart;
    if (tag === "body") {
      if (this.body === undefined && this.implied === undefined) {
        this.body = start + (this.getStartTagText() ?? "").length;
      }
    } else if (!HEAD_TAGS.has(tag) && this.implied === undefined) {
      this.implied = start;
    }

    if (TEXT_TAGS.has(tag)) {
      if (!selfClosing) this.textTag = tag;
      return;
    }

    const isHidden = values.has("hidden");
    const isAriaHidden =
      pyStrip(unescape(values.get("aria-hidden") ?? "")).toLowerCase() === "true";
    const isVoid = selfClosing || VOID_ELEMENTS.has(tag);

    if (this.activeHeading !== undefined) {
      if (
        tag === "h1" ||
        tag === "h2" ||
        tag === "h3" ||
        tag === "h4" ||
        tag === "h5" ||
        tag === "h6"
      ) {
        this.finishHeading();
      } else if (!isVoid && (isHidden || isAriaHidden || TOC_HEADING_HIDDEN_TAGS.has(tag))) {
        this.activeHeading.hiddenTags.push(tag);
      }
    }

    if ((tag === "h2" || tag === "h3") && !isVoid && !isHidden && !this.inSkippedSubtree()) {
      const raw = this.getStartTagText() ?? "";
      const [spans, closeAt] = startTagAttributes(raw);
      const insertAt = start + closeAt;
      const emptyIdSpans =
        id === "" && values.has("id")
          ? spans
              .filter(([name]) => name === "id")
              .map(([, attrStart, attrEnd]) => [start + attrStart, start + attrEnd] as const)
          : [];
      this.activeHeading = {
        level: tag === "h2" ? 2 : 3,
        explicitId: id !== "" ? id : undefined,
        sectionFrame: this.enclosingSection(),
        insertAt,
        emptyIdSpans,
        parts: [],
        hiddenTags: [],
      };
    }

    if (!isVoid) {
      this.stack.push({
        tag,
        skipped: TOC_SKIP_TAGS.has(tag) || isHidden,
        sectionId: tag === "section" && id !== "" ? id : undefined,
        sectionClaimed: false,
      });
    }
  }

  protected override handleEndTag(rawTag: string): void {
    const tag = rawTag.toLowerCase();
    if (Predicate.isNotUndefined(this.textTag)) {
      if (tag === this.textTag) {
        this.textTag = undefined;
      }
      return;
    }
    if (tag === "template") {
      this.templateDepth = Math.max(0, this.templateDepth - 1);
      return;
    }
    if (this.templateDepth > 0) return;

    if (tag === "head" && this.headEnd === undefined) {
      const close = this.doc.indexOf(">", this.tokenStart);
      this.headEnd = close >= 0 ? close + 1 : this.doc.length;
    }

    if (this.activeHeading !== undefined) {
      if (
        (tag === "h2" && this.activeHeading.level === 2) ||
        (tag === "h3" && this.activeHeading.level === 3)
      ) {
        this.finishHeading();
      } else if (this.activeHeading.hiddenTags.length > 0) {
        const idx = this.activeHeading.hiddenTags.lastIndexOf(tag);
        if (idx >= 0) {
          this.activeHeading.hiddenTags.length = idx;
        }
      }
    }

    for (let i = this.stack.length - 1; i >= 0; i -= 1) {
      if (this.stack[i]?.tag === tag) {
        this.stack.length = i;
        break;
      }
    }
  }

  protected override handleData(data: string): void {
    if (this.skippingBody()) return;
    if (pyStrip(data) !== "" && this.implied === undefined) {
      this.implied = this.tokenStart + (data.length - pyLstrip(data).length);
    }
    if (this.activeHeading !== undefined && this.activeHeading.hiddenTags.length === 0) {
      this.activeHeading.parts.push(data);
    }
  }

  private handleReference(reference: string): void {
    if (this.skippingBody()) return;
    const decoded = unescape(reference);
    if (this.implied === undefined && decoded.replace(REFERENCE_SPACE, "") !== "") {
      this.implied = this.tokenStart;
    }
    if (this.activeHeading !== undefined && this.activeHeading.hiddenTags.length === 0) {
      this.activeHeading.parts.push(decoded);
    }
  }

  protected override handleEntityref(name: string): void {
    this.handleReference(`&${name};`);
  }

  protected override handleCharref(name: string): void {
    this.handleReference(`&#${name};`);
  }

  finish(): void {
    this.finishHeading();
  }
}

export const analyzeDocumentToc = (doc: string): TocAnalysis => {
  const scanner = new TocScanner(doc);
  scanner.parse(doc);
  scanner.finish();
  const bodyInsert =
    scanner.body !== undefined
      ? scanner.body
      : (() => {
          const found = [scanner.headEnd, scanner.implied].filter(Predicate.isNotUndefined);
          return found.length > 0 ? Math.min(...found) : doc.length;
        })();

  const usedIds = new Set(scanner.existingIds);
  const headings: Array<TocHeading> = [];
  const idEdits: Array<Edit> = [];

  for (const item of scanner.collected) {
    const text = item.parts.join("").replace(/\s+/gu, " ").trim();
    if (text === "") continue;
    let id: string;
    if (item.explicitId !== undefined) {
      if (item.sectionFrame !== undefined) {
        item.sectionFrame.sectionClaimed = true;
      }
      id = item.explicitId;
    } else if (
      item.sectionFrame !== undefined &&
      item.sectionFrame.sectionId !== undefined &&
      !item.sectionFrame.sectionClaimed
    ) {
      item.sectionFrame.sectionClaimed = true;
      id = item.sectionFrame.sectionId;
    } else {
      id = allocateHeadingId(text, usedIds);
      const [firstEmptyId, ...extraEmptyIds] = item.emptyIdSpans;
      if (firstEmptyId !== undefined) {
        idEdits.push([firstEmptyId[0], firstEmptyId[1], `id="${htmlEscape(id)}"`]);
        for (const [spanStart, spanEnd] of extraEmptyIds) {
          idEdits.push([spanStart, spanEnd, ""]);
        }
      } else {
        idEdits.push([item.insertAt, item.insertAt, ` id="${htmlEscape(id)}"`]);
      }
    }
    headings.push({ level: item.level, id, text });
  }

  return {
    bodyInsert,
    chromeOff: scanner.chromeOff,
    tocMeta: scanner.tocMeta,
    isDeck: scanner.isDeck,
    hasExistingToc: scanner.hasExistingToc,
    headings,
    idEdits,
  };
};

export const tocShouldRender = (analysis: TocAnalysis): boolean =>
  !analysis.isDeck &&
  !analysis.hasExistingToc &&
  analysis.tocMeta !== "off" &&
  !(analysis.chromeOff && analysis.tocMeta !== "on") &&
  analysis.headings.length >= 2;

const tocListHtml = (headings: ReadonlyArray<TocHeading>): string => {
  const esc = htmlEscape;
  const items = headings.map(
    (item) =>
      `<li class="toc-item toc-l${item.level}">` +
      `<a class="toc-link" href="#${esc(item.id)}" data-toc-id="${esc(item.id)}">${esc(item.text)}</a>` +
      "</li>",
  );
  return `<ol class="toc-list">${items.join("")}</ol>`;
};

const tocPanelsHtml = (headings: ReadonlyArray<TocHeading>): string => {
  const list = tocListHtml(headings);
  return (
    `<div id="tp-toc-pop" class="toc-pop" popover role="region" aria-label="Table of contents" data-toc-root="1">` +
    `<div class="toc-head"><span class="toc-heading">Contents</span>` +
    `<span class="toc-head-actions">` +
    `<button class="toc-icon-btn toc-dock-btn" type="button" data-toc-dock hidden aria-label="Dock contents rail" title="Dock to side">${TOC_DOCK_ICON_SVG}</button>` +
    `<button class="toc-icon-btn" type="button" popovertarget="tp-toc-pop" popovertargetaction="hide" aria-label="Close contents" title="Close">${TOC_CLOSE_ICON_SVG}</button>` +
    `</span></div>` +
    `<nav class="toc-nav" aria-label="Table of contents">${list}</nav></div>` +
    `<aside class="toc-rail" data-toc-rail hidden aria-label="On this page">` +
    `<div class="toc-head"><span class="toc-heading">On this page</span>` +
    `<button class="toc-icon-btn" type="button" data-toc-undock aria-label="Hide contents rail" title="Collapse">${TOC_CLOSE_ICON_SVG}</button>` +
    `</div><nav class="toc-nav" aria-label="Table of contents">${list}</nav></aside>`
  );
};

/**
 * Python `find_body_insert`: the top bar offset, and whether the draft turns the bar off. The
 * offset is a UTF-16 index into the string. Python counts code points, so the two differ only
 * for text with astral characters. The injected output is the same.
 */
export const findBodyInsert = (doc: string): readonly [offset: number, chromeOff: boolean] => {
  const finder = new BodyFinder(doc);
  finder.parse(doc);
  if (finder.body !== undefined) return [finder.body, finder.chromeOff];
  // Body content can start before a stray </head>. The earlier of the two is the body start.
  const found = [finder.headEnd, finder.implied].filter(Predicate.isNotUndefined);
  return [found.length > 0 ? Math.min(...found) : doc.length, finder.chromeOff];
};

export interface ChromeBarInput {
  readonly base: string;
  readonly manage: boolean;
  readonly draftId: string;
  readonly title: string;
  readonly version: number;
  readonly returnPath: string;
  readonly shareUrl: string;
  /** The custom element name. The default is the legacy `tailplan-bar`. */
  readonly element?: "tailplan-bar" | "pressbed-bar" | undefined;
  readonly toc?: ReadonlyArray<TocHeading> | undefined;
}

/** Python `chrome_bar_html`: render the top bar. It holds no email, workspace or token. */
export const chromeBarHtml = (input: ChromeBarInput): string => {
  const esc = htmlEscape;
  const element = input.element ?? "tailplan-bar";
  const hasToc = input.toc !== undefined && input.toc.length >= 2;
  const tocButton = hasToc
    ? `<button class="btn toc-btn" type="button" popovertarget="tp-toc-pop" data-toc-trigger aria-label="Contents" aria-expanded="false" title="Contents">${TOC_ICON_SVG}<span class="toc-label" data-toc-label>Contents</span></button>`
    : "";
  const brandLink = input.manage
    ? `<a class="brand" href="${esc(`${input.base}/dashboard`)}" target="_top">${CHROME_MARK_SVG}<span>Drafts</span></a>`
    : `<a class="brand" href="${esc(`${input.base}/dashboard?view=shared`)}" target="_top">${CHROME_MARK_SVG}<span>Pressbed</span></a>`;
  const lead = hasToc ? `<span class="lead">${brandLink}${tocButton}</span>` : brandLink;
  const inner = input.manage
    ? (() => {
        const detail = `${input.base}/dashboard/drafts/${pyQuote(input.draftId)}`;
        const share = `${detail}/share?return=${pyQuote(input.returnPath)}`;
        return (
          `${lead}` +
          `<span class="title"><span class="name">${esc(input.title)}</span><span class="chip">v${Math.trunc(input.version)}</span></span>` +
          `<span class="actions"><a class="btn" href="${esc(detail)}" target="_top">Details</a>` +
          `<a class="btn primary" href="${esc(share)}" target="_top">Share</a></span>`
        );
      })()
    : `${lead}` +
      '<span class="actions"><button class="btn" type="button" popovertarget="tp-bar-link">Copy link</button>' +
      '</span><div id="tp-bar-link" popover><p>Select the link, then copy it.</p>' +
      `<span class="url">${esc(input.shareUrl)}</span></div>`;
  const shadowMode = hasToc ? "open" : "closed";
  const barClass = hasToc ? "bar has-toc" : "bar";
  const panels = hasToc && input.toc !== undefined ? tocPanelsHtml(input.toc) : "";
  return (
    `<${element}><template shadowrootmode="${shadowMode}"><style>${CHROME_BAR_CSS}</style>` +
    `<nav class="${barClass}" aria-label="Pressbed">${inner}</nav>${panels}</template>` +
    `<style>${CHROME_ROOT_CSS}</style></${element}>`
  );
};

export const standaloneTocHtml = (headings: ReadonlyArray<TocHeading>): string =>
  `<pressbed-toc><template shadowrootmode="open"><style>${TOC_STANDALONE_CSS}</style>` +
  `<button class="toc-pill" type="button" popovertarget="tp-toc-pop" data-toc-trigger aria-label="Contents" aria-expanded="false" title="Contents">` +
  `${TOC_ICON_SVG}<span class="toc-label" data-toc-label>Contents</span></button>` +
  `${tocPanelsHtml(headings)}</template><style>${TOC_ROOT_CSS}</style></pressbed-toc>`;

export const tocScriptHtml = (nonce?: string): string =>
  `<script data-pb-toc="1"${nonce !== undefined && nonce !== "" ? ` nonce="${htmlEscape(nonce)}"` : ""}>${TOC_ENHANCE_SCRIPT}</script>`;

/** Python `inject_chrome_bar`: the bar first in `<body>`, or `undefined` when the draft opts out. */
export const injectChromeBar = (doc: string, bar: string): string | undefined => {
  const [offset, chromeOff] = findBodyInsert(doc);
  return chromeOff ? undefined : doc.slice(0, offset) + bar + doc.slice(offset);
};

type InjectionPlan =
  | {
      readonly _tag: "BarWithToc";
      readonly bar: ChromeBarInput;
      readonly headings: ReadonlyArray<TocHeading>;
      readonly idEdits: ReadonlyArray<Edit>;
      readonly bodyInsert: number;
    }
  | {
      readonly _tag: "BarOnly";
      readonly bar: ChromeBarInput;
      readonly bodyInsert: number;
    }
  | {
      readonly _tag: "StandaloneToc";
      readonly headings: ReadonlyArray<TocHeading>;
      readonly idEdits: ReadonlyArray<Edit>;
      readonly bodyInsert: number;
    }
  | { readonly _tag: "None" };

export interface InjectChromeAndTocOptions {
  readonly bar?: ChromeBarInput | undefined;
  readonly toc?: boolean | undefined;
  readonly includeScript?: boolean | undefined;
  readonly scriptNonce?: string | undefined;
}

export interface InjectChromeAndTocResult {
  readonly html: string;
  readonly chromeApplied: boolean;
  readonly tocApplied: boolean;
  readonly scriptInjected: boolean;
}

export const injectDocumentChromeAndToc = (
  doc: string,
  options: InjectChromeAndTocOptions = {},
): InjectChromeAndTocResult => {
  const analysis = analyzeDocumentToc(doc);
  const wantBar = options.bar !== undefined && !analysis.chromeOff;
  const wantToc = options.toc !== false && tocShouldRender(analysis);
  const includeScript = options.includeScript !== false;

  const plan: InjectionPlan =
    wantBar && wantToc && options.bar !== undefined
      ? {
          _tag: "BarWithToc",
          bar: options.bar,
          headings: analysis.headings,
          idEdits: analysis.idEdits,
          bodyInsert: analysis.bodyInsert,
        }
      : wantBar && options.bar !== undefined
        ? { _tag: "BarOnly", bar: options.bar, bodyInsert: analysis.bodyInsert }
        : wantToc
          ? {
              _tag: "StandaloneToc",
              headings: analysis.headings,
              idEdits: analysis.idEdits,
              bodyInsert: analysis.bodyInsert,
            }
          : { _tag: "None" };

  return Match.valueTags(plan, {
    BarWithToc: ({ bar, headings, idEdits, bodyInsert }) => {
      const script = includeScript ? tocScriptHtml(options.scriptNonce) : "";
      const payload = chromeBarHtml({ ...bar, toc: headings }) + script;
      return {
        html: applyEdits(doc, [...idEdits, [bodyInsert, bodyInsert, payload]]),
        chromeApplied: true,
        tocApplied: true,
        scriptInjected: includeScript,
      };
    },
    BarOnly: ({ bar, bodyInsert }) => {
      const payload = chromeBarHtml(bar);
      return {
        html: applyEdits(doc, [[bodyInsert, bodyInsert, payload]]),
        chromeApplied: true,
        tocApplied: false,
        scriptInjected: false,
      };
    },
    StandaloneToc: ({ headings, idEdits, bodyInsert }) => {
      const script = includeScript ? tocScriptHtml(options.scriptNonce) : "";
      const payload = standaloneTocHtml(headings) + script;
      return {
        html: applyEdits(doc, [...idEdits, [bodyInsert, bodyInsert, payload]]),
        chromeApplied: false,
        tocApplied: true,
        scriptInjected: includeScript,
      };
    },
    None: () => ({
      html: doc,
      chromeApplied: false,
      tocApplied: false,
      scriptInjected: false,
    }),
  });
};
