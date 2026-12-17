/**
 * The HTML of a `sheet` artifact's `index.html`. It holds no script of its own: the editor is the
 * hashed bundle, which the artifact policy lists in `script-src`. The `#csv` block is data, not
 * code: a browser never runs a `text/csv` script, and the editor reads it when the store is empty.
 */
import { entryPage } from "../html.ts";
import { forScript } from "./csv.ts";

/** `bundlePath` is the path under `/_/`, such as `types/sheet.0123abcd.js`. `csv` is the starting data. */
export const sheetEntryHtml = (bundlePath: string, title = "Sheet", csv = ""): string =>
  entryPage({
    title,
    bundlePath,
    before: `<script type="text/csv" id="csv">${forScript(csv)}</script>`,
  });
