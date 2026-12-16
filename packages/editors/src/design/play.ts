/// <reference lib="dom" />
/**
 * Play: one board at a time on a dark stage, scaled to fit. A viewer may play. A link in a board
 * that names another board goes to it, and ↩ goes back along the way that was taken; a link to the
 * web opens through the bridge; any other link flashes the links of the board so the reader sees
 * what can be followed.
 */
import { Effect, Predicate } from "effect";
import { make, on } from "./dom.ts";
import { stemOf } from "./schema.ts";

export interface PlayerOptions {
  /** Where the player is added. */
  readonly parent: HTMLElement;
  /** The boards in the order they play, by name, with the label of each. */
  readonly boards: () => ReadonlyArray<{
    readonly name: string;
    readonly title: string;
    readonly w: number;
    readonly h: number;
  }>;
  /** The nodes of a board as drawn, to be copied onto the stage. */
  readonly nodes: (name: string) => ReadonlyArray<Node>;
  readonly openLink: (url: string) => void;
  /** A deck plays full screen. */
  readonly deck: boolean;
  readonly changed: (playing: boolean) => void;
}

export interface Player {
  readonly start: (name?: string) => void;
  readonly stop: () => void;
  readonly playing: () => boolean;
  /** Take a key while playing. `true` when it was used. */
  readonly key: (event: KeyboardEvent) => boolean;
  readonly dispose: () => void;
}

const HINT_STYLE = ":host(.hint) a[href]{outline:2px dashed currentColor;outline-offset:2px}";
const SWIPE = 60;
const FLASH_MS = 700;
const WEB = /^https?:\/\//iu;

/** Run a browser call that may be missing or may refuse; the player never waits on it. */
const attempt = (target: object, method: string): void => {
  const fn: unknown = Reflect.get(target, method);
  if (Predicate.isFunction(fn)) {
    Effect.runFork(
      Effect.tryPromise(() => Promise.resolve(Reflect.apply(fn, target, []))).pipe(Effect.ignore),
    );
  }
};

/** The name a link of a board points at, when it is a board of this canvas. */
export const linkTarget = (
  href: string,
  boards: ReadonlyArray<{ readonly name: string }>,
): string | undefined => {
  const wanted = stemOf(href.replace(/^[#./]+/u, ""));
  return boards.find((board) => stemOf(board.name) === wanted)?.name;
};

export const createPlayer = (options: PlayerOptions): Player => {
  const doc = options.parent.ownerDocument;
  const close = make(doc, "button", { id: "p-close", type: "button", "aria-label": "Stop" }, "✕");
  const back = make(doc, "button", { id: "p-back", type: "button", "aria-label": "Back" }, "↩");
  const title = make(doc, "span", { id: "p-title" });
  const prev = make(doc, "button", { id: "p-prev", type: "button", "aria-label": "Previous" }, "‹");
  const count = make(doc, "span", { id: "p-count" });
  const next = make(doc, "button", { id: "p-next", type: "button", "aria-label": "Next" }, "›");
  const hud = make(doc, "div", { id: "phud" }, close, back, title, prev, count, next);
  const stage = make(doc, "div", { id: "stage" });
  const player = make(doc, "div", { id: "player", hidden: true }, hud, stage);
  options.parent.appendChild(player);

  let trail: ReadonlyArray<string> = [];
  let frame: HTMLElement | undefined;
  let flash: ReturnType<typeof setTimeout> | undefined;

  const current = (): string | undefined => trail.at(-1);

  const place = (): void => {
    const name = current();
    const board = options.boards().find((entry) => entry.name === name);
    if (frame === undefined || board === undefined) {
      return;
    }
    const view = doc.defaultView;
    const width = stage.clientWidth || view?.innerWidth || board.w;
    const height = stage.clientHeight || view?.innerHeight || board.h;
    const pad = (view?.innerWidth ?? 1024) <= 720 ? 0 : 32;
    const k = Math.min((width - 2 * pad) / board.w, (height - 2 * pad) / board.h);
    frame.style.width = `${board.w}px`;
    frame.style.height = `${board.h}px`;
    frame.style.left = `${(width - board.w * k) / 2}px`;
    frame.style.top = `${(height - board.h * k) / 2}px`;
    frame.style.transform = `scale(${k})`;
    frame.style.transformOrigin = "0 0";
  };

  const resolve = (href: string): string | undefined => linkTarget(href, options.boards());

  const onLink = (event: Event): void => {
    const path = event.composedPath();
    const anchor = path.find(
      (node): node is HTMLAnchorElement => node instanceof Element && node.matches("a[href]"),
    );
    if (anchor === undefined) {
      return;
    }
    event.preventDefault();
    const href = anchor.getAttribute("href") ?? "";
    const target = resolve(href);
    if (target !== undefined) {
      show([...trail, target]);
    } else if (WEB.test(href)) {
      options.openLink(href);
    } else {
      frame?.classList.add("hint");
      clearTimeout(flash);
      flash = setTimeout(() => frame?.classList.remove("hint"), FLASH_MS);
    }
  };

  const show = (names: ReadonlyArray<string>): void => {
    const name = names.at(-1);
    const boards = options.boards();
    const board = boards.find((entry) => entry.name === name);
    if (name === undefined || board === undefined) {
      return;
    }
    trail = names;
    const holder = make(doc, "div", { class: "frame" });
    holder.style.position = "absolute";
    const root = holder.attachShadow({ mode: "open" });
    for (const node of options.nodes(name)) {
      root.appendChild(node.cloneNode(true));
    }
    for (const el of Array.from(root.querySelectorAll("[contenteditable]"))) {
      el.removeAttribute("contenteditable");
    }
    const hint = make(doc, "style", {}, HINT_STYLE);
    root.appendChild(hint);
    root.addEventListener("click", onLink);
    stage.replaceChildren(holder);
    frame = holder;
    title.textContent = board.title;
    count.textContent = `${boards.findIndex((entry) => entry.name === name) + 1} / ${boards.length}`;
    back.disabled = names.length < 2;
    place();
  };

  const step = (delta: number): void => {
    const boards = options.boards();
    const at = boards.findIndex((entry) => entry.name === current());
    const target = boards[at + delta];
    if (target !== undefined) {
      show([target.name]);
    }
  };

  const goBack = (): void => {
    if (trail.length > 1) {
      show(trail.slice(0, -1));
    }
  };

  const playing = (): boolean => !player.hidden;

  const stop = (): void => {
    if (!playing()) {
      return;
    }
    player.hidden = true;
    stage.replaceChildren();
    frame = undefined;
    trail = [];
    if (doc.fullscreenElement === player) {
      attempt(doc, "exitFullscreen");
    }
    options.changed(false);
  };

  const start = (name?: string): void => {
    const first = name ?? options.boards()[0]?.name;
    if (first === undefined) {
      return;
    }
    player.hidden = false;
    options.changed(true);
    show([first]);
    if (options.deck) {
      attempt(player, "requestFullscreen");
    }
  };

  on(close, "click", stop);
  on(back, "click", goBack);
  on(prev, "click", () => step(-1));
  on(next, "click", () => step(1));

  let origin: { readonly x: number; readonly y: number } | undefined;
  on(stage, "pointerdown", (event) => {
    origin = { x: event.clientX, y: event.clientY };
  });
  on(stage, "pointerup", (event) => {
    if (origin === undefined) {
      return;
    }
    const dx = event.clientX - origin.x;
    const dy = event.clientY - origin.y;
    origin = undefined;
    if (Math.abs(dx) > SWIPE && Math.abs(dx) > Math.abs(dy)) {
      step(dx < 0 ? 1 : -1);
    }
  });
  const view = doc.defaultView;
  view?.addEventListener("resize", place);

  const FORWARD = new Set(["ArrowRight", "ArrowDown", "PageDown", " "]);
  const BACKWARD = new Set(["ArrowLeft", "ArrowUp", "PageUp"]);

  return {
    start,
    stop,
    playing,
    key: (event) => {
      if (!playing()) {
        return false;
      }
      if (event.key === "Escape") {
        stop();
      } else if (event.key === "Backspace") {
        goBack();
      } else if (FORWARD.has(event.key)) {
        step(1);
      } else if (BACKWARD.has(event.key)) {
        step(-1);
      } else {
        return false;
      }
      event.preventDefault();
      return true;
    },
    dispose: () => {
      clearTimeout(flash);
      view?.removeEventListener("resize", place);
      player.remove();
    },
  };
};
