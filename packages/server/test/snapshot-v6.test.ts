/**
 * Snapshots across schema v5, v6 and v7: a v5 or v6 snapshot imports into a v7 target, and a v6 or v7 snapshot
 * carries a SHA-256 digest of every table that the target must match.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import {
  SNAPSHOT_TABLES,
  computeParityReceipt,
  exportSnapshot,
  importSnapshot,
  verifyParity,
} from "../src/store/snapshot.ts";
import type { Snapshot } from "../src/store/snapshot.ts";
import { ConflictError, InvalidInput, StorageError } from "../src/store/errors.ts";
import { Store } from "../src/store/store.ts";
import { fingerprintText, sha256Text } from "../src/store/util.ts";
import { BASE, FIXED_NOW, page, storeLayer, tempDir } from "./support/harness.ts";

const onNode = <A, E>(
  dir: string,
  name: string,
  body: (store: Store["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    return yield* body(store);
  }).pipe(Effect.provide(storeLayer(join(dir, name))));

const V6_ONLY = [
  "artifact_state",
  "artifact_docs",
  "artifact_search",
  "artifact_events",
  "artifact_meta",
  "agent_machines",
  "global_epochs",
];

const V6_DRAFT_COLUMNS = [
  "artifact_type",
  "type_layer",
  "caps_json",
  "folder",
  "subs_json",
  "revocation_epoch",
];

/** A source that holds a draft, a grant and a row in every v6 table. */
const populate = (store: Store["Service"]) =>
  Effect.gen(function* () {
    const saved = yield* store.upsert({
      html: page("Doc", "<p>hello artifact</p>"),
      filename: "doc.html",
      baseUrl: BASE,
    });
    const id = String(saved["draftId"]);
    yield* store.addGrant(id, "email", "friend@example.com", "commenter", "local");
    yield* store.db.run(
      "UPDATE drafts SET revocation_epoch = 7, folder = 'inbox' WHERE draft_id = ?",
      [id],
    );
    yield* store.db.run("UPDATE global_epochs SET epoch = 3 WHERE name = 'rbac_epoch'");
    yield* store.db.run(
      "INSERT INTO artifact_state (draft_id, doc_seq, doc_count) VALUES (?, 2, 1)",
      [id],
    );
    yield* store.db.run(
      "INSERT INTO artifact_docs (draft_id, path, body, size_bytes, updated_at) VALUES (?, 'notes/a', 'purple aardvark', 15, 't')",
      [id],
    );
    yield* store.db.run(
      "INSERT INTO artifact_search (draft_id, path, body) VALUES (?, 'notes/a', 'purple aardvark')",
      [id],
    );
    yield* store.db.run(
      "INSERT INTO artifact_events (draft_id, kind, path, created_at) VALUES (?, 'put', 'notes/a', 5)",
      [id],
    );
    yield* store.db.run("INSERT INTO artifact_meta (key, value) VALUES ('k', 'v')");
    yield* store.db.run(
      "INSERT INTO agent_machines (machine_id, account_id, name, last_seen_at, created_at) VALUES ('m1', 'local', 'Box', 9, 't')",
    );
    return id;
  });

/** The same snapshot as a v5 database would have written it. */
const asV5 = (snapshot: Snapshot): Snapshot => {
  const draftColumns = SNAPSHOT_TABLES.find((spec) => spec.name === "drafts")?.v5Columns ?? [];
  const tables = snapshot.tables
    .filter((table) => !V6_ONLY.includes(table.name))
    .map((table) => {
      if (table.name !== "drafts") {
        return table;
      }
      const keep = table.columns.map((column) => draftColumns.includes(column));
      return {
        ...table,
        columns: table.columns.filter((_, at) => keep[at]),
        rows: table.rows.map((row) => row.filter((_, at) => keep[at])),
      };
    });
  const counts = Object.fromEntries(
    Object.entries(snapshot.manifest.tables).filter(([name]) => !V6_ONLY.includes(name)),
  );
  return {
    ...snapshot,
    schemaVersion: 5,
    tables,
    manifest: { tables: counts, blobs: snapshot.manifest.blobs },
  };
};

/** The same snapshot as a v6 database would have written it: no catalog or hero columns, v6 digests. */
const asV6 = (snapshot: Snapshot): Snapshot => {
  const draftColumns = SNAPSHOT_TABLES.find((spec) => spec.name === "drafts")?.v6Columns ?? [];
  const tables = snapshot.tables.map((table) => {
    if (table.name !== "drafts") {
      return table;
    }
    const keep = table.columns.map((column) => draftColumns.includes(column));
    return {
      ...table,
      columns: table.columns.filter((_, at) => keep[at]),
      rows: table.rows.map((row) => row.filter((_, at) => keep[at])),
    };
  });
  const digests = Object.fromEntries(
    tables.map((table) => [
      table.name,
      sha256Text(fingerprintText([table.name, table.columns, table.rows])),
    ]),
  );
  return {
    ...snapshot,
    schemaVersion: 6,
    tables,
    manifest: { ...snapshot.manifest, digests },
  };
};

const failureOf = <A>(effect: Effect.Effect<A, ConflictError | InvalidInput | StorageError>) =>
  Effect.flip(
    effect.pipe(
      Effect.catchTags({
        ConflictError: (error) => Effect.fail(error.message),
        InvalidInput: (error) => Effect.fail(error.message),
        StorageError: (error) => Effect.fail(error.message),
      }),
    ),
  );

describe("snapshot v6", () => {
  it.effect("exports the v6 tables and a digest for each table", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const snapshot = yield* onNode(dir, "source", (store) =>
          Effect.flatMap(populate(store), () => exportSnapshot(store, { frozen: true })),
        );
        assert.strictEqual(snapshot.schemaVersion, 7);
        const present = snapshot.tables.map((table) => table.name);
        for (const name of V6_ONLY) {
          assert.include(present, name);
        }
        for (const table of snapshot.tables) {
          assert.match(
            snapshot.manifest.digests?.[table.name] ?? "",
            /^[0-9a-f]{64}$/u,
            table.name,
          );
        }
        assert.strictEqual(snapshot.manifest.tables["global_epochs"], 1);
        // Two exports of one database are identical, digests included.
        const again = yield* onNode(dir, "source", (store) =>
          exportSnapshot(store, { frozen: true }),
        );
        assert.deepStrictEqual(again.manifest.digests, snapshot.manifest.digests);
      }),
    ),
  );

  it.effect("moves v6 -> v6 with matching digests and no spurious revocation bump", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const snapshot = yield* onNode(dir, "source", (store) =>
          Effect.flatMap(populate(store), () => exportSnapshot(store, { frozen: true })),
        );
        const receipt = yield* onNode(dir, "target", (store) =>
          Effect.gen(function* () {
            const imported = yield* importSnapshot(store, snapshot);
            const epoch = yield* store.db.get<{ e: number; folder: string }>(
              "SELECT revocation_epoch AS e, folder FROM drafts",
            );
            assert.strictEqual(Number(epoch?.e), 7);
            assert.strictEqual(epoch?.folder, "inbox");
            const global = yield* store.db.get<{ epoch: number }>(
              "SELECT epoch FROM global_epochs WHERE name = 'rbac_epoch'",
            );
            assert.strictEqual(Number(global?.epoch), 3);
            const again = yield* computeParityReceipt(store, snapshot);
            assert.isTrue(again.ok);
            return imported;
          }),
        );
        assert.isTrue(receipt.ok);
        for (const table of receipt.tables) {
          assert.isTrue(table.ok, table.table);
          assert.isString(table.expectedDigest, table.table);
          assert.strictEqual(table.actualDigest, table.expectedDigest, table.table);
        }
        const names = receipt.tables.map((table) => table.table);
        for (const name of V6_ONLY) {
          assert.include(names, name);
        }
      }),
    ),
  );

  it.effect("a target that drifts from the manifest fails its digest, not its count", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const snapshot = yield* onNode(dir, "source", (store) =>
          Effect.flatMap(populate(store), () => exportSnapshot(store, { frozen: true })),
        );
        const receipt = yield* onNode(dir, "target", (store) =>
          Effect.gen(function* () {
            yield* importSnapshot(store, snapshot);
            yield* store.db.run("UPDATE artifact_docs SET body = 'tampered'");
            return yield* verifyParity(store, snapshot.manifest, snapshot.contentBlobs);
          }),
        );
        assert.isFalse(receipt.ok);
        const bad = receipt.tables.filter((table) => !table.ok);
        assert.deepStrictEqual(
          bad.map((table) => table.table),
          ["artifact_docs"],
        );
        assert.strictEqual(bad[0]?.expected, bad[0]?.actual);
      }),
    ),
  );

  it.effect("refuses a payload whose rows do not match their digest", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const snapshot = yield* onNode(dir, "source", (store) =>
          Effect.flatMap(populate(store), () => exportSnapshot(store, { frozen: true })),
        );
        const forged: Snapshot = {
          ...snapshot,
          tables: snapshot.tables.map((table) =>
            table.name === "artifact_meta"
              ? {
                  ...table,
                  rows: table.rows.map((row) =>
                    row.map((cell) => (Predicate.isString(cell) ? "x" : cell)),
                  ),
                }
              : table,
          ),
        };
        const message = yield* onNode(dir, "target", (store) =>
          failureOf(importSnapshot(store, forged)),
        );
        assert.include(message, "artifact_meta");
        assert.include(message, "digest");
      }),
    ),
  );
});

describe("snapshot v6 digests are required", () => {
  const exported = Effect.gen(function* () {
    const dir = yield* tempDir;
    const snapshot = yield* onNode(dir, "source", (store) =>
      Effect.flatMap(populate(store), () => exportSnapshot(store, { frozen: true })),
    );
    return { dir, snapshot };
  });

  const refuse = (dir: string, snapshot: Snapshot) =>
    onNode(dir, "target", (store) => Effect.flip(importSnapshot(store, snapshot)));

  it.effect("refuses a v6 snapshot with no digests", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const { dir, snapshot } = yield* exported;
        const { digests: _digests, ...manifest } = snapshot.manifest;
        const refused = yield* refuse(dir, { ...snapshot, manifest });
        assert.isTrue(Predicate.isTagged(refused, "InvalidInput"));
      }),
    ),
  );

  it.effect("refuses a v6 snapshot that lacks the digest of one table", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const { dir, snapshot } = yield* exported;
        for (const name of ["drafts", "artifact_meta", "global_epochs"]) {
          const digests = Object.fromEntries(
            Object.entries(snapshot.manifest.digests ?? {}).filter(([key]) => key !== name),
          );
          const refused = yield* refuse(dir, {
            ...snapshot,
            manifest: { ...snapshot.manifest, digests },
          });
          assert.isTrue(Predicate.isTagged(refused, "InvalidInput"), name);
        }
      }),
    ),
  );

  it.effect("refuses a v6 snapshot whose digests name an unknown table", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const { dir, snapshot } = yield* exported;
        const refused = yield* refuse(dir, {
          ...snapshot,
          manifest: {
            ...snapshot.manifest,
            digests: { ...snapshot.manifest.digests, not_a_table: "0".repeat(64) },
          },
        });
        assert.isTrue(Predicate.isTagged(refused, "InvalidInput"));
      }),
    ),
  );

  it.effect("refuses a table that the snapshot omits while its digest is not the empty one", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const { dir, snapshot } = yield* exported;
        const omitted: Snapshot = {
          ...snapshot,
          tables: snapshot.tables.filter((table) => table.name !== "agent_machines"),
        };
        const refused = yield* refuse(dir, omitted);
        assert.isTrue(Predicate.isTagged(refused, "InvalidInput"));
      }),
    ),
  );

  it.effect(
    "accepts an empty table that the snapshot omits, when its digest is the empty one",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(FIXED_NOW);
          const { dir, snapshot } = yield* exported;
          const empty = snapshot.tables.find((table) => table.rows.length === 0);
          assert.isDefined(empty);
          const omitted: Snapshot = {
            ...snapshot,
            tables: snapshot.tables.filter((table) => table.name !== empty?.name),
          };
          const receipt = yield* onNode(dir, "target", (store) => importSnapshot(store, omitted));
          assert.isTrue(receipt.ok);
        }),
      ),
  );
});

describe("snapshot v5 into v6", () => {
  it.effect("imports a v5 snapshot, takes the defaults, and keeps the seeded epoch row", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const v6 = yield* onNode(dir, "source", (store) =>
          Effect.flatMap(populate(store), () => exportSnapshot(store, { frozen: true })),
        );
        const v5 = asV5(v6);
        const draftsTable = v5.tables.find((table) => table.name === "drafts");
        for (const column of V6_DRAFT_COLUMNS) {
          assert.notInclude(draftsTable?.columns ?? [], column);
        }
        assert.isUndefined(v5.manifest.digests);
        const receipt = yield* onNode(dir, "target", (store) =>
          Effect.gen(function* () {
            const imported = yield* importSnapshot(store, v5);
            const row = yield* store.db.get<{ e: number; folder: string | null; kind: string }>(
              "SELECT revocation_epoch AS e, folder, kind FROM drafts",
            );
            assert.strictEqual(Number(row?.e), 0);
            assert.isNull(row?.folder);
            const grants = yield* store.db.all<{ role: string }>("SELECT role FROM draft_grants");
            assert.deepStrictEqual(
              grants.map((grant) => grant.role),
              ["commenter"],
            );
            const seeded = yield* store.db.all<{ name: string; epoch: number }>(
              "SELECT name, epoch FROM global_epochs",
            );
            assert.deepStrictEqual(
              seeded.map((r) => [r.name, Number(r.epoch)]),
              [["rbac_epoch", 0]],
            );
            const docs = yield* store.db.get<{ n: number }>(
              "SELECT COUNT(*) AS n FROM artifact_docs",
            );
            assert.strictEqual(Number(docs?.n), 0);
            return imported;
          }),
        );
        assert.isTrue(receipt.ok);
        assert.strictEqual(receipt.targetSchemaVersion, 7);
        assert.isTrue(receipt.tables.every((table) => table.expectedDigest === null));
      }),
    ),
  );

  it.effect("a v5 import into a seeded target still counts as an empty target", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const v6 = yield* onNode(dir, "source", (store) =>
          Effect.flatMap(populate(store), () => exportSnapshot(store, { frozen: true })),
        );
        const message = yield* onNode(dir, "target", (store) =>
          Effect.gen(function* () {
            yield* importSnapshot(store, asV5(v6));
            // A second import finds committed rows and stops.
            return yield* failureOf(importSnapshot(store, asV5(v6)));
          }),
        );
        assert.strictEqual(message, "Snapshot import needs an empty target.");
      }),
    ),
  );

  it.effect("refuses an unknown schema version and a v6 table inside a v5 snapshot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const v6 = yield* onNode(dir, "source", (store) =>
          Effect.flatMap(populate(store), () => exportSnapshot(store, { frozen: true })),
        );
        const older = { ...asV5(v6), schemaVersion: 4 };
        const newer = { ...v6, schemaVersion: 8 };
        const mixed: Snapshot = { ...v6, schemaVersion: 5 };
        const target = (snapshot: Snapshot) =>
          onNode(dir, "target", (store) => failureOf(importSnapshot(store, snapshot)));
        assert.include(yield* target(older), "schema version 4");
        assert.include(yield* target(newer), "schema version 8");
        assert.include(yield* target(mixed), "unexpected columns");
      }),
    ),
  );
});

describe("snapshot v6 into v7", () => {
  it.effect("imports a v6 snapshot, rebuilds the catalog columns, and matches every digest", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const latest = yield* onNode(dir, "source", (store) =>
          Effect.gen(function* () {
            const id = yield* populate(store);
            yield* store.db.run(
              "UPDATE drafts SET doc = json_set(doc, '$.repoOrg', 'acme', '$.repoName', 'site'," +
                " '$.visibility', 'workspace', '$.workspace', 'eng') WHERE draft_id = ?",
              [id],
            );
            return yield* exportSnapshot(store, { frozen: true });
          }),
        );
        const v6 = asV6(latest);
        const draftsTable = v6.tables.find((table) => table.name === "drafts");
        assert.notInclude(draftsTable?.columns ?? [], "repo_label");
        assert.include(draftsTable?.columns ?? [], "revocation_epoch");
        const receipt = yield* onNode(dir, "target", (store) =>
          Effect.gen(function* () {
            const imported = yield* importSnapshot(store, v6);
            const row = yield* store.db.get<{
              repo_label: string | null;
              visibility: string | null;
              workspace: string | null;
              version_count: number;
              hero_index_version: number;
              revocation_epoch: number;
            }>(
              "SELECT repo_label, visibility, workspace, version_count, hero_index_version," +
                " revocation_epoch FROM drafts",
            );
            assert.strictEqual(row?.repo_label, "acme/site");
            assert.strictEqual(row?.visibility, "workspace");
            assert.strictEqual(row?.workspace, "eng");
            assert.strictEqual(Number(row?.version_count), 1);
            assert.strictEqual(Number(row?.hero_index_version), 0);
            // 7 from `populate`, plus one for the visibility change: the import keeps the v6 value.
            assert.strictEqual(Number(row?.revocation_epoch), 8);
            return imported;
          }),
        );
        assert.isTrue(receipt.ok);
        assert.strictEqual(receipt.targetSchemaVersion, 7);
        assert.isTrue(receipt.tables.every((table) => table.expectedDigest !== null));
      }),
    ),
  );
});
