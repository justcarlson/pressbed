/**
 * A port of CPython 3.14 `html.parser.HTMLParser` with `convert_charrefs=True`, and of
 * `html.unescape`.
 *
 * The bundler stamps a page at the exact offsets that the Python parser reports, so
 * this tokenizer follows the CPython source rule for rule: the same tolerant regexes,
 * the same RCDATA and CDATA modes, the same recovery at the end of input, and the same
 * `getpos` line and column bookkeeping. Because the input is always one complete string,
 * the port feeds it in one piece and then closes the parser, as Python callers do.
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
export const HTML5_ENTITIES: ReadonlyMap<string, string> = new Map(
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

const CDATA_CONTENT_ELEMENTS: ReadonlyArray<string> = [
  "script",
  "style",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
];
const RCDATA_CONTENT_ELEMENTS: ReadonlyArray<string> = ["textarea", "title"];

const matchAt = (re: RegExp, text: string, at: number): RegExpExecArray | null => {
  re.lastIndex = at;
  return re.exec(text);
};

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The position that `getpos` reports: a 1-based line and a 0-based column. */
export type Pos = readonly [line: number, column: number];

export type Attrs = ReadonlyArray<readonly [name: string, value: string | undefined]>;

/**
 * The tokenizer. Subclasses override the `handle*` methods. Call `parse` once with a
 * whole document; `getpos` and `getStartTagText` then work inside the handlers.
 */
export class HtmlParser {
  lineno = 1;
  offset = 0;
  private rawdata = "";
  private cdataElem: string | undefined = undefined;
  private interesting: RegExp | undefined = undefined;
  private escapable = true;
  private starttagText: string | undefined = undefined;

  getpos(): Pos {
    return [this.lineno, this.offset];
  }

  getStartTagText(): string | undefined {
    return this.starttagText;
  }

  /** Feed one string, then close: the Python `feed(data)` and `close()` sequence. */
  parse(data: string): void {
    this.rawdata = data;
    this.goahead(false);
    this.goahead(true);
  }

  /** Feed one string and do not close: Python `feed(data)` alone. Text at the very end may stay unread. */
  feed(data: string): void {
    this.rawdata += data;
    this.goahead(false);
  }

  protected setCdataMode(elem: string, escapable: boolean): void {
    this.cdataElem = elem.toLowerCase();
    this.escapable = escapable;
    this.interesting =
      this.cdataElem === "plaintext"
        ? undefined
        : new RegExp(`</${escapeRegExp(this.cdataElem)}(?=[\\t\\n\\r\\f />])`, "gi");
  }

  protected clearCdataMode(): void {
    this.interesting = undefined;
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
  protected unknownDecl(_data: string): void {}

  private updatepos(i: number, j: number): number {
    if (i >= j) return j;
    const span = this.rawdata.slice(i, j);
    const last = span.lastIndexOf("\n");
    if (last >= 0) {
      this.lineno += span.split("\n").length - 1;
      this.offset = span.length - (last + 1);
    } else {
      this.offset += j - i;
    }
    return j;
  }

  private text(slice: string): string {
    return this.escapable ? unescape(slice) : slice;
  }

  private goahead(end: boolean): void {
    const rawdata = this.rawdata;
    let i = 0;
    const n = rawdata.length;
    while (i < n) {
      let j: number;
      if (Predicate.isUndefined(this.cdataElem)) {
        j = rawdata.indexOf("<", i);
        if (j < 0) {
          // Python stops here when a character reference may be cut at the end.
          // The tail then goes out as data after the loop.
          const amppos = rawdata.lastIndexOf("&");
          if (amppos >= Math.max(i, n - 34)) {
            AMP_END.lastIndex = amppos;
            if (AMP_END.exec(rawdata) === null) break;
          }
          j = n;
        }
      } else {
        const found = Predicate.isUndefined(this.interesting)
          ? null
          : matchAt(this.interesting, rawdata, i);
        if (found === null) break;
        j = found.index;
      }
      if (i < j) this.handleData(this.text(rawdata.slice(i, j)));
      i = this.updatepos(i, j);
      if (i === n) break;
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
          if (!end) break;
          if (matchAt(STARTTAG_OPEN, rawdata, i) !== null) {
            // An unfinished start tag is dropped.
          } else if (rawdata.startsWith("</", i)) {
            if (i + 2 === n) this.handleData("</");
            else if (matchAt(ENDTAG_OPEN, rawdata, i) !== null) {
              // An unfinished end tag is dropped.
            } else this.handleComment(rawdata.slice(i + 2));
          } else if (rawdata.startsWith("<!--", i)) {
            let stop = n;
            for (const suffix of ["--!", "--", "-"]) {
              if (rawdata.slice(i + 4).endsWith(suffix)) {
                stop -= suffix.length;
                break;
              }
            }
            this.handleComment(rawdata.slice(i + 4, stop));
          } else if (rawdata.startsWith("<![CDATA[", i)) {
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
      }
    }
    if (end && i < n) {
      this.handleData(this.text(rawdata.slice(i, n)));
      i = this.updatepos(i, n);
    }
    this.rawdata = rawdata.slice(i);
  }

  private parseHtmlDeclaration(i: number): number {
    const rawdata = this.rawdata;
    if (rawdata.startsWith("<!--", i)) return this.parseComment(i);
    if (rawdata.startsWith("<![CDATA[", i)) {
      const j = rawdata.indexOf("]]>", i + 9);
      if (j < 0) return -1;
      this.unknownDecl(rawdata.slice(i + 3, j));
      return j + 3;
    }
    if (rawdata.slice(i, i + 9).toLowerCase() === "<!doctype") {
      const gt = rawdata.indexOf(">", i + 9);
      if (gt === -1) return -1;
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
      match = matchAt(COMMENT_CLOSE, rawdata, i + 4);
      if (match === null) return -1;
    }
    this.handleComment(rawdata.slice(i + 4, match.index));
    return match.index + match[0].length;
  }

  private parseBogusComment(i: number): number {
    const rawdata = this.rawdata;
    const pos = rawdata.indexOf(">", i + 2);
    if (pos === -1) return -1;
    this.handleComment(rawdata.slice(i + 2, pos));
    return pos + 1;
  }

  private parsePi(i: number): number {
    const rawdata = this.rawdata;
    const pos = rawdata.indexOf(">", i + 2);
    if (pos < 0) return -1;
    this.handlePi(rawdata.slice(i + 2, pos));
    return pos + 1;
  }

  private parseStartTag(i: number): number {
    this.starttagText = undefined;
    const endpos = this.checkForWholeStartTag(i);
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
    } else {
      this.handleStartTag(tag, attrs);
      if (CDATA_CONTENT_ELEMENTS.includes(tag) || tag === "plaintext")
        this.setCdataMode(tag, false);
      else if (RCDATA_CONTENT_ELEMENTS.includes(tag)) this.setCdataMode(tag, true);
    }
    return endpos;
  }

  private checkForWholeStartTag(i: number): number {
    const rawdata = this.rawdata;
    const match = matchAt(LOCATE_TAG_END, rawdata, i + 1);
    const j = Predicate.isNotNull(match) ? match.index + match[0].length : i + 1;
    return rawdata.charAt(j - 1) === ">" ? j : -1;
  }

  private parseEndTag(i: number): number {
    const rawdata = this.rawdata;
    if (rawdata.indexOf(">", i + 2) < 0) return -1;
    if (matchAt(ENDTAG_OPEN, rawdata, i) === null) {
      // "</>" is ignored. Anything else is a bogus comment.
      if (rawdata.charAt(i + 2) === ">") return i + 3;
      return this.parseBogusComment(i);
    }
    const located = matchAt(LOCATE_TAG_END, rawdata, i + 2);
    const j = Predicate.isNotNull(located) ? located.index + located[0].length : i + 2;
    if (rawdata.charAt(j - 1) !== ">") return -1;
    const named = matchAt(TAGFIND, rawdata, i + 2);
    this.handleEndTag((named?.[1] ?? "").toLowerCase());
    this.clearCdataMode();
    return j;
  }
}
