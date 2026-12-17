import { entryPage } from "../html.ts";
import { SLIDES_CSS } from "./style.ts";

/**
 * The HTML of a `slides` artifact's `index.html`. It holds no script of its own: the editor is the
 * hashed bundle, which the artifact policy lists in `script-src`. The one `<style>` is for the
 * stage; `style-src` allows it.
 */
/** `bundlePath` is the path under `/_/`, such as `types/slides.0123abcd.js`. */
export const slidesEntryHtml = (bundlePath: string, title = "Slides"): string =>
  entryPage({
    title,
    bundlePath,
    base: "project/",
    head: `<style>${SLIDES_CSS}</style>`,
    bodyClass: "slides",
  });
