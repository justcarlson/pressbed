/// <reference lib="dom" />
/**
 * `tidyHtml`: reduce pasted HTML to what a document holds. It is an allowlist sanitizer. Every kept
 * element is rebuilt from scratch with a short list of attributes, so a script, a style, an event
 * handler (`on*`), a `javascript:` address or an unknown element cannot get through.
 *
 * The HTML is parsed by `DOMParser`, which makes an inert document: nothing runs and nothing
 * loads while it is read.
 */
import { copyCommonAttrs, safeHref, swappedTag, walkAllowlist } from "./allowlist.ts";

const KEEP = new Set(
  "H1 H2 H3 P UL OL LI BLOCKQUOTE PRE CODE TABLE THEAD TBODY TR TH TD B I U S A BR HR".split(" "),
);
/** Dropped with everything inside them. */
const DROP =
  /^(SCRIPT|STYLE|META|LINK|TITLE|HEAD|IFRAME|OBJECT|EMBED|SVG|MATH|NOSCRIPT|TEMPLATE|BUTTON|INPUT|SELECT|TEXTAREA|IMG|PICTURE|VIDEO|AUDIO|CANVAS|FORM|FRAME|FRAMESET|APPLET)$/iu;
const BLOCK = "p,div,h1,h2,h3,h4,h5,h6,ul,ol,table,pre,blockquote,hr";

/** The tag that a pasted element becomes. An empty string unwraps it. */
const tagFor = (element: Element, parent: Element): string => {
  const style = element.getAttribute("style") ?? "";
  const bold = /font-weight:\s*(bold|[6-9]00)/iu.test(style);
  const italic = /font-style:\s*italic/iu.test(style);
  const tag =
    element.tagName === "SPAN" ? (bold ? "B" : italic ? "I" : "") : swappedTag(element, BLOCK);
  // Some editors wrap everything in a <b> that is not bold.
  if (tag === "B" && /font-weight:\s*(normal|400)/iu.test(style)) {
    return "";
  }
  if (tag === "CODE" && parent.tagName === "PRE") {
    return "";
  }
  if (tag === "A" && !safeHref(element)) {
    return "";
  }
  return KEEP.has(tag) ? tag : "";
};

const rebuild = (child: Element, tag: string): Element => {
  const clean = child.ownerDocument.createElement(tag);
  copyCommonAttrs(child, clean, tag);
  clean.append(...child.childNodes);
  return clean;
};

/** The document HTML for pasted HTML. */
export const tidyHtml = (html: string): string =>
  walkAllowlist(new DOMParser().parseFromString(html, "text/html").body, {
    drop: DROP,
    tagFor,
    rebuild,
  }).innerHTML;
