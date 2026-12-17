/**
 * What the `doc` editor asks of its artifact: `artifact.*` and `user.me`. The frame reaches them
 * through `window.pressbed.use(cap)`, which gives one function per op. The functions answer with
 * unknown data, so each answer is decoded here and a wrong shape reads as "nothing".
 */
import { Effect, Option, Schema } from "effect";
import {
  ask as askRaw,
  bodyText,
  BridgeError,
  canEditOf,
  decodeBody,
  decodeVersion,
  pathsOf,
  STALE,
  useCapability,
  valueOf,
  type Capability,
} from "../bridge-core.ts";

export { BridgeError };
export type { Capability };

export const DOC_PATH = "project/doc.html";

/** A file's body for `artifact.write`: text, or base64 bytes. */
export type FileBody = string | { readonly base64: string };

export interface ArtifactInfo {
  readonly version: number;
  readonly title: string;
  /** Paths of the files in the artifact. */
  readonly files: ReadonlyArray<string>;
}

/** Every call is an Effect. Only `write` can fail: a read that fails reads as nothing. */
export interface DocBridge {
  readonly me: Effect.Effect<{ readonly canEdit: boolean }>;
  readonly info: Effect.Effect<ArtifactInfo | undefined>;
  /** The body of a file. `undefined` when it does not exist. */
  readonly read: (path: string) => Effect.Effect<string | undefined>;
  readonly write: (
    files: Readonly<Record<string, FileBody>>,
    options: { readonly base: number },
  ) => Effect.Effect<{ readonly version: number }, BridgeError>;
  /** Rename the artifact. Gives the new head version when the bridge says it. */
  readonly rename: (title: string) => Effect.Effect<number | undefined>;
  /** Ask for version events. Never fails. */
  readonly live: Effect.Effect<void>;
}

const Info = Schema.Struct({
  version: Schema.Number,
  title: Schema.optional(Schema.String),
  // Either a list of paths or a map keyed by path.
  files: Schema.optional(Schema.Unknown),
});

const decodeInfo = Schema.decodeUnknownOption(Info);

/** Call an op that may be missing and read its answer; a failure is `undefined`. */
const ask = (capability: Capability, op: string, ...args: Array<unknown>): Effect.Effect<unknown> =>
  askRaw(capability, op, args, "Not saved.").pipe(Effect.map(valueOf));

const failed = (message: string): BridgeError =>
  new BridgeError({ message, stale: STALE.test(message) });

/** Adapt the two capabilities to `DocBridge`. */
export const bridgeFrom = (artifact: Capability, user: Capability): DocBridge => ({
  me: ask(user, "me").pipe(Effect.map((value) => ({ canEdit: canEditOf(value) }))),
  info: ask(artifact, "info").pipe(
    Effect.map((value) =>
      Option.match(decodeInfo(value), {
        onNone: () => undefined,
        onSome: (info): ArtifactInfo => ({
          version: info.version,
          title: info.title ?? "",
          files: pathsOf(info.files),
        }),
      }),
    ),
  ),
  read: (path) =>
    ask(artifact, "read", path).pipe(
      Effect.map((value) =>
        Option.match(decodeBody(value), { onNone: () => undefined, onSome: bodyText }),
      ),
    ),
  write: (files, options) =>
    askRaw(artifact, "write", [files, options], "Not saved.").pipe(
      Effect.flatMap((answer) =>
        answer.kind === "error"
          ? Effect.fail(failed(answer.message))
          : Option.match(decodeVersion(answer.value), {
              onNone: () =>
                Effect.fail(
                  new BridgeError({ message: "The write gave no version.", stale: false }),
                ),
              onSome: (result) => Effect.succeed({ version: result.version }),
            }),
      ),
    ),
  rename: (title) =>
    ask(artifact, "rename", title).pipe(
      Effect.map((value) =>
        Option.match(decodeVersion(value), {
          onNone: () => undefined,
          onSome: (result) => result.version,
        }),
      ),
    ),
  live: ask(artifact, "live").pipe(Effect.asVoid),
});

/** The sanitized file name for an upload. A dot or a dash cannot start a path segment. */
export const mediaName = (name: string, video: boolean): string => {
  const fallback = video ? "video.mp4" : "picture.png";
  const clean = (name === "" ? fallback : name).replace(/[^A-Za-z0-9.-]+/gu, "-");
  return /^[A-Za-z0-9]/u.test(clean) ? clean : `file${clean}`;
};

/** The first free name for an upload: `name`, then `name-2`, `name-3`, … */
export const freeName = (base: string, taken: ReadonlySet<string>): string => {
  let name = base;
  for (let index = 2; taken.has(name); index += 1) {
    name = base.replace(/(\.[^.]*)?$/u, `-${index}$1`);
  }
  return name;
};

/** The bridge of the page it runs in. Without `window.pressbed`, every read is empty and nobody can edit. */
export const windowBridge = (): DocBridge => {
  const use = useCapability;
  return bridgeFrom(use("artifact"), use("user"));
};
