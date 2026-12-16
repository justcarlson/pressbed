// @vitest-environment happy-dom
import { assert, describe, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { boardDbFrom } from "../src/whiteboard/bridge.ts";
import { type BoardReflect, mountBoard } from "../src/whiteboard/controller.ts";
import { type Box, boundsOf, fitView } from "../src/whiteboard/geometry.ts";
import { whiteboardEntryHtml } from "../src/whiteboard/page.ts";
import type { Shape } from "../src/whiteboard/shapes.ts";
import { makeBoardStore } from "../src/whiteboard/store.ts";
import { makeFakeBoard } from "./support/board-db.ts";

// A board 800 by 600. The seed's bounds are 500 by 500, so the first fit is zoom 1 at (150, 50).
Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, value: 800 });
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, value: 600 });

const SEED = {
  api: { kind: "box", x: 0, y: 0, text: "API" },
  db: { kind: "box", x: 320, y: 0, text: "DB" },
  link: { kind: "arrow", from: "api", to: "db" },
  lone: { kind: "note", x: 0, y: 400, text: "Lone" },
};

const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

const open = (seed: Readonly<Record<string, object>> = SEED, canEdit = true) =>
  Effect.gen(function* () {
    document.body.replaceChildren();
    const board = makeFakeBoard(seed, canEdit);
    const store = makeBoardStore(boardDbFrom(board.db, board.user), {
      canEdit,
      run: (effect) => void Effect.runFork(effect),
    });
    assert.isTrue(yield* store.refresh);
    const host = document.createElement("div");
    document.body.append(host);
    const reports: Array<BoardReflect> = [];
    const controller = mountBoard(host, store, {
      report: (state) => reports.push(state),
      random: () => 0.5,
    });
    const view = host.querySelector<HTMLElement>("#view");
    const world = host.querySelector<HTMLElement>("#world");
    assert.isNotNull(view);
    assert.isNotNull(world);
    return { board, store, host, controller, reports, view: view as HTMLElement };
  });

const settle = (pending: () => number) =>
  Effect.gen(function* () {
    for (let index = 0; index < 200 && pending() > 0; index += 1) {
      yield* tick;
    }
    assert.strictEqual(pending(), 0);
  });

const node = (host: HTMLElement, id: string): HTMLElement => {
  const el = host.querySelector<HTMLElement>(`.shape[data-id="${id}"]`);
  assert.isNotNull(el);
  return el as HTMLElement;
};

const pointer = (
  type: string,
  init: { clientX?: number; clientY?: number; button?: number; pointerId?: number } = {},
): PointerEvent =>
  new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    pointerId: 1,
    clientX: 0,
    clientY: 0,
    ...init,
  });

const writes = (board: ReturnType<typeof makeFakeBoard>): number =>
  board.log.filter((entry) => entry.op === "set" || entry.op === "update" || entry.op === "delete")
    .length;

const worldOf = (host: HTMLElement): string =>
  host.querySelector<HTMLElement>("#world")?.style.transform ?? "";

describe("whiteboard: drawing the board", () => {
  it.effect("draws an arrow as a line with a head, between the edges of its two shapes", () =>
    Effect.gen(function* () {
      const { host } = yield* open();
      const lines = host.querySelectorAll("svg line");
      assert.strictEqual(lines.length, 1);
      const first = lines.item(0);
      assert.strictEqual(first.getAttribute("marker-end"), "url(#head)");
      assert.strictEqual(host.querySelectorAll("svg marker#head").length, 1);
      // From the right edge of API (x 180) to the left edge of DB (x 320), at the height of both centers.
      assert.strictEqual(first.getAttribute("x1"), "180");
      assert.strictEqual(first.getAttribute("x2"), "320");
      assert.strictEqual(first.getAttribute("y1"), "30");
    }),
  );

  it.effect("first fit shows the whole board: zoom 1 and centered", () =>
    Effect.gen(function* () {
      const { controller } = yield* open();
      assert.deepStrictEqual(controller.view(), { x: 150, y: 50, zoom: 1 });
    }),
  );
});

describe("whiteboard: a move stays where the person put it", () => {
  it.effect("shows the shape at the new place before, during and after the write lands", () =>
    Effect.gen(function* () {
      const { board, store, host, view } = yield* open();
      const older = board.snapshot();
      const release = board.hold();
      const api = node(host, "api");
      api.dispatchEvent(pointer("pointerdown", { clientX: 160, clientY: 60 }));
      api.dispatchEvent(pointer("pointermove", { clientX: 160, clientY: 60 }));
      // Under the 4 px floor nothing moves: a click is not a drag.
      view.dispatchEvent(pointer("pointermove", { clientX: 162, clientY: 61 }));
      assert.strictEqual(node(host, "api").style.left, "0px");
      view.dispatchEvent(pointer("pointermove", { clientX: 260, clientY: 60 }));
      assert.strictEqual(node(host, "api").style.left, "100px");
      assert.strictEqual(writes(board), 0);
      view.dispatchEvent(pointer("pointerup", { clientX: 260, clientY: 60 }));
      assert.strictEqual(node(host, "api").style.left, "100px");
      // The older list, then the write, then a fresh list: the shape never goes back.
      board.serveOlder(older);
      yield* store.refresh;
      assert.strictEqual(node(host, "api").style.left, "100px");
      release();
      yield* settle(store.pending);
      assert.strictEqual(node(host, "api").style.left, "100px");
      board.fresh();
      yield* store.refresh;
      assert.strictEqual(node(host, "api").style.left, "100px");
      assert.strictEqual(Reflect.get(board.doc("api")?.data ?? {}, "x"), 100);
      // The arrow follows: it starts at the new right edge of API.
      assert.strictEqual(host.querySelector("svg line")?.getAttribute("x1"), "280");
    }),
  );

  it.effect("drags the corner of a selected shape to resize it, never below the floor", () =>
    Effect.gen(function* () {
      const { board, store, host, view } = yield* open();
      const api = node(host, "api");
      // First press selects.
      api.dispatchEvent(pointer("pointerdown", { clientX: 160, clientY: 60 }));
      view.dispatchEvent(pointer("pointerup", { clientX: 160, clientY: 60 }));
      assert.isTrue(node(host, "api").classList.contains("sel"));
      // The element has no layout here: its rectangle sits at the view's origin, so the corner is
      // where a 180 by 60 shape ends.
      api.getBoundingClientRect = () => new DOMRect(150, 50, 180, 60);
      api.dispatchEvent(pointer("pointerdown", { clientX: 325, clientY: 105 }));
      view.dispatchEvent(pointer("pointermove", { clientX: 225, clientY: 105 }));
      assert.strictEqual(node(host, "api").style.width, "80px");
      view.dispatchEvent(pointer("pointermove", { clientX: 25, clientY: -45 }));
      assert.strictEqual(node(host, "api").style.width, "60px");
      assert.strictEqual(node(host, "api").style.height, "30px");
      view.dispatchEvent(pointer("pointerup", { clientX: 25, clientY: -45 }));
      yield* settle(store.pending);
      assert.strictEqual(Reflect.get(board.doc("api")?.data ?? {}, "w"), 60);
    }),
  );
});

describe("whiteboard: only the primary button acts", () => {
  it.effect("ignores a middle or secondary press on a shape and on the background", () =>
    Effect.gen(function* () {
      const { board, host, view, controller } = yield* open();
      const before = controller.view();
      for (const button of [1, 2]) {
        const api = node(host, "api");
        api.dispatchEvent(pointer("pointerdown", { button, clientX: 160, clientY: 60 }));
        view.dispatchEvent(pointer("pointermove", { button, clientX: 300, clientY: 160 }));
        view.dispatchEvent(pointer("pointerup", { button, clientX: 300, clientY: 160 }));
        view.dispatchEvent(pointer("pointerdown", { button, clientX: 700, clientY: 500 }));
        view.dispatchEvent(pointer("pointermove", { button, clientX: 600, clientY: 400 }));
        view.dispatchEvent(pointer("pointerup", { button, clientX: 600, clientY: 400 }));
      }
      assert.strictEqual(node(host, "api").style.left, "0px");
      assert.isFalse(node(host, "api").classList.contains("sel"));
      assert.deepStrictEqual(controller.view(), before);
      assert.strictEqual(writes(board), 0);
    }),
  );

  it.effect("puts the shape back and writes nothing when the pointer is cancelled mid-drag", () =>
    Effect.gen(function* () {
      const { board, host, view } = yield* open();
      node(host, "api").dispatchEvent(pointer("pointerdown", { clientX: 160, clientY: 60 }));
      view.dispatchEvent(pointer("pointermove", { clientX: 300, clientY: 160 }));
      assert.strictEqual(node(host, "api").style.left, "140px");
      view.dispatchEvent(pointer("pointercancel", { clientX: 300, clientY: 160 }));
      assert.strictEqual(node(host, "api").style.left, "0px");
      // A late release after the cancel finds no drag.
      view.dispatchEvent(pointer("pointerup", { clientX: 300, clientY: 160 }));
      assert.strictEqual(node(host, "api").style.left, "0px");
      assert.strictEqual(writes(board), 0);
    }),
  );

  it.effect("leaves a press on text being written to the caret", () =>
    Effect.gen(function* () {
      const { board, host, view } = yield* open();
      const api = node(host, "api");
      api.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      assert.strictEqual(api.getAttribute("contenteditable"), "plaintext-only");
      api.dispatchEvent(pointer("pointerdown", { clientX: 160, clientY: 60 }));
      view.dispatchEvent(pointer("pointermove", { clientX: 300, clientY: 160 }));
      assert.strictEqual(node(host, "api").style.left, "0px");
      assert.isFalse(node(host, "api").classList.contains("sel"));
      assert.strictEqual(writes(board), 0);
    }),
  );

  it.effect("a second finger turns a drag into a pan and zoom with no write", () =>
    Effect.gen(function* () {
      const { board, host, view, controller } = yield* open();
      node(host, "api").dispatchEvent(
        pointer("pointerdown", { pointerId: 1, clientX: 160, clientY: 60 }),
      );
      view.dispatchEvent(pointer("pointermove", { pointerId: 1, clientX: 200, clientY: 60 }));
      view.dispatchEvent(pointer("pointerdown", { pointerId: 2, clientX: 400, clientY: 300 }));
      assert.strictEqual(node(host, "api").style.left, "0px");
      const before = controller.view().zoom;
      view.dispatchEvent(pointer("pointermove", { pointerId: 2, clientX: 600, clientY: 300 }));
      assert.isAbove(controller.view().zoom, before);
      view.dispatchEvent(pointer("pointerup", { pointerId: 2, clientX: 600, clientY: 300 }));
      view.dispatchEvent(pointer("pointerup", { pointerId: 1, clientX: 200, clientY: 60 }));
      assert.strictEqual(node(host, "api").style.left, "0px");
      assert.strictEqual(writes(board), 0);
    }),
  );
});

describe("whiteboard: the first fit", () => {
  it.effect(
    "an arrow-only board does not use up the fit; the shapes it joins fit once they arrive",
    () =>
      Effect.gen(function* () {
        const { board, store, controller, host } = yield* open({
          link: { kind: "arrow", from: "api", to: "db" },
        });
        assert.deepStrictEqual(controller.view(), { x: 0, y: 0, zoom: 1 });
        assert.strictEqual(host.querySelectorAll("svg line").length, 0);
        board.remote("api", { kind: "box", x: 0, y: 0, text: "API" });
        board.remote("db", { kind: "box", x: 1600, y: 0, text: "DB" });
        assert.isTrue(yield* store.refresh);
        const shapes: Array<Shape> = [...store.shapes().values()];
        const bounds: Box | undefined = boundsOf(shapes);
        assert.deepStrictEqual(controller.view(), fitView(bounds, { w: 800, h: 600 }));
        assert.isBelow(controller.view().zoom, 1);
        assert.strictEqual(host.querySelectorAll("svg line").length, 1);
        // Used once: a shape far away does not pull the view again.
        const fitted = controller.view();
        board.remote("far", { kind: "note", x: 9000, y: 9000, text: "far" });
        assert.isTrue(yield* store.refresh);
        assert.deepStrictEqual(controller.view(), fitted);
      }),
  );

  it.effect("fits the board from its arrows' ends, and the Fit button always fits again", () =>
    Effect.gen(function* () {
      const { controller, view } = yield* open();
      view.dispatchEvent(pointer("pointerdown", { clientX: 700, clientY: 500 }));
      view.dispatchEvent(pointer("pointermove", { clientX: 600, clientY: 400 }));
      view.dispatchEvent(pointer("pointerup", { clientX: 600, clientY: 400 }));
      assert.notDeepEqual(controller.view(), { x: 150, y: 50, zoom: 1 });
      controller.act("fit");
      assert.deepStrictEqual(controller.view(), { x: 150, y: 50, zoom: 1 });
    }),
  );
});

describe("whiteboard: showing a comment", () => {
  it.effect("moves the world to the shape and never scrolls the view", () =>
    Effect.gen(function* () {
      const { controller, view, host } = yield* open();
      const scroll = vi.fn<() => void>();
      Object.defineProperty(Element.prototype, "scrollIntoView", {
        configurable: true,
        value: scroll,
      });
      const before = worldOf(host);
      assert.isTrue(controller.showComment({ id: "lone" }));
      assert.notStrictEqual(worldOf(host), before);
      assert.strictEqual(view.scrollTop, 0);
      assert.strictEqual(view.scrollLeft, 0);
      assert.strictEqual(scroll.mock.calls.length, 0);
      // The note (0, 400, 180 by 100) now sits at the center of the 800 by 600 view.
      const { x, y, zoom } = controller.view();
      assert.strictEqual(x + 90 * zoom, 400);
      assert.strictEqual(y + 450 * zoom, 300);
      assert.isTrue(node(host, "lone").classList.contains("picked"));
    }),
  );

  it.effect("finds a shape by its words and says no for words no shape has", () =>
    Effect.gen(function* () {
      const { controller } = yield* open();
      assert.isTrue(controller.showComment({ text: "DB" }));
      assert.isFalse(controller.showComment({ text: "nothing like this" }));
      assert.isFalse(controller.showComment({ id: "missing" }));
    }),
  );
});

describe("whiteboard: a person who may only look", () => {
  it.effect("pans, zooms and fits, and changes nothing else", () =>
    Effect.gen(function* () {
      const { board, host, view, controller, reports } = yield* open(SEED, false);
      assert.strictEqual(reports.at(-1)?.hint, "View only");
      const html = host.innerHTML;
      // Drag a shape, press Delete, undo, redo, paste, add, recolour, pen.
      node(host, "api").dispatchEvent(pointer("pointerdown", { clientX: 160, clientY: 60 }));
      view.dispatchEvent(pointer("pointermove", { clientX: 300, clientY: 160 }));
      view.dispatchEvent(pointer("pointerup", { clientX: 300, clientY: 160 }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }),
      );
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, shiftKey: true, bubbles: true }),
      );
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", {
        value: { getData: () => "pasted words" },
      });
      document.dispatchEvent(paste);
      for (const action of [
        "add-note",
        "add-box",
        "add-text",
        "arrow",
        "pen",
        "delete",
        "undo",
        "redo",
        "fill-blue",
      ] as const) {
        controller.act(action);
      }
      node(host, "api").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      view.dispatchEvent(pointer("pointerdown", { clientX: 700, clientY: 500 }));
      view.dispatchEvent(pointer("pointermove", { clientX: 500, clientY: 400 }));
      view.dispatchEvent(pointer("pointerup", { clientX: 500, clientY: 400 }));
      assert.strictEqual(writes(board), 0);
      assert.strictEqual(host.querySelectorAll(".shape").length, 3);
      assert.isNull(node(host, "api").getAttribute("contenteditable"));
      assert.strictEqual(node(host, "api").style.left, "0px");
      // The page changed only in the world's transform: the pan.
      const strip = (text: string): string => text.replace(/style="transform:[^"]*"/u, "");
      assert.strictEqual(
        strip(host.innerHTML).replace(/ class="[^"]*"/gu, ""),
        strip(html).replace(/ class="[^"]*"/gu, ""),
      );
      // The view still pans, zooms and fits.
      const panned = controller.view();
      // happy-dom's wheel event does not carry the modifier keys, so the test adds the Control key.
      const wheel = new WheelEvent("wheel", { deltaY: -100, bubbles: true, cancelable: true });
      Object.defineProperty(wheel, "ctrlKey", { value: true });
      view.dispatchEvent(wheel);
      assert.isAbove(controller.view().zoom, panned.zoom);
      controller.act("fit");
      assert.deepStrictEqual(controller.view(), { x: 150, y: 50, zoom: 1 });
    }),
  );
});

describe("whiteboard: tools and keys", () => {
  it.effect("adds a note near the center, staggered, and selects it", () =>
    Effect.gen(function* () {
      const { board, store, controller, host } = yield* open();
      controller.act("add-note");
      yield* settle(store.pending);
      const created = board.log.filter((entry) => entry.op === "set");
      assert.strictEqual(created.length, 1);
      // 4 shapes on the board: offset 4 * 24 = 96 from the center-based place.
      const data = created[0]?.data;
      assert.strictEqual(Reflect.get(Object(data), "kind"), "note");
      assert.strictEqual(host.querySelectorAll(".shape").length, 4);
      assert.isTrue(host.querySelectorAll(".shape.sel").length === 1);
      assert.strictEqual(controller.selection(), created[0]?.path.replace("shapes/", ""));
    }),
  );

  it.effect(
    "Delete removes the selected shape and the arrows that touch it; undo brings both back",
    () =>
      Effect.gen(function* () {
        const { store, controller, host } = yield* open();
        const api = node(host, "api");
        api.dispatchEvent(pointer("pointerdown", { clientX: 160, clientY: 60 }));
        host
          .querySelector("#view")
          ?.dispatchEvent(pointer("pointerup", { clientX: 160, clientY: 60 }));
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
        assert.isNull(host.querySelector('.shape[data-id="api"]'));
        assert.strictEqual(host.querySelectorAll("svg line").length, 0);
        yield* settle(store.pending);
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }),
        );
        assert.isNotNull(host.querySelector('.shape[data-id="api"]'));
        assert.strictEqual(host.querySelectorAll("svg line").length, 1);
        assert.isNotNull(controller);
      }),
  );

  it.effect("joins two shapes with an arrow, and Escape drops a half-made one", () =>
    Effect.gen(function* () {
      const { board, store, controller, host, view } = yield* open();
      controller.act("arrow");
      node(host, "lone").dispatchEvent(pointer("pointerdown", { clientX: 160, clientY: 460 }));
      view.dispatchEvent(pointer("pointerup", { clientX: 160, clientY: 460 }));
      assert.isTrue(node(host, "lone").classList.contains("from"));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      assert.isFalse(node(host, "lone").classList.contains("from"));
      controller.act("arrow");
      node(host, "lone").dispatchEvent(pointer("pointerdown", { clientX: 160, clientY: 460 }));
      view.dispatchEvent(pointer("pointerup", { clientX: 160, clientY: 460 }));
      node(host, "api").dispatchEvent(pointer("pointerdown", { clientX: 160, clientY: 60 }));
      view.dispatchEvent(pointer("pointerup", { clientX: 160, clientY: 60 }));
      assert.strictEqual(host.querySelectorAll("svg line").length, 2);
      yield* settle(store.pending);
      const arrows = board.snapshot().filter((row) => Reflect.get(row.data, "kind") === "arrow");
      assert.strictEqual(arrows.length, 2);
    }),
  );

  it.effect("keeps a stroke the person draws as a path of world points", () =>
    Effect.gen(function* () {
      const { board, store, controller, host, view } = yield* open();
      controller.act("pen");
      view.dispatchEvent(pointer("pointerdown", { clientX: 700, clientY: 500 }));
      view.dispatchEvent(pointer("pointermove", { clientX: 720, clientY: 520 }));
      view.dispatchEvent(pointer("pointermove", { clientX: 740, clientY: 500 }));
      view.dispatchEvent(pointer("pointerup", { clientX: 740, clientY: 500 }));
      yield* settle(store.pending);
      const paths = board.snapshot().filter((row) => Reflect.get(row.data, "kind") === "path");
      assert.strictEqual(paths.length, 1);
      assert.deepStrictEqual(
        Reflect.get(paths[0]?.data ?? {}, "points"),
        [550, 450, 570, 470, 590, 450],
      );
      assert.strictEqual(host.querySelectorAll("svg path[data-id]").length, 1);
    }),
  );

  it.effect("writes trimmed text on blur and restores the old text on Escape", () =>
    Effect.gen(function* () {
      const { board, store, host } = yield* open();
      const api = node(host, "api");
      api.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      api.textContent = "  Gateway  ";
      api.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      assert.strictEqual(node(host, "api").textContent, "Gateway");
      yield* settle(store.pending);
      assert.strictEqual(Reflect.get(board.doc("api")?.data ?? {}, "text"), "Gateway");
      const again = node(host, "api");
      again.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      again.textContent = "Oops";
      again.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      assert.strictEqual(node(host, "api").textContent, "Gateway");
      assert.strictEqual(node(host, "api").getAttribute("contenteditable"), null);
    }),
  );

  it.effect("takes the pointer only when a drag starts, so a double click can edit a shape", () =>
    Effect.gen(function* () {
      const { host, view } = yield* open();
      const captured = vi.fn<(pointerId: number) => void>();
      view.setPointerCapture = captured;
      const api = node(host, "api");
      // Two quick presses and the double click: a captured pointer would retarget the last one.
      for (let press = 0; press < 2; press += 1) {
        api.dispatchEvent(pointer("pointerdown", { clientX: 160, clientY: 60 }));
        api.dispatchEvent(pointer("pointerup", { clientX: 160, clientY: 60 }));
      }
      assert.strictEqual(captured.mock.calls.length, 0);
      api.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      assert.strictEqual(node(host, "api").getAttribute("contenteditable"), "plaintext-only");

      // A real drag past the floor takes the pointer once, at the first move that counts.
      const db = node(host, "db");
      db.dispatchEvent(pointer("pointerdown", { clientX: 480, clientY: 60, pointerId: 2 }));
      view.dispatchEvent(pointer("pointermove", { clientX: 482, clientY: 60, pointerId: 2 }));
      assert.strictEqual(captured.mock.calls.length, 0);
      view.dispatchEvent(pointer("pointermove", { clientX: 540, clientY: 60, pointerId: 2 }));
      view.dispatchEvent(pointer("pointermove", { clientX: 560, clientY: 60, pointerId: 2 }));
      assert.deepStrictEqual(captured.mock.calls, [[2]]);
      view.dispatchEvent(pointer("pointerup", { clientX: 560, clientY: 60, pointerId: 2 }));

      // A pan on the empty board takes it too.
      view.dispatchEvent(pointer("pointerdown", { clientX: 700, clientY: 500, pointerId: 3 }));
      view.dispatchEvent(pointer("pointermove", { clientX: 720, clientY: 500, pointerId: 3 }));
      assert.isTrue(captured.mock.calls.some(([id]) => id === 3));
    }),
  );

  it.effect("gives each kind and fill the class that the page's rules paint", () =>
    Effect.gen(function* () {
      const { host } = yield* open({
        n1: { kind: "note", x: 0, y: 0, text: "a" },
        n2: { kind: "note", x: 0, y: 100, text: "b", fill: "blue" },
        b1: { kind: "box", x: 200, y: 0, text: "c" },
        b2: { kind: "box", x: 200, y: 100, text: "d", fill: "yellow" },
        t1: { kind: "text", x: 400, y: 0, text: "e" },
        t2: { kind: "text", x: 400, y: 100, text: "f", fill: "pink" },
      });
      const classes = (id: string) => node(host, id).className;
      assert.strictEqual(classes("n1"), "shape note");
      assert.strictEqual(classes("n2"), "shape note blue");
      assert.strictEqual(classes("b1"), "shape box white");
      assert.strictEqual(classes("b2"), "shape box yellow");
      assert.strictEqual(classes("t1"), "shape text");
      assert.strictEqual(classes("t2"), "shape text pink");
    }),
  );

  it("styles notes, fills and texts over the kit's .shape rule, and keeps the hint in the bar", () => {
    const html = whiteboardEntryHtml("types/whiteboard.01234567.js");
    assert.include(html, "#bar #hint{position:static");
    // The kit sets `nowrap`; a long hint must wrap inside a narrow bar.
    assert.include(html, "#bar #hint{position:static;z-index:auto;white-space:normal}");
    assert.include(html, ".shape.note{background:#fde68a;color:#1d1c19");
    assert.include(html, ".shape.text{background:transparent");
    for (const fill of ["yellow", "blue", "green", "pink", "gray", "white"]) {
      assert.match(
        html,
        new RegExp(`\\.shape\\.${fill}\\{background:#[0-9a-f]{3,6};color:#1d1c19\\}`, "u"),
      );
    }
    // The fills come after the text rule, so a filled text shows its fill.
    assert.isBelow(html.indexOf(".shape.text{"), html.indexOf(".shape.blue{"));
  });

  it.effect("exposes the view for a picture", () =>
    Effect.gen(function* () {
      const { controller, view } = yield* open();
      assert.deepStrictEqual(controller.pictures(), [view]);
    }),
  );
});
