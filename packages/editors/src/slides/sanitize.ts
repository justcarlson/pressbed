/// <reference lib="dom" />
/**
 * `sanitizeSlideHtml`: reduce the saved text of a slide to what a slide holds, before it goes into
 * the page. `project/<name>.html` is a file of the artifact, so anyone who can write the artifact
 * can write it: the text is data, not markup to trust. This is an allowlist, and every kept
 * element is rebuilt from scratch with a short list of attributes. A script, a frame, an event
 * handler (`on*`), a `javascript:` address, a `<style>` and an unknown element cannot get through.
 *
 * A slide may hold text, lists, tables, pictures of the same artifact, plain shapes in `<svg>`,
 * and `class` and a short `style` (colour, size, place). The HTML is parsed by `DOMParser`, which
 * makes an inert document: nothing runs and nothing loads while it is read.
 */

const HTML_TAGS = new Set(
  "SECTION DIV SPAN P H1 H2 H3 H4 H5 H6 UL OL LI BLOCKQUOTE PRE CODE TABLE THEAD TBODY TR TH TD B I U S EM STRONG SMALL SUB SUP A BR HR FIGURE FIGCAPTION IMG HEADER FOOTER".split(
    " ",
  ),
);
const SVG_TAGS = new Set(
  "svg g path rect circle ellipse line polyline polygon text tspan defs lineargradient radialgradient stop".split(
    " ",
  ),
);
/** Dropped with everything inside them. */
const DROP =
  /^(SCRIPT|STYLE|META|LINK|TITLE|HEAD|BASE|IFRAME|OBJECT|EMBED|MATH|NOSCRIPT|TEMPLATE|BUTTON|INPUT|SELECT|TEXTAREA|PICTURE|SOURCE|TRACK|AUDIO|VIDEO|CANVAS|FORM|FRAME|FRAMESET|APPLET|FOREIGNOBJECT|USE|IMAGE|ANIMATE|SET|ANIMATETRANSFORM)$/iu;

const SVG_ATTRS = new Set(
  "viewBox x y width height cx cy r rx ry d points x1 y1 x2 y2 fill stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray opacity fill-opacity stroke-opacity transform offset stop-color stop-opacity font-size font-family font-weight text-anchor dominant-baseline preserveAspectRatio gradientUnits".split(
    " ",
  ),
);
/** A value that may sit in an SVG attribute: numbers, colours and transforms. No `url(…)`: nothing loads. */
const SAFE_SVG_VALUE = /^[\w\s#%.,:;()+\-/]*$/u;
const SVG_URL = /url\s*\(/iu;
const SAFE_HREF = /^(https?|mailto):/iu;
/** A file of this artifact: a picture by a plain relative path. */
const MEDIA_PATH = /^(img|media)\/[A-Za-z0-9._/-]+$/u;
const CLASS_VALUE = /^[\w\s-]*$/u;
const NUMERIC = /^\d*$/u;
/** A style declaration that loads, runs or escapes: dropped. */
const UNSAFE_STYLE = /url\s*\(|expression|@|\\|javascript|behavior|-moz-binding|<|>/iu;

const mediaPath = (value: string | null): string | undefined => {
  const path = (value ?? "").trim();
  return MEDIA_PATH.test(path) && !path.includes("..") ? path : undefined;
};

/** The declarations of a `style` attribute that are safe. */
export const safeStyle = (style: string): string =>
  style
    .split(";")
    .map((declaration) => declaration.trim())
    .filter((declaration) => declaration.includes(":") && !UNSAFE_STYLE.test(declaration))
    .join("; ");

const copyCommon = (from: Element, to: Element): void => {
  const className = from.getAttribute("class");
  if (className !== null && CLASS_VALUE.test(className)) {
    to.setAttribute("class", className);
  }
  const style = safeStyle(from.getAttribute("style") ?? "");
  if (style !== "") {
    to.setAttribute("style", style);
  }
};

const rebuildHtml = (child: Element, tag: string): Element | undefined => {
  const owner = child.ownerDocument;
  if (tag === "IMG") {
    const src = mediaPath(child.getAttribute("src"));
    if (src === undefined) {
      return undefined;
    }
    const clean = owner.createElement("img");
    clean.setAttribute("src", src);
    const alt = child.getAttribute("alt");
    if (alt !== null) {
      clean.setAttribute("alt", alt);
    }
    copyCommon(child, clean);
    return clean;
  }
  const clean = owner.createElement(tag);
  if (tag === "A") {
    const href = (child.getAttribute("href") ?? "").trim();
    if (!SAFE_HREF.test(href)) {
      return undefined;
    }
    clean.setAttribute("href", href);
    clean.setAttribute("rel", "noopener noreferrer");
    clean.setAttribute("target", "_blank");
  }
  for (const name of ["colspan", "rowspan"]) {
    const value = child.getAttribute(name);
    if (value !== null && NUMERIC.test(value)) {
      clean.setAttribute(name, value);
    }
  }
  copyCommon(child, clean);
  clean.append(...child.childNodes);
  return clean;
};

const rebuildSvg = (child: Element, tag: string): Element => {
  const clean = child.ownerDocument.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const attribute of Array.from(child.attributes)) {
    if (
      SVG_ATTRS.has(attribute.name) &&
      SAFE_SVG_VALUE.test(attribute.value) &&
      !SVG_URL.test(attribute.value)
    ) {
      clean.setAttribute(attribute.name, attribute.value);
    }
  }
  copyCommon(child, clean);
  clean.append(...child.childNodes);
  return clean;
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
    if (DROP.test(child.localName)) {
      child.remove();
      continue;
    }
    walk(child);
    const upper = child.tagName.toUpperCase();
    const svg = child.namespaceURI === "http://www.w3.org/2000/svg";
    const clean =
      svg && SVG_TAGS.has(child.localName)
        ? rebuildSvg(child, child.localName)
        : !svg && HTML_TAGS.has(upper)
          ? rebuildHtml(child, upper)
          : undefined;
    if (clean === undefined) {
      // An unknown element or an unsafe address: the text inside it stays.
      child.replaceWith(...(svg ? [] : Array.from(child.childNodes)));
    } else {
      child.replaceWith(clean);
    }
  }
  return node;
};

/** The HTML for a saved slide: only what a slide holds. */
export const sanitizeSlideHtml = (html: string): string =>
  walk(new DOMParser().parseFromString(html, "text/html").body).innerHTML;
