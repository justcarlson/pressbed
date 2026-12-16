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

    const followTitle = (body: string): Effect.Effect<void> =>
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
        const head = yield* bridge.rename(heading);
        names.title = heading;
        const version = head ?? (yield* bridge.info)?.version;
        if (version !== undefined) {
          advance.to(version);
        }
      }).pipe(Effect.ignore);

    const env: SyncEnv = {
      save: ({ body, base }) =>
        bridge.write({ [DOC_PATH]: body }, { base }).pipe(
          Effect.map((result): SaveOutcome => ({ kind: "committed", version: result.version })),
          Effect.catch((error) =>
            error.stale ? Effect.succeed<SaveOutcome>({ kind: "stale" }) : Effect.fail(error),
          ),
          Effect.tap((outcome) => (outcome.kind === "committed" ? followTitle(body) : Effect.void)),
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
              ? `Saved elsewhere first. Your text is in ${context.mineFile}.`
              : `${canEdit ? "Saved" : "View only"} · v${context.base}`;
      return { kind: "status", text, phase, canEdit };
    };

    const send = (event: Parameters<typeof actor.send>[0]): Promise<void> =>
      Effect.runPromise(sendAndAwait(actor, event)).then(() => undefined);

    /** A picture or video becomes a file of the artifact. */
    const upload = (file: File): Effect.Effect<string | undefined> =>
      Effect.gen(function* put() {
        const video = file.type.startsWith("video/");
        const dir = video ? "media/" : "img/";
        const bytes = new Uint8Array(yield* Effect.tryPromise(() => file.arrayBuffer()));
        const head = yield* bridge.info;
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
        advance.to(written.version);
        return name;
      }).pipe(Effect.orElseSucceed(() => undefined));

    const controller = createDocController(host, {
      canEdit,
      edit: (html) => actor.send({ type: "EDIT", doc: html }),
      undo: () => {
        const seq = controller.seq();
        void send({ type: "UNDO" }).then(() =>
          controller.replace(actor.getSnapshot().context.local, seq),
        );
      },
      redo: () => {
        const seq = controller.seq();
        void send({ type: "REDO" }).then(() =>
          controller.replace(actor.getSnapshot().context.local, seq),
        );
      },
      upload: (file) => Effect.runPromise(upload(file)),
      report: (state) => report({ kind: "reflect", state }),
      openLink: (url) => {
        window.open(url, "_blank", "noopener,noreferrer");
      },
      ask: (message, initialValue) => window.prompt(message, initialValue),
    });
    controller.replace(first);
    if (canEdit && initial === undefined) {
      controller.focus();
    }

    // ---- what the artifact says

    const remote = (version: number, body: string): Effect.Effect<void> =>
      Effect.promise(() => {
        const seq = controller.seq();
        return send({ type: "REMOTE_VERSION", version, body }).then(() =>
          controller.replace(actor.getSnapshot().context.local, seq),
        );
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

    const subscription = actor.subscribe(() => report(statusOf()));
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
          const head = yield* bridge.info;
          const version = head?.version ?? actor.getSnapshot().context.base;
          if (choice === "mine") {
            yield* Effect.promise(() => send({ type: "RESOLVE_MINE", version }));
            return;
          }
          const body = yield* bridge.read(DOC_PATH);
          yield* Effect.promise(() => send({ type: "RESOLVE_THEIRS", version, body: body ?? "" }));
          controller.replace(actor.getSnapshot().context.local);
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
