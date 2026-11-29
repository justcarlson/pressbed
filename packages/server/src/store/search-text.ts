/**
 * Visible-text extraction for the FTS5 index: a port of `_SearchTextParser`, `extract_searchable_text`
 * and `extract_pages_text`. Script, style, noscript and template content is skipped.
 */
import { HtmlParser } from "@pressbed/ui/html-parser";
import type { Attrs } from "@pressbed/ui/html-parser";
import { collapseSpace, pySlice } from "./util.ts";

export const SEARCH_TEXT_LIMIT = 65536;
const SKIPPED = new Set(["script", "style", "noscript", "template"]);

class SearchTextParser extends HtmlParser {
  readonly parts: Array<string> = [];
  private size = 0;
  private depth = 0;

  private readonly limit: number;

  constructor(limit: number) {
    super();
    this.limit = limit;
  }

  protected override handleStartTag(tag: string, _attrs: Attrs): void {
    if (SKIPPED.has(tag)) {
      this.depth += 1;
    }
  }

  protected override handleEndTag(tag: string): void {
    if (SKIPPED.has(tag) && this.depth > 0) {
      this.depth -= 1;
    }
  }

  protected override handleData(data: string): void {
    if (this.depth > 0 || this.size >= this.limit) {
      return;
    }
    const piece = collapseSpace(data);
    if (piece !== "") {
      this.parts.push(piece);
      this.size += Array.from(piece).length + 1;
    }
  }
}

/** Visible text of one page, with collapsed spaces, cut to `limit` code points. */
export const extractSearchableText = (html: string, limit: number = SEARCH_TEXT_LIMIT): string => {
  const parser = new SearchTextParser(limit);
  parser.parse(html);
  return pySlice(parser.parts.join(" "), limit);
};

/** Visible text of each page in order, with one cap for all pages. */
export const extractPagesText = (
  pages: Iterable<string>,
  limit: number = SEARCH_TEXT_LIMIT,
): string => {
  const parts: Array<string> = [];
  let size = 0;
  for (const html of pages) {
    if (size >= limit) {
      break;
    }
    const text = extractSearchableText(html, limit - size);
    if (text !== "") {
      parts.push(text);
      size += Array.from(text).length + 1;
    }
  }
  return pySlice(parts.join(" "), limit);
};
