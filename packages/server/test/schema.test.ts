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

/** The tables and indexes that v5 adds. The Python fixture has none of them. */
const V5_NAMES = [
  "asset_name_trigram",
  "asset_search",
  "content_blobs",
  "content_blobs_gc",
  "draft_assets",
  "draft_derivatives",
  "drafts_expires_at",
  "drafts_kind",
  "drafts_trashed_at",
  "ingest_jobs",
  "ingest_jobs_status",
  "upload_sessions",
];

/** The drafts columns and indexes that v6 adds. */
const V6_COLUMNS = [
  "version_count",
  "repo_label",
  "visibility",
  "workspace",
  "hero_url",
  "hero_kind",
  "hero_width",
  "hero_height",
  "hero_index_version",
  "hero_content_hash",
];

const V7_INDEXES = [
  "drafts_acct_live",
  "drafts_acct_fav",
  "drafts_acct_kind",
  "drafts_acct_trashed",
  "drafts_acct_pipeline",
  "drafts_acct_repo",
  "drafts_hero_reindex",
  "draft_assets_sha256",
  "draft_derivatives_sha256",
  "ingest_jobs_draft_ver",
  "draft_grants_granted_by",
  "audit_events_target",
  "drafts_doc_unrecorded",
  "drafts_doc_updated",
];

const columnsOf = (file: string, table: string): ReadonlyArray<string> => {
  const db = new DatabaseSync(file, { readOnly: true });
  const names = db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => String(row["name"]));
  db.close();
  return names;
};

describe("schema", () => {
  it.effect("creates the v6 schema on an empty folder, with v1 to v4 identical to Python", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const typescript = join(dir, "ts");
        yield* openOnce(typescript);
        const file = join(typescript, "pressbed.db");
        const ours = schemaOf(file);
        // A database built from migrations 1 to 4 alone must equal the frozen Python database.
        const frozen = join(dir, "frozen.db");
        oldDatabase(frozen, 4);
        assert.deepStrictEqual(schemaOf(frozen), schemaOf(PYTHON_DB));
        for (const name of V5_NAMES) {
          assert.isTrue(
            ours.some((row) => row.name === name),
            name,
          );
        }
        assert.strictEqual(pragmaOf(file, "user_version"), 7);
        assert.strictEqual(pragmaOf(file, "journal_mode"), "wal");
        assert.isFalse(ours.some((row) => row.name === "effect_sql_migrations"));
      }),
    ),
  );

  it.effect("holds the same v1 to v4 DDL as the Python migrations and adds v5 to v7", () =>
    Effect.sync(() => {
      const statements = golden("ddl").statements;
      assert.isObject(statements);
      const expected = Object.fromEntries(
        Object.entries(SCHEMA_STATEMENTS)
          .filter(([version]) => Number(version) <= 4)
          .map(([version, list]) => [version, [...list]]),
      );
      assert.deepStrictEqual(statements, expected);
      assert.strictEqual(SCHEMA_VERSION, 7);
      assert.isAbove(SCHEMA_STATEMENTS[7]?.length ?? 0, 0);
      assert.isAbove(SCHEMA_STATEMENTS[5]?.length ?? 0, 0);
      assert.isAbove(SCHEMA_STATEMENTS[6]?.length ?? 0, 0);
    }),
  );

  it.effect("adds the v5 asset columns with safe defaults and leaves draft_search alone", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* openOnce(dir);
        const file = join(dir, "pressbed.db");
        const drafts = columnsOf(file, "drafts");
        for (const column of [
          "kind",
          "mime_type",
          "size_bytes",
          "sha256",
          "provenance_agent",
          "provenance_source",
          "trashed_at",
          "expires_at",
          "auto_summary",
          "transcript",
          "media_meta_json",
          "pipeline_status",
          "pipeline_done",
          "pipeline_total",
        ]) {
          assert.include(drafts, column);
        }
        assert.include(columnsOf(file, "api_keys"), "scope");
        assert.deepStrictEqual(columnsOf(file, "draft_search"), [
          "draft_id",
          "title",
          "slug",
          "description",
          "tags",
          "body",
        ]);
        const db = new DatabaseSync(file);
        db.exec(
          "INSERT INTO drafts (draft_id, account_id, doc) VALUES ('d1', 'a', '{}'); " +
            "INSERT INTO api_keys (key_id, account_id, doc) VALUES ('k1', 'a', '{}')",
        );
        const draft = db
          .prepare("SELECT kind, size_bytes, pipeline_status, trashed_at FROM drafts")
          .get();
        const key = db.prepare("SELECT scope FROM api_keys").get();
        db.close();
        assert.strictEqual(draft?.["kind"], "doc");
        assert.strictEqual(draft?.["size_bytes"], 0);
        assert.strictEqual(draft?.["pipeline_status"], "none");
        assert.strictEqual(draft?.["trashed_at"], null);
        assert.strictEqual(key?.["scope"], "rw");
      }),
    ),
  );

  it.effect("adds the v7 catalog and hero columns with safe defaults and the v7 indexes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* openOnce(dir);
        const file = join(dir, "pressbed.db");
        const drafts = columnsOf(file, "drafts");
        for (const column of V6_COLUMNS) {
          assert.include(drafts, column);
        }
        const names = schemaOf(file).map((row) => row.name);
        for (const index of V7_INDEXES) {
          assert.include(names, index);
        }
        // v6 already indexes `drafts.sha256` as `drafts_sha`: v7 must not add a second index.
        assert.include(names, "drafts_sha");
        assert.notInclude(names, "drafts_sha256");
        const db = new DatabaseSync(file);
        db.exec("INSERT INTO drafts (draft_id, account_id, doc) VALUES ('d1', 'a', '{}')");
        const row = db
          .prepare(
            "SELECT version_count, repo_label, visibility, workspace, hero_url, hero_kind, hero_width, hero_height, hero_index_version, hero_content_hash FROM drafts",
          )
          .get();
        db.close();
        assert.strictEqual(row?.["version_count"], 1);
        assert.strictEqual(row?.["hero_index_version"], 0);
        for (const column of [
          "repo_label",
          "visibility",
          "workspace",
          "hero_url",
          "hero_kind",
          "hero_width",
          "hero_height",
          "hero_content_hash",
        ]) {
          assert.strictEqual(row?.[column], null, column);
        }
      }),
    ),
  );

  it.effect(
    "backfills version_count, repo_label, visibility and workspace when it migrates v5",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(FIXED_NOW);
          const dir = yield* tempDir;
          const file = join(dir, "pressbed.db");
          oldDatabase(file, 5);
          const before = new DatabaseSync(file);
          before.exec(
            "INSERT INTO drafts (draft_id, account_id, latest_version, doc) VALUES " +
              `('multi', 'a', 3, '{"draftId":"multi","repoOrg":"acme","repoName":"site","visibility":"workspace","workspace":"eng"}'), ` +
              `('org', 'a', 1, '{"draftId":"org","repoOrg":"acme"}'), ` +
              `('none', 'a', 4, '{"draftId":"none"}'); ` +
              "INSERT INTO draft_versions (draft_id, version_number, doc) VALUES " +
              "('multi', 1, '{}'), ('multi', 2, '{}'), ('multi', 3, '{}')",
          );
          before.close();
          yield* openOnce(dir);
          assert.strictEqual(pragmaOf(file, "user_version"), 7);
          const after = new DatabaseSync(file, { readOnly: true });
          const rows = new Map(
            after
              .prepare(
                "SELECT draft_id, version_count, repo_label, visibility, workspace FROM drafts",
              )
              .all()
              .map((row) => [String(row["draft_id"]), row] as const),
          );
          after.close();
          // Counted from draft_versions when it has rows, else from latest_version.
          assert.strictEqual(rows.get("multi")?.["version_count"], 3);
          assert.strictEqual(rows.get("org")?.["version_count"], 1);
          assert.strictEqual(rows.get("none")?.["version_count"], 4);
          assert.strictEqual(rows.get("multi")?.["repo_label"], "acme/site");
          assert.strictEqual(rows.get("multi")?.["visibility"], "workspace");
          assert.strictEqual(rows.get("multi")?.["workspace"], "eng");
          assert.strictEqual(rows.get("org")?.["repo_label"], "acme");
          assert.strictEqual(rows.get("none")?.["repo_label"], null);
          assert.strictEqual(rows.get("none")?.["visibility"], null);
        }),
      ),
  );

  it.effect("keeps the catalog columns in step with every write", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const ref = yield* Effect.gen(function* () {
          const store = yield* Store;
          const first = yield* store.upsert({
            html: page("Versions", "<p>one</p>"),
            filename: "versions.html",
            baseUrl: BASE,
          });
          const id = String(first["draftId"]);
          yield* store.upsert({
            html: page("Versions", "<p>two</p>"),
            filename: "versions.html",
            baseUrl: BASE,
            draftId: id,
          });
          return id;
        }).pipe(Effect.provide(storeLayer(dir)));
        const db = new DatabaseSync(join(dir, "pressbed.db"), { readOnly: true });
        const row = db
          .prepare("SELECT version_count, latest_version FROM drafts WHERE draft_id = ?")
          .get(ref);
        db.close();
        assert.strictEqual(row?.["version_count"], 2);
        assert.strictEqual(row?.["latest_version"], 2);
      }),
    ),
  );

  it.effect("finds a file name by substring in the trigram table, with LIKE escaping", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* openOnce(dir);
        const db = new DatabaseSync(join(dir, "pressbed.db"));
        db.exec(
          "INSERT INTO asset_name_trigram (draft_id, filenames) VALUES ('a', 'Quarterly_report_final.pdf'), ('b', 'holiday 100%.png')",
        );
        const find = (needle: string): ReadonlyArray<string> =>
          db
            .prepare("SELECT draft_id FROM asset_name_trigram WHERE filenames LIKE ? ESCAPE '\\'")
            .all(`%${needle}%`)
            .map((row) => String(row["draft_id"]));
        assert.deepStrictEqual(find("report"), ["a"]);
        assert.deepStrictEqual(find("100\\%"), ["b"]);
        assert.deepStrictEqual(find("absent"), []);
        db.close();
      }),
    ),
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
        assert.strictEqual(pragmaOf(file, "user_version"), 7);
        const names = schemaOf(file).map((row) => row.name);
        assert.isTrue(names.includes("draft_tags"));
        assert.isTrue(names.includes("content_blobs"));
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
        // A fresh v6 database and a migrated one have the same schema.
        const fresh = join(dir, "fresh");
        yield* openOnce(fresh);
        assert.deepStrictEqual(schemaOf(file), schemaOf(join(fresh, "pressbed.db")));
      }),
    ),
  );

  it.effect("refuses a database written by a newer version", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const file = join(dir, "pressbed.db");
        oldDatabase(file, 7);
        const future = new DatabaseSync(file);
        future.exec("PRAGMA user_version = 8");
        future.close();
        const failure = yield* Effect.flip(openOnce(dir));
        assert.isTrue(Predicate.isTagged(failure, "StorageError"));
        assert.strictEqual(
          failure.message,
          "Metadata database was written by a newer Pressbed version.",
        );
        assert.strictEqual(pragmaOf(file, "user_version"), 8);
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
        assert.strictEqual(pragmaOf(join(dir, "tailplan.db"), "user_version"), 7);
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
          assert.strictEqual(yield* readUserVersion(db), 7);
          // A second prepare is a no-op.
          yield* prepareDatabase(db);
          assert.strictEqual(yield* readUserVersion(db), 7);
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
