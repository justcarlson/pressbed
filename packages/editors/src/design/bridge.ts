/**
 * What the `design` editor asks of its artifact: `artifact.*`, `user.me`, `db.set` and
 * `link.open`. The frame reaches them through `window.pressbed.use(cap)`, which gives one function
 * per op. The functions answer with unknown data, so each answer is decoded here and a wrong shape
 * reads as "nothing".
 */
import { Effect, Option, Schema } from "effect";
import {
  ask as askRaw,
  bodyText,
  BridgeError,
  decodeBody,
  decodeVersion,
  pathsOf,
  STALE,
  useCapability,
  valueOf,
  type Capability,
} from "../bridge-core.ts";
import { type ArtifactInfo, type FileBody } from "../doc/bridge.ts";

/** A file's body for a write; `null` removes the file. */
export type DesignFileBody = FileBody | null;

export interface DesignInfo extends ArtifactInfo {
  /** A deck: the artifact is a slideshow, so boards are slides. */
  readonly deck: boolean;
}

export interface DesignBridge {
  readonly me: Effect.Effect<{ readonly canEdit: boolean; readonly id: string | undefined }>;
  readonly info: Effect.Effect<DesignInfo | undefined>;
  /** The body of a file. `undefined` when it does not exist. */
  readonly read: (path: string) => Effect.Effect<string | undefined>;
  readonly write: (
    files: Readonly<Record<string, DesignFileBody>>,
    options: { readonly base: number },
  ) => Effect.Effect<{ readonly version: number }, BridgeError>;
  /** Ask for version events. Never fails. */
  readonly live: Effect.Effect<void>;
  /** Keep a small record for the viewer; a failure is lost on purpose. */
  readonly remember: (path: string, data: unknown) => Effect.Effect<void>;
  /** Open an address outside the artifact. */
  readonly openLink: (url: string) => Effect.Effect<void>;
}

const Me = Schema.Struct({
  canEdit: Schema.Boolean,
  id: Schema.optional(Schema.NullOr(Schema.String)),
});
const Info = Schema.Struct({
  version: Schema.Number,
  title: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
  // Either a list of paths or a map keyed by path.
  files: Schema.optional(Schema.Unknown),
});

const decodeMe = Schema.decodeUnknownOption(Me);
const decodeInfo = Schema.decodeUnknownOption(Info);

/** Call an op that may be missing and read its answer; a failure is `undefined`. */
const ask = (capability: Capability, op: string, ...args: Array<unknown>): Effect.Effect<unknown> =>
  askRaw(capability, op, args, "Not saved.").pipe(Effect.map(valueOf));

const failed = (message: string): BridgeError =>
  new BridgeError({ message, stale: STALE.test(message) });

/** Adapt the capabilities to `DesignBridge`. */
export const designBridgeFrom = (
  artifact: Capability,
  user: Capability,
  db: Capability,
  link: Capability,
): DesignBridge => ({
  me: ask(user, "me").pipe(
    Effect.map((value) =>
      Option.match(decodeMe(value), {
        onNone: () => ({ canEdit: false, id: undefined }),
        onSome: (me) => ({ canEdit: me.canEdit, id: me.id ?? undefined }),
      }),
    ),
  ),
  info: ask(artifact, "info").pipe(
    Effect.map((value) =>
      Option.match(decodeInfo(value), {
        onNone: () => undefined,
        onSome: (info): DesignInfo => ({
          version: info.version,
          title: info.title ?? "",
          files: pathsOf(info.files),
          deck: info.type === "slides",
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
  live: ask(artifact, "live").pipe(Effect.asVoid),
  remember: (path, data) => ask(db, "set", path, data).pipe(Effect.asVoid),
  openLink: (url) => ask(link, "open", url).pipe(Effect.asVoid),
});

/** The bridge of the page it runs in. Without `window.pressbed`, every read is empty and nobody can edit. */
export const windowDesignBridge = (): DesignBridge => {
  const use = useCapability;
  return designBridgeFrom(use("artifact"), use("user"), use("db"), use("link"));
};
