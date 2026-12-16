/// <reference lib="dom" />
/**
 * One board on the canvas: a frame with a label and a resize handle around a shadow root that holds
 * the board's HTML. The shadow root keeps the board's CSS from reaching the editor and the
 * editor's from reaching the board. A saved board is a fragment, or the `<x-dc>` form of an agent's
 * `.dc.html`, with its `<helmet>` CSS; the text around the part that is edited is kept as it was.
 */
import { sanitizeBoard } from "./sanitize.ts";
import { type Board } from "./schema.ts";

/** What the board stands on until its own CSS says otherwise. It goes first, so the board wins. */
export const BASE =
  ":host{display:block;background:var(--card);color:var(--foreground);font:16px/1.4 var(--pb-font, system-ui, sans-serif);text-align:left;overflow:hidden}";

const SPLIT = /^([\s\S]*?<x-dc>)([\s\S]*)(<\/x-dc>[\s\S]*)$/iu;
const HELMET = /^\s*<helmet>([\s\S]*?)<\/helmet>/iu;

export interface BoardParts {
  /** The text before the part that is edited. */
  readonly pre: string;
  readonly helmet: string;
  readonly inner: string;
  /** The text after it. */
  readonly post: string;
}

/** Cut a board file into the text around the body, the helmet and the body. */
export const splitBoard = (html: string): BoardParts => {
  const wrapped = SPLIT.exec(html);
  if (wrapped === null) {
    return { pre: "", helmet: "", inner: html, post: "" };
  }
  const head = HELMET.exec(wrapped[2] ?? "");
  const inner = wrapped[2] ?? "";
  return {
    pre: (wrapped[1] ?? "") + (head?.[0] ?? ""),
    helmet: head?.[1] ?? "",
    inner: head === null ? inner : inner.slice(head[0].length),
    post: wrapped[3] ?? "",
  };
};

const BODY_RULE = /(^|[\s,}])body(?=[\s,{.:])/gu;

export interface Artboard {
  /** The frame: placed on the canvas, holds the label, the surface and the handle. */
  readonly wrap: HTMLElement;
  /** The shadow host of the board's HTML. */
  readonly surface: HTMLElement;
  readonly root: ShadowRoot;
  readonly label: HTMLElement;
  readonly handle: HTMLElement;
  readonly name: string;
  /** The text the board was last drawn from, or last written out. */
  text: () => string;
  /** Draw `html` into the board. A text the board already shows is left alone. */
  mount: (html: string) => void;
  /** The board's HTML as it stands now: the text around the body kept, the editor's marks left out. */
  serialize: () => string;
  /** Take the text as the one on show without drawing it, after a serialize. */
  adopt: (html: string) => void;
  place: (board: Board, zoom: number, tiny: number) => void;
}

export const createArtboard = (name: string, parent: HTMLElement): Artboard => {
  const doc = parent.ownerDocument;
  const wrap = doc.createElement("div");
  wrap.className = "board";
  wrap.dataset["name"] = name;
  const label = doc.createElement("div");
  label.className = "label";
  const surface = doc.createElement("div");
  surface.className = "surface";
  const handle = doc.createElement("div");
  handle.className = "handle";
  wrap.append(label, surface, handle);
  parent.appendChild(wrap);
  const root = surface.attachShadow({ mode: "open" });

  let shown: string | undefined;
  let parts: BoardParts = splitBoard("");

  const mount = (html: string): void => {
    if (html === shown) {
      return;
    }
    shown = html;
    parts = splitBoard(html);
    root.replaceChildren();
    const base = doc.createElement("style");
    base.setAttribute("data-fixed", "");
    base.textContent = BASE;
    root.appendChild(base);
    if (parts.helmet !== "") {
      const fixed = doc.createElement("span");
      fixed.setAttribute("data-fixed", "");
      fixed.hidden = true;
      const clean = sanitizeBoard(parts.helmet, doc);
      for (const style of Array.from(clean.querySelectorAll("style"))) {
        style.textContent = (style.textContent ?? "").replace(BODY_RULE, "$1:host");
      }
      fixed.appendChild(clean);
      root.appendChild(fixed);
    }
    root.appendChild(sanitizeBoard(parts.inner, doc));
  };

  const serialize = (): string => {
    const holder = doc.createElement("div");
    // Text between and before the elements is part of the board, so every node goes, not only elements.
    for (const child of Array.from(root.childNodes)) {
      if (!(child instanceof Element && child.hasAttribute("data-fixed"))) {
        holder.appendChild(child.cloneNode(true));
      }
    }
    for (const el of Array.from(holder.querySelectorAll("[contenteditable]"))) {
      el.removeAttribute("contenteditable");
    }
    return parts.pre + holder.innerHTML + parts.post;
  };

  return {
    wrap,
    surface,
    root,
    label,
    handle,
    name,
    text: () => shown ?? "",
    mount,
    serialize,
    adopt: (html) => {
      shown = html;
    },
    place: (board, zoom, tiny) => {
      wrap.style.left = `${board.x}px`;
      wrap.style.top = `${board.y}px`;
      wrap.style.width = `${board.w}px`;
      wrap.style.height = `${board.h}px`;
      label.textContent = board.title ?? name.replace(/(?:\.dc)?\.html$/u, "");
      wrap.classList.toggle("tiny", board.w * zoom < tiny);
    },
  };
};
