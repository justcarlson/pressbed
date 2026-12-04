import { SqliteClient } from "@effect/sql-sqlite-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Predicate, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { SqlBlobStore, sha256Bytes } from "../src/store/blob-store.ts";
import { StorageError } from "../src/store/errors.ts";
import {
  SnapshotJson,
  exportSnapshot,
  importSnapshot,
  verifyParity,
  type Snapshot,
} from "../src/store/snapshot.ts";
import { Store } from "../src/store/store.ts";
import {
  auditCapture,
  BASE,
  FIXED_NOW,
  copySeed,
  page,
  storeLayer,
  tempDir,
} from "./support/harness.ts";

const text = (value: unknown): string => (typeof value === "string" ? value : "");

const portableLayer = Store.layerWith({
  root: "portable",
  versions: "table",
  blobs: (db) => SqlBlobStore(db),
}).pipe(
  Layer.provide(
    Layer.mergeAll(
      auditCapture().layer,
      SqliteClient.layer({ filename: ":memory:" }).pipe(Layer.orDie),
    ),
  ),
);

/** Run `body` on a Node store at `dir/<name>`. */
const onNode = <A, E>(
  dir: string,
  name: string,
  body: (store: Store["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const store = yield* Store;
    return yield* body(store);
  }).pipe(Effect.provide(storeLayer(join(dir, name))));

const onPortable = <A, E>(body: (store: Store["Service"]) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const store = yield* Store;
    return yield* body(store);
  }).pipe(Effect.provide(portableLayer));

const blobHashes = (snapshot: Snapshot): ReadonlyArray<readonly [string, string]> =>
  snapshot.blobs.map((blob) => [blob.key, blob.sha256] as const);

describe("snapshot move", () => {
  it.effect("round-trips Node -> portable (Durable Object flavour) -> Node with exact parity", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        // Source: the folder that the retired Python server wrote, plus one new multi-page draft.
        copySeed(join(dir, "source"));
        const first = yield* onNode(dir, "source", (store) =>
          Effect.gen(function* () {
            yield* store.upsert({
              files: [
                { path: "index.html", html: page("Site", '<a href="a.html">a</a>') },
                { path: "a.html", html: page("A", "<p>inner aardvark</p>") },
              ],
              baseUrl: BASE,
            });
            return yield* exportSnapshot(store, { frozen: true });
          }),
        );
        assert.isTrue(first.blobs.length >= 4);
        assert.strictEqual(first.manifest.tables["drafts"], 4);
        // No path of the source machine in the snapshot.
        assert.notInclude(JSON.stringify(first), dir);
        const encoded = yield* Schema.encodeEffect(SnapshotJson)(first);
        const wire = yield* Schema.decodeUnknownEffect(SnapshotJson)(encoded);
        assert.deepStrictEqual(wire.manifest, first.manifest);

        // Move 1: into a portable store (the Durable Object runtime shape).
        const second = yield* onPortable((store) =>
          Effect.gen(function* () {
            const receipt = yield* importSnapshot(store, wire);
            assert.isTrue(receipt.ok);
            assert.strictEqual(receipt.versionStore, "table");
            assert.strictEqual(receipt.targetSchemaVersion, 4);
            assert.isTrue(receipt.tables.every((table) => table.ok));
            assert.strictEqual(receipt.blobs.matched, first.blobs.length);
            assert.deepStrictEqual(receipt.blobs.mismatches, []);
            yield* store.checkReady;
            // A new write on the moved data, then a new version of a moved draft.
            const drafts = yield* store.allLiveDrafts;
            const moved = text(drafts[0]?.["draftId"]);
            const added = yield* store.upsert({
              html: page("After", "<p>written after the move</p>"),
              filename: "after.html",
              baseUrl: BASE,
            });
            const bumped = yield* store.upsert({
              html: page("Bumped", "<p>new version</p>"),
              filename: "bumped.html",
              draftId: moved,
              baseUrl: BASE,
            });
            assert.isTrue(Number(bumped["versionNumber"]) >= 2);
            const read = yield* store.getPage(text(added["draftId"]), null, "");
            assert.include(read?.doc ?? "", "written after the move");
            return yield* exportSnapshot(store, { frozen: true });
          }),
        );
        assert.strictEqual(second.manifest.tables["drafts"], 5);
        assert.strictEqual(second.blobs.length, first.blobs.length + 2);

        // Move 2: back to a clean Node folder.
        yield* onNode(dir, "target", (store) =>
          Effect.gen(function* () {
            const receipt = yield* importSnapshot(store, second);
            assert.isTrue(receipt.ok);
            assert.strictEqual(receipt.versionStore, "pragma");
            assert.strictEqual(receipt.targetSchemaVersion, 4);
            assert.deepStrictEqual(receipt.blobs.mismatches, []);
            for (const table of receipt.tables) {
              assert.strictEqual(table.actual, second.manifest.tables[table.table] ?? 0);
            }
            yield* store.checkReady;
            const again = yield* exportSnapshot(store, { frozen: true });
            assert.deepStrictEqual(blobHashes(again), blobHashes(second));
            assert.deepStrictEqual(again.manifest, second.manifest);
            const parity = yield* verifyParity(store, second.manifest);
            assert.isTrue(parity.ok);
          }),
        );
        const dbFile = join(dir, "target", "pressbed.db");
        const raw = new DatabaseSync(dbFile, { readOnly: true });
        const version = raw.prepare("PRAGMA user_version").get();
        raw.close();
        assert.strictEqual(Object.values(version ?? {})[0], 4);
        for (const blob of second.blobs) {
          const file = join(dir, "target", ...blob.key.split("/"));
          assert.isTrue(existsSync(file));
          assert.strictEqual(sha256Bytes(readFileSync(file)), blob.sha256);
        }
      }),
    ),
  );

  it.effect("refuses a non-empty target and a corrupt payload", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        const snapshot = yield* onNode(dir, "one", (store) =>
          Effect.gen(function* () {
            yield* store.upsert({
              html: page("One", "<p>x</p>"),
              filename: "one.html",
              baseUrl: BASE,
            });
            return yield* exportSnapshot(store, { frozen: false });
          }),
        );
        assert.isFalse(snapshot.frozen);
        const busy = yield* onNode(dir, "two", (store) =>
          Effect.gen(function* () {
            yield* store.upsert({
              html: page("Two", "<p>y</p>"),
              filename: "two.html",
              baseUrl: BASE,
            });
            return yield* Effect.flip(importSnapshot(store, snapshot));
          }),
        );
        assert.isTrue(Predicate.isTagged(busy, "ConflictError"));
        const [first, ...rest] = snapshot.blobs;
        const corrupt = {
          ...snapshot,
          blobs: first === undefined ? [] : [{ ...first, sha256: "0".repeat(64) }, ...rest],
        };
        const rejected = yield* onPortable((store) => Effect.flip(importSnapshot(store, corrupt)));
        assert.isTrue(Predicate.isTagged(rejected, "InvalidInput"));
      }),
    ),
  );
});

/** A portable target whose blob writes fail from the `failAt`-th one on, while `failAt` is set. */
const flakyTarget = (state: { failAt: number | undefined; writes: number }) =>
  Store.layerWith({
    root: "portable",
    versions: "table",
    blobs: (db) => {
      const real = SqlBlobStore(db);
      return {
        ...real,
        // Yield after the object is stored and before its rows commit.
        create: (ref, text) => Effect.tap(real.create(ref, text), () => Effect.yieldNow),
        putBytes: (key, bytes) => {
          state.writes += 1;
          // Yield, so that overlapping imports interleave here.
          return Effect.yieldNow.pipe(
            Effect.andThen(
              state.failAt !== undefined && state.writes >= state.failAt
                ? Effect.fail(new StorageError({ message: "Object storage is unavailable." }))
                : real.putBytes(key, bytes),
            ),
          );
        },
      };
    },
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        auditCapture().layer,
        SqliteClient.layer({ filename: ":memory:" }).pipe(Layer.orDie),
      ),
    ),
  );

describe("snapshot import retry", () => {
  it.effect("removes the blobs of a failed import and lets the same snapshot import again", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const snapshot = yield* onPortable((store) =>
          Effect.gen(function* () {
            yield* store.upsert({
              files: [
                { path: "index.html", html: page("Site", '<a href="a.html">a</a>') },
                { path: "a.html", html: page("A", "<p>inner</p>") },
              ],
              baseUrl: BASE,
            });
            return yield* exportSnapshot(store, { frozen: true });
          }),
        );
        assert.isAtLeast(snapshot.blobs.length, 2);

        const state = { failAt: 2 as number | undefined, writes: 0 };
        yield* Effect.gen(function* () {
          const store = yield* Store;
          // The second blob write fails: the first one is already stored.
          const failed = yield* Effect.flip(importSnapshot(store, snapshot));
          assert.isTrue(Predicate.isTagged(failed, "StorageError"));
          assert.strictEqual((yield* store.blobs.list).length, 0);
          assert.strictEqual((yield* store.allLiveDrafts).length, 0);

          // A crash leaves objects behind that no rollback could remove. They have no rows, so
          // they are the leftovers of an aborted import and do not block the retry.
          state.failAt = undefined;
          yield* store.blobs.putBytes("drafts/stray/v1.html", new TextEncoder().encode("stray"));
          const receipt = yield* importSnapshot(store, snapshot);
          assert.isTrue(receipt.ok);
          assert.deepStrictEqual(
            (yield* store.blobs.list).map((blob) => blob.key),
            snapshot.blobs.map((blob) => blob.key).sort(),
          );
          assert.isTrue((yield* verifyParity(store, snapshot.manifest)).ok);

          // With committed rows the target is not empty, and nothing is deleted.
          const again = yield* Effect.flip(importSnapshot(store, snapshot));
          assert.isTrue(Predicate.isTagged(again, "ConflictError"));
          assert.strictEqual((yield* store.blobs.list).length, snapshot.blobs.length);
        }).pipe(Effect.provide(flakyTarget(state)));
      }),
    ),
  );

  it.effect("keeps every object of a target that has a draft, even beside leftovers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const snapshot = yield* onPortable((store) =>
          Effect.gen(function* () {
            yield* store.upsert({
              html: page("Src", "<p>src</p>"),
              filename: "src.html",
              baseUrl: BASE,
            });
            return yield* exportSnapshot(store, { frozen: false });
          }),
        );
        yield* onPortable((store) =>
          Effect.gen(function* () {
            yield* store.upsert({
              html: page("Own", "<p>own</p>"),
              filename: "own.html",
              baseUrl: BASE,
            });
            const before = (yield* store.blobs.list).map((blob) => blob.key);
            const refused = yield* Effect.flip(importSnapshot(store, snapshot));
            assert.isTrue(Predicate.isTagged(refused, "ConflictError"));
            assert.deepStrictEqual(
              (yield* store.blobs.list).map((blob) => blob.key),
              before,
            );
          }),
        );
      }),
    ),
  );

  it.effect("serializes overlapping imports: the first commits, the second leaves it intact", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const snapshot = yield* onPortable((store) =>
          Effect.gen(function* () {
            yield* store.upsert({
              files: [
                { path: "index.html", html: page("Site", '<a href="a.html">a</a>') },
                { path: "a.html", html: page("A", "<p>inner</p>") },
              ],
              baseUrl: BASE,
            });
            return yield* exportSnapshot(store, { frozen: true });
          }),
        );
        const state = { failAt: undefined as number | undefined, writes: 0 };
        yield* Effect.gen(function* () {
          const store = yield* Store;
          const results = yield* Effect.all(
            [
              Effect.result(importSnapshot(store, snapshot)),
              Effect.result(importSnapshot(store, snapshot)),
            ],
            { concurrency: "unbounded" },
          );
          const done = results.filter(Result.isSuccess);
          const refused = results.filter(Result.isFailure);
          assert.strictEqual(done.length, 1);
          assert.strictEqual(refused.length, 1);
          assert.isTrue(Predicate.isTagged(refused[0]?.failure, "ConflictError"));
          assert.isTrue(done[0]?.success.ok);
          assert.isTrue((yield* verifyParity(store, snapshot.manifest)).ok);
        }).pipe(Effect.provide(flakyTarget(state)));
      }),
    ),
  );

  it.effect("holds the upload lock: an overlapping upload and import leave no missing object", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const snapshot = yield* onPortable((store) =>
          Effect.gen(function* () {
            yield* store.upsert({
              html: page("Src", "<p>src</p>"),
              filename: "src.html",
              baseUrl: BASE,
            });
            return yield* exportSnapshot(store, { frozen: true });
          }),
        );
        const state = { failAt: undefined as number | undefined, writes: 0 };
        yield* Effect.gen(function* () {
          const store = yield* Store;
          const [uploaded, imported] = yield* Effect.all(
            [
              Effect.result(
                store.upsert({
                  html: page("Own", "<p>own</p>"),
                  filename: "own.html",
                  baseUrl: BASE,
                }),
              ),
              Effect.result(importSnapshot(store, snapshot)),
            ],
            { concurrency: "unbounded" },
          );
          assert.isTrue(Result.isSuccess(uploaded));
          // The upload ran first, so the target had rows; or the import ran first and the upload
          // committed on top of it. Either way every recorded object must exist.
          if (Result.isFailure(imported)) {
            assert.isTrue(Predicate.isTagged(imported.failure, "ConflictError"));
          }
          const drafts = yield* store.allLiveDrafts;
          assert.isAtLeast(drafts.length, 1);
          for (const draft of drafts) {
            const object = String(draft["currentObject"]);
            assert.isTrue(yield* store.blobs.isObject(object), `${object} is missing`);
            assert.isTrue((yield* store.blobs.list).length >= 1);
          }
          yield* store.checkReady;
        }).pipe(Effect.provide(flakyTarget(state)));
      }),
    ),
  );
});
