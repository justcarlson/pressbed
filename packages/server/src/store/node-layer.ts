/**
 * The Node flavour of `Store.layer`: a data folder on local disk and Node SQLite.
 *
 * This file is the only Store module that touches `node:fs`-backed code at open time. The Worker
 * bundle replaces it with a stub, so workerd never loads it.
 */
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Effect, FileSystem, Layer } from "effect";
import type { Path } from "effect";
import { join, resolve } from "node:path";
import type { Audit } from "@pressbed/core/audit";
import { resolveDbPath } from "@pressbed/core/brand";
import { FileSystemBlobStore } from "./blob-store-fs.ts";
import { StorageError } from "./errors.ts";
import { chmodPrivateFile, ensurePrivateDir } from "./files.ts";
import { Store, unavailable } from "./store.ts";

/** Open `dataDir` as a Store. Fails with `StorageError` when the folder or database is unusable. */
export const nodeStoreLayer = (
  dataDir: string,
  blobDir?: string,
): Layer.Layer<Store, StorageError, Audit | FileSystem.FileSystem | Path.Path> => {
  const root = resolve(dataDir);
  return Layer.unwrap(
    Effect.gen(function* () {
      // Check before anything is created: an empty `pressbed.db` would hide a pre-SQLite folder.
      const fs = yield* FileSystem.FileSystem;
      const filename = yield* resolveDbPath(root).pipe(Effect.mapError(unavailable));
      const hasDatabase = yield* fs.exists(filename).pipe(Effect.mapError(unavailable));
      const hasLegacy = yield* fs
        .exists(join(root, "metadata.json"))
        .pipe(Effect.mapError(unavailable));
      if (!hasDatabase && hasLegacy) {
        return yield* new StorageError({
          message: "Found a legacy metadata.json and no SQLite database. Migrate it first.",
        });
      }
      yield* ensurePrivateDir(join(root, "drafts"));
      yield* ensurePrivateDir(root);
      const sqlite = SqliteClient.layer({ filename }).pipe(
        Layer.catchTag("SqlError", () => Layer.effectContext(Effect.fail(unavailable()))),
      );
      return Store.layerWith({
        root,
        blobs: FileSystemBlobStore(root, blobDir === undefined ? undefined : resolve(blobDir)),
        versions: "pragma",
        afterOpen: chmodPrivateFile(filename),
      }).pipe(Layer.provide(sqlite));
    }),
  );
};
