// @vitest-environment happy-dom
import { assert, describe, expect, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { VERSION_EVENT } from "../src/doc/session.ts";
import { CANVAS_PATH, canvasText, parseCanvas } from "../src/design/schema.ts";
import {
  ALPHA,
  type Open,
  CANVAS,
  artifact,
  board,
  click,
  drag,
  key,
  open,
  project,
  quiet,
  retype,
  seed,
  until,
} from "./design-fixture.ts";

/** What a save wrote to the canvas, as the canvas it now holds. */
const saved = (made: ReturnType<typeof artifact>) =>
  parseCanvas(made.server.files.get(CANVAS_PATH));

const nulls = (made: ReturnType<typeof artifact>): ReadonlyArray<string> =>
  made.writes.flatMap((write) =>
    Object.entries(write.files)
      .filter(([, body]) => body === null)
      .map(([path]) => path),
  );

describe("adding a board (E34)", () => {
  it.effect("writes the canvas and the new board file on the next save", () =>
    Effect.gen(function* adding() {
      const made = artifact();
      const opened = yield* open(made);
      opened.session.command("add-board");
      expect(project(opened).canvas.order).toEqual(["A.html", "B.html", "Board.html"]);
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(made.writes).toHaveLength(1));
      expect(Object.keys(made.writes[0]?.files ?? {}).sort()).toEqual([
        "project/Board.html",
        CANVAS_PATH,
      ]);
      expect(saved(made).order).toContain("Board.html");
    }).pipe(Effect.scoped),
  );

  it.effect("sizes the new board from the selected one and puts it on the right", () =>
    Effect.gen(function* sizing() {
      const made = artifact();
      const opened = yield* open(made);
      click(opened, "A.html");
      opened.session.command("add-board");
      const added = project(opened).canvas.boards["Board.html"];
      expect(added).toMatchObject({ w: 400, h: 300, y: 0 });
      expect(added?.x).toBeGreaterThan(900);
    }).pipe(Effect.scoped),
  );

  it.effect("adds a note at a point of the view", () =>
    Effect.gen(function* noting() {
      const made = artifact();
      const opened = yield* open(made);
      opened.session.command("add-note");
      const [note] = Object.values(project(opened).canvas.notes);
      expect(note).toMatchObject({ w: 220, text: "Note", fill: "yellow" });
      expect(opened.host.querySelectorAll("[data-note]")).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});

describe("deleting a board and undoing it (E35)", () => {
  it.effect("brings the board back whole and writes no removal", () =>
    Effect.gen(function* undoing() {
      const made = artifact();
      const opened = yield* open(made);
      const before = project(opened);

      click(opened, "B.html");
      key("Delete");
      expect(project(opened).canvas.order).toEqual(["A.html"]);
      expect(opened.host.querySelector('.board[data-name="B.html"]')).toBeNull();

      key("z", { ctrlKey: true });
      yield* until(() => expect(project(opened).canvas.order).toEqual(["A.html", "B.html"]));
      expect(project(opened)).toEqual(before);
      expect(opened.host.querySelector('.board[data-name="B.html"]')).not.toBeNull();

      yield* TestClock.adjust("800 millis");
      yield* quiet;
      expect(nulls(made)).toEqual([]);
      expect(made.writes).toEqual([]);
      expect(made.server.files.get("project/B.html")).toBeDefined();
    }).pipe(Effect.scoped),
  );

  it.effect("removes the file once, at the save, when the delete stands", () =>
    Effect.gen(function* deleting() {
      const made = artifact();
      const opened = yield* open(made);
      click(opened, "B.html");
      key("Delete");
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(made.writes).toHaveLength(1));
      expect(made.writes[0]?.files["project/B.html"]).toBeNull();
      expect(made.server.files.has("project/B.html")).toBe(false);
      expect(saved(made).order).toEqual(["A.html"]);
    }).pipe(Effect.scoped),
  );

  it.effect("redoes the delete", () =>
    Effect.gen(function* redoing() {
      const made = artifact();
      const opened = yield* open(made);
      click(opened, "B.html");
      key("Delete");
      key("z", { ctrlKey: true });
      yield* until(() => expect(project(opened).canvas.order).toHaveLength(2));
      key("z", { ctrlKey: true, shiftKey: true });
      yield* until(() => expect(project(opened).canvas.order).toEqual(["A.html"]));
    }).pipe(Effect.scoped),
  );
});

describe("moving and sizing a board (E36)", () => {
  it.effect("a drag is one change, made when the pointer lets go", () =>
    Effect.gen(function* dragging() {
      const made = artifact();
      const opened = yield* open(made);
      const zoom = (() => {
        const fact = opened.facts.filter((f) => f.kind === "reflect").at(-1);
        return fact?.kind === "reflect" ? fact.zoom : 1;
      })();
      const label = board(opened, "A.html").querySelector(".label");
      expect(label).not.toBeNull();
      if (label !== null) {
        drag(label, { x: 10, y: 10 }, { x: 80, y: 40 });
      }
      const moved = project(opened).canvas.boards["A.html"];
      expect(moved?.x).toBeCloseTo(80 / zoom, 1);
      expect(moved?.y).toBeCloseTo(40 / zoom, 1);
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(made.writes).toHaveLength(1));
      expect(Object.keys(made.writes[0]?.files ?? {})).toEqual([CANVAS_PATH]);
    }).pipe(Effect.scoped),
  );

  it.effect("a press that moves less than the slop changes nothing", () =>
    Effect.gen(function* clicking() {
      const made = artifact();
      const opened = yield* open(made);
      const label = board(opened, "A.html").querySelector(".label");
      if (label !== null) {
        drag(label, { x: 10, y: 10 }, { x: 2, y: 1 });
      }
      expect(project(opened).canvas.boards["A.html"]).toEqual(CANVAS.boards["A.html"]);
      yield* TestClock.adjust("800 millis");
      yield* quiet;
      expect(made.writes).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("the handle sizes the board, never below the minimum", () =>
    Effect.gen(function* sizing() {
      const made = artifact();
      const opened = yield* open(made);
      const handle = board(opened, "A.html").querySelector(".handle");
      expect(handle).not.toBeNull();
      if (handle !== null) {
        drag(handle, { x: 10, y: 10 }, { x: -100000, y: -100000 });
      }
      expect(project(opened).canvas.boards["A.html"]).toMatchObject({ w: 40, h: 40 });
    }).pipe(Effect.scoped),
  );

  it.effect("undoes a drag", () =>
    Effect.gen(function* undoing() {
      const made = artifact();
      const opened = yield* open(made);
      const label = board(opened, "A.html").querySelector(".label");
      if (label !== null) {
        drag(label, { x: 10, y: 10 }, { x: 80, y: 40 });
      }
      key("z", { ctrlKey: true });
      yield* until(() =>
        expect(project(opened).canvas.boards["A.html"]).toEqual(CANVAS.boards["A.html"]),
      );
    }).pipe(Effect.scoped),
  );
});

describe("a canvas saved elsewhere first (E37)", () => {
  it.effect("merges, and keeps the board both sides changed as a copy", () =>
    Effect.gen(function* merging() {
      const made = artifact();
      const opened = yield* open(made);

      retype(opened, "A.html", "h1", "Mine");
      expect(project(opened).files["A.html"]).toContain("Mine");
      made.commit({ "project/A.html": "<h1>Theirs</h1>" });
      yield* TestClock.adjust("800 millis");

      yield* until(() => expect(opened.phase()).toBe("idle"));
      expect(made.server.files.get("project/A.html")).toBe("<h1>Theirs</h1>");
      const copy = made.server.files.get("project/A-mine.html");
      expect(copy).toContain("Mine");
      const canvas = saved(made);
      expect(canvas.order).toContain("A-mine.html");
      expect(canvas.boards["A-mine.html"]?.title).toBe("A (my edit)");
      // The page now shows the merge.
      expect(project(opened).canvas.order).toContain("A-mine.html");
      expect(nulls(made)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the remote board and the page's move when nothing clashes", () =>
    Effect.gen(function* disjoint() {
      const made = artifact();
      const opened = yield* open(made);
      const label = board(opened, "A.html").querySelector(".label");
      if (label !== null) {
        drag(label, { x: 10, y: 10 }, { x: 80, y: 40 });
      }
      made.commit({ "project/B.html": "<h1>Theirs</h1>" });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.phase()).toBe("idle"));
      expect(made.server.files.get("project/B.html")).toBe("<h1>Theirs</h1>");
      expect(saved(made).boards["A.html"]?.x).not.toBe(0);
      expect(made.server.files.has("project/A-mine.html")).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("a merge that cannot be made (E38)", () => {
  it.effect("does not settle by itself, says so and still resolves", () =>
    Effect.gen(function* failing() {
      const made = artifact();
      made.knobs.failMine = true;
      const opened = yield* open(made);

      retype(opened, "A.html", "h1", "Mine");
      made.commit({ "project/A.html": "<h1>Theirs</h1>" });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.status()).toContain("this page only"));
      yield* quiet;
      // No settling: still in conflict, and nothing was saved over the other side.
      expect(opened.phase()).toBe("conflict");
      expect(made.server.files.get("project/A.html")).toBe("<h1>Theirs</h1>");
      expect(made.server.files.has("project/A-mine.html")).toBe(false);

      opened.session.resolve("theirs");
      yield* until(() => expect(opened.phase()).toBe("idle"));
      expect(project(opened).files["A.html"]).toBe("<h1>Theirs</h1>");
    }).pipe(Effect.scoped),
  );

  it.effect("keep mine merges once the copy can be written", () =>
    Effect.gen(function* retrying() {
      const made = artifact();
      made.knobs.failMine = true;
      const opened = yield* open(made);

      retype(opened, "A.html", "h1", "Mine");
      made.commit({ "project/A.html": "<h1>Theirs</h1>" });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.status()).toContain("this page only"));

      made.knobs.failMine = false;
      opened.session.resolve("mine");
      yield* until(() => expect(opened.phase()).toBe("idle"));
      expect(made.server.files.get("project/A-mine.html")).toContain("Mine");
      expect(made.server.files.get("project/A.html")).toBe("<h1>Theirs</h1>");
    }).pipe(Effect.scoped),
  );
});

describe("a viewer (E39)", () => {
  it.effect("can change nothing and writes nothing", () =>
    Effect.gen(function* viewing() {
      const made = artifact({ canEdit: false });
      const opened = yield* open(made);
      const before = project(opened);
      expect(document.body.classList.contains("readonly")).toBe(true);

      opened.session.command("add-board");
      opened.session.command("add-note");
      opened.session.command("undo");
      const label = board(opened, "A.html").querySelector(".label");
      if (label !== null) {
        drag(label, { x: 10, y: 10 }, { x: 80, y: 40 });
      }
      const handle = board(opened, "A.html").querySelector(".handle");
      if (handle !== null) {
        drag(handle, { x: 10, y: 10 }, { x: 80, y: 40 });
      }
      key("Delete");
      key("z", { ctrlKey: true });
      const target = board(opened, "A.html")
        .querySelector<HTMLElement>(".surface")
        ?.shadowRoot?.querySelector("h1");
      target?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, composed: true }));
      const paste = new Event("paste", { bubbles: true });
      Object.defineProperty(paste, "clipboardData", {
        value: {
          files: { item: () => new File([new Uint8Array([1])], "a.png", { type: "image/png" }) },
        },
      });
      document.dispatchEvent(paste);
      yield* TestClock.adjust("800 millis");
      yield* quiet;

      expect(project(opened)).toEqual(before);
      expect(made.writes).toEqual([]);
      expect(made.remembered).toEqual([]);
      expect(document.querySelector("[contenteditable]")).toBeNull();
      expect(opened.host.querySelector("#panel [data-edit]")).toBeNull();
      expect(opened.host.querySelector("#panel")?.textContent).toContain(
        "You can view this canvas",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("plays a board on a click", () =>
    Effect.gen(function* playing() {
      const made = artifact({ canEdit: false });
      const opened = yield* open(made);
      click(opened, "A.html");
      expect(opened.host.querySelector<HTMLElement>("#player")?.hidden).toBe(false);
      expect(document.body.classList.contains("playing")).toBe(true);
      key("Escape");
      expect(opened.host.querySelector<HTMLElement>("#player")?.hidden).toBe(true);
    }).pipe(Effect.scoped),
  );
});

describe("the outline (E40)", () => {
  it.effect("follows the selection through pan, zoom and edits without a frame callback", () =>
    Effect.gen(function* outlining() {
      const frames = vi.spyOn(window, "requestAnimationFrame");
      const made = artifact();
      const opened = yield* open(made);
      const pick = opened.host.querySelector<HTMLElement>("#pick");
      expect(pick).not.toBeNull();

      click(opened, "A.html");
      expect(pick?.hidden).toBe(false);
      opened.session.command("zoom-in");
      opened.session.command("fit");
      const view = opened.host.querySelector("#view");
      view?.dispatchEvent(
        new WheelEvent("wheel", { deltaX: 30, deltaY: 20, bubbles: true, cancelable: true }),
      );
      retype(opened, "A.html", "h1", "Changed");
      yield* quiet;

      expect(frames).not.toHaveBeenCalled();
      frames.mockRestore();
    }).pipe(Effect.scoped),
  );

  it.effect("stays hidden for a viewer", () =>
    Effect.gen(function* hidden() {
      const made = artifact({ canEdit: false });
      const opened = yield* open(made);
      const pick = opened.host.querySelector<HTMLElement>("#pick");
      expect(pick?.hidden).toBe(true);
    }).pipe(Effect.scoped),
  );
});

describe("a picture saved while someone else commits (E42)", () => {
  const picture = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
  const paste = (): void => {
    const event = new Event("paste", { bubbles: true });
    Object.defineProperty(event, "clipboardData", { value: { files: { item: () => picture } } });
    document.dispatchEvent(event);
  };

  it.effect("moves the base when only the picture moved the head", () =>
    Effect.gen(function* alone() {
      const made = artifact();
      const opened = yield* open(made);
      paste();
      yield* until(() =>
        expect(
          made.writes.some((w) => Object.keys(w.files).some((p) => p.startsWith("project/img/"))),
        ).toBe(true),
      );
      const picture = made.writes.length;
      opened.session.command("add-note");
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(made.writes.length).toBeGreaterThan(picture));
      yield* until(() => expect(opened.phase()).toBe("idle"));
      // The save after the picture met the head it had moved: no stale write, no copies.
      expect(made.writes.slice(picture).every((w) => w.base === 2)).toBe(true);
      expect(made.server.files.has("project/A-mine.html")).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves the base alone when a collaborator committed first", () =>
    Effect.gen(function* raced() {
      const made = artifact();
      const opened = yield* open(made);
      opened.session.command("add-note");
      // The collaborator adds a board to the canvas: a save from a base that wrongly moved past
      // their commit would write the page's canvas over it.
      made.commit({
        [CANVAS_PATH]: canvasText({
          ...CANVAS,
          boards: { ...CANVAS.boards, "C.html": { x: 0, y: 400, w: 400, h: 300 } },
          order: [...CANVAS.order, "C.html"],
        }),
        "project/C.html": "<h1>Gamma</h1>",
      });
      paste();
      yield* until(() =>
        expect(
          made.writes.some((w) => Object.keys(w.files).some((p) => p.startsWith("project/img/"))),
        ).toBe(true),
      );
      yield* TestClock.adjust("800 millis");
      // The picture did not carry the page past the commit it has not seen: the note still
      // meets a stale base and the merge keeps the collaborator's board.
      yield* until(() => expect(opened.phase()).toBe("idle"));
      expect(made.server.files.get("project/C.html")).toBe("<h1>Gamma</h1>");
      expect(Object.keys(saved(made).notes)).toHaveLength(1);
      expect(saved(made).order).toContain("C.html");
    }).pipe(Effect.scoped),
  );
});

describe("what the selection leaves behind", () => {
  it.effect("keeps the last of a run of selections", () =>
    Effect.gen(function* remembering() {
      const made = artifact();
      const opened = yield* open(made);
      click(opened, "A.html");
      click(opened, "B.html");
      yield* TestClock.adjust("499 millis");
      expect(made.remembered).toEqual([]);
      yield* TestClock.adjust("2 millis");
      yield* until(() => expect(made.remembered).toHaveLength(1));
      expect(made.remembered[0]).toMatchObject({
        path: "users/u1/view",
        data: { board: "B.html", tag: "board" },
      });
    }).pipe(Effect.scoped),
  );
});

describe("a remote version", () => {
  it.effect("is drawn when the page has no edit of its own", () =>
    Effect.gen(function* remote() {
      const made = artifact();
      const opened = yield* open(made);
      made.commit({ "project/B.html": "<h1>Elsewhere</h1>" });
      window.dispatchEvent(new CustomEvent(VERSION_EVENT, { detail: {} }));
      yield* until(() => expect(project(opened).files["B.html"]).toBe("<h1>Elsewhere</h1>"));
      expect(project(opened).files["A.html"]).toBe(ALPHA);
    }).pipe(Effect.scoped),
  );
});

/** An element inside a board's own DOM. */
const inside = (opened: Open, name: string, selector: string): HTMLElement => {
  const found = board(opened, name)
    .querySelector<HTMLElement>(".surface")
    ?.shadowRoot?.querySelector<HTMLElement>(selector);
  assert(found !== null && found !== undefined, `no ${selector} in ${name}`);
  return found;
};

const press = { x: 10, y: 10 };
const still = { x: 0, y: 0 };

describe("a viewer clicking a link (R1-7)", () => {
  it.effect("does not also start the player", () =>
    Effect.gen(function* linking() {
      const files = seed();
      files.set("project/A.html", '<a href="https://x.test/a">go</a>');
      const made = artifact({ canEdit: false, files });
      const opened = yield* open(made);
      drag(inside(opened, "A.html", "a"), press, still);
      expect(opened.host.querySelector<HTMLElement>("#player")?.hidden).toBe(true);
      // A press beside the link still plays the board.
      click(opened, "A.html");
      expect(opened.host.querySelector<HTMLElement>("#player")?.hidden).toBe(false);
    }).pipe(Effect.scoped),
  );
});

describe("a click on a part of a board (C2, C3)", () => {
  it.effect("keeps the part selected, and empty canvas clears it", () =>
    Effect.gen(function* selecting() {
      const opened = yield* open(artifact());
      drag(inside(opened, "A.html", "h1"), press, still);
      expect(opened.session.controller.selected()).toMatchObject({ kind: "el", name: "A.html" });
      drag(opened.host.querySelector("#view") ?? opened.host, { x: 900, y: 900 }, still);
      expect(opened.session.controller.selected().kind).toBe("none");
    }).pipe(Effect.scoped),
  );

  it.effect("captures the pointer for a drag only", () =>
    Effect.gen(function* capturing() {
      const opened = yield* open(artifact());
      const view = opened.host.querySelector<HTMLElement>("#view");
      assert(view !== null, "no view");
      const capture = vi.fn<(id: number) => void>();
      Object.defineProperty(view, "setPointerCapture", { value: capture, configurable: true });
      drag(inside(opened, "A.html", "h1"), press, still);
      expect(capture).not.toHaveBeenCalled();
      drag(view, { x: 900, y: 900 }, { x: 40, y: 0 });
      expect(capture).toHaveBeenCalledTimes(1);
    }).pipe(Effect.scoped),
  );
});

describe("a redraw during a direct edit (R1-6)", () => {
  it.effect("does not leave the keyboard and double click dead", () =>
    Effect.gen(function* redrawing() {
      const made = artifact();
      const opened = yield* open(made);
      click(opened, "A.html");
      const first = inside(opened, "A.html", "h1");
      first.dispatchEvent(
        new MouseEvent("dblclick", { bubbles: true, composed: true, cancelable: true }),
      );
      expect(first.hasAttribute("contenteditable")).toBe(true);

      // Someone else's change redraws the board under the edit; the blur never comes.
      made.commit({ "project/A.html": "<h1>Theirs</h1>" });
      window.dispatchEvent(new CustomEvent(VERSION_EVENT, { detail: {} }));
      yield* until(() => expect(project(opened).files["A.html"]).toBe("<h1>Theirs</h1>"));
      expect(first.isConnected).toBe(false);

      const next = inside(opened, "A.html", "h1");
      next.dispatchEvent(
        new MouseEvent("dblclick", { bubbles: true, composed: true, cancelable: true }),
      );
      expect(next.hasAttribute("contenteditable")).toBe(true);
      next.dispatchEvent(new Event("blur"));

      click(opened, "A.html");
      key("Delete");
      expect(project(opened).canvas.order).toEqual(["B.html"]);
    }).pipe(Effect.scoped),
  );
});

describe("a redraw that detaches the edited element (R2-2)", () => {
  const edit = (opened: Open): HTMLElement => {
    click(opened, "A.html");
    const el = inside(opened, "A.html", "h1");
    el.dispatchEvent(
      new MouseEvent("dblclick", { bubbles: true, composed: true, cancelable: true }),
    );
    expect(el.hasAttribute("contenteditable")).toBe(true);
    return el;
  };

  it.effect("still reorders the boards", () =>
    Effect.gen(function* reordering() {
      const made = artifact();
      const opened = yield* open(made);
      const first = edit(opened);
      made.commit({
        "project/A.html": "<h1>Theirs</h1>",
        [CANVAS_PATH]: canvasText({ ...CANVAS, order: ["B.html", "A.html"] }),
      });
      window.dispatchEvent(new CustomEvent(VERSION_EVENT, { detail: {} }));
      yield* until(() => expect(project(opened).canvas.order).toEqual(["B.html", "A.html"]));
      expect(first.isConnected).toBe(false);
      const drawn = Array.from(opened.host.querySelectorAll(".board")).map((el) => el.textContent);
      expect(drawn).toEqual(["B", "A"]);
    }).pipe(Effect.scoped),
  );

  it.effect("still takes a pasted picture", () =>
    Effect.gen(function* pasting() {
      const made = artifact();
      const opened = yield* open(made);
      edit(opened).remove();
      const event = new Event("paste", { bubbles: true });
      const picture = new File([new Uint8Array([1])], "a.png", { type: "image/png" });
      Object.defineProperty(event, "clipboardData", { value: { files: { item: () => picture } } });
      document.dispatchEvent(event);
      yield* until(() =>
        expect(
          made.writes.some((w) => Object.keys(w.files).some((p) => p.startsWith("project/img/"))),
        ).toBe(true),
      );
    }).pipe(Effect.scoped),
  );
});

describe("a name that is on every object (R1-5)", () => {
  it.effect("is not drawn, and the view stays a number", () =>
    Effect.gen(function* naming() {
      const files = seed();
      files.set(
        CANVAS_PATH,
        JSON.stringify({ ...CANVAS, order: ["toString", "A.html", "B.html"] }),
      );
      const opened = yield* open(artifact({ files }));
      expect(project(opened).canvas.order).toEqual(["A.html", "B.html"]);
      const world = opened.host.querySelector<HTMLElement>("#world");
      expect(world?.getAttribute("style") ?? "").not.toContain("NaN");
      expect(opened.host.querySelectorAll(".board")).toHaveLength(2);
    }).pipe(Effect.scoped),
  );
});

describe("an edit made while the copies are written (C1)", () => {
  it.effect("is laid over the merge, not lost to it", () =>
    Effect.gen(function* racing() {
      const made = artifact();
      const opened = yield* open(made);
      retype(opened, "A.html", "h1", "Mine");
      made.knobs.duringMine = () => retype(opened, "B.html", "h1", "Late");
      made.commit({ "project/A.html": "<h1>Theirs</h1>" });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.phase()).toBe("idle"));
      yield* TestClock.adjust("800 millis");

      expect(project(opened).files["B.html"]).toContain("Late");
      expect(project(opened).files["A-mine.html"]).toContain("Mine");
      yield* until(() => expect(made.server.files.get("project/B.html")).toContain("Late"));
      expect(made.server.files.get("project/A-mine.html")).toContain("Mine");
    }).pipe(Effect.scoped),
  );
});
