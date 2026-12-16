/// <reference lib="dom" />
/**
 * `sanitizeDocHtml`: reduce a saved document to what a document holds, before it goes into the page.
 * `project/doc.html` is a file of the artifact, and anyone who can write the artifact can write it,
 * so the saved text is data, not markup to trust. This is an allowlist: every kept element is
 * rebuilt from scratch with a short list of attributes, so a `<style>`, a frame, a script, an event
 * handler (`on*`), a `javascript:` address or an unknown element cannot get through.
 *
 * What a document may hold beyond text: pictures and video from `img/` and `media/` of the same
 * artifact, and the play button of a YouTube or Vimeo embed with a well-formed id. The frame itself
 * is never saved; the controller makes it when the reader presses the button.
 *
 * The HTML is parsed by `DOMParser`, which makes an inert document: nothing runs and nothing
 * loads while it is read.
 */
import { embedButtonHtml } from "./dom.ts";
import { isEmbedId, type EmbedService } from "./embed.ts";

const KEEP = new Set(
  "H1 H2 H3 P UL OL LI BLOCKQUOTE PRE CODE TABLE THEAD TBODY TR TH TD B I U S A BR HR FIGCAPTION FIGURE IMG VIDEO".split(
    " ",
  ),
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
  /^(SCRIPT|STYLE|META|LINK|TITLE|HEAD|BASE|IFRAME|OBJECT|EMBED|SVG|MATH|NOSCRIPT|TEMPLATE|BUTTON|INPUT|SELECT|TEXTAREA|PICTURE|SOURCE|TRACK|AUDIO|CANVAS|FORM|FRAME|FRAMESET|APPLET)$/iu;
const BLOCK = "p,div,h1,h2,h3,h4,h5,h6,ul,ol,table,pre,blockquote,hr,figure";
const SAFE_HREF = /^(https?|mailto):/iu;
const NUMERIC_OR_DONE = /^(\d*|done)$/u;
/** A file of this artifact: a picture or a video, by a plain relative path. */
const MEDIA_PATH = /^(img|media)\/[A-Za-z0-9._/-]+$/u;
const FIGURE_CLASSES = new Set([
  "media",
  "media-embed",
  "size-small",
  "size-medium",
  "size-wide",
  "align-left",
  "align-right",
]);

const mediaPath = (value: string | null): string | undefined => {
  const path = (value ?? "").trim();
  return MEDIA_PATH.test(path) && !path.includes("..") ? path : undefined;
};

const serviceOf = (value: string | null): EmbedService | undefined =>
  value === "youtube" || value === "vimeo" ? value : undefined;

const figureClasses = (figure: Element, extra: ReadonlyArray<string>): string =>
  Array.from(new Set([...Array.from(figure.classList), ...extra]))
    .filter((name) => FIGURE_CLASSES.has(name))
    .join(" ");

/** The tag that a saved element becomes. An empty string unwraps it. */
const tagFor = (element: Element): string => {
  const swapped = SWAP[element.tagName] ?? element.tagName;
  const tag = swapped === "DIV" && element.querySelector(BLOCK) === null ? "P" : swapped;
  if (tag === "A" && !SAFE_HREF.test((element.getAttribute("href") ?? "").trim())) {
    return "";
  }
  return KEEP.has(tag) ? tag : "";
};

/** A figcaption as a clean element: its inline content is walked, the rest is dropped. */
const captionOf = (figure: Element): Element | undefined => {
  const caption = Array.from(figure.children).find((child) => child.tagName === "FIGCAPTION");
  if (caption === undefined) {
    return undefined;
  }
  const clean = caption.ownerDocument.createElement("figcaption");
  clean.append(...walk(caption).childNodes);
  return clean;
};

/** A valid embed becomes its play button again; anything else is nothing. */
const embedFigure = (figure: Element): Element | undefined => {
  const service = serviceOf(figure.getAttribute("data-embed"));
  const id = figure.getAttribute("data-id") ?? "";
  if (service === undefined || !isEmbedId(service, id)) {
    return undefined;
  }
  const owner = figure.ownerDocument;
  const clean = owner.createElement("figure");
  clean.className = figureClasses(figure, ["media-embed"]);
  clean.setAttribute("data-embed", service);
  clean.setAttribute("data-id", id);
  const button = owner.createElement("button");
  button.type = "button";
  button.className = "embed-button";
  button.innerHTML = embedButtonHtml(service);
  clean.append(button);
  const caption = captionOf(figure);
  if (caption !== undefined) {
    clean.append(caption);
  }
  return clean;
};

/** A picture or a video with a path of this artifact; otherwise nothing. */
const mediaElement = (element: Element, tag: "IMG" | "VIDEO"): Element | undefined => {
  const src = mediaPath(element.getAttribute("src"));
  if (src === undefined) {
    return undefined;
  }
  const clean = element.ownerDocument.createElement(tag);
  clean.setAttribute("src", src);
  if (tag === "IMG") {
    const alt = element.getAttribute("alt");
    if (alt !== null) {
      clean.setAttribute("alt", alt);
    }
  } else {
    clean.setAttribute("controls", "");
    clean.setAttribute("preload", "metadata");
    clean.setAttribute("playsinline", "");
  }
  return clean;
};

/** Rebuild one kept element. `undefined` removes it, and its contents with it. */
const rebuild = (child: Element, tag: string): Element | undefined => {
  if (tag === "IMG" || tag === "VIDEO") {
    return mediaElement(child, tag);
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
  if (tag === "FIGURE") {
    clean.className = figureClasses(child, []);
    clean.append(...child.childNodes);
    // A figure that holds no picture and no video is nothing.
    return clean.querySelector("img,video") === null ? undefined : clean;
  }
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
    if (child.tagName === "FIGURE" && child.hasAttribute("data-embed")) {
      const embed = embedFigure(child);
      if (embed === undefined) {
        child.remove();
      } else {
        child.replaceWith(embed);
      }
      continue;
    }
    if (DROP.test(child.tagName)) {
      child.remove();
      continue;
    }
    walk(child);
    const tag = tagFor(child);
    if (tag === "") {
      child.replaceWith(...child.childNodes);
      continue;
    }
    const clean = rebuild(child, tag);
    if (clean === undefined) {
      child.remove();
    } else {
      child.replaceWith(clean);
    }
  }
  return node;
};

/** The document HTML for a saved document: only what a document holds. */
export const sanitizeDocHtml = (html: string): string =>
  walk(new DOMParser().parseFromString(html, "text/html").body).innerHTML;
