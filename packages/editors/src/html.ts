/** Shared HTML escaping and the artifact editor page shell. */

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escape `&`, `<`, `>`, `"` and `'` as named references. */
export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/gu, (mark) => ESCAPES[mark] ?? mark);

const NUMERIC_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&#38;",
  "<": "&#60;",
  ">": "&#62;",
  '"': "&#34;",
};

/** Escape `&`, `<`, `>` and `"` as numeric references. */
export const escapeNumericHtml = (text: string): string =>
  text.replace(/[&<>"]/gu, (char) => NUMERIC_ESCAPES[char] ?? char);

export interface EntryPageOptions {
  readonly title: string;
  readonly bundlePath: string;
  /** The base href, when the artifact has one. */
  readonly base?: string;
  /** Extra lines in the head after the kit stylesheet. */
  readonly head?: string;
  /** The body class, when the page has one. */
  readonly bodyClass?: string;
  /** Extra lines in the body before the bundle script. */
  readonly before?: string;
}

/** The HTML of an artifact editor's `index.html`. It loads the capture helper and the editor bundle. */
export const entryPage = (options: EntryPageOptions): string =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(options.title)}</title>
${options.base === undefined ? "" : `<base href="${escapeHtml(options.base)}">\n`}<link rel="stylesheet" href="/_/kit.css">
${options.head === undefined ? "" : `${options.head}\n`}</head>
<body${options.bodyClass === undefined ? "" : ` class="${escapeHtml(options.bodyClass)}"`}>
<div id="app"></div>
${options.before === undefined ? "" : `${options.before}\n`}<script src="/_/shot.js"></script>
<script src="/_/${escapeHtml(options.bundlePath)}"></script>
</body>
</html>
`;
