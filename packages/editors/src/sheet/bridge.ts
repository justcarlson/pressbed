/**
 * What the `sheet` editor asks of its artifact: `db.*` and `user.me`. The frame reaches them
 * through `window.pressbed.use(cap)`, which gives one function per op. The functions answer with
 * unknown data, so each answer is decoded here. A wrong shape reads as `unknown`, never as "gone",
 * and a write that cannot be read as saved is a failed write.
 */
import { Effect, Option, Predicate, Schema } from "effect";
import { type Capability } from "../doc/bridge.ts";
import { type Data } from "./model.ts";
import { type Fetched, type Outcome } from "./queue.ts";

export interface DocRef {
  readonly path: string;
  readonly rev: number;
}

export interface SheetBridge {
  readonly me: Effect.Effect<{ readonly canEdit: boolean }>;
  readonly get: (path: string) => Effect.Effect<Fetched>;
  /** The documents under a prefix. `undefined` when the store did not answer. */
  readonly list: (prefix: string) => Effect.Effect<ReadonlyArray<DocRef> | undefined>;
  readonly put: (path: string, data: Data, ifMatch: number) => Effect.Effect<Outcome>;
  readonly remove: (path: string, ifMatch: number) => Effect.Effect<Outcome>;
}

/** What one call gave: a value, or the message of the rejection. */
type Answer =
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "error"; readonly message: string };

/** The adapter boundary: a rejected call carries an untyped error, read here once. */
const rejection = (error: unknown): string =>
  // oxlint-disable-next-line executor/no-unknown-error-message -- the sandbox bridge rejects with a bare message
  Predicate.hasProperty(error, "message") ? String(error.message) : "";

/** Call one op of a capability. A missing op is an error answer, as the shell gives for an op it lacks. */
const ask = (
  capability: Capability,
  op: string,
  args: ReadonlyArray<unknown>,
): Effect.Effect<Answer> => {
  const fn: unknown = Reflect.get(capability, op);
  if (!Predicate.isFunction(fn)) {
    return Effect.succeed<Answer>({ kind: "error", message: "unavailable" });
  }
  return Effect.tryPromise({
    try: () => Promise.resolve(Reflect.apply(fn, capability, args)),
    catch: rejection,
  }).pipe(
    Effect.map((value): Answer => ({ kind: "value", value })),
    Effect.catch((message) => Effect.succeed<Answer>({ kind: "error", message })),
  );
};

const Me = Schema.Struct({ canEdit: Schema.Boolean });
const Rev = Schema.Struct({ rev: Schema.Number });
const Doc = Schema.Struct({ rev: Schema.Number, data: Schema.Unknown });
const Wrapped = Schema.Struct({ doc: Doc });
const Metas = Schema.Array(Schema.Struct({ path: Schema.String, rev: Schema.Number }));
const Listing = Schema.Struct({ docs: Metas });

const decodeMe = Schema.decodeUnknownOption(Me);
const decodeRev = Schema.decodeUnknownOption(Rev);
const decodeWrappedRev = Schema.decodeUnknownOption(Schema.Struct({ doc: Rev }));
const decodeDoc = Schema.decodeUnknownOption(Doc);
const decodeWrapped = Schema.decodeUnknownOption(Wrapped);
const decodeMetas = Schema.decodeUnknownOption(Metas);
const decodeListing = Schema.decodeUnknownOption(Listing);

/** A body is an object. Anything else is an empty row. */
const bodyOf = (data: unknown): Data =>
  Predicate.isObject(data) && !Array.isArray(data) ? data : {};

/** The conflict message. Word-bounded, so a word that merely contains "base" is not a conflict. */
const STALE =
  /\b(?:conflict|409|stale)\b|\bbase\s+(?:moved|changed|mismatch|version)\b|artifact\s+(?:moved|changed)|\bat\s+revision\b/iu;
const MISSING = /\bnot\s+found\b|\b404\b|\bno\s+such\b/iu;

const readDoc = (value: unknown): Fetched => {
  if (value === null) {
    return { kind: "missing" };
  }
  const plain = decodeDoc(value);
  if (Option.isSome(plain)) {
    return { kind: "doc", rev: plain.value.rev, data: bodyOf(plain.value.data) };
  }
  const wrapped = decodeWrapped(value);
  return Option.isSome(wrapped)
    ? { kind: "doc", rev: wrapped.value.doc.rev, data: bodyOf(wrapped.value.doc.data) }
    : { kind: "unknown" };
};

const readMetas = (value: unknown): ReadonlyArray<DocRef> | undefined => {
  const plain = decodeMetas(value);
  if (Option.isSome(plain)) {
    return plain.value;
  }
  const listing = decodeListing(value);
  return Option.isSome(listing) ? listing.value.docs : undefined;
};

const savedRev = (value: unknown): number | undefined => {
  const plain = decodeRev(value);
  if (Option.isSome(plain)) {
    return plain.value.rev;
  }
  const wrapped = decodeWrappedRev(value);
  return Option.isSome(wrapped) ? wrapped.value.doc.rev : undefined;
};

/** Adapt the two capabilities to `SheetBridge`. */
export const bridgeFrom = (db: Capability, user: Capability): SheetBridge => {
  const get = (path: string): Effect.Effect<Fetched> =>
    ask(db, "get", [path]).pipe(
      Effect.map((answer): Fetched => {
        if (answer.kind === "error") {
          return MISSING.test(answer.message) ? { kind: "missing" } : { kind: "unknown" };
        }
        return answer.value === undefined ? { kind: "unknown" } : readDoc(answer.value);
      }),
    );

  /** A write answers `{rev}`. A clean answer without one is read back, or counts as failed. */
  const written = (answer: Answer, path: string): Effect.Effect<Outcome> => {
    if (answer.kind === "error") {
      return Effect.succeed<Outcome>(
        STALE.test(answer.message) ? { kind: "stale" } : { kind: "failed" },
      );
    }
    const rev = savedRev(answer.value);
    if (rev !== undefined) {
      return Effect.succeed<Outcome>({ kind: "saved", rev });
    }
    return get(path).pipe(
      Effect.map((read): Outcome =>
        read.kind === "doc" ? { kind: "saved", rev: read.rev } : { kind: "failed" },
      ),
    );
  };

  return {
    me: ask(user, "me", []).pipe(
      Effect.map((answer) => ({
        canEdit:
          answer.kind === "value" &&
          Option.match(decodeMe(answer.value), { onNone: () => false, onSome: (me) => me.canEdit }),
      })),
    ),
    get,
    list: (prefix) =>
      ask(db, "list", [prefix]).pipe(
        Effect.map((answer) => (answer.kind === "value" ? readMetas(answer.value) : undefined)),
      ),
    put: (path, data, ifMatch) =>
      ask(db, "set", [path, data, { ifMatch }]).pipe(
        Effect.flatMap((answer) => written(answer, path)),
      ),
    remove: (path, ifMatch) =>
      ask(db, "delete", [path, { ifMatch }]).pipe(
        Effect.flatMap((answer) =>
          answer.kind === "error"
            ? Effect.succeed<Outcome>(
                STALE.test(answer.message)
                  ? { kind: "stale" }
                  : MISSING.test(answer.message)
                    ? { kind: "saved", rev: 0 }
                    : { kind: "failed" },
              )
            : Effect.succeed<Outcome>({ kind: "saved", rev: 0 }),
        ),
      ),
  };
};

/** The bridge of the page it runs in. Without `window.pressbed`, every read is empty and nobody can edit. */
export const windowBridge = (): SheetBridge => {
  const pressbed: unknown = Reflect.get(globalThis, "pressbed");
  const use = (cap: string): Capability => {
    const fn: unknown = Predicate.isObject(pressbed) ? Reflect.get(pressbed, "use") : undefined;
    const given: unknown = Predicate.isFunction(fn)
      ? Reflect.apply(fn, pressbed, [cap])
      : undefined;
    return Predicate.isObject(given) ? given : {};
  };
  return bridgeFrom(use("db"), use("user"));
};
