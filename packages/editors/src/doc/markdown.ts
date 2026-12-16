/**
 * Plain text that is written as Markdown (an agent's answer copied from a terminal) becomes the
 * document it describes. Pure string code: no DOM, so Node and the browser share it.
 *
 * Every piece of text is escaped before a tag is added, and a link keeps only an `http(s):` or
 * `mailto:` address, so the result holds no script and no event handler.
 */

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&#38;",
  "<": "&#60;",
  ">": "&#62;",
  '"': "&#34;",
};

/** Escape `&`, `<`, `>` and `"` as numeric references. */
export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"]/gu, (char) => ESCAPES[char] ?? char);

/** `code`, **bold**, *italic* and [text](https://link) inside one line. */
export const inlineMarkdown = (text: string): string =>
  escapeHtml(text)
    .replace(/`([^`]+)`/gu, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/gu, "<b>$1</b>")
    .replace(/(?<![*\w])[*_]([^*_\s][^*_]*)[*_](?!\w)/gu, "<i>$1</i>")
    .replace(/\[([^\]]+)\]\(((?:https?|mailto):[^)\s]+)\)/gu, '<a href="$2">$1</a>');

const FENCE = /^```/u;
const HEADING = /^(#{1,6})\s+(.*)/u;
const RULE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/u;
const TABLE_ROW = /^\s*\|.*\|\s*$/u;
const TABLE_RULE = /^\s*\|?[\s:|-]+\|?\s*$/u;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(\[[ xX]?\]\s+)?(.*)/u;
const ORDERED = /^\s*\d/u;
const QUOTE = /^>\s?/u;
const BLOCK_START = /^(#{1,6}\s|```|>|\s*([-*+]|\d+[.)])\s|\s*\|)/u;

const cells = (line: string): ReadonlyArray<string> =>
  line
    .trim()
    .replace(/^\||\|$/gu, "")
    .split("|")
    .map((cell) => cell.trim());

const isTableStart = (line: string, next: string | undefined): boolean =>
  TABLE_ROW.test(line) && next !== undefined && TABLE_RULE.test(next) && next.includes("-");

/** The document HTML for Markdown text. Empty input gives an empty string. */
export const markdownToHtml = (text: string): string => {
  const lines = text.replace(/\r/gu, "").split("\n");
  const out: Array<string> = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const heading = HEADING.exec(line);
    const item = LIST_ITEM.exec(line);
    if (FENCE.test(line)) {
      const body: Array<string> = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i] ?? "")) {
        body.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      out.push(`<pre>${escapeHtml(body.join("\n"))}</pre>`);
    } else if (heading !== null) {
      const level = Math.min(3, (heading[1] ?? "#").length);
      out.push(`<h${level}>${inlineMarkdown(heading[2] ?? "")}</h${level}>`);
      i += 1;
    } else if (RULE.test(line)) {
      out.push("<hr>");
      i += 1;
    } else if (isTableStart(line, lines[i + 1])) {
      const rows = [
        `<tr>${cells(line)
          .map((c) => `<th>${inlineMarkdown(c)}</th>`)
          .join("")}</tr>`,
      ];
      i += 2;
      while (TABLE_ROW.test(lines[i] ?? "")) {
        rows.push(
          `<tr>${cells(lines[i] ?? "")
            .map((c) => `<td>${inlineMarkdown(c)}</td>`)
            .join("")}</tr>`,
        );
        i += 1;
      }
      out.push(`<table><tbody>${rows.join("")}</tbody></table>`);
    } else if (item !== null) {
      const ordered = ORDERED.test(line);
      const items: Array<string> = [];
      for (;;) {
        const current = LIST_ITEM.exec(lines[i] ?? "");
        if (current === null || ORDERED.test(lines[i] ?? "") !== ordered) {
          break;
        }
        const task = current[1];
        const todo = task === undefined ? "" : ` data-todo="${/x/iu.test(task) ? "done" : ""}"`;
        items.push(`<li${todo}>${inlineMarkdown(current[2] ?? "")}</li>`);
        i += 1;
      }
      out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
    } else if (QUOTE.test(line)) {
      out.push(`<blockquote>${inlineMarkdown(line.replace(QUOTE, ""))}</blockquote>`);
      i += 1;
    } else if (line.trim() === "") {
      i += 1;
    } else {
      const paragraph = [line];
      i += 1;
      while ((lines[i] ?? "").trim() !== "" && !BLOCK_START.test(lines[i] ?? "")) {
        paragraph.push(lines[i] ?? "");
        i += 1;
      }
      out.push(`<p>${inlineMarkdown(paragraph.join(" "))}</p>`);
    }
  }
  return out.join("");
};

const MARKDOWN_HINT =
  /^(#{1,6}\s|\s*[-*+]\s|\s*\d+[.)]\s|>|```|\s*\|.*\|\s*$)|\*\*[^*]+\*\*|`[^`]+`|\]\((https?|mailto):/mu;

/** True when pasted plain text reads as Markdown and is worth parsing. */
export const looksLikeMarkdown = (text: string): boolean => MARKDOWN_HINT.test(text);

/** Plain lines become paragraphs. */
export const linesToHtml = (text: string): string =>
  text
    .trim()
    .split(/\n+/u)
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join("");
