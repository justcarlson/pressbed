/**
 * The HTML of a `sheet` artifact's `index.html`. It holds no script of its own: the editor is the
 * hashed bundle, which the artifact policy lists in `script-src`. The `#csv` block is data, not
 * code: a browser never runs a `text/csv` script, and the editor reads it when the store is empty.
 */
import { forScript } from "./csv.ts";

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/gu, (mark) => ESCAPES[mark] ?? mark);

/** `bundlePath` is the path under `/_/`, such as `types/sheet.0123abcd.js`. `csv` is the starting data. */
export const sheetEntryHtml = (bundlePath: string, title = "Sheet", csv = ""): string =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/_/kit.css">
</head>
<body>
<div id="app"></div>
<script type="text/csv" id="csv">${forScript(csv)}</script>
<script src="/_/${escapeHtml(bundlePath)}"></script>
</body>
</html>
`;
