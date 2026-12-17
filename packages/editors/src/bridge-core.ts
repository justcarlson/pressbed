/**
 * Shared request and decode helpers for the editor bridges. The frame reaches an artifact through
 * `window.pressbed.use(cap)`, which gives one function per op. The functions answer with unknown
 * data, so each bridge decodes the answer and a wrong shape reads as "nothing".
 */
import { Data, Effect, Option, Predicate, Schema } from "effect";

/** What `window.pressbed.use(cap)` gives: an object with one function per op. */
export type Capability = object;

/** A write that did not land. `stale` is true when the base had moved: the bridge says so by message only. */
export class BridgeError extends Data.TaggedError("BridgeError")<{
  readonly message: string;
  readonly stale: boolean;
}> {}

/** What one call gave: a value, or the message of the rejection. */
export type Answer =
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "error"; readonly message: string };

/** Call one op of a capability. A missing op or a throw is a rejected promise. */
export const call = (
  capability: Capability,
  op: string,
  args: ReadonlyArray<unknown>,
): Promise<unknown> => {
  const fn: unknown = Reflect.get(capability, op);
  return Predicate.isFunction(fn)
    ? Promise.resolve(Reflect.apply(fn, capability, args))
    : Promise.resolve(undefined);
};

/** The adapter boundary: a rejected call carries an untyped error, read here once. */
export const messageOf = (error: unknown, fallback: string): string =>
  // oxlint-disable-next-line executor/no-unknown-error-message -- the sandbox bridge rejects with a bare message
  Predicate.hasProperty(error, "message") ? String(error.message) : fallback;

/** Call an op and keep its error as a typed failure. */
export const tryCall = <E>(
  capability: Capability,
  op: string,
  args: ReadonlyArray<unknown>,
  onError: (error: unknown) => E,
): Effect.Effect<unknown, E> =>
  Effect.tryPromise({ try: () => call(capability, op, args), catch: onError });

/**
 * Call an op and report its answer. A missing op is an error answer when `missing` names one, and
 * a value of `undefined` otherwise. A rejected call becomes an error answer with its message.
 */
export const ask = (
  capability: Capability,
  op: string,
  args: ReadonlyArray<unknown>,
  fallback: string,
  missing?: string,
): Effect.Effect<Answer> => {
  const fn: unknown = Reflect.get(capability, op);
  if (!Predicate.isFunction(fn)) {
    return Effect.succeed<Answer>(
      missing === undefined
        ? { kind: "value", value: undefined }
        : { kind: "error", message: missing },
    );
  }
  return Effect.tryPromise({
    try: () => Promise.resolve(Reflect.apply(fn, capability, args)),
    catch: (error) => messageOf(error, fallback),
  }).pipe(
    Effect.map((value): Answer => ({ kind: "value", value })),
    Effect.catch((message) => Effect.succeed<Answer>({ kind: "error", message })),
  );
};

/** The value of an answer; an error answer reads as `undefined`. */
export const valueOf = (answer: Answer): unknown =>
  answer.kind === "value" ? answer.value : undefined;

const Me = Schema.Struct({ canEdit: Schema.Boolean });
const Version = Schema.Struct({ version: Schema.Number });
const Body = Schema.Union([
  Schema.String,
  Schema.Struct({ text: Schema.String }),
  Schema.Struct({ content: Schema.String }),
]);

/** Decode the role answer; anything else has no edit rights. */
export const decodeMe = Schema.decodeUnknownOption(Me);
export const decodeVersion = Schema.decodeUnknownOption(Version);
export const decodeBody = Schema.decodeUnknownOption(Body);

/** The edit right in a role answer. */
export const canEditOf = (value: unknown): boolean =>
  Option.match(decodeMe(value), { onNone: () => false, onSome: (me) => me.canEdit });

/** The text of a file body in any of the shapes the bridge answers. */
export const bodyText = (
  body: string | { readonly text: string } | { readonly content: string },
): string => (typeof body === "string" ? body : "text" in body ? body.text : body.content);

/** The paths of an artifact's files, whether the answer is a list or a map keyed by path. */
export const pathsOf = (files: unknown): ReadonlyArray<string> => {
  if (Array.isArray(files)) {
    return files.filter(Predicate.isString);
  }
  return Predicate.isObject(files) ? Object.keys(files) : [];
};

/** A save that lost the race for the manifest head. The bridge reports it by message only. */
export const STALE =
  /\b(?:conflict|409|stale)\b|\bbase\s+(?:moved|changed|mismatch|version)\b|artifact\s+(?:moved|changed)/iu;

/** The base stale pattern with one more editor-specific alternative. */
export const staleWith = (extra: string): RegExp =>
  new RegExp(`${STALE.source}|${extra}`, STALE.flags);

/** What `window.pressbed.use(cap)` gives for a capability; without `window.pressbed`, nothing. */
export const useCapability = (cap: string): Capability => {
  const pressbed: unknown = Reflect.get(globalThis, "pressbed");
  const use: unknown = Predicate.isObject(pressbed) ? Reflect.get(pressbed, "use") : undefined;
  const given: unknown = Predicate.isFunction(use)
    ? Reflect.apply(use, pressbed, [cap])
    : undefined;
  return Predicate.isObject(given) ? given : {};
};
