// @vitest-environment happy-dom
import { assert, describe, expect, it, vi } from "@effect/vitest";
import { Effect, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { BridgeError, type DocBridge, type FileBody } from "../src/doc/bridge.ts";
import {
  addSlide,
  CANVAS_PATH,
  canvasText,
  deckFromFiles,
  slidePath,
  starterDeck,
  type Deck,
} from "../src/slides/deck.ts";
import {
  startSlidesSession,
  VERSION_EVENT,
  type SlidesFact,
  type SlidesSession,
} from "../src/slides/session.ts";

const deckOf = (...bodies: ReadonlyArray<string>): Deck => {
  let deck: Deck = starterDeck("Talk");
  for (const _body of bodies.slice(1)) {
    deck = addSlide(deck).deck;
  }
  return {
    ...deck,
    slides: Object.fromEntries(deck.order.map((name, index) => [name, bodies[index] ?? ""])),
  };
};

const filesOf = (deck: Deck): Map<string, FileBody> => {
  const files = new Map<string, FileBody>([[CANVAS_PATH, canvasText(deck)]]);
  for (const name of deck.order) {
    files.set(slidePath(name), deck.slides[name] ?? "");
  }
  return files;
};

/** An artifact the test moves by hand, and a bridge over it that can be made to fail. */
const artifact = (initial: Map<string, FileBody> | undefined, canEdit = true) => {
  const server = {
    version: 1,
    title: "Talk",
    files: initial ?? new Map<string, FileBody>(),
  };
  const writes: Array<{ readonly paths: ReadonlyArray<string>; readonly base: number }> = [];
  const knobs = { canEdit, failRead: new Set<string>(), failMine: false };
  const commit = (files: Readonly<Record<string, FileBody>>): number => {
    server.version += 1;
    for (const [path, body] of Object.entries(files)) {
      server.files.set(path, body);
    }
    return server.version;
  };
  const bridge: DocBridge = {
    me: Effect.sync(() => ({ canEdit: knobs.canEdit })),
    info: Effect.sync(() => ({
      version: server.version,
      title: server.title,
      files: Array.from(server.files.keys()),
    })),
    read: (path) =>
      Effect.sync(() => {
        const body = server.files.get(path);
        return knobs.failRead.has(path) || typeof body !== "string" ? undefined : body;
      }),
    write: (files, { base }) =>
      Effect.gen(function* write() {
        writes.push({ paths: Object.keys(files), base });
        const mine = Object.keys(files).every((path) => path.endsWith("-mine.html"));
        if (knobs.failMine && mine) {
          return yield* new BridgeError({ message: "disk full", stale: false });
        }
        if (base !== server.version) {
          return yield* new BridgeError({ message: "409 conflict: base moved", stale: true });
        }
        return { version: commit(files) };
      }),
    rename: () => Effect.sync(() => commit({})),
    live: Effect.void,
  };
  return { server, writes, knobs, bridge, commit };
};

type Artifact = ReturnType<typeof artifact>;

interface Open {
  readonly session: SlidesSession;
  readonly host: HTMLElement;
  readonly facts: Array<SlidesFact>;
  readonly status: () => string;
  readonly phase: () => string;
  readonly canEdit: () => boolean;
}

const open = (made: Artifact): Effect.Effect<Open, never, Scope.Scope> =>
  Effect.gen(function* opening() {
    const host = document.createElement("div");
    document.body.append(host);
    const facts: Array<SlidesFact> = [];
    const session = yield* startSlidesSession(host, made.bridge, (fact) => facts.push(fact));
    const last = (): SlidesFact | undefined =>
      facts.filter((fact) => fact.kind === "status").at(-1);
    return {
      session,
      host,
      facts,
      status: () => {
        const fact = last();
        return fact?.kind === "status" ? fact.text : "";
      },
      phase: () => {
        const fact = last();
        return fact?.kind === "status" ? fact.phase : "";
      },
      canEdit: () => {
        const fact = last();
        return fact?.kind === "status" && fact.canEdit;
      },
    };
  });

interface ShotHook {
  readonly target: () => Element;
  readonly slides: { readonly count: () => number; readonly show: (index: number) => unknown };
}

const slideEl = (opened: Open): HTMLElement => {
  const found = opened.host.querySelector("#slide");
  assert.instanceOf(found, HTMLElement);
  return found;
};

/** Type on the slide the way the browser reports it. */
const type = (opened: Open, html: string): void => {
  const slide = slideEl(opened);
  slide.innerHTML = html;
  slide.dispatchEvent(new Event("input", { bubbles: true }));
};

const until = (check: () => void): Effect.Effect<void> =>
  Effect.promise(() => vi.waitFor(check, { timeout: 2000 }));

const quiet = Effect.promise(() => new Promise<void>((done) => setTimeout(done, 30)));

const announce = (): void => {
  window.dispatchEvent(new CustomEvent(VERSION_EVENT, { detail: {} }));
};

const saved = (made: Artifact, path: string): string => {
  const body = made.server.files.get(path);
  return typeof body === "string" ? body : "";
};

describe("opening a deck", () => {
  it.effect("shows the slides of the artifact", () =>
    Effect.gen(function* loading() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>", "<h1>Two</h1>")));
      const opened = yield* open(made);
      expect(slideEl(opened).innerHTML).toBe("<h1>One</h1>");
      expect(opened.host.querySelectorAll(".thumb")).toHaveLength(2);
      expect(opened.canEdit()).toBe(true);
      expect(opened.status()).toBe("Saved · v1");
    }).pipe(Effect.scoped),
  );

  it.effect("starts an empty artifact with one slide and writes nothing until an edit", () =>
    Effect.gen(function* fresh() {
      const made = artifact(undefined);
      const opened = yield* open(made);
      expect(opened.host.querySelectorAll(".thumb")).toHaveLength(1);
      yield* TestClock.adjust("5 seconds");
      yield* quiet;
      expect(made.writes).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("writes the canvas and the slide together on the first save of a new artifact", () =>
    Effect.gen(function* first() {
      const made = artifact(undefined);
      const opened = yield* open(made);
      type(opened, "<h1>Hello</h1>");
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(made.writes).toHaveLength(1));
      expect(made.writes[0]?.paths.slice().sort()).toEqual(
        [CANVAS_PATH, "project/Slide.html"].sort(),
      );
      expect(saved(made, "project/Slide.html")).toBe("<h1>Hello</h1>");
      yield* until(() => expect(opened.status()).toBe("Saved · v2"));
    }).pipe(Effect.scoped),
  );
});

describe("saving", () => {
  it.effect("writes only the slide that changed, after the pause", () =>
    Effect.gen(function* editing() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>", "<h1>Two</h1>")));
      const opened = yield* open(made);
      type(opened, "<h1>One!</h1>");
      yield* until(() => expect(opened.phase()).toBe("debouncing"));
      expect(made.writes).toEqual([]);
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(made.writes).toHaveLength(1));
      expect(made.writes[0]).toEqual({ paths: ["project/Slide.html"], base: 1 });
      yield* until(() => expect(opened.status()).toBe("Saved · v2"));
    }).pipe(Effect.scoped),
  );

  it.effect("writes the canvas and the new slide in one commit when a slide is added", () =>
    Effect.gen(function* adding() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>")));
      const opened = yield* open(made);
      opened.session.act("add");
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(made.writes).toHaveLength(1));
      expect(made.writes[0]?.paths.slice().sort()).toEqual(
        [CANVAS_PATH, "project/Slide-2.html"].sort(),
      );
      const canvas = deckFromFiles(saved(made, CANVAS_PATH), () => "");
      expect(canvas?.order).toEqual(["Slide", "Slide-2"]);
      expect(canvas?.boards["Slide-2"]).toEqual({ x: 1360, y: 0, w: 1280, h: 720 });
    }).pipe(Effect.scoped),
  );

  it.effect("undoes an added slide with the machine's history", () =>
    Effect.gen(function* undoing() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>")));
      const opened = yield* open(made);
      opened.session.act("add");
      expect(opened.host.querySelectorAll(".thumb")).toHaveLength(2);
      opened.session.act("undo");
      yield* until(() => expect(opened.host.querySelectorAll(".thumb")).toHaveLength(1));
    }).pipe(Effect.scoped),
  );
});

describe("a conflict", () => {
  it.effect("keeps the user's slides in the merge file and never forks", () =>
    Effect.gen(function* conflicting() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>", "<h1>Two</h1>")));
      const opened = yield* open(made);

      type(opened, "<h1>Mine</h1>");
      made.commit({ [slidePath("Slide")]: "<h1>Theirs</h1>" });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.phase()).toBe("conflict"));
      yield* until(() => expect(opened.status()).toContain("project/slides-mine.html"));

      const mine = saved(made, "project/slides-mine.html");
      expect(mine).toContain("<h1>Mine</h1>");
      expect(mine).toContain("<h1>Two</h1>");
      expect(saved(made, slidePath("Slide"))).toBe("<h1>Theirs</h1>");
      expect(made.writes.every((write) => !write.paths.some((path) => /fork/iu.test(path)))).toBe(
        true,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("says so truthfully when the merge file cannot be written, and still resolves", () =>
    Effect.gen(function* failing() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>")));
      made.knobs.failMine = true;
      const opened = yield* open(made);

      type(opened, "<h1>Mine</h1>");
      made.commit({ [slidePath("Slide")]: "<h1>Theirs</h1>" });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.status()).toContain("this page only"));
      expect(opened.status()).not.toContain("slides-mine.html");

      opened.session.resolve("theirs");
      yield* until(() => expect(opened.phase()).toBe("idle"));
      expect(slideEl(opened).innerHTML).toBe("<h1>Theirs</h1>");
    }).pipe(Effect.scoped),
  );

  it.effect("writes the whole deck, the canvas and every slide, when mine is kept", () =>
    Effect.gen(function* keeping() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>", "<h1>Two</h1>")));
      const opened = yield* open(made);

      type(opened, "<h1>Mine</h1>");
      made.commit({ [slidePath("Slide-2")]: "<h1>Theirs</h1>" });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.phase()).toBe("conflict"));
      const before = made.writes.length;

      opened.session.resolve("mine");
      yield* until(() => expect(opened.phase()).toBe("idle"));
      const resolving = made.writes
        .slice(before)
        .filter((write) => !write.paths.some((path) => path.endsWith("-mine.html")));
      expect(resolving).toHaveLength(1);
      expect(resolving[0]?.paths.slice().sort()).toEqual(
        [CANVAS_PATH, slidePath("Slide"), slidePath("Slide-2")].sort(),
      );
      expect(saved(made, slidePath("Slide"))).toBe("<h1>Mine</h1>");
      expect(saved(made, slidePath("Slide-2"))).toBe("<h1>Two</h1>");
    }).pipe(Effect.scoped),
  );

  it.effect("takes the other side, or saves over it on request", () =>
    Effect.gen(function* settling() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>")));
      const opened = yield* open(made);

      type(opened, "<h1>Mine</h1>");
      made.commit({ [slidePath("Slide")]: "<h1>Theirs</h1>" });
      yield* TestClock.adjust("800 millis");
      yield* until(() => expect(opened.phase()).toBe("conflict"));

      opened.session.resolve("mine");
      yield* until(() => expect(saved(made, slidePath("Slide"))).toBe("<h1>Mine</h1>"));
      yield* until(() => expect(opened.phase()).toBe("idle"));
    }).pipe(Effect.scoped),
  );
});

describe("a deck that may not be edited", () => {
  it.effect("is view only and never writes, whatever is done to the page", () =>
    Effect.gen(function* viewing() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>")), false);
      const opened = yield* open(made);
      expect(opened.canEdit()).toBe(false);
      expect(opened.status()).toBe("View only · v1");
      expect(slideEl(opened).hasAttribute("contenteditable")).toBe(false);

      type(opened, "<h1>Hacked</h1>");
      for (const action of [
        "add",
        "duplicate",
        "delete",
        "earlier",
        "later",
        "undo",
        "redo",
      ] as const) {
        opened.session.act(action);
      }
      yield* TestClock.adjust("5 seconds");
      yield* quiet;
      expect(made.writes).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("becomes editable when the right arrives", () =>
    Effect.gen(function* granted() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>")), false);
      const opened = yield* open(made);
      made.knobs.canEdit = true;
      yield* TestClock.adjust("4 seconds");
      yield* until(() => expect(opened.canEdit()).toBe(true));
      expect(slideEl(opened).getAttribute("contenteditable")).toBe("true");
    }).pipe(Effect.scoped),
  );
});

describe("a deck that cannot be read", () => {
  it.effect("is view only and never replaced by a starter deck", () =>
    Effect.gen(function* unreadable() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>")));
      made.knobs.failRead.add(CANVAS_PATH);
      const opened = yield* open(made);
      expect(opened.canEdit()).toBe(false);
      expect(opened.status()).toBe("The deck could not be read. View only.");
      type(opened, "<h1>Typed</h1>");
      opened.session.act("add");
      yield* TestClock.adjust("5 seconds");
      yield* quiet;
      expect(made.writes).toEqual([]);
      expect(saved(made, CANVAS_PATH)).toContain('"title"');
    }).pipe(Effect.scoped),
  );

  it.effect("is view only when a listed slide cannot be read", () =>
    Effect.gen(function* partial() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>", "<h1>Two</h1>")));
      made.knobs.failRead.add(slidePath("Slide-2"));
      const opened = yield* open(made);
      expect(opened.canEdit()).toBe(false);
      opened.session.act("delete");
      yield* TestClock.adjust("5 seconds");
      yield* quiet;
      expect(made.writes).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

describe("a newer version from elsewhere", () => {
  it.effect("is shown when the page is idle", () =>
    Effect.gen(function* remote() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>")));
      const opened = yield* open(made);
      made.commit({ [slidePath("Slide")]: "<h1>Elsewhere</h1>" });
      announce();
      yield* until(() => expect(slideEl(opened).innerHTML).toBe("<h1>Elsewhere</h1>"));
      expect(made.writes).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("is found by the poll without an announcement", () =>
    Effect.gen(function* polling() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>")));
      const opened = yield* open(made);
      made.commit({ [slidePath("Slide")]: "<h1>Polled</h1>" });
      yield* TestClock.adjust("4 seconds");
      yield* until(() => expect(slideEl(opened).innerHTML).toBe("<h1>Polled</h1>"));
    }).pipe(Effect.scoped),
  );

  it.effect("does not wipe what is being typed", () =>
    Effect.gen(function* typing() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>")));
      const opened = yield* open(made);
      type(opened, "<h1>Typing</h1>");
      made.commit({ [slidePath("Slide")]: "<h1>Elsewhere</h1>" });
      announce();
      yield* quiet;
      expect(slideEl(opened).innerHTML).toBe("<h1>Typing</h1>");
    }).pipe(Effect.scoped),
  );

  it.effect("is ignored when the new deck cannot be read whole", () =>
    Effect.gen(function* torn() {
      const made = artifact(filesOf(deckOf("<h1>One</h1>")));
      const opened = yield* open(made);
      made.knobs.failRead.add(slidePath("Slide"));
      made.commit({ [slidePath("Slide")]: "<h1>Elsewhere</h1>" });
      announce();
      yield* quiet;
      expect(slideEl(opened).innerHTML).toBe("<h1>One</h1>");
    }).pipe(Effect.scoped),
  );
});

describe("the capture helper", () => {
  it.effect("registers the stage and the slide count, and shows each slide asked for", () =>
    Effect.gen(function* shooting() {
      const registered: Array<ShotHook> = [];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => Reflect.deleteProperty(globalThis, "pressbedShot")),
      );
      Object.defineProperty(globalThis, "pressbedShot", {
        value: { register: (hook: ShotHook) => registered.push(hook) },
        configurable: true,
      });
      const made = artifact(filesOf(deckOf("<h1>One</h1>", "<h1>Two</h1>")));
      const opened = yield* open(made);
      expect(registered).toHaveLength(1);
      const hook = registered[0];
      expect(hook?.slides.count()).toBe(2);
      hook?.slides.show(1);
      expect(hook?.target()).toBe(slideEl(opened));
      expect(slideEl(opened).innerHTML).toBe("<h1>Two</h1>");
      expect(hook?.target().closest("#player")).toBeNull();
    }).pipe(Effect.scoped),
  );

  it.effect("opens without a capture helper on the page", () =>
    Effect.gen(function* plain() {
      Reflect.deleteProperty(globalThis, "pressbedShot");
      const opened = yield* open(artifact(filesOf(deckOf("<h1>One</h1>"))));
      expect(slideEl(opened).innerHTML).toBe("<h1>One</h1>");
    }).pipe(Effect.scoped),
  );
});
