/**
 * Byte-slice HTML rewriters. They port `preview_document`, `make_links_openable`,
 * `add_view_tokens` and `inject_chrome_bar` from `tailplan_server.py`.
 *
 * None of them parses a page into a tree and serializes it again. Each one finds the byte ranges
 * it needs with the CPython tokenizer port (`tokenStart` is a UTF-16 index into the stored
 * string), then splices new text into those ranges. Every other byte stays exactly as stored.
 */
import { HtmlParser, type Attrs, unescape } from "@pressbed/ui/html-parser";
import { PY_SPACE, htmlEscape, isSpaceChar, pyStrip } from "@pressbed/ui/py";
import { Predicate } from "effect";
import { CHROME_META_NAMES } from "./brand.ts";
import { CHROME_BAR_CSS, CHROME_MARK_SVG, CHROME_ROOT_CSS } from "./chrome-assets.ts";
import { compareCodePoints } from "./html-rules.ts";

export { CHROME_BAR_CSS, CHROME_MARK_SVG, CHROME_ROOT_CSS };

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

/** Python `_start_tag_attributes`: the span of each attribute in a raw start tag. */
const startTagAttributes = (raw: string): readonly [ReadonlyArray<AttrSpan>, number] => {
  const spans: Array<AttrSpan> = [];
  const at = (index: number): string => raw.charAt(index);
  let index = 1;
  while (index < raw.length && !isSpaceChar(at(index)) && !"/>".includes(at(index))) {
    index += 1;
  }
  let closeAt = raw.length;
  while (index < raw.length) {
    while (index < raw.length && isSpaceChar(at(index))) {
      index += 1;
    }
    if (index >= raw.length) {
      break;
    }
    if (at(index) === ">") {
      closeAt = index;
      break;
    }
    if (at(index) === "/" && index + 1 < raw.length && at(index + 1) === ">") {
      closeAt = index;
      break;
    }
    const start = index;
    while (index < raw.length && !isSpaceChar(at(index)) && !"/=>".includes(at(index))) {
      index += 1;
    }
    if (index === start) {
      index += 1;
      continue;
    }
    const name = raw.slice(start, index).toLowerCase();
    while (index < raw.length && isSpaceChar(at(index))) {
      index += 1;
    }
    if (index < raw.length && at(index) === "=") {
      index += 1;
      while (index < raw.length && isSpaceChar(at(index))) {
        index += 1;
      }
      if (index < raw.length && (at(index) === '"' || at(index) === "'")) {
        const quote = at(index);
        index += 1;
        while (index < raw.length && at(index) !== quote) {
          index += 1;
        }
        if (index < raw.length) {
          index += 1;
        }
      } else {
        while (index < raw.length && !isSpaceChar(at(index)) && at(index) !== ">") {
          index += 1;
        }
      }
    }
    spans.push([name, start, index]);
  }
  return [spans, closeAt];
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
    if (tag.toLowerCase() !== "a") {
      return;
    }
    const names = new Set(attrs.map(([name]) => name.toLowerCase()));
    if (!names.has("href")) {
      return;
    }
    const raw = this.getStartTagText();
    if (Predicate.isUndefined(raw)) {
      return;
    }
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
  if (SCHEME_RE.test(value)) {
    return undefined;
  }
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
    if (tag.toLowerCase() !== "a") {
      return;
    }
    const href = firstAttr(attrs, "href")?.[1];
    const raw = this.getStartTagText();
    if (Predicate.isUndefined(href) || Predicate.isUndefined(raw)) {
      return;
    }
    const updated = addViewToken(href, this.token);
    if (Predicate.isUndefined(updated)) {
      return;
    }
    const [spans] = startTagAttributes(raw);
    const span = spans.find(([name]) => name === "href");
    if (Predicate.isUndefined(span)) {
      return;
    }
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
    if (Predicate.isNotUndefined(this.textTag)) {
      return;
    }
    if (tag === "template") {
      this.templateDepth += 1;
      return;
    }
    if (this.templateDepth > 0) {
      return;
    }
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
    if (tag === "template") {
      return;
    }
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
    if (this.templateDepth > 0) {
      return;
    }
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
    if (this.skipping() || this.implied !== undefined) {
      return;
    }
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

/**
 * Python `find_body_insert`: the top bar offset, and whether the draft turns the bar off. The
 * offset is a UTF-16 index into the string. Python counts code points, so the two differ only
 * for text with astral characters. The injected output is the same.
 */
export const findBodyInsert = (doc: string): readonly [offset: number, chromeOff: boolean] => {
  const finder = new BodyFinder(doc);
  finder.parse(doc);
  if (finder.body !== undefined) {
    return [finder.body, finder.chromeOff];
  }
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
}

/** Python `chrome_bar_html`: render the top bar. It holds no email, workspace or token. */
export const chromeBarHtml = (input: ChromeBarInput): string => {
  const esc = htmlEscape;
  const element = input.element ?? "tailplan-bar";
  const inner = input.manage
    ? (() => {
        const detail = `${input.base}/dashboard/drafts/${pyQuote(input.draftId)}`;
        const share = `${detail}/share?return=${pyQuote(input.returnPath)}`;
        return (
          `<a class="brand" href="${esc(`${input.base}/dashboard`)}" target="_top">${CHROME_MARK_SVG}<span>Drafts</span></a>` +
          `<span class="title"><span class="name">${esc(input.title)}</span><span class="chip">v${Math.trunc(input.version)}</span></span>` +
          `<span class="actions"><a class="btn" href="${esc(detail)}" target="_top">Details</a>` +
          `<a class="btn primary" href="${esc(share)}" target="_top">Share</a></span>`
        );
      })()
    : `<a class="brand" href="${esc(`${input.base}/dashboard?view=shared`)}" target="_top">${CHROME_MARK_SVG}` +
      "<span>Pressbed</span></a>" +
      '<span class="actions"><button class="btn" type="button" popovertarget="tp-bar-link">Copy link</button>' +
      '</span><div id="tp-bar-link" popover><p>Select the link, then copy it.</p>' +
      `<span class="url">${esc(input.shareUrl)}</span></div>`;
  return (
    `<${element}><template shadowrootmode="closed"><style>${CHROME_BAR_CSS}</style>` +
    `<nav class="bar" aria-label="Pressbed">${inner}</nav></template>` +
    `<style>${CHROME_ROOT_CSS}</style></${element}>`
  );
};

/** Python `inject_chrome_bar`: the bar first in `<body>`, or `undefined` when the draft opts out. */
export const injectChromeBar = (doc: string, bar: string): string | undefined => {
  const [offset, chromeOff] = findBodyInsert(doc);
  return chromeOff ? undefined : doc.slice(0, offset) + bar + doc.slice(offset);
};
