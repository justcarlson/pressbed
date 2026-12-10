/**
 * A port of CPython 3.14 `html.parser.HTMLParser` and of `html.unescape`, with every switch
 * that the Pigment bundler, the Pressbed validator and the byte-slice rewriters use:
 * `convert_charrefs` on or off, `scripting`, `_set_support_cdata` and an overridable
 * `set_cdata_mode`.
 *
 * This file follows the CPython source rule for rule: the same tolerant regexes, the same
 * RCDATA and CDATA modes, the same recovery at the end of input, the same `getpos` bookkeeping.
 *
 * Two position systems exist on purpose. `lineno` and `offset` count Python code points, so a
 * reported column matches the Python service. `tokenStart` is a UTF-16 index into the whole
 * document, so a caller can slice the stored string without a line table.
 */
import { join } from "node:path";
import { Predicate, Schema } from "effect";
import { readText } from "./assets.ts";
import { pyStrip } from "./py.ts";

// Character references.

const decodeEntities = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

/** The HTML5 named character references: `html.entities.html5`. Keys may end in `;`. */
const HTML5_ENTITIES: ReadonlyMap<string, string> = new Map(
  Object.entries(decodeEntities(readText(join(import.meta.dirname, "html5-entities.json")))),
);

const INVALID_CHARREFS: ReadonlyMap<number, string> = new Map([
  [0x00, "�"],
  [0x0d, "\r"],
  [0x80, "€"],
  [0x81, "\x81"],
  [0x82, "‚"],
  [0x83, "ƒ"],
  [0x84, "„"],
  [0x85, "…"],
  [0x86, "†"],
  [0x87, "‡"],
  [0x88, "ˆ"],
  [0x89, "‰"],
  [0x8a, "Š"],
  [0x8b, "‹"],
  [0x8c, "Œ"],
  [0x8d, "\x8d"],
  [0x8e, "Ž"],
  [0x8f, "\x8f"],
  [0x90, "\x90"],
  [0x91, "‘"],
  [0x92, "’"],
  [0x93, "“"],
  [0x94, "”"],
  [0x95, "•"],
  [0x96, "–"],
  [0x97, "—"],
  [0x98, "˜"],
  [0x99, "™"],
  [0x9a, "š"],
  [0x9b, "›"],
  [0x9c, "œ"],
  [0x9d, "\x9d"],
  [0x9e, "ž"],
  [0x9f, "Ÿ"],
]);

const isInvalidCodepoint = (n: number): boolean =>
  (n >= 0x1 && n <= 0x8) ||
  n === 0xb ||
  (n >= 0xe && n <= 0x1f) ||
  (n >= 0x7f && n <= 0x9f) ||
  (n >= 0xfdd0 && n <= 0xfdef) ||
  ((n & 0xfffe) === 0xfffe && n <= 0x10ffff);

const replaceCharref = (body: string): string => {
  if (body.startsWith("#")) {
    const hex = body.charAt(1) === "x" || body.charAt(1) === "X";
    const digits = body.slice(hex ? 2 : 1).replace(/;+$/, "");
    const num = Number.parseInt(digits, hex ? 16 : 10);
    const special = INVALID_CHARREFS.get(num);
    if (Predicate.isNotUndefined(special)) return special;
    if ((num >= 0xd800 && num <= 0xdfff) || num > 0x10ffff) return "�";
    if (isInvalidCodepoint(num)) return "";
    return String.fromCodePoint(num);
  }
  const exact = HTML5_ENTITIES.get(body);
  if (Predicate.isNotUndefined(exact)) return exact;
  // The standard asks for the longest matching name.
  const chars = Array.from(body);
  for (let x = chars.length - 1; x > 1; x--) {
    const prefix = HTML5_ENTITIES.get(chars.slice(0, x).join(""));
    if (Predicate.isNotUndefined(prefix)) return prefix + chars.slice(x).join("");
  }
  return `&${body}`;
};

const CHARREF = /&(#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[^\t\n\f <&#;]{1,32};?)/gu;

/** Python `html.unescape`. */
export const unescape = (text: string): string =>
  text.includes("&") ? text.replace(CHARREF, (_all, body: string) => replaceCharref(body)) : text;

const ATTR_CHARREF = /&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*)[;=]?/g;

const unescapeAttrValue = (value: string): string =>
  value.replace(ATTR_CHARREF, (ref: string) => {
    if (ref.startsWith("&#")) return unescape(ref);
    // A named reference unescapes only on an exact match that no equals sign follows.
    if (!ref.endsWith("=") && HTML5_ENTITIES.has(ref.slice(1))) return unescape(ref);
    return ref;
  });

// Tokenizer regexes. Each sticky one replaces Python `match(text, pos)`, each global one `search`.

const INTERESTING_NORMAL = /[&<]/g;
const INCOMPLETE = /&[a-zA-Z#]/y;
const ENTITYREF = /&([a-zA-Z][-.a-zA-Z0-9]*)[^a-zA-Z0-9]/y;
const CHARREF_START = /&#(?:[0-9]+|[xX][0-9a-fA-F]+)[^0-9a-fA-F]/y;
const INCOMPLETE_CHARREF = /&#(?:[0-9]|[xX][0-9a-fA-F])/y;
const STARTTAG_OPEN = /<[a-zA-Z]/y;
const ENDTAG_OPEN = /<\/[a-zA-Z]/y;
const COMMENT_CLOSE = /--!?>/g;
const COMMENT_ABRUPT_CLOSE = /-?>/y;
const TAGFIND = /([a-zA-Z][^\t\n\r\f />]*)(?:[\t\n\r\f ]|\/(?!>))*/y;
const ATTRFIND =
  /((?<=['"\t\n\r\f /])[^\t\n\r\f />][^\t\n\r\f /=>]*)([\t\n\r\f ]*=[\t\n\r\f ]*('[^']*'|"[^"]*"|(?!['"])[^>\t\n\r\f ]*))?(?:[\t\n\r\f ]|\/(?!>))*/y;
const LOCATE_TAG_END =
  /[a-zA-Z][^\t\n\r\f />]*[\t\n\r\f /]*(?:(?<=['"\t\n\r\f /])[^\t\n\r\f />][^\t\n\r\f /=>]*(?:[\t\n\r\f ]*=[\t\n\r\f ]*(?:'[^']*'|"[^"]*"|(?!['"])[^>\t\n\r\f ]*))?[\t\n\r\f /]*)*>?/y;
const AMP_END = /[\t\n\r\f ;]/g;
const SURROGATE = /[\ud800-\udbff]/;

export const CDATA_CONTENT_ELEMENTS: ReadonlyArray<string> = [
  "script",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
];
export const RCDATA_CONTENT_ELEMENTS: ReadonlyArray<string> = ["textarea", "title"];
/** Elements that never have content or an end tag. */
export const VOID_ELEMENTS: ReadonlySet<string> = new Set([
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
]);

const matchAt = (re: RegExp, text: string, at: number): RegExpExecArray | null => {
  re.lastIndex = at;
  return re.exec(text);
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The number of Python code points in a string. */
const codePointLength = (text: string): number =>
  SURROGATE.test(text) ? Array.from(text).length : text.length;

/** The position that `getpos` reports: a 1-based line and a 0-based column. */
export type Pos = readonly [line: number, column: number];

export type Attrs = ReadonlyArray<readonly [name: string, value: string | undefined]>;

export interface HtmlParserOptions {
  readonly convertCharrefs?: boolean;
  readonly scripting?: boolean;
}

/**
 * The tokenizer. Subclasses override the `handle*` methods. Call `parse` once with a
 * whole document; `getpos`, `tokenStart` and `getStartTagText` then work inside the handlers.
 */
export class HtmlParser {
  readonly convertCharrefs: boolean;
  readonly scripting: boolean;
  /** 1-based line of the current token. */
  lineno = 1;
  /** 0-based column of the current token, in code points. */
  offset = 0;
  /** UTF-16 index of the current token in the whole document. */
  tokenStart = 0;
  private rawdata = "";
  private consumed = 0;
  protected cdataElem: string | undefined = undefined;
  private interesting: RegExp | undefined = INTERESTING_NORMAL;
  private escapable = true;
  protected supportCdata = true;
  private starttagText: string | undefined = undefined;
  /** Set by a handler to stop the scan after the current token (a clean abort, no exception). */
  protected halted = false;

  constructor(options: HtmlParserOptions = {}) {
    this.convertCharrefs = options.convertCharrefs ?? true;
    this.scripting = options.scripting ?? false;
  }

  getpos(): Pos {
    return [this.lineno, this.offset];
  }

  getStartTagText(): string | undefined {
    return this.starttagText;
  }

  /** Feed one string and do not close: Python `feed(data)` alone. Text at the very end may stay unread. */
  feed(data: string): void {
    this.rawdata += data;
    this.goahead(false);
  }

  close(): void {
    this.goahead(true);
  }

  /** Feed one string, then close: the Python `feed(data)` and `close()` sequence. */
  parse(data: string): void {
    this.feed(data);
    this.close();
  }

  protected setSupportCdata(flag: boolean): void {
    this.supportCdata = flag;
  }

  protected setCdataMode(elem: string, escapable: boolean): void {
    this.cdataElem = elem.toLowerCase();
    this.escapable = escapable;
    const close = `</${escapeRegExp(this.cdataElem)}(?=[\\t\\n\\r\\f />])`;
    if (this.cdataElem === "plaintext") this.interesting = undefined;
    else if (escapable && !this.convertCharrefs) this.interesting = new RegExp(`&|${close}`, "gi");
    else this.interesting = new RegExp(close, "gi");
  }

  protected clearCdataMode(): void {
    this.interesting = INTERESTING_NORMAL;
    this.cdataElem = undefined;
    this.escapable = true;
  }

  // Handlers. The defaults ignore the event.
  protected handleStartTag(_tag: string, _attrs: Attrs): void {}
  protected handleStartEndTag(tag: string, attrs: Attrs): void {
    this.handleStartTag(tag, attrs);
    this.handleEndTag(tag);
  }
  protected handleEndTag(_tag: string): void {}
  protected handleData(_data: string): void {}
  protected handleComment(_data: string): void {}
  protected handleDecl(_decl: string): void {}
  protected handlePi(_data: string): void {}
  protected handleCharref(_name: string): void {}
  protected handleEntityref(_name: string): void {}
  protected unknownDecl(_data: string): void {}

  private updatepos(i: number, j: number): number {
    if (i >= j) return j;
    const span = this.rawdata.slice(i, j);
    const last = span.lastIndexOf("\n");
    if (last >= 0) {
      this.lineno += span.split("\n").length - 1;
      this.offset = codePointLength(span.slice(last + 1));
    } else {
      this.offset += codePointLength(span);
    }
    return j;
  }

  private text(slice: string): string {
    return this.convertCharrefs && this.escapable ? unescape(slice) : slice;
  }

  /** A character or entity reference at `i` when `convert_charrefs` is off. -1 stops the scan. */
  private parseRef(i: number, end: boolean): number {
    const rawdata = this.rawdata;
    const n = rawdata.length;
    const numeric = rawdata.startsWith("&#", i);
    const match = matchAt(numeric ? CHARREF_START : ENTITYREF, rawdata, i);
    if (match !== null) {
      if (numeric) this.handleCharref(match[0].slice(2, -1));
      else this.handleEntityref(match[1] ?? "");
      const k = i + match[0].length;
      return rawdata.startsWith(";", k - 1) ? k : k - 1;
    }
    if (matchAt(numeric ? INCOMPLETE_CHARREF : INCOMPLETE, rawdata, i) !== null) {
      if (!end) return -1;
      if (numeric) this.handleCharref(rawdata.slice(i + 2));
      else this.handleEntityref(rawdata.slice(i + 1));
      return n;
    }
    const skip = numeric ? 2 : 1;
    if (i + (numeric ? 3 : 1) >= n) return -1;
    this.handleData(rawdata.slice(i, i + skip));
    return i + skip;
  }

  /** Markup at `i` that runs to the end of input without closing, at `close()` time. */
  private flushUnclosed(i: number): void {
    const rawdata = this.rawdata;
    if (matchAt(STARTTAG_OPEN, rawdata, i) !== null) {
      // An unfinished start tag is dropped.
    } else if (rawdata.startsWith("</", i)) {
      // An unfinished end tag is dropped. Any other "</" text is a bogus comment.
      if (i + 2 === rawdata.length) this.handleData("</");
      else if (matchAt(ENDTAG_OPEN, rawdata, i) === null) this.handleComment(rawdata.slice(i + 2));
    } else if (rawdata.startsWith("<!--", i)) {
      const body = rawdata.slice(i + 4);
      const suffix = ["--!", "--", "-"].find((s) => body.endsWith(s)) ?? "";
      this.handleComment(body.slice(0, body.length - suffix.length));
    } else if (rawdata.startsWith("<![CDATA[", i) && this.supportCdata) {
      this.unknownDecl(rawdata.slice(i + 3));
    } else if (rawdata.slice(i, i + 9).toLowerCase() === "<!doctype") {
      this.handleDecl(rawdata.slice(i + 2));
    } else if (rawdata.startsWith("<!", i)) {
      this.handleComment(rawdata.slice(i + 2));
    } else {
      this.handlePi(rawdata.slice(i + 2));
    }
  }

  /** The end of the markup at `i`, or -1 when it is not complete yet. */
  private parseMarkup(i: number, end: boolean): number {
    const rawdata = this.rawdata;
    if (matchAt(STARTTAG_OPEN, rawdata, i) !== null) return this.parseStartTag(i);
    if (rawdata.startsWith("</", i)) return this.parseEndTag(i);
    if (rawdata.startsWith("<!--", i)) return this.parseComment(i);
    if (rawdata.startsWith("<?", i)) return this.parseToGt(i, (text) => this.handlePi(text));
    if (rawdata.startsWith("<!", i)) return this.parseHtmlDeclaration(i);
    if (i + 1 >= rawdata.length && !end) return -1;
    this.handleData("<");
    return i + 1;
  }

  /** The end of the text run that starts at `i`, or -1 to wait for more input. */
  private nextToken(i: number): number {
    const rawdata = this.rawdata;
    const n = rawdata.length;
    if (this.convertCharrefs && Predicate.isUndefined(this.cdataElem)) {
      const j = rawdata.indexOf("<", i);
      if (j >= 0) return j;
      // Python stops here when a character reference may be cut at the end.
      const amppos = rawdata.lastIndexOf("&");
      return amppos >= Math.max(i, n - 34) && matchAt(AMP_END, rawdata, amppos) === null ? -1 : n;
    }
    const found = Predicate.isUndefined(this.interesting)
      ? null
      : matchAt(this.interesting, rawdata, i);
    if (found !== null) return found.index;
    return Predicate.isNotUndefined(this.cdataElem) ? -1 : n;
  }

  private goahead(end: boolean): void {
    const rawdata = this.rawdata;
    let i = 0;
    const n = rawdata.length;
    while (i < n && !this.halted) {
      const j = this.nextToken(i);
      if (j < 0) break;
      if (i < j) {
        this.tokenStart = this.consumed + i;
        this.handleData(this.text(rawdata.slice(i, j)));
      }
      i = this.updatepos(i, j);
      if (i === n) break;
      this.tokenStart = this.consumed + i;
      if (rawdata.startsWith("<", i)) {
        let k = this.parseMarkup(i, end);
        if (k < 0 && !end) break;
        if (k < 0) {
          this.flushUnclosed(i);
          k = n;
        }
        i = this.updatepos(i, k);
      } else {
        const k = this.parseRef(i, end);
        if (k < 0) break;
        i = this.updatepos(i, k);
      }
    }
    if (end && i < n && !this.halted) {
      this.tokenStart = this.consumed + i;
      this.handleData(this.text(rawdata.slice(i, n)));
      i = this.updatepos(i, n);
    }
    this.rawdata = rawdata.slice(i);
    this.consumed += i;
  }

  /** `<!` markup other than a comment. `parseMarkup` has already taken `<!--`. */
  private parseHtmlDeclaration(i: number): number {
    const rawdata = this.rawdata;
    if (rawdata.startsWith("<![CDATA[", i) && this.supportCdata) {
      const j = rawdata.indexOf("]]>", i + 9);
      if (j < 0) return -1;
      this.unknownDecl(rawdata.slice(i + 3, j));
      return j + 3;
    }
    if (rawdata.slice(i, i + 9).toLowerCase() === "<!doctype")
      return this.parseToGt(i, (decl) => this.handleDecl(decl));
    return this.parseBogusComment(i);
  }

  private parseComment(i: number): number {
    const rawdata = this.rawdata;
    // An empty comment closes at the first ">" or "->", before any later "-->".
    const match =
      matchAt(COMMENT_ABRUPT_CLOSE, rawdata, i + 4) ?? matchAt(COMMENT_CLOSE, rawdata, i + 4);
    if (match === null) return -1;
    this.handleComment(rawdata.slice(i + 4, match.index));
    return match.index + match[0].length;
  }

  /** Markup from `i` to the first ">": the two-character opener is left out of the text. */
  private parseToGt(i: number, handle: (text: string) => void): number {
    const pos = this.rawdata.indexOf(">", i + 2);
    if (pos < 0) return -1;
    handle(this.rawdata.slice(i + 2, pos));
    return pos + 1;
  }

  private parseBogusComment(i: number): number {
    return this.parseToGt(i, (text) => this.handleComment(text));
  }

  private parseStartTag(i: number): number {
    this.starttagText = undefined;
    const endpos = this.tagEnd(i + 1);
    if (endpos < 0) return endpos;
    const rawdata = this.rawdata;
    this.starttagText = rawdata.slice(i, endpos);

    const attrs: Array<readonly [string, string | undefined]> = [];
    const tagMatch = matchAt(TAGFIND, rawdata, i + 1);
    let k = Predicate.isNotNull(tagMatch) ? tagMatch.index + tagMatch[0].length : i + 1;
    const tag = (tagMatch?.[1] ?? "").toLowerCase();
    while (k < endpos) {
      const m = matchAt(ATTRFIND, rawdata, k);
      if (m === null) break;
      const name = m[1] ?? "";
      const rest = m[2];
      let value: string | undefined = m[3];
      if (Predicate.isUndefined(rest) || rest === "") {
        value = undefined;
      } else if (Predicate.isNotUndefined(value) && value.length > 0) {
        const first = value.charAt(0);
        if ((first === "'" || first === '"') && value.charAt(value.length - 1) === first)
          value = value.slice(1, -1);
      }
      if (Predicate.isNotUndefined(value) && value.length > 0) value = unescapeAttrValue(value);
      attrs.push([name.toLowerCase(), value]);
      k = m.index + m[0].length;
    }

    const tail = pyStrip(rawdata.slice(k, endpos));
    if (tail !== ">" && tail !== "/>") {
      this.handleData(rawdata.slice(i, endpos));
      return endpos;
    }
    if (tail.endsWith("/>")) {
      this.handleStartEndTag(tag, attrs);
      return endpos;
    }
    this.handleStartTag(tag, attrs);
    const rawtext = CDATA_CONTENT_ELEMENTS.includes(tag) || (this.scripting && tag === "noscript");
    if (rawtext || tag === "plaintext") this.setCdataMode(tag, false);
    else if (RCDATA_CONTENT_ELEMENTS.includes(tag)) this.setCdataMode(tag, true);
    return endpos;
  }

  /** The index after the ">" that closes the tag whose name starts at `from`, or -1. */
  private tagEnd(from: number): number {
    const match = matchAt(LOCATE_TAG_END, this.rawdata, from);
    const j = Predicate.isNotNull(match) ? match.index + match[0].length : from;
    return this.rawdata.charAt(j - 1) === ">" ? j : -1;
  }

  private parseEndTag(i: number): number {
    const rawdata = this.rawdata;
    if (rawdata.indexOf(">", i + 2) < 0) return -1;
    if (matchAt(ENDTAG_OPEN, rawdata, i) === null) {
      // "</>" is ignored. Anything else is a bogus comment.
      if (rawdata.charAt(i + 2) === ">") return i + 3;
      return this.parseBogusComment(i);
    }
    const j = this.tagEnd(i + 2);
    if (j < 0) return -1;
    const named = matchAt(TAGFIND, rawdata, i + 2);
    this.handleEndTag((named?.[1] ?? "").toLowerCase());
    this.clearCdataMode();
    return j;
  }
}
