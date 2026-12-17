/**
 * The HTML of a `doc` artifact's `index.html`. It holds no script of its own: the editor is the
 * hashed bundle, which the artifact policy lists in `script-src`. `<base href="project/">` makes
 * `img/` and `media/` names in the writing resolve to the files under `project/`.
 */
import { entryPage } from "../html.ts";

/** `bundlePath` is the path under `/_/`, such as `types/doc.0123abcd.js`. */
export const docEntryHtml = (bundlePath: string, title = "Document"): string =>
  entryPage({ title, bundlePath, base: "project/" });
