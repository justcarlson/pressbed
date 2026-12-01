import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Predicate } from "effect";
import * as Client from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { makeDb } from "../src/store/db.ts";
import { prepareDatabase, readUserVersion } from "../src/store/schema.ts";
import { SCHEMA_STATEMENTS, SCHEMA_VERSION } from "../src/store/schema-statements.ts";
import { Store } from "../src/store/store.ts";
import { golden } from "./support/golden.ts";
import { BASE, FIXED_NOW, page, storeLayer, tempDir } from "./support/harness.ts";

/** The database that the retired Python server wrote, kept as a fixture. */
const PYTHON_DB = join(import.meta.dirname, "fixtures", "seed", "data", "pressbed.db");

interface SchemaRow {
  readonly type: string;
  readonly name: string;
  readonly sql: string | null;
}

const schemaOf = (file: string): ReadonlyArray<SchemaRow> => {
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = db
    .prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name")
    .all()
    .map((row) => ({
      type: String(row["type"]),
      name: String(row["name"]),
      sql: row["sql"] === null ? null : String(row["sql"]),
    }));
  db.close();
  return rows;
};

const pragmaOf = (file: string, name: string): unknown => {
  const db = new DatabaseSync(file, { readOnly: true });
  const row = db.prepare(`PRAGMA ${name}`).get();
  db.close();
  return row === undefined ? undefined : Object.values(row)[0];
};

/** Build a database at `file` from the first `version` migrations, as an older release did. */
const oldDatabase = (file: string, version: number): void => {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL");
  for (let step = 1; step <= version; step += 1) {
    for (const statement of SCHEMA_STATEMENTS[step] ?? []) {
      db.exec(statement);
    }
  }
  db.exec(`PRAGMA user_version = ${version}`);
  db.close();
};

/** Open and close a Store on `dir`, so the folder holds a migrated database. */
const openOnce = (dir: string) =>
  Effect.gen(function* () {
    const store = yield* Store;
    return store.root;
  }).pipe(Effect.provide(storeLayer(dir)));

describe("schema", () => {
  it.effect("creates the v4 schema on an empty folder, identical to Python", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const typescript = join(dir, "ts");
        yield* openOnce(typescript);
        const ours = schemaOf(join(typescript, "pressbed.db"));
        const theirs = schemaOf(PYTHON_DB);
        assert.deepStrictEqual(ours, theirs);
        assert.strictEqual(pragmaOf(join(typescript, "pressbed.db"), "user_version"), 4);
        assert.strictEqual(pragmaOf(join(typescript, "pressbed.db"), "journal_mode"), "wal");
        assert.isFalse(ours.some((row) => row.name === "effect_sql_migrations"));
      }),
    ),
  );

  it.effect("holds the same DDL as the Python migrations", () =>
    Effect.sync(() => {
      const statements = golden("ddl").statements;
      assert.isObject(statements);
      const expected = Object.fromEntries(
        Object.entries(SCHEMA_STATEMENTS).map(([version, list]) => [version, [...list]]),
      );
      assert.deepStrictEqual(statements, expected);
      assert.strictEqual(SCHEMA_VERSION, 4);
    }),
  );

  it.effect("migrates an older database in place and keeps its rows", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const file = join(dir, "pressbed.db");
        oldDatabase(file, 1);
        const before = new DatabaseSync(file);
        before.exec("INSERT INTO accounts (account_id, name, doc) VALUES ('keep', 'Keep', '{}')");
        before.close();
        yield* openOnce(dir);
        assert.strictEqual(pragmaOf(file, "user_version"), 4);
        const names = schemaOf(file).map((row) => row.name);
        assert.isTrue(names.includes("draft_tags"));
        assert.isTrue(names.includes("audit_events_no_update"));
        assert.isFalse(names.includes("effect_sql_migrations"));
        const after = new DatabaseSync(file, { readOnly: true });
        assert.strictEqual(
          after.prepare("SELECT COUNT(*) AS n FROM accounts WHERE account_id = 'keep'").get()?.[
            "n"
          ],
          1,
        );
        after.close();
        assert.deepStrictEqual(schemaOf(file), schemaOf(PYTHON_DB));
      }),
    ),
  );

  it.effect("refuses a database written by a newer version", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const file = join(dir, "pressbed.db");
        oldDatabase(file, 4);
        const future = new DatabaseSync(file);
        future.exec("PRAGMA user_version = 5");
        future.close();
        const failure = yield* Effect.flip(openOnce(dir));
        assert.isTrue(Predicate.isTagged(failure, "StorageError"));
        assert.strictEqual(
          failure.message,
          "Metadata database was written by a newer Pressbed version.",
        );
        assert.strictEqual(pragmaOf(file, "user_version"), 5);
      }),
    ),
  );

  it.effect("opens an existing tailplan.db in place and never creates pressbed.db", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* openOnce(dir);
        renameSync(join(dir, "pressbed.db"), join(dir, "tailplan.db"));
        rmSync(join(dir, "pressbed.db-wal"), { force: true });
        rmSync(join(dir, "pressbed.db-shm"), { force: true });
        yield* openOnce(dir);
        assert.isTrue(existsSync(join(dir, "tailplan.db")));
        assert.isFalse(existsSync(join(dir, "pressbed.db")));
        assert.strictEqual(pragmaOf(join(dir, "tailplan.db"), "user_version"), 4);
      }),
    ),
  );

  it.effect("makes the data folder, drafts folder and database private", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const root = join(dir, "data");
        yield* openOnce(root);
        assert.strictEqual(statSync(root).mode & 0o777, 0o700);
        assert.strictEqual(statSync(join(root, "drafts")).mode & 0o777, 0o700);
        assert.strictEqual(statSync(join(root, "pressbed.db")).mode & 0o777, 0o600);
      }),
    ),
  );

  it.effect("sets WAL, foreign keys and a 5 second busy timeout on the connection", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const sqlite = SqliteClient.layer({ filename: join(dir, "probe.db") });
        yield* Effect.gen(function* () {
          const db = makeDb(yield* Client.SqlClient);
          yield* prepareDatabase(db);
          const keys = yield* db.get<{ readonly foreign_keys: number }>("PRAGMA foreign_keys");
          const timeout = yield* db.get<{ readonly timeout: number }>("PRAGMA busy_timeout");
          const mode = yield* db.get<{ readonly journal_mode: string }>("PRAGMA journal_mode");
          assert.strictEqual(keys?.foreign_keys, 1);
          assert.strictEqual(timeout?.timeout, 5000);
          assert.strictEqual(mode?.journal_mode, "wal");
          assert.strictEqual(yield* readUserVersion(db), 4);
          // A second prepare is a no-op.
          yield* prepareDatabase(db);
          assert.strictEqual(yield* readUserVersion(db), 4);
        }).pipe(Effect.provide(Layer.fresh(sqlite)));
      }),
    ),
  );

  it.effect("refuses to change or delete an audit event, in SQL", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* Effect.gen(function* () {
          const store = yield* Store;
          yield* store.audit({ event: "draft.publish", targetType: "draft", targetId: "abc" });
        }).pipe(Effect.provide(storeLayer(dir)));
        const db = new DatabaseSync(join(dir, "pressbed.db"));
        assert.throws(() => db.exec("UPDATE audit_events SET outcome = 'x'"), /append-only/);
        assert.throws(() => db.exec("DELETE FROM audit_events"), /append-only/);
        assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM audit_events").get()?.["n"], 1);
        db.close();
      }),
    ),
  );

  it.effect("reports ready after a publish", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* Effect.gen(function* () {
          const store = yield* Store;
          yield* store.upsert({
            html: page("Ready", "<p>ready</p>"),
            filename: "ready.html",
            baseUrl: BASE,
          });
          yield* store.checkReady;
        }).pipe(Effect.provide(storeLayer(dir)));
      }),
    ),
  );
});
