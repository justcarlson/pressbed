import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Predicate } from "effect";
import * as Client from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import {
  BLOB_CHUNK_BYTES,
  MemoryBlobStore,
  SqlBlobStore,
  sha256Bytes,
  type BlobStoreShape,
} from "../src/store/blob-store.ts";
import { makeDb } from "../src/store/db.ts";
import { Store } from "../src/store/store.ts";
import { auditCapture, BASE, FIXED_NOW, page } from "./support/harness.ts";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

type Flavour = "memory" | "sql";

/**
 * A Store with the Durable Object settings: the schema version lives in `schema_meta` and the pages
 * live in a portable `BlobStore`. Node SQLite stands in for the DO database, so the same paths run.
 */
const portableLayer = (flavour: Flavour) =>
  Store.layerWith({
    root: "portable",
    versions: "table",
    blobs: (db): BlobStoreShape => (flavour === "sql" ? SqlBlobStore(db) : MemoryBlobStore()),
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        auditCapture().layer,
        SqliteClient.layer({ filename: ":memory:" }).pipe(Layer.orDie),
      ),
    ),
  );

const withPortable = <A, E>(
  flavour: Flavour,
  body: (store: Store["Service"]) => Effect.Effect<A, E, Client.SqlClient>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_NOW);
      return yield* Effect.gen(function* () {
        const store = yield* Store;
        return yield* body(store);
      }).pipe(Effect.provide(portableLayer(flavour)));
    }),
  );

const publish = (store: Store["Service"], title: string, body: string, extra = {}) =>
  store.upsert({ html: page(title, body), filename: `${title}.html`, baseUrl: BASE, ...extra });

for (const flavour of ["memory", "sql"] as const) {
  describe(`portable store (${flavour} blobs)`, () => {
    it.effect("create never replaces an object and accepts an identical one", () =>
      withPortable(flavour, (store) =>
        Effect.gen(function* () {
          const key = "drafts/d1/v2.html";
          assert.isTrue(yield* store.blobs.create(key, "<p>first</p>"));
          assert.isTrue(yield* store.blobs.create(key, "<p>first</p>"));
          assert.isFalse(yield* store.blobs.create(key, "<p>other</p>"));
          const keys = (yield* store.blobs.list).map((blob) => blob.key);
          assert.deepStrictEqual(keys, [key]);
        }),
      ),
    );

    it.effect("publishes versions under logical keys and reads them back", () =>
      withPortable(flavour, (store) =>
        Effect.gen(function* () {
          const first = yield* publish(store, "Plan", "<p>one</p>");
          const id = text(first["draftId"]);
          assert.strictEqual(first["versionNumber"], 1);
          const second = yield* publish(store, "Plan", "<p>two</p>", { draftId: id });
          assert.strictEqual(second["versionNumber"], 2);
          const old = yield* store.getPage(id, 1, "");
          assert.include(old?.doc ?? "", "one");
          const latest = yield* store.getPage(id, null, "");
          assert.include(latest?.doc ?? "", "two");
          const keys = (yield* store.blobs.list).map((blob) => blob.key).sort();
          assert.deepStrictEqual(keys, [`drafts/${id}/v1.html`, `drafts/${id}/v2.html`]);
          const doc = yield* store.resolveDraft(id);
          assert.strictEqual(doc?.["currentObject"], `drafts/${id}/v2.html`);
        }),
      ),
    );

    it.effect("serves multi-page folders and finds them by search", () =>
      withPortable(flavour, (store) =>
        Effect.gen(function* () {
          const created = yield* store.upsert({
            files: [
              { path: "index.html", html: page("Site", '<a href="a.html">a</a>') },
              { path: "a.html", html: page("A", "<p>inner aardvark</p>") },
            ],
            baseUrl: BASE,
          });
          const id = text(created["draftId"]);
          const inner = yield* store.getPage(id, null, "a.html");
          assert.include(inner?.doc ?? "", "aardvark");
          const hits = yield* store.searchFts("local", "aardvark");
          assert.isTrue(hits.has(id));
        }),
      ),
    );

    it.effect("replays an idempotent request and rejects a changed one", () =>
      withPortable(flavour, (store) =>
        Effect.gen(function* () {
          const first = yield* publish(store, "Idem", "<p>a</p>", { requestKey: "k1" });
          const replay = yield* publish(store, "Idem", "<p>a</p>", { requestKey: "k1" });
          assert.strictEqual(replay["draftId"], first["draftId"]);
          const clash = yield* Effect.flip(
            publish(store, "Idem", "<p>b</p>", { requestKey: "k1" }),
          );
          assert.isTrue(Predicate.isTagged(clash, "IdempotencyConflict"));
        }),
      ),
    );

    it.effect("serialises concurrent writes to one draft", () =>
      withPortable(flavour, (store) =>
        Effect.gen(function* () {
          const first = yield* publish(store, "Race", "<p>0</p>");
          const id = text(first["draftId"]);
          const results = yield* Effect.all(
            [1, 2, 3, 4].map((n) => publish(store, "Race", `<p>${n}</p>`, { draftId: id })),
            { concurrency: "unbounded" },
          );
          const numbers = results.map((row) => Number(row["versionNumber"])).sort();
          assert.deepStrictEqual(numbers, [2, 3, 4, 5]);
          const keys = yield* store.blobs.list;
          assert.strictEqual(keys.length, 5);
        }),
      ),
    );

    it.effect("passes the readiness check and records the schema in schema_meta", () =>
      withPortable(flavour, (store) =>
        Effect.gen(function* () {
          yield* publish(store, "Ready", "<p>x</p>");
          yield* store.checkReady;
          const sql = yield* Client.SqlClient;
          const db = makeDb(sql);
          const row = yield* db.get<{ readonly value: string }>(
            "SELECT value FROM schema_meta WHERE key = 'user_version'",
          );
          assert.strictEqual(row?.value, "5");
        }),
      ),
    );
  });
}

describe("SqlBlobStore", () => {
  it.effect("fails readiness when a recorded page object is missing", () =>
    withPortable("sql", (store) =>
      Effect.gen(function* () {
        const created = yield* publish(store, "Gone", "<p>x</p>");
        const key = `drafts/${text(created["draftId"])}/v1.html`;
        const sql = yield* Client.SqlClient;
        yield* sql.unsafe("DELETE FROM blob_objects WHERE key = ?", [key]);
        const error = yield* Effect.flip(store.checkReady);
        assert.isTrue(Predicate.isTagged(error, "StorageError"));
      }),
    ),
  );

  it.effect("chunks large objects and verifies size and SHA-256 on read", () =>
    withPortable("sql", (store) =>
      Effect.gen(function* () {
        const bytes = new Uint8Array(BLOB_CHUNK_BYTES * 2 + 123).map((_, index) => index % 251);
        const key = "drafts/abc123/v1.html";
        yield* store.blobs.putBytes(key, bytes);
        const back = yield* store.blobs.getBytes(key);
        assert.strictEqual(sha256Bytes(back), sha256Bytes(bytes));
        const sql = yield* Client.SqlClient;
        const chunks = yield* sql.unsafe<{ readonly n: number }>(
          "SELECT COUNT(*) AS n FROM blob_objects WHERE key = ?",
          [key],
        );
        assert.strictEqual(chunks[0]?.n, 3);
      }),
    ),
  );

  it.effect("rejects keys outside the draft object layout", () =>
    withPortable("sql", (store) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(store.blobs.putBytes("../escape", new Uint8Array(1)));
        assert.isTrue(Predicate.isTagged(error, "StorageError"));
      }),
    ),
  );
});
