/**
 * Logical snapshots: the `StatefulMove` between Node (SQLite + local disk) and the Cloudflare
 * Durable Object (SQLite + blob table).
 *
 * A snapshot holds every SQLite table as plain rows, and every page object as base64 bytes with its
 * key, size and SHA-256. It carries no file path: `drafts.doc.currentObject` is stored as the logical
 * key (`drafts/<id>/v<N>.html`). Import writes the blobs first, then the rows in one transaction,
 * rebases `currentObject` to the target's own refs, re-stamps the schema version, and returns a
 * parity receipt. The receipt compares row counts per table and the SHA-256 of every blob that it
 * reads back from the target, so a clean `ok: true` means the move lost nothing.
 *
 * Move order: freeze the source (`READ_ONLY`), export, import to an empty target, check the receipt,
 * then switch traffic.
 */
import { Clock, Effect, Exit, Option, Predicate, Result, Schema } from "effect";
import * as Base64 from "effect/encoding/Base64";
import { blobKey, byKey, isDraftObjectKey, isSha256, sha256Bytes } from "./blob-store.ts";
import { LEASE_SECONDS, REF_COUNT_SQL, toSeconds } from "./content.ts";
import { ConflictError, InvalidInput, StorageError } from "./errors.ts";
import { SCHEMA_VERSION, readUserVersion, writeUserVersion } from "./schema.ts";
import type { StoreShape } from "./store.ts";
import { docJson, parseDoc } from "./util.ts";

export const SNAPSHOT_FORMAT = "pressbed-snapshot";
export const SNAPSHOT_VERSION = 1;

type Cell = string | number | null;

interface TableSpec {
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
  /** A stable order, so two exports of one database are identical. */
  readonly order: string;
}

/** Every table that holds data, in an order that keeps foreign keys valid on import. */
export const SNAPSHOT_TABLES: ReadonlyArray<TableSpec> = [
  { name: "meta_extra", columns: ["key", "value"], order: "key" },
  { name: "accounts", columns: ["account_id", "name", "doc"], order: "account_id" },
  {
    name: "drafts",
    columns: [
      "draft_id",
      "account_id",
      "slug",
      "title",
      "latest_version",
      "created_at",
      "updated_at",
      "deleted_at",
      "disabled_at",
      "favorited_at",
      "doc",
      "archived_at",
      "kind",
      "mime_type",
      "size_bytes",
      "sha256",
      "provenance_agent",
      "provenance_source",
      "trashed_at",
      "expires_at",
      "auto_summary",
      "transcript",
      "media_meta_json",
      "pipeline_status",
      "pipeline_done",
      "pipeline_total",
    ],
    order: "rowid",
  },
  {
    name: "draft_versions",
    columns: ["draft_id", "version_number", "version_id", "created_at", "file_sha256", "doc"],
    order: "draft_id, version_number",
  },
  { name: "draft_tags", columns: ["draft_id", "tag"], order: "draft_id, tag" },
  {
    name: "draft_assets",
    columns: ["draft_id", "version", "rel_path", "sha256", "size_bytes", "mime_type"],
    order: "draft_id, version, rel_path",
  },
  {
    name: "draft_derivatives",
    columns: [
      "draft_id",
      "version",
      "kind",
      "sha256",
      "mime_type",
      "size_bytes",
      "width",
      "height",
      "created_at",
    ],
    order: "draft_id, version, kind",
  },
  {
    name: "ingest_jobs",
    columns: [
      "id",
      "draft_id",
      "version",
      "step",
      "status",
      "attempts",
      "error",
      "claimed_by",
      "claimed_at",
      "created_at",
      "updated_at",
    ],
    order: "created_at, id",
  },
  {
    name: "api_keys",
    columns: [
      "key_id",
      "account_id",
      "name",
      "key_hash",
      "created_at",
      "last_used_at",
      "revoked_at",
      "doc",
      "scope",
    ],
    order: "rowid",
  },
  {
    name: "idempotency_keys",
    columns: ["seq", "request_key", "fingerprint", "doc"],
    order: "seq",
  },
  {
    name: "principals",
    columns: [
      "issuer",
      "subject",
      "account_id",
      "email",
      "email_verified",
      "display_name",
      "groups_json",
      "instance_role",
      "workspaces_json",
      "session_epoch",
      "last_login_at",
      "created_at",
      "updated_at",
    ],
    order: "issuer, subject",
  },
  {
    name: "sessions",
    columns: [
      "session_id",
      "account_id",
      "principal_issuer",
      "principal_subject",
      "idp_session_id",
      "api_key_id",
      "csrf",
      "auth_method",
      "epoch",
      "expires_at",
      "revoked_at",
      "created_at",
    ],
    order: "rowid",
  },
  {
    name: "draft_grants",
    columns: ["draft_id", "principal_type", "principal_value", "role", "granted_by", "created_at"],
    order: "draft_id, principal_type, principal_value",
  },
  {
    name: "device_codes",
    columns: [
      "device_code_hash",
      "user_code",
      "client_name",
      "status",
      "account_id",
      "issued_key",
      "expires_at",
      "created_at",
    ],
    order: "rowid",
  },
  {
    name: "audit_events",
    columns: [
      "id",
      "ts",
      "event_type",
      "actor_account_id",
      "actor_email",
      "target_type",
      "target_id",
      "outcome",
      "detail_json",
    ],
    order: "id",
  },
  {
    name: "draft_search",
    columns: ["draft_id", "title", "slug", "description", "tags", "body"],
    order: "rowid",
  },
  {
    name: "asset_search",
    columns: ["draft_id", "auto_summary", "transcript", "provenance_agent", "filenames"],
    order: "rowid",
  },
  { name: "asset_name_trigram", columns: ["draft_id", "filenames"], order: "rowid" },
];

const CellSchema = Schema.Union([Schema.String, Schema.Number, Schema.Null]);
const TableDump = Schema.Struct({
  name: Schema.String,
  columns: Schema.Array(Schema.String),
  rows: Schema.Array(Schema.Array(CellSchema)),
});
const BlobEntry = Schema.Struct({
  key: Schema.String,
  size: Schema.Number,
  sha256: Schema.String,
});
const BlobDump = Schema.Struct({
  key: Schema.String,
  size: Schema.Number,
  sha256: Schema.String,
  /** The object bytes, base64. */
  data: Schema.String,
});
/** One content blob. Its bytes are not in the snapshot: they move one by one through the admin blob routes. */
const ContentBlob = Schema.Struct({
  sha256: Schema.String,
  sizeBytes: Schema.Number,
  mimeType: Schema.NullOr(Schema.String),
});
export type ContentBlobEntry = typeof ContentBlob.Type;
export const Snapshot = Schema.Struct({
  format: Schema.Literal(SNAPSHOT_FORMAT),
  version: Schema.Number,
  schemaVersion: Schema.Number,
  createdAt: Schema.String,
  /** True when the source was fenced read-only while it was exported. */
  frozen: Schema.Boolean,
  manifest: Schema.Struct({
    tables: Schema.Record(Schema.String, Schema.Number),
    blobs: Schema.Array(BlobEntry),
  }),
  tables: Schema.Array(TableDump),
  blobs: Schema.Array(BlobDump),
  contentBlobs: Schema.Array(ContentBlob),
});
export type Snapshot = typeof Snapshot.Type;
export type SnapshotManifest = Snapshot["manifest"];

/** Snapshot JSON text, for the admin routes and the CLI. */
export const SnapshotJson = Schema.fromJsonString(Snapshot);

export interface TableParity {
  readonly table: string;
  readonly expected: number;
  readonly actual: number;
  readonly ok: boolean;
}

export interface BlobParity {
  readonly key: string;
  readonly size: number;
  readonly sha256: string;
  readonly ok: boolean;
  readonly reason?: string;
}

/** What `importSnapshot` and `verifyParity` return. */
export interface ParityReceipt {
  readonly ok: boolean;
  readonly format: typeof SNAPSHOT_FORMAT;
  readonly schemaVersion: number;
  /** The schema version that the target database reports (`PRAGMA user_version` or `schema_meta`). */
  readonly targetSchemaVersion: number;
  readonly versionStore: "pragma" | "table";
  readonly tables: ReadonlyArray<TableParity>;
  readonly blobs: {
    readonly expected: number;
    readonly actual: number;
    readonly matched: number;
    readonly mismatches: ReadonlyArray<BlobParity>;
  };
  /** Content blobs: the rows and the stored bytes that the target must hold. */
  readonly contentBlobs: {
    readonly expected: number;
    readonly matched: number;
    readonly missing: ReadonlyArray<string>;
  };
}

const unavailable = (message: string): StorageError => new StorageError({ message });

const cellOf = (value: unknown): Cell | undefined => {
  if (value === null || value === undefined) {
    return null;
  }
  if (Predicate.isString(value) || Predicate.isNumber(value)) {
    return value;
  }
  if (Predicate.isBigInt(value)) {
    return Number(value);
  }
  return undefined;
};

const readTable = (
  store: StoreShape,
  spec: TableSpec,
): Effect.Effect<typeof TableDump.Type, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* store.db.all<Record<string, unknown>>(
      `SELECT ${spec.columns.join(", ")} FROM ${spec.name} ORDER BY ${spec.order}`,
    );
    const out = yield* Effect.forEach(rows, (row) =>
      Effect.forEach(spec.columns, (column) => {
        const cell = cellOf(row[column]);
        return cell === undefined
          ? Effect.fail(unavailable(`Table ${spec.name} has a value that a snapshot cannot hold.`))
          : Effect.succeed(cell);
      }),
    );
    return { name: spec.name, columns: spec.columns, rows: out };
  });

/** Store `currentObject` as a logical key, so a snapshot names no path of the source machine. */
const logicalDraftRows = (
  store: StoreShape,
  table: typeof TableDump.Type,
): Effect.Effect<typeof TableDump.Type, StorageError> =>
  Effect.gen(function* () {
    const docAt = table.columns.indexOf("doc");
    if (table.name !== "drafts" || docAt < 0) {
      return table;
    }
    const rows = yield* Effect.forEach(table.rows, (row) =>
      Effect.gen(function* () {
        const text = row[docAt];
        const doc = Predicate.isString(text) ? yield* parseDoc(text, "draft") : {};
        const current = doc["currentObject"];
        const key = Predicate.isString(current) ? store.blobs.toKey(current) : undefined;
        return key === undefined || key === current
          ? [...row]
          : row.map((cell, at) => (at === docAt ? docJson({ ...doc, currentObject: key }) : cell));
      }),
    );
    return { ...table, rows };
  });

export interface ExportOptions {
  /** Record whether the source is fenced read-only. */
  readonly frozen: boolean;
}

/** Export every table and every blob. Run it while the source is read-only for an exact copy. */
export const exportSnapshot = (
  store: StoreShape,
  options: ExportOptions,
): Effect.Effect<Snapshot, StorageError> =>
  Effect.gen(function* () {
    // One transaction, so the tables agree with each other.
    const raw = yield* store.db.tx(
      Effect.forEach(SNAPSHOT_TABLES, (spec) => readTable(store, spec)),
    );
    const tables = yield* Effect.forEach(raw, (table) => logicalDraftRows(store, table));
    const listed = [...(yield* store.blobs.list)].sort(byKey);
    const blobs = yield* Effect.forEach(listed, (item) =>
      Effect.map(store.blobs.getBytes(item.key), (bytes) => ({
        key: item.key,
        size: bytes.byteLength,
        sha256: sha256Bytes(bytes),
        data: Base64.encode(bytes),
      })),
    );
    const contentRows = yield* store.db.all<{
      readonly sha256: string;
      readonly size_bytes: number | bigint;
      readonly mime_type: string | null;
    }>("SELECT sha256, size_bytes, mime_type FROM content_blobs ORDER BY sha256");
    const contentBlobs = contentRows.map((row) => ({
      sha256: row.sha256,
      sizeBytes: Number(row.size_bytes),
      mimeType: row.mime_type,
    }));
    const createdAt = new Date(yield* Clock.currentTimeMillis);
    return {
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_VERSION,
      schemaVersion: yield* readUserVersion(store.db, store.versions),
      createdAt: createdAt.toISOString(),
      frozen: options.frozen,
      manifest: {
        tables: Object.fromEntries(tables.map((table) => [table.name, table.rows.length])),
        blobs: blobs.map(({ key, size, sha256 }) => ({ key, size, sha256 })),
      },
      tables,
      blobs,
      contentBlobs,
    };
  });

const countOf = (store: StoreShape, table: string): Effect.Effect<number, StorageError> =>
  Effect.map(
    store.db.get<{ readonly n: number | bigint }>(`SELECT COUNT(*) AS n FROM ${table}`),
    (row) => Number(row?.n ?? 0),
  );

/** The hashes of content blobs that the target has no stored bytes of, or bytes of another size. */
const missingContent = (
  store: StoreShape,
  contentBlobs: ReadonlyArray<ContentBlobEntry>,
): Effect.Effect<ReadonlyArray<string>, StorageError> =>
  Effect.map(
    Effect.forEach(contentBlobs, (entry) =>
      Effect.map(store.blobs.head(blobKey(entry.sha256)), (found) =>
        found?.size === entry.sizeBytes ? [] : [entry.sha256],
      ),
    ),
    (parts) => parts.flat(),
  );

/** Compare a target with a manifest: row counts per table, then every blob's size and SHA-256. */
export const verifyParity = (
  store: StoreShape,
  manifest: SnapshotManifest,
  contentBlobs: ReadonlyArray<ContentBlobEntry> = [],
): Effect.Effect<ParityReceipt, StorageError> =>
  Effect.gen(function* () {
    const tables: Array<TableParity> = yield* Effect.forEach(SNAPSHOT_TABLES, (spec) =>
      Effect.map(countOf(store, spec.name), (actual) => {
        const expected = manifest.tables[spec.name] ?? 0;
        return { table: spec.name, expected, actual, ok: expected === actual };
      }),
    );
    const present = yield* store.blobs.list;
    const mismatches: Array<BlobParity> = [];
    for (const entry of manifest.blobs) {
      const found = Option.getOrUndefined(yield* Effect.option(store.blobs.getBytes(entry.key)));
      const reason =
        found === undefined
          ? "missing"
          : found.byteLength !== entry.size
            ? "size"
            : sha256Bytes(found) !== entry.sha256
              ? "sha256"
              : undefined;
      if (reason !== undefined) {
        mismatches.push({ ...entry, ok: false, reason });
      }
    }
    const matched = manifest.blobs.length - mismatches.length;
    const wanted = new Set(manifest.blobs.map((entry) => entry.key));
    for (const item of present.filter((found) => !wanted.has(found.key))) {
      mismatches.push({ key: item.key, size: item.size, sha256: "", ok: false, reason: "extra" });
    }
    const targetSchemaVersion = yield* readUserVersion(store.db, store.versions);
    const missing = yield* missingContent(store, contentBlobs);
    return {
      ok:
        tables.every((table) => table.ok) &&
        mismatches.length === 0 &&
        missing.length === 0 &&
        targetSchemaVersion === SCHEMA_VERSION,
      format: SNAPSHOT_FORMAT,
      schemaVersion: SCHEMA_VERSION,
      targetSchemaVersion,
      versionStore: store.versions,
      tables,
      blobs: {
        expected: manifest.blobs.length,
        actual: present.length,
        matched,
        mismatches,
      },
      contentBlobs: {
        expected: contentBlobs.length,
        matched: contentBlobs.length - missing.length,
        missing,
      },
    };
  });

const invalid = (message: string): InvalidInput => new InvalidInput({ message });

/** The payload, checked against its own manifest. Returns each blob's bytes. */
const checkPayload = (
  snapshot: Snapshot,
): Effect.Effect<
  ReadonlyArray<{ readonly key: string; readonly bytes: Uint8Array }>,
  InvalidInput
> =>
  Effect.gen(function* () {
    if (snapshot.version !== SNAPSHOT_VERSION) {
      return yield* invalid(`Unsupported snapshot version ${snapshot.version}.`);
    }
    if (snapshot.schemaVersion !== SCHEMA_VERSION) {
      return yield* invalid(
        `Snapshot schema version ${snapshot.schemaVersion} does not match ${SCHEMA_VERSION}.`,
      );
    }
    const known = new Map(SNAPSHOT_TABLES.map((spec) => [spec.name, spec] as const));
    const seen = new Set<string>();
    for (const table of snapshot.tables) {
      const spec = known.get(table.name);
      if (spec === undefined || seen.has(table.name)) {
        return yield* invalid(`Snapshot table ${table.name} is not known or is repeated.`);
      }
      seen.add(table.name);
      if (table.columns.join(",") !== spec.columns.join(",")) {
        return yield* invalid(`Snapshot table ${table.name} has unexpected columns.`);
      }
      if (table.rows.some((row) => row.length !== spec.columns.length)) {
        return yield* invalid(`Snapshot table ${table.name} has a short or long row.`);
      }
      if ((snapshot.manifest.tables[table.name] ?? 0) !== table.rows.length) {
        return yield* invalid(`Snapshot table ${table.name} does not match its manifest.`);
      }
    }
    for (const [name, count] of Object.entries(snapshot.manifest.tables)) {
      if (count !== 0 && !seen.has(name)) {
        return yield* invalid(`Snapshot table ${name} is in its manifest but missing.`);
      }
    }
    const contentHashes = new Set(snapshot.contentBlobs.map((blob) => blob.sha256));
    if (
      contentHashes.size !== snapshot.contentBlobs.length ||
      snapshot.contentBlobs.some(
        (blob) =>
          !isSha256(blob.sha256) || !Number.isSafeInteger(blob.sizeBytes) || blob.sizeBytes < 0,
      )
    ) {
      return yield* invalid("Snapshot content blobs are not valid or repeat a hash.");
    }
    const blobKeys = new Set(snapshot.blobs.map((blob) => blob.key));
    if (blobKeys.size !== snapshot.blobs.length) {
      return yield* invalid("Snapshot repeats a blob key.");
    }
    const badKey = snapshot.blobs.find((blob) => !isDraftObjectKey(blob.key));
    if (badKey !== undefined) {
      return yield* invalid(`Snapshot blob key ${badKey.key} is not a draft object key.`);
    }
    const manifest = new Map(snapshot.manifest.blobs.map((entry) => [entry.key, entry] as const));
    if (
      manifest.size !== snapshot.manifest.blobs.length ||
      manifest.size !== snapshot.blobs.length
    ) {
      return yield* invalid("Snapshot blobs do not match its manifest.");
    }
    const out: Array<{ readonly key: string; readonly bytes: Uint8Array }> = [];
    for (const blob of snapshot.blobs) {
      const entry = manifest.get(blob.key);
      const decoded = Base64.decode(blob.data);
      if (
        entry === undefined ||
        entry.size !== blob.size ||
        entry.sha256 !== blob.sha256 ||
        Result.isFailure(decoded) ||
        decoded.success.byteLength !== blob.size ||
        sha256Bytes(decoded.success) !== blob.sha256
      ) {
        return yield* invalid(`Snapshot blob ${blob.key} is corrupt.`);
      }
      out.push({ key: blob.key, bytes: decoded.success });
    }
    return out;
  });

const insertRows = (
  store: StoreShape,
  table: typeof TableDump.Type,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const marks = table.columns.map(() => "?").join(", ");
    const sql = `INSERT INTO ${table.name} (${table.columns.join(", ")}) VALUES (${marks})`;
    for (const row of table.rows) {
      yield* store.db.run(sql, row);
    }
  });

/**
 * Insert the content blob rows. A blob is held once per file draft, asset and derivative that names
 * it, so the count is rebuilt from the rows just inserted. A fresh lease keeps a blob that nothing
 * names yet (a blob uploaded ahead of its draft) through the first sweep.
 */
const insertContentBlobs = (
  store: StoreShape,
  contentBlobs: ReadonlyArray<ContentBlobEntry>,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const now = toSeconds(yield* Clock.currentTimeMillis);
    for (const blob of contentBlobs) {
      yield* store.db.run(
        `INSERT INTO content_blobs (sha256, size_bytes, mime_type, ref_count, leased_until, created_at)
         VALUES (?, ?, ?, ${REF_COUNT_SQL}, ?, ?)`,
        [
          blob.sha256,
          blob.sizeBytes,
          blob.mimeType,
          blob.sha256,
          blob.sha256,
          blob.sha256,
          now + LEASE_SECONDS,
          now,
        ],
      );
    }
  });

/** True when any snapshot table holds a row: the target has committed data. */
const hasRows = (store: StoreShape): Effect.Effect<boolean, StorageError> =>
  Effect.map(
    Effect.forEach(SNAPSHOT_TABLES, (spec) => countOf(store, spec.name)),
    (counts) => counts.some((count) => count > 0),
  );

/** Remove every stored object. Only for a target whose rows say that nothing refers to them. */
const clearBlobs = (store: StoreShape): Effect.Effect<void, StorageError> =>
  Effect.flatMap(store.blobs.list, (listed) =>
    Effect.forEach(listed, (item) => store.blobs.deleteBytes(item.key), { discard: true }),
  );

/** Remove the objects of a failed import, unless rows have committed: then they belong to them. */
const clearUncommitted = (store: StoreShape): Effect.Effect<void, StorageError> =>
  Effect.flatMap(hasRows(store), (committed) => (committed ? Effect.void : clearBlobs(store)));

/**
 * Import `snapshot` into an empty target. Blobs go in first (content-addressed, no SQL transaction
 * open across blob I/O), then all rows in one transaction. Returns the parity receipt; a receipt
 * with `ok: false` means the target does not match and must not take traffic.
 *
 * "Empty" means no committed rows. Objects with no rows are the leftovers of an import that never
 * committed, so they are cleared and do not block a retry; an import that fails before its rows
 * commit removes the objects it wrote. The import holds the store's writer lock (the one `upsert` holds), so an overlapping
 * import or upload waits, then finds the committed rows, or commits on top of the import.
 */
export const importSnapshot = (
  store: StoreShape,
  snapshot: Snapshot,
): Effect.Effect<ParityReceipt, StorageError | InvalidInput | ConflictError> =>
  Effect.gen(function* () {
    const blobs = yield* checkPayload(snapshot);
    return yield* store.writeLock.withPermit(importChecked(store, snapshot, blobs));
  });

const importChecked = (
  store: StoreShape,
  snapshot: Snapshot,
  blobs: ReadonlyArray<{ readonly key: string; readonly bytes: Uint8Array }>,
): Effect.Effect<ParityReceipt, StorageError | ConflictError> =>
  Effect.gen(function* () {
    if (yield* hasRows(store)) {
      return yield* new ConflictError({
        message: "Snapshot import needs an empty target.",
        code: "target_not_empty",
      });
    }
    // Content blob bytes move first, through the admin blob routes. Import only checks that they are there.
    const absent = yield* missingContent(store, snapshot.contentBlobs);
    if (absent.length > 0) {
      return yield* new ConflictError({
        message: `Snapshot import needs ${absent.length} content blob(s) uploaded first.`,
        code: "missing_content_blobs",
      });
    }
    const order = new Map(SNAPSHOT_TABLES.map((spec, index) => [spec.name, index] as const));
    const tables = [...snapshot.tables].sort(
      (a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0),
    );
    // Until the rows commit, the objects belong to no one: on any failure or interruption, remove
    // them, so the target is still empty and the same snapshot can be imported again.
    yield* clearBlobs(store).pipe(
      Effect.andThen(
        Effect.forEach(blobs, (blob) => store.blobs.putBytes(blob.key, blob.bytes), {
          discard: true,
        }),
      ),
      Effect.andThen(
        store.db.tx(
          Effect.andThen(
            Effect.forEach(tables, (table) => insertRows(store, table)),
            insertContentBlobs(store, snapshot.contentBlobs),
          ),
        ),
      ),
      Effect.onExit((exit) =>
        Exit.isFailure(exit) ? Effect.ignore(clearUncommitted(store)) : Effect.void,
      ),
    );
    // Point `currentObject` at the target's own refs; this also checks each object's SHA-256.
    yield* store.rebasePaths;
    // A Node target gets `PRAGMA user_version = 5` again; a DO target keeps `schema_meta`.
    yield* store.db.tx(writeUserVersion(store.db, SCHEMA_VERSION, store.versions));
    return yield* verifyParity(store, snapshot.manifest, snapshot.contentBlobs);
  });
