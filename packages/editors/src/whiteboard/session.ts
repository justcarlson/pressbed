/// <reference lib="dom" />
/**
 * One open board: the database, the store and the DOM joined. The store reads the shapes at the
 * start and again every few seconds; the controller draws them. The page may ask to show a
 * comment with a window event, and may ask for a picture through the capture hook.
 */
import { Effect, Predicate, type Scope } from "effect";
import type { BoardDb } from "./bridge.ts";
import {
  type BoardAction,
  type BoardController,
  type BoardReflect,
  type ShowTarget,
  mountBoard,
} from "./controller.ts";
import { makeBoardStore } from "./store.ts";

/** How often the shapes are read when nothing tells the page they moved. */
const POLL = "4 seconds";

/**
 * A page may ask the board to show the shape a comment is about:
 * `new CustomEvent("pressbed:comment-show", { detail: { id, text } })`. The board pans and zooms to
 * the shape; it never scrolls.
 */
export const COMMENT_EVENT = "pressbed:comment-show";

export type BoardFact =
  | { readonly kind: "state"; readonly state: BoardReflect }
  | { readonly kind: "error"; readonly text: string };

export interface BoardSession {
  readonly controller: BoardController;
  readonly act: (action: BoardAction) => void;
}

const targetOf = (detail: unknown): ShowTarget => {
  const id: unknown = Predicate.hasProperty(detail, "id") ? detail.id : undefined;
  const text: unknown = Predicate.hasProperty(detail, "text") ? detail.text : undefined;
  return {
    id: typeof id === "string" ? id : undefined,
    text: typeof text === "string" ? text : undefined,
  };
};

/** Tell the capture helper which element holds the picture of the board. A page without the helper skips it. */
const registerShot = (controller: BoardController): void => {
  const shot: unknown = Reflect.get(globalThis, "pressbedShot");
  const register: unknown = Predicate.hasProperty(shot, "register") ? shot.register : undefined;
  if (Predicate.isFunction(register)) {
    Reflect.apply(register, shot, [{ target: () => controller.pictures()[0] }]);
  }
};

export const startBoardSession = (
  host: HTMLElement,
  db: BoardDb,
  report: (fact: BoardFact) => void,
): Effect.Effect<BoardSession, never, Scope.Scope> =>
  Effect.gen(function* start() {
    const me = yield* db.me;
    const store = makeBoardStore(db, {
      canEdit: me.canEdit,
      run: (effect) => {
        Effect.runFork(effect);
      },
      onError: (text) => report({ kind: "error", text }),
    });
    yield* store.refresh;
    const controller = mountBoard(host, store, {
      report: (state) => report({ kind: "state", state }),
    });
    yield* Effect.addFinalizer(() => Effect.sync(controller.destroy));
    registerShot(controller);

    const check = Effect.gen(function* poll() {
      const now = yield* db.me;
      store.setCanEdit(now.canEdit);
      yield* store.refresh;
    });
    yield* Effect.sleep(POLL).pipe(Effect.andThen(check), Effect.forever, Effect.forkScoped);

    const onComment = (event: Event): void => {
      controller.showComment(targetOf(Reflect.get(event, "detail")));
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => window.addEventListener(COMMENT_EVENT, onComment)),
      () => Effect.sync(() => window.removeEventListener(COMMENT_EVENT, onComment)),
    );

    return { controller, act: controller.act };
  });
