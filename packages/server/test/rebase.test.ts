/**
 * A restic restore-check copies the whole data folder to a new path. The Effect `Store` must point
 * every draft at the new folder when it opens, and still read every page.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import { cpSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { Store } from "../src/store/store.ts";
import { BASE, page, python, storeLayer, tempDir } from "./support/harness.ts";

const currentObjects = (file: string): ReadonlyArray<string> => {
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = db
    .prepare("SELECT json_extract(doc, '$.currentObject') AS path FROM drafts ORDER BY draft_id")
    .all()
    .map((row) => String(row["path"]));
  db.close();
  return rows;
};

describe("startup path rebasing", () => {
  it.live("moves every currentObject to the new folder and keeps all pages readable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const original = join(dir, "original");
        const restored = join(dir, "restored", "nested");
        const seed = python("seed", original);
        const alphaId = String(seed.draftId);
        const docsId = String(seed.docsId);
        const otherId = String(seed.otherId);

        // The TS Store adds a draft too, so the copy mixes Python and TS rows.
        const tsId = yield* Effect.gen(function* () {
          const store = yield* Store;
          const created = yield* store.upsert({
            html: page("Restore me", "<p>restore marker</p>"),
            filename: "restore.html",
            baseUrl: BASE,
          });
          return String(created["draftId"]);
        }).pipe(Effect.provide(storeLayer(original)));

        cpSync(original, restored, { recursive: true });
        // A copy never carries the live WAL of the source.
        rmSync(join(restored, "pressbed.db-wal"), { force: true });
        rmSync(join(restored, "pressbed.db-shm"), { force: true });

        const before = currentObjects(join(restored, "pressbed.db"));
        assert.isTrue(before.length >= 4);
        assert.isTrue(before.every((path) => path.startsWith(join(original, "drafts"))));

        yield* Effect.gen(function* () {
          const store = yield* Store;
          const listed = yield* store.listDrafts("local", BASE, true);
          assert.sameMembers(
            listed.map((draft) => String(draft["draftId"])),
            [alphaId, docsId, tsId],
          );
          const alpha = yield* store.getPage(alphaId, null, "");
          assert.include(alpha?.doc ?? "", "zebra");
          const guide = yield* store.getPage(docsId, null, "guide.html");
          assert.include(guide?.doc ?? "", "walrus");
          const restore = yield* store.getPage(tsId, null, "");
          assert.include(restore?.doc ?? "", "restore marker");
          const foreign = yield* store.listDrafts("acct-2", BASE, true);
          assert.deepStrictEqual(
            foreign.map((draft) => draft["draftId"]),
            [otherId],
          );
          yield* store.checkReady;
        }).pipe(Effect.provide(storeLayer(restored)));

        const after = currentObjects(join(restored, "pressbed.db"));
        assert.isTrue(after.every((path) => path.startsWith(join(restored, "drafts"))));
        assert.isFalse(after.some((path) => path.startsWith(join(original, "drafts"))));

        // Python opens the moved folder and finds the same pages.
        const verified = python("verify", restored, {
          draftIds: [alphaId, docsId, tsId],
          terms: ["zebra", "walrus", "marker"],
          tokens: {},
          sessions: {},
        });
        assert.deepStrictEqual(verified.quickCheck, ["ok"]);
        assert.strictEqual(verified.userVersion, 4);
        const search = verified.search as Record<string, ReadonlyArray<string>>;
        assert.deepStrictEqual(search["zebra"], [alphaId]);
        assert.deepStrictEqual(search["walrus"], [docsId]);
        assert.deepStrictEqual(search["marker"], [tsId]);
      }),
    ),
  );

  it.live("refuses to rebase onto a missing or altered file", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* tempDir;
        const original = join(dir, "original");
        const restored = join(dir, "restored");
        const seed = python("seed", original);
        cpSync(original, restored, { recursive: true });
        rmSync(join(restored, "pressbed.db-wal"), { force: true });
        rmSync(join(restored, "pressbed.db-shm"), { force: true });
        rmSync(join(restored, "drafts", String(seed.draftId), "v2.html"));
        const failure = yield* Effect.flip(
          Effect.gen(function* () {
            const store = yield* Store;
            return store.root;
          }).pipe(Effect.provide(storeLayer(restored))),
        );
        assert.isTrue(Predicate.isTagged(failure, "StorageError"));
      }),
    ),
  );
});
