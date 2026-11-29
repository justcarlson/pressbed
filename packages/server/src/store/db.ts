/**
 * Thin row-level SQL helper over the Effect `SqlClient`.
 *
 * Every call maps `SqlError` to `StorageError`, so Store code has one storage error type. Column
 * and result name transforms stay off: rows keep the exact SQLite column names.
 */
import { Effect, Predicate } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { StorageError } from "./errors.ts";

/** A value SQLite accepts as a bound parameter. `undefined` is never allowed. */
export type Param = string | number | bigint | null | Uint8Array;

export interface RunResult {
  readonly changes: number;
}

export interface Db {
  /** Run a query and return every row. */
  readonly all: <Row extends object>(
    text: string,
    params?: ReadonlyArray<Param>,
  ) => Effect.Effect<ReadonlyArray<Row>, StorageError>;
  /** Run a query and return the first row. */
  readonly get: <Row extends object>(
    text: string,
    params?: ReadonlyArray<Param>,
  ) => Effect.Effect<Row | undefined, StorageError>;
  /** Run a statement and return the number of changed rows. */
  readonly run: (
    text: string,
    params?: ReadonlyArray<Param>,
  ) => Effect.Effect<RunResult, StorageError>;
  /** Run an effect inside `BEGIN IMMEDIATE ... COMMIT`; any failure rolls back. */
  readonly tx: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | StorageError, R>;
}

const STORAGE_MESSAGE = "Metadata database is unavailable or unreadable.";

const toStorage = (): StorageError => new StorageError({ message: STORAGE_MESSAGE });

const changesOf = (value: unknown): number => {
  if (Predicate.isObject(value) && !Array.isArray(value)) {
    const changes = (value as { readonly changes?: unknown }).changes;
    if (Predicate.isNumber(changes)) {
      return changes;
    }
    if (Predicate.isBigInt(changes)) {
      return Number(changes);
    }
  }
  return 0;
};

export const makeDb = (sql: SqlClient): Db => ({
  all: <Row extends object>(text: string, params: ReadonlyArray<Param> = []) =>
    Effect.mapError(sql.unsafe<Row>(text, params), toStorage),
  get: <Row extends object>(text: string, params: ReadonlyArray<Param> = []) =>
    Effect.map(
      Effect.mapError(sql.unsafe<Row>(text, params), toStorage),
      (rows): Row | undefined => rows[0],
    ),
  run: (text, params = []) =>
    Effect.map(Effect.mapError(sql.unsafe(text, params).raw, toStorage), (result) => ({
      changes: changesOf(result),
    })),
  tx: (effect) =>
    Effect.catchTag(sql.withTransaction(effect), "SqlError", () => Effect.fail(toStorage())),
});
