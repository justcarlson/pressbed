/// <reference lib="dom" />
/**
 * Shared pieces of the editor sessions: the poll interval and version event, media upload,
 * status wording, and the guards around queued edits and redraws.
 */
import { Effect, Predicate } from "effect";
import { freeName, mediaName } from "./doc/bridge.ts";
import { type SyncPhase } from "./sync-machine.ts";

/** How often the head of the artifact is checked when nothing tells the page it moved. */
export const POLL = "4 seconds";
/** A page may announce a new version: `new CustomEvent("pressbed:version", { detail: { version } })`. */
export const VERSION_EVENT = "pressbed:version";

const CHUNK = 32768;

/** Base64 of a file, in chunks the call stack can take. */
export const base64Of = (bytes: Uint8Array): string => {
  let binary = "";
  for (let index = 0; index < bytes.length; index += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(index, index + CHUNK));
  }
  return btoa(binary);
};

/** The machine phase named by a snapshot value; anything else is `idle`. */
export const phaseOf = (value: unknown): SyncPhase =>
  value === "debouncing" || value === "saving" || value === "conflict" ? value : "idle";

/** The status line for a manifest-versioned session. */
export const syncStatusText = (status: {
  readonly phase: SyncPhase;
  readonly canEdit: boolean;
  readonly base: number;
  readonly mineFile: string;
  readonly mineFailed: boolean;
  /** What the page's content is called in conflict copy: "text", "slides" or "edits". */
  readonly noun: string;
  /** Conflict line when the merge file exists; defaults to "Your <noun> is in <file>." */
  readonly fileText?: string;
}): string => {
  if (status.phase === "debouncing") {
    return "Unsaved changes";
  }
  if (status.phase === "saving") {
    return "Saving…";
  }
  if (status.phase === "idle") {
    return `${status.canEdit ? "Saved" : "View only"} · v${status.base}`;
  }
  if (status.mineFile !== "") {
    return (
      status.fileText ?? `Saved elsewhere first. Your ${status.noun} is in ${status.mineFile}.`
    );
  }
  return status.mineFailed
    ? `Saved elsewhere first. Your ${status.noun} is on this page only.`
    : `Saved elsewhere first. Keeping your ${status.noun} aside…`;
};

/** Edits sent to the machine and not yet taken: the surface is ahead of the machine while any are. */
export interface PendingEdits {
  /** Count one edit until its send settles. */
  readonly track: (work: () => Promise<unknown>) => void;
  /** True when the machine has taken every edit. */
  readonly none: () => boolean;
}

export const makePendingEdits = (): PendingEdits => {
  let count = 0;
  return {
    track: (work) => {
      count += 1;
      void work().finally(() => {
        count -= 1;
      });
    },
    none: () => count === 0,
  };
};

/** Put the machine's text on the surface. Skipped when an edit came since `seq`. */
export const drawWhenCurrent = (
  seq: number | undefined,
  currentSeq: () => number,
  draw: () => void,
): void => {
  if (seq !== undefined && seq !== currentSeq()) {
    return;
  }
  draw();
};

interface UploadBridge {
  readonly info: Effect.Effect<
    { readonly version: number; readonly files: ReadonlyArray<string> } | undefined
  >;
  readonly write: (
    files: Readonly<Record<string, { readonly base64: string }>>,
    options: { readonly base: number },
  ) => Effect.Effect<{ readonly version: number }, unknown>;
}

/** A picture or video becomes a file of the artifact. */
export const uploadMedia = (
  file: File,
  bridge: UploadBridge,
  baseAtRead: () => number,
  advance: (version: number) => void,
  check: () => Effect.Effect<void>,
): Effect.Effect<string | undefined> =>
  Effect.gen(function* put() {
    const video = file.type.startsWith("video/");
    const dir = video ? "media/" : "img/";
    const bytes = new Uint8Array(yield* Effect.tryPromise(() => file.arrayBuffer()));
    const head = yield* bridge.info;
    const base = baseAtRead();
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
    if (head !== undefined && head.version === base && written.version === head.version + 1) {
      // Only the picture moved the head: the document is as the page last saw it.
      advance(written.version);
    } else {
      // Someone else committed before the picture did. Their text is unseen, so the base stays
      // put and the next save meets a stale base; reading the head lets the machine adopt it.
      yield* check();
    }
    return name;
  }).pipe(Effect.orElseSucceed(() => undefined));

/** What a capture should draw. */
export interface ShotSpec {
  readonly target: () => unknown;
  readonly slides?: {
    readonly count: () => number;
    readonly show: (index: number) => void;
  };
}

/** Register what a capture should draw. Returns `false` while `window.pressbedShot` is missing. */
export const registerShot = (spec: ShotSpec): boolean => {
  const shot: unknown = Reflect.get(globalThis, "pressbedShot");
  const register: unknown = Predicate.isObject(shot) ? Reflect.get(shot, "register") : undefined;
  if (!Predicate.isObject(shot) || !Predicate.isFunction(register)) {
    return false;
  }
  const payload =
    spec.slides === undefined
      ? { target: spec.target }
      : {
          target: spec.target,
          slides: {
            count: spec.slides.count,
            show: spec.slides.show,
          },
        };
  Reflect.apply(register, shot, [payload]);
  return true;
};
