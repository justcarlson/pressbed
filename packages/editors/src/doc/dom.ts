/// <reference lib="dom" />
/**
 * DOM helpers for the `doc` editor: the saved form of the page, the caret as a count of
 * characters, and a point-to-range lookup that works in every engine.
 */
import { escapeHtml } from "./markdown.ts";

export { escapeHtml };

/** The embed play button text, as saved. */
export const embedButtonHtml = (service: string): string => {
  const label = service === "vimeo" ? "Vimeo" : "YouTube";
  return `<b>▶</b><small>Play on ${label}<br>Loads from ${label} only when you choose.</small>`;
};

/**
 * What is saved is what the browser holds, less what it only needs while someone types: a loaded
 * frame goes back to its play button, the selection mark goes, and the odd spaces that the browser
 * leaves around a mark are made plain.
 */
export const readDocHtml = (root: HTMLElement): string => {
  const copy = root.cloneNode(true);
  if (!(copy instanceof HTMLElement)) {
    return root.innerHTML;
  }
  for (const figure of copy.querySelectorAll<HTMLElement>("figure[data-embed]")) {
    const button = root.ownerDocument.createElement("button");
    button.type = "button";
    button.className = "embed-button";
    button.innerHTML = embedButtonHtml(figure.dataset["embed"] ?? "youtube");
    figure.replaceChildren(button);
  }
  for (const frame of copy.querySelectorAll("iframe")) {
    frame.remove();
  }
  for (const marked of copy.querySelectorAll(".media-selected")) {
    marked.classList.remove("media-selected");
  }
  return copy.innerHTML
    .replace(/<(\/?)strike>/gu, "<$1s>")
    .replace(/\u200b/gu, "")
    .replace(/&nbsp;(?=<(b|i|code)>)|(?<=<\/(b|i|code)>)&nbsp;(?=[^\s&<])/gu, " ");
};

/** The text of the first title in a saved document, tags removed. */
export const headingOf = (html: string): string =>
  (/<h1[^>]*>([\s\S]*?)<\/h1>/u.exec(html)?.[1] ?? "")
    .replace(/<[^>]*>/gu, "")
    .replace(/&#(\d+);/gu, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/gu, "&")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&nbsp;/gu, " ")
    .trim()
    .slice(0, 120);

/** The caret, as the count of characters before it. `-1` when it is not in `root`. */
export const caretAt = (root: HTMLElement): number => {
  const selection = root.ownerDocument.getSelection();
  const anchor = selection?.anchorNode;
  if (selection === null || selection === undefined || selection.rangeCount === 0) {
    return -1;
  }
  if (anchor === null || anchor === undefined || !root.contains(anchor)) {
    return -1;
  }
  const range = root.ownerDocument.createRange();
  range.selectNodeContents(root);
  range.setEnd(anchor, selection.anchorOffset);
  return range.toString().length;
};

/** Put the caret `count` characters into `root`. A negative count leaves it alone. */
export const caretTo = (root: HTMLElement, count: number): void => {
  if (count < 0) {
    return;
  }
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let left = count;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (left <= length) {
      root.ownerDocument.getSelection()?.collapse(node, left);
      return;
    }
    left -= length;
  }
};

/** The parts of a `Document` that `rangeFromPoint` uses. A test hands in a stand-in. */
export interface PointDocument {
  readonly caretPositionFromPoint?:
    | ((x: number, y: number) => { readonly offsetNode: Node; readonly offset: number } | null)
    | undefined;
  readonly caretRangeFromPoint?: ((x: number, y: number) => Range | null) | undefined;
  readonly createRange: () => Range;
}

/**
 * The range at a screen point. Firefox has `caretPositionFromPoint` only, and older WebKit and
 * Blink have `caretRangeFromPoint` only, so the lookup tries the standard one first and falls back.
 */
export const rangeFromPoint = (doc: PointDocument, x: number, y: number): Range | null => {
  const position = doc.caretPositionFromPoint?.(x, y) ?? null;
  if (position !== null) {
    const range = doc.createRange();
    range.setStart(position.offsetNode, position.offset);
    range.collapse(true);
    return range;
  }
  return doc.caretRangeFromPoint?.(x, y) ?? null;
};

/** The nearest element of a kind around a node, still inside `root` and not `root` itself. */
export const closestWithin = (
  root: HTMLElement,
  node: Node | null | undefined,
  selector: string,
): Element | null => {
  if (node === null || node === undefined) {
    return null;
  }
  const start = node.nodeType === 1 ? node : node.parentElement;
  const found = start instanceof Element ? start.closest(selector) : null;
  return found !== null && found !== root && root.contains(found) ? found : null;
};
