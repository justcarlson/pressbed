// @vitest-environment happy-dom
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import { Data, Effect } from "effect";
import {
  mountSlides,
  SHOT_HOLD_MS,
  type SlidesController,
  type SlidesReflect,
} from "../src/slides/controller.ts";
import { addSlide, setNotes, starterDeck, type Deck } from "../src/slides/deck.ts";
import { slidesEntryHtml } from "../src/slides/page.ts";

const withBodies = (deck: Deck, bodies: Readonly<Record<string, string>>): Deck => ({
  ...deck,
  slides: { ...deck.slides, ...bodies },
});

/** Two slides: "Slide" and "Slide-2". */
const twoSlides = (): Deck =>
  withBodies(addSlide(starterDeck("Talk")).deck, {
    Slide: "<h1>One</h1>",
    "Slide-2": "<h1>Two</h1>",
  });

interface Mounted {
  readonly host: HTMLElement;
  readonly controller: SlidesController;
  readonly edits: Array<Deck>;
  readonly reflects: Array<SlidesReflect>;
  readonly undo: () => void;
  readonly redo: () => void;
}

const mounted: Array<SlidesController> = [];
/** Undo what a test put on the page or the process. */
const cleanups: Array<() => void> = [];

class Denied extends Data.TaggedError("Denied")<{}> {}

const mount = (deck: Deck, canEdit = true): Mounted => {
  const host = document.createElement("div");
  document.body.append(host);
  const edits: Array<Deck> = [];
  const reflects: Array<SlidesReflect> = [];
  const undo = vi.fn<() => void>();
  const redo = vi.fn<() => void>();
  const controller = mountSlides(host, {
    canEdit,
    deck,
    edit: (next) => edits.push(next),
    undo,
    redo,
    history: () => ({ canUndo: false, canRedo: false }),
    report: (state) => reflects.push(state),
  });
  mounted.push(controller);
  return { host, controller, edits, reflects, undo, redo };
};

const $ = (host: HTMLElement, selector: string): HTMLElement => {
  const found = host.querySelector(selector);
  assert.instanceOf(found, HTMLElement, selector);
  return found;
};

const key = (name: string, init: KeyboardEventInit = {}, target: EventTarget = document): void => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, ...init }));
};

const counter = (host: HTMLElement): string => $(host, "#p-count").textContent ?? "";
const playing = (host: HTMLElement): boolean => !$(host, "#player").hidden;

const pointer = (target: HTMLElement, type: string, x: number, isPrimary = true): void => {
  target.dispatchEvent(
    new PointerEvent(type, { clientX: x, isPrimary, bubbles: true, pointerId: isPrimary ? 1 : 2 }),
  );
};

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
  for (const controller of mounted.splice(0)) {
    controller.dispose();
  }
  document.body.replaceChildren();
  document.body.classList.remove("shooting");
  vi.useRealTimers();
});

describe("present mode", () => {
  it("starts from the selected slide, shows `1 / 2`, and clamps at both ends", () => {
    const { host, controller } = mount(twoSlides());
    controller.act("present");
    expect(playing(host)).toBe(true);
    expect(counter(host)).toBe("1 / 2");

    key("ArrowLeft");
    expect(counter(host)).toBe("1 / 2");
    key("ArrowRight");
    expect(counter(host)).toBe("2 / 2");
    key("ArrowRight");
    expect(counter(host)).toBe("2 / 2");
    expect($(host, "#pslide").innerHTML).toBe("<h1>Two</h1>");
  });

  it("moves on Space, PageDown and Down, back on PageUp and Up, and jumps on Home and End", () => {
    const three = addSlide(twoSlides()).deck;
    const { host, controller } = mount(three);
    controller.act("present");
    key(" ");
    expect(counter(host)).toBe("2 / 3");
    key("PageDown");
    expect(counter(host)).toBe("3 / 3");
    key("PageUp");
    expect(counter(host)).toBe("2 / 3");
    key("Home");
    expect(counter(host)).toBe("1 / 3");
    key("End");
    expect(counter(host)).toBe("3 / 3");
    key("ArrowUp");
    expect(counter(host)).toBe("2 / 3");
    key("ArrowDown");
    expect(counter(host)).toBe("3 / 3");
  });

  it("goes back along the trail on Backspace, and the trail is left by a jump", () => {
    const three = addSlide(twoSlides()).deck;
    const { host, controller } = mount(three);
    controller.act("present");
    key("End");
    key("ArrowLeft");
    expect(counter(host)).toBe("2 / 3");
    key("Backspace");
    expect(counter(host)).toBe("3 / 3");
    key("Backspace");
    expect(counter(host)).toBe("1 / 3");
    key("Backspace");
    expect(counter(host)).toBe("1 / 3");
  });

  it("stops on Escape and leaves the editor on the slide that was showing", () => {
    const { host, controller, reflects } = mount(twoSlides());
    controller.act("present");
    key("ArrowRight");
    key("Escape");
    expect(playing(host)).toBe(false);
    expect($(host, "#slide").innerHTML).toBe("<h1>Two</h1>");
    expect(reflects.at(-1)).toMatchObject({ playing: false, index: 1 });
  });

  it("ends with a touch-sized Exit button that has a name, with no keyboard", () => {
    const { host, controller, reflects } = mount(twoSlides());
    controller.act("present");
    const exit = $(host, "#phud #p-exit");
    expect(exit.tagName).toBe("BUTTON");
    expect(exit.getAttribute("aria-label")).toBe("Exit presentation");
    expect(exit.getAttribute("type")).toBe("button");
    expect(playing(host)).toBe(true);
    exit.click();
    expect(playing(host)).toBe(false);
    expect(reflects.at(-1)).toMatchObject({ playing: false });
  });

  it("keeps Space and the arrows on the Exit button for the button, and Escape still exits", () => {
    const { host, controller } = mount(twoSlides());
    controller.act("present");
    const exit = $(host, "#p-exit");
    key(" ", {}, exit);
    key("ArrowRight", {}, exit);
    expect(counter(host)).toBe("1 / 2");
    key("Escape", {}, exit);
    expect(playing(host)).toBe(false);
  });

  it("ignores keys typed in the notes, and keys with a modifier", () => {
    const { host, controller } = mount(twoSlides());
    controller.act("present");
    key("ArrowRight", {}, $(host, "#notes"));
    expect(counter(host)).toBe("1 / 2");
    key("ArrowRight", { ctrlKey: true });
    expect(counter(host)).toBe("1 / 2");
  });

  it("does not react to keys when not presenting", () => {
    const { host } = mount(twoSlides());
    key("ArrowRight");
    key("Escape");
    expect(playing(host)).toBe(false);
    expect($(host, "#slide").innerHTML).toBe("<h1>One</h1>");
  });

  it("swipes only with the primary pointer and only past 60 pixels", () => {
    const { host, controller } = mount(twoSlides());
    controller.act("present");
    const surface = $(host, "#player");

    pointer(surface, "pointerdown", 300);
    pointer(surface, "pointerup", 250);
    expect(counter(host)).toBe("1 / 2");

    pointer(surface, "pointerdown", 300, false);
    pointer(surface, "pointerup", 100, false);
    expect(counter(host)).toBe("1 / 2");

    pointer(surface, "pointerdown", 300);
    pointer(surface, "pointerup", 239);
    expect(counter(host)).toBe("2 / 2");
    pointer(surface, "pointerdown", 100);
    pointer(surface, "pointerup", 161);
    expect(counter(host)).toBe("1 / 2");
  });

  it("drops a swipe that the browser cancels", () => {
    const { host, controller } = mount(twoSlides());
    controller.act("present");
    const surface = $(host, "#player");
    pointer(surface, "pointerdown", 300);
    surface.dispatchEvent(new PointerEvent("pointercancel", { isPrimary: true, bubbles: true }));
    pointer(surface, "pointerup", 0);
    expect(counter(host)).toBe("1 / 2");
  });

  it("shows the player even when fullscreen is refused", async () => {
    const refused = vi.fn<() => Promise<void>>(() => Effect.runPromise(Effect.fail(new Denied())));
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
      value: refused,
      configurable: true,
    });
    const unhandled = vi.fn<(reason: unknown) => void>();
    process.on("unhandledRejection", unhandled);
    cleanups.push(() => {
      process.off("unhandledRejection", unhandled);
      Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
    });
    const { host, controller } = mount(twoSlides());
    controller.act("present");
    await new Promise<void>((done) => setTimeout(done, 20));
    expect(refused).toHaveBeenCalledOnce();
    expect(playing(host)).toBe(true);
    expect(counter(host)).toBe("1 / 2");
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("keeps the player and its place when a newer deck arrives", () => {
    const { host, controller } = mount(twoSlides());
    controller.act("present");
    key("ArrowRight");
    controller.replace(withBodies(twoSlides(), { "Slide-2": "<h1>Two, edited</h1>" }));
    expect(playing(host)).toBe(true);
    expect(counter(host)).toBe("2 / 2");
    expect($(host, "#pslide").innerHTML).toBe("<h1>Two, edited</h1>");
  });

  it("clamps the place when the newer deck has fewer slides", () => {
    const { host, controller } = mount(twoSlides());
    controller.act("present");
    key("ArrowRight");
    controller.replace(starterDeck("Talk"));
    expect(counter(host)).toBe("1 / 1");
  });

  it("never edits while presenting", () => {
    const { controller, edits } = mount(twoSlides());
    controller.act("present");
    controller.act("add");
    controller.act("delete");
    expect(edits).toEqual([]);
  });
});

describe("a deck that may not be edited", () => {
  it("has no editing mode, no writes and no change to the page", () => {
    const { host, controller, edits, undo, redo } = mount(twoSlides(), false);
    const strip = $(host, "#strip").innerHTML;
    expect($(host, "#slide").hasAttribute("contenteditable")).toBe(false);
    expect(($(host, "#notes") as HTMLTextAreaElement).readOnly).toBe(true);

    for (const action of [
      "add",
      "duplicate",
      "delete",
      "earlier",
      "later",
      "undo",
      "redo",
    ] as const) {
      controller.act(action);
    }
    const slide = $(host, "#slide");
    slide.innerHTML = "<h1>Hacked</h1>";
    slide.dispatchEvent(new Event("input", { bubbles: true }));
    const notes = $(host, "#notes") as HTMLTextAreaElement;
    notes.value = "typed";
    notes.dispatchEvent(new Event("input", { bubbles: true }));
    key("z", { ctrlKey: true });
    key("y", { ctrlKey: true });

    expect(edits).toEqual([]);
    expect(undo).not.toHaveBeenCalled();
    expect(redo).not.toHaveBeenCalled();
    // Only the test's own typing differs: the strip and the thumbnails are as they were.
    expect($(host, "#strip").innerHTML).toBe(strip);
  });

  it("still looks around and presents", () => {
    const { host, controller } = mount(twoSlides(), false);
    controller.select(1);
    expect($(host, "#slide").innerHTML).toBe("<h1>Two</h1>");
    controller.act("present");
    key("ArrowLeft");
    expect(counter(host)).toBe("1 / 2");
  });

  it("starts editing when the right to edit arrives, and stops when it goes", () => {
    const { host, controller, edits } = mount(twoSlides(), false);
    controller.setCanEdit(true);
    expect($(host, "#slide").getAttribute("contenteditable")).toBe("true");
    controller.act("add");
    expect(edits).toHaveLength(1);
    controller.setCanEdit(false);
    expect($(host, "#slide").hasAttribute("contenteditable")).toBe(false);
    controller.act("add");
    expect(edits).toHaveLength(1);
  });
});

describe("editing a deck", () => {
  it("adds a slide at 1280 × 720 after the third at x = 2720 and selects it", () => {
    const { host, controller, edits } = mount(twoSlides());
    controller.act("add");
    const deck = edits.at(-1);
    expect(deck?.order).toEqual(["Slide", "Slide-3", "Slide-2"]);
    expect(deck?.boards["Slide-3"]).toEqual({ x: 2720, y: 0, w: 1280, h: 720 });
    expect($(host, "#slide").getAttribute("data-name")).toBe("Slide-3");
    expect(host.querySelectorAll(".thumb")).toHaveLength(3);
  });

  it("duplicates, moves and deletes, and keeps the last slide", () => {
    const { host, controller, edits } = mount(twoSlides());
    controller.act("duplicate");
    expect(edits.at(-1)?.order).toEqual(["Slide", "Slide-copy", "Slide-2"]);
    controller.act("later");
    expect(edits.at(-1)?.order).toEqual(["Slide", "Slide-2", "Slide-copy"]);
    controller.act("later");
    expect(edits).toHaveLength(2);
    controller.act("delete");
    expect(edits.at(-1)?.order).toEqual(["Slide", "Slide-2"]);
    expect($(host, "#slide").getAttribute("data-name")).toBe("Slide-2");

    const single = mount(starterDeck("Talk"));
    single.controller.act("delete");
    expect(single.edits).toEqual([]);
  });

  it("sends the text typed on a slide, cleaned, and counts the edit", () => {
    const { host, controller, edits } = mount(twoSlides());
    const slide = $(host, "#slide");
    slide.innerHTML = '<h1 onclick="x()">Hello</h1><script>x()</script>';
    slide.dispatchEvent(new Event("input", { bubbles: true }));
    expect(edits.at(-1)?.slides.Slide).toBe("<h1>Hello</h1>");
    expect(controller.seq()).toBe(1);
    expect($(host, ".thumb .thumb-slide").innerHTML).toBe("<h1>Hello</h1>");
  });

  it("sends notes, and an unchanged slide sends nothing", () => {
    const { host, edits } = mount(twoSlides());
    const notes = $(host, "#notes") as HTMLTextAreaElement;
    notes.value = "<b>say this</b>";
    notes.dispatchEvent(new Event("input", { bubbles: true }));
    expect(edits.at(-1)?.notes).toEqual({ Slide: "<b>say this</b>" });
    expect($(host, "#notes").children).toHaveLength(0);

    const slide = $(host, "#slide");
    slide.dispatchEvent(new Event("input", { bubbles: true }));
    expect(edits).toHaveLength(1);
  });

  it("shows the notes of each slide as it is selected", () => {
    const deck = setNotes(twoSlides(), "Slide-2", "two") ?? twoSlides();
    const { host, controller } = mount(deck);
    expect(($(host, "#notes") as HTMLTextAreaElement).value).toBe("");
    controller.select(1);
    expect(($(host, "#notes") as HTMLTextAreaElement).value).toBe("two");
  });

  it("asks the page for undo and redo, and keeps the browser's own out of it", () => {
    const { host, undo, redo } = mount(twoSlides());
    const slide = $(host, "#slide");
    key("z", { ctrlKey: true }, slide);
    key("z", { ctrlKey: true, shiftKey: true }, slide);
    key("y", { metaKey: true }, slide);
    expect(undo).toHaveBeenCalledOnce();
    expect(redo).toHaveBeenCalledTimes(2);
    key("z", { ctrlKey: true }, $(host, "#notes"));
    expect(undo).toHaveBeenCalledOnce();
  });

  it("takes pasted and dropped markup as nothing", () => {
    const { host } = mount(twoSlides());
    const slide = $(host, "#slide");
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", {
      value: { getData: () => "" },
    });
    slide.dispatchEvent(paste);
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    slide.dispatchEvent(drop);
    expect(paste.defaultPrevented).toBe(true);
    expect(drop.defaultPrevented).toBe(true);
    expect(slide.innerHTML).toBe("<h1>One</h1>");
  });

  it("keeps the selected slide by name when the deck changes under it", () => {
    const { host, controller } = mount(twoSlides());
    controller.select(1);
    controller.replace(addSlide(twoSlides(), { after: "Slide" }).deck);
    expect($(host, "#slide").getAttribute("data-name")).toBe("Slide-2");
    controller.replace(starterDeck("Talk"));
    expect($(host, "#slide").getAttribute("data-name")).toBe("Slide");
  });

  it("selects a slide from the strip", () => {
    const { host } = mount(twoSlides());
    $(host, '.thumb[data-name="Slide-2"]').click();
    expect($(host, "#slide").innerHTML).toBe("<h1>Two</h1>");
    expect($(host, '.thumb[data-name="Slide-2"]').getAttribute("aria-current")).toBe("true");
    expect($(host, '.thumb[data-name="Slide"]').getAttribute("aria-current")).toBe("false");
  });

  it("fits the slide again when the stage box changes with no window resize", () => {
    const callbacks: Array<() => void> = [];
    const watched: Array<Element> = [];
    const disconnect = vi.fn<() => void>();
    class FakeObserver {
      constructor(callback: () => void) {
        callbacks.push(callback);
      }
      observe(target: Element): void {
        watched.push(target);
      }
      unobserve(): void {}
      disconnect(): void {
        disconnect();
      }
    }
    const original = Object.getOwnPropertyDescriptor(window, "ResizeObserver");
    Object.defineProperty(window, "ResizeObserver", { value: FakeObserver, configurable: true });
    cleanups.push(() => {
      if (original === undefined) {
        Reflect.deleteProperty(window, "ResizeObserver");
      } else {
        Object.defineProperty(window, "ResizeObserver", original);
      }
    });

    Object.defineProperty(window, "innerWidth", { value: 594, configurable: true });
    const { host, controller } = mount(twoSlides());
    mounted.pop();
    const wrap = $(host, "#stage-wrap");
    expect(watched).toContain(wrap);
    expect(watched).toContain($(host, "#stage"));
    const before = $(host, "#scaler").style.transform;

    // The toolbar wrapped: the box got shorter. No `resize` event comes with that.
    Object.defineProperty(wrap, "clientWidth", { value: 594, configurable: true });
    Object.defineProperty(wrap, "clientHeight", { value: 200, configurable: true });
    for (const callback of callbacks) {
      callback();
    }
    const after = $(host, "#scaler").style.transform;
    expect(after).not.toBe(before);
    expect(after).toBe(`scale(${(200 - 32) / 720})`);

    controller.dispose();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("fills a phone with the first slide and moves the strip to the top", () => {
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    const { host } = mount(twoSlides());
    expect($(host, "#slides-app").classList.contains("phone")).toBe(true);
    expect($(host, "#slide").getAttribute("data-name")).toBe("Slide");
    expect($(host, "#scaler").style.transform).toBe(`scale(${(390 - 32) / 1280})`);
  });
});

describe("the capture helper", () => {
  it("shoots the slide it is told to, never the player, and puts the selection back", () => {
    vi.useFakeTimers();
    const { host, controller, reflects } = mount(twoSlides());
    controller.act("present");
    expect(controller.count()).toBe(2);

    controller.show(1);
    const target = controller.target();
    expect(target).toBe($(host, "#slide"));
    expect(target.closest("#player")).toBeNull();
    expect(target.innerHTML).toBe("<h1>Two</h1>");
    expect(document.body.classList.contains("shooting")).toBe(true);

    vi.advanceTimersByTime(SHOT_HOLD_MS - 1);
    expect(document.body.classList.contains("shooting")).toBe(true);
    vi.advanceTimersByTime(2);
    expect(document.body.classList.contains("shooting")).toBe(false);
    expect(reflects.at(-1)?.index).toBe(0);
    expect($(host, "#slide").innerHTML).toBe("<h1>One</h1>");
  });

  it("returns to the first selection after a run through every slide", () => {
    vi.useFakeTimers();
    const { host, controller } = mount(addSlide(twoSlides()).deck);
    controller.select(1);
    for (const index of [0, 1, 2]) {
      controller.show(index);
      expect($(host, "#slide").getAttribute("data-name")).toBe(
        ["Slide", "Slide-2", "Slide-3"][index],
      );
      vi.advanceTimersByTime(SHOT_HOLD_MS / 3);
    }
    vi.advanceTimersByTime(SHOT_HOLD_MS);
    expect($(host, "#slide").getAttribute("data-name")).toBe("Slide-2");
  });

  it("shoots the selected slide for a single picture", () => {
    vi.useFakeTimers();
    const { host, controller } = mount(twoSlides());
    controller.select(1);
    expect(controller.target().innerHTML).toBe("<h1>Two</h1>");
    vi.advanceTimersByTime(SHOT_HOLD_MS + 1);
    expect($(host, "#slide").innerHTML).toBe("<h1>Two</h1>");
  });

  it("ignores an index outside the deck by taking the nearest slide", () => {
    vi.useFakeTimers();
    const { host, controller } = mount(twoSlides());
    controller.show(9);
    expect($(host, "#slide").getAttribute("data-name")).toBe("Slide-2");
    controller.show(-3);
    expect($(host, "#slide").getAttribute("data-name")).toBe("Slide");
  });
});

describe("a slide from an artifact is data", () => {
  it("never runs what it holds, in the stage, the strip or the player", () => {
    const deck = withBodies(twoSlides(), {
      Slide:
        '<h1>One</h1><img src="https://evil/x.png" onerror="window.pwned = 1"><script>window.pwned = 1</script>',
    });
    const { host, controller } = mount(deck);
    controller.act("present");
    expect(host.querySelector("script")).toBeNull();
    expect(host.querySelector("img")).toBeNull();
    expect(host.innerHTML).not.toMatch(/onerror|evil|pwned/u);
    expect(Reflect.get(window, "pwned")).toBeUndefined();
  });

  it("takes the title as text", () => {
    const deck = { ...twoSlides(), title: "<img src=x onerror=alert(1)>" };
    const { host, controller } = mount(deck);
    controller.act("present");
    expect($(host, "#p-title").textContent).toBe("<img src=x onerror=alert(1)>");
    expect($(host, "#p-title").children).toHaveLength(0);
  });
});

describe("the entry page", () => {
  it("resolves slide images against project/ and keeps the hint inside the toolbar", () => {
    const html = slidesEntryHtml("types/slides.01234567.js", "Talk");
    // Before the first link, so `img/a.png` in a slide means `project/img/a.png`.
    const base = html.indexOf('<base href="project/">');
    expect(base).toBeGreaterThan(html.indexOf("<title>"));
    expect(base).toBeLessThan(html.indexOf('<link rel="stylesheet"'));
    expect(html).toContain("#bar #hint { position: static; z-index: auto; white-space: normal; }");
    expect(html).toContain("#p-exit {");
    expect(html).toContain('<script src="/_/types/slides.01234567.js"></script>');
  });
});
