/**
 * What the board asks of its page: `db.*` for the shape documents and `user.me` for the role. The
 * frame reaches them through `window.pressbed.use(cap)`, which gives one function per op. Each
 * answer is unknown data, so it is decoded here: a wrong shape reads as "nothing".
 */
import { Data, Effect, Option, Predicate, Schema } from "effect";
import {
  ask as askShared,
  canEditOf,
  messageOf,
  staleWith,
  tryCall,
  useCapability,
  valueOf,
  type Capability,
} from "../bridge-core.ts";
import { type ShapeData, decodeShape, shapeIdOf } from "./shapes.ts";

/** A shape document as the database holds it. `raw` is all of it; `data` is the part this editor knows. */
export interface BoardDoc {
  readonly id: string;
  readonly rev: number;
  readonly data: ShapeData;
  readonly raw: object;
}

/** A write that did not land. `stale` is a revision that moved; `missing` is a document that is gone. */
export class DbError extends Data.TaggedError("DbError")<{
  readonly reason: string;
  readonly stale: boolean;
  readonly missing: boolean;
}> {}

/** What the board needs. Only a write can fail: a read that fails reads as nothing. */
export interface BoardDb {
  readonly me: Effect.Effect<{ readonly canEdit: boolean }>;
  /** Every shape document, or `undefined` when the list cannot be read. */
  readonly list: Effect.Effect<ReadonlyArray<BoardDoc> | undefined>;
  readonly get: (id: string) => Effect.Effect<BoardDoc | undefined>;
  /** Create (`ifMatch` 0) or replace a document. Gives the new revision when the answer says it. */
  readonly set: (
    id: string,
    data: object,
    ifMatch: number,
  ) => Effect.Effect<number | undefined, DbError>;
  /** Merge fields into a document. */
  readonly update: (
    id: string,
    patch: object,
    ifMatch: number,
  ) => Effect.Effect<number | undefined, DbError>;
  readonly remove: (id: string, ifMatch: number) => Effect.Effect<void, DbError>;
}

const Row = Schema.Struct({ path: Schema.String, rev: Schema.Finite, data: Schema.Unknown });
const Rows = Schema.Union([
  Schema.Array(Row),
  Schema.Struct({ docs: Schema.Array(Row) }),
  Schema.Struct({ items: Schema.Array(Row) }),
]);
const Revision = Schema.Struct({ rev: Schema.Finite });

const decodeRows = Schema.decodeUnknownOption(Rows);
const decodeRow = Schema.decodeUnknownOption(Row);
const decodeRevision = Schema.decodeUnknownOption(Revision);

/** A write that lost the race: the revision moved. The bridge says so by message only. */
const STALE = staleWith("\\brevision\\s+\\d+\\b");
const MISSING = /\b(?:404|not\s+found|does\s+not\s+exist|no\s+such|missing)\b/iu;

const dbError = (error: unknown): DbError => {
  const message = messageOf(error, "Not saved.");
  return new DbError({
    reason: message,
    stale: STALE.test(message),
    missing: MISSING.test(message),
  });
};

const ask = (capability: Capability, op: string, ...args: Array<unknown>): Effect.Effect<unknown> =>
  askShared(capability, op, args, "Not saved.").pipe(Effect.map(valueOf));

const act = (capability: Capability, op: string, ...args: Array<unknown>) =>
  tryCall(capability, op, args, dbError);

const docOf = (row: typeof Row.Type): BoardDoc | undefined => {
  const id = shapeIdOf(row.path);
  const raw: unknown = row.data;
  if (id === undefined || !Predicate.isObject(raw)) {
    return undefined;
  }
  return Option.match(decodeShape(raw), {
    onNone: () => undefined,
    onSome: (data): BoardDoc => ({ id, rev: row.rev, data, raw }),
  });
};

const revisionOf = (value: unknown): number | undefined =>
  Option.match(decodeRevision(value), { onNone: () => undefined, onSome: (one) => one.rev });

/** Adapt the two capabilities to `BoardDb`. */
export const boardDbFrom = (db: Capability, user: Capability): BoardDb => ({
  me: ask(user, "me").pipe(Effect.map((value) => ({ canEdit: canEditOf(value) }))),
  list: ask(db, "list", "shapes/").pipe(
    Effect.map((value) =>
      Option.match(decodeRows(value), {
        onNone: () => undefined,
        onSome: (rows) => {
          const list = "docs" in rows ? rows.docs : "items" in rows ? rows.items : rows;
          return list.flatMap((row) => {
            const doc = docOf(row);
            return doc === undefined ? [] : [doc];
          });
        },
      }),
    ),
  ),
  get: (id) =>
    ask(db, "get", `shapes/${id}`).pipe(
      Effect.map((value) =>
        Option.match(decodeRow(value), {
          onNone: () => undefined,
          onSome: docOf,
        }),
      ),
    ),
  set: (id, data, ifMatch) =>
    act(db, "set", `shapes/${id}`, data, { ifMatch }).pipe(Effect.map(revisionOf)),
  update: (id, patch, ifMatch) =>
    act(db, "update", `shapes/${id}`, patch, { ifMatch }).pipe(Effect.map(revisionOf)),
  remove: (id, ifMatch) => act(db, "delete", `shapes/${id}`, { ifMatch }).pipe(Effect.asVoid),
});

/** The bridge of the page it runs in. Without `window.pressbed`, every read is empty and nobody can edit. */
export const windowBoardDb = (): BoardDb => {
  const use = useCapability;
  return boardDbFrom(use("db"), use("user"));
};
