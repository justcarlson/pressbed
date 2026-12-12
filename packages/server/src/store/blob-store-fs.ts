/**
 * The local-disk `BlobStoreShape`. A ref is the absolute file path, so the SQLite rows and the
 * `drafts/<id>/v<N>.html` layout stay exactly as the Python server wrote them.
 */
import { Effect } from "effect";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { access, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import type { BlobStoreShape, ByteRange, StoredContent } from "./blob-store.ts";
import {
  KEY_PREFIX,
  blobKey,
  guardContentKey,
  isDraftObjectKey,
  legacyNumber,
} from "./blob-store.ts";
import { InvalidInput, PolicyLimit, StorageError } from "./errors.ts";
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

const failed = (message: string): StorageError => new StorageError({ message });

/** Run a promise; any rejection becomes a `StorageError` with `message`. */
const io = <A>(run: () => Promise<A>, message: string): Effect.Effect<A, StorageError> =>
  Effect.tryPromise({ try: run, catch: () => failed(message) });

/** Run a promise and ignore any rejection (cleanup). */
const quietly = (run: () => Promise<unknown>): Effect.Effect<void> =>
  Effect.ignore(io(run, "Cleanup failed."));

/** The stat of a path, or `undefined` when it is missing. */
const statOf = (path: string): Effect.Effect<Stats | undefined> =>
  io(() => stat(path), "Blob file is unavailable.").pipe(Effect.orElseSucceed(() => undefined));

/** A stream over a file read, one step per `pull`, so a slow client holds the disk back. */
const fileStream = (path: string, range: ByteRange | undefined): ReadableStream<Uint8Array> => {
  const source = createReadStream(path, range ?? {});
  const chunks = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const next = await chunks.next();
      if (next.done === true) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    cancel: async () => {
      source.destroy();
    },
  });
};

/** Local-disk blobs under `<root>/drafts`, and content blobs under `blobDir`. */
export const FileSystemBlobStore = (
  root: string,
  blobDir: string = join(root, "blobs"),
): BlobStoreShape => {
  const draftsDir = join(root, KEY_PREFIX);
  const tmpDir = join(blobDir, ".tmp");

  /** The path of a content key: `blobs/<sha>` is sharded as `sha256/<aa>/<sha>`. */
  const contentPath = (key: string): string => {
    const parts = key.split("/");
    const [kind, first] = parts;
    if (kind === "blobs" && first !== undefined) {
      return join(blobDir, "sha256", first.slice(0, 2), first);
    }
    return kind === "uploads" ? join(tmpDir, ...parts) : join(blobDir, ...parts);
  };
  const pathOf = (key: string): Effect.Effect<string, StorageError> =>
    Effect.as(guardContentKey(key), contentPath(key));

  const stage = (prefix: string): string => join(tmpDir, `${prefix}-${randomUUID()}`);

  /**
   * Stream `body` into a private file at `target`, counting and hashing as it goes. A failure, or a
   * body past `maxBytes`, removes the file.
   */
  const writeStream = (
    body: ReadableStream<Uint8Array>,
    target: string,
    maxBytes: number,
  ): Effect.Effect<StoredContent, StorageError | PolicyLimit> =>
    Effect.gen(function* () {
      yield* io(
        () => mkdir(dirname(target), { recursive: true, mode: 0o700 }),
        "Blob folder is unavailable.",
      );
      const reader = body.getReader();
      const hash = createHash("sha256");
      let size = 0;
      const pump = (handle: FileHandle) =>
        Effect.gen(function* () {
          for (;;) {
            const next = yield* io(() => reader.read(), "The upload stream failed.");
            if (next.done) {
              yield* io(() => handle.sync(), "Blob file is not writable.");
              return { sha256: hash.digest("hex"), size };
            }
            size += next.value.byteLength;
            if (size > maxBytes) {
              return yield* new PolicyLimit({
                message: "The upload is larger than the blob limit.",
              });
            }
            hash.update(next.value);
            yield* io(() => handle.write(next.value), "Blob file is not writable.");
          }
        });
      return yield* Effect.acquireUseRelease(
        io(() => open(target, "wx", 0o600), "Blob file is unavailable."),
        pump,
        (handle) =>
          Effect.andThen(
            quietly(() => reader.cancel()),
            quietly(() => handle.close()),
          ),
      ).pipe(Effect.tapError(() => quietly(() => rm(target, { force: true }))));
    });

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
    head: (key) =>
      Effect.gen(function* () {
        const info = yield* statOf(yield* pathOf(key));
        return info?.isFile() === true ? { size: info.size } : undefined;
      }),
    getRange: (key, start, end) =>
      Effect.gen(function* () {
        const path = yield* pathOf(key);
        const info = yield* statOf(path);
        if (info?.isFile() !== true) {
          return undefined;
        }
        const length = Math.max(0, Math.min(end, info.size - 1) - start + 1);
        return yield* Effect.acquireUseRelease(
          io(() => open(path, "r"), "Blob file is unreadable."),
          (handle) =>
            io(async () => {
              const out = Buffer.alloc(length);
              const { bytesRead } = await handle.read(out, 0, length, start);
              return new Uint8Array(out.buffer, out.byteOffset, bytesRead);
            }, "Blob file is unreadable."),
          (handle) => quietly(() => handle.close()),
        );
      }),
    getStream: (key, range) =>
      Effect.gen(function* () {
        const path = yield* pathOf(key);
        const info = yield* statOf(path);
        if (info?.isFile() !== true) {
          return undefined;
        }
        return fileStream(
          path,
          range === undefined
            ? undefined
            : { start: range.start, end: Math.min(range.end, info.size - 1) },
        );
      }),
    putContent: (body, limits) =>
      Effect.gen(function* () {
        const staged = stage("put");
        const stored = yield* writeStream(body, staged, limits.maxBytes);
        const discard = quietly(() => rm(staged, { force: true }));
        if (limits.expectedSha256 !== undefined && limits.expectedSha256 !== stored.sha256) {
          yield* discard;
          return yield* new InvalidInput({ message: "The upload does not match its SHA-256." });
        }
        const target = contentPath(blobKey(stored.sha256));
        yield* io(
          () => mkdir(dirname(target), { recursive: true, mode: 0o700 }),
          "Blob folder is unavailable.",
        ).pipe(Effect.tapError(() => discard));
        // The same hash is the same bytes: keep the stored object and drop the new one.
        const present = yield* statOf(target);
        yield* (
          present?.isFile() === true
            ? discard
            : io(() => rename(staged, target), "Blob file is not writable.")
        ).pipe(Effect.tapError(() => discard));
        return stored;
      }),
    putPart: (key, body, maxBytes) =>
      Effect.gen(function* () {
        const path = yield* pathOf(key);
        yield* quietly(() => rm(path, { force: true }));
        return yield* writeStream(body, path, maxBytes);
      }),
    deleteBlob: (key) =>
      Effect.flatMap(pathOf(key), (path) =>
        io(() => rm(path, { force: true }), "Blob file is not removable."),
      ),
    // Move the file aside inside `.tmp`, on the same disk, so a failed row delete can move it back.
    hold: (key) =>
      Effect.gen(function* () {
        const path = yield* pathOf(key);
        const info = yield* statOf(path);
        if (info?.isFile() !== true) {
          return undefined;
        }
        const aside = join(tmpDir, `gc-${key.split("/").at(-1) ?? "blob"}`);
        yield* io(
          () => mkdir(tmpDir, { recursive: true, mode: 0o700 }),
          "Blob folder is unavailable.",
        );
        yield* io(() => rename(path, aside), "Blob file is not movable.");
        return {
          restore: io(() => rename(aside, path), "Blob file is not restorable."),
          discard: io(() => rm(aside, { force: true }), "Blob file is not removable."),
        };
      }),
    contentReady: io(async () => {
      await mkdir(tmpDir, { recursive: true, mode: 0o700 });
      await access(blobDir, constants.W_OK);
    }, "Blob folder is not writable.").pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
  };
};
