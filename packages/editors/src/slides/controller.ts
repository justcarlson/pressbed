/// <reference lib="dom" />
/**
 * The `slides` surface: a strip of slides, one 1280 × 720 stage that scales to fit, the speaker
 * notes, and the present mode. It draws a `Deck` and reports what the user changes; it never saves.
 * The saved text of a slide is data, so every slide goes through `sanitizeSlideHtml` before it
 * reaches the page, and a user's text only ever goes in as text.
 *
 * `canEdit === false` blocks every change: no editing mode on the stage, no notes, no buttons, no
 * keys. Looking (select a slide, present) stays.
 */
import { Effect } from "effect";
import {
  type Deck,
  SLIDE_H,
  SLIDE_W,
  addSlide,
  deleteSlide,
  duplicateSlide,
  moveSlide,
  setNotes,
  setSlideHtml,
} from "./deck.ts";
import { sanitizeSlideHtml } from "./sanitize.ts";

export type SlidesAction =
  | "add"
  | "duplicate"
  | "delete"
  | "earlier"
  | "later"
  | "present"
  | "stop"
  | "undo"
  | "redo";

export interface SlidesReflect {
  readonly canEdit: boolean;
  readonly count: number;
  /** The selected slide, from 0. */
  readonly index: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly playing: boolean;
}

export interface SlidesOptions {
  readonly canEdit: boolean;
  readonly deck: Deck;
  /** The user changed the deck. The session sends it to the sync machine. */
  readonly edit: (deck: Deck) => void;
  readonly undo: () => void;
  readonly redo: () => void;
  /** What the history can do now. */
  readonly history: () => { readonly canUndo: boolean; readonly canRedo: boolean };
  readonly report: (state: SlidesReflect) => void;
}

export interface SlidesController {
  readonly act: (action: SlidesAction) => void;
  /** Show the deck the machine holds. A selected slide that is gone moves the selection to its neighbour. */
  readonly replace: (deck: Deck) => void;
  readonly setCanEdit: (canEdit: boolean) => void;
  /** Counts the edits made on the surface: a redraw waits when the count moved while it was asked for. */
  readonly seq: () => number;
  readonly select: (index: number) => void;
  readonly refresh: () => void;
  /** The element the capture helper shoots: the selected slide, never the player. */
  readonly target: () => Element;
  /** The slide count, for the capture helper. */
  readonly count: () => number;
  /** Select slide `index` for the capture helper. The selection comes back when capture goes quiet. */
  readonly show: (index: number) => void;
  readonly dispose: () => void;
}

/** A swipe must move more than this many pixels. */
export const SWIPE_PX = 60;
/** How long the page waits after the last capture call before the selection comes back. */
export const SHOT_HOLD_MS = 1500;

const PAD = 32;
const TYPING = new Set(["INPUT", "TEXTAREA", "SELECT"]);
const FORWARD = new Set(["ArrowRight", "ArrowDown", "PageDown", " ", "Spacebar"]);
const BACKWARD = new Set(["ArrowLeft", "ArrowUp", "PageUp"]);

const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  (TYPING.has(target.tagName) ||
    target.isContentEditable ||
    target.getAttribute("contenteditable") === "true");

const make = <K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Readonly<Record<string, string>> = {},
): HTMLElementTagNameMap[K] => {
  const node = doc.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    node.setAttribute(name, value);
  }
  return node;
};

/** The scale that fits a 1280 × 720 slide in a box, never above 1. */
export const fitScale = (width: number, height: number, pad: number): number =>
  Math.max(0.05, Math.min(1, (width - pad) / SLIDE_W, (height - pad) / SLIDE_H));

export const mountSlides = (host: HTMLElement, options: SlidesOptions): SlidesController => {
  const doc = host.ownerDocument;
  const view = doc.defaultView ?? window;
  const state = {
    deck: options.deck,
    canEdit: options.canEdit,
    name: options.deck.order[0] ?? "",
    playing: false,
    index: 0,
    trail: [] as Array<number>,
    seq: 0,
    restoreTo: undefined as string | undefined,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    fullscreen: false,
  };

  // ---- the page

  const app = make(doc, "div", { id: "slides-app", class: "slides-app" });
  const strip = make(doc, "nav", { id: "strip", "aria-label": "Slides" });
  const wrap = make(doc, "main", { id: "stage-wrap" });
  const scaler = make(doc, "div", { id: "scaler" });
  const slide = make(doc, "div", { id: "slide", class: "slide" });
  const notes = make(doc, "textarea", {
    id: "notes",
    "aria-label": "Speaker notes",
    placeholder: "Speaker notes",
  });
  const player = make(doc, "div", {
    id: "player",
    role: "dialog",
    "aria-label": "Presenting",
    hidden: "",
  });
  const hud = make(doc, "div", { id: "phud" });
  const title = make(doc, "span", { id: "p-title" });
  const count = make(doc, "span", { id: "p-count", "aria-live": "polite" });
  // A phone has no Escape key: the player needs a control that ends it.
  const exit = make(doc, "button", {
    type: "button",
    id: "p-exit",
    "aria-label": "Exit presentation",
  });
  exit.textContent = "Exit";
  const stage = make(doc, "div", { id: "stage" });
  const pscaler = make(doc, "div", { id: "pscaler" });
  const pslide = make(doc, "div", { id: "pslide", class: "slide" });
  scaler.append(slide);
  wrap.append(scaler);
  hud.append(title, count, exit);
  pscaler.append(pslide);
  stage.append(pscaler);
  player.append(hud, stage);
  app.append(strip, wrap, notes, player);
  host.append(app);

  // ---- drawing

  const names = (): ReadonlyArray<string> => state.deck.order;
  const indexOfName = (name: string): number => Math.max(0, names().indexOf(name));
  const clean = (name: string): string => sanitizeSlideHtml(state.deck.slides[name] ?? "");

  const reflect = (): void => {
    options.report({
      canEdit: state.canEdit,
      count: names().length,
      index: indexOfName(state.name),
      playing: state.playing,
      ...options.history(),
    });
  };

  const fitStage = (): void => {
    app.classList.toggle("phone", view.innerWidth > 0 && view.innerWidth <= 720);
    const width = wrap.clientWidth > 0 ? wrap.clientWidth : view.innerWidth;
    const height = wrap.clientHeight > 0 ? wrap.clientHeight : view.innerHeight;
    const scale = fitScale(width, height, PAD);
    scaler.style.transform = `scale(${scale})`;
    scaler.style.left = `${Math.max(0, (width - SLIDE_W * scale) / 2)}px`;
    scaler.style.top = `${Math.max(0, (height - SLIDE_H * scale) / 2)}px`;
  };

  const fitPlayer = (): void => {
    const width = stage.clientWidth > 0 ? stage.clientWidth : view.innerWidth;
    const height = stage.clientHeight > 0 ? stage.clientHeight : Math.max(0, view.innerHeight - 40);
    const scale = Math.max(0.05, Math.min(width / SLIDE_W, height / SLIDE_H));
    pscaler.style.transform = `scale(${scale})`;
    pscaler.style.left = `${Math.max(0, (width - SLIDE_W * scale) / 2)}px`;
    pscaler.style.top = `${Math.max(0, (height - SLIDE_H * scale) / 2)}px`;
  };

  const drawStrip = (): void => {
    strip.replaceChildren(
      ...names().map((name, index) => {
        const thumb = make(doc, "button", {
          type: "button",
          class: "thumb",
          "data-name": name,
          "aria-label": `Slide ${index + 1}`,
          "aria-current": name === state.name ? "true" : "false",
        });
        const face = make(doc, "div", { class: "thumb-slide" });
        face.innerHTML = clean(name);
        const number = make(doc, "span", { class: "thumb-num" });
        number.textContent = String(index + 1);
        thumb.append(face, number);
        return thumb;
      }),
    );
  };

  const markCurrent = (): void => {
    for (const thumb of Array.from(strip.children)) {
      thumb.setAttribute(
        "aria-current",
        thumb.getAttribute("data-name") === state.name ? "true" : "false",
      );
    }
  };

  const drawStage = (): void => {
    slide.innerHTML = clean(state.name);
    slide.setAttribute("data-name", state.name);
    if (state.canEdit) {
      slide.setAttribute("contenteditable", "true");
      slide.setAttribute("spellcheck", "true");
    } else {
      slide.removeAttribute("contenteditable");
      slide.removeAttribute("spellcheck");
    }
    notes.value = state.deck.notes[state.name] ?? "";
    notes.readOnly = !state.canEdit;
    fitStage();
  };

  const drawPlayer = (): void => {
    const name = names()[state.index] ?? "";
    pslide.innerHTML = clean(name);
    count.textContent = `${state.index + 1} / ${names().length}`;
    title.textContent = state.deck.title;
    fitPlayer();
  };

  const selectName = (name: string): void => {
    if (!(name in state.deck.boards)) {
      return;
    }
    state.name = name;
    markCurrent();
    drawStage();
    reflect();
  };

  const select = (index: number): void => {
    const name = names()[Math.max(0, Math.min(names().length - 1, Math.trunc(index)))];
    if (name !== undefined) {
      selectName(name);
    }
  };

  // ---- editing

  /** The user changed the deck: tell the session, and keep the page as it is. */
  const commit = (next: Deck | undefined): boolean => {
    if (!state.canEdit || next === undefined) {
      return false;
    }
    state.deck = next;
    state.seq += 1;
    options.edit(next);
    return true;
  };

  const settle = (name: string): void => {
    drawStrip();
    selectName(name);
  };

  const onSlideInput = (): void => {
    const html = sanitizeSlideHtml(slide.innerHTML);
    if (commit(setSlideHtml(state.deck, state.name, html))) {
      const thumb = Array.from(strip.children).find(
        (child) => child.getAttribute("data-name") === state.name,
      );
      const face = thumb?.querySelector(".thumb-slide");
      if (face !== null && face !== undefined) {
        face.innerHTML = html;
      }
    }
    reflect();
  };

  const onNotesInput = (): void => {
    commit(setNotes(state.deck, state.name, notes.value));
  };

  /** Pasted and dropped markup never enters the stage: only its text does. */
  const onPaste = (event: ClipboardEvent): void => {
    event.preventDefault();
    if (!state.canEdit) {
      return;
    }
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (text !== "" && typeof doc.execCommand === "function") {
      doc.execCommand("insertText", false, text);
    }
  };
  const onDrop = (event: DragEvent): void => {
    event.preventDefault();
  };

  // ---- present

  /** Fullscreen is a request a page may be refused. A refusal changes nothing, so it is dropped. */
  const attempt = (run: () => Promise<void>): void => {
    void Effect.runPromise(Effect.tryPromise(run).pipe(Effect.ignore));
  };

  const exitFullscreen = (): void => {
    if (doc.fullscreenElement !== null && typeof doc.exitFullscreen === "function") {
      attempt(() => doc.exitFullscreen());
    }
  };

  const present = (): void => {
    if (state.playing || names().length === 0) {
      return;
    }
    state.playing = true;
    state.index = indexOfName(state.name);
    state.trail = [];
    player.hidden = false;
    const active = doc.activeElement;
    if (active instanceof HTMLElement) {
      active.blur();
    }
    drawPlayer();
    // A page may refuse fullscreen. The player is already showing, so a refusal changes nothing.
    if (typeof player.requestFullscreen === "function") {
      attempt(() => player.requestFullscreen());
    }
    reflect();
  };

  const stop = (): void => {
    if (!state.playing) {
      return;
    }
    state.playing = false;
    state.fullscreen = false;
    player.hidden = true;
    exitFullscreen();
    select(state.index);
  };

  const go = (to: number, remember: boolean): void => {
    const next = Math.max(0, Math.min(names().length - 1, to));
    if (next === state.index) {
      return;
    }
    if (remember) {
      state.trail.push(state.index);
    }
    state.index = next;
    drawPlayer();
  };

  const onPlayKey = (event: KeyboardEvent): void => {
    if (isTyping(event.target) || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    const key = event.key;
    // On the exit button the keys press the button; only Escape still acts here.
    if (event.target === exit && key !== "Escape") {
      return;
    }
    if (FORWARD.has(key)) {
      go(state.index + 1, true);
    } else if (BACKWARD.has(key)) {
      go(state.index - 1, true);
    } else if (key === "Home") {
      go(0, true);
    } else if (key === "End") {
      go(names().length - 1, true);
    } else if (key === "Backspace") {
      const back = state.trail.pop();
      if (back !== undefined) {
        go(back, false);
      }
    } else if (key === "Escape") {
      stop();
    } else {
      return;
    }
    event.preventDefault();
  };

  const onKey = (event: KeyboardEvent): void => {
    if (state.playing) {
      onPlayKey(event);
      return;
    }
    if (
      !state.canEdit ||
      !(event.ctrlKey || event.metaKey) ||
      event.altKey ||
      event.target === notes
    ) {
      return;
    }
    const key = event.key.toLowerCase();
    // The page keeps its own history, so the browser's does not also act on the stage.
    if (key === "z" && !event.shiftKey) {
      event.preventDefault();
      options.undo();
    } else if (key === "y" || (key === "z" && event.shiftKey)) {
      event.preventDefault();
      options.redo();
    }
  };

  // A swipe on the player: only the primary pointer counts, and it must move far enough.
  const swipe = { x: 0, active: false };
  const onDown = (event: PointerEvent): void => {
    if (event.isPrimary) {
      swipe.x = event.clientX;
      swipe.active = true;
    }
  };
  const onUp = (event: PointerEvent): void => {
    if (!event.isPrimary || !swipe.active) {
      return;
    }
    swipe.active = false;
    const dx = event.clientX - swipe.x;
    if (Math.abs(dx) > SWIPE_PX) {
      go(state.index + (dx < 0 ? 1 : -1), true);
    }
  };
  const onCancel = (): void => {
    swipe.active = false;
  };

  const onFullscreen = (): void => {
    if (doc.fullscreenElement === player) {
      state.fullscreen = true;
    } else if (state.fullscreen && state.playing) {
      // The browser left fullscreen (its own Escape): the presentation ends with it.
      stop();
    }
  };

  const onResize = (): void => {
    fitStage();
    if (state.playing) {
      fitPlayer();
    }
  };

  const onExit = (): void => {
    stop();
  };

  // The toolbar can wrap, or the player can open, after the first fit: the boxes change size with
  // no window resize, so the scale follows the boxes too.
  const observer =
    typeof view.ResizeObserver === "function" ? new view.ResizeObserver(onResize) : undefined;
  observer?.observe(wrap);
  observer?.observe(stage);

  // ---- the editor's own changes

  const act = (action: SlidesAction): void => {
    if (action === "present") {
      present();
      return;
    }
    if (action === "stop") {
      stop();
      return;
    }
    if (!state.canEdit || state.playing) {
      return;
    }
    if (action === "undo") {
      options.undo();
    } else if (action === "redo") {
      options.redo();
    } else if (action === "add") {
      const added = addSlide(state.deck, { after: state.name });
      if (commit(added.deck)) {
        settle(added.name);
      }
    } else if (action === "duplicate") {
      const copy = duplicateSlide(state.deck, state.name);
      if (copy !== undefined && commit(copy.deck)) {
        settle(copy.name);
      }
    } else if (action === "delete") {
      const at = indexOfName(state.name);
      const next = deleteSlide(state.deck, state.name);
      if (commit(next)) {
        settle(names()[Math.min(at, names().length - 1)] ?? "");
      }
    } else if (commit(moveSlide(state.deck, state.name, action === "earlier" ? -1 : 1))) {
      settle(state.name);
    }
  };

  const onStripClick = (event: MouseEvent): void => {
    const thumb = event.target instanceof Element ? event.target.closest(".thumb") : null;
    const name = thumb?.getAttribute("data-name");
    if (name !== null && name !== undefined) {
      selectName(name);
    }
  };

  // ---- what a capture helper may ask

  const endShot = (): void => {
    state.timer = undefined;
    doc.body.classList.remove("shooting");
    const back = state.restoreTo;
    state.restoreTo = undefined;
    if (back !== undefined) {
      selectName(back);
    }
  };
  const beginShot = (): void => {
    state.restoreTo ??= state.name;
    doc.body.classList.add("shooting");
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
    }
    state.timer = setTimeout(endShot, SHOT_HOLD_MS);
  };

  // ---- go

  drawStrip();
  drawStage();
  slide.addEventListener("input", onSlideInput);
  slide.addEventListener("paste", onPaste);
  slide.addEventListener("drop", onDrop);
  notes.addEventListener("input", onNotesInput);
  strip.addEventListener("click", onStripClick);
  doc.addEventListener("keydown", onKey);
  player.addEventListener("pointerdown", onDown);
  player.addEventListener("pointerup", onUp);
  player.addEventListener("pointercancel", onCancel);
  exit.addEventListener("click", onExit);
  doc.addEventListener("fullscreenchange", onFullscreen);
  view.addEventListener("resize", onResize);
  reflect();

  return {
    act,
    replace: (deck) => {
      state.deck = deck;
      const keep = deck.order.includes(state.name)
        ? state.name
        : (deck.order[Math.min(indexOfName(state.name), deck.order.length - 1)] ?? "");
      state.name = keep;
      drawStrip();
      drawStage();
      if (state.playing) {
        state.index = Math.min(state.index, deck.order.length - 1);
        drawPlayer();
      }
      reflect();
    },
    setCanEdit: (canEdit) => {
      if (canEdit !== state.canEdit) {
        state.canEdit = canEdit;
        drawStage();
        reflect();
      }
    },
    seq: () => state.seq,
    select,
    refresh: reflect,
    target: () => {
      beginShot();
      return slide;
    },
    count: () => names().length,
    show: (index) => {
      beginShot();
      select(index);
    },
    dispose: () => {
      if (state.timer !== undefined) {
        clearTimeout(state.timer);
      }
      doc.body.classList.remove("shooting");
      slide.removeEventListener("input", onSlideInput);
      slide.removeEventListener("paste", onPaste);
      slide.removeEventListener("drop", onDrop);
      notes.removeEventListener("input", onNotesInput);
      strip.removeEventListener("click", onStripClick);
      doc.removeEventListener("keydown", onKey);
      player.removeEventListener("pointerdown", onDown);
      player.removeEventListener("pointerup", onUp);
      player.removeEventListener("pointercancel", onCancel);
      exit.removeEventListener("click", onExit);
      observer?.disconnect();
      doc.removeEventListener("fullscreenchange", onFullscreen);
      view.removeEventListener("resize", onResize);
      app.remove();
    },
  };
};
