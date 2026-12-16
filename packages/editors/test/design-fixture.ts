/**
 * Shared set-up for the design tests: an artifact the test moves by hand, a bridge over it that can
 * be made to fail, and the gestures a person makes on the canvas.
 */
import { assert, vi } from "@effect/vitest";
import { Effect, type Scope } from "effect";
import { BridgeError } from "../src/doc/bridge.ts";
import { type DesignBridge, type DesignFileBody } from "../src/design/bridge.ts";
import { startDesignSession, type DesignFact, type DesignSession } from "../src/design/session.ts";
import { canvasText, CANVAS_PATH, type Canvas } from "../src/design/schema.ts";

export const CANVAS: Canvas = {
  boards: {
    "A.html": { x: 0, y: 0, w: 400, h: 300, title: "A" },
    "B.html": { x: 500, y: 0, w: 400, h: 300 },
  },
  order: ["A.html", "B.html"],
  notes: {},
};

export const ALPHA = "<h1>Alpha</h1>";
export const BETA = "<h1>Beta</h1>";

/** The files of an artifact that holds `CANVAS` and its two boards. */
export const seed = (): Map<string, string> =>
  new Map([
    [CANVAS_PATH, canvasText(CANVAS)],
    ["project/A.html", ALPHA],
    ["project/B.html", BETA],
  ]);

export interface Write {
  readonly files: Readonly<Record<string, DesignFileBody>>;
  readonly base: number;
}

export const artifact = (
  options: { readonly canEdit?: boolean; readonly files?: Map<string, string> } = {},
) => {
  const server = {
    version: 1,
    title: "Design",
    files: options.files ?? seed(),
  };
  const writes: Array<Write> = [];
  const remembered: Array<{ readonly path: string; readonly data: unknown }> = [];
  const knobs = {
    /** Writes that carry no canvas fail: the copies of a merge. */
    failMine: false,
    /** Runs while a copy is being written: what the person does in that time. */
    duringMine: undefined as (() => void) | undefined,
  };
  /** Something another person did: it moves the head. */
  const commit = (files: Readonly<Record<string, string | null>>): number => {
    server.version += 1;
    for (const [path, body] of Object.entries(files)) {
      if (body === null) {
        server.files.delete(path);
      } else {
        server.files.set(path, body);
      }
    }
    return server.version;
  };
  const bridge: DesignBridge = {
    me: Effect.succeed({ canEdit: options.canEdit ?? true, id: "u1" }),
    info: Effect.sync(() => ({
      version: server.version,
      title: server.title,
      files: Array.from(server.files.keys()),
      deck: false,
    })),
    read: (path) => Effect.sync(() => server.files.get(path)),
    write: (files, { base }) =>
      Effect.gen(function* write() {
        writes.push({ files, base });
        if (knobs.failMine && Object.keys(files).some((path) => /-mine\./u.test(path))) {
          return yield* new BridgeError({ message: "disk full", stale: false });
        }
        if (
          knobs.duringMine !== undefined &&
          Object.keys(files).some((path) => /-mine\./u.test(path))
        ) {
          const act = knobs.duringMine;
          knobs.duringMine = undefined;
          act();
        }
        if (base !== server.version) {
          return yield* new BridgeError({ message: "409 conflict: base moved", stale: true });
        }
        const version = server.version + 1;
        server.version = version;
        for (const [path, body] of Object.entries(files)) {
          if (body === null) {
            server.files.delete(path);
          } else if (typeof body === "string") {
            server.files.set(path, body);
          } else {
            server.files.set(path, "(binary)");
          }
        }
        return { version };
      }),
    live: Effect.void,
    remember: (path, data) =>
      Effect.sync(() => {
        remembered.push({ path, data });
      }),
    openLink: () => Effect.void,
  };
  return { server, writes, remembered, knobs, bridge, commit };
};

export type Artifact = ReturnType<typeof artifact>;

export interface Open {
  readonly session: DesignSession;
  readonly host: HTMLElement;
  readonly facts: Array<DesignFact>;
  readonly status: () => string;
  readonly phase: () => string;
}

export const open = (made: Artifact): Effect.Effect<Open, never, Scope.Scope> =>
  Effect.gen(function* opening() {
    document.body.replaceChildren();
    Object.defineProperty(window, "confirm", { value: () => true, configurable: true });
    const host = document.createElement("div");
    document.body.append(host);
    const facts: Array<DesignFact> = [];
    const session = yield* startDesignSession(host, made.bridge, (fact) => facts.push(fact));
    const last = (): DesignFact | undefined =>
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
    };
  });

export const until = (check: () => void): Effect.Effect<void> =>
  Effect.promise(() => vi.waitFor(check, { timeout: 2000 }));

/** A real pause, for what must not happen. */
export const quiet = Effect.promise(() => new Promise<void>((done) => setTimeout(done, 30)));

// ---- gestures

export const board = (opened: Open, name: string): HTMLElement => {
  const found = opened.host.querySelector<HTMLElement>(`.board[data-name="${name}"]`);
  assert(found !== null, `no board ${name}`);
  return found;
};

const pointerEvent = (type: string, x: number, y: number): MouseEvent => {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    button: 0,
  });
  Object.defineProperty(event, "pointerId", { value: 1 });
  return event;
};

/** Press on `target`, move to `to` and let go: a drag, or a click when `to` is `target`'s point. */
export const drag = (
  target: Element,
  from: { readonly x: number; readonly y: number },
  by: { readonly x: number; readonly y: number },
): void => {
  target.dispatchEvent(pointerEvent("pointerdown", from.x, from.y));
  window.dispatchEvent(pointerEvent("pointermove", from.x + by.x, from.y + by.y));
  window.dispatchEvent(pointerEvent("pointerup", from.x + by.x, from.y + by.y));
};

export const key = (name: string, init: KeyboardEventInit = {}): void => {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, ...init }));
};

/** Select a board the way a click does. */
export const click = (opened: Open, name: string): void => {
  drag(
    board(opened, name).querySelector(".label") ?? board(opened, name),
    { x: 10, y: 10 },
    { x: 0, y: 0 },
  );
};

/** Change the text of `selector` inside a board's own DOM: double click, type, leave. */
export const retype = (opened: Open, name: string, selector: string, text: string): void => {
  const root = board(opened, name).querySelector<HTMLElement>(".surface")?.shadowRoot;
  const target = root?.querySelector<HTMLElement>(selector);
  assert(target !== null && target !== undefined, `no ${selector} in ${name}`);
  target.dispatchEvent(
    new MouseEvent("dblclick", { bubbles: true, composed: true, cancelable: true }),
  );
  target.textContent = text;
  target.dispatchEvent(new Event("blur"));
};

export const project = (opened: Open) => opened.session.controller.project();
