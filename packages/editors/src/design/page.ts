/**
 * The HTML of a `design` artifact's `index.html`. It holds no script of its own: the editor is the
 * hashed bundle, which the artifact policy lists in `script-src`. `<base href="project/">` makes
 * the `img/` names in a board resolve to the files under `project/`.
 */
import { entryPage } from "../html.ts";

/** `bundlePath` is the path under `/_/`, such as `types/design.0123abcd.js`. */
export const designEntryHtml = (bundlePath: string, title = "Design"): string =>
  entryPage({ title, bundlePath, base: "project/" });
