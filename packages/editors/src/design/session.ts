/// <reference lib="dom" />
/**
 * One open canvas: the sync machine, the bridge and the canvas, joined. The machine's document is
 * the text of the whole project, so undo and redo move boards, notes and board files together and
 * an undone delete brings the board back whole. A save compares the project with the one last
 * committed and writes only what differs, so a file that left the project and came back is never
 * removed.
 */
import { createEffectActor, sendAndAwait } from "@xstate/effect";
import { Effect, Predicate, Queue, type Scope } from "effect";
import * as Stream from "effect/Stream";
import { makeArtifactEditorSyncMachine, type SaveOutcome, type SyncEnv } from "../sync-machine.ts";
import { BridgeError, freeName, mediaName } from "../doc/bridge.ts";
import { VERSION_EVENT } from "../doc/session.ts";
import { type DesignBridge } from "./bridge.ts";
import { createDesignController, type DesignController } from "./canvas.ts";
import { mergeProject } from "./merge.ts";
import { PREFS_DELAY, prefsPath, type ViewPrefs } from "./prefs.ts";
import {
  EMPTY_PROJECT,
  diffProject,
  encodeProject,
  parseProject,
  projectFrom,
  type Project,
} from "./project.ts";
import { BLANK, CANVAS_PATH, parseCanvas } from "./schema.ts";

export type DesignPhase = "idle" | "debouncing" | "saving" | "conflict";

/** What the page learns about the canvas. */
export type DesignFact =
  | {
      readonly kind: "status";
      readonly text: string;
      readonly phase: DesignPhase;
      readonly canEdit: boolean;
      readonly mineFailed: boolean;
    }
  | { readonly kind: "reflect"; readonly zoom: number; readonly playing: boolean };

export interface DesignSession {
  readonly controller: DesignController;
  readonly command: (name: string) => void;
  /** Settle a conflict: keep the page's edits, or take the ones in the artifact. */
  readonly resolve: (choice: "mine" | "theirs") => void;
}

/** How often the head of the artifact is checked when nothing tells the page it moved. */
const POLL = "4 seconds";
const CHUNK = 32768;

const phaseOf = (value: unknown): DesignPhase =>
  value === "debouncing" || value === "saving" || value === "conflict" ? value : "idle";

/** Base64 of a file, in chunks the call stack can take. */
const base64Of = (bytes: Uint8Array): string => {
  let binary = "";
  for (let index = 0; index < bytes.length; index += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(index, index + CHUNK));
  }
  return btoa(binary);
};

/** A merge made, and what the page must hold once it is saved. */
interface Pending {
  readonly merged: Project;
  /** The version the artifact had after the copies were written. */
  readonly version: number;
  readonly copies: ReadonlyArray<string>;
  /** What the artifact holds now: the remote project and the copies written beside it. */
  readonly committed: Project;
  /** The page's canvas text the merge was made from. An edit made after it is not in `merged`. */
  readonly seen: string;
}

/** Register what a capture should draw. Returns `false` while `window.pressbedShot` is missing. */
const registerShot = (controller: DesignController): boolean => {
  const shot: unknown = Reflect.get(globalThis, "pressbedShot");
  const register: unknown = Predicate.isObject(shot) ? Reflect.get(shot, "register") : undefined;
  if (!Predicate.isObject(shot) || !Predicate.isFunction(register)) {
    return false;
  }
  Reflect.apply(register, shot, [
    {
      target: () => controller.pictures("shot")[0],
      slides: {
        count: () => controller.count(),
        show: (index: number) => controller.show(index),
      },
    },
  ]);
  return true;
};

export const startDesignSession = (
  host: HTMLElement,
  bridge: DesignBridge,
  report: (fact: DesignFact) => void,
): Effect.Effect<DesignSession, never, Scope.Scope> =>
  Effect.gen(function* start() {
    const me = yield* bridge.me;
    const info = yield* bridge.info;
    const { canEdit } = me;

    /** The project as the artifact holds it now. */
    const loadProject: Effect.Effect<Project> = Effect.gen(function* load() {
      const canvasFile = yield* bridge.read(CANVAS_PATH);
      const canvas = parseCanvas(canvasFile);
      const entries = yield* Effect.forEach(
        Object.keys(canvas.boards),
        (name) => bridge.read(`project/${name}`).pipe(Effect.map((html) => [name, html] as const)),
        { concurrency: 4 },
      );
      return projectFrom(canvasFile, Object.fromEntries(entries));
    });

    const opening = info === undefined ? EMPTY_PROJECT : yield* loadProject;
    /** The project the artifact holds, as far as the page knows. */
    let committed: Project = opening;
    const first = encodeProject(opening);
    let pending: Pending | undefined;
    let resolving = false;

    /** Moves the machine's base. Set once the machine exists. */
    const advance = { to: (_version: number): void => undefined };

    // ---- merging a canvas that was saved elsewhere first

    const merge: Effect.Effect<Pending, BridgeError> = Effect.gen(function* join() {
      const head = yield* bridge.info;
      if (head === undefined) {
        return yield* new BridgeError({ message: "The head is unknown.", stale: false });
      }
      const remote = yield* loadProject;
      const seen = actor.getSnapshot().context.local;
      const local = parseProject(seen);
      const merged = mergeProject({ base: committed, local, remote });
      const copyFiles = Object.fromEntries(
        merged.copies.map((name) => [name, merged.project.files[name] ?? BLANK]),
      );
      const written =
        merged.copies.length === 0
          ? { version: head.version }
          : yield* bridge.write(
              Object.fromEntries(
                Object.entries(copyFiles).map(([name, html]) => [`project/${name}`, html]),
              ),
              { base: head.version },
            );
      return {
        merged: merged.project,
        version: written.version,
        copies: merged.copies,
        committed: { canvas: remote.canvas, files: { ...remote.files, ...copyFiles } },
        seen,
      };
    });

    const env: SyncEnv = {
      save: ({ body, base }) =>
        Effect.gen(function* put() {
          const next = parseProject(body);
          const writes = diffProject(committed, next);
          if (Object.keys(writes).length === 0) {
            return { kind: "committed", version: base } satisfies SaveOutcome;
          }
          const result = yield* bridge.write(writes, { base });
          committed = next;
          return { kind: "committed", version: result.version } satisfies SaveOutcome;
        }).pipe(
          Effect.catch((error) =>
            error.stale ? Effect.succeed<SaveOutcome>({ kind: "stale" }) : Effect.fail(error),
          ),
        ),
      // The page's edits are not parked in one file: they are merged into the canvas, and a board
      // both sides changed keeps the page's version as a board of its own. Only that board is written.
      writeMine: () =>
        merge.pipe(
          Effect.tap((made) =>
            Effect.sync(() => {
              pending = made;
            }),
          ),
          Effect.asVoid,
        ),
    };

    const machine = makeArtifactEditorSyncMachine(env, { name: "design" });
    const actor = yield* createEffectActor(machine, {
      input: { doc: first, base: info?.version ?? 0, canEdit },
    });
    advance.to = (version) => actor.send({ type: "BASE_ADVANCED", version });

    const statusOf = (): DesignFact => {
      const { context, value } = actor.getSnapshot();
      const phase = phaseOf(value);
      const text =
        phase === "debouncing"
          ? "Unsaved changes"
          : phase === "saving"
            ? "Saving…"
            : phase === "conflict"
              ? context.mineFile !== ""
                ? (pending?.copies.length ?? 0) > 0
                  ? "Saved elsewhere first. Your edits are kept as copies."
                  : "Saved elsewhere first. Your edits are merged."
                : context.mineFailed
                  ? "Saved elsewhere first. Your edits are on this page only."
                  : "Saved elsewhere first. Keeping your edits aside…"
              : `${canEdit ? "Saved" : "View only"} · v${context.base}`;
      return { kind: "status", text, phase, canEdit, mineFailed: context.mineFailed };
    };

    const send = (event: Parameters<typeof actor.send>[0]): Promise<void> =>
      Effect.runPromise(sendAndAwait(actor, event).pipe(Effect.ignore)).then(() => undefined);

    /** Edits sent to the machine and not yet taken: the canvas is ahead of the machine while any are. */
    let pendingEdits = 0;
    /** The text the machine held when the subscriber last looked: a redraw follows a change of it only. */
    let lastLocal = first;
    let lastServer = first;
    /** The text the canvas holds, as far as the machine knows. */
    const shown = { body: first };

    // ---- a picture or video becomes a file of the artifact

    const upload = (file: File): Effect.Effect<string | undefined> =>
      Effect.gen(function* put() {
        const video = file.type.startsWith("video/");
        const dir = video ? "media/" : "img/";
        const bytes = new Uint8Array(yield* Effect.tryPromise(() => file.arrayBuffer()));
        const head = yield* bridge.info;
        const baseAtRead = actor.getSnapshot().context.base;
        const taken = new Set(
          Array.from(head?.files ?? [], (path) => path.replace(/^project\//u, ""))
            .filter((path) => path.startsWith(dir))
            .map((path) => path.slice(dir.length)),
        );
        const name = dir + freeName(mediaName(file.name, video), taken);
        // A new file never replaces another, so the head the page just read is the right base.
        const written = yield* bridge.write(
          { [`project/${name}`]: { base64: base64Of(bytes) } },
          { base: head?.version ?? 0 },
        );
        if (
          head !== undefined &&
          head.version === baseAtRead &&
          written.version === head.version + 1
        ) {
          // Only the picture moved the head: the canvas is as the page last saw it.
          advance.to(written.version);
        } else {
          // Someone else committed before the picture did. Their canvas is unseen, so the base
          // stays put and the next save meets a stale base; reading the head lets the machine judge.
          yield* check;
        }
        return name;
      }).pipe(Effect.orElseSucceed(() => undefined));

    // ---- selection prefs: a run of selections keeps the last

    const prefs = yield* Queue.unbounded<ViewPrefs>();
    const prefsAt = prefsPath(me.id);
    yield* Stream.fromQueue(prefs).pipe(
      Stream.debounce(PREFS_DELAY),
      Stream.runForEach((value) =>
        canEdit && prefsAt !== undefined ? bridge.remember(prefsAt, value) : Effect.void,
      ),
      Effect.forkScoped,
    );

    const controller = createDesignController(host, {
      canEdit,
      deck: info?.deck ?? false,
      commit: (next) => {
        shown.body = encodeProject(next);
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
      upload: (file) => Effect.runPromise(upload(file)),
      openLink: (url) => {
        Effect.runFork(bridge.openLink(url));
      },
      choose: (value) => {
        if (canEdit && prefsAt !== undefined) {
          Queue.offerUnsafe(prefs, value);
        }
      },
      confirm: (message) => window.confirm(message),
      report: ({ zoom, playing }) => report({ kind: "reflect", zoom, playing }),
    });

    /** Put the machine's project on the canvas. Skipped when an edit came since `seq`. */
    function draw(seq?: number): void {
      if (seq !== undefined && seq !== controller.seq()) {
        return;
      }
      shown.body = actor.getSnapshot().context.local;
      controller.load(parseProject(shown.body));
    }

    controller.load(opening);

    const shotSet = (): void => {
      registerShot(controller);
    };
    shotSet();
    yield* Effect.acquireRelease(
      Effect.sync(() => window.addEventListener("load", shotSet)),
      () => Effect.sync(() => window.removeEventListener("load", shotSet)),
    );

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
      const project = yield* loadProject;
      yield* remote(head.version, encodeProject(project));
    }).pipe(Effect.ignore);

    yield* Effect.sleep(POLL).pipe(Effect.andThen(check), Effect.forever, Effect.forkScoped);

    const onVersion = (): void => {
      void Effect.runPromise(check);
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => window.addEventListener(VERSION_EVENT, onVersion)),
      () => Effect.sync(() => window.removeEventListener(VERSION_EVENT, onVersion)),
    );
    // Ask for a live feed when the bridge has one; the version event and the poll cover the rest.
    yield* Effect.forkScoped(bridge.live);

    // ---- settling a conflict

    /** Take a merge: the merged canvas becomes the page's, and the machine saves it. */
    const settle = (made: Pending): Effect.Effect<void> =>
      Effect.gen(function* take() {
        committed = made.committed;
        pending = undefined;
        // The copies took time to write. An edit made meanwhile is laid over the merge, not lost to it.
        const final =
          shown.body === made.seen
            ? made.merged
            : mergeProject({
                base: parseProject(made.seen),
                local: parseProject(shown.body),
                remote: made.merged,
              }).project;
        shown.body = encodeProject(final);
        controller.load(final);
        yield* Effect.promise(() => send({ type: "EDIT", doc: shown.body }));
        yield* Effect.promise(() => send({ type: "RESOLVE_MINE", version: made.version }));
      });

    const subscription = actor.subscribe(() => {
      report(statusOf());
      const { context, value } = actor.getSnapshot();
      if (context.server !== lastServer) {
        lastServer = context.server;
        committed = parseProject(context.server);
      }
      const localChanged = context.local !== lastLocal;
      lastLocal = context.local;
      // A save that ended beside a newer remote canvas takes that canvas without any call from
      // here: with nothing in flight and nothing edited, the canvas must show what the machine holds.
      // A queued edit means the canvas is ahead of the machine, and a snapshot whose text did not
      // change says nothing new about it: neither may redraw over the page.
      if (value === "idle" && pendingEdits === 0 && localChanged && context.local !== shown.body) {
        draw();
      }
      // The merge is in: with the page's edits kept, the save goes on without a question. When the
      // merge could not be made (`mineFailed`), the choice stays with the person.
      if (value === "conflict" && context.mineFile !== "" && pending !== undefined && !resolving) {
        const made = pending;
        resolving = true;
        Effect.runFork(settle(made).pipe(Effect.ensuring(Effect.sync(() => (resolving = false)))));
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
        Effect.gen(function* decide() {
          // A head or a canvas that cannot be read leaves the conflict as it is: a guess at either
          // would save over the other side or wipe the page.
          if (choice === "mine") {
            const made = pending ?? (yield* merge);
            yield* settle(made);
            return;
          }
          const head = yield* bridge.info;
          if (head === undefined) {
            return;
          }
          const project = yield* loadProject;
          const body = encodeProject(project);
          committed = project;
          pending = undefined;
          yield* Effect.promise(() =>
            send({ type: "RESOLVE_THEIRS", version: head.version, body }),
          );
          draw();
        }).pipe(Effect.ignore),
      );
    };

    return { controller, command: controller.command, resolve } satisfies DesignSession;
  });
