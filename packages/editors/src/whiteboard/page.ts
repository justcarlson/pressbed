/**
 * The HTML of a `whiteboard` artifact's `index.html`. It holds no script of its own: the editor is
 * the hashed bundle, which the artifact policy lists in `script-src`.
 */
const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** The kit's `canvas` body is a two-column grid; the board takes the whole window. */
const LAYOUT_CSS =
  "body.canvas #app{grid-column:1/-1;grid-row:1/-1;display:flex;flex-direction:column;min-height:0;height:100vh}" +
  ".whiteboard-app{display:flex;flex-direction:column;flex:1;min-height:0}" +
  "#board-host{flex:1;min-height:0;display:flex}#board-host>#view{flex:1}" +
  // The kit's `#hint` is a placeholder laid over a line; here it is one item of the toolbar.
  "#bar #hint{position:static;z-index:auto;white-space:normal}" +
  // The kit's `.shape` rule comes after its `.note` rule and wins it, so the notes, fills and
  // texts get their own rules. Ink stays dark on every pastel, in both colour schemes.
  ".shape.note{background:#fde68a;color:#1d1c19;border-radius:4px;box-shadow:0 1px 3px rgba(0,0,0,.25)}" +
  ".shape.text{background:transparent;color:var(--foreground);box-shadow:none}" +
  ".shape.yellow{background:#fde68a;color:#1d1c19}" +
  ".shape.blue{background:#bfdbfe;color:#1d1c19}" +
  ".shape.green{background:#bbf7d0;color:#1d1c19}" +
  ".shape.pink{background:#fbcfe8;color:#1d1c19}" +
  ".shape.gray{background:#d6d3d1;color:#1d1c19}" +
  ".shape.white{background:#fff;color:#1d1c19}";

/** `bundlePath` is the path under `/_/`, such as `types/whiteboard.0123abcd.js`. */
export const whiteboardEntryHtml = (bundlePath: string, title = "Whiteboard"): string =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="/_/kit.css">
<style>${LAYOUT_CSS}</style>
</head>
<body class="canvas">
<div id="app"></div>
<script src="/_/${escapeHtml(bundlePath)}"></script>
</body>
</html>
`;
