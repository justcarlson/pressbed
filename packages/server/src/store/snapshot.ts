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
 * Snapshots of schema version 5, 6 and 7 import into a version 7 target. A v5 snapshot has no artifact
 * tables and fewer `drafts` columns: the target keeps its defaults for them. A v5 or v6 snapshot has no
 * catalog columns: the import rebuilds them. A v6 or later snapshot carries a SHA-256 digest of each
 * table, and the parity receipt compares them with the target's rows.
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
import { SCHEMA_STATEMENTS } from "./schema-statements.ts";
import type { StoreShape } from "./store.ts";
import { docJson, fingerprintText, parseDoc, sha256Text } from "./util.ts";

export const SNAPSHOT_FORMAT = "pressbed-snapshot";
export const SNAPSHOT_VERSION = 1;

/** The oldest schema version that a snapshot may carry and still import. */
const OLDEST_SCHEMA_VERSION = 5;

type Cell = string | number | null;

interface TableSpec {
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
  /** A stable order, so two exports of one database are identical. */
  readonly order: string;
  /** The schema version that added the table. A snapshot older than this holds no rows of it. */
  readonly since?: number;
  /** The columns of a version 5 snapshot, when they differ from `columns`. */
  readonly v5Columns?: ReadonlyArray<string>;
  /** The columns of a version 6 snapshot, when they differ from `columns`. */
  readonly v6Columns?: ReadonlyArray<string>;
  /** Rows that the schema seeds itself. An empty target already has them. */
  readonly seedRows?: number;
}

const DRAFT_V5_COLUMNS = [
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
] as const;

const DRAFT_V6_COLUMNS = [
  ...DRAFT_V5_COLUMNS,
  "artifact_type",
  "type_layer",
  "caps_json",
  "folder",
  "subs_json",
  "revocation_epoch",
] as const;

/** The columns of `spec` in a snapshot of `schemaVersion`, or `undefined` when it has no such table. */
const columnsFor = (spec: TableSpec, schemaVersion: number): ReadonlyArray<string> | undefined =>
  schemaVersion < (spec.since ?? OLDEST_SCHEMA_VERSION)
    ? undefined
    : schemaVersion < 6 && spec.v5Columns !== undefined
      ? spec.v5Columns
      : schemaVersion < 7 && spec.v6Columns !== undefined
        ? spec.v6Columns
        : spec.columns;

/** Every table that holds data, in an order that keeps foreign keys valid on import. */
export const SNAPSHOT_TABLES: ReadonlyArray<TableSpec> = [
  { name: "meta_extra", columns: ["key", "value"], order: "key" },
  { name: "accounts", columns: ["account_id", "name", "doc"], order: "account_id" },
  {
    name: "drafts",
    columns: [
      ...DRAFT_V6_COLUMNS,
      "version_count",
      "repo_label",
      "visibility",
      "workspace",
      "hero_url",
      "hero_kind",
      "hero_width",
      "hero_height",
      "hero_index_version",
      "hero_content_hash",
    ],
    v5Columns: DRAFT_V5_COLUMNS,
    v6Columns: DRAFT_V6_COLUMNS,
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
  {
    name: "artifact_state",
    columns: [
      "draft_id",
      "doc_seq",
      "doc_count",
      "doc_bytes",
      "dirty_at",
      "indexed_at",
      "checkpoint_at",
    ],
    order: "draft_id",
    since: 6,
  },
  {
    name: "artifact_docs",
    columns: ["draft_id", "path", "rev", "body", "size_bytes", "updated_by", "updated_at"],
    order: "draft_id, path",
    since: 6,
  },
  {
    name: "artifact_search",
    columns: ["draft_id", "path", "body"],
    order: "rowid",
    since: 6,
  },
  {
    name: "artifact_events",
    columns: ["seq", "draft_id", "kind", "path", "actor", "payload_json", "created_at"],
    order: "seq",
    since: 6,
  },
  { name: "artifact_meta", columns: ["key", "value"], order: "key", since: 6 },
  {
    name: "agent_machines",
    columns: [
      "machine_id",
      "account_id",
      "name",
      "caps_json",
      "token_expires_at",
      "last_seen_at",
      "created_at",
    ],
    order: "machine_id",
    since: 6,
  },
  { name: "global_epochs", columns: ["name", "epoch"], order: "name", since: 6, seedRows: 1 },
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
    /** SHA-256 of each table's columns and rows (version 6 and later). */
    digests: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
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
  /** The digest that the manifest holds, or `null` for a snapshot with none. */
  readonly expectedDigest: string | null;
  /** The digest of the target's rows. `null` when the manifest has no digest to compare. */
  readonly actualDigest: string | null;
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
  columns: ReadonlyArray<string> = spec.columns,
): Effect.Effect<typeof TableDump.Type, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* store.db.all<Record<string, unknown>>(
      `SELECT ${columns.join(", ")} FROM ${spec.name} ORDER BY ${spec.order}`,
    );
    const out = yield* Effect.forEach(rows, (row) =>
      Effect.forEach(columns, (column) => {
        const cell = cellOf(row[column]);
        return cell === undefined
          ? Effect.fail(unavailable(`Table ${spec.name} has a value that a snapshot cannot hold.`))
          : Effect.succeed(cell);
      }),
    );
    return { name: spec.name, columns, rows: out };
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

/** SHA-256 of one table: canonical JSON of its name, columns and rows. */
const tableDigest = (table: typeof TableDump.Type): string =>
  sha256Text(fingerprintText([table.name, table.columns, table.rows]));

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
        digests: Object.fromEntries(tables.map((table) => [table.name, tableDigest(table)])),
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

/**
 * The target's table as a snapshot of `schemaVersion` would hold it (an older snapshot has fewer
 * columns), so its digest is comparable with the source's.
 */
const targetDigest = (
  store: StoreShape,
  spec: TableSpec,
  schemaVersion: number,
): Effect.Effect<string, StorageError> =>
  Effect.map(
    Effect.flatMap(
      readTable(store, spec, columnsFor(spec, schemaVersion) ?? spec.columns),
      (table) => logicalDraftRows(store, table),
    ),
    tableDigest,
  );

/**
 * Compare a target with a manifest: row counts per table, the digest of every table that the
 * manifest has one for, then every blob's size and SHA-256.
 */
export const verifyParity = (
  store: StoreShape,
  manifest: SnapshotManifest,
  contentBlobs: ReadonlyArray<ContentBlobEntry> = [],
  schemaVersion: number = SCHEMA_VERSION,
): Effect.Effect<ParityReceipt, StorageError> =>
  Effect.gen(function* () {
    const tables: Array<TableParity> = yield* Effect.forEach(SNAPSHOT_TABLES, (spec) =>
      Effect.gen(function* () {
        const actual = yield* countOf(store, spec.name);
        const expected = manifest.tables[spec.name] ?? spec.seedRows ?? 0;
        const expectedDigest = manifest.digests?.[spec.name] ?? null;
        const actualDigest =
          expectedDigest === null ? null : yield* targetDigest(store, spec, schemaVersion);
        return {
          table: spec.name,
          expected,
          actual,
          expectedDigest,
          actualDigest,
          ok: expected === actual && expectedDigest === actualDigest,
        };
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

/** The parity receipt of `target` against everything that `snapshot` says it holds. */
export const computeParityReceipt = (
  target: StoreShape,
  snapshot: Pick<Snapshot, "manifest" | "contentBlobs"> & { readonly schemaVersion?: number },
): Effect.Effect<ParityReceipt, StorageError> =>
  verifyParity(target, snapshot.manifest, snapshot.contentBlobs, snapshot.schemaVersion);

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
    if (snapshot.schemaVersion < OLDEST_SCHEMA_VERSION || snapshot.schemaVersion > SCHEMA_VERSION) {
      return yield* invalid(
        `Snapshot schema version ${snapshot.schemaVersion} is not ${OLDEST_SCHEMA_VERSION} to ${SCHEMA_VERSION}.`,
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
      const columns = columnsFor(spec, snapshot.schemaVersion);
      if (columns === undefined) {
        return yield* invalid(
          `Snapshot table ${table.name} is not in schema version ${snapshot.schemaVersion}.`,
        );
      }
      if (table.columns.join(",") !== columns.join(",")) {
        return yield* invalid(`Snapshot table ${table.name} has unexpected columns.`);
      }
      if (table.rows.some((row) => row.length !== columns.length)) {
        return yield* invalid(`Snapshot table ${table.name} has a short or long row.`);
      }
      if ((snapshot.manifest.tables[table.name] ?? 0) !== table.rows.length) {
        return yield* invalid(`Snapshot table ${table.name} does not match its manifest.`);
      }
      const digest = snapshot.manifest.digests?.[table.name];
      if (digest !== undefined && digest !== tableDigest(table)) {
        return yield* invalid(`Snapshot table ${table.name} does not match its digest.`);
      }
    }
    for (const [name, count] of Object.entries(snapshot.manifest.tables)) {
      if (count !== 0 && !seen.has(name)) {
        return yield* invalid(`Snapshot table ${name} is in its manifest but missing.`);
      }
    }
    if (snapshot.schemaVersion >= 6) {
      // A v6 snapshot must carry a digest for every table, and none for a table that is not known.
      const digests = snapshot.manifest.digests;
      if (digests === undefined) {
        return yield* invalid("Snapshot has no table digests.");
      }
      const unknownDigest = Object.keys(digests).find((name) => !known.has(name));
      if (unknownDigest !== undefined) {
        return yield* invalid(`Snapshot digest names unknown table ${unknownDigest}.`);
      }
      for (const spec of SNAPSHOT_TABLES) {
        const columns = columnsFor(spec, snapshot.schemaVersion) ?? spec.columns;
        const dumped = snapshot.tables.find((table) => table.name === spec.name);
        const table = dumped ?? { name: spec.name, columns: [...columns], rows: [] };
        if (digests[spec.name] !== tableDigest(table)) {
          return yield* invalid(`Snapshot table ${spec.name} does not match its digest.`);
        }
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

/** Insert the snapshot's own columns, so a column that it lacks takes the schema default. */
const insertRows = (
  store: StoreShape,
  table: typeof TableDump.Type,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    // A seeded table holds the schema's own rows in a fresh target: the snapshot's rows replace them.
    if (SNAPSHOT_TABLES.some((spec) => spec.name === table.name && spec.seedRows !== undefined)) {
      yield* store.db.run(`DELETE FROM ${table.name}`);
    }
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

/** True when any snapshot table holds a row that the schema did not seed: the target has committed data. */
const hasRows = (store: StoreShape): Effect.Effect<boolean, StorageError> =>
  Effect.map(
    Effect.forEach(
      SNAPSHOT_TABLES.filter((spec) => spec.seedRows === undefined),
      (spec) => countOf(store, spec.name),
    ),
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
    // A Node target gets `PRAGMA user_version = 7` again; a DO target keeps `schema_meta`.
    yield* store.db.tx(writeUserVersion(store.db, SCHEMA_VERSION, store.versions));
    // An older snapshot has no catalog columns: rebuild them from each document, as the v7 upgrade does.
    if (snapshot.schemaVersion < SCHEMA_VERSION) {
      yield* store.db.tx(
        Effect.forEach(
          (SCHEMA_STATEMENTS[SCHEMA_VERSION] ?? []).filter((sql) =>
            sql.startsWith("UPDATE drafts"),
          ),
          (sql) => store.db.run(sql),
          { discard: true },
        ),
      );
    }
    yield* store.invalidateCatalog;
    return yield* computeParityReceipt(store, snapshot);
  });
