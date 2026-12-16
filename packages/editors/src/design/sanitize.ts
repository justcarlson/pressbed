/// <reference lib="dom" />
/**
 * `sanitizeBoard`: reduce the saved HTML of a board to what a design holds, before it goes into the
 * page. A board is a file of the artifact and anyone who can write the artifact can write it, so
 * the text is data, not markup to trust. This is an allowlist: every kept element is rebuilt from
 * scratch with a short list of attributes, so a script, a frame, an event handler (`on*`), a
 * `javascript:` or `data:` address, a remote picture or an unknown element cannot get through.
 *
 * The HTML is parsed by `DOMParser`, which makes an inert document: nothing runs and nothing loads
 * while it is read. The clean nodes are made with the live document and handed back as a fragment,
 * never written out and parsed a second time.
 */

const HTML_NS = "http://www.w3.org/1999/xhtml";
const SVG_NS = "http://www.w3.org/2000/svg";

const words = (text: string): ReadonlySet<string> => new Set(text.split(" "));

const HTML_TAGS = words(
  "a abbr address article aside b bdi bdo blockquote br button caption cite code col colgroup dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ins kbd label li main mark nav ol p picture pre q rp rt ruby s samp section small span strong sub summary sup table tbody td tfoot th thead time tr u ul var wbr",
);
const SVG_TAGS = words(
  "svg g path rect circle ellipse line polyline polygon text tspan defs lineargradient radialgradient stop clippath mask symbol title desc use",
);
/** Dropped with everything inside them. */
const DROP = words(
  "script iframe object embed base meta link title head noscript template frame frameset applet math foreignobject animate animatemotion animatetransform set audio video source track canvas form input select textarea",
);

const GLOBAL_ATTR = /^(?:class|id|title|lang|dir|role|aria-[a-z-]+|data-[a-z0-9_.-]+)$/u;
const SVG_ATTR =
  /^(?:viewBox|width|height|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|d|points|fill|fill-opacity|fill-rule|stroke|stroke-width|stroke-linecap|stroke-linejoin|stroke-dasharray|stroke-dashoffset|stroke-opacity|opacity|transform|offset|stop-color|stop-opacity|gradientUnits|gradientTransform|preserveAspectRatio|text-anchor|dominant-baseline|font-size|font-family|font-weight|dx|dy|clip-path|mask)$/u;
const PAINT = new Set(["fill", "stroke", "clip-path", "mask"]);
const BY_TAG: Readonly<Record<string, ReadonlySet<string>>> = {
  a: words("href"),
  img: words("src alt width height"),
  td: words("colspan rowspan"),
  th: words("colspan rowspan"),
  ol: words("start"),
  time: words("datetime"),
  use: words("href"),
};

const SCHEME = /^[a-z][a-z0-9+.-]*:/iu;
const SAFE_LINK = /^(?:https?:|mailto:|tel:|#)/iu;
// oxlint-disable-next-line no-control-regex -- browsers drop these characters inside a scheme, so the check must too
const CONTROL = /[\u0000- \u007f]/gu;

/** A link a design may carry: a web address, a mail or phone link, an anchor or a relative path. */
const safeHref = (value: string): boolean => {
  const bare = value.replace(CONTROL, "");
  return SAFE_LINK.test(bare) || (!SCHEME.test(bare) && !bare.startsWith("//"));
};

/** A picture of this artifact: a relative path that stays under the project. */
const safeSrc = (value: string): boolean => {
  const bare = value.replace(CONTROL, "");
  return (
    bare !== "" &&
    !SCHEME.test(bare) &&
    !bare.startsWith("/") &&
    !bare.includes("..") &&
    !bare.includes("\\")
  );
};

/**
 * CSS as the browser reads it: comments gone and escapes decoded. The checks below run on this
 * form, and it is the form that is kept, so an escape or a comment cannot hide a word from them
 * and then put it back together for the browser.
 */
const unescapeCss = (css: string): string =>
  css
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/gu, " ")
    .replace(
      /\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|([\s\S]))/giu,
      (_all, hex?: string, plain?: string) => {
        if (hex === undefined) {
          return plain ?? "";
        }
        const code = Number.parseInt(hex, 16);
        return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
          ? "\ufffd"
          : String.fromCodePoint(code);
      },
    );

/** A `url()` may name a shape of the same graphic or a relative file of this project, nothing else. */
const safeUrl = (value: string): boolean => {
  const bare = value.replace(CONTROL, "");
  return bare.startsWith("#") || safeSrc(value);
};

// oxlint-disable-next-line no-control-regex -- a quote, a backslash or a control character cannot sit inside the quoted form
const UNQUOTABLE = /["\\\u0000-\u001f]/u;

const URL_TOKEN = /url\s*\((?:\s*"([^"]*)"\s*\)|\s*'([^']*)'\s*\)|\s*([^'"()\s]*)\s*\))?/giu;

/** Paint and clip values may point at a shape of the same graphic only. */
const safePaint = (value: string): boolean => {
  const css = unescapeCss(value);
  return !/url\s*\(/iu.test(css) || /^\s*url\(\s*['"]?#[^)]*\)\s*$/iu.test(css);
};

const VERBS = [/@import[^;]*;?/giu, /expression\s*\(|javascript:|-moz-binding|behavior\s*:/giu];

/** CSS without the parts that load or run something. */
export const cleanCss = (css: string): string => {
  let current = css;
  // A word cut out can join its neighbours into the same word, and a decoded `\\` or `\5c ` is a
  // new backslash that starts a new escape, so decode and cut again until nothing changes.
  for (let round = 0; round < 16; round += 1) {
    const before = current;
    current = unescapeCss(current).replace(/\\$/u, "");
    for (const verb of VERBS) {
      current = current.replace(verb, "");
    }
    // `image-set()` loads the strings in it: the whole call goes, and an unclosed one is made invalid.
    current = current
      .replace(/(?:-webkit-)?image-set\s*\((?:[^()]|\([^()]*\))*\)/giu, "none")
      .replace(/(?:-webkit-)?image-set\s*\(/giu, "invalid(");
    current = current.replace(
      URL_TOKEN,
      (_token, double?: string, single?: string, bare?: string) => {
        const value = double ?? single ?? bare;
        if (value === undefined) {
          // `url(` with no closing form the check can read: the declaration is dropped.
          return "invalid(";
        }
        return safeUrl(value) && !UNQUOTABLE.test(value) ? `url("${value}")` : "none";
      },
    );
    if (current === before) {
      return current;
    }
  }
  return "";
};

const keepAttribute = (tag: string, svg: boolean, name: string, value: string): boolean => {
  const key = svg ? name : name.toLowerCase();
  if (GLOBAL_ATTR.test(key.toLowerCase())) {
    return true;
  }
  if (svg && SVG_ATTR.test(key)) {
    return !PAINT.has(key) || safePaint(value);
  }
  if (BY_TAG[tag]?.has(key.toLowerCase()) !== true) {
    return false;
  }
  if (key === "href") {
    return tag === "use" ? value.trim().startsWith("#") : safeHref(value);
  }
  return key !== "src" || safeSrc(value);
};

const copyAttributes = (from: Element, to: Element, tag: string, svg: boolean): void => {
  for (const attribute of Array.from(from.attributes)) {
    const { name, value } = attribute;
    if (name.toLowerCase() === "style") {
      to.setAttribute("style", cleanCss(value));
    } else if (keepAttribute(tag, svg, name, value)) {
      to.setAttribute(name, value);
    }
  }
  if (tag === "a") {
    to.setAttribute("rel", "noopener noreferrer");
  }
};

const rebuild = (from: Node, doc: Document, into: Node): void => {
  for (const child of Array.from(from.childNodes)) {
    if (child.nodeType === 3) {
      into.appendChild(doc.createTextNode(child.textContent ?? ""));
    } else if (child instanceof Element) {
      keep(child, doc, into);
    }
  }
};

const keep = (el: Element, doc: Document, into: Node): void => {
  const tag = el.localName.toLowerCase();
  if (DROP.has(tag)) {
    return;
  }
  if (tag === "style") {
    const style = doc.createElement("style");
    style.textContent = cleanCss(el.textContent ?? "");
    into.appendChild(style);
    return;
  }
  const svg = el.namespaceURI === SVG_NS;
  if (!(svg ? SVG_TAGS : HTML_TAGS).has(tag)) {
    // An unknown element or a form: its words stay, the element goes.
    rebuild(el, doc, into);
    return;
  }
  const out = doc.createElementNS(svg ? SVG_NS : HTML_NS, el.localName);
  copyAttributes(el, out, tag, svg);
  rebuild(el, doc, out);
  into.appendChild(out);
};

/** The clean nodes of a board's HTML, ready to go into a shadow root. */
export const sanitizeBoard = (html: string, doc: Document = document): DocumentFragment => {
  const parsed = new DOMParser().parseFromString("<!doctype html><body></body>", "text/html");
  parsed.body.innerHTML = html;
  const fragment = doc.createDocumentFragment();
  rebuild(parsed.body, doc, fragment);
  return fragment;
};
