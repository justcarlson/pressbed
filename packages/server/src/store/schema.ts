/**
 * Open-time database preparation: WAL, foreign keys, busy timeout and the v1 to v6 migration.
 *
 * The migration is the exact DDL of `tailplan_server._SCHEMA_STATEMENTS`, applied in one
 * `BEGIN IMMEDIATE` transaction with `PRAGMA user_version`. It never uses `SqliteMigrator`, so no
 * `effect_sql_migrations` table is created and a Python `Store` can open the file at any time.
 *
 * Durable Object SQLite (workerd) refuses `PRAGMA user_version`, `journal_mode` and `busy_timeout`.
 * There the `portable` flavour keeps the version in a `schema_meta` row, and DO storage already
 * provides durability and locking. A logical restore into Node SQLite stamps `user_version` again.
 */
import { Effect } from "effect";
import type { Db } from "./db.ts";
import { StorageError } from "./errors.ts";
import { SCHEMA_STATEMENTS, SCHEMA_VERSION } from "./schema-statements.ts";

export { SCHEMA_VERSION };

export const BUSY_TIMEOUT_MS = 5000;

/** `pragma`: `PRAGMA user_version` (Node SQLite, Python-compatible). `table`: `schema_meta` row. */
export type VersionStore = "pragma" | "table";

export const SCHEMA_META_STATEMENT =
  "CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID";

interface VersionRow {
  readonly user_version: number | bigint;
}

interface ModeRow {
  readonly journal_mode: string;
}

/** The schema version of the open database. */
export const readUserVersion = (
  db: Db,
  versions: VersionStore = "pragma",
): Effect.Effect<number, StorageError> =>
  versions === "pragma"
    ? Effect.map(db.get<VersionRow>("PRAGMA user_version"), (row) => Number(row?.user_version ?? 0))
    : Effect.map(
        db.get<{ readonly value: string }>(
          "SELECT value FROM schema_meta WHERE key = 'user_version'",
        ),
        (row) => Number(row?.value ?? 0),
      );

/** Record a schema version. Call it inside the transaction that applied the statements. */
export const writeUserVersion = (
  db: Db,
  version: number,
  versions: VersionStore = "pragma",
): Effect.Effect<void, StorageError> =>
  versions === "pragma"
    ? Effect.asVoid(db.run(`PRAGMA user_version = ${version}`))
    : Effect.asVoid(
        db.run(
          "INSERT INTO schema_meta (key, value) VALUES ('user_version', ?)" +
            " ON CONFLICT (key) DO UPDATE SET value = excluded.value",
          [String(version)],
        ),
      );

const FENCE_KEY = "read_only";

/**
 * The runtime READ_ONLY fence that an admin last set, kept in `schema_meta` (a Durable Object
 * database has that table). A Durable Object can be evicted and rebuilt at any time, and the
 * rebuilt one must not come back writable in the middle of a move. `false` when none was set.
 */
export const readPersistedFence = (db: Db): Effect.Effect<boolean, StorageError> =>
  Effect.map(
    db.get<{ readonly value: string }>("SELECT value FROM schema_meta WHERE key = ?", [FENCE_KEY]),
    (row) => row?.value === "1",
  );

/** Record the runtime fence. A freeze is acknowledged only after this write. */
export const writePersistedFence = (db: Db, readOnly: boolean): Effect.Effect<void, StorageError> =>
  Effect.asVoid(
    db.run(
      "INSERT INTO schema_meta (key, value) VALUES (?, ?)" +
        " ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [FENCE_KEY, readOnly ? "1" : "0"],
    ),
  );

/** Apply connection pragmas, refuse a newer database, and migrate an older one. */
export const prepareDatabase = (
  db: Db,
  versions: VersionStore = "pragma",
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    if (versions === "pragma") {
      const mode = yield* db.get<ModeRow>("PRAGMA journal_mode=WAL");
      if (String(mode?.journal_mode ?? "").toLowerCase() !== "wal") {
        return yield* new StorageError({
          message: "SQLite write-ahead logging is unavailable in the data directory.",
        });
      }
      yield* db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      // Read-path tuning for large catalogs. WAL makes `synchronous = NORMAL` crash-safe.
      yield* db.run("PRAGMA synchronous = NORMAL");
      yield* db.run("PRAGMA cache_size = -64000");
      yield* db.run("PRAGMA temp_store = MEMORY");
      yield* db.run("PRAGMA mmap_size = 268435456");
    } else {
      yield* db.run(SCHEMA_META_STATEMENT);
    }
    yield* db.run("PRAGMA foreign_keys = ON");
    const current = yield* readUserVersion(db, versions);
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
        const locked = yield* readUserVersion(db, versions);
        if (locked > SCHEMA_VERSION) {
          return yield* new StorageError({
            message: "Metadata database was written by a newer Pressbed version.",
          });
        }
        for (let version = locked + 1; version <= SCHEMA_VERSION; version += 1) {
          for (const statement of SCHEMA_STATEMENTS[version] ?? []) {
            yield* db.run(statement);
          }
          yield* writeUserVersion(db, version, versions);
        }
      }),
    );
  });
