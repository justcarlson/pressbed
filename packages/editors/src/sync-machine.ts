/**
 * `ArtifactEditorSyncMachine`: the save, undo and conflict loop shared by the manifest-versioned
 * editors (`doc`, `design`, `slides`). It refines `ArtifactEditorSync.tla`.
 *
 * Phases: `idle`, `debouncing`, `saving`, `conflict`. Every phase takes `EDIT`, `UNDO` and `REDO`
 * (behind the `canEdit` guard), so an edit made while a save is in flight is never lost:
 *
 * - `saving` captures `sent = local` before the commit. When the commit lands, `server = sent`,
 *   and the machine goes straight back to `debouncing` when `local !== sent`.
 * - `REMOTE_VERSION` ignores `version <= base`, so the echo of our own save never wipes the undo
 *   stack. A newer version while `idle` is applied to the document and the undo stack is
 *   rebased over it; only the entries that conflict with the remote change are dropped.
 * - A stale base (409) moves to `conflict` and writes the user's text to the merge file
 *   `project/<Name>-mine.html` in the same artifact. The machine never forks the artifact.
 */
import { createEffectLogic } from "@xstate/effect";
import type { Effect } from "effect";
import { createMachine, types } from "xstate";
import { applyTextEdit, diffEdit, invertEdit, rebaseStack, type TextEdit } from "./doc-edit.ts";

/** The phases of the artifact editor sync machine. */
export type SyncPhase = "idle" | "debouncing" | "saving" | "conflict";

/** What the save effect reports. A stale base is data, not a failure. */
export type SaveOutcome =
  | { readonly kind: "committed"; readonly version: number }
  | { readonly kind: "stale" };

export interface SaveInput {
  readonly body: string;
  readonly base: number;
}

export interface MineInput {
  readonly path: string;
  readonly body: string;
}

/** The effects the machine needs. The editor wires them to the `window.pressbed` bridge. */
export interface SyncEnv {
  /** Commit `body` on top of `base`. A 409 resolves to `{ kind: "stale" }`; any other failure fails. */
  readonly save: (input: SaveInput) => Effect.Effect<SaveOutcome, unknown>;
  /** Write the user's text to the merge file. */
  readonly writeMine: (input: MineInput) => Effect.Effect<void, unknown>;
}

export interface SyncOptions {
  /** Pause after the last edit before a save starts. */
  readonly debounceMs?: number;
  /** Pause before a save retries after a failure. */
  readonly retryMs?: number;
  /** Most undo entries kept. The oldest entry leaves first. */
  readonly maxUndo?: number;
  /** The document name used for the merge file. */
  readonly name?: string;
}

export interface SyncInput {
  readonly doc: string;
  readonly base: number;
  readonly canEdit: boolean;
}

export interface SyncContext {
  readonly local: string;
  readonly sent: string;
  readonly server: string;
  readonly undo: ReadonlyArray<TextEdit>;
  readonly redo: ReadonlyArray<TextEdit>;
  readonly base: number;
  /** The newest remote version seen while a save was in flight; `0` when none. */
  readonly remVer: number;
  readonly remBody: string;
  readonly canEdit: boolean;
  /** An edit landed while a save was in flight. */
  readonly changedSinceSend: boolean;
  /** Consecutive save failures. */
  readonly failures: number;
  /** The merge file, set once the user's text is written there while the phase is `conflict`. */
  readonly mineFile: string;
  /** The merge file could not be written; the text lives on this page only. */
  readonly mineFailed: boolean;
}

/** The merge file for a document: a sibling file in the same artifact. */
export const mineFilePath = (name: string): string => {
  const safe = name.replace(/[^A-Za-z0-9._:@+-]+/gu, "-").replace(/^[-._]+/u, "");
  return `project/${safe === "" ? "doc" : safe}-mine.html`;
};

const DEFAULT_DEBOUNCE_MS = 800;
const DEFAULT_RETRY_MS = 4_000;
const DEFAULT_MAX_UNDO = 100;

/** The document, the stacks and the flag that a change made. */
type Patch = Partial<SyncContext>;

const pushBounded = (
  stack: ReadonlyArray<TextEdit>,
  edit: TextEdit,
  max: number,
): ReadonlyArray<TextEdit> => [...stack, edit].slice(-max);

/** A user edit. `undefined` means nothing changed. */
const editPatch = (context: SyncContext, doc: string, max: number): Patch | undefined =>
  doc === context.local
    ? undefined
    : {
        local: doc,
        undo: pushBounded(context.undo, diffEdit(context.local, doc), max),
        redo: [],
      };

/** UNDO: apply the inverse of the top entry and move the entry to redo. */
const undoPatch = (context: SyncContext, max: number): Patch | undefined => {
  const top = context.undo.at(-1);
  if (top === undefined) {
    return undefined;
  }
  const rest = context.undo.slice(0, -1);
  const next = applyTextEdit(context.local, invertEdit(top));
  // The text under the entry changed: drop the entry and leave the document alone.
  return next === undefined
    ? { undo: rest }
    : { local: next, undo: rest, redo: pushBounded(context.redo, top, max) };
};

/** REDO mirrors UNDO. */
const redoPatch = (context: SyncContext, max: number): Patch | undefined => {
  const top = context.redo.at(-1);
  if (top === undefined) {
    return undefined;
  }
  const rest = context.redo.slice(0, -1);
  const next = applyTextEdit(context.local, top);
  return next === undefined
    ? { redo: rest }
    : { local: next, redo: rest, undo: pushBounded(context.undo, top, max) };
};

export const makeArtifactEditorSyncMachine = (env: SyncEnv, options: SyncOptions = {}) => {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const maxUndo = options.maxUndo ?? DEFAULT_MAX_UNDO;
  const mineFile = mineFilePath(options.name ?? "doc");

  const saveActor = createEffectLogic<SaveOutcome, unknown, SaveInput, never>({
    id: "saveActor",
    effect: ({ input }) => env.save(input),
  });
  const mineActor = createEffectLogic<void, unknown, MineInput, never>({
    id: "mineActor",
    effect: ({ input }) => env.writeMine(input),
  });

  return createMachine({
    id: "artifactEditorSync",
    schemas: {
      input: types<SyncInput>(),
      context: types<SyncContext>(),
      events: {
        EDIT: types<{ doc: string }>(),
        UNDO: types<{}>(),
        REDO: types<{}>(),
        REMOTE_VERSION: types<{ version: number; body: string }>(),
        CAN_EDIT: types<{ value: boolean }>(),
        /**
         * A write of another file (a picture) moved the manifest head to `version`. The document
         * is unchanged, so only the base moves; otherwise the next save would find a stale base.
         */
        BASE_ADVANCED: types<{ version: number }>(),
        /** Keep my text: save it on top of the server version the editor just read. */
        RESOLVE_MINE: types<{ version: number }>(),
        /**
         * Take the server text: the editor read `body` at `version`. `seen` is the `local` text
         * when the user chose; if `local` moved since, the choice is stale and the conflict stays.
         */
        RESOLVE_THEIRS: types<{ version: number; body: string; seen?: string }>(),
      },
    },
    context: ({ input }) => ({
      local: input.doc,
      sent: input.doc,
      server: input.doc,
      undo: [],
      redo: [],
      base: input.base,
      remVer: 0,
      remBody: "",
      canEdit: input.canEdit,
      changedSinceSend: false,
      failures: 0,
      mineFile: "",
      mineFailed: false,
    }),
    initial: "idle",
    on: {
      CAN_EDIT: ({ event }) => ({ context: { canEdit: event.value } }),
      BASE_ADVANCED: ({ context, event }) =>
        event.version > context.base ? { context: { base: event.version } } : undefined,
    },
    states: {
      idle: {
        on: {
          EDIT: ({ context, event }) => {
            const patch = context.canEdit ? editPatch(context, event.doc, maxUndo) : undefined;
            return patch === undefined ? undefined : { target: "debouncing", context: patch };
          },
          UNDO: ({ context }) => {
            const patch = context.canEdit ? undoPatch(context, maxUndo) : undefined;
            if (patch === undefined) {
              return undefined;
            }
            return patch.local === undefined
              ? { context: patch }
              : { target: "debouncing", context: patch };
          },
          REDO: ({ context }) => {
            const patch = context.canEdit ? redoPatch(context, maxUndo) : undefined;
            if (patch === undefined) {
              return undefined;
            }
            return patch.local === undefined
              ? { context: patch }
              : { target: "debouncing", context: patch };
          },
          // A newer remote version while idle: `local` equals `server`, so the remote body
          // replaces both and the stacks move over the remote change.
          REMOTE_VERSION: ({ context, event }) => {
            if (event.version <= context.base) {
              return undefined;
            }
            const remote = diffEdit(context.local, event.body);
            return {
              context: {
                local: event.body,
                sent: event.body,
                server: event.body,
                base: event.version,
                undo: rebaseStack(context.undo, remote, true),
                redo: rebaseStack(context.redo, remote, false),
              },
            };
          },
        },
      },
      debouncing: {
        timeout: ({ context }) => (context.failures === 0 ? debounceMs : retryMs),
        onTimeout: ({ context }) => ({
          target: "saving",
          context: { sent: context.local, changedSinceSend: false },
        }),
        on: {
          // A new edit restarts the pause.
          EDIT: ({ context, event }) => {
            const patch = context.canEdit ? editPatch(context, event.doc, maxUndo) : undefined;
            return patch === undefined
              ? undefined
              : { target: "debouncing", reenter: true, context: patch };
          },
          UNDO: ({ context }) => {
            const patch = context.canEdit ? undoPatch(context, maxUndo) : undefined;
            return patch === undefined
              ? undefined
              : { target: "debouncing", reenter: true, context: patch };
          },
          REDO: ({ context }) => {
            const patch = context.canEdit ? redoPatch(context, maxUndo) : undefined;
            return patch === undefined
              ? undefined
              : { target: "debouncing", reenter: true, context: patch };
          },
        },
      },
      saving: {
        invoke: {
          id: "save",
          src: saveActor,
          input: ({ context }) => ({ body: context.sent, base: context.base }),
          onDone: ({ context, event }) => {
            const outcome = event.output;
            if (outcome.kind === "stale") {
              return { target: "conflict", context: { mineFile: "", mineFailed: false } };
            }
            // A picture written while this save was in flight may have moved the head further.
            const base = Math.max(outcome.version, context.base);
            if (context.remVer > base) {
              // Someone else saved after us. With no in-flight edit the remote text replaces ours.
              // With one, adopting it would lose that edit, so it goes to the merge file.
              return context.local === context.sent
                ? {
                    target: "idle",
                    context: {
                      local: context.remBody,
                      sent: context.remBody,
                      server: context.remBody,
                      base: context.remVer,
                      undo: [],
                      redo: [],
                      remVer: 0,
                      remBody: "",
                      changedSinceSend: false,
                      failures: 0,
                    },
                  }
                : {
                    target: "conflict",
                    context: {
                      base,
                      remVer: 0,
                      remBody: "",
                      failures: 0,
                      mineFile: "",
                      mineFailed: false,
                    },
                  };
            }
            return {
              target: context.local === context.sent ? "idle" : "debouncing",
              context: {
                base,
                server: context.sent,
                remVer: 0,
                remBody: "",
                changedSinceSend: false,
                failures: 0,
              },
            };
          },
          onError: ({ context }) => ({
            target: "debouncing",
            context: { failures: context.failures + 1 },
          }),
        },
        on: {
          EDIT: ({ context, event }) => {
            const patch = context.canEdit ? editPatch(context, event.doc, maxUndo) : undefined;
            return patch === undefined
              ? undefined
              : { context: { ...patch, changedSinceSend: true } };
          },
          UNDO: ({ context }) => {
            const patch = context.canEdit ? undoPatch(context, maxUndo) : undefined;
            return patch === undefined
              ? undefined
              : { context: { ...patch, changedSinceSend: true } };
          },
          REDO: ({ context }) => {
            const patch = context.canEdit ? redoPatch(context, maxUndo) : undefined;
            return patch === undefined
              ? undefined
              : { context: { ...patch, changedSinceSend: true } };
          },
          // The echo of our own save arrives here before the commit reply. Keep it aside; it is
          // not newer than the commit, so the reply leaves the document and the stacks alone.
          REMOTE_VERSION: ({ context, event }) =>
            event.version <= Math.max(context.base, context.remVer)
              ? undefined
              : { context: { remVer: event.version, remBody: event.body } },
        },
      },
      conflict: {
        invoke: {
          id: "mine",
          src: mineActor,
          input: ({ context }) => ({ path: mineFile, body: context.local }),
          // A merge file that cannot be written must not end the actor: the page keeps the text,
          // and the two ways out of the conflict stay open.
          onDone: () => ({ context: { mineFile, mineFailed: false } }),
          onError: () => ({ context: { mineFile: "", mineFailed: true } }),
        },
        on: {
          EDIT: ({ context, event }) => {
            const patch = context.canEdit ? editPatch(context, event.doc, maxUndo) : undefined;
            return patch === undefined ? undefined : { context: patch };
          },
          UNDO: ({ context }) => {
            const patch = context.canEdit ? undoPatch(context, maxUndo) : undefined;
            return patch === undefined ? undefined : { context: patch };
          },
          REDO: ({ context }) => {
            const patch = context.canEdit ? redoPatch(context, maxUndo) : undefined;
            return patch === undefined ? undefined : { context: patch };
          },
          RESOLVE_MINE: ({ context, event }) => ({
            target: "saving",
            context: {
              base: Math.max(context.base, event.version),
              sent: context.local,
              changedSinceSend: false,
              remVer: 0,
              remBody: "",
              mineFile: "",
              mineFailed: false,
            },
          }),
          RESOLVE_THEIRS: ({ context, event }) =>
            // The page typed while the editor read the server text: `local` is not what the user
            // chose to give up. Stay in the conflict and keep the newer text in the merge file.
            event.seen !== undefined && event.seen !== context.local
              ? { target: "conflict", reenter: true, context: { mineFile: "", mineFailed: false } }
              : {
                  target: "idle",
                  context: {
                    local: event.body,
                    sent: event.body,
                    server: event.body,
                    base: event.version,
                    undo: [],
                    redo: [],
                    remVer: 0,
                    remBody: "",
                    changedSinceSend: false,
                    failures: 0,
                    mineFile: "",
                    mineFailed: false,
                  },
                },
        },
      },
    },
  });
};

export type ArtifactEditorSyncMachine = ReturnType<typeof makeArtifactEditorSyncMachine>;
