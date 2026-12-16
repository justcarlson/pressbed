/**
 * The HTML of a `design` artifact's `index.html`. It holds no script of its own: the editor is the
 * hashed bundle, which the artifact policy lists in `script-src`. `<base href="project/">` makes
 * the `img/` names in a board resolve to the files under `project/`.
 */
import { escapeHtml } from "../doc/markdown.ts";

/** `bundlePath` is the path under `/_/`, such as `types/design.0123abcd.js`. */
export const designEntryHtml = (bundlePath: string, title = "Design"): string =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<base href="project/">
<link rel="stylesheet" href="/_/kit.css">
</head>
<body>
<div id="app"></div>
<script src="/_/${escapeHtml(bundlePath)}"></script>
</body>
</html>
`;
