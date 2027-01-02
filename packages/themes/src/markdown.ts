/**
 * Deterministic, escaped Markdown content rendering: a port of `tailplan_themes/markdown.py`.
 *
 * Every function is pure. Python indexes text by code point and JavaScript by UTF-16 unit.
 * The scanner only compares ASCII characters, so the two agree except where noted.
 */
import { Option, Predicate } from "effect";
import { HtmlParser } from "@pressbed/ui";
import { htmlEscape, isSpaceChar, PY_SPACE, pyStrip } from "@pressbed/ui/py";
import { pyRegex } from "@pressbed/ui/pyre";
import { hostnameOf, portOk, urlsplit } from "./pyurl.ts";

export const MAX_QUOTE_DEPTH = 16;
const MAX_LIST_DEPTH = 16;

const isControl = (char: string): boolean => {
  const code = char.charCodeAt(0);
  return code < 32 || code === 127;
};

const BREAKS = "\\n\\r\\u000b\\u000c\\u001c\\u001d\\u001e\\u0085\\u2028\\u2029";
const TRAILING_BREAK = new RegExp(`(?:\\r\\n|[${BREAKS}])$`, "u");

/** Python `str.splitlines(keepends=True)`. */
const splitLinesKeepEnds = (text: string): ReadonlyArray<string> => {
  const out: Array<string> = [];
  // Python also splits at these separators.
  const re = new RegExp(`\\r\\n|[${BREAKS}]`, "gu");
  let at = 0;
  for (const m of text.matchAll(re)) {
    const end = m.index + m[0].length;
    out.push(text.slice(at, end));
    at = end;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
};

/** Python `text.splitlines()`. */
export const splitLinesPlain = (text: string): ReadonlyArray<string> =>
  splitLinesKeepEnds(text).map((line) => line.replace(TRAILING_BREAK, ""));

/** Whether the destination is an absolute http or https URL with a host and a valid port. */
export const safeLinkDestination = (destination: string): boolean => {
  if (destination === "" || destination.includes("\\")) return false;
  for (const char of destination) {
    if (isSpaceChar(char) || isControl(char)) return false;
  }
  const parsed = urlsplit(destination);
  if (Predicate.isUndefined(parsed)) return false;
  const hostname = hostnameOf(parsed.netloc);
  if (!portOk(parsed.netloc)) return false;
  return (
    (parsed.scheme === "http" || parsed.scheme === "https") &&
    parsed.netloc !== "" &&
    Predicate.isNotUndefined(hostname)
  );
};

const anchor = (destination: string, label: string): string =>
  `<a href="${htmlEscape(destination)}" target="_blank" rel="noopener noreferrer">${label}</a>`;

type LinkSpan = readonly [
  end: number,
  labelStart: number,
  labelEnd: number,
  destinationStart: number,
  destinationEnd: number,
];

/** Index complete Markdown links with two passes over the text. */
const scanMarkdownLinks = (text: string): ReadonlyMap<number, LinkSpan> => {
  const closers = new Map<number, number>();
  const stack: Array<number> = [];
  for (let cursor = 0; cursor < text.length; cursor++) {
    const char = text.charAt(cursor);
    const escaped = cursor > 0 && text.charAt(cursor - 1) === "\\";
    if (char === "(" && !escaped) {
      stack.push(cursor);
    } else if (char === ")" && !escaped && stack.length > 0) {
      const open = stack.pop();
      if (Predicate.isNotUndefined(open)) closers.set(open, cursor);
    }
  }
  const links = new Map<number, LinkSpan>();
  let nextLabelEnd: number | undefined;
  for (let cursor = text.length - 1; cursor >= 0; cursor--) {
    const char = text.charAt(cursor);
    const escaped = cursor > 0 && text.charAt(cursor - 1) === "\\";
    if (char === "]" && !escaped) {
      nextLabelEnd = cursor;
    } else if (char === "[" && Predicate.isNotUndefined(nextLabelEnd)) {
      const destinationOpen = nextLabelEnd + 1;
      if (destinationOpen < text.length && text.charAt(destinationOpen) === "(") {
        const destinationEnd = closers.get(destinationOpen);
        if (Predicate.isNotUndefined(destinationEnd)) {
          links.set(cursor, [
            destinationEnd + 1,
            cursor + 1,
            nextLabelEnd,
            destinationOpen + 1,
            destinationEnd,
          ]);
        }
      }
    }
  }
  return links;
};

const ALNUM = /^[\p{L}\p{N}]$/u;

/** The code point that ends just before `start`. */
const previousCodePoint = (text: string, start: number): string => {
  const low = text.charCodeAt(start - 1);
  const high = start >= 2 ? text.charCodeAt(start - 2) : 0;
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff
    ? text.slice(start - 2, start)
    : text.charAt(start - 1);
};

interface BareUrl {
  readonly end: number;
  readonly destination: string;
  readonly suffix: string;
}

const bareUrlAt = (text: string, start: number): Option.Option<BareUrl> => {
  if (!(text.startsWith("http://", start) || text.startsWith("https://", start)))
    return Option.none();
  if (start > 0) {
    const before = previousCodePoint(text, start);
    if (ALNUM.test(before) || before === "_" || before === "@") return Option.none();
  }
  let end = start;
  while (
    end < text.length &&
    !isSpaceChar(text.charAt(end)) &&
    !text.startsWith("\\\n", end) &&
    !"<>\"'`".includes(text.charAt(end))
  )
    end++;
  const candidate = text.slice(start, end);
  let urlEnd = candidate.length;
  const opening = candidate.split("(").length - 1;
  let closing = candidate.split(")").length - 1;
  while (urlEnd > 0) {
    const terminal = candidate.charAt(urlEnd - 1);
    if (".,;:!?".includes(terminal)) {
      urlEnd -= 1;
    } else if (terminal === ")" && closing > opening) {
      closing -= 1;
      urlEnd -= 1;
    } else {
      break;
    }
  }
  const destination = candidate.slice(0, urlEnd);
  return safeLinkDestination(destination)
    ? Option.some({ end, destination, suffix: candidate.slice(urlEnd) })
    : Option.none();
};

const renderInline = (text: string, allowLinks: boolean): string => {
  const rendered: Array<string> = [];
  const links = allowLinks ? scanMarkdownLinks(text) : new Map<number, LinkSpan>();
  let cursor = 0;
  while (cursor < text.length) {
    const char = text.charAt(cursor);
    if (char === "`") {
      let runEnd = cursor;
      while (runEnd < text.length && text.charAt(runEnd) === "`") runEnd++;
      const delimiter = text.slice(cursor, runEnd);
      const closer = text.indexOf(delimiter, runEnd);
      if (closer >= 0) {
        rendered.push(
          `<code>${htmlEscape(text.slice(runEnd, closer).replaceAll(/(?:  )?\n/gu, " "))}</code>`,
        );
        cursor = closer + delimiter.length;
        continue;
      }
    }
    if (char === "<") {
      const tagEnd = text.indexOf(">", cursor + 1);
      if (tagEnd < 0) {
        rendered.push(htmlEscape(text.slice(cursor)));
        break;
      }
      rendered.push(htmlEscape(text.slice(cursor, tagEnd + 1)));
      cursor = tagEnd + 1;
      continue;
    }
    if (allowLinks && char === "[") {
      const link = links.get(cursor);
      if (Predicate.isNotUndefined(link)) {
        const [end, labelStart, labelEnd, destinationStart, destinationEnd] = link;
        const destination = text.slice(destinationStart, destinationEnd);
        rendered.push(
          safeLinkDestination(destination)
            ? anchor(destination, renderInline(text.slice(labelStart, labelEnd), false))
            : htmlEscape(text.slice(cursor, end)),
        );
        cursor = end;
        continue;
      }
    }
    if (allowLinks) {
      const bare = bareUrlAt(text, cursor);
      if (Option.isSome(bare)) {
        rendered.push(
          anchor(bare.value.destination, htmlEscape(bare.value.destination)),
          htmlEscape(bare.value.suffix),
        );
        cursor = bare.value.end;
        continue;
      }
    }
    if (text.startsWith("**", cursor)) {
      const closer = text.indexOf("**", cursor + 2);
      if (closer > cursor + 2) {
        rendered.push(
          `<strong>${renderInline(text.slice(cursor + 2, closer), allowLinks)}</strong>`,
        );
        cursor = closer + 2;
        continue;
      }
    }
    if (char === "*" && !text.startsWith("**", cursor)) {
      const closer = text.indexOf("*", cursor + 1);
      if (closer > cursor + 1) {
        rendered.push(`<em>${renderInline(text.slice(cursor + 1, closer), allowLinks)}</em>`);
        cursor = closer + 1;
        continue;
      }
    }
    rendered.push(htmlEscape(char));
    cursor += 1;
  }
  return rendered.join("");
};

/** Render a safe, deterministic subset of CommonMark inline syntax. */
export const inline = (text: string): string => renderInline(text, true);

/** Split a GitHub-flavored Markdown table row. It reads outer pipes and escaped pipes. */
export const splitTableRow = (line: string): ReadonlyArray<string> => {
  let text = pyStrip(line);
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|")) text = text.slice(0, -1);
  const cells: Array<string> = [];
  let buffer = "";
  let escaped = false;
  for (const char of text) {
    if (escaped) {
      buffer += char;
      escaped = false;
    } else if (char === "\\") {
      escaped = true;
    } else if (char === "|") {
      cells.push(pyStrip(buffer));
      buffer = "";
    } else {
      buffer += char;
    }
  }
  if (escaped) buffer += "\\";
  cells.push(pyStrip(buffer));
  return cells;
};

const SEPARATOR_CELL = /^:?-{3,}:?$/u;

/** The column alignments of a separator row, or `None` when the line is not one. */
export const parseTableSeparator = (line: string): Option.Option<ReadonlyArray<string>> => {
  const cells = splitTableRow(line);
  const aligns: Array<string> = [];
  for (const cell of cells) {
    const compact = cell.replaceAll(" ", "");
    if (!SEPARATOR_CELL.test(compact)) return Option.none();
    if (compact.startsWith(":") && compact.endsWith(":")) aligns.push("center");
    else if (compact.endsWith(":")) aligns.push("right");
    else if (compact.startsWith(":")) aligns.push("left");
    else aligns.push("");
  }
  return Option.some(aligns);
};

/** The visible text of a piece of markup, read the way Python `HTMLParser.feed` reads it. */
class TextCollector extends HtmlParser {
  readonly parts: Array<string> = [];
  protected override handleData(data: string): void {
    this.parts.push(data);
  }
}

const visibleText = (markup: string): string => {
  const collector = new TextCollector();
  collector.feed(markup);
  return collector.parts.join("");
};

/** The visible text of markup, stripped. */
export const plainText = (markup: string): string => pyStrip(visibleText(markup));

const normalizeRow = (row: ReadonlyArray<string>, width: number): ReadonlyArray<string> =>
  [...row, ...Array.from({ length: width }, () => "")].slice(0, width);

const renderTable = (
  headers: ReadonlyArray<string>,
  aligns: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
): string => {
  const width = headers.length;
  const cellAttr = (index: number): string => {
    const align = aligns[index];
    return Predicate.isNotUndefined(align) && align !== "" ? ` style="text-align: ${align}"` : "";
  };
  const renderedHeaders = normalizeRow(headers, width).map(inline);
  const labels = renderedHeaders.map((value, i) =>
    htmlEscape(pyStrip(visibleText(value)) || `Column ${i + 1}`),
  );
  const head = renderedHeaders
    .map((value, i) => `<th role="columnheader" scope="col"${cellAttr(i)}>${value}</th>`)
    .join("");
  const bodyRows = rows.map((row) => {
    const cells = normalizeRow(row, width)
      .map(
        (value, i) =>
          `<td role="cell"${cellAttr(i)}>` +
          `<span class="table-cell-label" aria-hidden="true">${labels[i] ?? ""}</span>` +
          `<span class="table-cell-value">${inline(value)}</span></td>`,
      )
      .join("");
    return `<tr role="row">${cells}</tr>`;
  });
  const body =
    bodyRows.length > 0 ? `\n<tbody role="rowgroup">\n${bodyRows.join("\n")}\n</tbody>` : "";
  return (
    `<div class="table-wrap"><table role="table">\n` +
    `<thead role="rowgroup"><tr role="row">${head}</tr></thead>${body}\n</table></div>`
  );
};

const lineText = (rawLine: string): string => {
  const noNewline = rawLine.endsWith("\n") ? rawLine.slice(0, -1) : rawLine;
  return noNewline.endsWith("\r") ? noNewline.slice(0, -1) : noNewline;
};

const FENCE_OPEN = pyRegex("^ {0,3}(`{3,}|~{3,})([^\\r\\n]*)$", "s");
const LANGUAGE = /^[A-Za-z0-9_+-]+$/u;
const WHITESPACE_RUN = pyRegex(`[${PY_SPACE}]+`);

export interface Fence {
  readonly marker: string;
  readonly length: number;
  readonly language: string;
}

export const fenceOpening = (line: string): Option.Option<Fence> => {
  const match = FENCE_OPEN.exec(line);
  const run = match?.[1];
  const rest = match?.[2];
  if (Predicate.isUndefined(run) || Predicate.isUndefined(rest)) return Option.none();
  if (run.startsWith("`") && rest.includes("`")) return Option.none();
  const info = pyStrip(rest);
  const first = info === "" ? "" : (info.split(WHITESPACE_RUN)[0] ?? "");
  return Option.some({
    marker: run.charAt(0),
    length: run.length,
    language: first !== "" && LANGUAGE.test(first) ? first : "",
  });
};

export const fenceCloses = (line: string, marker: string, minimumLength: number): boolean =>
  new RegExp(`^ {0,3}(?:${marker === "`" ? "`" : "~"}){${minimumLength},}[ \\t]*$`, "u").test(line);

const HEADING = pyRegex("^ {0,3}(#{1,6})(?:[ \\t]+(.*)|[ \\t]*)$", "s");
const HEADING_CLOSER = /[ \t]+#+[ \t]*$/u;

/** An ATX heading: its level and content. */
export const heading = (line: string): Option.Option<readonly [level: number, content: string]> => {
  const match = HEADING.exec(line);
  const hashes = match?.[1];
  if (Predicate.isUndefined(hashes)) return Option.none();
  const content = pyStrip(match?.[2] ?? "").replace(HEADING_CLOSER, "");
  return Option.some([hashes.length, content]);
};

const isHorizontalRule = (line: string): boolean => {
  const compact = pyStrip(line).replaceAll(" ", "").replaceAll("\t", "");
  const first = compact.charAt(0);
  return (
    compact.length >= 3 && "*_-".includes(first) && [...compact].every((char) => char === first)
  );
};

const LIST_ITEM = pyRegex("^[ \\t]*([-+*]|\\d{1,9}[.)])[ \\t]+(.+)$", "s");
const TASK = /^\[([ xX])\][ \t]+(.+)$/su;

interface ListItem {
  readonly type: "ul" | "ol";
  readonly indent: number;
  readonly text: string;
}

// Count columns to the first nonblank character, with tab stops every four columns.
const indentation = (line: string): number => {
  let column = 0;
  for (const char of line) {
    if (char === " ") column++;
    else if (char === "\t") column += 4 - (column % 4);
    else return column;
  }
  return -1;
};

const listItem = (line: string, nested = false): Option.Option<ListItem> => {
  const match = LIST_ITEM.exec(line);
  if (!match || isHorizontalRule(line)) return Option.none();
  const indent = indentation(line);
  if (!nested && indent > 3) return Option.none();
  return Option.some({
    type: match[1]?.length === 1 ? "ul" : "ol",
    indent,
    text: match[2] ?? "",
  });
};

// Keep hard breaks distinct from soft spaces until the inline scanner has matched spans.
const paragraphHtml = (lines: ReadonlyArray<string>): string => {
  const text = lines.map((line, i) => {
    const content = pyStrip(line);
    if (i === lines.length - 1) return content;
    if (line.endsWith("  ")) return content + "  \n";
    return content + (line.endsWith("\\") ? "\n" : " ");
  });
  return inline(text.join(""))
    .replaceAll("  \n", "<br>")
    .replaceAll(/(?<!\\)\\+\n/gu, (run) => {
      const slashes = run.length - 1;
      return "\\".repeat(Math.floor(slashes / 2)) + (slashes % 2 ? "<br>" : " ");
    });
};

const openItem = (lines: ReadonlyArray<string>): string => {
  const task = TASK.exec(lines[0] ?? "");
  if (!task) return `<li>${paragraphHtml(lines)}`;
  const checked = task[1] === " " ? "" : " checked";
  const label = paragraphHtml([task[2] ?? "", ...lines.slice(1)]);
  return `<li class="task-list-item"><label><input type="checkbox" disabled${checked}> ${label}</label>`;
};

const BLOCKQUOTE = /^ {0,3}>/u;
const BLOCKQUOTE_MARK = /^ {0,3}>[ \t]?/u;
const isBlockquote = (line: string): boolean => BLOCKQUOTE.test(line);

interface TableStart {
  readonly headers: ReadonlyArray<string>;
  readonly aligns: ReadonlyArray<string>;
}

const startsTable = (lines: ReadonlyArray<string>, index: number): Option.Option<TableStart> => {
  const current = lines[index];
  const next = lines[index + 1];
  if (Predicate.isUndefined(current) || Predicate.isUndefined(next) || !current.includes("|"))
    return Option.none();
  const aligns = parseTableSeparator(next);
  if (Option.isNone(aligns)) return Option.none();
  const headers = splitTableRow(current);
  return headers.length === aligns.value.length
    ? Option.some({ headers, aligns: aligns.value })
    : Option.none();
};

const CALLOUT_TITLES: Readonly<Record<string, string>> = {
  summary: "Summary",
  note: "Notes",
  notes: "Notes",
  tip: "Tip",
  warning: "Warning",
};

const VERDICTS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["ok", ["supported", "checks out", "true", "confirmed", "correct", "yes"]],
  [
    "partial",
    ["partly", "partly true", "partial", "mixed", "misleading", "likely", "probably", "disputed"],
  ],
  ["unverified", ["unverified", "unclear", "unknown", "not checked", "unconfirmed", "open"]],
  ["false", ["false", "off", "wrong", "incorrect", "no", "debunked"]],
];

const VERDICT_CLASSES: ReadonlyMap<string, string> = new Map(
  VERDICTS.flatMap(([kind, words]) => words.map((word): readonly [string, string] => [word, kind])),
);

const VERDICT_TAIL = pyRegex("[\\s.!]+$");

/** The CSS class suffix for a verdict cell. */
export const verdictClass = (value: string): string => {
  const key = pyStrip(plainText(inline(value)).toLowerCase().replace(VERDICT_TAIL, ""));
  return VERDICT_CLASSES.get(key) ?? "other";
};

const renderClaims = (
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
  column: number,
): string => {
  const items = rows.map((raw) => {
    const row = normalizeRow(raw, headers.length);
    const verdict = row[column] ?? "";
    const others = row.filter((value, index) => index !== column && value !== "");
    const first = others[0];
    const claim = Predicate.isNotUndefined(first)
      ? `<div class="claim">${inline(first)}</div>`
      : "";
    const detail = others
      .slice(1)
      .map((value) => `<div class="detail">${inline(value)}</div>`)
      .join("");
    return (
      `<li><span class="badge verdict-${verdictClass(verdict)}">` +
      `${inline(verdict)}</span><div>${claim}${detail}</div></li>`
    );
  });
  return `<ul class="claims">\n${items.join("\n")}\n</ul>`;
};

const CALLOUT = pyRegex("^\\[!([A-Za-z]+)\\][ \\t]*(.*)$", "s");

const slugifyHeading = (text: string): string => {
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

const allocateHeadingId = (text: string, used: Set<string>): string => {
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

/**
 * Render a safe block-level subset of GitHub and CommonMark Markdown.
 * The brief layout adds callouts and verdict tables.
 */
export const markdownToBody = (
  markdown: string,
  brief: boolean = false,
  quoteDepth: number = 0,
  usedIds: Set<string> = new Set(),
): string => {
  const rawLines = splitLinesKeepEnds(markdown);
  const lines = rawLines.map(lineText);
  const out: Array<string> = [];
  let index = 0;
  const at = (i: number): string => lines[i] ?? "";

  const startsBlock = (i: number, nested = false): boolean =>
    Option.isSome(fenceOpening(at(i))) ||
    Option.isSome(startsTable(lines, i)) ||
    Option.isSome(heading(at(i))) ||
    isHorizontalRule(at(i)) ||
    Option.isSome(listItem(at(i), nested)) ||
    isBlockquote(at(i));

  // A deeper marker belongs to the open li. At the depth limit keep its text as a sibling.
  const renderList = (first: ListItem, depth: number): string => {
    const { type, indent } = first;
    const parts = [`<${type}>`];
    let item = Option.some(first);
    while (Option.isSome(item) && item.value.indent >= indent && item.value.type === type) {
      const content = [item.value.text];
      index++;
      while (indentation(at(index)) > item.value.indent && !startsBlock(index, true)) {
        content.push(at(index++));
      }
      while (index < lines.length && pyStrip(at(index)) === "") index++;
      item = listItem(at(index), true);
      let html = openItem(content);
      while (depth < MAX_LIST_DEPTH && Option.isSome(item) && item.value.indent > indent) {
        html += "\n" + renderList(item.value, depth + 1);
        item = listItem(at(index), true);
      }
      parts.push(html + "</li>");
    }
    parts.push(`</${type}>`);
    return parts.join("\n");
  };

  while (index < lines.length) {
    const line = at(index);
    if (pyStrip(line) === "") {
      index += 1;
      continue;
    }

    const fence = fenceOpening(line);
    if (Option.isSome(fence)) {
      const { marker, length, language } = fence.value;
      index += 1;
      const codeLines: Array<string> = [];
      while (index < lines.length && !fenceCloses(at(index), marker, length)) {
        codeLines.push(rawLines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      const classAttribute = language !== "" ? ` class="language-${htmlEscape(language)}"` : "";
      out.push(`<pre><code${classAttribute}>${htmlEscape(codeLines.join(""))}</code></pre>`);
      continue;
    }

    const table = startsTable(lines, index);
    if (Option.isSome(table)) {
      const { headers, aligns } = table.value;
      index += 2;
      const rows: Array<ReadonlyArray<string>> = [];
      while (index < lines.length && pyStrip(at(index)) !== "" && at(index).includes("|")) {
        rows.push(splitTableRow(at(index)));
        index += 1;
      }
      const names = headers.map((value) => plainText(inline(value)).toLowerCase());
      const verdictColumn = names.indexOf("verdict");
      out.push(
        brief && verdictColumn >= 0
          ? renderClaims(headers, rows, verdictColumn)
          : renderTable(headers, aligns, rows),
      );
      continue;
    }

    const head = heading(line);
    if (Option.isSome(head)) {
      const [level, content] = head.value;
      const rendered = inline(content);
      const id = allocateHeadingId(plainText(rendered), usedIds);
      out.push(`<h${level} id="${htmlEscape(id)}">${rendered}</h${level}>`);
      index += 1;
      continue;
    }

    if (isHorizontalRule(line)) {
      out.push("<hr>");
      index += 1;
      continue;
    }

    const item = listItem(line);
    if (Option.isSome(item)) {
      out.push(renderList(item.value, 1));
      continue;
    }

    if (quoteDepth < MAX_QUOTE_DEPTH && isBlockquote(line)) {
      const quoted: Array<string> = [];
      while (index < lines.length && isBlockquote(at(index))) {
        quoted.push(at(index).replace(BLOCKQUOTE_MARK, ""));
        index += 1;
      }
      const callout = brief ? CALLOUT.exec(pyStrip(quoted[0] ?? "")) : null;
      const kind = callout?.[1]?.toLowerCase();
      if (Predicate.isNotUndefined(kind) && Object.hasOwn(CALLOUT_TITLES, kind)) {
        const title = pyStrip(callout?.[2] ?? "") || (CALLOUT_TITLES[kind] ?? "");
        const quoteBody = markdownToBody(quoted.slice(1).join("\n"), true, quoteDepth + 1, usedIds);
        out.push(
          `<aside class="callout callout-${kind}">` +
            `<p class="callout-title">${inline(title)}</p>\n${quoteBody}\n</aside>`,
        );
        continue;
      }
      out.push(
        `<blockquote>\n${markdownToBody(quoted.join("\n"), brief, quoteDepth + 1, usedIds)}\n</blockquote>`,
      );
      continue;
    }

    const paragraph: Array<string> = [];
    while (index < lines.length) {
      const candidate = at(index);
      if (pyStrip(candidate) === "" || (paragraph.length > 0 && startsBlock(index))) {
        break;
      }
      paragraph.push(candidate);
      index += 1;
    }
    out.push(`<p>${paragraphHtml(paragraph)}</p>`);
  }
  return out.join("\n");
};

const TITLE_LINE = pyRegex("^#\\s+(.+)$", "s");

/** Take the first `count` code points. */
export const codePointSlice = (text: string, count: number): string =>
  Array.from(text).slice(0, count).join("");

const LEADING_DOTS = /^\.+/;

/** Python 3.14 `PurePosixPath(path).stem`. */
const pathStem = (path: string): string => {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  const name = parts[parts.length - 1] ?? "";
  const dot = name.lastIndexOf(".");
  return name.replace(LEADING_DOTS, "").includes(".") ? name.slice(0, dot) : name;
};

const isCased = (char: string): boolean =>
  char.toLowerCase() !== char || char.toUpperCase() !== char;

/** Python `str.title()`. */
const title = (text: string): string => {
  let previousCased = false;
  let out = "";
  for (const char of text) {
    const cased = isCased(char);
    out += cased ? (previousCased ? char.toLowerCase() : char.toUpperCase()) : char;
    previousCased = cased;
  }
  return out;
};

/** The title of a document: its first level one heading, or a name made from the file. */
export const titleFromContent = (filename: string, text: string): string => {
  for (const line of splitLinesPlain(text)) {
    const found = TITLE_LINE.exec(pyStrip(line))?.[1];
    if (Predicate.isNotUndefined(found)) return codePointSlice(pyStrip(found), 100);
  }
  return (
    pyStrip(title(pathStem(filename).replaceAll("-", " ").replaceAll("_", " "))) || "Tailplan Draft"
  );
};
