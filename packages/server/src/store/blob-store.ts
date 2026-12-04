/**
 * Draft object storage behind one interface.
 *
 * Page objects are immutable HTML files, one per draft, version and page. The Store reaches them
 * only through `BlobStoreShape`, so the same code runs on three backends:
 *
 * - `FileSystemBlobStore` (`blob-store-fs.ts`): local disk. A ref is the absolute file path, as
 *   before, and the Python-compatible `v<N>.html` layout is kept byte for byte.
 * - `SqlBlobStore` (alias `DurableObjectBlobStore`): rows of the `blob_objects` table, in chunks
 *   below the 2 MB row limit of Durable Object SQLite. It needs no R2 bucket.
 * - `R2BlobStore`: an R2 bucket binding, when the Worker has one.
 * - `MemoryBlobStore`: a map, for tests.
 *
 * A *key* is the portable name `drafts/<draftId>/v<N>.html` (index page) or
 * `drafts/<draftId>/v<N>/<page path>`. On the portable backends a *ref* is the key. On disk a ref
 * is the absolute path of the key, so `toKey` and `fromKey` convert at the edge (snapshots).
 */
import { Clock, Context, Effect } from "effect";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { MAX_HTML_BYTES } from "@pressbed/core/schemas";
import type { Db } from "./db.ts";
import { StorageError } from "./errors.ts";

/** One stored object, as a snapshot lists it. */
export interface BlobInfo {
  readonly key: string;
  readonly size: number;
}

/** A historical `v<N>.html` object. */
export interface LegacyObject {
  readonly number: number;
  readonly ref: string;
}

export interface BlobStoreShape {
  readonly kind: "filesystem" | "portable";
  /** The canonical ref prefix: the drafts folder on disk, `drafts` on portable storage. */
  readonly base: string;
  /** The ref of one page of one version. Fails when the page path escapes the version folder. */
  readonly ref: (
    draftId: string,
    version: number,
    pagePath: string,
  ) => Effect.Effect<string, StorageError>;
  /** The ref of the index page of one version. */
  readonly canonicalRef: (draftId: string, version: number) => string;
  /** Store one object. Overwrites an unused object left by a failed earlier write. */
  readonly put: (ref: string, text: string) => Effect.Effect<void, StorageError>;
  /**
   * Store one object only when none exists at `ref`, and never replace one. `true` when the object
   * at `ref` now holds exactly `text` (this call created it, or an identical one was there);
   * `false` when a different object is in the way. A writer that planned a stale version uses it
   * so it cannot overwrite the object another writer has committed.
   */
  readonly create: (ref: string, text: string) => Effect.Effect<boolean, StorageError>;
  /** Read a recorded object. It must match its checksum. */
  readonly read: (ref: string, expectedSha256: string) => Effect.Effect<string, StorageError>;
  /** Read a historical `v<N>.html` that has no version record. */
  readonly readLegacy: (ref: string) => Effect.Effect<string, StorageError>;
  /** True when an object (or a file, on disk) exists at `ref`. */
  readonly exists: (ref: string) => Effect.Effect<boolean>;
  /** True when `ref` is a regular object (readiness probe). */
  readonly isObject: (ref: string) => Effect.Effect<boolean>;
  /** The `v<N>.html` objects of one draft, in name order. */
  readonly listLegacy: (draftId: string) => Effect.Effect<ReadonlyArray<LegacyObject>>;
  /** Modification time in milliseconds, or `undefined`. */
  readonly modifiedAt: (ref: string) => Effect.Effect<number | undefined>;
  /**
   * The text of each ref for the search index. A problem gives an empty text; `undefined` means
   * the draft has no storage at all.
   */
  readonly searchTexts: (
    draftId: string,
    refs: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string> | undefined>;
  /** Check the object a rebased ref will point at: size, checksum and HTML schema. */
  readonly verifyCanonical: (
    ref: string,
    expectedSha256: unknown,
    isValidHtml: (doc: string) => boolean,
  ) => Effect.Effect<void, StorageError>;
  /** True when the storage takes writes. */
  readonly ready: Effect.Effect<boolean>;
  /** The portable key of a ref, or `undefined` when the ref is not inside this store. */
  readonly toKey: (ref: string) => string | undefined;
  /** The ref of a portable key. Fails for a key that is not a draft object key. */
  readonly fromKey: (key: string) => Effect.Effect<string, StorageError>;
  /** Every stored object, in key order. */
  readonly list: Effect.Effect<ReadonlyArray<BlobInfo>, StorageError>;
  /** Raw bytes of one object by key (snapshots). */
  readonly getBytes: (key: string) => Effect.Effect<Uint8Array, StorageError>;
  /** Write raw bytes by key (snapshot import). */
  readonly putBytes: (key: string, bytes: Uint8Array) => Effect.Effect<void, StorageError>;
  /** Remove one object by key (a failed snapshot import). Succeeds when there is none. */
  readonly deleteBytes: (key: string) => Effect.Effect<void, StorageError>;
}

export class BlobStore extends Context.Service<BlobStore, BlobStoreShape>()(
  "@pressbed/server/BlobStore",
) {}

// --- Keys ---------------------------------------------------------------------------------------

export const KEY_PREFIX = "drafts";
const LEGACY_VERSION_RE = /^v([1-9][0-9]{0,8})\.html$/u;
const PORTABLE_KEY_RE = /^drafts\/[^/]+\/v[1-9][0-9]{0,8}(?:\.html|\/.+)$/u;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

export const sha256Bytes = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

/** True for a key a draft object can have. Rejects traversal and empty segments. */
export const isDraftObjectKey = (key: string): boolean =>
  PORTABLE_KEY_RE.test(key) &&
  key.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
  !key.includes("\\") &&
  !key.includes("\0");

/** The portable key of one page. Fails when the page path escapes its version folder. */
export const portableKey = (
  draftId: string,
  version: number,
  pagePath: string,
): Effect.Effect<string, StorageError> =>
  Effect.gen(function* () {
    if (pagePath === "index.html") {
      return `${KEY_PREFIX}/${draftId}/v${version}.html`;
    }
    const base = `v${version}`;
    const target = posix.normalize(posix.join(base, pagePath));
    if (!target.startsWith(`${base}/`) || target === `${base}/` || pagePath.includes("\0")) {
      return yield* new StorageError({ message: "Draft page path escapes storage root." });
    }
    return `${KEY_PREFIX}/${draftId}/${target}`;
  });

export const legacyNumber = (name: string): number | undefined => {
  const match = LEGACY_VERSION_RE.exec(name);
  return match === null ? undefined : Number(match[1]);
};

// --- Portable backends --------------------------------------------------------------------------

export interface RawObject {
  readonly bytes: Uint8Array;
  readonly createdAt: number;
}

/** The minimum a portable backend provides. */
export interface RawBackend {
  readonly get: (key: string) => Effect.Effect<RawObject | undefined, StorageError>;
  readonly head: (
    key: string,
  ) => Effect.Effect<
    { readonly size: number; readonly createdAt: number } | undefined,
    StorageError
  >;
  readonly put: (
    key: string,
    bytes: Uint8Array,
    createdAt: number,
  ) => Effect.Effect<void, StorageError>;
  /** Remove one object. Succeeds when there is none. */
  readonly delete: (key: string) => Effect.Effect<void, StorageError>;
  /** Store `bytes` only when `key` is free; `true` when created. Without it, `head` then `put`. */
  readonly create?: (
    key: string,
    bytes: Uint8Array,
    createdAt: number,
  ) => Effect.Effect<boolean, StorageError>;
  /** Keys that start with `prefix`, in key order. */
  readonly list: (prefix: string) => Effect.Effect<ReadonlyArray<BlobInfo>, StorageError>;
}

const unreadable = (): StorageError =>
  new StorageError({ message: "Recorded draft object is unavailable or unreadable." });

const decodeText = (bytes: Uint8Array): Effect.Effect<string, StorageError> =>
  Effect.try({ try: () => decoder.decode(bytes), catch: unreadable });

/** Build the portable `BlobStoreShape` over a raw backend. */
export const makePortableBlobStore = (backend: RawBackend): BlobStoreShape => {
  const getObject = (ref: string): Effect.Effect<RawObject, StorageError> =>
    Effect.flatMap(backend.get(ref), (found) =>
      found === undefined ? Effect.fail(unreadable()) : Effect.succeed(found),
    );
  const safeRef = (ref: string): boolean => isDraftObjectKey(ref);

  const store: BlobStoreShape = {
    kind: "portable",
    base: KEY_PREFIX,
    ref: portableKey,
    canonicalRef: (draftId, version) => `${KEY_PREFIX}/${draftId}/v${version}.html`,
    put: (ref, text) =>
      Effect.gen(function* () {
        if (!safeRef(ref)) {
          return yield* new StorageError({ message: "Draft page path escapes storage root." });
        }
        yield* backend.put(ref, encoder.encode(text), yield* Clock.currentTimeMillis);
      }),
    create: (ref, text) =>
      Effect.gen(function* () {
        if (!safeRef(ref)) {
          return yield* new StorageError({ message: "Draft page path escapes storage root." });
        }
        const bytes = encoder.encode(text);
        const now = yield* Clock.currentTimeMillis;
        // Without an atomic create, head-then-put: one writer owns a Durable Object or a memory store.
        const created =
          backend.create !== undefined
            ? yield* backend.create(ref, bytes, now)
            : (yield* backend.head(ref)) === undefined &&
              (yield* Effect.as(backend.put(ref, bytes, now), true));
        if (created) {
          return true;
        }
        const existing = yield* backend.get(ref);
        return existing !== undefined && sha256Bytes(existing.bytes) === sha256Bytes(bytes);
      }),
    read: (ref, expectedSha256) =>
      Effect.gen(function* () {
        if (!safeRef(ref)) {
          return yield* new StorageError({ message: "Recorded draft object path is invalid." });
        }
        const found = yield* getObject(ref);
        const text = yield* decodeText(found.bytes);
        if (sha256Bytes(found.bytes) !== expectedSha256) {
          return yield* new StorageError({
            message: "Recorded draft object checksum does not match metadata.",
          });
        }
        return text;
      }),
    readLegacy: (ref) =>
      Effect.gen(function* () {
        if (!safeRef(ref)) {
          return yield* new StorageError({ message: "Historical draft object path is invalid." });
        }
        const found = yield* getObject(ref).pipe(
          Effect.mapError(
            () => new StorageError({ message: "Historical draft object is unavailable." }),
          ),
        );
        if (found.bytes.byteLength > MAX_HTML_BYTES) {
          return yield* new StorageError({ message: "Historical draft object path is invalid." });
        }
        return yield* decodeText(found.bytes).pipe(
          Effect.mapError(
            () => new StorageError({ message: "Historical draft object is unavailable." }),
          ),
        );
      }),
    exists: (ref) =>
      safeRef(ref)
        ? backend.head(ref).pipe(
            Effect.map((found) => found !== undefined),
            Effect.orElseSucceed(() => false),
          )
        : Effect.succeed(false),
    isObject: (ref) => store.exists(ref),
    listLegacy: (draftId) =>
      Effect.gen(function* () {
        const prefix = `${KEY_PREFIX}/${draftId}/`;
        const found = yield* backend.list(`${prefix}v`);
        return found.flatMap((item) => {
          const name = item.key.slice(prefix.length);
          const number = legacyNumber(name);
          return number === undefined ? [] : [{ number, ref: item.key }];
        });
      }).pipe(Effect.orElseSucceed(() => [])),
    modifiedAt: (ref) =>
      backend.head(ref).pipe(
        Effect.map((found) => found?.createdAt),
        Effect.orElseSucceed(() => undefined),
      ),
    searchTexts: (_draftId, refs) =>
      Effect.forEach(refs, (ref) =>
        Effect.gen(function* () {
          if (!safeRef(ref)) {
            return "";
          }
          const found = yield* backend.get(ref);
          if (found === undefined || found.bytes.byteLength > MAX_HTML_BYTES) {
            return "";
          }
          return yield* decodeText(found.bytes);
        }).pipe(Effect.orElseSucceed(() => "")),
      ),
    verifyCanonical: (ref, expectedSha256, isValidHtml) =>
      Effect.gen(function* () {
        if (!safeRef(ref)) {
          return yield* new StorageError({ message: "Canonical draft object path is invalid." });
        }
        const found = yield* backend.get(ref).pipe(
          Effect.mapError(
            () =>
              new StorageError({
                message: "Canonical draft object is unavailable or unreadable.",
              }),
          ),
        );
        if (found === undefined) {
          return yield* new StorageError({
            message: "Canonical draft object is unavailable or unreadable.",
          });
        }
        if (found.bytes.byteLength > MAX_HTML_BYTES) {
          return yield* new StorageError({ message: "Canonical draft object size is invalid." });
        }
        if (sha256Bytes(found.bytes) !== expectedSha256) {
          return yield* new StorageError({
            message: "Canonical draft object checksum does not match metadata.",
          });
        }
        const doc = yield* decodeText(found.bytes).pipe(
          Effect.mapError(
            () =>
              new StorageError({ message: "Canonical draft object is unavailable or unreadable." }),
          ),
        );
        if (!isValidHtml(doc)) {
          return yield* new StorageError({
            message: "Canonical draft object has an invalid HTML schema.",
          });
        }
      }),
    ready: Effect.succeed(true),
    toKey: (ref) => (isDraftObjectKey(ref) ? ref : undefined),
    fromKey: (key) =>
      isDraftObjectKey(key)
        ? Effect.succeed(key)
        : Effect.fail(new StorageError({ message: "Blob key is not a draft object key." })),
    list: Effect.suspend(() => backend.list(`${KEY_PREFIX}/`)),
    getBytes: (key) =>
      Effect.flatMap(isDraftObjectKey(key) ? getObject(key) : Effect.fail(unreadable()), (found) =>
        Effect.succeed(found.bytes),
      ),
    putBytes: (key, bytes) =>
      Effect.gen(function* () {
        if (!isDraftObjectKey(key)) {
          return yield* new StorageError({ message: "Blob key is not a draft object key." });
        }
        yield* backend.put(key, bytes, yield* Clock.currentTimeMillis);
      }),
    deleteBytes: (key) =>
      isDraftObjectKey(key)
        ? backend.delete(key)
        : Effect.fail(new StorageError({ message: "Blob key is not a draft object key." })),
  };
  return store;
};

// --- Memory -------------------------------------------------------------------------------------

/** A map-backed store, for tests. */
export const MemoryBlobStore = (): BlobStoreShape => {
  const objects = new Map<string, RawObject>();
  return makePortableBlobStore({
    get: (key) => Effect.succeed(objects.get(key)),
    head: (key) => {
      const found = objects.get(key);
      return Effect.succeed(
        found === undefined
          ? undefined
          : { size: found.bytes.byteLength, createdAt: found.createdAt },
      );
    },
    put: (key, bytes, createdAt) =>
      Effect.sync(() => {
        objects.set(key, { bytes: bytes.slice(), createdAt });
      }),
    delete: (key) =>
      Effect.sync(() => {
        objects.delete(key);
      }),
    list: (prefix) =>
      Effect.sync(() =>
        [...objects.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, size: value.bytes.byteLength }))
          .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
      ),
  });
};

// --- SQL (Durable Object SQLite or any SQLite) ---------------------------------------------------

/** Row chunk size. Durable Object SQLite refuses a value of about 2 MB, so stay at 1 MiB. */
export const BLOB_CHUNK_BYTES = 1024 * 1024;

/**
 * The `blob_objects` table: one row per chunk. Every row of an object repeats the object's chunk
 * count, size and checksum, so a read needs no second table and a torn object is detectable.
 */
export const BLOB_SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  "CREATE TABLE IF NOT EXISTS blob_objects (" +
    " key TEXT NOT NULL, seq INTEGER NOT NULL, chunks INTEGER NOT NULL, size INTEGER NOT NULL," +
    " sha256 TEXT NOT NULL, created_at INTEGER NOT NULL, data BLOB NOT NULL," +
    " PRIMARY KEY (key, seq)) WITHOUT ROWID",
];

interface ChunkRow {
  readonly seq: number | bigint;
  readonly chunks: number | bigint;
  readonly size: number | bigint;
  readonly sha256: string;
  readonly created_at: number | bigint;
  readonly data: unknown;
}

const toBytes = (value: unknown): Uint8Array =>
  ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value as ArrayBuffer);

/** Create the `blob_objects` table when it is missing. */
export const ensureBlobSchema = (db: Db): Effect.Effect<void, StorageError> =>
  Effect.forEach(BLOB_SCHEMA_STATEMENTS, (statement) => db.run(statement), { discard: true });

/** The raw SQL backend over `blob_objects`. */
export const sqlRawBackend = (db: Db): RawBackend => ({
  get: (key) =>
    Effect.gen(function* () {
      const rows = yield* db.all<ChunkRow>(
        "SELECT seq, chunks, size, sha256, created_at, data FROM blob_objects" +
          " WHERE key = ? ORDER BY seq",
        [key],
      );
      const first = rows[0];
      if (first === undefined) {
        return undefined;
      }
      const chunks = Number(first.chunks);
      const size = Number(first.size);
      if (rows.length !== chunks) {
        return yield* new StorageError({ message: "Stored draft object is incomplete." });
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const row of rows) {
        const part = toBytes(row.data);
        if (offset + part.byteLength > size) {
          return yield* new StorageError({ message: "Stored draft object is incomplete." });
        }
        bytes.set(part, offset);
        offset += part.byteLength;
      }
      if (offset !== size) {
        return yield* new StorageError({ message: "Stored draft object is incomplete." });
      }
      return { bytes, createdAt: Number(first.created_at) };
    }),
  head: (key) =>
    Effect.map(
      db.get<{ readonly size: number | bigint; readonly created_at: number | bigint }>(
        "SELECT size, created_at FROM blob_objects WHERE key = ? AND seq = 0",
        [key],
      ),
      (row) =>
        row === undefined
          ? undefined
          : { size: Number(row.size), createdAt: Number(row.created_at) },
    ),
  put: (key, bytes, createdAt) =>
    db
      .tx(
        Effect.gen(function* () {
          yield* db.run("DELETE FROM blob_objects WHERE key = ?", [key]);
          const sha = sha256Bytes(bytes);
          const chunks = Math.max(1, Math.ceil(bytes.byteLength / BLOB_CHUNK_BYTES));
          for (let seq = 0; seq < chunks; seq += 1) {
            const part = bytes.slice(seq * BLOB_CHUNK_BYTES, (seq + 1) * BLOB_CHUNK_BYTES);
            yield* db.run(
              "INSERT INTO blob_objects (key, seq, chunks, size, sha256, created_at, data)" +
                " VALUES (?, ?, ?, ?, ?, ?, ?)",
              [key, seq, chunks, bytes.byteLength, sha, createdAt, part],
            );
          }
        }),
      )
      .pipe(Effect.asVoid),
  delete: (key) => Effect.asVoid(db.run("DELETE FROM blob_objects WHERE key = ?", [key])),
  list: (prefix) =>
    Effect.map(
      db.all<{ readonly key: string; readonly size: number | bigint }>(
        "SELECT key, size FROM blob_objects WHERE seq = 0 AND key >= ? AND key < ? ORDER BY key",
        [
          prefix,
          `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`,
        ],
      ),
      (rows) => rows.map((row) => ({ key: row.key, size: Number(row.size) })),
    ),
});

/** Blobs in `blob_objects` of the Store's own SQLite database. Needs no R2 bucket. */
export const SqlBlobStore = (db: Db): BlobStoreShape => makePortableBlobStore(sqlRawBackend(db));

export const DurableObjectBlobStore = SqlBlobStore;

// --- R2 -----------------------------------------------------------------------------------------

/** The part of an R2 bucket binding the store uses. */
export interface R2BucketLike {
  readonly put: (
    key: string,
    value: ArrayBuffer | Uint8Array | string,
    options?: { readonly onlyIf: { readonly etagDoesNotMatch: string } },
  ) => Promise<unknown>;
  readonly get: (key: string) => Promise<{
    readonly arrayBuffer: () => Promise<ArrayBuffer>;
    readonly uploaded: Date;
  } | null>;
  readonly head: (
    key: string,
  ) => Promise<{ readonly size: number; readonly uploaded: Date } | null>;
  readonly delete: (key: string) => Promise<unknown>;
  readonly list: (options: {
    readonly prefix: string;
    readonly cursor?: string | undefined;
  }) => Promise<{
    readonly objects: ReadonlyArray<{ readonly key: string; readonly size: number }>;
    readonly truncated: boolean;
    readonly cursor?: string | undefined;
  }>;
}

const r2Failed = (): StorageError =>
  new StorageError({ message: "Object storage is unavailable or unreadable." });

/** Blobs in an R2 bucket. Keys are the portable keys. */
export const R2BlobStore = (bucket: R2BucketLike): BlobStoreShape =>
  makePortableBlobStore({
    get: (key) =>
      Effect.tryPromise({
        try: async () => {
          const found = await bucket.get(key);
          return found === null
            ? undefined
            : {
                bytes: new Uint8Array(await found.arrayBuffer()),
                createdAt: found.uploaded.getTime(),
              };
        },
        catch: r2Failed,
      }),
    head: (key) =>
      Effect.tryPromise({
        try: async () => {
          const found = await bucket.head(key);
          return found === null
            ? undefined
            : { size: found.size, createdAt: found.uploaded.getTime() };
        },
        catch: r2Failed,
      }),
    put: (key, bytes) =>
      Effect.tryPromise({ try: () => bucket.put(key, bytes), catch: r2Failed }).pipe(Effect.asVoid),
    delete: (key) =>
      Effect.tryPromise({ try: () => bucket.delete(key), catch: r2Failed }).pipe(Effect.asVoid),
    // R2 answers `null` when the `onlyIf` condition fails: the object is already there.
    create: (key, bytes) =>
      Effect.tryPromise({
        try: async () =>
          (await bucket.put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" } })) !== null,
        catch: r2Failed,
      }),
    list: (prefix) =>
      Effect.tryPromise({
        try: async () => {
          const found: Array<BlobInfo> = [];
          let cursor: string | undefined;
          for (;;) {
            const page = await bucket.list({ prefix, cursor });
            found.push(...page.objects.map((item) => ({ key: item.key, size: item.size })));
            if (!page.truncated) {
              return found.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
            }
            cursor = page.cursor;
          }
        },
        catch: r2Failed,
      }),
  });
