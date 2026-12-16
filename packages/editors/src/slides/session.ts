/// <reference lib="dom" />
/**
 * One open deck: the sync machine, the bridge and the surface, joined. The surface reports edits;
 * the machine debounces, saves, keeps the history and handles a stale base; the session reads the
 * deck from the artifact, carries each remote version to the machine, and tells the capture
 * helper how to shoot each slide.
 *
 * The deck is one text for the machine (see `deck.ts`), so a save is one commit of every file that
 * changed. A save that meets a stale base puts the user's slides in `project/slides-mine.html` and
 * never forks the artifact.
 */
import { createEffectActor, sendAndAwait } from "@xstate/effect";
import { Effect, Predicate, type Scope } from "effect";
import { type ArtifactInfo, type DocBridge, BridgeError } from "../doc/bridge.ts";
import { makeArtifactEditorSyncMachine, type SaveOutcome, type SyncEnv } from "../sync-machine.ts";
import {
  CANVAS_PATH,
  type Deck,
  changedFiles,
  deckFromFiles,
  parseDeck,
  serializeDeck,
  slidePath,
  starterDeck,
} from "./deck.ts";
import {
  mountSlides,
  type SlidesAction,
  type SlidesController,
  type SlidesReflect,
} from "./controller.ts";
import { sanitizeSlideHtml } from "./sanitize.ts";

export type SlidesPhase = "idle" | "debouncing" | "saving" | "conflict";

/** What the page learns about the deck. */
export type SlidesFact =
  | {
      readonly kind: "status";
      readonly text: string;
      readonly phase: SlidesPhase;
      readonly canEdit: boolean;
    }
  | { readonly kind: "reflect"; readonly state: SlidesReflect };

export interface SlidesSession {
  readonly controller: SlidesController;
  readonly act: (action: SlidesAction) => void;
  /** Settle a conflict: keep the slides on the page, or take the ones in the artifact. */
  readonly resolve: (choice: "mine" | "theirs") => void;
}

/** How often the head of the artifact is checked when nothing tells the page it moved. */
const POLL = "4 seconds";
/** A page may announce a new version: `new CustomEvent("pressbed:version", { detail: { version } })`. */
export const VERSION_EVENT = "pressbed:version";

const phaseOf = (value: unknown): SlidesPhase =>
  value === "debouncing" || value === "saving" || value === "conflict" ? value : "idle";

/** The merge file: the slides of the user, in order, as one page. */
const mineHtml = (body: string): string => {
  const deck = parseDeck(body);
  const sections =
    deck === undefined
      ? ""
      : deck.order
          .map(
            (name) =>
              `<section data-slide="${name.replace(/[^A-Za-z0-9._-]/gu, "")}">${sanitizeSlideHtml(deck.slides[name] ?? "")}</section>`,
          )
          .join("\n");
  return `<!doctype html>\n<meta charset="utf-8">\n<title>My slides</title>\n${sections}\n`;
};

/** The deck at the head of the artifact. `undefined` when a file that should be there cannot be read. */
const readDeck = (
  bridge: DocBridge,
  files: ReadonlyArray<string>,
): Effect.Effect<{ readonly deck: Deck | undefined; readonly complete: boolean }> =>
  Effect.gen(function* read() {
    const canvas = yield* bridge.read(CANVAS_PATH);
    if (canvas === undefined) {
      return { deck: undefined, complete: !files.includes(CANVAS_PATH) };
    }
    const outline = deckFromFiles(canvas, () => undefined);
    if (outline === undefined) {
      return { deck: undefined, complete: false };
    }
    const bodies = new Map<string, string>();
    let complete = true;
    for (const name of outline.order) {
      const body = yield* bridge.read(slidePath(name));
      if (body === undefined) {
        // A listed file that cannot be read is a read that failed; an unlisted one is a new slide.
        complete = complete && !files.includes(slidePath(name));
      } else {
        bodies.set(name, body);
      }
    }
    return { deck: deckFromFiles(canvas, (name) => bodies.get(name)), complete };
  });

export const startSlidesSession = (
  host: HTMLElement,
  bridge: DocBridge,
  report: (fact: SlidesFact) => void,
): Effect.Effect<SlidesSession, never, Scope.Scope> =>
  Effect.gen(function* start() {
    const me = yield* bridge.me;
    const info: ArtifactInfo | undefined = yield* bridge.info;
    const loaded = yield* readDeck(bridge, info?.files ?? []);
    // A deck that exists but cannot be read is never replaced by a starter deck: the page is view only.
    const failed =
      !loaded.complete || (loaded.deck === undefined && info?.files.includes(CANVAS_PATH) === true);
    const first = loaded.deck ?? starterDeck(info?.title ?? "");
    const gate = { failed, canEdit: me.canEdit };
    const mayEdit = (): boolean => gate.canEdit && !gate.failed;
    /** The deck is in the artifact. Until it is, the first save writes every file. */
    const stored = { yes: loaded.deck !== undefined };

    /** The text the artifact held at the last save or remote version. Set once the machine exists. */
    const machine$ = { server: (): string | undefined => undefined };

    const env: SyncEnv = {
      save: ({ body, base }) =>
        Effect.gen(function* save() {
          const after = parseDeck(body);
          if (after === undefined) {
            return yield* new BridgeError({ message: "The deck is not saved.", stale: false });
          }
          const server = machine$.server();
          const before = stored.yes && server !== undefined ? parseDeck(server) : undefined;
          const files = changedFiles(before, after);
          if (Object.keys(files).length === 0) {
            return { kind: "committed", version: base } satisfies SaveOutcome;
          }
          return yield* bridge.write(files, { base }).pipe(
            Effect.map((result): SaveOutcome => {
              stored.yes = true;
              return { kind: "committed", version: result.version };
            }),
            Effect.catch((error) =>
              error.stale ? Effect.succeed<SaveOutcome>({ kind: "stale" }) : Effect.fail(error),
            ),
          );
        }),
      writeMine: ({ path, body }) =>
        bridge.info.pipe(
          Effect.flatMap((head) =>
            bridge.write({ [path]: mineHtml(body) }, { base: head?.version ?? 0 }),
          ),
          Effect.asVoid,
        ),
    };

    const syncMachine = makeArtifactEditorSyncMachine(env, { name: "slides" });
    const actor = yield* createEffectActor(syncMachine, {
      input: { doc: serializeDeck(first), base: info?.version ?? 0, canEdit: mayEdit() },
    });
    machine$.server = () => actor.getSnapshot().context.server;

    const statusOf = (): SlidesFact => {
      const { context, value } = actor.getSnapshot();
      const phase = phaseOf(value);
      const text = gate.failed
        ? "The deck could not be read. View only."
        : phase === "debouncing"
          ? "Unsaved changes"
          : phase === "saving"
            ? "Saving…"
            : phase === "conflict"
              ? context.mineFile !== ""
                ? `Saved elsewhere first. Your slides are in ${context.mineFile}.`
                : context.mineFailed
                  ? "Saved elsewhere first. Your slides are on this page only."
                  : "Saved elsewhere first. Keeping your slides aside…"
              : `${mayEdit() ? "Saved" : "View only"} · v${context.base}`;
      return { kind: "status", text, phase, canEdit: mayEdit() };
    };

    const send = (event: Parameters<typeof actor.send>[0]): Promise<void> =>
      Effect.runPromise(sendAndAwait(actor, event).pipe(Effect.ignore)).then(() => undefined);

    /** Edits sent to the machine and not yet taken: the surface is ahead of the machine while any are. */
    let pendingEdits = 0;
    /** The text the machine held when the subscriber last looked: a redraw follows a change of it only. */
    let lastLocal = actor.getSnapshot().context.local;
    /** The deck the surface shows, as one text. */
    const shown = { body: lastLocal };

    const history = () => {
      const { context } = actor.getSnapshot();
      return { canUndo: context.undo.length > 0, canRedo: context.redo.length > 0 };
    };

    const controller = mountSlides(host, {
      canEdit: mayEdit(),
      deck: first,
      edit: (deck) => {
        shown.body = serializeDeck(deck);
        pendingEdits += 1;
        void send({ type: "EDIT", doc: shown.body }).finally(() => {
          pendingEdits -= 1;
        });
      },
      undo: () => {
        const seq = controller.seq();
        void send({ type: "UNDO" }).then(() => draw(seq));
      },
      redo: () => {
        const seq = controller.seq();
        void send({ type: "REDO" }).then(() => draw(seq));
      },
      history,
      report: (state) => report({ kind: "reflect", state }),
    });

    /** Put the machine's deck on the surface. Skipped when an edit came since `seq`. */
    function draw(seq?: number): void {
      if (seq !== undefined && seq !== controller.seq()) {
        return;
      }
      const { local } = actor.getSnapshot().context;
      const deck = parseDeck(local);
      if (deck !== undefined) {
        shown.body = local;
        controller.replace(deck);
      }
    }

    // ---- what the artifact says

    const remote = (version: number, body: string): Effect.Effect<void> =>
      Effect.promise(() => {
        const seq = controller.seq();
        return send({ type: "REMOTE_VERSION", version, body }).then(() => draw(seq));
      });

    /** Read the head; carry a newer version to the machine, which decides what to do with it. */
    const check: Effect.Effect<void> = Effect.gen(function* poll() {
      const head = yield* bridge.info;
      const { base, remVer } = actor.getSnapshot().context;
      if (head === undefined || head.version <= Math.max(base, remVer)) {
        return;
      }
      const read = yield* readDeck(bridge, head.files);
      if (read.deck === undefined || !read.complete) {
        return;
      }
      stored.yes = true;
      yield* remote(head.version, serializeDeck(read.deck));
    }).pipe(Effect.ignore);

    /** Who may edit can change while the page is open. */
    const checkMe: Effect.Effect<void> = Effect.gen(function* poll() {
      const now = yield* bridge.me;
      if (now.canEdit !== gate.canEdit) {
        gate.canEdit = now.canEdit;
        actor.send({ type: "CAN_EDIT", value: mayEdit() });
        controller.setCanEdit(mayEdit());
        report(statusOf());
      }
    });

    yield* Effect.sleep(POLL).pipe(
      Effect.andThen(Effect.all([checkMe, check])),
      Effect.forever,
      Effect.forkScoped,
    );

    const onVersion = (): void => {
      void Effect.runPromise(check);
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => window.addEventListener(VERSION_EVENT, onVersion)),
      () => Effect.sync(() => window.removeEventListener(VERSION_EVENT, onVersion)),
    );
    yield* Effect.forkScoped(bridge.live);

    // ---- the status

    const subscription = actor.subscribe(() => {
      report(statusOf());
      controller.refresh();
      // A save that ended beside a newer remote text takes that text without any call from here:
      // with nothing in flight and nothing typed, the surface must show what the machine holds.
      // A queued edit means the surface is ahead of the machine, and a snapshot whose text did not
      // change (a version bump, say) says nothing new about it: neither may redraw over the page.
      const { context, value } = actor.getSnapshot();
      const localChanged = context.local !== lastLocal;
      lastLocal = context.local;
      if (value === "idle" && pendingEdits === 0 && localChanged && context.local !== shown.body) {
        draw();
      }
    });

    // ---- the capture helper: one picture per slide
    yield* Effect.sync(() => {
      const shot: unknown = Reflect.get(globalThis, "pressbedShot");
      const register: unknown = Predicate.hasProperty(shot, "register") ? shot.register : undefined;
      if (Predicate.isFunction(register)) {
        Reflect.apply(register, shot, [
          {
            target: () => controller.target(),
            slides: {
              count: () => controller.count(),
              show: (index: number) => controller.show(index),
            },
          },
        ]);
      }
    });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        subscription.unsubscribe();
        controller.dispose();
      }),
    );
    report(statusOf());

    const resolve = (choice: "mine" | "theirs"): void => {
      void Effect.runPromise(
        Effect.gen(function* settle() {
          // A head or a deck that cannot be read leaves the conflict as it is: a guess at either
          // would save over the other side or wipe the page.
          const head = yield* bridge.info;
          if (head === undefined) {
            return;
          }
          const { version } = head;
          if (choice === "mine") {
            // The text the machine holds as the server's is from before the other save, so a diff
            // against it would skip files the other side changed: write the whole deck.
            stored.yes = false;
            yield* Effect.promise(() => send({ type: "RESOLVE_MINE", version }));
            return;
          }
          const read = yield* readDeck(bridge, head.files);
          if (read.deck === undefined || !read.complete) {
            return;
          }
          const body = serializeDeck(read.deck);
          yield* Effect.promise(() => send({ type: "RESOLVE_THEIRS", version, body }));
          draw();
        }).pipe(Effect.ignore),
      );
    };

    return {
      controller,
      act: controller.act,
      resolve,
    } satisfies SlidesSession;
  });
