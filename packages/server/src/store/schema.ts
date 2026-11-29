/**
 * Open-time database preparation: WAL, foreign keys, busy timeout and the v1 to v4 migration.
 *
 * The migration is the exact DDL of `tailplan_server._SCHEMA_STATEMENTS`, applied in one
 * `BEGIN IMMEDIATE` transaction with `PRAGMA user_version`. It never uses `SqliteMigrator`, so no
 * `effect_sql_migrations` table is created and a Python `Store` can open the file at any time.
 */
import { Effect } from "effect";
import type { Db } from "./db.ts";
import { StorageError } from "./errors.ts";
import { SCHEMA_STATEMENTS, SCHEMA_VERSION } from "./schema-statements.ts";

export { SCHEMA_VERSION };

export const BUSY_TIMEOUT_MS = 5000;

interface VersionRow {
  readonly user_version: number | bigint;
}

interface ModeRow {
  readonly journal_mode: string;
}

/** The `PRAGMA user_version` of the open database. */
export const readUserVersion = (db: Db): Effect.Effect<number, StorageError> =>
  Effect.map(db.get<VersionRow>("PRAGMA user_version"), (row) => Number(row?.user_version ?? 0));

/** Apply connection pragmas, refuse a newer database, and migrate an older one. */
export const prepareDatabase = (db: Db): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const mode = yield* db.get<ModeRow>("PRAGMA journal_mode=WAL");
    if (String(mode?.journal_mode ?? "").toLowerCase() !== "wal") {
      return yield* new StorageError({
        message: "SQLite write-ahead logging is unavailable in the data directory.",
      });
    }
    yield* db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    yield* db.run("PRAGMA foreign_keys = ON");
    const current = yield* readUserVersion(db);
    if (current > SCHEMA_VERSION) {
      return yield* new StorageError({
        message: "Metadata database was written by a newer Pressbed version.",
      });
    }
    if (current === SCHEMA_VERSION) {
      return;
    }
    yield* db.tx(
      Effect.gen(function* () {
        // Re-read inside the write lock: another process may have migrated first.
        const locked = yield* readUserVersion(db);
        if (locked > SCHEMA_VERSION) {
          return yield* new StorageError({
            message: "Metadata database was written by a newer Pressbed version.",
          });
        }
        for (let version = locked + 1; version <= SCHEMA_VERSION; version += 1) {
          for (const statement of SCHEMA_STATEMENTS[version] ?? []) {
            yield* db.run(statement);
          }
          yield* db.run(`PRAGMA user_version = ${version}`);
        }
      }),
    );
  });
