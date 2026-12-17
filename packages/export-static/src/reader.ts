/**
 * The offline reader: a few lines of script that show the data of an export without a server.
 *
 * `window.CANVI_STATIC` carries the title and the public rows. The reader writes every value with
 * `textContent`, so a hostile row can show text and nothing else.
 */
import { INLINE_CSP } from "@pressbed/ui/postplan-flatten";
import { embedJson, escapeHtml } from "./html-edit.ts";

export interface StaticRow {
  readonly id: string;
  readonly data: string;
}

export interface StaticData {
  readonly title: string;
  readonly rows: ReadonlyArray<StaticRow>;
}

/** The reader. It mounts in `#canvi-static`, or adds that element to the page. */
export const READER_JS = `(function () {
  var data = window.CANVI_STATIC;
  if (!data) return;
  var host = document.getElementById("canvi-static");
  if (!host) {
    host = document.createElement("main");
    host.id = "canvi-static";
    document.body.appendChild(host);
  }
  var heading = document.createElement("h1");
  heading.textContent = data.title;
  host.appendChild(heading);
  (data.rows || []).forEach(function (row) {
    var item = document.createElement("details");
    var label = document.createElement("summary");
    label.textContent = row.id;
    var body = document.createElement("pre");
    body.textContent = row.data;
    item.appendChild(label);
    item.appendChild(body);
    host.appendChild(item);
  });
})();`;

/** The two inline scripts that carry the data and the reader. */
export const readerScripts = (data: StaticData): string =>
  `<script>window.CANVI_STATIC=${embedJson(data)};</script><script>${READER_JS}</script>`;

/** Styles for the reader page. They use no external font and no URL. */
const READER_CSS = `body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:24px 16px;max-width:60rem;margin-inline:auto}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#8881;padding:12px;border-radius:6px}
summary{cursor:pointer;font-weight:600}`;

export { INLINE_CSP };

/** A complete page that shows only the reader. The page carries no `rt.js` and no `shot.js`. */
export const readerPage = (data: StaticData): string =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(INLINE_CSP)}">
<title>${escapeHtml(data.title)}</title>
<style>${READER_CSS}</style>
</head>
<body>
${readerScripts(data)}
</body>
</html>
`;
