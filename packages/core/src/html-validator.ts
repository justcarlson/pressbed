/**
 * The Pressbed HTML validator: a port of `_HtmlValidator`, `validate_html_detailed`,
 * `validate_upload` and `ui_bundle_pages` from `tailplan_server.py`.
 *
 * The validator walks the document with the CPython tokenizer port (`HtmlParser`), so it reads
 * a page the way the Python service reads it. Extra passes read the same page under the other
 * tree-builder readings (scripting, classic `<select>`, forced HTML RAWTEXT, no CDATA).
 * `html-parse5.ts` adds a standards-based reading on top. It only ever adds errors.
 */
import { bundle, extractStampVersion, isNewerUiVersion, isOptedIn } from "@pressbed/ui/bundler";
import {
  CDATA_CONTENT_ELEMENTS,
  HtmlParser,
  RCDATA_CONTENT_ELEMENTS,
  type Attrs,
  type Pos,
  unescape,
} from "@pressbed/ui/html-parser";
import { lint } from "@pressbed/ui/lint";
import { pyStrip } from "@pressbed/ui/py";
import { createHash } from "node:crypto";
import { Option, Predicate } from "effect";
import {
  ALLOWED_LINK_RELS,
  BLOCKED_TAGS_WITH_FIX,
  DATA_SCRIPT_TYPES,
  DUAL_MODE_RE,
  EMBED_FIX,
  EMBED_SRC_TAGS,
  EVENT_HANDLER_ATTRS,
  EXECUTABLE_SCRIPT_TYPES,
  FOREIGN_BREAKOUT_TAGS,
  FOREIGN_MODES,
  FOREIGN_ROOT_TAGS,
  HEADING_TAGS,
  HTML_SCOPED_CLOSE_TAGS,
  HTML_SCOPE_BARRIERS,
  HTML_SPECIAL_TAGS,
  INTEGRATION_MODES,
  MATH_TEXT_FOREIGN_EXCEPTIONS,
  MATH_TEXT_INTEGRATION_TAGS,
  MAX_DEPTH,
  MAX_HTML_BYTES,
  MAX_PAGES_PER_UPLOAD,
  NOSCRIPT_RE,
  OPTIONAL_CLOSE_SIBLINGS,
  P_CLOSING_BLOCKS,
  RAWTEXT_CLOSE_IN_COMMENT_RE,
  SANDBOX_APIS,
  SECURITY_SENSITIVE_ATTRIBUTES,
  SELECT_CLOSING_TAGS,
  SELECT_INNER_TAGS,
  SELECT_RE,
  SMIL_ANIMATION_TAGS,
  SVG_INTEGRATION_TAGS,
  TABLE_CELL_CLOSERS,
  TABLE_ROW_GROUPS,
  TABLE_STRUCTURE_TAGS,
  TITLE_RE,
  URL_ATTRIBUTES,
  VIEWPORT_RE,
  VOID_ELEMENTS,
  codePointSlice,
  compareCodePoints,
  cssHasUnsafeUrl,
  draftContentSecurityPolicy,
  formatBytes,
  hasLoneSurrogate,
  hasRawMetaRefresh,
  hasUnsafeScheme,
  isLocalReference,
  parseSrcsetUrls,
  parseUrlHost,
  pySplit,
  sortedCodePoints,
} from "./html-rules.ts";
import type { DraftCspOptions } from "./html-rules.ts";
import { IssueList, formatIssue } from "./html-issues.ts";
import type { Issue, IssueLevel } from "./html-issues.ts";
import { parse5Reading } from "./html-parse5.ts";

export { IssueList, formatIssue };
export type { DraftCspOptions, Issue, IssueLevel };
export { draftContentSecurityPolicy, MAX_DEPTH, MAX_HTML_BYTES, MAX_PAGES_PER_UPLOAD };

const isForeignBreakout = (tagLower: string, attrs: Attrs): boolean =>
  FOREIGN_BREAKOUT_TAGS.has(tagLower) ||
  (tagLower === "font" &&
    attrs.some(([name]) => ["color", "face", "size"].includes(name.toLowerCase())));

const integrationMode = (
  parentMode: string,
  tagLower: string,
  attrs: Attrs,
): string | undefined => {
  if (parentMode === "svg") return SVG_INTEGRATION_TAGS.has(tagLower) ? "svg_html" : undefined;
  if (parentMode !== "math") return undefined;
  if (MATH_TEXT_INTEGRATION_TAGS.has(tagLower)) return "math_text";
  const encoding = attrs.find(([name]) => name.toLowerCase() === "encoding")?.[1]?.toLowerCase();
  return tagLower === "annotation-xml" &&
    (encoding === "text/html" || encoding === "application/xhtml+xml")
    ? "math_html"
    : undefined;
};

/** The script-escape states, each with the tokens that leave it and the state they enter. */
const SCRIPT_ESCAPE_STEPS: ReadonlyArray<ReadonlyArray<readonly [token: RegExp, next: number]>> = [
  [[/<!--/y, 1]],
  [
    [/-->/y, 0],
    [/<script(?=[\t\n\r\f />]|$)/y, 2],
  ],
  [
    [/-->/y, 0],
    [/<\/script(?=[\t\n\r\f />]|$)/y, 1],
  ],
];

/** Python `_script_ends_double_escaped`: HTML5 script escaping that stays double-escaped. */
export const scriptEndsDoubleEscaped = (text: string): boolean => {
  const lower = text.toLowerCase();
  let state = 0;
  let index = 0;
  while (index < lower.length) {
    const step = SCRIPT_ESCAPE_STEPS[state]?.find(([token]) => {
      token.lastIndex = index;
      return token.test(lower);
    });
    index = step === undefined ? index + 1 : step[0].lastIndex;
    state = step?.[1] ?? state;
  }
  return state === 2;
};

const TABLE_BOUNDARY: ReadonlySet<string> = new Set(["template", "html"]);
const TABLE_SCOPE: ReadonlySet<string> = new Set(["table", "template", "html"]);

type StackEntry = readonly [tag: string, mode: string];
const NO_ENTRY: StackEntry = ["", ""];

export type CdataOverride = "force_html" | "disable_nonscript";

export interface ValidatorOptions {
  readonly scripting?: boolean | undefined;
  readonly classicSelect?: boolean | undefined;
  readonly cdataOverride?: CdataOverride | undefined;
  readonly inspectCommentTails?: boolean | undefined;
  readonly tailDepth?: number | undefined;
}

interface ActiveScript {
  readonly executable: boolean;
  readonly parts: Array<string>;
  readonly pos: Pos;
}

/** One reading of a page. Python `_HtmlValidator`. */
export class HtmlValidator extends HtmlParser {
  readonly issues = new IssueList();
  tooDeep = false;
  hasInlineScript = false;
  readonly externalImageHosts = new Set<string>();
  readonly scriptSources: Array<readonly [string, Pos]> = [];
  title: string | undefined = undefined;
  private readonly classicSelect: boolean;
  private readonly cdataOverride: CdataOverride | undefined;
  private readonly inspectCommentTails: boolean;
  private readonly tailDepth: number;
  private readonly styleStack: Array<{ readonly parts: Array<string>; readonly pos: Pos }> = [];
  private readonly tagStack: Array<StackEntry> = [];
  private lastStartInForeign = false;
  private activeScript: ActiveScript | undefined = undefined;
  private inTitle = false;
  private titleParts: Array<string> = [];

  constructor(options: ValidatorOptions = {}) {
    super({ convertCharrefs: true, scripting: options.scripting ?? false });
    this.setSupportCdata(false);
    this.classicSelect = options.classicSelect ?? false;
    this.cdataOverride = options.cdataOverride;
    this.inspectCommentTails = options.inspectCommentTails ?? false;
    this.tailDepth = options.tailDepth ?? 0;
  }

  /** Run the validator over a whole document: Python `feed` then `close`. */
  run(doc: string): this {
    this.feed(doc);
    this.close();
    return this;
  }

  private at(index: number): StackEntry {
    return this.tagStack[index] ?? NO_ENTRY;
  }

  private top(): StackEntry {
    return this.at(this.tagStack.length - 1);
  }

  private inForeign(): boolean {
    return FOREIGN_MODES.has(this.top()[1]);
  }

  /**
   * The index of the nearest HTML entry, from `from` down, that `isTarget` accepts before a
   * barrier tag, or -1. A foreign entry is skipped when `skipForeign` is set, or ends the scan.
   */
  private scan(
    isTarget: (tag: string) => boolean,
    barriers: ReadonlySet<string>,
    skipForeign: boolean,
    from = this.tagStack.length - 1,
  ): number {
    for (let idx = from; idx >= 0; idx--) {
      const [stackTag, mode] = this.at(idx);
      if (mode !== "html") {
        if (skipForeign) continue;
        return -1;
      }
      if (isTarget(stackTag)) return idx;
      if (barriers.has(stackTag)) return -1;
    }
    return -1;
  }

  private truncate(index: number): void {
    if (index >= 0) {
      this.tagStack.splice(index);
    }
  }

  private popForeign(): void {
    while (FOREIGN_MODES.has(this.top()[1])) {
      this.tagStack.pop();
    }
  }

  private selectIndex(): number {
    return this.scan((tag) => tag === "select", HTML_SCOPE_BARRIERS, false);
  }

  private inSelect(): boolean {
    return this.selectIndex() >= 0;
  }

  private popSelect(): void {
    this.truncate(this.selectIndex());
  }

  private inTable(): boolean {
    return this.scan((tag) => tag === "table", TABLE_BOUNDARY, true) >= 0;
  }

  private tableScope(tagLower: string): number {
    return this.scan((tag) => tag === tagLower, TABLE_SCOPE, true);
  }

  private inTableScope(tagLower: string): boolean {
    return this.tableScope(tagLower) >= 0;
  }

  private popTableTag(tagLower: string): void {
    this.truncate(this.tableScope(tagLower));
  }

  private clearTableContext(tagLower: string): void {
    const targets =
      tagLower === "td" || tagLower === "th"
        ? ["tr", "tbody", "thead", "tfoot", "table"]
        : tagLower === "tr"
          ? ["tbody", "thead", "tfoot", "table"]
          : ["table"];
    const idx = this.scan((tag) => targets.includes(tag), TABLE_BOUNDARY, true);
    this.truncate(idx < 0 ? idx : idx + 1);
  }

  private syncCdataSupport(): void {
    this.setSupportCdata(this.inForeign());
  }

  private inspectRawtextTail(text: string): void {
    const match = RAWTEXT_CLOSE_IN_COMMENT_RE.exec(text);
    if (match === null) return;
    const tail = text.slice(match.index + match[0].length);
    if (!tail.includes("<")) return;
    if (this.tailDepth >= 8) {
      this.issues.error("unsafe-declaration", "Blocked deeply nested rawtext breakout.", {
        fix: "Remove nested closing rawtext tags inside comments or attributes.",
        pos: this.getpos(),
      });
      return;
    }
    const sub = new HtmlValidator({
      cdataOverride: "disable_nonscript",
      inspectCommentTails: true,
      tailDepth: this.tailDepth + 1,
    }).run(tail);
    if (sub.halted) {
      this.tooDeep = true;
    }
    for (const item of sub.issues.items()) {
      if (item.level === "error") {
        this.issues.merge(item);
      }
    }
  }

  protected override handleComment(data: string): void {
    if (data.replace(/^\s+/u, "").toUpperCase().startsWith("[CDATA[")) {
      this.unknownDecl(data);
    }
    if (this.inspectCommentTails) {
      this.inspectRawtextTail(data);
    }
  }

  protected override unknownDecl(_data: string): void {
    this.issues.error("unsafe-declaration", "Blocked unsupported markup declaration.", {
      fix: "Remove CDATA or non-standard markup declarations.",
      pos: this.getpos(),
    });
  }

  private flushStyle(): void {
    const entry = this.styleStack.pop();
    if (Predicate.isUndefined(entry)) return;
    if (cssHasUnsafeUrl(entry.parts.join(""))) {
      this.issues.error("unsafe-css", "Blocked unsafe CSS URL found.", { pos: entry.pos });
    }
  }

  private flushScript(): void {
    const script = this.activeScript;
    if (Predicate.isUndefined(script)) return;
    const body = script.parts.join("");
    if (scriptEndsDoubleEscaped(body)) {
      this.issues.error("unsafe-script", "Blocked ambiguous nested script comment.", {
        fix: "Remove nested script tags inside HTML comments in a script block.",
        pos: script.pos,
      });
    }
    if (script.executable) {
      this.scriptSources.push([body, script.pos]);
    }
    this.activeScript = undefined;
  }

  private flushTitle(): void {
    if (!this.inTitle) return;
    this.inTitle = false;
    if (Predicate.isUndefined(this.title)) {
      const text = codePointSlice(pySplit(this.titleParts.join("")).join(" "), 140);
      if (text !== "") {
        this.title = text;
      }
    }
    this.titleParts = [];
  }

  override close(): void {
    super.close();
    if (this.halted) {
      // Python raises out of `feed`, so `close` never runs its flushes.
      return;
    }
    while (this.styleStack.length > 0) {
      this.flushStyle();
    }
    this.flushScript();
    this.flushTitle();
  }

  /** Push a tag. A `false` result means the nesting limit stopped the scan. */
  private pushTag(tagLower: string, mode: string): boolean {
    if (mode === "html") {
      const [lastTag, lastMode] = this.top();
      if (P_CLOSING_BLOCKS.has(tagLower) && lastTag === "p" && lastMode === "html") {
        this.tagStack.pop();
      }
      const closers = OPTIONAL_CLOSE_SIBLINGS.get(tagLower);
      while (
        Predicate.isNotUndefined(closers) &&
        this.top()[1] === "html" &&
        closers.has(this.top()[0])
      ) {
        this.tagStack.pop();
      }
    }
    this.tagStack.push([tagLower, mode]);
    if (this.tagStack.length > MAX_DEPTH) {
      this.abortTooDeep();
      return false;
    }
    return true;
  }

  private abortTooDeep(): void {
    this.tooDeep = true;
    this.halted = true;
  }

  protected override setCdataMode(elem: string, escapable: boolean): void {
    const low = elem.toLowerCase();
    if (this.cdataOverride === "force_html") {
      super.setCdataMode(elem, escapable);
      return;
    }
    if (this.cdataOverride === "disable_nonscript" && low !== "script") return;
    if (
      this.lastStartInForeign ||
      this.inForeign() ||
      (this.classicSelect && this.inSelect() && low !== "script")
    ) {
      return;
    }
    super.setCdataMode(elem, escapable);
  }

  private enterCdata(tagLower: string): void {
    if (
      CDATA_CONTENT_ELEMENTS.includes(tagLower) ||
      tagLower === "plaintext" ||
      (this.scripting && tagLower === "noscript")
    ) {
      this.setCdataMode(tagLower, false);
    } else if (RCDATA_CONTENT_ELEMENTS.includes(tagLower)) {
      this.setCdataMode(tagLower, true);
    }
  }

  /** The shared opening of a start tag in HTML content, after the select and table fix-ups. */
  private openHtmlTag(tagLower: string): boolean {
    if (
      tagLower === "table" &&
      this.inTable() &&
      !["td", "th", "caption"].some((cell) => this.inTableScope(cell))
    ) {
      this.popTableTag("table");
    }
    if (!TABLE_CELL_CLOSERS.has(tagLower) || !this.inTable()) return true;
    this.clearTableContext(tagLower);
    const cell = tagLower === "td" || tagLower === "th";
    const needsBody =
      (cell || tagLower === "tr") &&
      ![...TABLE_ROW_GROUPS].some((group) => this.inTableScope(group));
    if (needsBody && !this.pushTag("tbody", "html")) return false;
    return !cell || this.inTableScope("tr") || this.pushTag("tr", "html");
  }

  /** The classic `<select>` fix-up. It returns `true` when the tag is fully handled. */
  private classicSelectStep(tagLower: string, attrs: Attrs): boolean {
    if (tagLower === "select") {
      this.popSelect();
      this.syncCdataSupport();
      this.inspectTag(tagLower, attrs, false, false);
      return true;
    }
    if (
      SELECT_CLOSING_TAGS.has(tagLower) ||
      (this.inTable() && TABLE_STRUCTURE_TAGS.has(tagLower))
    ) {
      this.popSelect();
    } else if (!SELECT_INNER_TAGS.has(tagLower)) {
      this.syncCdataSupport();
      this.inspectTag(tagLower, attrs, false, false);
      return true;
    }
    return false;
  }

  /** Whether a start tag opens in foreign content. A breakout tag pops the foreign entries. */
  private startsInForeign(tagLower: string, attrs: Attrs): boolean {
    const topMode = this.top()[1];
    const inForeign =
      FOREIGN_MODES.has(topMode) ||
      (topMode === "math_text" && MATH_TEXT_FOREIGN_EXCEPTIONS.has(tagLower));
    if (inForeign && isForeignBreakout(tagLower, attrs)) {
      this.popForeign();
      return false;
    }
    return inForeign;
  }

  protected override handleStartTag(tag: string, attrs: Attrs): void {
    const tagLower = tag.toLowerCase();
    const inForeign = this.startsInForeign(tagLower, attrs);
    this.lastStartInForeign = inForeign;
    if (!inForeign) {
      if (this.classicSelect && this.inSelect() && this.classicSelectStep(tagLower, attrs)) return;
      if (!this.openHtmlTag(tagLower)) return;
      const mode = FOREIGN_ROOT_TAGS.has(tagLower) ? tagLower : "html";
      if (!VOID_ELEMENTS.has(tagLower) && !this.pushTag(tagLower, mode)) return;
      if (this.scripting && tagLower === "noscript") {
        this.enterCdata(tagLower);
      }
    } else {
      const [parentTag, rawParentMode] = this.top();
      const parentMode = rawParentMode === "math_text" ? "math" : rawParentMode;
      const mode =
        parentTag === "annotation-xml" && parentMode === "math" && tagLower === "svg"
          ? "svg"
          : (integrationMode(parentMode, tagLower, attrs) ?? parentMode);
      if (!this.pushTag(tagLower, mode)) return;
    }
    this.syncCdataSupport();
    this.inspectTag(tagLower, attrs, false, inForeign);
  }

  protected override handleStartEndTag(tag: string, attrs: Attrs): void {
    const tagLower = tag.toLowerCase();
    if (this.startsInForeign(tagLower, attrs) || FOREIGN_ROOT_TAGS.has(tagLower)) {
      if (this.tagStack.length + 1 > MAX_DEPTH) {
        this.abortTooDeep();
        return;
      }
      this.syncCdataSupport();
      this.inspectTag(tagLower, attrs, true, true);
      return;
    }
    this.lastStartInForeign = false;
    if (this.classicSelect && this.inSelect() && this.classicSelectStep(tagLower, attrs)) return;
    if (!this.openHtmlTag(tagLower)) return;
    if (!VOID_ELEMENTS.has(tagLower) && !this.pushTag(tagLower, "html")) return;
    this.enterCdata(tagLower);
    this.syncCdataSupport();
    this.inspectTag(tagLower, attrs, false, false);
  }

  private closeHtmlTag(tagLower: string, startIdx: number): void {
    const barriers =
      tagLower === "li"
        ? new Set([...HTML_SCOPE_BARRIERS, "ol", "ul"])
        : tagLower === "p"
          ? new Set([...HTML_SCOPE_BARRIERS, "button"])
          : HTML_SCOPED_CLOSE_TAGS.has(tagLower)
            ? HTML_SCOPE_BARRIERS
            : HTML_SPECIAL_TAGS;
    const isTarget = (tag: string): boolean =>
      tag === tagLower || (HEADING_TAGS.has(tagLower) && HEADING_TAGS.has(tag));
    this.truncate(this.scan(isTarget, barriers, false, startIdx));
  }

  /** The index of the nearest entry for `tagLower` above the top HTML entry, or -1. */
  private foreignIndex(tagLower: string): number {
    for (let idx = this.tagStack.length - 1; idx >= 0; idx--) {
      const [stackTag, mode] = this.at(idx);
      if (mode === "html") return -1;
      if (stackTag === tagLower) return idx;
    }
    return -1;
  }

  /** An end tag while the current node is foreign. */
  private closeForeignTag(tagLower: string): void {
    const matched = this.foreignIndex(tagLower);
    const boundary = this.scan(() => true, new Set<string>(), true);
    const crossedBarrier = this.tagStack
      .slice(boundary + 1)
      .some(
        ([stackTag, mode]) =>
          INTEGRATION_MODES.has(mode) || (stackTag === "annotation-xml" && mode === "math"),
      );
    if (matched >= 0) {
      this.truncate(matched);
    } else if (TABLE_STRUCTURE_TAGS.has(tagLower) && this.inTableScope(tagLower)) {
      this.popTableTag(tagLower);
    } else if (!crossedBarrier && !FOREIGN_ROOT_TAGS.has(tagLower) && boundary >= 0) {
      this.closeHtmlTag(tagLower, boundary);
    }
  }

  protected override handleEndTag(tag: string): void {
    const tagLower = tag.toLowerCase();
    const topMode = this.top()[1];
    if (this.inForeign() && (tagLower === "br" || tagLower === "p")) {
      this.popForeign();
    } else if (VOID_ELEMENTS.has(tagLower) || this.tagStack.length === 0) {
      // Nothing to close.
    } else if (FOREIGN_MODES.has(topMode)) {
      this.closeForeignTag(tagLower);
    } else if (TABLE_STRUCTURE_TAGS.has(tagLower) && this.inTableScope(tagLower)) {
      if (this.classicSelect && this.inSelect()) {
        this.popSelect();
      }
      this.popTableTag(tagLower);
    } else if (INTEGRATION_MODES.has(topMode)) {
      this.truncate(this.foreignIndex(tagLower));
    } else {
      this.closeHtmlTag(tagLower, this.tagStack.length - 1);
    }
    this.syncCdataSupport();
    if (tagLower === "style") {
      this.flushStyle();
    }
    if (tagLower === "script") {
      this.flushScript();
    }
    if (tagLower === "title") {
      this.flushTitle();
    }
  }

  protected override handleData(data: string): void {
    for (const entry of this.styleStack) {
      entry.parts.push(data);
    }
    if (Predicate.isNotUndefined(this.activeScript)) {
      this.activeScript.parts.push(data);
    }
    if (this.inTitle) {
      this.titleParts.push(data);
    }
  }

  private recordExternalHost(value: string): void {
    const parsed = parseUrlHost(value.startsWith("//") ? `https:${value}` : value);
    if (
      Predicate.isNotUndefined(parsed) &&
      (parsed.scheme === "http" || parsed.scheme === "https") &&
      Predicate.isNotUndefined(parsed.hostname)
    ) {
      this.externalImageHosts.add(parsed.hostname.toLowerCase());
    }
  }

  private unsafeUrl(attrName: string, pos: Pos): void {
    this.issues.error("unsafe-url", `Blocked unsafe URL in "${attrName}" attribute.`, {
      fix: "Use an https link, or an event listener in a script block.",
      pos,
    });
  }

  private warnIfLocal(ref: string, pos: Pos): void {
    if (isLocalReference(ref)) {
      this.issues.warning(
        "relative-asset",
        `"${ref}" will not load. Pressbed only hosts HTML pages.`,
        {
          fix: "Host the file over https, or inline it as a data: URL.",
          pos,
        },
      );
    }
  }

  private inspectTag(tag: string, attrs: Attrs, selfClosing: boolean, inForeign: boolean): void {
    const pos = this.getpos();
    const attrValues = new Map<string, Array<string>>();
    for (const [name, value] of attrs) {
      const key = name.toLowerCase();
      const list = attrValues.get(key) ?? [];
      list.push(value ?? "");
      attrValues.set(key, list);
      if (this.inspectCommentTails && Predicate.isNotUndefined(value) && value !== "") {
        this.inspectRawtextTail(value);
      }
    }
    const values = (name: string): ReadonlyArray<string> => attrValues.get(name) ?? [];
    if (tag === "style" && !selfClosing) {
      this.styleStack.push({ parts: [], pos });
    }
    if (tag === "title" && !selfClosing && !inForeign) {
      this.inTitle = true;
      this.titleParts = [];
    }
    const blockedFix = BLOCKED_TAGS_WITH_FIX.get(tag);
    if (Predicate.isNotUndefined(blockedFix)) {
      this.issues.error("blocked-tag", `Blocked "${tag}" tag.`, { fix: blockedFix, pos });
    }
    if (tag === "script") {
      if (["src", "href", "xlink:href"].some((name) => attrValues.has(name))) {
        this.issues.error("external-script", "External script sources are not allowed.", {
          fix: "Inline the code in a script block.",
          pos,
        });
      }
      const scriptTypes = attrValues.get("type") ?? [""];
      let executable = false;
      for (const rawType of scriptTypes) {
        const scriptType = pyStrip(rawType).toLowerCase();
        if (EXECUTABLE_SCRIPT_TYPES.has(scriptType)) {
          executable = true;
          this.hasInlineScript = true;
        } else if (!DATA_SCRIPT_TYPES.has(scriptType)) {
          this.issues.error("script-type", `Unsupported script type "${scriptType}".`, {
            fix: 'Use a classic or type="module" inline script, or type="application/json" for data.',
            pos,
          });
        }
      }
      if (!selfClosing) {
        this.activeScript = { executable, parts: [], pos };
      }
    }
    if (tag === "link") {
      const rels = values("rel").flatMap((value) => pySplit(value.toLowerCase()));
      const blockedRel = rels.find((rel) => !ALLOWED_LINK_RELS.has(rel));
      const href = pyStrip(values("href")[0] ?? "");
      if (rels.length === 0 || Predicate.isNotUndefined(blockedRel)) {
        this.issues.error("link-rel", `link rel="${blockedRel ?? ""}" is not allowed.`, {
          fix: "Only stylesheet, icon, and preconnect links are allowed.",
          pos,
        });
      } else if (!/^https:\/\//iu.test(href)) {
        this.issues.error("link-href", "Linked stylesheets and icons must use https URLs.", {
          fix: "Inline the CSS in a style block, or use an https URL.",
          pos,
        });
      }
    }
    for (const srcsetAttr of ["srcset", "imagesrcset"]) {
      for (const srcset of values(srcsetAttr)) {
        for (const candidate of parseSrcsetUrls(srcset)) {
          if (hasUnsafeScheme(candidate)) {
            this.unsafeUrl(srcsetAttr, pos);
          } else if (EMBED_SRC_TAGS.has(tag)) {
            this.recordExternalHost(candidate);
            this.warnIfLocal(candidate, pos);
          }
        }
      }
    }
    if (EMBED_SRC_TAGS.has(tag)) {
      for (const attrName of ["src", "poster"]) {
        for (const ref of values(attrName)) {
          const cleaned = pyStrip(ref);
          if (cleaned !== "") {
            this.recordExternalHost(cleaned);
            if (!hasUnsafeScheme(cleaned)) {
              this.warnIfLocal(cleaned, pos);
            }
          }
        }
      }
    }
    if (SMIL_ANIMATION_TAGS.has(tag)) {
      for (const attrName of ["to", "from", "by", "values"]) {
        for (const raw of values(attrName)) {
          const candidates = attrName === "values" ? raw.split(";") : [raw];
          if (candidates.some(hasUnsafeScheme)) {
            this.unsafeUrl(attrName, pos);
          }
        }
      }
    }
    for (const [name, list] of attrValues) {
      if (EVENT_HANDLER_ATTRS.has(name)) {
        this.hasInlineScript = true;
        for (const value of list) {
          this.scriptSources.push([value, pos]);
        }
      }
      if (name === "srcdoc") {
        this.issues.error("srcdoc", 'Blocked "srcdoc" attribute.', { fix: EMBED_FIX, pos });
      }
    }
    if (
      [...attrValues].some(
        ([name, list]) => list.length > 1 && SECURITY_SENSITIVE_ATTRIBUTES.has(name),
      )
    ) {
      this.issues.error("duplicate-attr", "Blocked duplicate security-sensitive attribute found.", {
        pos,
      });
    }
    if (
      tag === "meta" &&
      values("http-equiv").some((value) => pyStrip(value).toLowerCase() === "refresh")
    ) {
      this.issues.error("meta-refresh", "Blocked meta refresh tag found.", {
        fix: "Use a normal link.",
        pos,
      });
    }
    if (values("style").some(cssHasUnsafeUrl)) {
      this.issues.error("unsafe-css", "Blocked unsafe CSS URL found.", { pos });
    }
    for (const [name, list] of attrValues) {
      if (URL_ATTRIBUTES.has(name) && list.some(hasUnsafeScheme)) {
        this.unsafeUrl(name, pos);
      }
    }
  }
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly issues: ReadonlyArray<Issue>;
  readonly title: string | null;
  readonly hasScripts: boolean;
  readonly bytes: number;
  readonly externalImageHosts: ReadonlyArray<string>;
}

const EMPTY_RESULT: ValidationResult = {
  ok: false,
  errors: [],
  warnings: [],
  issues: [],
  title: null,
  hasScripts: false,
  bytes: 0,
  externalImageHosts: [],
};

/** The formatted issues of one level. */
const formatLevel = (items: ReadonlyArray<Issue>, level: IssueLevel): Array<string> =>
  items.filter((item) => item.level === level).map(formatIssue);

const rejected = (issues: IssueList): ValidationResult => {
  const items = issues.items();
  return { ...EMPTY_RESULT, errors: formatLevel(items, "error"), issues: items };
};

interface DetailedOptions {
  /** The byte limit, or `undefined` for none. The default is 512 KiB. */
  readonly maxBytes?: number | undefined;
  /** Add the WHATWG (parse5) reading. It only adds errors. Default `true`. */
  readonly parse5?: boolean | undefined;
}

const safeLint = Option.liftThrowable(lint);

/** Python `validate_html_detailed`. */
export const validateHtmlDetailed = (
  doc: unknown,
  options: DetailedOptions = { maxBytes: MAX_HTML_BYTES },
): ValidationResult => {
  const issues = new IssueList();
  if (!Predicate.isString(doc) || pyStrip(doc) === "") {
    issues.error("empty", "HTML document is empty.");
    return rejected(issues);
  }
  if (hasLoneSurrogate(doc)) {
    issues.error("invalid-unicode", "HTML document contains invalid Unicode scalar values.");
    return rejected(issues);
  }
  const size = Buffer.byteLength(doc, "utf8");
  const maxBytes = "maxBytes" in options ? options.maxBytes : MAX_HTML_BYTES;
  if (Predicate.isNotUndefined(maxBytes) && size > maxBytes) {
    issues.error(
      "too-large",
      `HTML document is ${size} bytes (${formatBytes(size)}); ` +
        `maximum is ${maxBytes} bytes (${formatBytes(maxBytes)}).`,
    );
  }
  const validator = new HtmlValidator().run(doc);
  for (const item of validator.issues.items()) {
    issues.merge(item);
  }
  let tooDeep = validator.tooDeep;
  let hasScripts = validator.hasInlineScript;
  const scriptSources = [...validator.scriptSources];
  const externalHosts = new Set(validator.externalImageHosts);
  const mergeNewErrors = (items: Iterable<Issue>): void => {
    for (const item of items) {
      if (item.level === "error" && !issues.has(item.level, item.code, item.message)) {
        issues.merge(item);
      }
    }
  };
  const hasNoscript = NOSCRIPT_RE.test(doc);
  const hasSelect = SELECT_RE.test(doc);
  const hasDual = DUAL_MODE_RE.test(doc);
  // The dual-mode passes cover both HTML RAWTEXT/RCDATA and non-CDATA readings.
  const extraPasses: ReadonlyArray<readonly [boolean, ValidatorOptions]> = [
    [hasNoscript, { scripting: true, classicSelect: false }],
    [hasSelect, { scripting: false, classicSelect: true }],
    [hasNoscript && hasSelect, { scripting: true, classicSelect: true }],
    [hasDual, { scripting: hasNoscript, cdataOverride: "force_html" }],
    [hasDual, { scripting: false, cdataOverride: "disable_nonscript", inspectCommentTails: true }],
  ];
  for (const [wanted, pass] of extraPasses) {
    if (tooDeep) break;
    if (!wanted) continue;
    const extra = new HtmlValidator(pass).run(doc);
    mergeNewErrors(extra.issues.items());
    tooDeep = extra.tooDeep;
    hasScripts = hasScripts || extra.hasInlineScript;
    scriptSources.push(...extra.scriptSources);
    for (const host of extra.externalImageHosts) {
      externalHosts.add(host);
    }
  }
  if (options.parse5 !== false && !tooDeep) {
    mergeNewErrors(parse5Reading(doc));
  }
  if (hasRawMetaRefresh(doc) && !issues.items().some((i) => i.code === "meta-refresh")) {
    issues.error("meta-refresh", "Meta refresh redirects are not allowed.", {
      fix: "Remove the refresh meta tag.",
    });
  }
  if (tooDeep) {
    issues.error("too-deep", `HTML is nested more than ${MAX_DEPTH} levels deep.`);
  }
  for (const api of SANDBOX_APIS) {
    const matched = scriptSources.find(([text]) => api.pattern.test(text));
    if (Predicate.isNotUndefined(matched)) {
      issues.warning(api.code, api.message, { fix: api.fix, pos: matched[1] });
    }
  }
  if (!TITLE_RE.test(doc)) {
    issues.warning("no-title", "No <title> found; Pressbed will use a generic title.");
  }
  if (!VIEWPORT_RE.test(doc)) {
    issues.warning(
      "no-viewport",
      "No viewport meta tag found; phones will show a shrunken desktop page. " +
        'Add <meta name="viewport" content="width=device-width, initial-scale=1">.',
    );
  }
  if (!tooDeep) {
    // A lint bug must never block an upload.
    const findings = Option.getOrElse(safeLint(doc), () => []);
    for (const finding of findings) {
      issues.warning(finding.code, finding.message, {
        fix: finding.fix,
        pos:
          Predicate.isNotUndefined(finding.line) && finding.line > 0
            ? [finding.line, 0]
            : undefined,
      });
    }
  }
  const items = issues.items();
  const errors = formatLevel(items, "error");
  const warnings = formatLevel(items, "warning");
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    issues: items,
    title: validator.title ?? null,
    hasScripts,
    bytes: size,
    externalImageHosts: sortedCodePoints(externalHosts),
  };
};

/** Python `validate_html`: `[ok, sorted unique errors, sorted unique warnings]`. */
export const validateHtml = (
  doc: unknown,
  parse5?: boolean,
): readonly [boolean, ReadonlyArray<string>, ReadonlyArray<string>] => {
  const result = validateHtmlDetailed(doc, { maxBytes: MAX_HTML_BYTES, parse5 });
  return [
    result.ok,
    sortedCodePoints(new Set(result.errors)),
    sortedCodePoints(new Set(result.warnings)),
  ];
};

const sha256Text = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** Python `upload_content_hash`. */
export const uploadContentHash = (
  pages: ReadonlyArray<{ readonly path: string; readonly html: string }>,
): string => {
  const [only] = pages;
  if (pages.length === 1 && Predicate.isNotUndefined(only)) return sha256Text(only.html);
  const manifest = pages
    .map((page) => `${page.path}\u0000${sha256Text(page.html)}`)
    .sort(compareCodePoints)
    .join("\n");
  return sha256Text(manifest);
};

const safeOptedIn = Option.liftThrowable(isOptedIn);

/**
 * Python `ui_bundle_pages`. A page that opts in to Pressbed UI is bundled. Any other page stays
 * byte for byte the same.
 */
export const uiBundlePages = (pages: unknown): unknown => {
  if (!Array.isArray(pages)) return pages;
  return pages.map((entry: unknown) => {
    const doc = Predicate.isObject(entry) ? entry["html"] : undefined;
    if (!Predicate.isString(doc) || hasLoneSurrogate(doc)) return entry;
    if (!Option.getOrElse(safeOptedIn(doc), () => false) || !Predicate.isObject(entry)) {
      return entry;
    }
    const stamped = extractStampVersion(doc);
    if (stamped !== undefined && isNewerUiVersion(stamped)) return entry;
    const [bundled] = bundle(doc, "standalone");
    return { ...entry, html: bundled };
  });
};

export interface PageResult extends ValidationResult {
  readonly path: string;
  readonly html: unknown;
}

export interface UploadResult {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
  readonly issues: ReadonlyArray<Issue>;
  readonly pages: ReadonlyArray<PageResult>;
  readonly totalBytes: number;
  readonly hasScripts: boolean;
  readonly title: string | null;
  readonly contentHash: string | null;
}

const failedUpload = (issues: ReadonlyArray<Issue>): UploadResult => ({
  ok: false,
  errors: issues.map(formatIssue),
  warnings: [],
  issues,
  pages: [],
  totalBytes: 0,
  hasScripts: false,
  title: null,
  contentHash: null,
});

const plainIssue = (code: string, message: string): Issue => ({
  level: "error",
  code,
  message,
  count: 1,
});

export interface UploadOptions {
  readonly maxBytes?: number;
  readonly maxPages?: number;
  readonly pagePathProblem: (path: unknown) => string | undefined;
  readonly parse5?: boolean | undefined;
}

/** Python `validate_upload`. */
export const validateUpload = (pages: unknown, options: UploadOptions): UploadResult => {
  const maxBytes = options.maxBytes ?? MAX_HTML_BYTES;
  const maxPages = options.maxPages ?? MAX_PAGES_PER_UPLOAD;
  const issues: Array<Issue> = [];
  const results: Array<PageResult> = [];
  if (!Array.isArray(pages) || pages.length === 0) {
    return failedUpload([plainIssue("empty", "Upload has no HTML pages.")]);
  }
  const multiPage = pages.length > 1;
  if (pages.length > maxPages) {
    return failedUpload([
      plainIssue("too-many-pages", `Upload has ${pages.length} pages; the limit is ${maxPages}.`),
    ]);
  }
  const seen = new Set<string>();
  const seenLower = new Set<string>();
  const dirPrefixesLower = new Set<string>();
  let runningBytes = 0;
  for (const entry of pages as ReadonlyArray<unknown>) {
    if (!Predicate.isObject(entry)) {
      issues.push(plainIssue("page-path", "Page entry must be an object."));
      continue;
    }
    const pagePath = entry["path"];
    const problem = options.pagePathProblem(pagePath);
    if (Predicate.isNotUndefined(problem) && problem !== "") {
      issues.push(plainIssue("page-path", problem));
      continue;
    }
    if (!Predicate.isString(pagePath)) continue;
    const lowered = pagePath.toLowerCase();
    if (seenLower.has(lowered)) {
      issues.push(plainIssue("page-path", `Page path "${pagePath}" appears twice.`));
      continue;
    }
    seen.add(pagePath);
    seenLower.add(lowered);
    const segments = lowered.split("/");
    for (let idx = 1; idx < segments.length; idx++) {
      dirPrefixesLower.add(segments.slice(0, idx).join("/"));
    }
    const rawHtml = entry["html"];
    if (Predicate.isString(rawHtml)) {
      const pageSize = !hasLoneSurrogate(rawHtml) ? Buffer.byteLength(rawHtml, "utf8") : 0;
      runningBytes += pageSize;
      if (runningBytes > maxBytes) {
        results.push({ path: pagePath, html: rawHtml, ...EMPTY_RESULT, bytes: pageSize });
        continue;
      }
    }
    const checked = validateHtmlDetailed(rawHtml, {
      maxBytes: undefined,
      parse5: options.parse5,
    });
    results.push({ path: pagePath, html: rawHtml, ...checked });
    for (const issue of checked.issues) {
      issues.push(multiPage ? { path: pagePath, ...issue } : issue);
    }
  }
  for (const page of results) {
    if (dirPrefixesLower.has(page.path.toLowerCase())) {
      issues.push(
        plainIssue(
          "page-path",
          `Page path "${page.path}" conflicts with a folder of the same name.`,
        ),
      );
    }
  }
  if (!seen.has("index.html")) {
    issues.push(plainIssue("missing-index", "Uploads need an index.html page."));
  }
  const totalBytes = results.reduce((sum, page) => sum + page.bytes, 0);
  if (totalBytes > maxBytes) {
    issues.push(
      plainIssue(
        "too-large",
        `HTML is ${totalBytes} bytes (${formatBytes(totalBytes)}); ` +
          `maximum is ${maxBytes} bytes (${formatBytes(maxBytes)}).`,
      ),
    );
  }
  const ok = !issues.some((issue) => issue.level === "error");
  const indexPage = results.find((page) => page.path === "index.html") ?? results[0];
  return {
    ok,
    errors: formatLevel(issues, "error"),
    warnings: formatLevel(issues, "warning"),
    issues,
    pages: results,
    totalBytes,
    hasScripts: results.some((page) => page.hasScripts),
    title: indexPage?.title ?? null,
    contentHash: ok
      ? uploadContentHash(
          results.map((page) => ({
            path: page.path,
            html: Predicate.isString(page.html) ? page.html : "",
          })),
        )
      : null,
  };
};

export { unescape as htmlUnescape };
