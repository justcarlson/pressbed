/// <reference lib="dom" />
/**
 * `tidyHtml`: reduce pasted HTML to what a document holds. It is an allowlist sanitizer. Every kept
 * element is rebuilt from scratch with a short list of attributes, so a script, a style, an event
 * handler (`on*`), a `javascript:` address or an unknown element cannot get through.
 *
 * The HTML is parsed by `DOMParser`, which makes an inert document: nothing runs and nothing
 * loads while it is read.
 */

const KEEP = new Set(
  "H1 H2 H3 P UL OL LI BLOCKQUOTE PRE CODE TABLE THEAD TBODY TR TH TD B I U S A BR HR".split(" "),
);
const SWAP: Readonly<Record<string, string>> = {
  STRONG: "B",
  EM: "I",
  STRIKE: "S",
  DEL: "S",
  H4: "H3",
  H5: "H3",
  H6: "H3",
};
/** Dropped with everything inside them. */
const DROP =
  /^(SCRIPT|STYLE|META|LINK|TITLE|HEAD|IFRAME|OBJECT|EMBED|SVG|MATH|NOSCRIPT|TEMPLATE|BUTTON|INPUT|SELECT|TEXTAREA|IMG|PICTURE|VIDEO|AUDIO|CANVAS|FORM|FRAME|FRAMESET|APPLET)$/iu;
const BLOCK = "p,div,h1,h2,h3,h4,h5,h6,ul,ol,table,pre,blockquote,hr";
const SAFE_HREF = /^(https?|mailto):/iu;
const NUMERIC_OR_DONE = /^(\d*|done)$/u;

/** The tag that a pasted element becomes. An empty string unwraps it. */
const tagFor = (element: Element, parent: Element): string => {
  const style = element.getAttribute("style") ?? "";
  const bold = /font-weight:\s*(bold|[6-9]00)/iu.test(style);
  const italic = /font-style:\s*italic/iu.test(style);
  const swapped = SWAP[element.tagName] ?? element.tagName;
  const tag =
    swapped === "SPAN"
      ? bold
        ? "B"
        : italic
          ? "I"
          : ""
      : swapped === "DIV" && element.querySelector(BLOCK) === null
        ? "P"
        : swapped;
  // Some editors wrap everything in a <b> that is not bold.
  if (tag === "B" && /font-weight:\s*(normal|400)/iu.test(style)) {
    return "";
  }
  if (tag === "CODE" && parent.tagName === "PRE") {
    return "";
  }
  if (tag === "A" && !SAFE_HREF.test((element.getAttribute("href") ?? "").trim())) {
    return "";
  }
  return KEEP.has(tag) ? tag : "";
};

const walk = (node: Element): Element => {
  // A snapshot: the loop removes and replaces children as it goes.
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType !== 1 && child.nodeType !== 3) {
      child.remove();
      continue;
    }
    if (!(child instanceof Element)) {
      continue;
    }
    if (DROP.test(child.tagName)) {
      child.remove();
      continue;
    }
    walk(child);
    const tag = tagFor(child, node);
    if (tag === "") {
      child.replaceWith(...child.childNodes);
      continue;
    }
    const clean = child.ownerDocument.createElement(tag);
    if (tag === "A") {
      clean.setAttribute("href", (child.getAttribute("href") ?? "").trim());
    }
    for (const name of ["colspan", "rowspan", "data-todo"]) {
      const value = child.getAttribute(name);
      if (value !== null && NUMERIC_OR_DONE.test(value)) {
        clean.setAttribute(name, value);
      }
    }
    clean.append(...child.childNodes);
    child.replaceWith(clean);
  }
  return node;
};

/** The document HTML for pasted HTML. */
export const tidyHtml = (html: string): string =>
  walk(new DOMParser().parseFromString(html, "text/html").body).innerHTML;
