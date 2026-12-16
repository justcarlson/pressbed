/**
 * What the `design` editor asks of its artifact: `artifact.*`, `user.me`, `db.set` and
 * `link.open`. The frame reaches them through `window.pressbed.use(cap)`, which gives one function
 * per op. The functions answer with unknown data, so each answer is decoded here and a wrong shape
 * reads as "nothing".
 */
import { Effect, Option, Predicate, Schema } from "effect";
import { BridgeError, type ArtifactInfo, type Capability, type FileBody } from "../doc/bridge.ts";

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

/** Call one op of a capability. A missing op is an answer of nothing; a throw is a rejection. */
const call = (
  capability: Capability,
  op: string,
  args: ReadonlyArray<unknown>,
): Promise<unknown> => {
  const fn: unknown = Reflect.get(capability, op);
  return Predicate.isFunction(fn)
    ? Promise.resolve(Reflect.apply(fn, capability, args))
    : Promise.resolve(undefined);
};

const Me = Schema.Struct({
  canEdit: Schema.Boolean,
  id: Schema.optional(Schema.NullOr(Schema.String)),
});
const Version = Schema.Struct({ version: Schema.Number });
const Info = Schema.Struct({
  version: Schema.Number,
  title: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
  // Either a list of paths or a map keyed by path.
  files: Schema.optional(Schema.Unknown),
});
const Body = Schema.Union([
  Schema.String,
  Schema.Struct({ text: Schema.String }),
  Schema.Struct({ content: Schema.String }),
]);

const decodeMe = Schema.decodeUnknownOption(Me);
const decodeVersion = Schema.decodeUnknownOption(Version);
const decodeInfo = Schema.decodeUnknownOption(Info);
const decodeBody = Schema.decodeUnknownOption(Body);

const pathsOf = (files: unknown): ReadonlyArray<string> => {
  if (Array.isArray(files)) {
    return files.filter(Predicate.isString);
  }
  return Predicate.isObject(files) ? Object.keys(files) : [];
};

/** A save that lost the race for the manifest head. The bridge reports it by message only. */
const STALE =
  /\b(?:conflict|409|stale)\b|\bbase\s+(?:moved|changed|mismatch|version)\b|artifact\s+(?:moved|changed)/iu;

/** The adapter boundary: a rejected call carries an untyped error, read here once. */
const bridgeError = (error: unknown): BridgeError => {
  // oxlint-disable-next-line executor/no-unknown-error-message -- the sandbox bridge rejects with a bare message
  const message = Predicate.hasProperty(error, "message") ? String(error.message) : "Not saved.";
  return new BridgeError({ message, stale: STALE.test(message) });
};

const bodyText = (
  body: string | { readonly text: string } | { readonly content: string },
): string => (typeof body === "string" ? body : "text" in body ? body.text : body.content);

/** Call an op that may be missing and read its answer; a failure is `undefined`. */
const ask = (capability: Capability, op: string, ...args: Array<unknown>): Effect.Effect<unknown> =>
  Effect.tryPromise({ try: () => call(capability, op, args), catch: bridgeError }).pipe(
    Effect.orElseSucceed(() => undefined),
  );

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
    Effect.tryPromise({
      try: () => call(artifact, "write", [files, options]),
      catch: bridgeError,
    }).pipe(
      Effect.flatMap((value) =>
        Option.match(decodeVersion(value), {
          onNone: () =>
            Effect.fail(new BridgeError({ message: "The write gave no version.", stale: false })),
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
  const pressbed: unknown = Reflect.get(globalThis, "pressbed");
  const use = (cap: string): Capability => {
    const fn: unknown = Predicate.isObject(pressbed) ? Reflect.get(pressbed, "use") : undefined;
    const given: unknown = Predicate.isFunction(fn)
      ? Reflect.apply(fn, pressbed, [cap])
      : undefined;
    return Predicate.isObject(given) ? given : {};
  };
  return designBridgeFrom(use("artifact"), use("user"), use("db"), use("link"));
};
