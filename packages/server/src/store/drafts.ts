/**
 * Row-native draft operations of the Store: reads, edits, the search index, and the start-up path
 * rebase and search backfill.
 *
 * Python reloads the whole database for each call (`load_meta`) and rewrites it (`_write_all`).
 * Here each call reads and writes only the rows it needs. The `drafts.doc` JSON stays the exact
 * Python document (without `versions`), so a Python `Store` can open the same file.
 */
import { Effect, Option } from "effect";
import type { Semaphore } from "effect";
import { reindexPrompt } from "@pressbed/artifact-docs";
import { validateHtml } from "@pressbed/core/html-validator";
import {
  MAX_BULK_DRAFTS,
  MAX_TAGS_PER_DRAFT,
  TAG_RE,
  pagePathProblem,
  slugProblem,
} from "@pressbed/core/schemas";
import { pyStrip } from "@pressbed/ui/py";
import type { BlobStoreShape } from "./blob-store.ts";
import type { CatalogCache } from "./catalog-cache.ts";
import type { Db, Param } from "./db.ts";
import { InvalidInput, NotFoundError, StorageError } from "./errors.ts";
import { assetView } from "./ingest-queue.ts";
import { extractPagesText } from "./search-text.ts";
import type { Doc } from "./util.ts";
import {
  asArray,
  asDoc,
  asInt,
  asString,
  asText,
  asStringArray,
  cleanText,
  compareText,
  docJson,
  intOrNull,
  isoFromMillis,
  nowIso,
  orElse,
  parseDoc,
  sha256Text,
  textOrNull,
  truthy,
} from "./util.ts";

export interface DraftsCtx {
  readonly db: Db;
  /** Where the page objects live: local disk, DO SQLite chunks or R2. */
  readonly blobs: BlobStoreShape;
  /** Serializes upserts: one writer plans, stores its objects and commits at a time. */
  readonly writeLock: Semaphore.Semaphore;
  /** The write-invalidated cache of the dashboard counts and facets. */
  readonly catalog: CatalogCache;
}

export const MALFORMED = "Metadata is unreadable or malformed.";
export const malformed = (): StorageError => new StorageError({ message: MALFORMED });

interface DraftRow {
  readonly draft_id: string;
  readonly doc: string;
}

interface CountedRow {
  readonly doc: string;
  readonly versions: number | bigint;
}

interface VersionRow {
  readonly version_number: number | bigint;
  readonly doc: string;
}

/** Parse a `drafts.doc` value. It must be an object with a `draftId`. */
export const decodeDraft = (text: unknown): Effect.Effect<Doc, StorageError> =>
  parseDoc(text, "draft record").pipe(
    Effect.mapError(malformed),
    Effect.flatMap((doc) =>
      typeof doc["draftId"] === "string" ? Effect.succeed(doc) : Effect.fail(malformed()),
    ),
  );

/** `draft.get("accountId", "local")`. */
export const accountOf = (draft: Doc): string => {
  const value = draft["accountId"];
  return value === undefined ? "local" : asText(value);
};

export const draftIdOf = (draft: Doc): string => asText(draft["draftId"]);

// --- Tags ---------------------------------------------------------------------------------------

/** `normalize_tags`: sorted, unique, lower case. An invalid list is an `InvalidInput`. */
export const normalizeTagList = (
  value: unknown,
  limit: number | null = MAX_TAGS_PER_DRAFT,
): Effect.Effect<Array<string>, InvalidInput> =>
  Effect.gen(function* () {
    if (value === null || value === undefined) {
      return [];
    }
    if (!Array.isArray(value)) {
      return yield* new InvalidInput({ message: "tags must be a list." });
    }
    const tags = new Set<string>();
    for (const item of value) {
      if (typeof item !== "string") {
        return yield* new InvalidInput({ message: "Each tag must be text." });
      }
      const tag = pyStrip(item).toLowerCase();
      if (!TAG_RE.test(tag)) {
        return yield* new InvalidInput({
          message: "A tag uses 1 to 32 characters: letters, digits, dot, underscore, or hyphen.",
        });
      }
      tags.add(tag);
    }
    if (limit !== null && tags.size > limit) {
      return yield* new InvalidInput({ message: `A draft holds at most ${limit} tags.` });
    }
    return [...tags].sort(compareText);
  });

/** Insert and delete `draft_tags` rows to match `tags`. True when anything changed. */
export const syncTagRows = (
  db: Db,
  draftId: string,
  tags: ReadonlyArray<string>,
): Effect.Effect<boolean, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* db.all<{ readonly tag: string }>(
      "SELECT tag FROM draft_tags WHERE draft_id = ?",
      [draftId],
    );
    const stored = new Set(rows.map((row) => row.tag));
    const wanted = new Set(tags);
    const added = [...wanted].filter((tag) => !stored.has(tag));
    const dropped = [...stored].filter((tag) => !wanted.has(tag));
    yield* Effect.forEach(added, (tag) =>
      db.run("INSERT INTO draft_tags (draft_id, tag) VALUES (?, ?)", [draftId, tag]),
    );
    yield* Effect.forEach(dropped, (tag) =>
      db.run("DELETE FROM draft_tags WHERE draft_id = ? AND tag = ?", [draftId, tag]),
    );
    return added.length + dropped.length > 0;
  });

// --- Rows ---------------------------------------------------------------------------------------

const DRAFT_COLUMNS =
  "draft_id, account_id, slug, title, latest_version, created_at, updated_at, deleted_at," +
  " disabled_at, favorited_at, archived_at, repo_label, visibility, workspace, doc";

/** The `org/name` repository label of a draft, or `undefined` when it has neither part. */
export const repoLabelOf = (draft: Doc): string | undefined => {
  const label = [draft["repoOrg"], draft["repoName"]]
    .filter((part) => truthy(part))
    .map(String)
    .join("/");
  return label === "" ? undefined : label;
};

/**
 * Set `version_count` from the version rows, or from `latest_version` when the draft has none
 * (a legacy folder). Run after every `draft_versions` insert and every row save.
 */
export const refreshVersionCount = (db: Db, draftId: string): Effect.Effect<void, StorageError> =>
  db
    .run(
      "UPDATE drafts SET version_count = CASE" +
        " WHEN (SELECT COUNT(*) FROM draft_versions v WHERE v.draft_id = drafts.draft_id) > 0" +
        " THEN (SELECT COUNT(*) FROM draft_versions v WHERE v.draft_id = drafts.draft_id)" +
        " ELSE MAX(1, COALESCE(latest_version, 1)) END WHERE draft_id = ?",
      [draftId],
    )
    .pipe(Effect.asVoid);

/** Insert or update one `drafts` row from its document. The row keeps its `rowid`. */
export const saveDraftRow = (db: Db, doc: Doc): Effect.Effect<void, StorageError> => {
  const stored: Doc = { ...doc };
  delete stored["versions"];
  const params: Array<Param> = [
    draftIdOf(doc),
    textOrNull(doc["accountId"] === undefined ? "local" : doc["accountId"]),
    textOrNull(doc["slug"]),
    textOrNull(doc["title"]),
    intOrNull(doc["latestVersionNumber"]),
    textOrNull(doc["createdAt"]),
    textOrNull(doc["updatedAt"]),
    textOrNull(doc["deletedAt"]),
    textOrNull(doc["disabledAt"]),
    textOrNull(doc["favoritedAt"]),
    textOrNull(doc["archivedAt"]),
    textOrNull(repoLabelOf(doc)),
    textOrNull(doc["visibility"]),
    textOrNull(doc["workspace"]),
    docJson(stored),
  ];
  return db
    .run(
      `INSERT INTO drafts (${DRAFT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` +
        " ON CONFLICT (draft_id) DO UPDATE SET account_id = excluded.account_id," +
        " slug = excluded.slug, title = excluded.title, latest_version = excluded.latest_version," +
        " created_at = excluded.created_at, updated_at = excluded.updated_at," +
        " deleted_at = excluded.deleted_at, disabled_at = excluded.disabled_at," +
        " favorited_at = excluded.favorited_at, archived_at = excluded.archived_at," +
        " repo_label = excluded.repo_label, visibility = excluded.visibility," +
        " workspace = excluded.workspace, doc = excluded.doc",
      params,
    )
    .pipe(Effect.andThen(refreshVersionCount(db, draftIdOf(doc))));
};

/** Insert one `draft_versions` row. An existing row stays as it is. */
export const insertVersionRow = (
  db: Db,
  draftId: string,
  number: number,
  record: Doc,
): Effect.Effect<void, StorageError> =>
  db
    .run(
      "INSERT OR IGNORE INTO draft_versions (draft_id, version_number, version_id, created_at," +
        " file_sha256, doc) VALUES (?, ?, ?, ?, ?, ?)",
      [
        draftId,
        number,
        textOrNull(record["versionId"]),
        textOrNull(record["createdAt"]),
        textOrNull(record["fileSha256"]),
        docJson(record),
      ],
    )
    .pipe(Effect.andThen(refreshVersionCount(db, draftId)));

const readVersion = (text: string): Effect.Effect<Doc, StorageError> =>
  parseDoc(text, "version record").pipe(Effect.mapError(malformed));

/** Every `draft_versions` row of one draft, by version number. */
export const versionRows = (
  db: Db,
  draftId: string,
): Effect.Effect<Map<number, Doc>, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* db.all<VersionRow>(
      "SELECT version_number, doc FROM draft_versions WHERE draft_id = ? ORDER BY version_number",
      [draftId],
    );
    const entries = yield* Effect.forEach(rows, (row) =>
      Effect.map(readVersion(row.doc), (doc) => [Number(row.version_number), doc] as const),
    );
    return new Map(entries);
  });

/** One version record, or `undefined`. */
export const versionRow = (
  db: Db,
  draftId: string,
  number: number,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    const row = yield* db.get<{ readonly doc: string }>(
      "SELECT doc FROM draft_versions WHERE draft_id = ? AND version_number = ?",
      [draftId, number],
    );
    return row === undefined ? undefined : yield* readVersion(row.doc);
  });

/** The records of the rows, plus a record for each `v<N>.html` file that has none (`_version_records`). */
export const versionRecords = (
  ctx: DraftsCtx,
  draft: Doc,
  rows: ReadonlyMap<number, Doc>,
): Effect.Effect<Map<number, Doc>, StorageError> =>
  Effect.gen(function* () {
    const records = new Map(rows);
    const latest = asInt(draft["latestVersionNumber"]) ?? 0;
    const files = yield* ctx.blobs.listLegacy(draftIdOf(draft));
    for (const file of files) {
      if (file.number > latest || records.has(file.number)) {
        continue;
      }
      const doc = yield* ctx.blobs.readLegacy(file.ref);
      const mtime = yield* ctx.blobs.modifiedAt(file.ref);
      records.set(file.number, {
        versionNumber: file.number,
        versionId: `legacy-${file.number}`,
        createdAt: isoFromMillis(Math.floor(mtime ?? 0)).replace(/Z$/u, "+00:00"),
        fileSize: Buffer.byteLength(doc, "utf8"),
        fileSha256: sha256Text(doc),
        filename: draft["filename"] ?? null,
        legacy: true,
      });
    }
    return records;
  });

// --- Resolve ------------------------------------------------------------------------------------

const selectDraft = (db: Db, where: string, params: ReadonlyArray<Param>) =>
  Effect.gen(function* () {
    const row = yield* db.get<DraftRow>(
      `SELECT draft_id, doc FROM drafts WHERE ${where} ORDER BY rowid LIMIT 1`,
      params,
    );
    return row === undefined ? undefined : yield* decodeDraft(row.doc);
  });

/** The rows a reader may see: not deleted and not in the trash. */
export const LIVE_SQL = "deleted_at IS NULL AND trashed_at IS NULL";

/**
 * A draft by exact id, lower-cased id, or live slug (`_resolve_ref`). Deleted drafts are included.
 * A trashed draft is hidden unless `includeTrashed` is set (trash, restore and purge).
 */
export const resolveDraft = (
  db: Db,
  ref: string,
  includeTrashed = false,
  read: "full" | "access" | { readonly owner: string } = "full",
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    const lowered = ref.toLowerCase();
    const visible = includeTrashed ? "" : " AND trashed_at IS NULL";
    // One query, ranked like the old four lookups: exact id, lower-cased id, live slug, then
    // (trash views only) any non-deleted slug.
    const slugWhere = includeTrashed
      ? "deleted_at IS NULL AND slug = ?"
      : `${LIVE_SQL} AND slug = ?`;
    const fields =
      read === "access"
        ? "json_object('draftId', draft_id, 'accountId', account_id, 'workspace', workspace," +
          " 'visibility', visibility, 'disabledAt', disabled_at, 'deletedAt', deleted_at," +
          " 'expiresAt', json_extract(doc, '$.expiresAt'))"
        : read === "full"
          ? "doc"
          : "CASE WHEN coalesce(account_id, 'local') = ? THEN doc END";
    const row = yield* db.get<DraftRow>(
      `SELECT draft_id, ${fields} AS doc FROM drafts` +
        ` WHERE (draft_id = ?${visible}) OR (draft_id = ?${visible}) OR (${slugWhere})` +
        ` ORDER BY CASE WHEN draft_id = ? THEN 0 WHEN draft_id = ? THEN 1` +
        ` WHEN ${LIVE_SQL} AND slug = ? THEN 2 ELSE 3 END, rowid LIMIT 1`,
      [
        ...(typeof read === "object" ? [read.owner] : []),
        ref,
        lowered,
        lowered,
        ref,
        lowered,
        lowered,
      ],
    );
    return row === undefined || row.doc === null ? undefined : yield* decodeDraft(row.doc);
  });

/** The live draft that owns this slug, or `undefined` (`_find_by_slug`). */
export const findBySlug = (db: Db, slug: string): Effect.Effect<Doc | undefined, StorageError> =>
  selectDraft(db, `${LIVE_SQL} AND slug = ?`, [slug]);

/** True when `draft_id` is the id of any draft, deleted or not. */
export const draftIdTaken = (db: Db, id: string): Effect.Effect<boolean, StorageError> =>
  Effect.map(
    db.get("SELECT 1 AS found FROM drafts WHERE draft_id = ?", [id]),
    (row) => row !== undefined,
  );

const notFound = () => new NotFoundError({ message: "Draft not found." });

/** A live draft of this account (`_owned_draft`). */
export const ownedDraft = (
  db: Db,
  ref: string,
  accountId: string,
): Effect.Effect<Doc, StorageError | NotFoundError> =>
  Effect.gen(function* () {
    const draft = yield* resolveDraft(db, ref, false, { owner: accountId });
    if (draft === undefined || truthy(draft["deletedAt"]) || accountOf(draft) !== accountId) {
      return yield* notFound();
    }
    return draft;
  });

// --- Public forms -------------------------------------------------------------------------------

export const trimSlash = (base: string): string => base.replace(/\/+$/u, "");

/** The stored fields a public draft copies, in output order. A missing one reads as `null`. */
const PUBLIC_FIELDS = [
  "draftId",
  "slug",
  "title",
  "description",
  "repoHost",
  "repoOrg",
  "repoName",
  "latestVersionNumber",
  "createdAt",
  "updatedAt",
  "disabledReason",
  "favoritedAt",
  "archivedAt",
  "workspace",
  "visibility",
  "accountId",
] as const;

/** `doc` for a page draft; `file`, `media` or `site` for a content draft. */
export const draftKind = (draft: Doc): string => asString(draft["kind"]) ?? "doc";

/** `Store.public_draft`. */
export const publicDraft = (draft: Doc, baseUrl: string, versionCount: number): Doc => {
  const base = trimSlash(baseUrl);
  const draftId = draftIdOf(draft);
  const kind = draftKind(draft);
  const route = kind === "doc" ? "d" : "f";
  const publicUrl = `${base}/${route}/${asString(draft["slug"]) || draftId}`;
  return {
    ...Object.fromEntries(PUBLIC_FIELDS.map((key) => [key, draft[key] ?? null])),
    ...(kind === "doc"
      ? {}
      : {
          kind,
          mimeType: draft["mimeType"] ?? null,
          sizeBytes: draft["sizeBytes"] ?? null,
          sha256: draft["sha256"] ?? null,
          expiresAt: draft["expiresAt"] ?? null,
        }),
    favorite: truthy(draft["favoritedAt"]),
    archived: truthy(draft["archivedAt"]),
    ...(truthy(draft["trashedAt"]) ? { trashedAt: draft["trashedAt"] } : {}),
    tags: [...asStringArray(draft["tags"])],
    versionCount,
    latestVersionAt: draft["updatedAt"] ?? null,
    disabled: truthy(draft["disabledAt"]),
    publicUrl,
    rawUrl: `${publicUrl}/raw`,
    shareUrl: kind === "doc" ? `${publicUrl}/share` : publicUrl,
    versionBaseUrl: `${base}/${route}/${draftId}`,
  };
};

/**
 * `_row_version_count`: trust the row count only when it covers the latest version. A legacy draft
 * with no rows, or only some rows, reads its files instead.
 */
export const rowVersionCount = (draft: Doc, count: number): number | null =>
  count > 0 && count >= (asInt(draft["latestVersionNumber"]) ?? 0) ? count : null;

/** The version count of a draft: the row count, or the number of version files. */
export const versionCountOf = (
  ctx: DraftsCtx,
  draft: Doc,
  rowCount: number,
): Effect.Effect<number, StorageError> => {
  const trusted = rowVersionCount(draft, rowCount);
  return trusted === null
    ? Effect.map(versionRecords(ctx, draft, new Map()), (records) => records.size)
    : Effect.succeed(trusted);
};

const LIVE_ORDER = " ORDER BY (d.favorited_at IS NULL), d.updated_at DESC, d.rowid";
/** The row-kept version count: see `refreshVersionCount`. */
const COUNT_SQL = "d.version_count";

export interface ListPage {
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

const pageSql = (page: ListPage | undefined): { sql: string; params: Array<Param> } =>
  page?.limit === undefined
    ? { sql: "", params: [] }
    : {
        sql: " LIMIT ? OFFSET ?",
        params: [Math.max(0, page.limit), Math.max(0, page.offset ?? 0)],
      };

/** Owned live drafts, favorites first, then newest first (`list_drafts`). */
export const listDrafts = (
  ctx: DraftsCtx,
  accountId: string,
  baseUrl: string,
  includeArchived = false,
  page?: ListPage,
): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.gen(function* () {
    const paging = pageSql(page);
    const rows = yield* ctx.db.all<CountedRow>(
      `SELECT d.doc, ${COUNT_SQL} AS versions FROM drafts d` +
        " WHERE COALESCE(d.account_id, 'local') = ? AND d.deleted_at IS NULL AND d.trashed_at IS NULL" +
        (includeArchived ? "" : " AND d.archived_at IS NULL") +
        LIVE_ORDER +
        paging.sql,
      [accountId, ...paging.params],
    );
    return yield* Effect.forEach(rows, (row) =>
      Effect.flatMap(decodeDraft(row.doc), (draft) =>
        Effect.map(versionCountOf(ctx, draft, Number(row.versions)), (count) =>
          publicDraft(draft, baseUrl, count),
        ),
      ),
    );
  });

export interface AdjacentDraft {
  readonly ref: string;
  readonly title: string;
  readonly kind: string;
  readonly url: string;
}

export interface Adjacent {
  /** The next newer live draft, or `null`. */
  readonly prev: AdjacentDraft | null;
  /** The next older live draft, or `null`. */
  readonly next: AdjacentDraft | null;
}

interface NeighbourRow {
  readonly draft_id: string;
  readonly slug: string | null;
  readonly title: string | null;
  readonly kind: string | null;
}

/**
 * One neighbour lookup, pinned to the partial index of live asset rows (`drafts_acct_asset`).
 * Rows order by `(updated_at, draft_id)`, so a row with the same `updated_at` still has a side.
 * Params: account, then the `updated_at` and `draft_id` of the row to step from.
 */
export const neighbourSql = (compare: ">" | "<", order: "ASC" | "DESC"): string =>
  "SELECT draft_id, slug, title, kind FROM drafts INDEXED BY drafts_acct_asset" +
  " WHERE COALESCE(account_id, 'local') = ? AND deleted_at IS NULL AND trashed_at IS NULL" +
  " AND archived_at IS NULL AND COALESCE(NULLIF(kind, ''), 'doc') <> 'doc'" +
  ` AND (updated_at, draft_id) ${compare} (?, ?)` +
  ` ORDER BY updated_at ${order}, draft_id ${order} LIMIT 1`;

/** The live drafts just newer and just older than this one, by two indexed lookups. */
export const adjacentDrafts = (
  db: Db,
  accountId: string,
  draftId: string,
  baseUrl: string,
): Effect.Effect<Adjacent, StorageError> =>
  Effect.gen(function* () {
    const here = yield* db.get<{ readonly updated_at: string | null }>(
      "SELECT updated_at FROM drafts WHERE draft_id = ? AND COALESCE(account_id, 'local') = ?",
      [draftId, accountId],
    );
    if (here?.updated_at === undefined || here.updated_at === null) {
      return { prev: null, next: null };
    }
    const base = trimSlash(baseUrl);
    const neighbour = (compare: ">" | "<", order: "ASC" | "DESC") =>
      Effect.map(
        db.get<NeighbourRow>(neighbourSql(compare, order), [accountId, here.updated_at, draftId]),
        (row): AdjacentDraft | null => {
          if (row === undefined) {
            return null;
          }
          const kind = row.kind ?? "doc";
          const ref = row.slug === null || row.slug === "" ? row.draft_id : row.slug;
          return {
            ref,
            title: row.title ?? "",
            kind,
            url: `${base}/${kind === "doc" ? "d" : "f"}/${ref}`,
          };
        },
      );
    const [prev, next] = yield* Effect.all([neighbour(">", "ASC"), neighbour("<", "DESC")]);
    return { prev, next };
  });

export interface CountedDraft {
  readonly draft: Doc;
  /** Row count, or `null` when the rows do not cover the latest version. */
  readonly count: number | null;
}

/**
 * Which foreign drafts a caller can possibly open. The query returns a superset of them (the
 * caller still applies its role check), so a 50k-draft catalog reads a few rows, not all.
 */
export interface ForeignScope {
  /** Drafts the caller holds a grant on. */
  readonly grantedIds: ReadonlyArray<string>;
  /** True when a draft with no stored visibility counts as open (the default is not private). */
  readonly unsetVisibilityOpen: boolean;
  /** Lower-case workspaces the caller can reach. */
  readonly workspaces: ReadonlyArray<string>;
  /** True when a draft with no stored workspace falls into one of `workspaces`. */
  readonly unsetWorkspaceMatches: boolean;
}

const foreignScopeSql = (scope: ForeignScope): { sql: string; params: Array<Param> } => {
  const parts = [
    "d.draft_id IN (SELECT value FROM json_each(?))",
    "(d.visibility IS NOT NULL AND d.visibility <> '' AND lower(trim(d.visibility)) <> 'private')",
    scope.unsetVisibilityOpen ? "(d.visibility IS NULL OR d.visibility = '')" : "",
    "lower(d.workspace) IN (SELECT value FROM json_each(?))",
    scope.unsetWorkspaceMatches ? "(d.workspace IS NULL OR d.workspace = '')" : "",
  ].filter((part) => part !== "");
  return {
    sql: ` AND (${parts.join(" OR ")})`,
    params: [JSON.stringify(scope.grantedIds), JSON.stringify(scope.workspaces)],
  };
};

/**
 * Live, enabled drafts of other accounts, in insertion order (`foreign_live_drafts`). With a
 * `scope` only the drafts the caller can possibly open are read.
 */
export const foreignLiveDrafts = (
  db: Db,
  accountId: string,
  scope?: ForeignScope,
): Effect.Effect<Array<CountedDraft>, StorageError> =>
  Effect.gen(function* () {
    const narrowed = scope === undefined ? { sql: "", params: [] } : foreignScopeSql(scope);
    const rows = yield* db.all<CountedRow>(
      `SELECT d.doc, ${COUNT_SQL} AS versions FROM drafts d` +
        " WHERE COALESCE(d.account_id, 'local') <> ? AND d.deleted_at IS NULL AND d.trashed_at IS NULL" +
        ` AND d.disabled_at IS NULL${narrowed.sql} ORDER BY d.rowid`,
      [accountId, ...narrowed.params],
    );
    return yield* Effect.forEach(rows, (row) =>
      Effect.map(decodeDraft(row.doc), (draft) => ({
        draft,
        count: rowVersionCount(draft, Number(row.versions)),
      })),
    );
  });

const detailOf = (ctx: DraftsCtx, draft: Doc, baseUrl: string) =>
  Effect.gen(function* () {
    const rows = yield* versionRows(ctx.db, draftIdOf(draft));
    const records = yield* versionRecords(ctx, draft, rows);
    const versions = [...records.values()].sort(
      (a, b) => (asInt(b["versionNumber"]) ?? 0) - (asInt(a["versionNumber"]) ?? 0),
    );
    const assets = yield* assetView(ctx.db, draft, baseUrl);
    return {
      ok: true,
      draft: { ...publicDraft(draft, baseUrl, records.size), ...assets },
      versions,
    } as Doc;
  });

/** The detail of one owned live draft (`draft_detail`). */
export const draftDetail = (
  ctx: DraftsCtx,
  accountId: string,
  ref: string,
  baseUrl: string,
): Effect.Effect<Doc, StorageError | NotFoundError> =>
  Effect.flatMap(ownedDraft(ctx.db, ref, accountId), (draft) => detailOf(ctx, draft, baseUrl));

/** The detail of any live draft. The caller checks access first (`draft_detail_any`). */
export const draftDetailAny = (
  ctx: DraftsCtx,
  ref: string,
  baseUrl: string,
): Effect.Effect<Doc, StorageError | NotFoundError> =>
  Effect.gen(function* () {
    const draft = yield* resolveDraft(ctx.db, ref);
    if (draft === undefined || truthy(draft["deletedAt"])) {
      return yield* notFound();
    }
    return yield* detailOf(ctx, draft, baseUrl);
  });

// --- Pages --------------------------------------------------------------------------------------

export interface PageRead {
  readonly draft: Doc;
  readonly version: number;
  /** The page text, or `null` for a trailing-slash redirect. */
  readonly doc: string | null;
  readonly allowScripts: boolean;
  /** `"slash"` when the page path must end with a slash. */
  readonly redirect: string | null;
  /** The stored record of the served version, or `undefined` for a legacy draft without one. */
  readonly record: Doc | undefined;
  /** The SHA-256 the blob read already checked against `doc`; absent for a legacy object. */
  readonly contentSha256?: string;
}

const MISSING_PAGE = "Recorded draft page is unavailable.";

/** A live, enabled draft and its latest version, or `undefined` when it is gone or disabled. */
const liveDraft = (db: Db, ref: string) =>
  Effect.gen(function* () {
    const draft = yield* resolveDraft(db, ref);
    if (
      draft === undefined ||
      truthy(draft["deletedAt"]) ||
      truthy(draft["disabledAt"]) ||
      draftKind(draft) !== "doc"
    ) {
      return undefined;
    }
    const latest = asInt(draft["latestVersionNumber"]);
    if (latest === undefined) {
      return yield* malformed();
    }
    return { draft, draftId: draftIdOf(draft), latest };
  });

/** The `{ path, page }` entries of the `pages` list of a version record. */
export const pagesOf = (record: Doc | undefined) =>
  asArray(record?.["pages"]).flatMap((item) => {
    const page = asDoc(item);
    const path = asString(page?.["path"]);
    return page === undefined || path === undefined ? [] : [{ path, page }];
  });

/** Resolve one page of a draft (`get_page`). `undefined` means not found, disabled or deleted. */
export const getPage = (
  ctx: DraftsCtx,
  ref: string,
  version: number | null,
  pagePath: string,
): Effect.Effect<PageRead | undefined, StorageError> =>
  Effect.gen(function* () {
    const live = yield* liveDraft(ctx.db, ref);
    if (live === undefined) {
      return undefined;
    }
    const { draft, draftId, latest } = live;
    const target = version ?? latest;
    const record = yield* versionRow(ctx.db, draftId, target);
    // A page that serves `doc`; `scripts` is the inline-script flag of its record.
    const served = (
      doc: string | null,
      scripts: unknown,
      redirect: string | null = null,
      checked?: string,
    ): PageRead => ({
      draft,
      version: target,
      doc,
      allowScripts: truthy(scripts) && accountOf(draft) !== "anonymous",
      redirect,
      record,
      ...(checked === undefined || checked === "" ? {} : { contentSha256: checked }),
    });
    if (pagePath === "" || pagePath === "index.html") {
      const scripts = record?.["allowInlineScript"];
      if (target === latest) {
        const sha = asText(draft["fileSha256"]);
        const doc = yield* ctx.blobs.read(asText(draft["currentObject"]), sha);
        return served(doc, scripts, null, sha);
      }
      const path = ctx.blobs.canonicalRef(draftId, target);
      if (!(yield* ctx.blobs.exists(path))) {
        return undefined;
      }
      if (record === undefined) {
        return served(yield* ctx.blobs.readLegacy(path), scripts);
      }
      const sha = asText(record["fileSha256"]);
      return served(yield* ctx.blobs.read(path, sha), scripts, null, sha);
    }
    if ((asInt(record?.["pageCount"]) ?? 0) <= 1 || !truthy(record?.["pages"])) {
      return undefined;
    }
    const byPath = new Map(pagesOf(record).map(({ path, page }) => [path, page] as const));
    const candidates = pagePath.endsWith("/")
      ? [`${pagePath}index.html`]
      : pagePath.endsWith(".html")
        ? [pagePath]
        : [`${pagePath}.html`, `${pagePath}/index.html`];
    const matchedPath = candidates.find((candidate) => byPath.has(candidate));
    const matched = byPath.get(matchedPath ?? "");
    if (matchedPath === undefined || matched === undefined) {
      return undefined;
    }
    if (matchedPath === `${pagePath}/index.html`) {
      return served(null, false, "slash");
    }
    const path = yield* ctx.blobs.ref(draftId, target, matchedPath);
    if (!(yield* ctx.blobs.exists(path))) {
      return yield* new StorageError({ message: MISSING_PAGE });
    }
    const sha = asText(matched["fileSha256"]);
    const doc = yield* ctx.blobs.read(path, sha);
    return served(doc, matched["allowInlineScript"], null, sha);
  });

/** Every page of the latest version, `index.html` first (`get_source`). */
export const getSource = (
  ctx: DraftsCtx,
  ref: string,
  accountId: string | null,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    const live = yield* liveDraft(ctx.db, ref);
    if (live === undefined) {
      return undefined;
    }
    const { draft, draftId, latest } = live;
    const record = yield* versionRow(ctx.db, draftId, latest);
    const pages: Array<Doc> = [
      {
        path: "index.html",
        html: yield* ctx.blobs.read(asText(draft["currentObject"]), asText(draft["fileSha256"])),
      },
    ];
    const items = pagesOf(record).sort((a, b) => compareText(a.path, b.path));
    for (const { path, page } of items.filter((item) => item.path !== "index.html")) {
      const file = yield* ctx.blobs.ref(draftId, latest, path);
      pages.push({ path, html: yield* ctx.blobs.read(file, asText(page["fileSha256"])) });
    }
    return {
      ok: true,
      draftId,
      slug: draft["slug"] ?? null,
      title: draft["title"],
      versionNumber: latest,
      owned: truthy(accountId) && accountOf(draft) === accountId,
      pages,
    };
  });

/** `slug_status`: whether a custom URL is free, yours, taken, or invalid. */
export const slugStatus = (
  db: Db,
  slug: string,
  accountId: string,
): Effect.Effect<Doc, StorageError> =>
  Effect.gen(function* () {
    const problem =
      slugProblem(slug) ??
      ((yield* draftIdTaken(db, slug))
        ? `The custom URL "${slug}" conflicts with an existing draft ID.`
        : undefined);
    if (problem !== undefined) {
      return { slug, status: "unavailable", message: problem };
    }
    const existing = yield* findBySlug(db, slug);
    if (existing === undefined || accountOf(existing) === accountId) {
      return { slug, status: existing === undefined ? "available" : "yours" };
    }
    return {
      slug,
      status: "taken",
      message: `The custom URL "${slug}" belongs to another account.`,
    };
  });

// --- Edits --------------------------------------------------------------------------------------

type Apply = (doc: Doc, stamp: string) => Effect.Effect<Doc, InvalidInput>;

export interface EditedDraft {
  readonly doc: Doc;
  readonly count: number | null;
}

/**
 * Change owned live drafts in one transaction, one row each (`_edit_drafts`). A missing or foreign
 * draft rolls back every change. The change never touches `updatedAt`.
 */
export const editDrafts = (
  ctx: DraftsCtx,
  accountId: string,
  refs: ReadonlyArray<string>,
  apply: Apply,
  counts = false,
): Effect.Effect<Array<EditedDraft>, StorageError | NotFoundError | InvalidInput> =>
  ctx.db.tx(
    Effect.gen(function* () {
      const stamp = yield* nowIso;
      const changed = new Map<string, EditedDraft>();
      for (const ref of refs) {
        const lowered = ref.toLowerCase();
        const row = yield* ctx.db.get<DraftRow>(
          "SELECT draft_id, doc FROM drafts WHERE deleted_at IS NULL AND trashed_at IS NULL" +
            " AND COALESCE(account_id, 'local') = ? AND (draft_id = ? OR slug = ?)",
          [accountId, lowered, lowered],
        );
        if (row === undefined) {
          return yield* notFound();
        }
        if (changed.has(row.draft_id)) {
          continue;
        }
        const before = yield* decodeDraft(row.doc);
        const doc = yield* apply(before, stamp);
        yield* ctx.db.run(
          "UPDATE drafts SET doc = ?, favorited_at = ?, archived_at = ?, repo_label = ?," +
            " visibility = ?, workspace = ? WHERE draft_id = ?",
          [
            docJson(doc),
            textOrNull(doc["favoritedAt"]),
            textOrNull(doc["archivedAt"]),
            textOrNull(repoLabelOf(doc)),
            textOrNull(doc["visibility"]),
            textOrNull(doc["workspace"]),
            row.draft_id,
          ],
        );
        yield* syncDraftTags(ctx.db, row.draft_id, asStringArray(doc["tags"]));
        const total = counts
          ? yield* ctx.db.get<{ readonly n: number | bigint }>(
              "SELECT COUNT(*) AS n FROM draft_versions WHERE draft_id = ?",
              [row.draft_id],
            )
          : undefined;
        const count = counts ? rowVersionCount(doc, Number(total?.n ?? 0)) : null;
        changed.set(row.draft_id, { doc, count });
      }
      return [...changed.values()];
    }),
  );

/** `_sync_draft_tags`: update the tag rows, and the tags column of the search row when they change. */
export const syncDraftTags = (
  db: Db,
  draftId: string,
  tags: ReadonlyArray<string>,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    if (yield* syncTagRows(db, draftId, tags)) {
      yield* db.run("UPDATE draft_search SET tags = ? WHERE draft_id = ?", [
        tags.join(" "),
        draftId,
      ]);
      const prompt = yield* db.get(
        "SELECT 1 FROM drafts WHERE draft_id=? AND artifact_type='prompt'",
        [draftId],
      );
      if (prompt !== undefined) yield* reindexPrompt(db.run, draftId);
    }
  });

export const stampField = (doc: Doc, key: string, on: boolean, stamp: string): Doc => ({
  ...doc,
  [key]: on ? orElse(doc[key], stamp) : null,
});

/** Set or clear one time stamp field of an owned draft. Returns the draft id. */
const setStamp = (key: string) => (ctx: DraftsCtx, accountId: string, ref: string, on: boolean) =>
  Effect.map(
    editDrafts(ctx, accountId, [ref], (doc, stamp) =>
      Effect.succeed(stampField(doc, key, on, stamp)),
    ),
    (edited) => draftIdOf(edited[0]?.doc ?? {}),
  );

export const setFavorite = setStamp("favoritedAt");
export const setArchived = setStamp("archivedAt");

/** Replace the tags of an owned draft. Returns the draft id and the stored tags. */
export const setTags = (ctx: DraftsCtx, accountId: string, ref: string, tags: unknown) =>
  Effect.gen(function* () {
    const wanted = yield* normalizeTagList(tags);
    const edited = yield* editDrafts(ctx, accountId, [ref], (doc) =>
      Effect.succeed({ ...doc, tags: wanted }),
    );
    return { draftId: draftIdOf(edited[0]?.doc ?? {}), tags: wanted };
  });

export interface PatchInput {
  readonly tags?: unknown;
  readonly addTags?: unknown;
  readonly removeTags?: unknown;
  readonly archived?: boolean | null | undefined;
  readonly favorite?: boolean | null | undefined;
}

/** Change tags, archive and star of one owned draft in one transaction (`patch_draft`). */
export const patchDraft = (
  ctx: DraftsCtx,
  accountId: string,
  ref: string,
  baseUrl: string,
  patch: PatchInput,
) =>
  Effect.gen(function* () {
    const replace =
      patch.tags === null || patch.tags === undefined ? null : yield* normalizeTagList(patch.tags);
    const added = yield* normalizeTagList(patch.addTags);
    const removed = new Set(yield* normalizeTagList(patch.removeTags, null));
    const edited = yield* editDrafts(
      ctx,
      accountId,
      [ref],
      (doc, stamp) =>
        Effect.gen(function* () {
          let next = doc;
          if (replace !== null || added.length > 0 || removed.size > 0) {
            const current = replace === null ? [...asStringArray(doc["tags"])] : [...replace];
            const tags = yield* normalizeTagList(
              [...current, ...added].filter((tag) => !removed.has(tag)),
            );
            next = { ...next, tags };
          }
          for (const [key, on] of [
            ["favoritedAt", patch.favorite],
            ["archivedAt", patch.archived],
          ] as const) {
            next = typeof on === "boolean" ? stampField(next, key, on, stamp) : next;
          }
          return next;
        }),
      true,
    );
    const first = edited[0];
    if (first === undefined) {
      return yield* notFound();
    }
    const count = first.count ?? (yield* versionCountOf(ctx, first.doc, 0));
    return publicDraft(first.doc, baseUrl, count);
  });

/** Each bulk action: the stamp field it sets or clears, or `null` for a tag action. */
const BULK_ACTIONS = new Map<string, readonly [string, boolean] | null>([
  ["favorite", ["favoritedAt", true]],
  ["unfavorite", ["favoritedAt", false]],
  ["archive", ["archivedAt", true]],
  ["unarchive", ["archivedAt", false]],
  ["add_tag", null],
  ["remove_tag", null],
]);

/** Apply one action to up to 200 owned drafts in one transaction (`bulk_update`). */
export const bulkUpdate = (
  ctx: DraftsCtx,
  accountId: string,
  draftIds: ReadonlyArray<string>,
  action: string,
  tag: unknown,
) =>
  Effect.gen(function* () {
    const flag = BULK_ACTIONS.get(action);
    if (flag === undefined) {
      return yield* new InvalidInput({ message: "Unknown bulk action." });
    }
    if (draftIds.length === 0) {
      return yield* new InvalidInput({ message: "Send a list of draft IDs." });
    }
    if (draftIds.length > MAX_BULK_DRAFTS) {
      return yield* new InvalidInput({
        message: `A bulk change takes at most ${MAX_BULK_DRAFTS} drafts.`,
      });
    }
    const tags =
      flag === null && typeof tag === "string"
        ? yield* normalizeTagList([tag]).pipe(Effect.orElseSucceed(() => [] as Array<string>))
        : [];
    const wanted = tags[0] ?? "";
    if (flag === null && wanted === "") {
      return yield* new InvalidInput({ message: "Send one valid tag." });
    }
    const edited = yield* editDrafts(ctx, accountId, draftIds, (doc, stamp) => {
      if (flag !== null) {
        return Effect.succeed(stampField(doc, flag[0], flag[1], stamp));
      }
      const tags = asStringArray(doc["tags"]);
      return action === "add_tag"
        ? Effect.map(normalizeTagList([...tags, wanted]), (next): Doc => ({ ...doc, tags: next }))
        : Effect.succeed({ ...doc, tags: tags.filter((item) => item !== wanted) });
    });
    return edited.map(({ doc }): Doc => ({
      draftId: doc["draftId"],
      favorite: truthy(doc["favoritedAt"]),
      archived: truthy(doc["archivedAt"]),
      tags: [...asStringArray(doc["tags"])],
    }));
  });

/** The deleted form of a draft: no tags, and a slug URL moves back to the draft id. */
const deletedDraft = (draft: Doc, stamp: string): Doc => {
  const next: Doc = { ...draft, deletedAt: stamp };
  delete next["tags"];
  const oldSlug = asString(draft["slug"]);
  if (oldSlug) {
    next["slug"] = null;
    const url = asText(draft["publicUrl"]);
    if (url.endsWith(`/d/${oldSlug}`)) {
      next["publicUrl"] = url.slice(0, url.length - oldSlug.length) + draftIdOf(draft);
    }
  }
  return next;
};

type DraftChange = (draft: Doc, stamp: string, reason: string | null) => Doc;

const DRAFT_CHANGES = new Map<string, DraftChange>([
  ["delete", deletedDraft],
  [
    "disable",
    (draft, stamp, reason) => ({
      ...draft,
      disabledAt: stamp,
      disabledReason: cleanText(reason, 1000) ?? "Disabled by owner.",
    }),
  ],
  ["enable", (draft) => ({ ...draft, disabledAt: null, disabledReason: null })],
]);

/** Delete, disable or enable an owned draft (`change_draft`). */
export const changeDraft = (
  db: Db,
  accountId: string,
  ref: string,
  action: string,
  reason: string | null,
): Effect.Effect<void, StorageError | NotFoundError | InvalidInput> =>
  db.tx(
    Effect.gen(function* () {
      const draft = yield* ownedDraft(db, ref, accountId);
      const stamp = yield* nowIso;
      const change = DRAFT_CHANGES.get(action);
      if (change === undefined) {
        return yield* new InvalidInput({ message: "Unknown draft action." });
      }
      const next = change(draft, stamp, reason);
      next["updatedAt"] = stamp;
      yield* saveDraftRow(db, next);
      if (action === "delete") {
        yield* db.run("DELETE FROM draft_search WHERE draft_id = ?", [draftIdOf(draft)]);
        yield* db.run("DELETE FROM draft_tags WHERE draft_id = ?", [draftIdOf(draft)]);
      }
    }),
  );

// --- Search index -------------------------------------------------------------------------------

/** Remove the two control characters that mark a match in a snippet (`_fts_text`). */
export const ftsText = (value: string): string =>
  value.replaceAll("\u0001", " ").replaceAll("\u0002", " ");

/** Replace the search row of one draft. Call it inside a write transaction (`_index_draft`). */
export const indexDraft = (db: Db, draft: Doc, body: string): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const draftId = draftIdOf(draft);
    yield* db.run("DELETE FROM draft_search WHERE draft_id = ?", [draftId]);
    yield* db.run(
      "INSERT INTO draft_search (draft_id, title, slug, description, tags, body)" +
        " VALUES (?, ?, ?, ?, ?, ?)",
      [
        draftId,
        ftsText(asText(draft["title"])),
        ftsText(asText(draft["slug"])),
        ftsText(asText(draft["description"])),
        asStringArray(draft["tags"]).join(" "),
        ftsText(body),
      ],
    );
  });

/** The text of every page of the latest version for the index (`_read_search_body`). */
export const readSearchBody = (
  blobs: BlobStoreShape,
  draft: Doc,
  pagePaths: ReadonlyArray<string>,
): Effect.Effect<string> =>
  Effect.gen(function* () {
    const draftId = draftIdOf(draft);
    const latest = asInt(draft["latestVersionNumber"]) ?? 0;
    const pages = [...pagePaths]
      .sort(compareText)
      .filter((path) => path !== "index.html" && latest > 0 && pagePathProblem(path) === undefined);
    const refs = yield* Effect.forEach(pages, (path) =>
      blobs.ref(draftId, latest, path).pipe(Effect.option),
    );
    const sources = [asText(draft["currentObject"]), ...refs.flatMap(Option.toArray)];
    const texts = yield* blobs.searchTexts(draftId, sources);
    return texts === undefined ? "" : extractPagesText(texts);
  });

const BACKFILL_BATCH = 100;

/** Index live drafts that have no search row; drop rows of drafts that are gone. */
export const backfillSearch = (ctx: DraftsCtx): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const stale = yield* ctx.db.all<{ readonly draft_id: string }>(
      "SELECT draft_id FROM draft_search WHERE draft_id NOT IN" +
        " (SELECT draft_id FROM drafts WHERE deleted_at IS NULL AND trashed_at IS NULL" +
        " AND COALESCE(kind, 'doc') = 'doc')",
    );
    if (stale.length > 0) {
      yield* ctx.db.tx(
        Effect.forEach(stale, (row) =>
          ctx.db.run("DELETE FROM draft_search WHERE draft_id = ?", [row.draft_id]),
        ),
      );
    }
    const missing = yield* ctx.db.all<DraftRow>(
      "SELECT draft_id, doc FROM drafts WHERE deleted_at IS NULL AND trashed_at IS NULL" +
        " AND COALESCE(kind, 'doc') = 'doc' AND draft_id NOT IN" +
        " (SELECT draft_id FROM draft_search) ORDER BY rowid",
    );
    for (let start = 0; start < missing.length; start += BACKFILL_BATCH) {
      const batch = yield* Effect.forEach(missing.slice(start, start + BACKFILL_BATCH), (row) =>
        Effect.gen(function* () {
          const draft = yield* decodeDraft(row.doc);
          const latest = asInt(draft["latestVersionNumber"]);
          const record =
            latest === undefined ? undefined : yield* versionRow(ctx.db, row.draft_id, latest);
          const paths = pagesOf(record).map((item) => item.path);
          return { draft, body: yield* readSearchBody(ctx.blobs, draft, paths) };
        }),
      );
      yield* ctx.db.tx(Effect.forEach(batch, (item) => indexDraft(ctx.db, item.draft, item.body)));
    }
  });

// --- Rebase -------------------------------------------------------------------------------------

/**
 * Point every draft at `drafts/<id>/v<latest>.html` in the current data folder, so a restored or
 * moved copy keeps working. Only drafts whose stored path differs are read; each new target must
 * pass the checksum and HTML checks first.
 */
export const rebaseDatabasePaths = (ctx: DraftsCtx): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* ctx.db.all<DraftRow>(
      "SELECT draft_id, doc FROM drafts WHERE latest_version >= 1 AND COALESCE(kind, 'doc') = 'doc'" +
        " AND COALESCE(json_extract(doc, '$.currentObject'), '') <>" +
        " (? || '/' || draft_id || '/v' || latest_version || '.html') ORDER BY rowid",
      [ctx.blobs.base],
    );
    const changes: Array<Doc> = [];
    for (const row of rows) {
      const draft = yield* decodeDraft(row.doc);
      const latest = asInt(draft["latestVersionNumber"]) ?? 0;
      const canonical = latest < 1 ? undefined : ctx.blobs.canonicalRef(row.draft_id, latest);
      if (canonical === undefined || draft["currentObject"] === canonical) {
        continue;
      }
      yield* ctx.blobs.verifyCanonical(
        canonical,
        draft["fileSha256"],
        (doc) => validateHtml(doc)[0],
      );
      changes.push({ ...draft, currentObject: canonical });
    }
    if (changes.length > 0) {
      yield* ctx.db.tx(Effect.forEach(changes, (doc) => saveDraftRow(ctx.db, doc)));
    }
  });
