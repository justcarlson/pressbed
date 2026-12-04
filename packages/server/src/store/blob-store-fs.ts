/**
 * The local-disk `BlobStoreShape`. A ref is the absolute file path, so the SQLite rows and the
 * `drafts/<id>/v<N>.html` layout stay exactly as the Python server wrote them.
 */
import { Effect } from "effect";
import { join, sep } from "node:path";
import type { BlobStoreShape } from "./blob-store.ts";
import { KEY_PREFIX, isDraftObjectKey, legacyNumber } from "./blob-store.ts";
import { StorageError } from "./errors.ts";
import {
  createObjectFile,
  removeObjectFile,
  draftRoot,
  isRegularFile,
  listLegacyVersionFiles,
  mtimeMillis,
  pageObjectPath,
  pathExists,
  probeWritable,
  readLegacyVersion,
  readObjectBytes,
  readPageObject,
  readSearchFile,
  verifyRebaseObject,
  walkObjectFiles,
  writeObjectFile,
} from "./files.ts";

export { legacyNumber };

/** Local-disk blobs under `<root>/drafts`. */
export const FileSystemBlobStore = (root: string): BlobStoreShape => {
  const draftsDir = join(root, KEY_PREFIX);
  const toKey = (ref: string): string | undefined => {
    const prefix = `${draftsDir}${sep}`;
    if (!ref.startsWith(prefix)) {
      return undefined;
    }
    const key = `${KEY_PREFIX}/${ref.slice(prefix.length).split(sep).join("/")}`;
    return isDraftObjectKey(key) ? key : undefined;
  };
  const fromKey = (key: string): Effect.Effect<string, StorageError> =>
    isDraftObjectKey(key)
      ? Effect.succeed(join(root, ...key.split("/")))
      : Effect.fail(new StorageError({ message: "Blob key is not a draft object key." }));

  return {
    kind: "filesystem",
    base: draftsDir,
    ref: (draftId, version, pagePath) => pageObjectPath(draftsDir, draftId, version, pagePath),
    canonicalRef: (draftId, version) => join(draftsDir, draftId, `v${version}.html`),
    put: (ref, text) => writeObjectFile(ref, text),
    create: (ref, text) => createObjectFile(ref, text),
    read: (ref, sha) => readPageObject(draftsDir, ref, sha),
    readLegacy: (ref) => readLegacyVersion(draftsDir, ref),
    exists: pathExists,
    isObject: isRegularFile,
    listLegacy: (draftId) =>
      Effect.map(listLegacyVersionFiles(join(draftsDir, draftId)), (files) =>
        files.map((file) => ({ number: file.number, ref: file.path })),
      ),
    modifiedAt: mtimeMillis,
    searchTexts: (draftId, refs) =>
      Effect.gen(function* () {
        const folder = yield* draftRoot(draftsDir, draftId);
        if (folder === undefined) {
          return undefined;
        }
        return yield* Effect.forEach(refs, (ref) => readSearchFile(ref, folder));
      }),
    verifyCanonical: (ref, sha, isValidHtml) =>
      verifyRebaseObject(draftsDir, ref, sha, isValidHtml),
    ready: probeWritable(root),
    toKey,
    fromKey,
    list: Effect.map(walkObjectFiles(draftsDir), (files) =>
      files.flatMap((file) => {
        const key = `${KEY_PREFIX}/${file.relative}`;
        return isDraftObjectKey(key) ? [{ key, size: file.size }] : [];
      }),
    ),
    getBytes: (key) => Effect.flatMap(fromKey(key), (path) => readObjectBytes(draftsDir, path)),
    putBytes: (key, bytes) => Effect.flatMap(fromKey(key), (path) => writeObjectFile(path, bytes)),
    deleteBytes: (key) => Effect.flatMap(fromKey(key), removeObjectFile),
  };
};
