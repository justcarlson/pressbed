/**
 * Schema v6 on real SQLite: the `draft_grants` rebuild, the new tables, and the guarded
 * revocation-epoch triggers.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA_STATEMENTS } from "../src/store/schema-statements.ts";
import { Store } from "../src/store/store.ts";
import { FIXED_NOW, storeLayer, tempDir } from "./support/harness.ts";

/** A database at schema `version`, built in memory from the shipped statements. */
const databaseAt = (version: number): DatabaseSync => {
  const db = new DatabaseSync(":memory:");
  for (let step = 1; step <= version; step += 1) {
    for (const statement of SCHEMA_STATEMENTS[step] ?? []) {
      db.exec(statement);
    }
  }
  return db;
};

const upgrade = (db: DatabaseSync): void => {
  for (const statement of SCHEMA_STATEMENTS[6] ?? []) {
    db.exec(statement);
  }
};

const docOf = (fields: Readonly<Record<string, unknown>> = {}): string =>
  JSON.stringify({ visibility: "private", workspace: "main", defaultRole: "viewer", ...fields });

const addDraft = (db: DatabaseSync, id: string, doc: string = docOf()): void => {
  db.prepare(
    "INSERT INTO drafts (draft_id, account_id, title, latest_version, doc) VALUES (?, 'owner', 'T', 1, ?)",
  ).run(id, doc);
};

const epochOf = (db: DatabaseSync, id: string): number =>
  Number(db.prepare("SELECT revocation_epoch AS e FROM drafts WHERE draft_id = ?").get(id)?.["e"]);

const grant = (db: DatabaseSync, id: string, who: string, role: string): void => {
  db.prepare(
    "INSERT INTO draft_grants (draft_id, principal_type, principal_value, role, created_at) VALUES (?, 'email', ?, ?, 'now')",
  ).run(id, who, role);
};

const names = (db: DatabaseSync, type: string): ReadonlyArray<string> =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name")
    .all(type)
    .map((row) => String(row["name"]));

const V6_TABLES = [
  "agent_machines",
  "artifact_docs",
  "artifact_events",
  "artifact_meta",
  "artifact_search",
  "artifact_state",
  "global_epochs",
];

describe("schema v6 migration", () => {
  it("rebuilds draft_grants, keeps its rows, and takes the two new roles", () => {
    const db = databaseAt(5);
    addDraft(db, "d1");
    grant(db, "d1", "a@example.com", "viewer");
    grant(db, "d1", "b@example.com", "editor");
    assert.throws(() => grant(db, "d1", "c@example.com", "commenter"), /CHECK/u);
    upgrade(db);
    const rows = db
      .prepare("SELECT principal_value AS who, role FROM draft_grants ORDER BY principal_value")
      .all();
    assert.deepStrictEqual(
      rows.map((row) => [row["who"], row["role"]]),
      [
        ["a@example.com", "viewer"],
        ["b@example.com", "editor"],
      ],
    );
    grant(db, "d1", "c@example.com", "commenter");
    grant(db, "d1", "d@example.com", "interactor");
    for (const role of ["owner", "admin", ""]) {
      assert.throws(() => grant(db, "d1", "e@example.com", role), /CHECK/u, role);
    }
    assert.isTrue(names(db, "index").includes("draft_grants_principal"));
    assert.isFalse(names(db, "table").includes("draft_grants_v6"));
  });

  it("adds the drafts columns, the tables and the indexes, and seeds the global epoch", () => {
    const db = databaseAt(5);
    addDraft(db, "d1");
    upgrade(db);
    const columns = db
      .prepare("PRAGMA table_info(drafts)")
      .all()
      .map((row) => String(row["name"]));
    for (const column of [
      "artifact_type",
      "type_layer",
      "caps_json",
      "folder",
      "subs_json",
      "revocation_epoch",
    ]) {
      assert.include(columns, column);
    }
    assert.strictEqual(epochOf(db, "d1"), 0);
    assert.isNull(db.prepare("SELECT artifact_type AS t FROM drafts").get()?.["t"]);
    const tables = names(db, "table");
    for (const table of V6_TABLES) {
      assert.include(tables, table);
    }
    const indexes = names(db, "index");
    for (const index of [
      "drafts_artifact_type",
      "drafts_folder",
      "draft_assets_sha",
      "draft_derivatives_sha",
      "drafts_sha",
    ]) {
      assert.include(indexes, index);
    }
    assert.deepStrictEqual(
      db
        .prepare("SELECT name, epoch FROM global_epochs")
        .all()
        .map((row) => ({ ...row })),
      [{ name: "rbac_epoch", epoch: 0 }],
    );
    assert.deepStrictEqual(
      names(db, "trigger").filter((name) => name.includes("revocation")),
      [
        "draft_grants_revocation_delete",
        "draft_grants_revocation_downgrade",
        "drafts_revocation_epoch_bump",
      ],
    );
  });

  it("the artifact tables hold rows, search them, and cascade with the draft", () => {
    const db = databaseAt(6);
    db.exec("PRAGMA foreign_keys = ON");
    addDraft(db, "d1");
    db.prepare("INSERT INTO artifact_state (draft_id) VALUES ('d1')").run();
    db.prepare(
      "INSERT INTO artifact_docs (draft_id, path, body, size_bytes, updated_at) VALUES ('d1', 'notes/a', 'purple aardvark', 15, 'now')",
    ).run();
    db.prepare(
      "INSERT INTO artifact_search (draft_id, path, body) VALUES ('d1', 'notes/a', 'purple aardvark')",
    ).run();
    const hit = db
      .prepare("SELECT path FROM artifact_search WHERE artifact_search MATCH 'aardvark'")
      .all();
    assert.strictEqual(hit.length, 1);
    db.prepare("DELETE FROM drafts WHERE draft_id = 'd1'").run();
    assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM artifact_docs").get()?.["n"], 0);
    assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM artifact_state").get()?.["n"], 0);
  });

  it.effect(
    "opens a v5 folder through the Store, runs v6 and v7, and keeps its grants intact",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(FIXED_NOW);
          const dir = yield* tempDir;
          const file = join(dir, "pressbed.db");
          const old = new DatabaseSync(file);
          old.exec("PRAGMA journal_mode=WAL");
          for (let step = 1; step <= 5; step += 1) {
            for (const statement of SCHEMA_STATEMENTS[step] ?? []) {
              old.exec(statement);
            }
          }
          old.exec("PRAGMA user_version = 5");
          grant(old, "d1", "keep@example.com", "editor");
          old.close();
          yield* Effect.gen(function* () {
            const store = yield* Store;
            return store.root;
          }).pipe(Effect.provide(storeLayer(dir)));
          const after = new DatabaseSync(file, { readOnly: true });
          assert.strictEqual(
            Number(Object.values(after.prepare("PRAGMA user_version").get() ?? {})[0]),
            7,
          );
          assert.strictEqual(
            after
              .prepare("SELECT role FROM draft_grants WHERE principal_value = 'keep@example.com'")
              .get()?.["role"],
            "editor",
          );
          after.close();
        }),
      ),
  );
});

describe("revocation epoch triggers", () => {
  const fresh = (): DatabaseSync => {
    const db = databaseAt(6);
    addDraft(db, "d1");
    return db;
  };

  it("50 autosaves never bump the epoch", () => {
    const db = fresh();
    for (let n = 1; n <= 50; n += 1) {
      db.prepare(
        "UPDATE drafts SET doc = ?, title = ?, latest_version = ?, updated_at = ?, favorited_at = ?, size_bytes = ?, sha256 = ? WHERE draft_id = 'd1'",
      ).run(
        docOf({ currentObject: `drafts/d1/v${n}.html`, versions: n }),
        `Title ${n}`,
        n,
        `t${n}`,
        n % 2 === 0 ? "now" : null,
        n * 10,
        `sha${n}`,
      );
    }
    assert.strictEqual(epochOf(db, "d1"), 0);
  });

  it("a rewrite that changes no access field never bumps the epoch", () => {
    const db = fresh();
    db.prepare(
      "UPDATE drafts SET doc = ?, account_id = 'owner', deleted_at = NULL WHERE draft_id = 'd1'",
    ).run(docOf());
    // Key order and spacing differ; the values do not.
    db.prepare("UPDATE drafts SET doc = ? WHERE draft_id = 'd1'").run(
      '{ "defaultRole": "viewer", "workspace": "main", "visibility": "private" }',
    );
    assert.strictEqual(epochOf(db, "d1"), 0);
  });

  it("a change of visibility, workspace or default role bumps it once each", () => {
    const db = fresh();
    db.prepare("UPDATE drafts SET doc = ? WHERE draft_id = 'd1'").run(
      docOf({ visibility: "workspace" }),
    );
    assert.strictEqual(epochOf(db, "d1"), 1);
    db.prepare("UPDATE drafts SET doc = ? WHERE draft_id = 'd1'").run(
      docOf({ visibility: "workspace", workspace: "other" }),
    );
    assert.strictEqual(epochOf(db, "d1"), 2);
    db.prepare("UPDATE drafts SET doc = ? WHERE draft_id = 'd1'").run(
      docOf({ visibility: "workspace", workspace: "other", defaultRole: "editor" }),
    );
    assert.strictEqual(epochOf(db, "d1"), 3);
  });

  it("an owner change, trash, disable, expiry, type, caps or subs change bumps it", () => {
    const db = fresh();
    const columns = [
      ["account_id", "other"],
      ["deleted_at", "now"],
      ["disabled_at", "now"],
      ["trashed_at", "now"],
      ["expires_at", "later"],
      ["artifact_type", "chat"],
      ["caps_json", "{}"],
      ["subs_json", "[]"],
    ] as const;
    columns.forEach(([column, value], index) => {
      db.prepare(`UPDATE drafts SET ${column} = ? WHERE draft_id = 'd1'`).run(value);
      assert.strictEqual(epochOf(db, "d1"), index + 1, column);
    });
  });

  it("a grant insert and an upgrade never bump it", () => {
    const db = fresh();
    grant(db, "d1", "a@example.com", "viewer");
    grant(db, "d1", "b@example.com", "commenter");
    assert.strictEqual(epochOf(db, "d1"), 0);
    for (const role of ["commenter", "interactor", "editor"]) {
      db.prepare("UPDATE draft_grants SET role = ? WHERE principal_value = 'a@example.com'").run(
        role,
      );
    }
    assert.strictEqual(epochOf(db, "d1"), 0);
    // Writing the same role again is no downgrade.
    db.prepare(
      "UPDATE draft_grants SET role = 'editor' WHERE principal_value = 'a@example.com'",
    ).run();
    assert.strictEqual(epochOf(db, "d1"), 0);
  });

  it("a grant delete and a downgrade bump it", () => {
    const db = fresh();
    grant(db, "d1", "a@example.com", "editor");
    grant(db, "d1", "b@example.com", "interactor");
    grant(db, "d1", "c@example.com", "viewer");
    db.prepare(
      "UPDATE draft_grants SET role = 'viewer' WHERE principal_value = 'a@example.com'",
    ).run();
    assert.strictEqual(epochOf(db, "d1"), 1);
    db.prepare(
      "UPDATE draft_grants SET role = 'commenter' WHERE principal_value = 'b@example.com'",
    ).run();
    assert.strictEqual(epochOf(db, "d1"), 2);
    db.prepare("DELETE FROM draft_grants WHERE principal_value = 'c@example.com'").run();
    assert.strictEqual(epochOf(db, "d1"), 3);
    // A grant moved to another principal revokes the old one.
    db.prepare(
      "UPDATE draft_grants SET principal_value = 'z@example.com' WHERE principal_value = 'a@example.com'",
    ).run();
    assert.strictEqual(epochOf(db, "d1"), 4);
  });

  it("the epoch of one draft stays apart from another", () => {
    const db = fresh();
    addDraft(db, "d2");
    grant(db, "d1", "a@example.com", "editor");
    db.prepare("DELETE FROM draft_grants WHERE draft_id = 'd1'").run();
    assert.strictEqual(epochOf(db, "d1"), 1);
    assert.strictEqual(epochOf(db, "d2"), 0);
  });
});
