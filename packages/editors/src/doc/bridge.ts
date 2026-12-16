/**
 * What the `doc` editor asks of its artifact: `artifact.*` and `user.me`. The frame reaches them
 * through `window.pressbed.use(cap)`, which gives one function per op. The functions answer with
 * unknown data, so each answer is decoded here and a wrong shape reads as "nothing".
 */
import { Data, Effect, Option, Predicate, Schema } from "effect";

export const DOC_PATH = "project/doc.html";

/** A file's body for `artifact.write`: text, or base64 bytes. */
export type FileBody = string | { readonly base64: string };

export interface ArtifactInfo {
  readonly version: number;
  readonly title: string;
  /** Paths of the files in the artifact. */
  readonly files: ReadonlyArray<string>;
}

/** A write that did not land. `stale` is true when the base had moved: the bridge says so by message only. */
export class BridgeError extends Data.TaggedError("BridgeError")<{
  readonly message: string;
  readonly stale: boolean;
}> {}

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

/** What `window.pressbed.use(cap)` gives: an object with one function per op. */
export type Capability = object;

/** Call one op of a capability. A missing op or a throw is a rejected promise. */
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

const Me = Schema.Struct({ canEdit: Schema.Boolean });
const Version = Schema.Struct({ version: Schema.Number });
const Info = Schema.Struct({
  version: Schema.Number,
  title: Schema.optional(Schema.String),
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
  Effect.tryPromise({
    try: () => call(capability, op, args),
    catch: bridgeError,
  }).pipe(Effect.orElseSucceed(() => undefined));

/** Adapt the two capabilities to `DocBridge`. */
export const bridgeFrom = (artifact: Capability, user: Capability): DocBridge => ({
  me: ask(user, "me").pipe(
    Effect.map((value) => ({
      canEdit: Option.match(decodeMe(value), { onNone: () => false, onSome: (me) => me.canEdit }),
    })),
  ),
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
  const pressbed: unknown = Reflect.get(globalThis, "pressbed");
  const use = (cap: string): Capability => {
    const fn: unknown = Predicate.isObject(pressbed) ? Reflect.get(pressbed, "use") : undefined;
    const given: unknown = Predicate.isFunction(fn)
      ? Reflect.apply(fn, pressbed, [cap])
      : undefined;
    return Predicate.isObject(given) ? given : {};
  };
  return bridgeFrom(use("artifact"), use("user"));
};
