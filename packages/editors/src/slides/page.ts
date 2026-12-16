import { SLIDES_CSS } from "./style.ts";

/**
 * The HTML of a `slides` artifact's `index.html`. It holds no script of its own: the editor is the
 * hashed bundle, which the artifact policy lists in `script-src`. The one `<style>` is for the
 * stage; `style-src` allows it.
 */
const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** `bundlePath` is the path under `/_/`, such as `types/slides.0123abcd.js`. */
export const slidesEntryHtml = (bundlePath: string, title = "Slides"): string =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<base href="project/">
<link rel="stylesheet" href="/_/kit.css">
<style>${SLIDES_CSS}</style>
</head>
<body class="slides">
<div id="app"></div>
<script src="/_/${escapeHtml(bundlePath)}"></script>
</body>
</html>
`;
