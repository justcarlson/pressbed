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
import { InvalidInput, PolicyLimit, StorageError } from "./errors.ts";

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

  // --- Content objects: `blobs/<sha256>`, `uploads/<id>/<n>` and `derivatives/...` -----------------
  /** The size of one object, or `undefined` when there is none. Reads no bytes. */
  readonly head: (
    key: string,
  ) => Effect.Effect<{ readonly size: number } | undefined, StorageError>;
  /** Bytes `start..end` (inclusive) of one object. `undefined` when there is none. */
  readonly getRange: (
    key: string,
    start: number,
    end: number,
  ) => Effect.Effect<Uint8Array | undefined, StorageError>;
  /** A stream of one object, or of the inclusive `range` of it. `undefined` when there is none. */
  readonly getStream: (
    key: string,
    range?: ByteRange,
  ) => Effect.Effect<ReadableStream<Uint8Array> | undefined, StorageError>;
  /**
   * Store a body under `blobs/<sha256>`, hashing it as it arrives. Fails with `PolicyLimit` past
   * `maxBytes` and with `InvalidInput` when the hash is not `expectedSha256`. A failure leaves nothing.
   */
  readonly putContent: (
    body: ReadableStream<Uint8Array>,
    limits: PutLimits,
  ) => Effect.Effect<StoredContent, StorageError | InvalidInput | PolicyLimit>;
  /** Store one upload part under an `uploads/<id>/<n>` key. */
  readonly putPart: (
    key: string,
    body: ReadableStream<Uint8Array>,
    maxBytes: number,
  ) => Effect.Effect<StoredContent, StorageError | PolicyLimit>;
  /** Remove one content object. Succeeds when there is none. */
  readonly deleteBlob: (key: string) => Effect.Effect<void, StorageError>;
  /**
   * Take one object out of reach before its row is deleted: `restore` puts it back, `discard`
   * removes it for good. `undefined` when there is none. The caller holds the writer lock.
   */
  readonly hold: (key: string) => Effect.Effect<HeldBlob | undefined, StorageError>;
  /** True when the content storage takes writes. It creates a missing blob folder. */
  readonly contentReady: Effect.Effect<boolean>;
}

/** An inclusive byte range. */
export interface ByteRange {
  readonly start: number;
  readonly end: number;
}

export interface PutLimits {
  readonly maxBytes: number;
  readonly expectedSha256?: string | undefined;
}

export interface StoredContent {
  readonly sha256: string;
  readonly size: number;
}

export interface HeldBlob {
  readonly restore: Effect.Effect<void, StorageError>;
  readonly discard: Effect.Effect<void, StorageError>;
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

const SHA256_RE = /^[0-9a-f]{64}$/u;
const BLOB_KEY_RE = /^blobs\/[0-9a-f]{64}$/u;
const PART_KEY_RE = /^uploads\/[A-Za-z0-9_-]{8,64}\/[0-9]{1,6}$/u;
const DERIVATIVE_KEY_RE =
  /^derivatives\/[A-Za-z0-9_-]{1,64}\/v[1-9][0-9]{0,8}\/[A-Za-z0-9._-]{1,64}$/u;

export const isSha256 = (value: string): boolean => SHA256_RE.test(value);

/** The portable key of a content blob. */
export const blobKey = (sha256: string): string => `blobs/${sha256}`;

/** The portable key of one upload part. */
export const partKey = (sessionId: string, index: number): string =>
  `uploads/${sessionId}/${index}`;

/** True for `blobs/<sha256>`, `uploads/<id>/<n>` and `derivatives/<id>/v<N>/<name>`. */
export const isContentKey = (key: string): boolean =>
  BLOB_KEY_RE.test(key) || PART_KEY_RE.test(key) || DERIVATIVE_KEY_RE.test(key);

/** Draft objects and content objects: every key a store call may name. */
export const isObjectKey = (key: string): boolean => isDraftObjectKey(key) || isContentKey(key);

/** Read a stream to the end. Fails with `PolicyLimit` once it holds more than `maxBytes`. */
export const collectStream = (
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Effect.Effect<Uint8Array, StorageError | PolicyLimit> =>
  Effect.gen(function* () {
    const reader = body.getReader();
    const parts: Array<Uint8Array> = [];
    let size = 0;
    const cancel = Effect.ignore(Effect.tryPromise(() => reader.cancel()));
    for (;;) {
      const next = yield* Effect.tryPromise({
        try: () => reader.read(),
        catch: () => new StorageError({ message: "The upload stream failed." }),
      }).pipe(Effect.tapError(() => cancel));
      if (next.done) {
        break;
      }
      size += next.value.byteLength;
      if (size > maxBytes) {
        yield* cancel;
        return yield* new PolicyLimit({ message: "The upload is larger than the blob limit." });
      }
      parts.push(next.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
    return bytes;
  });

/** A lazy stream over `size` bytes, read `step` bytes at a time with `read(start, end)`. */
export const rangedStream = (
  size: number,
  range: ByteRange | undefined,
  read: (start: number, end: number) => Effect.Effect<Uint8Array | undefined, StorageError>,
  step: number,
): ReadableStream<Uint8Array> => {
  const last = Math.min(range?.end ?? size - 1, size - 1);
  let at = range?.start ?? 0;
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      if (at > last) {
        controller.close();
        return;
      }
      const to = Math.min(at + step - 1, last);
      const part = await Effect.runPromise(
        read(at, to).pipe(Effect.orElseSucceed(() => undefined)),
      );
      if (part === undefined) {
        controller.error(new StorageError({ message: "The stored object is unavailable." }));
        return;
      }
      at = to + 1;
      controller.enqueue(part);
    },
  });
};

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
      return yield* fail(ESCAPES);
    }
    return `${KEY_PREFIX}/${draftId}/${target}`;
  });

/** Key order, as SQLite `ORDER BY key` sorts plain text. */
export const byKey = (a: BlobInfo, b: BlobInfo): number =>
  a.key < b.key ? -1 : Number(a.key > b.key);

const fail = (message: string): Effect.Effect<never, StorageError> =>
  Effect.fail(new StorageError({ message }));

/** Fail with `message` unless `key` is a draft object key. */
const guardKey = (key: string, message: string): Effect.Effect<void, StorageError> =>
  isDraftObjectKey(key) ? Effect.void : fail(message);

/** Fail unless `key` is a content object key. */
export const guardContentKey = (key: string): Effect.Effect<void, StorageError> =>
  isContentKey(key) ? Effect.void : fail("Blob key is not a content object key.");

const ESCAPES = "Draft page path escapes storage root.";
const NOT_A_KEY = "Blob key is not a draft object key.";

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
  /** Bytes `start..end` (inclusive). Without it, `get` then slice. */
  readonly getRange?: (
    key: string,
    start: number,
    end: number,
  ) => Effect.Effect<Uint8Array | undefined, StorageError>;
  /** Bytes per read of a streamed download. Default 1 MiB. */
  readonly streamStep?: number;
}

const unreadable = (): StorageError =>
  new StorageError({ message: "Recorded draft object is unavailable or unreadable." });

const decodeText = (bytes: Uint8Array): Effect.Effect<string, StorageError> =>
  Effect.try({ try: () => decoder.decode(bytes), catch: unreadable });

/** Build the portable `BlobStoreShape` over a raw backend. */
export const makePortableBlobStore = (backend: RawBackend): BlobStoreShape => {
  /** The object at `ref`; a missing one fails with `missing`. */
  const getObject = (
    ref: string,
    missing: () => StorageError = unreadable,
  ): Effect.Effect<RawObject, StorageError> =>
    Effect.flatMap(backend.get(ref), (found) =>
      found === undefined ? Effect.fail(missing()) : Effect.succeed(found),
    );

  const store: BlobStoreShape = {
    kind: "portable",
    base: KEY_PREFIX,
    ref: portableKey,
    canonicalRef: (draftId, version) => `${KEY_PREFIX}/${draftId}/v${version}.html`,
    put: (ref, text) =>
      Effect.gen(function* () {
        yield* guardKey(ref, ESCAPES);
        yield* backend.put(ref, encoder.encode(text), yield* Clock.currentTimeMillis);
      }),
    create: (ref, text) =>
      Effect.gen(function* () {
        yield* guardKey(ref, ESCAPES);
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
        yield* guardKey(ref, "Recorded draft object path is invalid.");
        const found = yield* getObject(ref);
        const text = yield* decodeText(found.bytes);
        if (sha256Bytes(found.bytes) !== expectedSha256) {
          return yield* fail("Recorded draft object checksum does not match metadata.");
        }
        return text;
      }),
    readLegacy: (ref) =>
      Effect.gen(function* () {
        const invalid = "Historical draft object path is invalid.";
        const unavailable = () =>
          new StorageError({ message: "Historical draft object is unavailable." });
        yield* guardKey(ref, invalid);
        const found = yield* getObject(ref).pipe(Effect.mapError(unavailable));
        if (found.bytes.byteLength > MAX_HTML_BYTES) {
          return yield* fail(invalid);
        }
        return yield* decodeText(found.bytes).pipe(Effect.mapError(unavailable));
      }),
    exists: (ref) =>
      isDraftObjectKey(ref)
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
          const found = isDraftObjectKey(ref) ? yield* backend.get(ref) : undefined;
          return found === undefined || found.bytes.byteLength > MAX_HTML_BYTES
            ? ""
            : yield* decodeText(found.bytes);
        }).pipe(Effect.orElseSucceed(() => "")),
      ),
    verifyCanonical: (ref, expectedSha256, isValidHtml) =>
      Effect.gen(function* () {
        const unavailable = () =>
          new StorageError({ message: "Canonical draft object is unavailable or unreadable." });
        yield* guardKey(ref, "Canonical draft object path is invalid.");
        const found = yield* getObject(ref, unavailable).pipe(Effect.mapError(unavailable));
        if (found.bytes.byteLength > MAX_HTML_BYTES) {
          return yield* fail("Canonical draft object size is invalid.");
        }
        if (sha256Bytes(found.bytes) !== expectedSha256) {
          return yield* fail("Canonical draft object checksum does not match metadata.");
        }
        const doc = yield* decodeText(found.bytes).pipe(Effect.mapError(unavailable));
        if (!isValidHtml(doc)) {
          return yield* fail("Canonical draft object has an invalid HTML schema.");
        }
      }),
    ready: Effect.succeed(true),
    toKey: (ref) => (isDraftObjectKey(ref) ? ref : undefined),
    fromKey: (key) => Effect.as(guardKey(key, NOT_A_KEY), key),
    list: Effect.suspend(() => backend.list(`${KEY_PREFIX}/`)),
    getBytes: (key) =>
      isDraftObjectKey(key)
        ? Effect.map(getObject(key), (found) => found.bytes)
        : Effect.fail(unreadable()),
    putBytes: (key, bytes) =>
      Effect.gen(function* () {
        yield* guardKey(key, NOT_A_KEY);
        yield* backend.put(key, bytes, yield* Clock.currentTimeMillis);
      }),
    deleteBytes: (key) => Effect.andThen(guardKey(key, NOT_A_KEY), () => backend.delete(key)),
    head: (key) =>
      Effect.gen(function* () {
        yield* guardContentKey(key);
        const found = yield* backend.head(key);
        return found === undefined ? undefined : { size: found.size };
      }),
    getRange: (key, start, end) =>
      Effect.gen(function* () {
        yield* guardContentKey(key);
        if (backend.getRange !== undefined) {
          return yield* backend.getRange(key, start, end);
        }
        const found = yield* backend.get(key);
        return found === undefined ? undefined : found.bytes.slice(start, end + 1);
      }),
    getStream: (key, range) =>
      Effect.gen(function* () {
        const found = yield* store.head(key);
        return found === undefined
          ? undefined
          : rangedStream(
              found.size,
              range,
              (start, end) => store.getRange(key, start, end),
              backend.streamStep ?? BLOB_CHUNK_BYTES,
            );
      }),
    putContent: (body, limits) =>
      Effect.gen(function* () {
        const bytes = yield* collectStream(body, limits.maxBytes);
        const sha256 = sha256Bytes(bytes);
        if (limits.expectedSha256 !== undefined && limits.expectedSha256 !== sha256) {
          return yield* new InvalidInput({ message: "The upload does not match its SHA-256." });
        }
        const key = blobKey(sha256);
        if ((yield* backend.head(key)) === undefined) {
          yield* backend.put(key, bytes, yield* Clock.currentTimeMillis);
        }
        return { sha256, size: bytes.byteLength };
      }),
    putPart: (key, body, maxBytes) =>
      Effect.gen(function* () {
        yield* guardContentKey(key);
        const bytes = yield* collectStream(body, maxBytes);
        yield* backend.put(key, bytes, yield* Clock.currentTimeMillis);
        return { sha256: sha256Bytes(bytes), size: bytes.byteLength };
      }),
    deleteBlob: (key) => Effect.andThen(guardContentKey(key), () => backend.delete(key)),
    // A portable object is removed after its row. A crash in between leaves an unused object.
    hold: (key) =>
      Effect.gen(function* () {
        yield* guardContentKey(key);
        const found = yield* backend.head(key);
        return found === undefined
          ? undefined
          : { restore: Effect.void, discard: backend.delete(key) };
      }),
    contentReady: Effect.succeed(true),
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
          .sort(byKey),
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
      const parts = rows.map((row) => toBytes(row.data));
      const size = Number(first.size);
      const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
      if (rows.length !== Number(first.chunks) || total !== size) {
        return yield* fail("Stored draft object is incomplete.");
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.byteLength;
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
  // Read only the chunks that hold the range, then cut the first and last chunk to size.
  getRange: (key, start, end) =>
    Effect.gen(function* () {
      const first = Math.floor(start / BLOB_CHUNK_BYTES);
      const last = Math.floor(end / BLOB_CHUNK_BYTES);
      const rows = yield* db.all<ChunkRow>(
        "SELECT seq, chunks, size, sha256, created_at, data FROM blob_objects" +
          " WHERE key = ? AND seq BETWEEN ? AND ? ORDER BY seq",
        [key, first, last],
      );
      const head = rows[0];
      if (head === undefined) {
        return undefined;
      }
      const size = Number(head.size);
      const stop = Math.min(end, size - 1);
      const out = new Uint8Array(Math.max(0, stop - start + 1));
      for (const row of rows) {
        const part = toBytes(row.data);
        const base = Number(row.seq) * BLOB_CHUNK_BYTES;
        const from = Math.max(start, base);
        const to = Math.min(stop, base + part.byteLength - 1);
        if (to >= from) {
          out.set(part.subarray(from - base, to - base + 1), from - start);
        }
      }
      return out;
    }),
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
  readonly get: (
    key: string,
    options?: { readonly range: { readonly offset: number; readonly length: number } },
  ) => Promise<{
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
    getRange: (key, start, end) =>
      Effect.tryPromise({
        try: async () => {
          const found = await bucket.get(key, {
            range: { offset: start, length: end - start + 1 },
          });
          return found === null ? undefined : new Uint8Array(await found.arrayBuffer());
        },
        catch: r2Failed,
      }),
    streamStep: 8 * 1024 * 1024,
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
              return found.sort(byKey);
            }
            cursor = page.cursor;
          }
        },
        catch: r2Failed,
      }),
  });
