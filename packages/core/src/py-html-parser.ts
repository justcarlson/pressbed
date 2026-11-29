/**
 * A port of CPython 3.14 `html.parser.HTMLParser` with every switch that the Pressbed validator
 * and the byte-slice rewriters use: `convert_charrefs` on or off, `scripting`, `_set_support_cdata`
 * and an overridable `set_cdata_mode`.
 *
 * `@pressbed/ui/html-parser` ports the `convert_charrefs=True` path only and keeps its state
 * private, so the validator cannot extend it. This file follows the CPython source rule for rule:
 * the same tolerant regexes, the same recovery at the end of input, the same `getpos` bookkeeping.
 *
 * Two position systems exist on purpose. `lineno` and `offset` count Python code points, so a
 * reported column matches the Python service. `tokenStart` is a UTF-16 index into the whole
 * document, so a rewriter can slice the stored string without a line table.
 */
import { HTML5_ENTITIES, unescape } from "@pressbed/ui/html-parser";
import { pyStrip } from "@pressbed/ui/py";
import { Predicate } from "effect";

const INTERESTING_NORMAL = /[&<]/g;
const INCOMPLETE = /&[a-zA-Z#]/y;
const ENTITYREF = /&([a-zA-Z][-.a-zA-Z0-9]*)[^a-zA-Z0-9]/y;
const CHARREF = /&#(?:[0-9]+|[xX][0-9a-fA-F]+)[^0-9a-fA-F]/y;
const INCOMPLETE_CHARREF = /&#(?:[0-9]|[xX][0-9a-fA-F])/y;
const ATTR_CHARREF = /&(#[0-9]+|#[xX][0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*)[;=]?/g;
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

const matchAt = (re: RegExp, text: string, at: number): RegExpExecArray | null => {
  re.lastIndex = at;
  return re.exec(text);
};

const searchFrom = (re: RegExp, text: string, at: number): RegExpExecArray | null => {
  re.lastIndex = at;
  return re.exec(text);
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The number of Python code points in a string. */
export const codePointLength = (text: string): number => {
  if (!SURROGATE.test(text)) {
    return text.length;
  }
  let count = 0;
  for (const _ of text) {
    count += 1;
  }
  return count;
};

const unescapeAttrValue = (value: string): string =>
  value.replace(ATTR_CHARREF, (ref: string) => {
    if (ref.startsWith("&#")) {
      return unescape(ref);
    }
    // A named reference unescapes only on an exact match that no equals sign follows.
    if (!ref.endsWith("=") && HTML5_ENTITIES.has(ref.slice(1))) {
      return unescape(ref);
    }
    return ref;
  });

export type Attrs = ReadonlyArray<readonly [name: string, value: string | undefined]>;
export type Pos = readonly [line: number, column: number];

export interface PyHtmlParserOptions {
  readonly convertCharrefs?: boolean;
  readonly scripting?: boolean;
}

export class PyHtmlParser {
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

  constructor(options: PyHtmlParserOptions = {}) {
    this.convertCharrefs = options.convertCharrefs ?? true;
    this.scripting = options.scripting ?? false;
  }

  getpos(): Pos {
    return [this.lineno, this.offset];
  }

  getStartTagText(): string | undefined {
    return this.starttagText;
  }

  feed(data: string): void {
    this.rawdata += data;
    this.goahead(false);
  }

  close(): void {
    this.goahead(true);
  }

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
    if (this.cdataElem === "plaintext") {
      this.interesting = undefined;
    } else if (escapable && !this.convertCharrefs) {
      this.interesting = new RegExp(
        `&|</${escapeRegExp(this.cdataElem)}(?=[\\t\\n\\r\\f />])`,
        "gi",
      );
    } else {
      this.interesting = new RegExp(`</${escapeRegExp(this.cdataElem)}(?=[\\t\\n\\r\\f />])`, "gi");
    }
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
    if (i >= j) {
      return j;
    }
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

  private data(slice: string): string {
    return this.convertCharrefs && this.escapable ? unescape(slice) : slice;
  }

  private goahead(end: boolean): void {
    const rawdata = this.rawdata;
    let i = 0;
    const n = rawdata.length;
    while (i < n && !this.halted) {
      let j: number;
      if (this.convertCharrefs && Predicate.isUndefined(this.cdataElem)) {
        j = rawdata.indexOf("<", i);
        if (j < 0) {
          // Python stops here when a character reference may be cut at the end.
          const amppos = rawdata.lastIndexOf("&");
          if (amppos >= Math.max(i, n - 34) && searchFrom(AMP_END, rawdata, amppos) === null) {
            break;
          }
          j = n;
        }
      } else {
        const found = Predicate.isUndefined(this.interesting)
          ? null
          : searchFrom(this.interesting, rawdata, i);
        if (found !== null) {
          j = found.index;
        } else {
          if (Predicate.isNotUndefined(this.cdataElem)) {
            break;
          }
          j = n;
        }
      }
      if (i < j) {
        this.tokenStart = this.consumed + i;
        this.handleData(this.data(rawdata.slice(i, j)));
      }
      i = this.updatepos(i, j);
      if (i === n) {
        break;
      }
      this.tokenStart = this.consumed + i;
      if (rawdata.startsWith("<", i)) {
        let k: number;
        if (matchAt(STARTTAG_OPEN, rawdata, i) !== null) {
          k = this.parseStartTag(i);
        } else if (rawdata.startsWith("</", i)) {
          k = this.parseEndTag(i);
        } else if (rawdata.startsWith("<!--", i)) {
          k = this.parseComment(i);
        } else if (rawdata.startsWith("<?", i)) {
          k = this.parsePi(i);
        } else if (rawdata.startsWith("<!", i)) {
          k = this.parseHtmlDeclaration(i);
        } else if (i + 1 < n || end) {
          this.handleData("<");
          k = i + 1;
        } else {
          break;
        }
        if (k < 0) {
          if (!end) {
            break;
          }
          if (matchAt(STARTTAG_OPEN, rawdata, i) !== null) {
            // An unfinished start tag is dropped.
          } else if (rawdata.startsWith("</", i)) {
            if (i + 2 === n) {
              this.handleData("</");
            } else if (matchAt(ENDTAG_OPEN, rawdata, i) !== null) {
              // An unfinished end tag is dropped.
            } else {
              this.handleComment(rawdata.slice(i + 2));
            }
          } else if (rawdata.startsWith("<!--", i)) {
            let stop = n;
            for (const suffix of ["--!", "--", "-"]) {
              if (rawdata.slice(i + 4).endsWith(suffix)) {
                stop -= suffix.length;
                break;
              }
            }
            this.handleComment(rawdata.slice(i + 4, stop));
          } else if (rawdata.startsWith("<![CDATA[", i) && this.supportCdata) {
            this.unknownDecl(rawdata.slice(i + 3));
          } else if (rawdata.slice(i, i + 9).toLowerCase() === "<!doctype") {
            this.handleDecl(rawdata.slice(i + 2));
          } else if (rawdata.startsWith("<!", i)) {
            this.handleComment(rawdata.slice(i + 2));
          } else {
            this.handlePi(rawdata.slice(i + 2));
          }
          k = n;
        }
        i = this.updatepos(i, k);
      } else if (rawdata.startsWith("&#", i)) {
        const match = matchAt(CHARREF, rawdata, i);
        if (match !== null) {
          const name = match[0].slice(2, -1);
          this.handleCharref(name);
          let k = i + match[0].length;
          if (!rawdata.startsWith(";", k - 1)) {
            k -= 1;
          }
          i = this.updatepos(i, k);
          continue;
        }
        if (matchAt(INCOMPLETE_CHARREF, rawdata, i) !== null) {
          if (end) {
            this.handleCharref(rawdata.slice(i + 2));
            i = this.updatepos(i, n);
          }
          break;
        } else if (i + 3 < n) {
          this.handleData("&#");
          i = this.updatepos(i, i + 2);
        } else {
          break;
        }
      } else if (rawdata.startsWith("&", i)) {
        const match = matchAt(ENTITYREF, rawdata, i);
        if (match !== null) {
          this.handleEntityref(match[1] ?? "");
          let k = i + match[0].length;
          if (!rawdata.startsWith(";", k - 1)) {
            k -= 1;
          }
          i = this.updatepos(i, k);
          continue;
        }
        if (matchAt(INCOMPLETE, rawdata, i) !== null) {
          if (end) {
            this.handleEntityref(rawdata.slice(i + 1));
            i = this.updatepos(i, n);
          }
          break;
        } else if (i + 1 < n) {
          this.handleData("&");
          i = this.updatepos(i, i + 1);
        } else {
          break;
        }
      } else {
        break;
      }
    }
    if (end && i < n && !this.halted) {
      this.tokenStart = this.consumed + i;
      this.handleData(this.data(rawdata.slice(i, n)));
      i = this.updatepos(i, n);
    }
    this.rawdata = rawdata.slice(i);
    this.consumed += i;
  }

  private parseHtmlDeclaration(i: number): number {
    const rawdata = this.rawdata;
    if (rawdata.startsWith("<!--", i)) {
      return this.parseComment(i);
    }
    if (rawdata.startsWith("<![CDATA[", i) && this.supportCdata) {
      const j = rawdata.indexOf("]]>", i + 9);
      if (j < 0) {
        return -1;
      }
      this.unknownDecl(rawdata.slice(i + 3, j));
      return j + 3;
    }
    if (rawdata.slice(i, i + 9).toLowerCase() === "<!doctype") {
      const gt = rawdata.indexOf(">", i + 9);
      if (gt === -1) {
        return -1;
      }
      this.handleDecl(rawdata.slice(i + 2, gt));
      return gt + 1;
    }
    return this.parseBogusComment(i);
  }

  private parseComment(i: number): number {
    const rawdata = this.rawdata;
    // An empty comment closes at the first ">" or "->", before any later "-->".
    let match = matchAt(COMMENT_ABRUPT_CLOSE, rawdata, i + 4);
    if (match === null) {
      match = searchFrom(COMMENT_CLOSE, rawdata, i + 4);
      if (match === null) {
        return -1;
      }
    }
    this.handleComment(rawdata.slice(i + 4, match.index));
    return match.index + match[0].length;
  }

  private parseBogusComment(i: number): number {
    const rawdata = this.rawdata;
    const pos = rawdata.indexOf(">", i + 2);
    if (pos === -1) {
      return -1;
    }
    this.handleComment(rawdata.slice(i + 2, pos));
    return pos + 1;
  }

  private parsePi(i: number): number {
    const rawdata = this.rawdata;
    const pos = rawdata.indexOf(">", i + 2);
    if (pos < 0) {
      return -1;
    }
    this.handlePi(rawdata.slice(i + 2, pos));
    return pos + 1;
  }

  private parseStartTag(i: number): number {
    this.starttagText = undefined;
    const endpos = this.checkForWholeStartTag(i);
    if (endpos < 0) {
      return endpos;
    }
    const rawdata = this.rawdata;
    this.starttagText = rawdata.slice(i, endpos);

    const attrs: Array<readonly [string, string | undefined]> = [];
    const tagMatch = matchAt(TAGFIND, rawdata, i + 1);
    let k = tagMatch === null ? i + 1 : tagMatch.index + tagMatch[0].length;
    const tag = (tagMatch?.[1] ?? "").toLowerCase();
    while (k < endpos) {
      const m = matchAt(ATTRFIND, rawdata, k);
      if (m === null) {
        break;
      }
      const name = m[1] ?? "";
      const rest = m[2];
      let value: string | undefined = m[3];
      if (Predicate.isUndefined(rest) || rest === "") {
        value = undefined;
      } else if (Predicate.isNotUndefined(value) && value.length > 0) {
        const first = value.charAt(0);
        if ((first === "'" || first === '"') && value.charAt(value.length - 1) === first) {
          value = value.slice(1, -1);
        }
      }
      if (Predicate.isNotUndefined(value) && value.length > 0) {
        value = unescapeAttrValue(value);
      }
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
    } else {
      this.handleStartTag(tag, attrs);
      if (
        CDATA_CONTENT_ELEMENTS.includes(tag) ||
        (this.scripting && tag === "noscript") ||
        tag === "plaintext"
      ) {
        this.setCdataMode(tag, false);
      } else if (RCDATA_CONTENT_ELEMENTS.includes(tag)) {
        this.setCdataMode(tag, true);
      }
    }
    return endpos;
  }

  private checkForWholeStartTag(i: number): number {
    const rawdata = this.rawdata;
    const match = matchAt(LOCATE_TAG_END, rawdata, i + 1);
    const j = match === null ? i + 1 : match.index + match[0].length;
    return rawdata.charAt(j - 1) === ">" ? j : -1;
  }

  private parseEndTag(i: number): number {
    const rawdata = this.rawdata;
    if (rawdata.indexOf(">", i + 2) < 0) {
      return -1;
    }
    if (matchAt(ENDTAG_OPEN, rawdata, i) === null) {
      // "</>" is ignored. Anything else is a bogus comment.
      if (rawdata.charAt(i + 2) === ">") {
        return i + 3;
      }
      return this.parseBogusComment(i);
    }
    const located = matchAt(LOCATE_TAG_END, rawdata, i + 2);
    const j = located === null ? i + 2 : located.index + located[0].length;
    if (rawdata.charAt(j - 1) !== ">") {
      return -1;
    }
    const named = matchAt(TAGFIND, rawdata, i + 2);
    this.handleEndTag((named?.[1] ?? "").toLowerCase());
    this.clearCdataMode();
    return j;
  }
}
