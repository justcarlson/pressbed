/// <reference lib="dom" />
/**
 * One open document: the sync machine, the bridge and the writing surface, joined. The surface
 * reports edits; the machine debounces, saves, keeps the history and handles a stale base; the
 * session carries each remote version, picture and rename between them and the artifact.
 */
import { createEffectActor, sendAndAwait } from "@xstate/effect";
import { Effect, type Scope } from "effect";
import { makeArtifactEditorSyncMachine, type SaveOutcome, type SyncEnv } from "../sync-machine.ts";
import { DOC_PATH, freeName, mediaName, type DocBridge } from "./bridge.ts";
import {
  createDocController,
  type CellAction,
  type DocController,
  type DocReflect,
  type MediaAction,
} from "./controller.ts";
import { escapeHtml, headingOf } from "./dom.ts";

export type DocPhase = "idle" | "debouncing" | "saving" | "conflict";

/** What the page learns about the document. */
export type DocFact =
  | {
      readonly kind: "status";
      readonly text: string;
      readonly phase: DocPhase;
      readonly canEdit: boolean;
    }
  | { readonly kind: "reflect"; readonly state: DocReflect };

export interface DocSession {
  readonly controller: DocController;
  readonly command: (name: string) => void;
  readonly reshape: (how: CellAction) => void;
  readonly restyle: (how: MediaAction) => void;
  /** Settle a conflict: keep the text on the page, or take the one in the artifact. */
  readonly resolve: (choice: "mine" | "theirs") => void;
  readonly focus: () => void;
}

/** How often the head of the artifact is checked when nothing tells the page it moved. */
const POLL = "4 seconds";
/** A page may announce a new version: `new CustomEvent("pressbed:version", { detail: { version } })`. */
export const VERSION_EVENT = "pressbed:version";

const CHUNK = 32768;

const phaseOf = (value: unknown): DocPhase =>
  value === "debouncing" || value === "saving" || value === "conflict" ? value : "idle";

/** Base64 of a file, in chunks the call stack can take. */
const base64Of = (bytes: Uint8Array): string => {
  let binary = "";
  for (let index = 0; index < bytes.length; index += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(index, index + CHUNK));
  }
  return btoa(binary);
};

/** The page of a document nobody has written yet: it opens on its title. */
export const emptyDocument = (title: string, unnamed: boolean): string =>
  `<h1>${unnamed ? "<br>" : escapeHtml(title)}</h1><p><br></p>`;

export const startDocSession = (
  host: HTMLElement,
  bridge: DocBridge,
  report: (fact: DocFact) => void,
): Effect.Effect<DocSession, never, Scope.Scope> =>
  Effect.gen(function* start() {
    const me = yield* bridge.me;
    const info = yield* bridge.info;
    const saved = yield* bridge.read(DOC_PATH);
    const canEdit = me.canEdit;
    const unnamed = (info?.title ?? "").startsWith("Untitled");

    const names = {
      title: info?.title ?? "",
      // While the title on the page and the name of the document are the same, they stay the same.
      follows: false,
    };
    const initial = saved === undefined || saved === "" ? undefined : saved;
    const first = initial ?? emptyDocument(names.title, unnamed);
    names.follows = unnamed || headingOf(first) === names.title;

    /** Moves the machine's base. Set once the machine exists. */
    const advance = { to: (_version: number): void => undefined };

    /**
     * A save that landed at `committed` may rename the artifact. The base moves only when the
     * rename is the very next version: any other number means a collaborator committed in between,
     * and that commit is unseen, so the next save must still meet it as a stale base.
     */
    const followTitle = (body: string, committed: number): Effect.Effect<void> =>
      Effect.gen(function* follow() {
        const heading = headingOf(body);
        if (!names.follows || heading === "" || heading === names.title) {
          return;
        }
        const current = yield* bridge.info;
        // Named by hand since: the name is left alone.
        names.follows = current?.title === names.title;
        if (!names.follows) {
          return;
        }
        const renamed = yield* bridge.rename(heading);
        names.title = heading;
        if (renamed === committed + 1) {
          advance.to(renamed);
        } else {
          // The bridge did not say, or another commit came first: read the head and let the machine judge.
          yield* check;
        }
      }).pipe(Effect.ignore);

    const env: SyncEnv = {
      save: ({ body, base }) =>
        bridge.write({ [DOC_PATH]: body }, { base }).pipe(
          Effect.map((result): SaveOutcome => ({ kind: "committed", version: result.version })),
          Effect.catch((error) =>
            error.stale ? Effect.succeed<SaveOutcome>({ kind: "stale" }) : Effect.fail(error),
          ),
          Effect.tap((outcome) =>
            outcome.kind === "committed" ? followTitle(body, outcome.version) : Effect.void,
          ),
        ),
      writeMine: ({ path, body }) =>
        bridge.info.pipe(
          Effect.flatMap((head) => bridge.write({ [path]: body }, { base: head?.version ?? 0 })),
          Effect.asVoid,
        ),
    };

    const machine = makeArtifactEditorSyncMachine(env, { name: "doc" });
    const actor = yield* createEffectActor(machine, {
      input: { doc: first, base: info?.version ?? 0, canEdit },
    });
    advance.to = (version) => actor.send({ type: "BASE_ADVANCED", version });

    const statusOf = (): DocFact => {
      const { context, value } = actor.getSnapshot();
      const phase = phaseOf(value);
      const text =
        phase === "debouncing"
          ? "Unsaved changes"
          : phase === "saving"
            ? "Saving…"
            : phase === "conflict"
              ? context.mineFile !== ""
                ? `Saved elsewhere first. Your text is in ${context.mineFile}.`
                : context.mineFailed
                  ? "Saved elsewhere first. Your text is on this page only."
                  : "Saved elsewhere first. Keeping your text aside…"
              : `${canEdit ? "Saved" : "View only"} · v${context.base}`;
      return { kind: "status", text, phase, canEdit };
    };

    const send = (event: Parameters<typeof actor.send>[0]): Promise<void> =>
      Effect.runPromise(sendAndAwait(actor, event).pipe(Effect.ignore)).then(() => undefined);

    /** Edits sent to the machine and not yet taken: the surface is ahead of the machine while any are. */
    let pendingEdits = 0;
    /** The text the machine held when the subscriber last looked: a redraw follows a change of it only. */
    let lastLocal = first;

    /** A picture or video becomes a file of the artifact. */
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
          // Only the picture moved the head: the document is as the page last saw it.
          advance.to(written.version);
        } else {
          // Someone else committed before the picture did. Their text is unseen, so the base stays
          // put and the next save meets a stale base; reading the head lets the machine adopt it.
          yield* check;
        }
        return name;
      }).pipe(Effect.orElseSucceed(() => undefined));

    /** The body the surface holds, as far as the machine knows. */
    const shown = { body: first };

    const controller = createDocController(host, {
      canEdit,
      edit: (html) => {
        shown.body = html;
        pendingEdits += 1;
        void send({ type: "EDIT", doc: html }).finally(() => {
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
      report: (state) => report({ kind: "reflect", state }),
      openLink: (url) => {
        window.open(url, "_blank", "noopener,noreferrer");
      },
      ask: (message, initialValue) => window.prompt(message, initialValue),
    });
    /** Put the machine's document on the surface. Skipped when an edit came since `seq`. */
    function draw(seq?: number): void {
      if (seq !== undefined && seq !== controller.seq()) {
        return;
      }
      shown.body = actor.getSnapshot().context.local;
      controller.replace(shown.body);
    }

    controller.replace(first);
    if (canEdit && initial === undefined) {
      controller.focus();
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
      const body = yield* bridge.read(DOC_PATH);
      if (body !== undefined) {
        yield* remote(head.version, body);
      }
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

    // ---- the status

    const subscription = actor.subscribe(() => {
      report(statusOf());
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
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        subscription.unsubscribe();
        controller.dispose();
      }),
    );
    report(statusOf());

    const resolve = (choice: "mine" | "theirs"): void => {
      // The page stays editable while the head and the text are read: remember, now, the text the
      // user chose to give up and the edit count, before anything asynchronous runs.
      const seen = actor.getSnapshot().context.local;
      const seq = controller.seq();
      void Effect.runPromise(
        Effect.gen(function* settle() {
          // A head or a text that cannot be read leaves the conflict as it is: a guess at either
          // would save over the other side or wipe the page.
          const head = yield* bridge.info;
          if (head === undefined) {
            return;
          }
          const { version } = head;
          if (choice === "mine") {
            yield* Effect.promise(() => send({ type: "RESOLVE_MINE", version }));
            return;
          }
          const body = yield* bridge.read(DOC_PATH);
          if (body === undefined) {
            return;
          }
          // Typed during the read: the machine keeps the conflict and writes the newer text aside.
          yield* Effect.promise(() => send({ type: "RESOLVE_THEIRS", version, body, seen }));
          draw(seq);
        }).pipe(Effect.ignore),
      );
    };

    return {
      controller,
      command: controller.command,
      reshape: controller.reshape,
      restyle: controller.restyle,
      resolve,
      focus: controller.focus,
    } satisfies DocSession;
  });
